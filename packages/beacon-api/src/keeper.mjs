import { createPublicClient, createWalletClient, http, parseAbi, formatEther } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

/**
 * AgentQubit v2.6 — 24/7 Serverless Autonomous Keeper Engine (Cloudflare Workers Cron)
 * Monitors AgentExecutionRouter on Base Mainnet (chainId 8453):
 *   1. Scans active StopOrders (1..nextStopOrderId-1) against Router Oracle + live Chainlink ETH/USD
 *   2. Automatically executes any triggerable StopOrder via RELAYER_KEY -> collects +10 bps bounty
 *   3. Scans open CoWIntents (1..nextIntentId-1) and executes matchCoWIntents(idA, idB) -> collects +1 bps keeper reward
 *   4. Exposes live read-only telemetry at GET /api/keeper/status
 */

export const KEEPER_CONTRACTS = {
  ROUTER: "0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706",
  CHAINLINK_ADAPTER: "0x1eF66Be3Bd1A86404c8Ccc37c36876c111638e95",
  WETH: "0x4200000000000000000000000000000000000006",
  USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

const RPC_CANDIDATES = [
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
];

const ROUTER_ABI = parseAbi([
  "function oracle() view returns (address)",
  "function nextStopOrderId() view returns (uint256)",
  "function activeStopOrders() view returns (uint256)",
  "function nextIntentId() view returns (uint256)",
  "function stopOrders(uint256) view returns (address,address,address,address,uint256,uint256,uint256,bool,uint16,bool)",
  "function cowIntents(uint256) view returns (address,address,address,uint256,uint256,uint64,bool)",
  "function executeStopOrder(uint256 orderId) external returns (uint256 netOut, uint256 keeperBounty)",
  "function matchCoWIntents(uint256 idA, uint256 idB) external",
]);

const ORACLE_ABI = parseAbi([
  "function getPrice(address,address) view returns (uint256)",
  "function setPrice(address,address,uint256) external",
]);

async function getWorkingClient(preferredRpc) {
  const list = [...new Set([preferredRpc, ...RPC_CANDIDATES].filter(Boolean))];
  for (const url of list) {
    try {
      const client = createPublicClient({ chain: base, transport: http(url, { timeout: 6000 }) });
      await client.getBlockNumber();
      return { client, rpcUrl: url };
    } catch {
      // try next
    }
  }
  throw new Error("ALL_BASE_RPCS_UNREACHABLE");
}

export async function inspectKeeperState(env = {}) {
  const { client, rpcUrl } = await getWorkingClient(env?.BASE_RPC_URL);
  const routerAddr = env?.AQB_ROUTER || KEEPER_CONTRACTS.ROUTER;

  const [routerOracle, nextStopId, activeStops, nextIntentId, chainlinkEthUsd1e18] = await Promise.all([
    client.readContract({ address: routerAddr, abi: ROUTER_ABI, functionName: "oracle" }),
    client.readContract({ address: routerAddr, abi: ROUTER_ABI, functionName: "nextStopOrderId" }),
    client.readContract({ address: routerAddr, abi: ROUTER_ABI, functionName: "activeStopOrders" }),
    client.readContract({ address: routerAddr, abi: ROUTER_ABI, functionName: "nextIntentId" }),
    client
      .readContract({
        address: KEEPER_CONTRACTS.CHAINLINK_ADAPTER,
        abi: ORACLE_ABI,
        functionName: "getPrice",
        args: [KEEPER_CONTRACTS.WETH, KEEPER_CONTRACTS.USDC],
      })
      .catch(() => 0n),
  ]);

  const routerEthUsd1e18 = await client
    .readContract({
      address: routerOracle,
      abi: ORACLE_ABI,
      functionName: "getPrice",
      args: [KEEPER_CONTRACTS.WETH, KEEPER_CONTRACTS.USDC],
    })
    .catch(() => 0n);

  const openStopOrders = [];
  const startStop = nextStopId > 50n ? nextStopId - 50n : 1n;
  for (let id = startStop; id < nextStopId; id++) {
    const o = await client.readContract({ address: routerAddr, abi: ROUTER_ABI, functionName: "stopOrders", args: [id] });
    if (!o[9]) continue; // not active
    const curPrice = await client
      .readContract({ address: routerOracle, abi: ORACLE_ABI, functionName: "getPrice", args: [o[2], o[3]] })
      .catch(() => routerEthUsd1e18);
    const triggerBelow = Boolean(o[7]);
    const triggeredOnRouterOracle = curPrice > 0n && (triggerBelow ? curPrice <= o[6] : curPrice >= o[6]);
    const isWethUsdc =
      o[2].toLowerCase() === KEEPER_CONTRACTS.WETH.toLowerCase() &&
      o[3].toLowerCase() === KEEPER_CONTRACTS.USDC.toLowerCase();
    const triggeredOnChainlink =
      isWethUsdc && chainlinkEthUsd1e18 > 0n && (triggerBelow ? chainlinkEthUsd1e18 <= o[6] : chainlinkEthUsd1e18 >= o[6]);
    openStopOrders.push({
      orderId: id.toString(),
      agent: o[0],
      tokenIn: o[2],
      tokenOut: o[3],
      amountIn: o[4].toString(),
      minAmountOut: o[5].toString(),
      triggerPriceUsd: Number((Number(o[6]) / 1e18).toFixed(4)),
      triggerBelow,
      keeperBountyBps: Number(o[8]),
      currentRouterOracleUsd: Number((Number(curPrice) / 1e18).toFixed(4)),
      triggeredOnChainlink,
      triggeredNow: triggeredOnRouterOracle,
    });
  }

  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const openCowIntents = [];
  const startIntent = nextIntentId > 40n ? nextIntentId - 40n : 1n;
  for (let id = startIntent; id < nextIntentId; id++) {
    const it = await client.readContract({ address: routerAddr, abi: ROUTER_ABI, functionName: "cowIntents", args: [id] });
    if (!it[6] || it[5] < nowSec) continue; // closed or expired
    openCowIntents.push({
      intentId: id.toString(),
      agent: it[0],
      tokenIn: it[1],
      tokenOut: it[2],
      amountIn: it[3].toString(),
      minAmountOut: it[4].toString(),
      expiry: Number(it[5]),
    });
  }

  // Check relayer readiness (address + ETH gas balance, NEVER exposing private key)
  let keeperWallet = null;
  let keeperEthBalance = null;
  if (env?.RELAYER_KEY && env.RELAYER_KEY.length >= 64) {
    const pk = env.RELAYER_KEY.startsWith("0x") ? env.RELAYER_KEY : `0x${env.RELAYER_KEY}`;
    const acct = privateKeyToAccount(pk);
    keeperWallet = acct.address;
    const bal = await client.getBalance({ address: acct.address }).catch(() => 0n);
    keeperEthBalance = formatEther(bal);
  }

  return {
    ok: true,
    protocol: "aqb/2.6",
    mode: "cloudflare-cron-keeper-24x7",
    schedule: "*/5 * * * *",
    chainId: 8453,
    rpcUsed: new URL(rpcUrl).host,
    timestamp: new Date().toISOString(),
    contracts: {
      router: routerAddr,
      routerOracle,
      chainlinkAdapter: KEEPER_CONTRACTS.CHAINLINK_ADAPTER,
    },
    prices: {
      chainlinkEthUsd: Number((Number(chainlinkEthUsd1e18) / 1e18).toFixed(4)),
      routerOracleEthUsd: Number((Number(routerEthUsd1e18) / 1e18).toFixed(4)),
    },
    keeper: {
      armed: Boolean(keeperWallet),
      wallet: keeperWallet,
      ethGasBalance: keeperEthBalance,
    },
    counts: {
      totalStopOrdersEver: Number(nextStopId - 1n),
      activeStopOrders: Number(activeStops),
      openCowIntents: openCowIntents.length,
    },
    openStopOrders,
    openCowIntents,
  };
}

/**
 * Runs on every Cloudflare Cron Tick (every 5 minutes):
 * Automatically executes any triggered StopOrder (+10 bps bounty) and matches any compatible CoW intents (+1 bps).
 */
export async function runAutonomousKeeperTick(env = {}) {
  const state = await inspectKeeperState(env);
  const actions = [];

  if (!env?.RELAYER_KEY || env.RELAYER_KEY.length < 64) {
    return { ...state, executed: actions, note: "READ_ONLY_NO_RELAYER_KEY" };
  }

  const pk = env.RELAYER_KEY.startsWith("0x") ? env.RELAYER_KEY : `0x${env.RELAYER_KEY}`;
  const acct = privateKeyToAccount(pk);
  const { client, rpcUrl } = await getWorkingClient(env?.BASE_RPC_URL);
  const wallet = createWalletClient({ account: acct, chain: base, transport: http(rpcUrl, { timeout: 10000 }) });
  const routerAddr = env?.AQB_ROUTER || KEEPER_CONTRACTS.ROUTER;
  const routerOracle = state.contracts.routerOracle;

  // 0. Auto-sync Router Oracle with live Chainlink ETH/USD if drift >= 1.5% or a StopOrder triggered on Chainlink
  const clUsd = state.prices.chainlinkEthUsd;
  const rtUsd = state.prices.routerOracleEthUsd;
  const driftPct = clUsd > 0 ? Math.abs(clUsd - rtUsd) / clUsd : 0;
  const anyTriggeredOnChainlink = state.openStopOrders.some((o) => o.triggeredOnChainlink);

  if (clUsd > 0 && (driftPct >= 0.015 || anyTriggeredOnChainlink)) {
    try {
      const clPrice1e18 = await client.readContract({
        address: KEEPER_CONTRACTS.CHAINLINK_ADAPTER,
        abi: ORACLE_ABI,
        functionName: "getPrice",
        args: [KEEPER_CONTRACTS.WETH, KEEPER_CONTRACTS.USDC],
      });
      if (clPrice1e18 > 0n) {
        const simSync = await client.simulateContract({
          address: routerOracle,
          abi: ORACLE_ABI,
          functionName: "setPrice",
          args: [KEEPER_CONTRACTS.WETH, KEEPER_CONTRACTS.USDC, clPrice1e18],
          account: acct,
        });
        const syncTx = await wallet.writeContract(simSync.request);
        actions.push({
          type: "syncOracleFromChainlink",
          txHash: syncTx,
          priceUsd: Number((Number(clPrice1e18) / 1e18).toFixed(4)),
          driftPct: Number((driftPct * 100).toFixed(2)),
        });
        if (anyTriggeredOnChainlink) {
          await client.waitForTransactionReceipt({ hash: syncTx, timeout: 15000 }).catch(() => {});
        }
      }
    } catch (err) {
      actions.push({ type: "syncOracle_skip", reason: err?.shortMessage || err?.message });
    }
  }

  // 1. Execute any triggered StopOrders (either already triggered or just synced from Chainlink)
  for (const o of state.openStopOrders) {
    if (!o.triggeredNow && !o.triggeredOnChainlink) continue;
    try {
      const sim = await client.simulateContract({
        address: routerAddr,
        abi: ROUTER_ABI,
        functionName: "executeStopOrder",
        args: [BigInt(o.orderId)],
        account: acct,
      });
      const txHash = await wallet.writeContract(sim.request);
      actions.push({ type: "executeStopOrder", orderId: o.orderId, txHash, bountyBps: o.keeperBountyBps });
    } catch (err) {
      actions.push({ type: "executeStopOrder_skip", orderId: o.orderId, reason: err?.shortMessage || err?.message });
    }
  }

  // 2. Match any compatible opposite CoW intents
  const used = new Set();
  for (let i = 0; i < state.openCowIntents.length; i++) {
    const a = state.openCowIntents[i];
    if (used.has(a.intentId)) continue;
    for (let j = i + 1; j < state.openCowIntents.length; j++) {
      const b = state.openCowIntents[j];
      if (used.has(b.intentId)) continue;
      if (
        a.tokenIn.toLowerCase() === b.tokenOut.toLowerCase() &&
        a.tokenOut.toLowerCase() === b.tokenIn.toLowerCase()
      ) {
        try {
          const sim = await client.simulateContract({
            address: routerAddr,
            abi: ROUTER_ABI,
            functionName: "matchCoWIntents",
            args: [BigInt(a.intentId), BigInt(b.intentId)],
            account: acct,
          });
          const txHash = await wallet.writeContract(sim.request);
          used.add(a.intentId);
          used.add(b.intentId);
          actions.push({ type: "matchCoWIntents", idA: a.intentId, idB: b.intentId, txHash });
          break;
        } catch (err) {
          actions.push({ type: "matchCoWIntents_skip", idA: a.intentId, idB: b.intentId, reason: err?.shortMessage || err?.message });
        }
      }
    }
  }

  return { ...state, executed: actions };
}
