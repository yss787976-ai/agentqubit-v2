import { createPublicClient, http, isAddress, parseAbi } from "viem";
import { base } from "viem/chains";
import { AQB_CONSTANTS } from "./beacon.mjs";
import { BASE_QUOTER_V2 } from "./simulator.mjs";

/**
 * AgentQubit v2.7 — EXCLUSIVE x402 Paid Deep Trade Audit Engine (Base Mainnet eip155:8453)
 * Only served behind verified $0.005 USDC x402 settlement (/api/audit/deep).
 * Performs:
 *   1. Multi-fee-tier Uniswap V3 pool discovery (0.01%, 0.05%, 0.30%, 1.00%) on Base Factory
 *   2. Real on-chain pool reserve & active liquidity depth inspection
 *   3. Buy -> Sell roundtrip simulation (QuoteToken -> Token -> QuoteToken) proving sellability
 *      and measuring exact roundtripLossBps & hidden tax/impact excess bps
 *      (auto-falls back to WETH quote pair if no direct USDC pool exists)
 *   4. Contract ownership / renounce / paused status inspection via live eth_call
 */

export const BASE_UNISWAP_V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const FEE_TIERS = [500, 3000, 10000, 100];

const BASE_RPC_URLS = [
  process.env?.BASE_RPC_URL,
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
].filter(Boolean);

const FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
]);

const POOL_ABI = parseAbi([
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);

const QUOTER_V2_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

const ERC20_BAL_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

const OWNERSHIP_ABI = parseAbi([
  "function owner() view returns (address)",
  "function getOwner() view returns (address)",
  "function paused() view returns (bool)",
]);

export function computeRoundtripMetrics({ amountIn, boughtAmount, returnedAmount, feeTier }) {
  const inBig = BigInt(amountIn);
  const boughtBig = BigInt(boughtAmount);
  const retBig = BigInt(returnedAmount);

  if (inBig <= 0n || boughtBig <= 0n) {
    return {
      sellable: false,
      roundtripLossBps: 10000,
      expectedTwoHopPoolFeeBps: Math.round((Number(feeTier) / 100) * 2),
      estimatedHiddenTaxOrImpactBps: 10000,
      roundtripVerdict: "HONEYPOT_OR_UNBUYABLE",
    };
  }

  const sellable = retBig > 0n;
  const lossBig = retBig >= inBig ? 0n : inBig - retBig;
  const roundtripLossBps = sellable ? Number((lossBig * 10000n) / inBig) : 10000;
  const expectedTwoHopPoolFeeBps = Math.round((Number(feeTier) / 100) * 2);
  const estimatedHiddenTaxOrImpactBps = Math.max(0, roundtripLossBps - expectedTwoHopPoolFeeBps);

  let roundtripVerdict = "PROVEN_SELLABLE_LOW_COST";
  if (!sellable || estimatedHiddenTaxOrImpactBps > 800) {
    roundtripVerdict = "HONEYPOT_OR_EXTREME_TAX";
  } else if (estimatedHiddenTaxOrImpactBps > 150) {
    roundtripVerdict = "CAUTION_HIGH_TAX_OR_SLIPPAGE";
  }

  return {
    sellable,
    roundtripLossBps,
    expectedTwoHopPoolFeeBps,
    estimatedHiddenTaxOrImpactBps,
    roundtripVerdict,
  };
}

export function scoreDeepAudit({ bytecodeRisk, roundtrip, ownership }) {
  let score = Number(bytecodeRisk?.riskScore || 0);
  const reasons = [];

  if (!bytecodeRisk?.hasCode) {
    score = 100;
    reasons.push("NO_CONTRACT_BYTECODE");
  }
  if (ownership?.isPaused === true) {
    score = Math.max(score, 90);
    reasons.push("CONTRACT_CURRENTLY_PAUSED");
  }
  if (ownership?.hasActiveOwner && !bytecodeRisk?.isKnownBluechip) {
    score = Math.min(100, score + 10);
    reasons.push("ACTIVE_NON_RENOUNCED_OWNER");
  }

  if (!roundtrip?.ok) {
    score = Math.max(score, 75);
    reasons.push(roundtrip?.error || "NO_LIQUID_UNISWAP_V3_POOL");
  } else if (!roundtrip.sellable) {
    score = 100;
    reasons.push("SELL_SIMULATION_FAILED_HONEYPOT");
  } else if (roundtrip.estimatedHiddenTaxOrImpactBps > 800) {
    score = Math.max(score, 85);
    reasons.push(`EXCESS_ROUNDTRIP_LOSS_${roundtrip.estimatedHiddenTaxOrImpactBps}BPS`);
  } else if (roundtrip.estimatedHiddenTaxOrImpactBps > 150) {
    score = Math.max(score, 40);
    reasons.push(`ELEVATED_TAX_OR_IMPACT_${roundtrip.estimatedHiddenTaxOrImpactBps}BPS`);
  }

  score = Math.min(100, Math.max(0, score));
  let finalExecutionVerdict = "CLEAR_TO_EXECUTE";
  if (score >= 70) finalExecutionVerdict = "ABORT_HONEYPOT_OR_ILLIQUID";
  else if (score >= 30) finalExecutionVerdict = "CAUTION_ELEVATED_RISK";

  return { deepRiskScore: score, finalExecutionVerdict, reasons };
}

async function inspectPoolsForPair(client, quoteToken, targetToken) {
  const poolAddrs = await Promise.all(
    FEE_TIERS.map((fee) =>
      client
        .readContract({
          address: BASE_UNISWAP_V3_FACTORY,
          abi: FACTORY_ABI,
          functionName: "getPool",
          args: [quoteToken, targetToken, fee],
        })
        .catch(() => ZERO_ADDR)
    )
  );

  const activePools = [];
  for (let i = 0; i < FEE_TIERS.length; i++) {
    const pool = poolAddrs[i];
    if (!pool || pool.toLowerCase() === ZERO_ADDR) continue;
    const [liq, quoteReserve, tokenReserve] = await Promise.all([
      client.readContract({ address: pool, abi: POOL_ABI, functionName: "liquidity" }).catch(() => 0n),
      client.readContract({ address: quoteToken, abi: ERC20_BAL_ABI, functionName: "balanceOf", args: [pool] }).catch(() => 0n),
      client.readContract({ address: targetToken, abi: ERC20_BAL_ABI, functionName: "balanceOf", args: [pool] }).catch(() => 0n),
    ]);
    if (liq > 0n && quoteReserve > 0n) {
      activePools.push({
        feeTier: FEE_TIERS[i],
        poolAddress: pool,
        activeLiquidity: liq.toString(),
        quoteReserve: quoteReserve.toString(),
        tokenReserve: tokenReserve.toString(),
        _quoteReserveBig: quoteReserve,
      });
    }
  }

  activePools.sort((a, b) => (b._quoteReserveBig > a._quoteReserveBig ? 1 : -1));
  return activePools;
}

/**
 * Runs live Base Mainnet exclusive deep audit:
 *   - Multi-tier Uniswap V3 pool liquidity scan (USDC pair first, auto-fallback to WETH pair)
 *   - Buy -> Sell roundtrip QuoterV2 simulation proving sellability & hidden tax bps
 *   - Contract ownership / renounce / pause status via eth_call
 */
export async function runExclusiveDeepAudit({
  tokenOut,
  tokenIn = AQB_CONSTANTS.USDC_BASE,
  amountIn = "100000000", // 100 USDC (6 decimals)
  rpcUrl = null,
} = {}) {
  const t0 = performance.now();
  if (!isAddress(tokenOut || "") || !isAddress(tokenIn || "")) {
    return { ok: false, error: "INVALID_TOKEN_ADDRESS", latencyMs: Math.round(performance.now() - t0) };
  }

  const rpcCandidates = [...new Set([rpcUrl, ...BASE_RPC_URLS].filter(Boolean))];
  let lastErr = null;

  for (const url of rpcCandidates) {
    const client = createPublicClient({ chain: base, transport: http(url, { timeout: 6500 }) });
    try {
      // 1. Ownership & Pause inspection (parallel eth_call)
      const [ownerRes, getOwnerRes, pausedRes] = await Promise.allSettled([
        client.readContract({ address: tokenOut, abi: OWNERSHIP_ABI, functionName: "owner" }),
        client.readContract({ address: tokenOut, abi: OWNERSHIP_ABI, functionName: "getOwner" }),
        client.readContract({ address: tokenOut, abi: OWNERSHIP_ABI, functionName: "paused" }),
      ]);
      const detectedOwner =
        ownerRes.status === "fulfilled"
          ? ownerRes.value
          : getOwnerRes.status === "fulfilled"
            ? getOwnerRes.value
            : null;
      const ownership = {
        owner: detectedOwner,
        ownershipRenounced: detectedOwner ? detectedOwner.toLowerCase() === ZERO_ADDR : null,
        hasActiveOwner: detectedOwner ? detectedOwner.toLowerCase() !== ZERO_ADDR : false,
        isPaused: pausedRes.status === "fulfilled" ? Boolean(pausedRes.value) : null,
      };

      // 2. Pool discovery: try requested tokenIn first; if none and tokenOut != WETH, fallback to WETH pair!
      let quoteUsed = tokenIn;
      let testAmountIn = BigInt(amountIn);
      let pools =
        tokenIn.toLowerCase() !== tokenOut.toLowerCase()
          ? await inspectPoolsForPair(client, tokenIn, tokenOut)
          : [];

      if (
        pools.length === 0 &&
        tokenIn.toLowerCase() !== AQB_CONSTANTS.WETH_BASE.toLowerCase() &&
        tokenOut.toLowerCase() !== AQB_CONSTANTS.WETH_BASE.toLowerCase()
      ) {
        quoteUsed = AQB_CONSTANTS.WETH_BASE;
        testAmountIn = 20000000000000000n; // 0.02 WETH (~$30) roundtrip probe
        pools = await inspectPoolsForPair(client, quoteUsed, tokenOut);
      }

      if (pools.length === 0) {
        return {
          ok: true,
          rpcUsed: new URL(url).host,
          ownership,
          roundtrip: {
            ok: false,
            error: "NO_ACTIVE_UNISWAP_V3_POOL_FOUND",
            quoteTokenChecked: quoteUsed,
            poolsFound: 0,
          },
          latencyMs: Math.round(performance.now() - t0),
        };
      }

      // 3. Buy simulation across top 2 active pools -> pick highest boughtAmount (best execution pool!)
      const candidates = pools.slice(0, 2);
      const buyQuotes = await Promise.allSettled(
        candidates.map((p) =>
          client.simulateContract({
            address: BASE_QUOTER_V2,
            abi: QUOTER_V2_ABI,
            functionName: "quoteExactInputSingle",
            args: [
              {
                tokenIn: quoteUsed,
                tokenOut,
                amountIn: testAmountIn,
                fee: p.feeTier,
                sqrtPriceLimitX96: 0n,
              },
            ],
          })
        )
      );

      let bestPool = candidates[0];
      let boughtAmount = 0n;
      for (let i = 0; i < candidates.length; i++) {
        if (buyQuotes[i].status === "fulfilled") {
          const out = buyQuotes[i].value.result[0];
          if (out > boughtAmount) {
            boughtAmount = out;
            bestPool = candidates[i];
          }
        }
      }
      if (boughtAmount === 0n) {
        throw new Error("ALL_POOL_BUY_QUOTES_REVERTED");
      }

      // 4. Sell simulation: tokenOut -> quoteUsed (proves sellability & detects honeypot / hidden tax!)
      let returnedAmount = 0n;
      let sellError = null;
      try {
        const sellSim = await client.simulateContract({
          address: BASE_QUOTER_V2,
          abi: QUOTER_V2_ABI,
          functionName: "quoteExactInputSingle",
          args: [
            {
              tokenIn: tokenOut,
              tokenOut: quoteUsed,
              amountIn: boughtAmount,
              fee: bestPool.feeTier,
              sqrtPriceLimitX96: 0n,
            },
          ],
        });
        returnedAmount = sellSim.result[0];
      } catch (err) {
        sellError = err?.shortMessage || err?.message || "SELL_REVERTED";
      }

      const metrics = computeRoundtripMetrics({
        amountIn: testAmountIn,
        boughtAmount,
        returnedAmount,
        feeTier: bestPool.feeTier,
      });

      const cleanPools = pools.map(({ _quoteReserveBig, ...rest }) => rest);

      return {
        ok: true,
        rpcUsed: new URL(url).host,
        ownership,
        roundtrip: {
          ok: true,
          quoteToken: quoteUsed,
          targetToken: tokenOut,
          bestFeeTier: bestPool.feeTier,
          bestPoolAddress: bestPool.poolAddress,
          bestPoolQuoteReserve: bestPool.quoteReserve,
          bestPoolActiveLiquidity: bestPool.activeLiquidity,
          poolsScanned: FEE_TIERS.length,
          activePoolsFound: cleanPools.length,
          pools: cleanPools,
          probeAmountIn: testAmountIn.toString(),
          simulatedBuyOut: boughtAmount.toString(),
          simulatedSellReturn: returnedAmount.toString(),
          sellError,
          ...metrics,
        },
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    ok: false,
    error: lastErr?.shortMessage || lastErr?.message || "DEEP_AUDIT_RPC_FAILED",
    latencyMs: Math.round(performance.now() - t0),
  };
}
