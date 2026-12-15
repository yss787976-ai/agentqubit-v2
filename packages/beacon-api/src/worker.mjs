/**
 * Cloudflare Worker — Zero-Cost ($0/mo) Global Deployment for AgentQubit v2.2
 * Features: ML-DSA-65 signed AQB/2.2 Beacon, /.well-known/pq-pubkey.json, A2A card,
 *           llms.txt, live Base RPC honeypot /probe, route quoter, and x402 gate.
 * Deploy in 30s via: `npx wrangler deploy` from packages/beacon-api/
 */
import { buildBeaconPayload, buildAgentCard, buildLlmsTxt, AQB_CONSTANTS } from "../../trade-mcp/src/beacon.mjs";
import { simulateTokenTrade, quoteProtectedRoute, evaluateSignalEscrow } from "../../trade-mcp/src/simulator.mjs";
import { generatePqIdentity, signPayloadPq } from "../../trade-mcp/src/pq.mjs";

// Lazily initialized deterministic/ephemeral ML-DSA-65 + ML-KEM-768 identity per Worker isolate
// (In production TEE/Worker, inject PQ_DSA_SEED_HEX via `wrangler secret put PQ_DSA_SEED_HEX`)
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
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const baseUrl = `${url.protocol}//${url.host}`;
    const pq = getWorkerPqIdentity(env);
    const overrides = {
      baseUrl,
      registry: env?.AQB_REGISTRY,
      router: env?.AQB_ROUTER,
      escrow: env?.AQB_ESCROW,
      pqPubKeyHash: pq.pqPubKeyHash,
    };

    if (url.pathname === "/.well-known/aqb-beacon.json") {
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
    if (url.pathname === "/llms.txt") {
      return new Response(buildLlmsTxt(overrides), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-AQB-Protocol": AQB_CONSTANTS.PROTOCOL },
      });
    }
    if (url.pathname === "/probe" || url.pathname === "/api/sim") {
      const token = url.searchParams.get("token") || AQB_CONSTANTS.USDC_BASE;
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
    if (url.pathname === "/api/alpha/premium") {
      if (!request.headers.get("x-payment")) {
        return jsonResp(
          {
            error: "PAYMENT_REQUIRED",
            scheme: "x402",
            network: AQB_CONSTANTS.CHAIN_CAIP2,
            asset: AQB_CONSTANTS.USDC_BASE,
            maxAmountRequired: "1000",
          },
          402,
          { "WWW-Authenticate": 'x402 network="eip155:8453", asset="USDC", amount="0.001"' }
        );
      }
      return jsonResp({ ok: true, settledBy: "x402", recommendedPair: "WETH/USDC" });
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
        probe: `${baseUrl}/probe?token=${AQB_CONSTANTS.USDC_BASE}`,
      },
      200
    );
  },
};
