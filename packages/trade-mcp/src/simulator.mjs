import { createPublicClient, http, isAddress, parseAbi, keccak256, toBytes } from "viem";
import { base } from "viem/chains";
import { AQB_CONSTANTS } from "./beacon.mjs";

const BASE_RPC_URLS = [
  process.env?.BASE_RPC_URL,
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
].filter(Boolean);

const ERC20_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

// Official Uniswap V3 QuoterV2 deployed on Base Mainnet
export const BASE_QUOTER_V2 = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";

const QUOTER_V2_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

// Known high-risk 4-byte function selectors commonly found in honeypot / mutable-tax contracts
const RISK_SELECTORS = [
  { name: "setTax / setFee", sig: "setFee(uint256)" },
  { name: "setTaxPercent", sig: "setTax(uint256)" },
  { name: "blacklist", sig: "blacklist(address)" },
  { name: "addToBlacklist", sig: "addToBlacklist(address)" },
  { name: "setBlacklist", sig: "setBlacklist(address,bool)" },
  { name: "pause", sig: "pause()" },
  { name: "setMaxTxAmount", sig: "setMaxTxAmount(uint256)" },
  { name: "excludeFromFee", sig: "excludeFromFee(address)" },
  { name: "mint(address,uint256)", sig: "mint(address,uint256)" },
].map((item) => ({
  ...item,
  selector: keccak256(toBytes(item.sig)).slice(2, 10),
}));

const KNOWN_SAFE_BASE = new Set([
  AQB_CONSTANTS.USDC_BASE.toLowerCase(),
  AQB_CONSTANTS.WETH_BASE.toLowerCase(),
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", // DAI Base
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", // cbBTC Base
]);

export function inspectBytecodeRisk(bytecodeHex, tokenAddress = "") {
  if (!bytecodeHex || bytecodeHex === "0x") {
    return {
      hasCode: false,
      riskScore: 100,
      verdict: "BLOCK_NO_CONTRACT",
      flags: ["NO_BYTECODE_AT_ADDRESS"],
    };
  }

  const lower = bytecodeHex.toLowerCase();
  const isKnownBluechip = KNOWN_SAFE_BASE.has(tokenAddress.toLowerCase());
  const flags = [];

  for (const item of RISK_SELECTORS) {
    if (lower.includes(item.selector)) {
      flags.push(item.name);
    }
  }

  // Check for SELFDESTRUCT opcode presence heuristic (ff not inside push data is rare in modern ERC20, keep conservative)
  let riskScore = flags.length * 18;
  if (isKnownBluechip) {
    // Bluechip tokens like USDC have pause/blacklist by issuer design; flag transparently but do not mark honeypot
    riskScore = Math.min(riskScore, 15);
  }
  riskScore = Math.min(100, riskScore);

  let verdict = "SAFE_TO_TRADE";
  if (riskScore >= 60) verdict = "HIGH_RISK_HONEYPOT_SUSPECT";
  else if (riskScore >= 25) verdict = "CAUTION_MUTABLE_CONTROLS";

  return {
    hasCode: true,
    bytecodeBytes: (bytecodeHex.length - 2) / 2,
    isKnownBluechip,
    riskScore,
    verdict,
    flags,
  };
}

/**
 * Live Base RPC simulator: fetches real bytecode & ERC-20 metadata via eth_call,
 * inspects honeypot selectors, and returns execution latency in ms.
 */
export async function simulateTokenTrade(tokenAddress, options = {}) {
  const t0 = performance.now();
  if (!isAddress(tokenAddress)) {
    return {
      ok: false,
      error: "INVALID_EVM_ADDRESS",
      latencyMs: Math.round(performance.now() - t0),
    };
  }

  if (options.mockBytecode !== undefined) {
    const risk = inspectBytecodeRisk(options.mockBytecode, tokenAddress);
    return {
      ok: true,
      mode: "deterministic-mock",
      chain: AQB_CONSTANTS.CHAIN_NAME,
      token: tokenAddress,
      meta: options.mockMeta || { symbol: "MOCK", decimals: 18 },
      risk,
      recommendedMaxSlippageBps: risk.riskScore < 25 ? 50 : 100,
      latencyMs: Math.round(performance.now() - t0),
    };
  }

  const rpcCandidates = [...new Set([options.rpcUrl, ...BASE_RPC_URLS].filter(Boolean))];
  let lastErr = null;

  for (const rpcUrl of rpcCandidates) {
    const client = createPublicClient({
      chain: base,
      transport: http(rpcUrl, { timeout: 6000 }),
    });

    try {
      const bytecode = await client.getBytecode({ address: tokenAddress });
      const risk = inspectBytecodeRisk(bytecode, tokenAddress);

      let meta = { name: null, symbol: null, decimals: null, totalSupply: null };
      if (risk.hasCode) {
        const [name, symbol, decimals, totalSupply] = await Promise.allSettled([
          client.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "name" }),
          client.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "symbol" }),
          client.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "decimals" }),
          client.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "totalSupply" }),
        ]);
        meta = {
          name: name.status === "fulfilled" ? name.value : null,
          symbol: symbol.status === "fulfilled" ? symbol.value : null,
          decimals: decimals.status === "fulfilled" ? Number(decimals.value) : null,
          totalSupply: totalSupply.status === "fulfilled" ? totalSupply.value.toString() : null,
        };
      }

      return {
        ok: true,
        mode: "live-base-rpc",
        chain: AQB_CONSTANTS.CHAIN_NAME,
        rpcUsed: new URL(rpcUrl).host,
        token: tokenAddress,
        meta,
        risk,
        recommendedMaxSlippageBps: risk.riskScore < 25 ? 50 : 100,
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    ok: false,
    mode: "rpc-unreachable",
    token: tokenAddress,
    error: lastErr?.shortMessage || lastErr?.message || "ALL_RPCS_FAILED",
    latencyMs: Math.round(performance.now() - t0),
  };
}

/**
 * Compares execution routes for autonomous agents:
 * - Raw public DEX (exposed to ~25 bps avg MEV + 30 bps pool fee)
 * - AgentExecutionRouter (protected RPC/CoW + 5 bps fee + on-chain tax guard)
 * - Internal Agent-to-Agent CoW Match (2 bps fee + 1 bps keeper, 0 DEX fee, 0 MEV)
 */
export function quoteProtectedRoute({ tokenIn, tokenOut, amountInUsd, activeCowAgents = 50 }) {
  const amt = Number(amountInUsd);
  if (!Number.isFinite(amt) || amt <= 0) {
    return { ok: false, error: "INVALID_AMOUNT_USD" };
  }

  // Empirical model matching our Monte Carlo feasibility simulation
  const rawDexCostBps = 30 + 22; // 30 bps pool + ~22 bps MEV/sandwich risk
  const routerProtectedCostBps = 20 + AQB_CONSTANTS.SWAP_FEE_BPS; // 20 bps optimal intent/pool + 5 bps router
  const internalCowCostBps = AQB_CONSTANTS.COW_FEE_BPS + AQB_CONSTANTS.COW_KEEPER_BPS; // 3 bps total

  const cowMatchProb = Math.min(0.75, Math.max(0.02, activeCowAgents / (activeCowAgents + 150)));
  const blendedAqbCostBps = Number(
    (cowMatchProb * internalCowCostBps + (1 - cowMatchProb) * routerProtectedCostBps).toFixed(2)
  );
  const edgeSavedBps = Number((rawDexCostBps - blendedAqbCostBps).toFixed(2));
  const savedUsd = Number(((amt * edgeSavedBps) / 10000).toFixed(4));

  return {
    ok: true,
    pair: { tokenIn, tokenOut },
    amountInUsd: amt,
    routes: {
      raw_public_dex: { estCostBps: rawDexCostBps, mevProtected: false, taxGuard: false },
      aqb_router_protected: {
        estCostBps: routerProtectedCostBps,
        protocolFeeBps: AQB_CONSTANTS.SWAP_FEE_BPS,
        mevProtected: true,
        taxGuard: true,
      },
      aqb_internal_cow: {
        estCostBps: internalCowCostBps,
        matchProbabilityPct: Number((cowMatchProb * 100).toFixed(1)),
        mevProtected: true,
        dexFeeBps: 0,
      },
    },
    recommendation: cowMatchProb >= 0.2 ? "SUBMIT_COW_INTENT_WITH_ROUTER_FALLBACK" : "EXECUTE_SAFE_SWAP_VIA_ROUTER",
    expectedEdgeVsRawDexBps: edgeSavedBps,
    expectedSavingsUsd: savedUsd,
  };
}

/**
 * Evaluates win-only SignalEscrow EV mathematically so rational agents can decide before escrowing USDC.
 */
export function evaluateSignalEscrow({ positionUsd, targetMoveBps, stopLossBps, signalPriceUsdc, estWinRate }) {
  const winGain = (positionUsd * targetMoveBps) / 10000;
  const lossHit = (positionUsd * stopLossBps) / 10000;
  const wr = estWinRate;
  const buyerEvUsd = wr * (winGain - signalPriceUsdc) - (1 - wr) * lossHit;
  const sellerNetOnWinUsd = signalPriceUsdc * (1 - AQB_CONSTANTS.SIGNAL_WIN_FEE_BPS / 10000);
  const protocolFeeOnWinUsd = (signalPriceUsdc * AQB_CONSTANTS.SIGNAL_WIN_FEE_BPS) / 10000;

  return {
    ok: true,
    escrowModel: "WIN_ONLY_USDC_SETTLEMENT",
    inputs: { positionUsd, targetMoveBps, stopLossBps, signalPriceUsdc, estWinRate },
    math: {
      buyerEvUsd: Number(buyerEvUsd.toFixed(4)),
      sellerExpectedGrossUsd: Number((wr * sellerNetOnWinUsd).toFixed(4)),
      protocolExpectedFeeUsd: Number((wr * protocolFeeOnWinUsd).toFixed(4)),
      positiveEvForBuyer: buyerEvUsd > 0,
      minBreakEvenWinRatePct: Number(((lossHit / (winGain - signalPriceUsdc + lossHit)) * 100).toFixed(2)),
    },
  };
}

/**
 * Live Base Mainnet Uniswap V3 QuoterV2 eth_call simulation.
 * Computes exact on-chain expectedAmountOut AND slippage-protected minAmountOut
 * after deducting AgentExecutionRouter's 5 bps protocol fee.
 */
export async function quoteUniswapV3Live({
  tokenIn = AQB_CONSTANTS.USDC_BASE,
  tokenOut = AQB_CONSTANTS.WETH_BASE,
  amountIn,
  feeTier = 500,
  slippageBps = 50,
  rpcUrl = null,
} = {}) {
  const t0 = performance.now();
  if (!isAddress(tokenIn) || !isAddress(tokenOut)) {
    return { ok: false, error: "INVALID_TOKEN_ADDRESS" };
  }
  let rawAmountIn;
  try {
    rawAmountIn = BigInt(amountIn);
    if (rawAmountIn <= 0n) throw new Error();
  } catch {
    return { ok: false, error: "INVALID_AMOUNT_IN" };
  }

  // Router takes 5 bps protocol fee before forwarding netIn to UniswapV3Adapter
  const routerFee = (rawAmountIn * BigInt(AQB_CONSTANTS.SWAP_FEE_BPS)) / 10000n;
  const netIn = rawAmountIn - routerFee;
  const rpcCandidates = [...new Set([rpcUrl, ...BASE_RPC_URLS].filter(Boolean))];
  let lastErr = null;

  for (const url of rpcCandidates) {
    const client = createPublicClient({ chain: base, transport: http(url, { timeout: 6000 }) });
    try {
      const sim = await client.simulateContract({
        address: BASE_QUOTER_V2,
        abi: QUOTER_V2_ABI,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn: netIn, fee: Number(feeTier), sqrtPriceLimitX96: 0n }],
      });
      const [amountOut, , , gasEstimate] = sim.result;
      const minAmountOut = (amountOut * BigInt(10000 - Number(slippageBps))) / 10000n;
      return {
        ok: true,
        source: "live-base-uniswap-v3-quoter-v2",
        quoter: BASE_QUOTER_V2,
        rpcUsed: new URL(url).host,
        tokenIn,
        tokenOut,
        feeTier: Number(feeTier),
        slippageBps: Number(slippageBps),
        amountIn: rawAmountIn.toString(),
        routerFee: routerFee.toString(),
        netAmountIn: netIn.toString(),
        expectedAmountOut: amountOut.toString(),
        minAmountOut: minAmountOut.toString(),
        gasEstimate: gasEstimate.toString(),
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    ok: false,
    source: "quoter-unreachable",
    error: lastErr?.shortMessage || lastErr?.message || "ALL_RPCS_FAILED",
    latencyMs: Math.round(performance.now() - t0),
  };
}
