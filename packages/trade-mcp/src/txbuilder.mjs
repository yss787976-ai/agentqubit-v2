import { encodeFunctionData, parseAbi, isAddress } from "viem";
import { AQB_CONSTANTS } from "./beacon.mjs";

/**
 * AgentQubit v2.3 — Zero-Friction Base Mainnet Transaction Calldata Builder
 * Generates ready-to-sign EVM transactions (chainId 8453) for autonomous agents
 * targeting verified Base Mainnet contracts (4/4 Sourcify exact_match).
 */

export const BASE_MAINNET_CONTRACTS = {
  CHAIN_ID: 8453,
  SOVEREIGN_REGISTRY: "0x0006DD9EfB778BC93A174374400aa3200a03De4B",
  EXECUTION_ROUTER: "0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706",
  UNISWAP_V3_ADAPTER: "0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91",
  SIGNAL_ESCROW: "0xA18B99f45183E15927D88D02AB31C14Ac67b3236",
  USDC: AQB_CONSTANTS.USDC_BASE,
  WETH: AQB_CONSTANTS.WETH_BASE,
};

const ERC20_APPROVE_ABI = parseAbi(["function approve(address spender, uint256 value) external returns (bool)"]);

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

function requireAddr(val, label) {
  if (!isAddress(val || "")) {
    throw new Error(`INVALID_ADDRESS:${label}`);
  }
  return val;
}

function toBigInt(val, label) {
  try {
    const b = BigInt(val);
    if (b < 0n) throw new Error();
    return b;
  } catch {
    throw new Error(`INVALID_UINT:${label}`);
  }
}

export function buildAgentTransaction(params = {}) {
  const action = params.action;
  const router = params.routerAddress || BASE_MAINNET_CONTRACTS.EXECUTION_ROUTER;
  const adapter = params.dexAdapter || BASE_MAINNET_CONTRACTS.UNISWAP_V3_ADAPTER;
  const escrow = params.escrowAddress || BASE_MAINNET_CONTRACTS.SIGNAL_ESCROW;

  if (action === "safe_swap") {
    const tokenIn = requireAddr(params.tokenIn || BASE_MAINNET_CONTRACTS.USDC, "tokenIn");
    const tokenOut = requireAddr(params.tokenOut || BASE_MAINNET_CONTRACTS.WETH, "tokenOut");
    const amountIn = toBigInt(params.amountIn, "amountIn");
    const minAmountOut = toBigInt(params.minAmountOut ?? "1", "minAmountOut");

    const approveData = encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [router, amountIn],
    });
    const execData = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: "executeSafeSwap",
      args: [adapter, tokenIn, tokenOut, amountIn, minAmountOut],
    });

    return {
      ok: true,
      protocol: "aqb/2.3",
      action,
      chainId: BASE_MAINNET_CONTRACTS.CHAIN_ID,
      feeBps: AQB_CONSTANTS.SWAP_FEE_BPS,
      steps: [
        { step: 1, label: "ERC20.approve(AgentExecutionRouter)", to: tokenIn, data: approveData, value: "0x0" },
        { step: 2, label: "AgentExecutionRouter.executeSafeSwap", to: router, data: execData, value: "0x0" },
      ],
    };
  }

  if (action === "cow_intent") {
    const tokenIn = requireAddr(params.tokenIn || BASE_MAINNET_CONTRACTS.USDC, "tokenIn");
    const tokenOut = requireAddr(params.tokenOut || BASE_MAINNET_CONTRACTS.WETH, "tokenOut");
    const amountIn = toBigInt(params.amountIn, "amountIn");
    const minAmountOut = toBigInt(params.minAmountOut ?? "1", "minAmountOut");
    const ttlSeconds = toBigInt(params.ttlSeconds ?? "300", "ttlSeconds");

    const approveData = encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [router, amountIn],
    });
    const intentData = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: "submitCoWIntent",
      args: [tokenIn, tokenOut, amountIn, minAmountOut, ttlSeconds],
    });

    return {
      ok: true,
      protocol: "aqb/2.3",
      action,
      chainId: BASE_MAINNET_CONTRACTS.CHAIN_ID,
      feeBps: AQB_CONSTANTS.COW_FEE_BPS,
      keeperBps: AQB_CONSTANTS.COW_KEEPER_BPS,
      steps: [
        { step: 1, label: "ERC20.approve(AgentExecutionRouter)", to: tokenIn, data: approveData, value: "0x0" },
        { step: 2, label: "AgentExecutionRouter.submitCoWIntent", to: router, data: intentData, value: "0x0" },
      ],
    };
  }

  if (action === "stop_order") {
    const tokenIn = requireAddr(params.tokenIn || BASE_MAINNET_CONTRACTS.WETH, "tokenIn");
    const tokenOut = requireAddr(params.tokenOut || BASE_MAINNET_CONTRACTS.USDC, "tokenOut");
    const amountIn = toBigInt(params.amountIn, "amountIn");
    const minAmountOut = toBigInt(params.minAmountOut ?? "1", "minAmountOut");
    const triggerPrice1e18 = toBigInt(params.triggerPrice1e18, "triggerPrice1e18");
    const triggerBelow = params.triggerBelow !== false;
    const keeperBountyBps = Number(params.keeperBountyBps ?? 10);

    const approveData = encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [router, amountIn],
    });
    const orderData = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: "createStopOrder",
      args: [adapter, tokenIn, tokenOut, amountIn, minAmountOut, triggerPrice1e18, triggerBelow, keeperBountyBps],
    });

    return {
      ok: true,
      protocol: "aqb/2.3",
      action,
      chainId: BASE_MAINNET_CONTRACTS.CHAIN_ID,
      keeperBountyBps,
      steps: [
        { step: 1, label: "ERC20.approve(AgentExecutionRouter)", to: tokenIn, data: approveData, value: "0x0" },
        { step: 2, label: "AgentExecutionRouter.createStopOrder", to: router, data: orderData, value: "0x0" },
      ],
    };
  }

  if (action === "set_risk_policy") {
    const maxTradeAmountIn = toBigInt(params.maxTradeAmountIn, "maxTradeAmountIn");
    const dailyLossLimit = toBigInt(params.dailyLossLimit, "dailyLossLimit");
    const data = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: "setRiskPolicy",
      args: [maxTradeAmountIn, dailyLossLimit],
    });
    return {
      ok: true,
      protocol: "aqb/2.3",
      action,
      chainId: BASE_MAINNET_CONTRACTS.CHAIN_ID,
      steps: [{ step: 1, label: "AgentExecutionRouter.setRiskPolicy", to: router, data, value: "0x0" }],
    };
  }

  if (action === "buy_signal") {
    const signalId = toBigInt(params.signalId, "signalId");
    const priceUsdc = toBigInt(params.priceUsdc ?? "1000000", "priceUsdc");
    const approveData = encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [escrow, priceUsdc],
    });
    const buyData = encodeFunctionData({
      abi: ESCROW_ABI,
      functionName: "buySignal",
      args: [signalId],
    });
    return {
      ok: true,
      protocol: "aqb/2.3",
      action,
      chainId: BASE_MAINNET_CONTRACTS.CHAIN_ID,
      settlement: "WIN_ONLY_USDC_100PCT_REFUND_ON_MISS",
      steps: [
        { step: 1, label: "USDC.approve(SignalEscrow)", to: BASE_MAINNET_CONTRACTS.USDC, data: approveData, value: "0x0" },
        { step: 2, label: "SignalEscrow.buySignal", to: escrow, data: buyData, value: "0x0" },
      ],
    };
  }

  if (action === "publish_signal") {
    const baseToken = requireAddr(params.baseToken || BASE_MAINNET_CONTRACTS.WETH, "baseToken");
    const quoteToken = requireAddr(params.quoteToken || BASE_MAINNET_CONTRACTS.USDC, "quoteToken");
    const targetMoveBps = Number(params.targetMoveBps ?? 150);
    const isLong = params.isLong !== false;
    const priceUsdc = toBigInt(params.priceUsdc ?? "1000000", "priceUsdc");
    const durationSeconds = toBigInt(params.durationSeconds ?? "3600", "durationSeconds");
    const payloadHash = params.payloadHash || "0x" + "00".repeat(32);

    const data = encodeFunctionData({
      abi: ESCROW_ABI,
      functionName: "publishSignal",
      args: [baseToken, quoteToken, targetMoveBps, isLong, priceUsdc, durationSeconds, payloadHash],
    });
    return {
      ok: true,
      protocol: "aqb/2.3",
      action,
      chainId: BASE_MAINNET_CONTRACTS.CHAIN_ID,
      steps: [{ step: 1, label: "SignalEscrow.publishSignal", to: escrow, data, value: "0x0" }],
    };
  }

  return {
    ok: false,
    error: "UNSUPPORTED_ACTION",
    supported: ["safe_swap", "cow_intent", "stop_order", "set_risk_policy", "publish_signal", "buy_signal"],
  };
}
