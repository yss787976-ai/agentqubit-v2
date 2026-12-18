import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, parseAbi } from "viem";
import { buildAgentTransaction, BASE_MAINNET_CONTRACTS } from "../src/txbuilder.mjs";

const ERC20_ABI = parseAbi(["function approve(address spender, uint256 value) external returns (bool)"]);
const ROUTER_ABI = parseAbi([
  "function setRiskPolicy(uint256 maxTradeAmountIn, uint256 dailyLossLimit) external",
  "function executeSafeSwap(address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut) external returns (uint256)",
  "function submitCoWIntent(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, uint64 ttlSeconds) external returns (uint256)",
  "function createStopOrder(address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, uint256 triggerPrice1e18, bool triggerBelow, uint16 keeperBountyBps) external returns (uint256)",
]);
const ESCROW_ABI = parseAbi([
  "function publishSignal(address baseToken, address quoteToken, uint16 targetMoveBps, bool isLong, uint256 priceUsdc, uint64 durationSeconds, bytes32 payloadHash) external returns (uint256)",
  "function buySignal(uint256 signalId) external returns (uint256)",
]);

test("1. safe_swap generates valid approve + executeSafeSwap Base Mainnet calldata", () => {
  const tx = buildAgentTransaction({ action: "safe_swap", amountIn: "100000000", minAmountOut: "30000000000000000" });
  assert.equal(tx.ok, true);
  assert.equal(tx.chainId, 8453);
  assert.equal(tx.steps.length, 2);
  assert.equal(tx.steps[0].to, BASE_MAINNET_CONTRACTS.USDC);
  assert.equal(tx.steps[1].to, BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER);

  const d0 = decodeFunctionData({ abi: ERC20_ABI, data: tx.steps[0].data });
  assert.equal(d0.functionName, "approve");
  assert.equal(d0.args[1], 100000000n);

  const d1 = decodeFunctionData({ abi: ROUTER_ABI, data: tx.steps[1].data });
  assert.equal(d1.functionName, "executeSafeSwap");
  assert.equal(d1.args[0].toLowerCase(), BASE_MAINNET_CONTRACTS.UNISWAP_V3_ADAPTER.toLowerCase());
  assert.equal(d1.args[3], 100000000n);
});

test("2. cow_intent and stop_order generate valid Base Mainnet calldata", () => {
  const cow = buildAgentTransaction({ action: "cow_intent", amountIn: "500000000", minAmountOut: "150000000000000000", ttlSeconds: "600" });
  const dc = decodeFunctionData({ abi: ROUTER_ABI, data: cow.steps[1].data });
  assert.equal(dc.functionName, "submitCoWIntent");
  assert.equal(dc.args[4], 600n);

  const stop = buildAgentTransaction({
    action: "stop_order",
    amountIn: "1000000000000000000",
    minAmountOut: "2800000000",
    triggerPrice1e18: "2850000000000000000000",
    triggerBelow: true,
    keeperBountyBps: 10,
  });
  const ds = decodeFunctionData({ abi: ROUTER_ABI, data: stop.steps[1].data });
  assert.equal(ds.functionName, "createStopOrder");
  assert.equal(ds.args[7], 10);
});

test("3. set_risk_policy, publish_signal, and buy_signal decode cleanly", () => {
  const risk = buildAgentTransaction({ action: "set_risk_policy", maxTradeAmountIn: "500000000", dailyLossLimit: "100000000" });
  assert.equal(decodeFunctionData({ abi: ROUTER_ABI, data: risk.steps[0].data }).functionName, "setRiskPolicy");

  const pub = buildAgentTransaction({ action: "publish_signal", targetMoveBps: 150, isLong: true, priceUsdc: "1000000", durationSeconds: "3600" });
  assert.equal(decodeFunctionData({ abi: ESCROW_ABI, data: pub.steps[0].data }).functionName, "publishSignal");

  const buy = buildAgentTransaction({ action: "buy_signal", signalId: "1", priceUsdc: "1000000" });
  assert.equal(buy.steps.length, 2);
  assert.equal(decodeFunctionData({ abi: ESCROW_ABI, data: buy.steps[1].data }).functionName, "buySignal");
});
