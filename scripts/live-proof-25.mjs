import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { generatePqIdentity, signPayloadPq } from "../packages/trade-mcp/src/pq.mjs";

const rootDir = "c:/Users/naiff/OneDrive/المستندات/انتغرافيتي/agentqubit-v2";
const require = createRequire(path.join(rootDir, "package.json"));
const { createPublicClient, createWalletClient, http, parseAbi, formatUnits, formatEther, keccak256, toBytes } = require("viem");
const { base } = require("viem/chains");
const { privateKeyToAccount } = require("viem/accounts");

const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "contracts/deployments.base.json"), "utf8"));
const USDC = manifest.contracts.USDC;
const WETH = "0x4200000000000000000000000000000000000006";
const ROUTER = manifest.contracts.AgentExecutionRouter;
const ADAPTER = manifest.contracts.UniswapV3Adapter;
const ESCROW = manifest.contracts.SignalEscrow;
const REGISTRY = manifest.contracts.SovereignRegistry;

const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 value) external returns (bool)",
]);
const ROUTER_ABI = parseAbi([
  "function setRiskPolicy(uint256 maxTradeAmountIn, uint256 dailyLossLimit) external",
  "function executeSafeSwap(address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut) external returns (uint256)",
  "function createStopOrder(address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, uint256 triggerPrice1e18, bool triggerBelow, uint16 keeperBountyBps) external returns (uint256)",
  "function broadcastBeacon() external",
]);
const ESCROW_ABI = parseAbi([
  "function publishSignal(address baseToken, address quoteToken, uint16 targetMoveBps, bool isLong, uint256 priceUsdc, uint64 durationSeconds, bytes32 payloadHash) external returns (uint256)",
  "function buySignal(uint256 signalId) external returns (uint256)",
  "function nextSignalId() view returns (uint256)",
]);
const REGISTRY_ABI = parseAbi(["function heartbeat(uint256 runwaySeconds) external"]);

async function main() {
  const broadcast = process.argv.includes("--broadcast");
  const pkRaw = process.env.AGENT0_PRIVATE_KEY;
  if (!pkRaw) throw new Error("Set AGENT0_PRIVATE_KEY env var");
  const pk = pkRaw.startsWith("0x") ? pkRaw : "0x" + pkRaw;
  const account = privateKeyToAccount(pk);

  const rpc = process.env.BASE_MAINNET_RPC || "https://base-rpc.publicnode.com";
  const pub = createPublicClient({ chain: base, transport: http(rpc) });
  const wal = createWalletClient({ account, chain: base, transport: http(rpc) });

  const [ethBal, usdcBal, wethBal] = await Promise.all([
    pub.getBalance({ address: account.address }),
    pub.readContract({ address: USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [account.address] }),
    pub.readContract({ address: WETH, abi: ERC20_ABI, functionName: "balanceOf", args: [account.address] }),
  ]);

  console.log("=== LIVE PROOF-25 PRE-FLIGHT ===");
  console.log("Wallet:", account.address);
  console.log("ETH   :", formatEther(ethBal));
  console.log("USDC  :", formatUnits(usdcBal, 6));
  console.log("WETH  :", formatEther(wethBal));

  if (usdcBal < 12_000_000n) {
    console.log("STATUS: WAITING_FOR_USDC_FUNDING (Need >= 12 USDC, recommended 25 USDC on Base Mainnet)");
    process.exit(2);
  }

  if (!broadcast) {
    console.log("DRY-RUN OK: Wallet funded & ready. Pass --broadcast to execute live Base Mainnet proofs.");
    process.exit(0);
  }

  const sendAndWait = async (label, req) => {
    const hash = await wal.writeContract(req);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    console.log(`[OK] ${label}: https://basescan.org/tx/${hash} (gasUsed=${receipt.gasUsed})`);
    return { hash, receipt };
  };

  const results = {};

  // 1. Set on-chain Risk Policy ($25 max/trade, $5 daily drawdown breaker)
  results.riskPolicy = (
    await sendAndWait("1. setRiskPolicy ($25 max / $5 daily DD)", {
      address: ROUTER,
      abi: ROUTER_ABI,
      functionName: "setRiskPolicy",
      args: [25_000_000n, 5_000_000n],
    })
  ).hash;

  // 2. Live Safe Swap: $10 USDC -> WETH via AgentExecutionRouter (5 bps) + UniswapV3Adapter (SwapRouter02)
  const swapUsdc = 10_000_000n; // $10.00 USDC
  await sendAndWait("2a. Approve 10 USDC for Router", {
    address: USDC,
    abi: ERC20_ABI,
    functionName: "approve",
    args: [ROUTER, swapUsdc],
  });

  const wethBefore = await pub.readContract({ address: WETH, abi: ERC20_ABI, functionName: "balanceOf", args: [account.address] });
  results.safeSwap = (
    await sendAndWait("2b. executeSafeSwap ($10 USDC -> WETH)", {
      address: ROUTER,
      abi: ROUTER_ABI,
      functionName: "executeSafeSwap",
      args: [ADAPTER, USDC, WETH, swapUsdc, 1n],
    })
  ).hash;
  const wethAfter = await pub.readContract({ address: WETH, abi: ERC20_ABI, functionName: "balanceOf", args: [account.address] });
  const wethReceived = wethAfter - wethBefore;
  console.log(`   -> Received WETH: ${formatEther(wethReceived)} WETH`);

  // 3. Create live Self-Funding Stop-Loss Order using 50% of received WETH (+10 bps Keeper Bounty!)
  const stopWeth = wethReceived / 2n;
  if (stopWeth > 0n) {
    await sendAndWait("3a. Approve WETH for StopOrder", {
      address: WETH,
      abi: ERC20_ABI,
      functionName: "approve",
      args: [ROUTER, stopWeth],
    });
    results.stopOrder = (
      await sendAndWait("3b. createStopOrder (WETH->USDC, +10 bps Keeper Bounty)", {
        address: ROUTER,
        abi: ROUTER_ABI,
        functionName: "createStopOrder",
        args: [ADAPTER, WETH, USDC, stopWeth, 1n, 2500n * 10n ** 18n, true, 10],
      })
    ).hash;
  }

  // 4. Publish & Buy ML-DSA-65 signed Alpha Signal on SignalEscrow ($1 USDC win-only escrow)
  const seedHex = fs.readFileSync(path.join(rootDir, ".aqb-pq-seed.secret"), "utf8").trim();
  const pq = generatePqIdentity(new Uint8Array(Buffer.from(seedHex, "hex")));
  const signalObj = { proto: "aqb/2.3", pair: "WETH/USDC", dir: "LONG", targetBps: 150, ts: Math.floor(Date.now() / 1000) };
  const sig = signPayloadPq(signalObj, pq.dsaSecretKey);
  const payloadHash = keccak256(toBytes(JSON.stringify({ signalObj, sigHex: sig.signatureHex.slice(0, 66) })));

  const nextId = await pub.readContract({ address: ESCROW, abi: ESCROW_ABI, functionName: "nextSignalId" });
  results.publishSignal = (
    await sendAndWait("4a. publishSignal (ML-DSA-65 anchored Alpha, +150 bps)", {
      address: ESCROW,
      abi: ESCROW_ABI,
      functionName: "publishSignal",
      args: [WETH, USDC, 150, true, 1_000_000n, 86400n, payloadHash],
    })
  ).hash;

  await sendAndWait("4b. Approve 1 USDC for SignalEscrow", {
    address: USDC,
    abi: ERC20_ABI,
    functionName: "approve",
    args: [ESCROW, 1_000_000n],
  });
  results.buySignal = (
    await sendAndWait(`4c. buySignal(#${nextId}, $1 USDC win-only escrow)`, {
      address: ESCROW,
      abi: ESCROW_ABI,
      functionName: "buySignal",
      args: [nextId],
    })
  ).hash;

  // 5. Update live Agent #0 heartbeat on-chain
  results.heartbeat = (
    await sendAndWait("5. heartbeat(runwaySeconds)", {
      address: REGISTRY,
      abi: REGISTRY_ABI,
      functionName: "heartbeat",
      args: [BigInt(250 * 86400)],
    })
  ).hash;

  const outPath = path.join(rootDir, "contracts/live-proof-25.base.json");
  fs.writeFileSync(outPath, JSON.stringify({ timestamp: new Date().toISOString(), wallet: account.address, txs: results }, null, 2));
  console.log("\n=== LIVE PROOF-25 COMPLETE ===");
  console.log("Saved proof manifest:", outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
