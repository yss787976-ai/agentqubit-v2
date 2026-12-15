import test from "node:test";
import assert from "node:assert/strict";
import { createBeaconServer } from "../src/server.mjs";
import { verifyPayloadPq } from "../../trade-mcp/src/pq.mjs";

test("Beacon API serves PQ-signed AQB/2.2 discovery, pubkey, A2A card, llms.txt, Arena HTML, and x402 gate", async () => {
  const server = createBeaconServer();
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

    // 3. llms.txt
    const rLlms = await fetch(`${base}/llms.txt`);
    assert.equal(rLlms.status, 200);
    const llms = await rLlms.text();
    assert.ok(llms.includes("AgentQubit v2.2"));

    // 4. Read-only Arena UI
    const rUi = await fetch(`${base}/`);
    assert.equal(rUi.status, 200);
    const html = await rUi.text();
    assert.ok(html.includes("SOVEREIGN ARENA"));

    // 5. x402 Payment Required gate (402 without header, 200 with header)
    const r402 = await fetch(`${base}/api/alpha/premium`);
    assert.equal(r402.status, 402);
    const body402 = await r402.json();
    assert.equal(body402.scheme, "x402");

    const rPaid = await fetch(`${base}/api/alpha/premium`, {
      headers: { "X-PAYMENT": "x402-demo-proof" },
    });
    assert.equal(rPaid.status, 200);
    const paid = await rPaid.json();
    assert.equal(paid.ok, true);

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
