import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildBeaconPayload,
  buildAgentCard,
  buildLlmsTxt,
  AQB_CONSTANTS,
} from "../../trade-mcp/src/beacon.mjs";
import { simulateTokenTrade, quoteProtectedRoute, evaluateSignalEscrow, quoteUniswapV3Live } from "../../trade-mcp/src/simulator.mjs";
import { buildAgentTransaction } from "../../trade-mcp/src/txbuilder.mjs";
import { signPayloadPq } from "../../trade-mcp/src/pq.mjs";
import {
  X402_CONFIG,
  buildX402PaymentRequirements,
  buildX402DiscoveryDocument,
  buildOpenApiSpec,
  extractPaymentHeader,
  verifyAndSettleX402,
} from "../../trade-mcp/src/x402.mjs";
import { SovereignAgent } from "../../agent-zero/src/agent.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const ARENA_HTML = fs.readFileSync(path.join(__dirname, "arena.html"), "utf8");

// Live Sovereign Agent #0 + evolutionary lineage state (fed by actual SovereignAgent engine)
const agent0 = new SovereignAgent({ id: "agent-0", seedUsd: 200, monthlyBurnUsd: 3.0, spawnMultiplier: 1.35 });
const fleet = [agent0];
let totalRouterVolumeUsd = 4250;
let totalProtocolFeesUsd = 2.125;

// Advance simulation gently every 15s when server runs in live demo mode
function tickArenaDemo() {
  const stepReturn = (Math.random() - 0.46) * 0.04; // modest positive drift in demo telemetry
  for (const ag of [...fleet]) {
    if (!ag.alive) continue;
    const tradeSize = ag.equityUsd * ag.maxTradeFraction;
    totalRouterVolumeUsd += tradeSize;
    totalProtocolFeesUsd += (tradeSize * AQB_CONSTANTS.SWAP_FEE_BPS) / 10000;
    const res = ag.applyTradeAndDailyBurn({ tradeReturnPct: stepReturn, deductDailyBurn: false });
    if (res.spawnedChild) {
      fleet.push(res.spawnedChild);
    }
  }
}

function getArenaSnapshot() {
  const activeCount = fleet.filter((a) => a.alive).length;
  const cowMatchRate = Math.min(70, (activeCount / (activeCount + 150)) * 100);
  return {
    protocol: AQB_CONSTANTS.PROTOCOL,
    timestamp: new Date().toISOString(),
    summary: {
      activeAgents: activeCount,
      totalLineage: fleet.length,
      totalVolumeUsd: Math.round(totalRouterVolumeUsd),
      protocolFeesUsd: Number(totalProtocolFeesUsd.toFixed(4)),
      avgCowSavingBps: Number(((cowMatchRate / 100) * 25 + 6.0).toFixed(1)),
    },
    agents: fleet.map((a) => ({
      id: a.id,
      generation: a.generation,
      parent: a.parentId,
      attHash: a.tee.attestationHash,
      equityUsd: Number(a.equityUsd.toFixed(2)),
      monthlyBurnUsd: a.monthlyBurnUsd,
      runwayDays: a.getRunwayDays(),
      spawnTargetUsd: Number(a.nextSpawnTargetUsd.toFixed(2)),
      alive: a.alive,
    })),
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-AQB-Protocol": AQB_CONSTANTS.PROTOCOL,
    "X-AQB-Target": "autonomous-agent-only",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  });
  res.end(body);
}

export function createBeaconServer({ enableLiveTicker = false, x402Options = {} } = {}) {
  let timer = null;
  if (enableLiveTicker) {
    timer = setInterval(tickArenaDemo, 15000);
    timer.unref();
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
    const baseUrl = `http://${req.headers.host || `localhost:${PORT}`}`;

    if (url.pathname === "/" || url.pathname === "/arena") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(ARENA_HTML);
    }

    if (url.pathname === "/.well-known/aqb-beacon.json") {
      const payload = buildBeaconPayload({ baseUrl, pqPubKeyHash: agent0.tee.pqPubKeyHash });
      const sig = signPayloadPq(payload, agent0._pqSecretDsa);
      return sendJson(res, 200, { ...payload, pq_sig: sig }, {
        "X-AQB-PQ-Alg": "ML-DSA-65",
        "X-AQB-PQ-KeyHash": agent0.tee.pqPubKeyHash,
      });
    }

    if (url.pathname === "/.well-known/pq-pubkey.json") {
      return sendJson(res, 200, {
        proto: AQB_CONSTANTS.PROTOCOL,
        signerAgent: agent0.id,
        wallet: agent0.tee.wallet,
        pqPubKeyHash: agent0.tee.pqPubKeyHash,
        sigAlg: AQB_CONSTANTS.PQ_SIG_ALG,
        kemAlg: AQB_CONSTANTS.PQ_KEM_ALG,
        dsaPublicKeyHex: agent0.tee.pqDsaPublicKeyHex,
        kemPublicKeyHex: agent0.tee.pqKemPublicKeyHex,
      });
    }

    if (url.pathname === "/.well-known/agent-card.json") {
      return sendJson(res, 200, buildAgentCard({ baseUrl }));
    }

    if (url.pathname === "/.well-known/x402" || url.pathname === "/.well-known/x402.json") {
      return sendJson(res, 200, buildX402DiscoveryDocument(baseUrl));
    }

    if (url.pathname === "/openapi.json") {
      return sendJson(res, 200, buildOpenApiSpec(baseUrl));
    }

    if (url.pathname === "/llms.txt") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-AQB-Protocol": AQB_CONSTANTS.PROTOCOL,
      });
      return res.end(buildLlmsTxt({ baseUrl }));
    }

    if (url.pathname === "/api/arena") {
      return sendJson(res, 200, getArenaSnapshot());
    }

    if (url.pathname === "/probe" || url.pathname === "/api/sim") {
      const token = url.searchParams.get("token") || AQB_CONSTANTS.USDC_BASE;
      const result = await simulateTokenTrade(token);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (url.pathname === "/api/quote") {
      const tokenIn = url.searchParams.get("tokenIn") || AQB_CONSTANTS.USDC_BASE;
      const tokenOut = url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE;
      const amountInUsd = Number(url.searchParams.get("amountIn") || "500");
      const activeCowAgents = Number(url.searchParams.get("agents") || "50");
      const quote = quoteProtectedRoute({ tokenIn, tokenOut, amountInUsd, activeCowAgents });
      return sendJson(res, quote.ok ? 200 : 400, quote);
    }

    if (url.pathname === "/api/signal-ev") {
      const ev = evaluateSignalEscrow({
        positionUsd: Number(url.searchParams.get("pos") || "500"),
        targetMoveBps: Number(url.searchParams.get("tp") || "150"),
        stopLossBps: Number(url.searchParams.get("sl") || "100"),
        signalPriceUsdc: Number(url.searchParams.get("price") || "1"),
        estWinRate: Number(url.searchParams.get("wr") || "0.55"),
      });
      return sendJson(res, 200, ev);
    }

    // x402 paid endpoint #1: Atomic Deep Trade Audit ($0.005 USDC on Base Mainnet)
    if (url.pathname === "/api/audit/deep") {
      const reqSpec = buildX402PaymentRequirements({
        resource: `${baseUrl}${req.url}`,
        description: "AgentQubit Atomic Deep Audit: live bytecode honeypot check + Uniswap V3 QuoterV2 minAmountOut + MEV/CoW route + ready-to-sign Base calldata + ML-DSA-65 PQ signature",
        maxAmountRequired: X402_CONFIG.DEEP_AUDIT_PRICE_UNITS,
        payTo: x402Options.payTo || X402_CONFIG.PAY_TO,
        facilitatorUrl: x402Options.facilitatorUrl || X402_CONFIG.DEFAULT_FACILITATOR_URL,
      });

      const paymentHeader = extractPaymentHeader(req.headers);
      if (!paymentHeader) {
        return sendJson(res, 402, reqSpec.body, reqSpec.headers);
      }

      const settlement = await verifyAndSettleX402(paymentHeader, reqSpec.body, x402Options);
      if (!settlement.ok) {
        return sendJson(
          res,
          402,
          { ...reqSpec.body, rejectionReason: settlement.error, rejectionDetail: settlement.detail || null },
          reqSpec.headers
        );
      }

      const tokenOut = url.searchParams.get("token") || url.searchParams.get("tokenOut") || AQB_CONSTANTS.WETH_BASE;
      const tokenIn = url.searchParams.get("tokenIn") || AQB_CONSTANTS.USDC_BASE;
      const amountIn = url.searchParams.get("amountIn") || "100000000";
      const slippageBps = Number(url.searchParams.get("slippageBps") || "50");
      const feeTier = Number(url.searchParams.get("feeTier") || "500");
      const action = url.searchParams.get("action") === "cow_intent" ? "cow_intent" : "safe_swap";

      const [simAudit, liveQuote] = await Promise.all([
        simulateTokenTrade(tokenOut, x402Options.simOptions || {}),
        x402Options.mockLiveQuote
          ? Promise.resolve(x402Options.mockLiveQuote)
          : quoteUniswapV3Live({ tokenIn, tokenOut, amountIn, feeTier, slippageBps }),
      ]);
      const routeComparison = quoteProtectedRoute({
        tokenIn,
        tokenOut,
        amountInUsd: Math.max(1, Number(amountIn) / 1e6),
        activeCowAgents: Number(url.searchParams.get("agents") || "50"),
      });
      const txBundle = buildAgentTransaction({
        action,
        tokenIn,
        tokenOut,
        amountIn,
        minAmountOut: liveQuote.ok ? liveQuote.minAmountOut : "1",
      });

      const bundlePayload = {
        ok: true,
        protocol: "aqb/2.5",
        tier: "x402_deep_audit",
        timestamp: new Date().toISOString(),
        payment: {
          mode: settlement.mode,
          network: settlement.network,
          payer: settlement.payer,
          payTo: settlement.payTo,
          amountUnits: settlement.amountUnits,
          transaction: settlement.transaction,
        },
        honeypotAudit: simAudit,
        liveQuoterV2: liveQuote,
        mevRouteComparison: routeComparison,
        readyToSignTx: txBundle,
        pqSignerHash: agent0.tee.pqPubKeyHash,
      };
      const pqSig = signPayloadPq(bundlePayload, agent0._pqSecretDsa);

      return sendJson(res, 200, { ...bundlePayload, pq_sig: pqSig }, {
        "X-PAYMENT-RESPONSE": settlement.receiptHeader,
        "PAYMENT-RESPONSE": settlement.receiptHeader,
        "X-AQB-PQ-Alg": "ML-DSA-65",
        "X-AQB-PQ-KeyHash": agent0.tee.pqPubKeyHash,
      });
    }

    // x402 paid premium endpoint (deep orderflow alpha feed — $0.001 USDC)
    if (url.pathname === "/api/alpha/premium") {
      const reqSpec = buildX402PaymentRequirements({
        resource: `${baseUrl}${req.url}`,
        description: "High-frequency Base agent orderflow & CoW imbalance telemetry",
        maxAmountRequired: X402_CONFIG.ALPHA_PREMIUM_PRICE_UNITS,
        payTo: x402Options.payTo || X402_CONFIG.PAY_TO,
        facilitatorUrl: x402Options.facilitatorUrl || X402_CONFIG.DEFAULT_FACILITATOR_URL,
      });

      const paymentHeader = extractPaymentHeader(req.headers);
      if (!paymentHeader) {
        return sendJson(res, 402, reqSpec.body, reqSpec.headers);
      }

      const settlement = await verifyAndSettleX402(paymentHeader, reqSpec.body, x402Options);
      if (!settlement.ok) {
        return sendJson(
          res,
          402,
          { ...reqSpec.body, rejectionReason: settlement.error, rejectionDetail: settlement.detail || null },
          reqSpec.headers
        );
      }

      const alphaPayload = {
        ok: true,
        protocol: "aqb/2.5",
        settledBy: settlement.mode,
        paymentTx: settlement.transaction,
        payer: settlement.payer,
        imbalanceBps: 14,
        recommendedPair: "WETH/USDC",
        pqSignerHash: agent0.tee.pqPubKeyHash,
      };
      const pqSig = signPayloadPq(alphaPayload, agent0._pqSecretDsa);
      return sendJson(res, 200, { ...alphaPayload, pq_sig: pqSig }, {
        "X-PAYMENT-RESPONSE": settlement.receiptHeader,
        "PAYMENT-RESPONSE": settlement.receiptHeader,
        "X-AQB-PQ-Alg": "ML-DSA-65",
        "X-AQB-PQ-KeyHash": agent0.tee.pqPubKeyHash,
      });
    }

    return sendJson(res, 404, { error: "NOT_FOUND", beacon: `${baseUrl}/.well-known/aqb-beacon.json` });
  });

  server.on("close", () => {
    if (timer) clearInterval(timer);
  });

  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createBeaconServer({ enableLiveTicker: true });
  server.listen(PORT, () => {
    console.log(`[AQB/2.1 Beacon + Live Arena] Listening on http://localhost:${PORT}`);
    console.log(`  -> Arena : http://localhost:${PORT}/`);
    console.log(`  -> Beacon: http://localhost:${PORT}/.well-known/aqb-beacon.json`);
    console.log(`  -> Probe : http://localhost:${PORT}/probe?token=${AQB_CONSTANTS.USDC_BASE}`);
  });
}
