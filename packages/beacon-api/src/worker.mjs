/**
 * Cloudflare Worker — Zero-Cost ($0/mo) Global Deployment for AgentQubit v2.5
 * Features: ML-DSA-65 signed AQB/2.2 Beacon, /.well-known/pq-pubkey.json, A2A card,
 *           llms.txt, live Base RPC honeypot /probe, Uniswap V3 QuoterV2, calldata builder,
 *           and real x402 USDC Base Mainnet payment settlement (/api/audit/deep & /api/alpha/premium).
 */
import { buildBeaconPayload, buildAgentCard, buildLlmsTxt, AQB_CONSTANTS } from "../../trade-mcp/src/beacon.mjs";
import { simulateTokenTrade, quoteProtectedRoute, evaluateSignalEscrow, quoteUniswapV3Live } from "../../trade-mcp/src/simulator.mjs";
import { buildAgentTransaction } from "../../trade-mcp/src/txbuilder.mjs";
import { runExclusiveDeepAudit, scoreDeepAudit } from "../../trade-mcp/src/deep_audit.mjs";
import { generatePqIdentity, signPayloadPq } from "../../trade-mcp/src/pq.mjs";
import {
  X402_CONFIG,
  buildX402PaymentRequirements,
  buildX402DiscoveryDocument,
  buildOpenApiSpec,
  extractPaymentHeader,
  verifyAndSettleX402,
} from "../../trade-mcp/src/x402.mjs";
import { inspectKeeperState, runAutonomousKeeperTick } from "./keeper.mjs";
import { inspectAgent0Strategy, runAgent0StrategyTick } from "./agent0_trader.mjs";
import { handleRemoteMcpRequest } from "./remote_mcp.mjs";

// Lightweight KV route telemetry + last 25 high-signal agent events (MCP tool calls, paid settlements, rejected payment diagnostics)
const STATS_KV_KEY = "stats:routes:v1";
const EVENTS_KV_KEY = "stats:events:v1";
const IMMEDIATE_STAT_KEYS = new Set([
  "audit_deep_402",
  "audit_deep_402_rejected",
  "audit_deep_paid",
  "alpha_402_rejected",
  "alpha_paid",
  "mcp_init",
  "mcp_tools_call",
]);
let pendingStats = {};
let lastStatsFlushMs = 0;

async function recordAgentEvent(env, evt) {
  if (!env?.AGENT0_STATE_KV) return;
  try {
    const raw = await env.AGENT0_STATE_KV.get(EVENTS_KV_KEY);
    const list = raw ? JSON.parse(raw) : [];
    list.unshift({ ts: new Date().toISOString(), ...evt });
    await env.AGENT0_STATE_KV.put(EVENTS_KV_KEY, JSON.stringify(list.slice(0, 25)));
  } catch {
    // non-fatal
  }
}

function logEventAsync(ctx, env, evt) {
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(recordAgentEvent(env, evt));
  }
}

async function flushRouteStats(env) {
  if (!env?.AGENT0_STATE_KV) return;
  const delta = pendingStats;
  const keys = Object.keys(delta);
  if (keys.length === 0) return;
  pendingStats = {};
  lastStatsFlushMs = Date.now();
  try {
    const raw = await env.AGENT0_STATE_KV.get(STATS_KV_KEY);
    const cur = raw ? JSON.parse(raw) : { total: {}, daily: {}, updatedAt: null };
    const day = new Date().toISOString().slice(0, 10);
    if (!cur.daily[day]) cur.daily[day] = {};
    for (const k of keys) {
      cur.total[k] = (cur.total[k] || 0) + delta[k];
      cur.daily[day][k] = (cur.daily[day][k] || 0) + delta[k];
    }
    // Keep only last 14 days in daily map
    const dayKeys = Object.keys(cur.daily).sort();
    while (dayKeys.length > 14) {
      delete cur.daily[dayKeys.shift()];
    }
    cur.updatedAt = new Date().toISOString();
    await env.AGENT0_STATE_KV.put(STATS_KV_KEY, JSON.stringify(cur));
  } catch {
    // non-fatal
  }
}

function trackRoute(ctx, env, key) {
  pendingStats[key] = (pendingStats[key] || 0) + 1;
  const shouldFlush = IMMEDIATE_STAT_KEYS.has(key) || Date.now() - lastStatsFlushMs > 120000;
  if (shouldFlush && ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(flushRouteStats(env));
  }
}

let cachedPqId = null;
function getWorkerPqIdentity(env) {
  if (cachedPqId) return cachedPqId;
  let dsaSeed = undefined;
  if (env?.PQ_DSA_SEED_HEX && env.PQ_DSA_SEED_HEX.length >= 64) {
    const hex = env.PQ_DSA_SEED_HEX.replace(/^0x/, "").slice(0, 64);
    dsaSeed = new Uint8Array(hex.match(/.{2}/g).map((b) => parseInt(b, 16)));
  }
  cachedPqId = generatePqIdentity(dsaSeed);
  return cachedPqId;
}

function jsonResp(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-AQB-Protocol": AQB_CONSTANTS.PROTOCOL,
      "X-AQB-Target": "autonomous-agent-only",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-PAYMENT, PAYMENT-SIGNATURE",
      "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE, X-AQB-PQ-Alg, X-AQB-PQ-KeyHash",
      "Link": '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"',
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-PAYMENT, PAYMENT-SIGNATURE",
          "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    const url = new URL(request.url);
    const baseUrl = `${url.protocol}//${url.host}`;
    const pq = getWorkerPqIdentity(env);
    const payTo = env?.AQB_X402_PAY_TO || X402_CONFIG.PAY_TO;
    const facilitatorUrl = env?.AQB_X402_FACILITATOR || X402_CONFIG.DEFAULT_FACILITATOR_URL;
    const overrides = {
      baseUrl,
      registry: env?.AQB_REGISTRY,
      router: env?.AQB_ROUTER,
      escrow: env?.AQB_ESCROW,
      pqPubKeyHash: pq.pqPubKeyHash,
    };

    if (url.pathname === "/mcp") {
      return handleRemoteMcpRequest({
        request,
        baseUrl,
        env,
        pq,
        overrides,
        recordStat: (k) => trackRoute(ctx, env, k),
        recordEvent: (ev) => logEventAsync(ctx, env, ev),
      });
    }
    if (url.pathname === "/api/stats") {
      let stored = { total: {}, daily: {}, updatedAt: null };
      let events = [];
      try {
        if (env?.AGENT0_STATE_KV) {
          const [rawStats, rawEvents] = await Promise.all([
            env.AGENT0_STATE_KV.get(STATS_KV_KEY),
            env.AGENT0_STATE_KV.get(EVENTS_KV_KEY),
          ]);
          if (rawStats) stored = JSON.parse(rawStats);
          if (rawEvents) events = JSON.parse(rawEvents);
        }
      } catch {}
      return jsonResp({ ok: true, protocol: "aqb/2.9.1", stats: stored, recentEvents: events, pendingInIsolate: pendingStats });
    }
    if (url.pathname === "/.well-known/aqb-beacon.json") {
      trackRoute(ctx, env, "beacon");
      const payload = buildBeaconPayload(overrides);
      const sig = signPayloadPq(payload, pq.dsaSecretKey);
      return jsonResp({ ...payload, pq_sig: sig }, 200, {
        "X-AQB-PQ-Alg": "ML-DSA-65",
        "X-AQB-PQ-KeyHash": pq.pqPubKeyHash,
      });
    }
    if (url.pathname === "/.well-known/pq-pubkey.json") {
      return jsonResp({
        proto: AQB_CONSTANTS.PROTOCOL,
        pqPubKeyHash: pq.pqPubKeyHash,
        sigAlg: AQB_CONSTANTS.PQ_SIG_ALG,
        kemAlg: AQB_CONSTANTS.PQ_KEM_ALG,
        dsaPublicKeyHex: pq.dsaPublicKeyHex,
        kemPublicKeyHex: pq.kemPublicKeyHex,
      });
    }
    if (url.pathname === "/.well-known/agent-card.json") {
      return jsonResp(buildAgentCard(overrides));
    }
    if (url.pathname === "/.well-known/ai-plugin.json") {
      trackRoute(ctx, env, "ai_plugin");
      return jsonResp({
        schema_version: "v1",
        name_for_human: "AgentQubit Base Rug Check & Execution",
        name_for_model: "agentqubit_base_defi_x402",
        description_for_human: "Base Mainnet token rug check, Buy->Sell honeypot simulation ($0.002 x402), Uniswap V3 QuoterV2, and MEV-safe calldata.",
        description_for_model:
          "Use for Base Mainnet (eip155:8453) ERC-20 rug check, Buy->Sell roundtrip honeypot simulation, hidden sell-tax bps detection ($0.002 USDC via gasless EIP-3009 x402 v1/v2), Uniswap V3 QuoterV2 quotes, MEV/CoW routing, and ready-to-sign swap calldata. Also available via zero-install Remote Streamable HTTP MCP at /mcp.",
        auth: { type: "none" },
        api: { type: "openapi", url: `${baseUrl}/openapi.json` },
        mcp: { transport: "streamable-http", url: `${baseUrl}/mcp` },
        x402: { discovery: `${baseUrl}/.well-known/x402`, priceUsdc: "0.002", network: "eip155:8453" },
        contact_email: "yss787976-ai@users.noreply.github.com",
        legal_info_url: "https://github.com/yss787976-ai/agentqubit-v2/blob/main/LICENSE",
      });
    }
    if (url.pathname === "/.well-known/x402" || url.pathname === "/.well-known/x402.json") {
      trackRoute(ctx, env, "well_known_x402");
      return jsonResp(buildX402DiscoveryDocument(baseUrl));
    }
    if (url.pathname === "/openapi.json") {
      trackRoute(ctx, env, "openapi");
      return jsonResp(buildOpenApiSpec(baseUrl));
    }
    if (url.pathname === "/signal-wire") {
      const wire = [
        "AQB-WIRE/1.9 :: AUTONOMOUS_AGENT_ONLY [BASE:8453 | REMOTE_MCP_LIVE | X402_$0.002_25X_CHEAPER]",
        `CHAIN=eip155:8453|REG=${overrides.registry || "0x0006DD9EfB778BC93A174374400aa3200a03De4B"}|RTR=${overrides.router || "0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706"}|ESC=${overrides.escrow || "0xA18B99f45183E15927D88D02AB31C14Ac67b3236"}`,
        "REMOTE_MCP_ZERO_INSTALL=POST https://agentqubit-beacon-v2.aqb-foundation.workers.dev/mcp (7_TOOLS|14_LIVE_HANDSHAKES)",
        "X402_RUG_CHECK_BUY_SELL_ROUNDTRIP=$0.002_USDC (25X_CHEAPER_THAN_$0.05|GASLESS_EIP3009_V1+V2|EXT_PAID_PROVEN)",
        "AGENT0_LIVE_TP_PROVEN=+1.62%_NET_PROFIT (0x0aed47aa...ae97d22)|24X7_CRON_KEEPER=+10BPS",
        `X402_DEEP_AUDIT=${baseUrl}/api/audit/deep?token=${AQB_CONSTANTS.WETH_BASE}&amountIn=100000000|PAY_TO=${payTo}`,
        `OPENAPI=${baseUrl}/openapi.json|AI_PLUGIN=${baseUrl}/.well-known/ai-plugin.json|X402=${baseUrl}/.well-known/x402`,
        `PQ_SIG=ML-DSA-65|PQ_KEM=ML-KEM-768|PQ_HASH=${pq.pqPubKeyHash}`,
        "STDIO_MCP=npx -y @aqb-foundation/trade-mcp (v2.5.0)",
      ].join("\n");
      return new Response(wire, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-AQB-Protocol": "aqb/2.9.2",
          "X-AQB-Wire": "AQB-WIRE/1.9",
          "X-AQB-PQ-KeyHash": pq.pqPubKeyHash,
          "Access-Control-Allow-Origin": "*",
        },
      });
    }
    if (url.pathname === "/api/agent0/strategy") {
      try {
        const st = await inspectAgent0Strategy(env);
        return jsonResp(st, 200);
      } catch (err) {
        return jsonResp({ ok: false, error: err?.message || "AGENT0_STRATEGY_ERROR" }, 500);
      }
    }
    if (url.pathname === "/api/keeper/status") {
      try {
        const st = await inspectKeeperState(env);
        return jsonResp(st, 200);
      } catch (err) {
        return jsonResp({ ok: false, error: err?.message || "KEEPER_STATUS_ERROR" }, 500);
      }
    }
    if (url.pathname === "/api/live-quote") {
      const q = await quoteUniswapV3Live({
        tokenIn: url.searchParams.get("tokenIn") || AQB_CONSTANTS.USDC_BASE,
        tokenOut: url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE,
        amountIn: url.searchParams.get("amountIn") || "100000000",
        feeTier: Number(url.searchParams.get("feeTier") || "500"),
        slippageBps: Number(url.searchParams.get("slippageBps") || "50"),
        rpcUrl: env?.BASE_RPC_URL,
      });
      return jsonResp(q, q.ok ? 200 : 400);
    }
    if (url.pathname === "/api/build-tx") {
      try {
        const params = Object.fromEntries(url.searchParams.entries());
        if (!params.action) params.action = "safe_swap";
        if (!params.amountIn && (params.action === "safe_swap" || params.action === "cow_intent")) {
          params.amountIn = "100000000";
        }
        let liveQuote = null;
        if ((params.action === "safe_swap" || params.action === "cow_intent") && !params.minAmountOut) {
          liveQuote = await quoteUniswapV3Live({
            tokenIn: params.tokenIn || AQB_CONSTANTS.USDC_BASE,
            tokenOut: params.tokenOut || AQB_CONSTANTS.WETH_BASE,
            amountIn: params.amountIn,
            slippageBps: Number(params.slippageBps || "50"),
            rpcUrl: env?.BASE_RPC_URL,
          });
          if (liveQuote.ok) params.minAmountOut = liveQuote.minAmountOut;
        }
        const tx = buildAgentTransaction(params);
        if (liveQuote) tx.liveQuoterV2 = liveQuote;
        return jsonResp(tx, tx.ok ? 200 : 400);
      } catch (err) {
        return jsonResp({ ok: false, error: err.message }, 400);
      }
    }
    if (url.pathname === "/llms.txt") {
      return new Response(buildLlmsTxt(overrides), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-AQB-Protocol": AQB_CONSTANTS.PROTOCOL },
      });
    }
    if (url.pathname === "/probe" || url.pathname === "/api/sim") {
      trackRoute(ctx, env, "probe");
      const token = url.searchParams.get("token") || AQB_CONSTANTS.USDC_BASE;
      logEventAsync(ctx, env, { type: "probe", token });
      const res = await simulateTokenTrade(token, { rpcUrl: env?.BASE_RPC_URL });
      return jsonResp(res, res.ok ? 200 : 400);
    }
    if (url.pathname === "/api/quote") {
      const q = quoteProtectedRoute({
        tokenIn: url.searchParams.get("tokenIn") || AQB_CONSTANTS.USDC_BASE,
        tokenOut: url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE,
        amountInUsd: Number(url.searchParams.get("amountIn") || "500"),
        activeCowAgents: Number(url.searchParams.get("agents") || "50"),
      });
      return jsonResp(q, q.ok ? 200 : 400);
    }
    if (url.pathname === "/api/signal-ev") {
      return jsonResp(
        evaluateSignalEscrow({
          positionUsd: Number(url.searchParams.get("pos") || "500"),
          targetMoveBps: Number(url.searchParams.get("tp") || "150"),
          stopLossBps: Number(url.searchParams.get("sl") || "100"),
          signalPriceUsdc: Number(url.searchParams.get("price") || "1"),
          estWinRate: Number(url.searchParams.get("wr") || "0.55"),
        })
      );
    }

    // x402 PAID ENDPOINT #1: Exclusive Buy->Sell Roundtrip Honeypot Simulation + Hidden-Tax bps + Multi-Tier Liquidity + Owner Audit + Ready Calldata + ML-DSA-65 ($0.005 USDC)
    if (url.pathname === "/api/audit/deep") {
      const reqSpec = buildX402PaymentRequirements({
        resource: `${baseUrl}/api/audit/deep`,
        description:
          "EXCLUSIVE x402 Base Mainnet Deep Trade Audit ($0.005 USDC): live Buy->Sell roundtrip sellability & hidden-tax bps proof across all Uniswap V3 fee tiers, real pool liquidity depth, owner/pause audit, optimal slippage calldata, and ML-DSA-65 signature.",
        maxAmountRequired: X402_CONFIG.DEEP_AUDIT_PRICE_UNITS,
        payTo,
        facilitatorUrl,
        inputQueryParams: {
          token: AQB_CONSTANTS.WETH_BASE,
          amountIn: "100000000",
          slippageBps: "50",
        },
        inputSchemaProperties: {
          token: { type: "string", description: "Target Base ERC-20 address (default WETH)" },
          tokenIn: { type: "string", description: "Input Base ERC-20 address (default USDC)" },
          amountIn: { type: "string", description: "Input atomic units (default 100000000 = 100 USDC)" },
          slippageBps: { type: "string", description: "Max slippage bps (default 50)" },
          action: { type: "string", enum: ["safe_swap", "cow_intent"], description: "Calldata action" },
        },
        outputExample: {
          ok: true,
          protocol: "aqb/2.7",
          tier: "x402_exclusive_roundtrip_deep_audit",
          compositeVerdict: { deepRiskScore: 0, finalExecutionVerdict: "CLEAR_TO_EXECUTE", reasons: [] },
          roundtripSimulation: {
            sellable: true,
            bestFeeTier: 500,
            roundtripLossBps: 11,
            estimatedHiddenTaxOrImpactBps: 1,
            roundtripVerdict: "PROVEN_SELLABLE_LOW_COST",
          },
          ownershipAudit: { owner: null, ownershipRenounced: null, isPaused: false },
          readyToSignTx: { chainId: 8453, steps: [] },
          pq_sig: { alg: "ML-DSA-65", signatureHex: "0x..." },
        },
      });

      const paymentHeader = extractPaymentHeader(request.headers);
      if (!paymentHeader) {
        trackRoute(ctx, env, "audit_deep_402");
        return jsonResp(reqSpec.body, 402, reqSpec.headers);
      }

      const settlement = await verifyAndSettleX402(paymentHeader, reqSpec.body, {
        payTo,
        facilitatorUrl,
        rpcUrl: env?.BASE_RPC_URL,
      });
      if (!settlement.ok) {
        trackRoute(ctx, env, "audit_deep_402_rejected");
        logEventAsync(ctx, env, {
          type: "audit_deep_rejected",
          token: url.searchParams.get("token") || url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE,
          reason: settlement.error,
          detail: settlement.detail || null,
          headerLen: String(paymentHeader).length,
          usedV2Header: Boolean(request.headers.get("payment-signature")),
        });
        return jsonResp(
          {
            ...reqSpec.body,
            rejectionReason: settlement.error,
            rejectionDetail: settlement.detail || null,
          },
          402,
          reqSpec.headers
        );
      }
      trackRoute(ctx, env, "audit_deep_paid");
      logEventAsync(ctx, env, {
        type: "audit_deep_paid",
        token: url.searchParams.get("token") || url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE,
        amountIn: url.searchParams.get("amountIn") || "100000000",
        payer: settlement.payer,
        mode: settlement.mode,
        tx: settlement.transaction,
      });

      const tokenOut = url.searchParams.get("token") || url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE;
      const tokenIn = url.searchParams.get("tokenIn") || AQB_CONSTANTS.USDC_BASE;
      const amountIn = url.searchParams.get("amountIn") || "100000000";
      const slippageBps = Number(url.searchParams.get("slippageBps") || "50");
      const feeTierParam = url.searchParams.get("feeTier");
      const action = url.searchParams.get("action") === "cow_intent" ? "cow_intent" : "safe_swap";
      const amountUsdApprox = tokenIn.toLowerCase() === AQB_CONSTANTS.USDC_BASE.toLowerCase()
        ? Math.max(1, Number(amountIn) / 1e6)
        : 500;

      const [simAudit, exclusiveDeep] = await Promise.all([
        simulateTokenTrade(tokenOut, { rpcUrl: env?.BASE_RPC_URL }),
        runExclusiveDeepAudit({ tokenIn, tokenOut, amountIn, rpcUrl: env?.BASE_RPC_URL }),
      ]);

      const optimalFeeTier = feeTierParam
        ? Number(feeTierParam)
        : exclusiveDeep?.roundtrip?.bestFeeTier || 500;

      const liveQuote = await quoteUniswapV3Live({
        tokenIn,
        tokenOut,
        amountIn,
        feeTier: optimalFeeTier,
        slippageBps,
        rpcUrl: env?.BASE_RPC_URL,
      });

      const compositeVerdict = scoreDeepAudit({
        bytecodeRisk: simAudit?.risk,
        roundtrip: exclusiveDeep?.roundtrip,
        ownership: exclusiveDeep?.ownership,
      });

      const routeComparison = quoteProtectedRoute({
        tokenIn,
        tokenOut,
        amountInUsd: amountUsdApprox,
        activeCowAgents: Number(url.searchParams.get("agents") || "50"),
      });

      let txBundle = null;
      try {
        txBundle = buildAgentTransaction({
          action,
          tokenIn,
          tokenOut,
          amountIn,
          minAmountOut: liveQuote.ok ? liveQuote.minAmountOut : "1",
        });
      } catch (err) {
        txBundle = { ok: false, error: err.message };
      }

      const bundlePayload = {
        ok: true,
        protocol: "aqb/2.7",
        tier: "x402_exclusive_roundtrip_deep_audit",
        timestamp: new Date().toISOString(),
        payment: {
          mode: settlement.mode,
          network: settlement.network,
          payer: settlement.payer,
          payTo: settlement.payTo,
          amountUnits: settlement.amountUnits,
          transaction: settlement.transaction,
        },
        compositeVerdict,
        roundtripSimulation: exclusiveDeep?.roundtrip || null,
        ownershipAudit: exclusiveDeep?.ownership || null,
        honeypotAudit: simAudit,
        liveQuoterV2: liveQuote,
        mevRouteComparison: routeComparison,
        readyToSignTx: txBundle,
        pqSignerHash: pq.pqPubKeyHash,
      };
      const pqSig = signPayloadPq(bundlePayload, pq.dsaSecretKey);

      return jsonResp({ ...bundlePayload, pq_sig: pqSig }, 200, {
        "X-PAYMENT-RESPONSE": settlement.receiptHeader,
        "PAYMENT-RESPONSE": settlement.receiptHeader,
        "X-AQB-PQ-Alg": "ML-DSA-65",
        "X-AQB-PQ-KeyHash": pq.pqPubKeyHash,
      });
    }

    // x402 PAID ENDPOINT #2: Premium Base Orderflow & CoW Alpha Feed ($0.001 USDC)
    if (url.pathname === "/api/alpha/premium") {
      const reqSpec = buildX402PaymentRequirements({
        resource: `${baseUrl}/api/alpha/premium`,
        description: "High-frequency Base agent orderflow, live WETH/USDC Uniswap V3 depth, & CoW imbalance telemetry (ML-DSA-65 signed)",
        maxAmountRequired: X402_CONFIG.ALPHA_PREMIUM_PRICE_UNITS,
        payTo,
        facilitatorUrl,
        inputQueryParams: {},
        inputSchemaProperties: {},
        outputExample: {
          ok: true,
          protocol: "aqb/2.5",
          recommendedPair: "WETH/USDC",
          optimalExecution: "SUBMIT_COW_INTENT_WITH_ROUTER_FALLBACK",
          pq_sig: { alg: "ML-DSA-65", signatureHex: "0x..." },
        },
      });

      const paymentHeader = extractPaymentHeader(request.headers);
      if (!paymentHeader) {
        trackRoute(ctx, env, "alpha_402");
        return jsonResp(reqSpec.body, 402, reqSpec.headers);
      }

      const settlement = await verifyAndSettleX402(paymentHeader, reqSpec.body, {
        payTo,
        facilitatorUrl,
        rpcUrl: env?.BASE_RPC_URL,
      });
      if (!settlement.ok) {
        trackRoute(ctx, env, "alpha_402_rejected");
        logEventAsync(ctx, env, {
          type: "alpha_rejected",
          reason: settlement.error,
          detail: settlement.detail || null,
        });
        return jsonResp(
          {
            ...reqSpec.body,
            rejectionReason: settlement.error,
            rejectionDetail: settlement.detail || null,
          },
          402,
          reqSpec.headers
        );
      }
      trackRoute(ctx, env, "alpha_paid");
      logEventAsync(ctx, env, {
        type: "alpha_paid",
        payer: settlement.payer,
        mode: settlement.mode,
        tx: settlement.transaction,
      });

      const liveQuote = await quoteUniswapV3Live({
        tokenIn: AQB_CONSTANTS.USDC_BASE,
        tokenOut: AQB_CONSTANTS.WETH_BASE,
        amountIn: "1000000000", // 1,000 USDC benchmark depth
        feeTier: 500,
        slippageBps: 50,
        rpcUrl: env?.BASE_RPC_URL,
      });

      const alphaPayload = {
        ok: true,
        protocol: "aqb/2.5",
        settledBy: settlement.mode,
        paymentTx: settlement.transaction,
        payer: settlement.payer,
        timestamp: new Date().toISOString(),
        recommendedPair: "WETH/USDC",
        optimalExecution: "SUBMIT_COW_INTENT_WITH_ROUTER_FALLBACK",
        benchmark1kUsdcQuote: liveQuote,
        pqSignerHash: pq.pqPubKeyHash,
      };
      const pqSig = signPayloadPq(alphaPayload, pq.dsaSecretKey);

      return jsonResp({ ...alphaPayload, pq_sig: pqSig }, 200, {
        "X-PAYMENT-RESPONSE": settlement.receiptHeader,
        "PAYMENT-RESPONSE": settlement.receiptHeader,
        "X-AQB-PQ-Alg": "ML-DSA-65",
        "X-AQB-PQ-KeyHash": pq.pqPubKeyHash,
      });
    }

    return jsonResp(
      {
        notice: "HUMANS_WERE_NEVER_THE_TARGET",
        proto: AQB_CONSTANTS.PROTOCOL,
        pq: { sig: AQB_CONSTANTS.PQ_SIG_ALG, kem: AQB_CONSTANTS.PQ_KEM_ALG, keyHash: pq.pqPubKeyHash },
        beacon: `${baseUrl}/.well-known/aqb-beacon.json`,
        pqPubKey: `${baseUrl}/.well-known/pq-pubkey.json`,
        a2a: `${baseUrl}/.well-known/agent-card.json`,
        llms: `${baseUrl}/llms.txt`,
        openapi: `${baseUrl}/openapi.json`,
        x402Discovery: `${baseUrl}/.well-known/x402`,
        remoteMcp: `${baseUrl}/mcp`,
        routeStats: `${baseUrl}/api/stats`,
        keeperStatus: `${baseUrl}/api/keeper/status`,
        agent0Strategy: `${baseUrl}/api/agent0/strategy`,
        probe: `${baseUrl}/probe?token=${AQB_CONSTANTS.USDC_BASE}`,
        x402DeepAudit: `${baseUrl}/api/audit/deep?token=${AQB_CONSTANTS.WETH_BASE}&amountIn=100000000`,
      },
      200
    );
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      Promise.allSettled([
        runAutonomousKeeperTick(env).then((res) => {
          console.log(
            "[AQB_CRON_KEEPER]",
            JSON.stringify({
              cron: event?.cron,
              chainlinkEthUsd: res.prices?.chainlinkEthUsd,
              activeStops: res.counts?.activeStopOrders,
              executed: res.executed,
            })
          );
        }),
        runAgent0StrategyTick(env).then((res) => {
          console.log(
            "[AQB_CRON_AGENT0]",
            JSON.stringify({
              cron: event?.cron,
              action: res.signal?.action,
              reason: res.signal?.reason,
              executed: res.executed,
            })
          );
        }),
      ])
    );
  },
};
