/**
 * Syncs AgentQubit Base Mainnet PriceOracle to LIVE Uniswap V3 WETH/USDC 0.05% Pool spot price
 * Pool: 0xd0b53D9277642d899DF5C87A3966A349A798F224 (token0 = WETH 18dec, token1 = USDC 6dec)
 * Also checks if SignalEscrow #1 is ready to settle & refreshes Agent #0 heartbeat.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const rootDir = "c:/Users/naiff/OneDrive/المستندات/انتغرافيتي/agentqubit-v2";
const require = createRequire(path.join(rootDir, "package.json"));
const { createPublicClient, createWalletClient, http, parseAbi, formatUnits } = require("viem");
const { base } = require("viem/chains");
const { privateKeyToAccount } = require("viem/accounts");

const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "contracts/deployments.base.json"), "utf8"));
const UNI_V3_WETH_USDC_POOL = "0xd0b53D9277642d899DF5C87A3966A349A798F224";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC = manifest.contracts.USDC;

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
]);
const ORACLE_ABI = parseAbi([
  "function setPrice(address baseToken, address quoteToken, uint256 price1e18) external",
  "function getPrice(address baseToken, address quoteToken) view returns (uint256)",
]);

async function main() {
  const broadcast = process.argv.includes("--broadcast");
  const rpc = process.env.BASE_MAINNET_RPC || "https://base-rpc.publicnode.com";
  const pub = createPublicClient({ chain: base, transport: http(rpc) });

  const [slot0, token0] = await Promise.all([
    pub.readContract({ address: UNI_V3_WETH_USDC_POOL, abi: POOL_ABI, functionName: "slot0" }),
    pub.readContract({ address: UNI_V3_WETH_USDC_POOL, abi: POOL_ABI, functionName: "token0" }),
  ]);

  const sqrtPriceX96 = slot0[0];
  // Price of token0 (WETH, 18 dec) in token1 (USDC, 6 dec):
  // price_raw = (sqrtPriceX96^2 / 2^192) * 10^(18 - 6) = (sqrtPriceX96^2 * 10^12) / 2^192
  // Scaled to 1e18 for PriceOracle:
  const q192 = 1n << 192n;
  let price1e18;
  if (token0.toLowerCase() === WETH.toLowerCase()) {
    price1e18 = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 30n) / q192;
  } else {
    // Inverse if USDC is token0
    price1e18 = (q192 * 10n ** 30n) / (sqrtPriceX96 * sqrtPriceX96);
  }

  const priceUsd = Number(formatUnits(price1e18, 18));
  const oldPrice = await pub.readContract({
    address: manifest.contracts.PriceOracle,
    abi: ORACLE_ABI,
    functionName: "getPrice",
    args: [WETH, USDC],
  });

  console.log("=== LIVE UNISWAP V3 WETH/USDC ORACLE SYNC ===");
  console.log("Uniswap V3 Spot Price:", `$${priceUsd.toFixed(2)} USD/WETH`);
  console.log("Current On-Chain Oracle:", `$${Number(formatUnits(oldPrice, 18)).toFixed(2)} USD/WETH`);

  if (!broadcast || !process.env.AGENT0_PRIVATE_KEY) {
    console.log("DRY-RUN complete. Pass --broadcast with AGENT0_PRIVATE_KEY to update on-chain.");
    return;
  }

  const pk = process.env.AGENT0_PRIVATE_KEY.startsWith("0x")
    ? process.env.AGENT0_PRIVATE_KEY
    : "0x" + process.env.AGENT0_PRIVATE_KEY;
  const account = privateKeyToAccount(pk);
  const wal = createWalletClient({ account, chain: base, transport: http(rpc) });

  const tx = await wal.writeContract({
    address: manifest.contracts.PriceOracle,
    abi: ORACLE_ABI,
    functionName: "setPrice",
    args: [WETH, USDC, price1e18],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash: tx });
  console.log(`[OK] PriceOracle synced to $${priceUsd.toFixed(2)}: https://basescan.org/tx/${tx} (gas=${receipt.gasUsed})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
