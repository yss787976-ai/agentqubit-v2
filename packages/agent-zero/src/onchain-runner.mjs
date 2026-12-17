import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const rootDir = "c:/Users/naiff/OneDrive/المستندات/انتغرافيتي/agentqubit-v2";
const require = createRequire(path.join(rootDir, "package.json"));
const { createPublicClient, createWalletClient, http, parseAbi, formatUnits } = require("viem");
const { base } = require("viem/chains");
const { privateKeyToAccount } = require("viem/accounts");

const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "contracts/deployments.base.json"), "utf8"));

const REGISTRY_ABI = parseAbi([
  "function heartbeat(uint256 runwaySeconds) external",
  "function agents(bytes32) view returns (bytes32 agentId, address wallet, bytes32 codeHash, bytes32 pqPubKeyHash, bytes32 parentAgentId, uint64 registeredAt, uint64 lastHeartbeat, uint64 generation, uint256 totalVolumeUsdc, uint32 successfulTrades, uint32 failedTrades, uint32 winningSignals, uint32 totalSignals, bool active, string metadataUri)",
  "function totalAgents() view returns (uint256)",
]);

const USDC_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export async function runLiveAgentZeroHeartbeat({ broadcast = false } = {}) {
  const rpc = process.env.BASE_MAINNET_RPC || "https://base-rpc.publicnode.com";
  const publicClient = createPublicClient({ chain: base, transport: http(rpc) });

  // Read live on-chain state of Agent #0 on Base Mainnet
  const [totalAgents, usdcBal, ethBal, agentStruct] = await Promise.all([
    publicClient.readContract({
      address: manifest.contracts.SovereignRegistry,
      abi: REGISTRY_ABI,
      functionName: "totalAgents",
    }),
    publicClient.readContract({
      address: manifest.contracts.USDC,
      abi: USDC_ABI,
      functionName: "balanceOf",
      args: [manifest.agent0.wallet],
    }),
    publicClient.getBalance({ address: manifest.agent0.wallet }),
    publicClient.readContract({
      address: manifest.contracts.SovereignRegistry,
      abi: REGISTRY_ABI,
      functionName: "agents",
      args: [manifest.agent0.agentId],
    }),
  ]);

  const usdcFloat = Number(formatUnits(usdcBal, 6));
  // Multi-Tenant TDX burn = $3/mo ($0.10/day = $0.000001157/sec)
  const effectiveRunwayDays = Math.max(1, Math.floor((usdcFloat + Number(ethBal) / 1e18 * 3000) / 0.1));
  const runwaySeconds = BigInt(effectiveRunwayDays * 86400);

  let heartbeatTx = null;
  if (broadcast && process.env.AGENT0_PRIVATE_KEY) {
    const pk = process.env.AGENT0_PRIVATE_KEY.startsWith("0x")
      ? process.env.AGENT0_PRIVATE_KEY
      : "0x" + process.env.AGENT0_PRIVATE_KEY;
    const account = privateKeyToAccount(pk);
    const walletClient = createWalletClient({ account, chain: base, transport: http(rpc) });
    heartbeatTx = await walletClient.writeContract({
      address: manifest.contracts.SovereignRegistry,
      abi: REGISTRY_ABI,
      functionName: "heartbeat",
      args: [runwaySeconds],
    });
    await publicClient.waitForTransactionReceipt({ hash: heartbeatTx });
  }

  return {
    network: "base-mainnet",
    totalAgents: Number(totalAgents),
    agentId: manifest.agent0.agentId,
    wallet: manifest.agent0.wallet,
    active: agentStruct[13],
    generation: Number(agentStruct[7]),
    lastHeartbeat: Number(agentStruct[6]),
    usdcBalance: usdcFloat,
    ethBalance: Number(ethBal) / 1e18,
    runwayDays: effectiveRunwayDays,
    heartbeatTx,
  };
}

if (process.argv[1] && process.argv[1].endsWith("onchain-runner.mjs")) {
  const broadcast = process.argv.includes("--broadcast");
  const res = await runLiveAgentZeroHeartbeat({ broadcast });
  console.log(JSON.stringify(res, null, 2));
}
