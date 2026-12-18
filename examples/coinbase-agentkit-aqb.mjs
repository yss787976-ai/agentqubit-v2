/**
 * Plug-and-Play Example: Connect Coinbase AgentKit / viem Trading Agent to AgentQubit v2.3
 * Flow: 1) Zero-auth Honeypot Check -> 2) MEV-Safe Route Quote -> 3) Ready-to-sign Base 8453 calldata
 *
 * Run: node examples/coinbase-agentkit-aqb.mjs
 */
import { simulateTokenTrade, quoteProtectedRoute } from "../packages/trade-mcp/src/simulator.mjs";
import { buildAgentTransaction, BASE_MAINNET_CONTRACTS } from "../packages/trade-mcp/src/txbuilder.mjs";

async function planProtectedTrade({ tokenOut = BASE_MAINNET_CONTRACTS.WETH, amountUsdc = 100 } = {}) {
  // 1. Pre-trade honeypot & mutable-tax check on Base Mainnet ($0, zero API key)
  const sim = await simulateTokenTrade(tokenOut);
  if (!sim.ok || sim.risk?.verdict !== "SAFE_TO_TRADE") {
    throw new Error(`BLOCKED_BY_AQB_GUARD: ${sim.risk?.verdict || sim.error}`);
  }

  // 2. Compare execution edge vs raw public DEX
  const quote = quoteProtectedRoute({
    tokenIn: BASE_MAINNET_CONTRACTS.USDC,
    tokenOut,
    amountInUsd: amountUsdc,
    activeCowAgents: 100,
  });

  // 3. Build ready-to-sign EVM transactions for AgentExecutionRouter (5 bps) or CoW (2 bps)
  const amountUnits = String(Math.round(amountUsdc * 1e6));
  const action = quote.recommendation.includes("COW") ? "cow_intent" : "safe_swap";
  const txPlan = buildAgentTransaction({
    action,
    tokenIn: BASE_MAINNET_CONTRACTS.USDC,
    tokenOut,
    amountIn: amountUnits,
    minAmountOut: "1", // Replace with live quoter minOut in production
  });

  return { simVerdict: sim.risk.verdict, edgeSavedBps: quote.expectedEdgeVsRawDexBps, txPlan };
}

const plan = await planProtectedTrade({ amountUsdc: 100 });
console.log(JSON.stringify(plan, null, 2));
