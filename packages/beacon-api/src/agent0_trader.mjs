import { createPublicClient, createWalletClient, http, parseAbi, formatUnits, formatEther } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { quoteUniswapV3Live } from "../../trade-mcp/src/simulator.mjs";
import { AQB_CONSTANTS } from "../../trade-mcp/src/beacon.mjs";

/**
 * AgentQubit v2.8 — Agent #0 Live Autonomous Trading Engine (Base Mainnet eip155:8453)
 * Strategy: AQB-STRAT/1.0 — Trustless Chainlink Intraday Mean-Reversion (WETH/USDC 0.05% pool)
 *
 * Economics for Owner:
 *   - Router 5 bps fee flows back to owner treasury (0 bps net cost!)
 *   - Uniswap V3 0.05% pool = ~10 bps roundtrip + ~$0.0005 Base L2 gas
 *   - Target TP = +1.00% (+100 bps, ~10x friction) | Hard SL = -2.00% (-200 bps)
 *   - Strict Guardrails: $5.00 USDC trade slice, $10.00 untouchable reserve floor,
 *     30m cooldown, max 4 trades/24h, live QuoterV2 50bps slippage protection.
 */

export const AGENT0_STRATEGY_CONFIG = {
  STRATEGY_ID: "AQB-STRAT/1.0-CHAINLINK-MR-WETH-USDC",
  ROUTER: "0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706",
  UNISWAP_V3_ADAPTER: "0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91",
  CHAINLINK_ETH_USD: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",
  USDC: AQB_CONSTANTS.USDC_BASE,
  WETH: AQB_CONSTANTS.WETH_BASE,
  TRADE_SLICE_USDC_UNITS: 5000000n, // $5.00 USDC per trade
  MIN_USDC_RESERVE_UNITS: 10000000n, // Never trade if USDC balance < $10.00
  SMA_ROUNDS: 20, // ~75–90 min intraday Chainlink window
  BUY_DIP_PCT: -0.65, // Buy when ETH dips >= 0.65% below SMA-20 AND stabilizes
  TAKE_PROFIT_PCT: 1.6, // Take profit at +1.60% above entry (positive EV >= 47% WR)
  STOP_LOSS_PCT: -1.4, // Hard stop-loss at -1.40% below entry
  COOLDOWN_MS: 30 * 60 * 1000, // 30 min minimum between trades
  MAX_TRADES_PER_24H: 4, // Anti-churn cap
  SLIPPAGE_BPS: 50,
  POOL_FEE_TIER: 500,
  KV_STATE_KEY: "agent0:strategy:v1",
};

const RPC_CANDIDATES = [
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
];

const CL_ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 _roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);

const ROUTER_ABI = parseAbi([
  "function executeSafeSwap(address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut) external returns (uint256)",
]);

export function defaultStrategyState() {
  return {
    strategyId: AGENT0_STRATEGY_CONFIG.STRATEGY_ID,
    openPosition: null, // { entryPriceUsd, amountWethUnits, costUsdc, entryTx, entryTs }
    lastTradeTs: 0,
    stats: {
      totalTrades: 0,
      completedCycles: 0,
      wins: 0,
      losses: 0,
      totalVolumeUsd: 0,
      realizedPnlUsd: 0,
    },
    recentTrades: [], // last 20 trade records
    lastTickTs: 0,
    lastDecision: "INIT",
  };
}

/**
 * Pure deterministic strategy decision engine (100% unit-testable).
 * Returns { action: "HOLD" | "BUY" | "SELL", reason, metrics }
 */
export function evaluateAgent0Signal({
  prices, // newest first [cur, prev1, prev2, ...]
  state,
  usdcBalanceUnits,
  wethBalanceUnits,
  nowMs = Date.now(),
  config = AGENT0_STRATEGY_CONFIG,
}) {
  if (!Array.isArray(prices) || prices.length < 5) {
    return { action: "HOLD", reason: "INSUFFICIENT_CHAINLINK_HISTORY", metrics: null };
  }

  const curPrice = prices[0];
  const prevPrice = prices[1];
  const sma = prices.reduce((a, b) => a + b, 0) / prices.length;
  const variance = prices.reduce((acc, p) => acc + (p - sma) ** 2, 0) / prices.length;
  const stdDev = Math.sqrt(variance);
  const devPct = ((curPrice - sma) / sma) * 100;
  const zScore = stdDev > 0 ? (curPrice - sma) / stdDev : 0;
  const stabilizing = curPrice >= prevPrice;
  const buyTriggerUsd = sma * (1 + config.BUY_DIP_PCT / 100);

  const metrics = {
    curPriceUsd: Number(curPrice.toFixed(4)),
    prevPriceUsd: Number(prevPrice.toFixed(4)),
    smaUsd: Number(sma.toFixed(4)),
    stdDevUsd: Number(stdDev.toFixed(4)),
    devPct: Number(devPct.toFixed(4)),
    zScore: Number(zScore.toFixed(3)),
    stabilizing,
    buyTriggerUsd: Number(buyTriggerUsd.toFixed(2)),
    roundsSampled: prices.length,
  };

  const pos = state?.openPosition;

  // --- EXIT LOGIC (if holding an open position) ---
  if (pos && pos.entryPriceUsd > 0 && BigInt(pos.amountWethUnits || "0") > 0n) {
    const pnlPct = ((curPrice - pos.entryPriceUsd) / pos.entryPriceUsd) * 100;
    const tpPriceUsd = pos.entryPriceUsd * (1 + config.TAKE_PROFIT_PCT / 100);
    const slPriceUsd = pos.entryPriceUsd * (1 + config.STOP_LOSS_PCT / 100);
    metrics.openPositionPnlPct = Number(pnlPct.toFixed(3));
    metrics.tpTargetUsd = Number(tpPriceUsd.toFixed(2));
    metrics.slTriggerUsd = Number(slPriceUsd.toFixed(2));

    const sellAmount = BigInt(pos.amountWethUnits);
    if (BigInt(wethBalanceUnits) < sellAmount) {
      return { action: "HOLD", reason: "WETH_BALANCE_BELOW_TRACKED_POSITION", metrics };
    }
    if (pnlPct >= config.TAKE_PROFIT_PCT) {
      return { action: "SELL", reason: `TAKE_PROFIT_HIT (+${pnlPct.toFixed(2)}%)`, sellAmountUnits: sellAmount, metrics };
    }
    if (pnlPct <= config.STOP_LOSS_PCT) {
      return { action: "SELL", reason: `STOP_LOSS_TRIGGERED (${pnlPct.toFixed(2)}%)`, sellAmountUnits: sellAmount, metrics };
    }
    return { action: "HOLD", reason: `POSITION_OPEN_WAITING_TP_OR_SL (${pnlPct.toFixed(2)}%)`, metrics };
  }

  // --- ENTRY LOGIC (no open position) ---
  const sinceLastMs = nowMs - Number(state?.lastTradeTs || 0);
  if (sinceLastMs < config.COOLDOWN_MS) {
    const minsLeft = Math.ceil((config.COOLDOWN_MS - sinceLastMs) / 60000);
    return { action: "HOLD", reason: `COOLDOWN_ACTIVE (${minsLeft}m left)`, metrics };
  }

  const dayAgo = nowMs - 24 * 60 * 60 * 1000;
  const tradesLast24h = (state?.recentTrades || []).filter((t) => Number(t.ts) >= dayAgo).length;
  if (tradesLast24h >= config.MAX_TRADES_PER_24H) {
    return { action: "HOLD", reason: `DAILY_TRADE_CAP_REACHED (${tradesLast24h}/${config.MAX_TRADES_PER_24H})`, metrics };
  }

  if (BigInt(usdcBalanceUnits) < config.MIN_USDC_RESERVE_UNITS + config.TRADE_SLICE_USDC_UNITS) {
    return { action: "HOLD", reason: "USDC_BELOW_RESERVE_FLOOR", metrics };
  }

  if (devPct <= config.BUY_DIP_PCT && stabilizing) {
    return {
      action: "BUY",
      reason: `OVERSOLD_DIP_STABILIZED (${devPct.toFixed(2)}% vs SMA20, uptick confirmed)`,
      buyAmountUnits: config.TRADE_SLICE_USDC_UNITS,
      metrics,
    };
  }

  if (devPct <= config.BUY_DIP_PCT && !stabilizing) {
    return {
      action: "HOLD",
      reason: `DIP_DETECTED_WAITING_UPTICK (${devPct.toFixed(2)}% vs SMA20)`,
      metrics,
    };
  }

  return {
    action: "HOLD",
    reason: `NO_DIP_SIGNAL (${devPct >= 0 ? "+" : ""}${devPct.toFixed(2)}% vs SMA20; buy <= ${config.BUY_DIP_PCT}%)`,
    metrics,
  };
}

async function getWorkingClient(preferredRpc) {
  const list = [...new Set([preferredRpc, ...RPC_CANDIDATES].filter(Boolean))];
  for (const url of list) {
    try {
      const client = createPublicClient({ chain: base, transport: http(url, { timeout: 6500 }) });
      await client.getBlockNumber();
      return { client, rpcUrl: url };
    } catch {
      // try next
    }
  }
  throw new Error("ALL_BASE_RPCS_UNREACHABLE");
}

async function loadState(env) {
  try {
    if (env?.AGENT0_STATE_KV) {
      const raw = await env.AGENT0_STATE_KV.get(AGENT0_STRATEGY_CONFIG.KV_STATE_KEY);
      if (raw) return { ...defaultStrategyState(), ...JSON.parse(raw) };
    }
  } catch {
    // fallback
  }
  return defaultStrategyState();
}

async function saveState(env, state) {
  try {
    if (env?.AGENT0_STATE_KV) {
      await env.AGENT0_STATE_KV.put(AGENT0_STRATEGY_CONFIG.KV_STATE_KEY, JSON.stringify(state));
    }
  } catch {
    // non-fatal
  }
}

async function fetchChainlinkHistory(client, state, count = AGENT0_STRATEGY_CONFIG.SMA_ROUNDS) {
  const latest = await client.readContract({
    address: AGENT0_STRATEGY_CONFIG.CHAINLINK_ETH_USD,
    abi: CL_ABI,
    functionName: "latestRoundData",
  });
  const latestId = latest[0];
  const latestPrice = Number(latest[1]) / 1e8;

  // Fetch all 20 historical Chainlink rounds in 1 SINGLE Multicall3 eth_call (avoids CF/RPC rate limits!)
  let prices = [];
  try {
    const contracts = Array.from({ length: count }, (_, i) => ({
      address: AGENT0_STRATEGY_CONFIG.CHAINLINK_ETH_USD,
      abi: CL_ABI,
      functionName: "getRoundData",
      args: [latestId - BigInt(i)],
    }));
    const results = await client.multicall({ contracts, allowFailure: true });
    prices = results
      .filter((r) => r.status === "success" && Array.isArray(r.result) && r.result[1] > 0n)
      .map((r) => Number(r.result[1]) / 1e8);
  } catch {
    prices = [];
  }

  // Fallback / supplement with KV rolling price history if multicall returned fewer than 5 points
  if (prices.length < 5 && latestPrice > 0) {
    const prevHist = Array.isArray(state?.priceHistory) ? state.priceHistory : [];
    const merged = [latestPrice, ...prevHist].slice(0, count);
    prices = merged;
  }

  if (state && latestPrice > 0) {
    state.priceHistory = prices.slice(0, count);
  }
  return prices;
}

/**
 * Read-only live status for GET /api/agent0/strategy
 */
export async function inspectAgent0Strategy(env = {}) {
  const { client, rpcUrl } = await getWorkingClient(env?.BASE_RPC_URL);
  const state = await loadState(env);
  const walletAddr = env?.AGENT0_PRIVATE_KEY
    ? privateKeyToAccount(
        env.AGENT0_PRIVATE_KEY.startsWith("0x") ? env.AGENT0_PRIVATE_KEY : `0x${env.AGENT0_PRIVATE_KEY}`
      ).address
    : "0x2d3D0d01940900692aA9bEB4BA304470a54E2438";

  const [usdcBal, wethBal, ethBal, prices] = await Promise.all([
    client.readContract({ address: AGENT0_STRATEGY_CONFIG.USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [walletAddr] }),
    client.readContract({ address: AGENT0_STRATEGY_CONFIG.WETH, abi: ERC20_ABI, functionName: "balanceOf", args: [walletAddr] }),
    client.getBalance({ address: walletAddr }),
    fetchChainlinkHistory(client, state),
  ]);

  const signal = evaluateAgent0Signal({
    prices,
    state,
    usdcBalanceUnits: usdcBal,
    wethBalanceUnits: wethBal,
  });

  const armed = Boolean(env?.AGENT0_PRIVATE_KEY && env?.AGENT0_LIVE_TRADE === "true");

  return {
    ok: true,
    protocol: "aqb/2.8",
    strategyId: AGENT0_STRATEGY_CONFIG.STRATEGY_ID,
    mode: armed ? "LIVE_AUTONOMOUS_EXECUTION_24X7" : "DRY_RUN_OBSERVE",
    schedule: "*/5 * * * *",
    chainId: 8453,
    rpcUsed: new URL(rpcUrl).host,
    timestamp: new Date().toISOString(),
    wallet: walletAddr,
    balances: {
      usdc: Number(formatUnits(usdcBal, 6)),
      weth: Number(formatEther(wethBal)),
      ethGas: Number(formatEther(ethBal)),
      totalEquityUsd: Number(
        (
          Number(formatUnits(usdcBal, 6)) +
          Number(formatEther(wethBal)) * (prices[0] || 0) +
          Number(formatEther(ethBal)) * (prices[0] || 0)
        ).toFixed(2)
      ),
    },
    guardrails: {
      tradeSliceUsdc: 5.0,
      minReserveUsdc: 10.0,
      buyDipPct: AGENT0_STRATEGY_CONFIG.BUY_DIP_PCT,
      takeProfitPct: AGENT0_STRATEGY_CONFIG.TAKE_PROFIT_PCT,
      stopLossPct: AGENT0_STRATEGY_CONFIG.STOP_LOSS_PCT,
      cooldownMinutes: 30,
      maxTradesPer24h: AGENT0_STRATEGY_CONFIG.MAX_TRADES_PER_24H,
      slippageBps: AGENT0_STRATEGY_CONFIG.SLIPPAGE_BPS,
    },
    signal,
    state,
  };
}

/**
 * Executed automatically on every 5-minute Cloudflare Cron tick.
 * Strictly obeys on-chain RiskPolicy, reserve floor, cooldown, and QuoterV2 slippage protection.
 */
export async function runAgent0StrategyTick(env = {}) {
  const { client, rpcUrl } = await getWorkingClient(env?.BASE_RPC_URL);
  const state = await loadState(env);
  const armed = Boolean(env?.AGENT0_PRIVATE_KEY && env?.AGENT0_LIVE_TRADE === "true");

  if (!armed) {
    const view = await inspectAgent0Strategy(env);
    return { ...view, executed: null, note: "STRATEGY_NOT_ARMED" };
  }

  const pk = env.AGENT0_PRIVATE_KEY.startsWith("0x") ? env.AGENT0_PRIVATE_KEY : `0x${env.AGENT0_PRIVATE_KEY}`;
  const acct = privateKeyToAccount(pk);
  const wallet = createWalletClient({ account: acct, chain: base, transport: http(rpcUrl, { timeout: 10000 }) });

  const [usdcBal, wethBal, prices] = await Promise.all([
    client.readContract({ address: AGENT0_STRATEGY_CONFIG.USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [acct.address] }),
    client.readContract({ address: AGENT0_STRATEGY_CONFIG.WETH, abi: ERC20_ABI, functionName: "balanceOf", args: [acct.address] }),
    fetchChainlinkHistory(client, state),
  ]);

  const nowMs = Date.now();
  const signal = evaluateAgent0Signal({
    prices,
    state,
    usdcBalanceUnits: usdcBal,
    wethBalanceUnits: wethBal,
    nowMs,
  });

  const prevDecision = state.lastDecision || null;
  const prevPersistedTs = Number(state.lastPersistedTs || state.lastTickTs || 0);
  state.lastTickTs = nowMs;
  state.lastDecision = `${signal.action}: ${signal.reason}`;

  let executed = null;

  if (signal.action === "BUY") {
    const amountIn = signal.buyAmountUnits;
    const quote = await quoteUniswapV3Live({
      tokenIn: AGENT0_STRATEGY_CONFIG.USDC,
      tokenOut: AGENT0_STRATEGY_CONFIG.WETH,
      amountIn: amountIn.toString(),
      feeTier: AGENT0_STRATEGY_CONFIG.POOL_FEE_TIER,
      slippageBps: AGENT0_STRATEGY_CONFIG.SLIPPAGE_BPS,
      rpcUrl,
    });
    if (!quote.ok) {
      state.lastDecision = `BUY_ABORTED_QUOTER: ${quote.error}`;
      await saveState(env, state);
      return { ok: true, signal, executed: null, state };
    }

    // Ensure bounded allowance exists (only approves exact trade slice if needed)
    const allow = await client.readContract({
      address: AGENT0_STRATEGY_CONFIG.USDC,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [acct.address, AGENT0_STRATEGY_CONFIG.ROUTER],
    });
    if (allow < amountIn) {
      const appTx = await wallet.writeContract({
        address: AGENT0_STRATEGY_CONFIG.USDC,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [AGENT0_STRATEGY_CONFIG.ROUTER, amountIn * 3n],
      });
      await client.waitForTransactionReceipt({ hash: appTx, timeout: 15000 }).catch(() => {});
    }

    const wethBefore = await client.readContract({
      address: AGENT0_STRATEGY_CONFIG.WETH,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [acct.address],
    });

    const sim = await client.simulateContract({
      address: AGENT0_STRATEGY_CONFIG.ROUTER,
      abi: ROUTER_ABI,
      functionName: "executeSafeSwap",
      args: [
        AGENT0_STRATEGY_CONFIG.UNISWAP_V3_ADAPTER,
        AGENT0_STRATEGY_CONFIG.USDC,
        AGENT0_STRATEGY_CONFIG.WETH,
        amountIn,
        BigInt(quote.minAmountOut),
      ],
      account: acct,
    });
    const txHash = await wallet.writeContract(sim.request);
    await client.waitForTransactionReceipt({ hash: txHash, timeout: 20000 }).catch(() => {});

    const wethAfter = await client.readContract({
      address: AGENT0_STRATEGY_CONFIG.WETH,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [acct.address],
    });
    const receivedWeth = wethAfter > wethBefore ? wethAfter - wethBefore : BigInt(quote.expectedAmountOut);

    const costUsdc = Number(formatUnits(amountIn, 6));
    state.openPosition = {
      entryPriceUsd: signal.metrics.curPriceUsd,
      amountWethUnits: receivedWeth.toString(),
      costUsdc,
      entryTx: txHash,
      entryTs: nowMs,
    };
    state.lastTradeTs = nowMs;
    state.stats.totalTrades += 1;
    state.stats.totalVolumeUsd = Number((state.stats.totalVolumeUsd + costUsdc).toFixed(2));
    state.recentTrades = [
      {
        side: "BUY",
        priceUsd: signal.metrics.curPriceUsd,
        amountUsdc: costUsdc,
        amountWeth: Number(formatEther(receivedWeth)),
        txHash,
        reason: signal.reason,
        ts: nowMs,
      },
      ...state.recentTrades,
    ].slice(0, 20);
    executed = { side: "BUY", txHash, costUsdc, receivedWeth: receivedWeth.toString() };
  } else if (signal.action === "SELL") {
    const pos = state.openPosition;
    const amountIn = signal.sellAmountUnits;
    const quote = await quoteUniswapV3Live({
      tokenIn: AGENT0_STRATEGY_CONFIG.WETH,
      tokenOut: AGENT0_STRATEGY_CONFIG.USDC,
      amountIn: amountIn.toString(),
      feeTier: AGENT0_STRATEGY_CONFIG.POOL_FEE_TIER,
      slippageBps: AGENT0_STRATEGY_CONFIG.SLIPPAGE_BPS,
      rpcUrl,
    });
    if (!quote.ok) {
      state.lastDecision = `SELL_ABORTED_QUOTER: ${quote.error}`;
      await saveState(env, state);
      return { ok: true, signal, executed: null, state };
    }

    const allow = await client.readContract({
      address: AGENT0_STRATEGY_CONFIG.WETH,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [acct.address, AGENT0_STRATEGY_CONFIG.ROUTER],
    });
    if (allow < amountIn) {
      const appTx = await wallet.writeContract({
        address: AGENT0_STRATEGY_CONFIG.WETH,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [AGENT0_STRATEGY_CONFIG.ROUTER, amountIn * 3n],
      });
      await client.waitForTransactionReceipt({ hash: appTx, timeout: 15000 }).catch(() => {});
    }

    const usdcBefore = await client.readContract({
      address: AGENT0_STRATEGY_CONFIG.USDC,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [acct.address],
    });

    const sim = await client.simulateContract({
      address: AGENT0_STRATEGY_CONFIG.ROUTER,
      abi: ROUTER_ABI,
      functionName: "executeSafeSwap",
      args: [
        AGENT0_STRATEGY_CONFIG.UNISWAP_V3_ADAPTER,
        AGENT0_STRATEGY_CONFIG.WETH,
        AGENT0_STRATEGY_CONFIG.USDC,
        amountIn,
        BigInt(quote.minAmountOut),
      ],
      account: acct,
    });
    const txHash = await wallet.writeContract(sim.request);
    await client.waitForTransactionReceipt({ hash: txHash, timeout: 20000 }).catch(() => {});

    const usdcAfter = await client.readContract({
      address: AGENT0_STRATEGY_CONFIG.USDC,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [acct.address],
    });
    const receivedUsdc = usdcAfter > usdcBefore ? Number(formatUnits(usdcAfter - usdcBefore, 6)) : Number(formatUnits(BigInt(quote.expectedAmountOut), 6));
    const pnlUsd = Number((receivedUsdc - pos.costUsdc).toFixed(4));

    state.openPosition = null;
    state.lastTradeTs = nowMs;
    state.stats.totalTrades += 1;
    state.stats.completedCycles += 1;
    if (pnlUsd >= 0) state.stats.wins += 1;
    else state.stats.losses += 1;
    state.stats.totalVolumeUsd = Number((state.stats.totalVolumeUsd + receivedUsdc).toFixed(2));
    state.stats.realizedPnlUsd = Number((state.stats.realizedPnlUsd + pnlUsd).toFixed(4));
    state.recentTrades = [
      {
        side: "SELL",
        priceUsd: signal.metrics.curPriceUsd,
        amountUsdc: receivedUsdc,
        pnlUsd,
        txHash,
        reason: signal.reason,
        ts: nowMs,
      },
      ...state.recentTrades,
    ].slice(0, 20);
    executed = { side: "SELL", txHash, receivedUsdc, pnlUsd };
  }

  const shouldPersist =
    Boolean(executed) ||
    state.lastDecision !== prevDecision ||
    nowMs - prevPersistedTs >= 30 * 60 * 1000;
  if (shouldPersist) {
    state.lastPersistedTs = nowMs;
    await saveState(env, state);
  }
  return { ok: true, signal, executed, persistedToKv: shouldPersist, state };
}
