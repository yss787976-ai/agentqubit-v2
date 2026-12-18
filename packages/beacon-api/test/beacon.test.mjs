import test from "node:test";
import assert from "node:assert/strict";
import { createBeaconServer } from "../src/server.mjs";
import { verifyPayloadPq } from "../../trade-mcp/src/pq.mjs";

test("Beacon API serves PQ-signed AQB/2.2 discovery, pubkey, A2A card, llms.txt, Arena HTML, and strict x402 monetization", async () => {
  const replaySet = new Set();
  const mockFetch = async (url) => {
    if (url.endsWith("/verify")) {
      return { ok: true, json: async () => ({ isValid: true, payer: "0x1111111111111111111111111111111111111111" }) };
    }
    if (url.endsWith("/settle")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          transaction: "0x" + "ef".repeat(32),
          network: "base",
          payer: "0x1111111111111111111111111111111111111111",
        }),
      };
    }
    throw new Error("unexpected facilitator url");
  };

  const server = createBeaconServer({
    x402Options: {
      fetchFn: mockFetch,
      replaySet,
      simOptions: { mockBytecode: "0x6080604052", mockMeta: { symbol: "WETH", decimals: 18 } },
      mockLiveQuote: { ok: true, expectedAmountOut: "50000000000000000", minAmountOut: "49750000000000000" },
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Machine-native beacon signed with ML-DSA-65
    const rBeacon = await fetch(`${base}/.well-known/aqb-beacon.json`);
    assert.equal(rBeacon.status, 200);
    assert.equal(rBeacon.headers.get("x-aqb-protocol"), "aqb/2.2");
    assert.equal(rBeacon.headers.get("x-aqb-pq-alg"), "ML-DSA-65");
    const beaconWithSig = await rBeacon.json();
    assert.equal(beaconWithSig.proto, "aqb/2.2");
    assert.equal(beaconWithSig.att.spawn_x, 1.35);
    assert.equal(beaconWithSig.pq_sig.alg, "ML-DSA-65");
    assert.equal(beaconWithSig.primitives.x402_deep_audit.price_usdc, "0.005");

    // 1b. Fetch PQ public key & cryptographically verify the live beacon signature
    const rPub = await fetch(`${base}/.well-known/pq-pubkey.json`);
    assert.equal(rPub.status, 200);
    const pub = await rPub.json();
    const { pq_sig, ...unsignedPayload } = beaconWithSig;
    const pqCheck = verifyPayloadPq(unsignedPayload, pq_sig.signatureHex, pub.dsaPublicKeyHex, pub.pqPubKeyHash);
    assert.equal(pqCheck.valid, true);

    // 2. A2A Agent Card
    const rCard = await fetch(`${base}/.well-known/agent-card.json`);
    assert.equal(rCard.status, 200);
    const card = await rCard.json();
    assert.equal(card.protocol, "a2a/1.0");
    assert.equal(card.version, "2.5.0");

    // 3. llms.txt
    const rLlms = await fetch(`${base}/llms.txt`);
    assert.equal(rLlms.status, 200);
    const llms = await rLlms.text();
    assert.ok(llms.includes("AgentQubit v2.2"));
    assert.ok(llms.includes("/api/audit/deep"));

    // 4. Read-only Arena UI
    const rUi = await fetch(`${base}/`);
    assert.equal(rUi.status, 200);
    const html = await rUi.text();
    assert.ok(html.includes("SOVEREIGN ARENA"));

    // 5a. x402 Deep Audit ($0.005 USDC) returns strict 402 without header
    const r402Deep = await fetch(`${base}/api/audit/deep`);
    assert.equal(r402Deep.status, 402);
    assert.ok(r402Deep.headers.get("payment-required"));
    const body402Deep = await r402Deep.json();
    assert.equal(body402Deep.maxAmountRequired, "5000");
    assert.equal(body402Deep.payTo, "0x2d3D0d01940900692aA9bEB4BA304470a54E2438");

    // 5b. Forged X-PAYMENT string is REJECTED with 402 (never blindly trusted!)
    const rForged = await fetch(`${base}/api/audit/deep`, {
      headers: { "X-PAYMENT": "x402-demo-proof" },
    });
    assert.equal(rForged.status, 402);
    const forgedBody = await rForged.json();
    assert.equal(forgedBody.rejectionReason, "INVALID_X402_PAYMENT_ENCODING");

    // 5c. Valid facilitator-settled x402 EIP-3009 payment returns 200 + readyToSignTx + valid ML-DSA-65 signature
    const validX402Header = Buffer.from(
      JSON.stringify({
        x402Version: 1,
        scheme: "exact",
        network: "base",
        payload: {
          authorization: {
            from: "0x1111111111111111111111111111111111111111",
            to: "0x2d3D0d01940900692aA9bEB4BA304470a54E2438",
            value: "5000",
          },
          signature: "0x" + "ab".repeat(65),
        },
      })
    ).toString("base64");

    const rPaidDeep = await fetch(`${base}/api/audit/deep?amountIn=100000000`, {
      headers: { "X-PAYMENT": validX402Header },
    });
    assert.equal(rPaidDeep.status, 200);
    assert.ok(rPaidDeep.headers.get("x-payment-response"));
    const paidDeep = await rPaidDeep.json();
    assert.equal(paidDeep.ok, true);
    assert.equal(paidDeep.tier, "x402_deep_audit");
    assert.equal(paidDeep.readyToSignTx.ok, true);
    assert.equal(paidDeep.readyToSignTx.steps.length, 2);
    const { pq_sig: auditSig, ...unsignedAudit } = paidDeep;
    const auditPqCheck = verifyPayloadPq(unsignedAudit, auditSig.signatureHex, pub.dsaPublicKeyHex, pub.pqPubKeyHash);
    assert.equal(auditPqCheck.valid, true);

    // 5d. /api/alpha/premium ($0.001 USDC) also enforces strict x402
    const r402Alpha = await fetch(`${base}/api/alpha/premium`);
    assert.equal(r402Alpha.status, 402);
    const rPaidAlpha = await fetch(`${base}/api/alpha/premium`, {
      headers: { "X-PAYMENT": validX402Header },
    });
    assert.equal(rPaidAlpha.status, 200);
    const paidAlpha = await rPaidAlpha.json();
    assert.equal(paidAlpha.ok, true);

    // 6. Quote endpoint
    const rQuote = await fetch(`${base}/api/quote?amountIn=1000&agents=150`);
    assert.equal(rQuote.status, 200);
    const q = await rQuote.json();
    assert.equal(q.ok, true);
    assert.ok(q.expectedEdgeVsRawDexBps > 20);
  } finally {
    server.close();
  }
});
