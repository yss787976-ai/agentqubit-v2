import test from "node:test";
import assert from "node:assert/strict";
import { handleRemoteMcpRequest, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY } from "../src/remote_mcp.mjs";
import { generatePqIdentity, verifyPayloadPq } from "../../trade-mcp/src/pq.mjs";
import { X402_CONFIG } from "../../trade-mcp/src/x402.mjs";

const BASE_URL = "https://agentqubit-beacon-v2.aqb-foundation.workers.dev";
const pq = generatePqIdentity(new Uint8Array(32).fill(7));

function makeRpcRequest(body, extraHeaders = {}) {
  return new Request(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

test("Remote MCP initialize + tools/list returns 7 tools and v2.9.3 serverInfo", async () => {
  const initResp = await handleRemoteMcpRequest({
    request: makeRpcRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    baseUrl: BASE_URL,
    env: {},
    pq,
    overrides: { baseUrl: BASE_URL, pqPubKeyHash: pq.pqPubKeyHash },
  });
  assert.equal(initResp.status, 200);
  const initJson = await initResp.json();
  assert.equal(initJson.result.serverInfo.version, "2.9.3");

  const listResp = await handleRemoteMcpRequest({
    request: makeRpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    baseUrl: BASE_URL,
    env: {},
    pq,
    overrides: { baseUrl: BASE_URL, pqPubKeyHash: pq.pqPubKeyHash },
  });
  const listJson = await listResp.json();
  assert.equal(listJson.result.tools.length, 7);
  assert.ok(listJson.result.tools.some((t) => t.name === "aqb_x402_deep_audit"));
});

test("Unpaid aqb_x402_deep_audit emits official @x402/mcp v2 PaymentRequired in structuredContent + content[0].text + PAYMENT-REQUIRED header", async () => {
  const stats = [];
  const resp = await handleRemoteMcpRequest({
    request: makeRpcRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "aqb_x402_deep_audit", arguments: {} },
    }),
    baseUrl: BASE_URL,
    env: {},
    pq,
    overrides: { baseUrl: BASE_URL, pqPubKeyHash: pq.pqPubKeyHash },
    recordStat: (k) => stats.push(k),
  });

  assert.equal(resp.status, 200);
  assert.ok(resp.headers.get("PAYMENT-REQUIRED"), "PAYMENT-REQUIRED header must be present");
  const json = await resp.json();
  const res = json.result;
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.x402Version, 2);
  assert.equal(res.structuredContent.resource.url, "mcp://tool/aqb_x402_deep_audit");
  assert.equal(res.structuredContent.accepts.length, 1);
  assert.equal(res.structuredContent.accepts[0].scheme, "exact");
  assert.equal(res.structuredContent.accepts[0].network, X402_CONFIG.NETWORK_V2);
  assert.equal(res.structuredContent.accepts[0].amount, X402_CONFIG.DEEP_AUDIT_PRICE_UNITS);
  assert.equal(res.structuredContent.accepts[0].payTo, X402_CONFIG.PAY_TO);
  assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent);
  assert.deepEqual(stats, ["mcp_tools_call", "audit_deep_402"]);
});

test("Rejected payment returns @x402/mcp v2 PaymentRequired with settlement failure message", async () => {
  const resp = await handleRemoteMcpRequest({
    request: makeRpcRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "aqb_x402_deep_audit",
        arguments: {},
        _meta: { [MCP_PAYMENT_META_KEY]: { x402Version: 2, payload: {} } },
      },
    }),
    baseUrl: BASE_URL,
    env: {},
    pq,
    overrides: { baseUrl: BASE_URL, pqPubKeyHash: pq.pqPubKeyHash },
    settleFn: async () => ({ ok: false, error: "UNDERPAID_AUTHORIZATION" }),
  });

  const json = await resp.json();
  assert.equal(json.result.isError, true);
  assert.equal(json.result.structuredContent.x402Version, 2);
  assert.match(json.result.structuredContent.error, /Payment settlement failed: UNDERPAID_AUTHORIZATION/);
});

test("Paid aqb_x402_deep_audit via _meta['x402/payment'] returns structuredContent + _meta['x402/payment-response'] + ML-DSA-65 sig", async () => {
  let receivedRaw = null;
  const mockReceipt = Buffer.from(JSON.stringify({ success: true, transaction: "0x" + "ab".repeat(32) })).toString("base64");
  const resp = await handleRemoteMcpRequest({
    request: makeRpcRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "aqb_x402_deep_audit",
        arguments: { token: "0x4200000000000000000000000000000000000006", amountIn: "100000000" },
        _meta: {
          [MCP_PAYMENT_META_KEY]: {
            x402Version: 2,
            accepted: { scheme: "exact", network: "eip155:8453", amount: "2000" },
            payload: { signature: "0xdeadbeef", authorization: { from: "0x1111111111111111111111111111111111111111" } },
          },
        },
      },
    }),
    baseUrl: BASE_URL,
    env: { BASE_RPC_URL: "https://mainnet.base.org" },
    pq,
    overrides: { baseUrl: BASE_URL, pqPubKeyHash: pq.pqPubKeyHash },
    settleFn: async (raw) => {
      receivedRaw = raw;
      return {
        ok: true,
        mode: "x402-facilitator-eip3009",
        network: "eip155:8453",
        payer: "0x1111111111111111111111111111111111111111",
        payTo: X402_CONFIG.PAY_TO,
        amountUnits: "2000",
        transaction: "0x" + "ab".repeat(32),
        receiptHeader: mockReceipt,
      };
    },
  });

  assert.equal(resp.status, 200);
  assert.ok(receivedRaw && JSON.parse(receivedRaw).x402Version === 2);
  assert.equal(resp.headers.get("PAYMENT-RESPONSE"), mockReceipt);
  assert.equal(resp.headers.get("X-PAYMENT-RESPONSE"), mockReceipt);

  const json = await resp.json();
  const res = json.result;
  assert.notEqual(res.isError, true);
  assert.equal(res._meta[MCP_PAYMENT_RESPONSE_META_KEY].success, true);
  assert.equal(res._meta[MCP_PAYMENT_RESPONSE_META_KEY].transaction, "0x" + "ab".repeat(32));
  assert.equal(res._meta[MCP_PAYMENT_RESPONSE_META_KEY].network, "eip155:8453");
  assert.equal(res._meta[MCP_PAYMENT_RESPONSE_META_KEY].payer, "0x1111111111111111111111111111111111111111");
  assert.equal(res.structuredContent.ok, true);
  assert.equal(res.structuredContent.protocol, "aqb/2.9.3");

  const { pq_sig, ...unsigned } = res.structuredContent;
  assert.equal(verifyPayloadPq(unsigned, pq_sig.signatureHex, pq.dsaPublicKeyHex, pq.pqPubKeyHash).valid, true);
});
