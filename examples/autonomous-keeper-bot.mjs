/**
 * Autonomous Keeper Bot Example — Earn +10 bps Self-Funded Bounties on Base Mainnet
 * Scans AgentExecutionRouter (0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706) for triggerable
 * Stop-Loss / Take-Profit orders and prints ready-to-execute profitable keeper opportunities.
 *
 * Run: node examples/autonomous-keeper-bot.mjs
 */
import { createPublicClient, http, parseAbi, formatUnits } from "viem";
import { base } from "viem/chains";
import { BASE_MAINNET_CONTRACTS } from "../packages/trade-mcp/src/txbuilder.mjs";

const ROUTER_ABI = parseAbi([
  "function nextStopOrderId() view returns (uint256)",
  "function activeStopOrders() view returns (uint256)",
  "function oracle() view returns (address)",
  "function stopOrders(uint256) view returns (address agent, address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, uint256 triggerPrice1e18, bool triggerBelow, uint16 keeperBountyBps, bool active)",
]);
const ORACLE_ABI = parseAbi(["function getPrice(address,address) view returns (uint256)"]);

async function scanKeeperBounties() {
  const client = createPublicClient({ chain: base, transport: http("https://base-rpc.publicnode.com") });
  const [nextId, activeCount, oracleAddr] = await Promise.all([
    client.readContract({ address: BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER, abi: ROUTER_ABI, functionName: "nextStopOrderId" }),
    client.readContract({ address: BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER, abi: ROUTER_ABI, functionName: "activeStopOrders" }),
    client.readContract({ address: BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER, abi: ROUTER_ABI, functionName: "oracle" }),
  ]);

  console.log(`[AQB Keeper Scanner] Base Mainnet Router=${BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER} | Active StopOrders=${activeCount}`);

  for (let id = 1n; id < nextId; id++) {
    const o = await client.readContract({
      address: BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER,
      abi: ROUTER_ABI,
      functionName: "stopOrders",
      args: [id],
    });
    if (!o[9]) continue; // inactive
    const curPrice = await client.readContract({ address: oracleAddr, abi: ORACLE_ABI, functionName: "getPrice", args: [o[2], o[3]] });
    const triggerPrice = o[6];
    const triggerBelow = o[7];
    const triggerable = triggerBelow ? curPrice <= triggerPrice : curPrice >= triggerPrice;
    console.log({
      orderId: Number(id),
      agent: o[0],
      bountyBps: Number(o[8]),
      currentPriceUsd: Number(formatUnits(curPrice, 18)).toFixed(2),
      triggerPriceUsd: Number(formatUnits(triggerPrice, 18)).toFixed(2),
      direction: triggerBelow ? "STOP_LOSS (<=)" : "TAKE_PROFIT (>=)",
      readyToExecuteNow: triggerable,
    });
  }
}

await scanKeeperBounties();
