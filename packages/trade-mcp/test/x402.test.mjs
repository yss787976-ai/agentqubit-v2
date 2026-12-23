import test from "node:test";
import assert from "node:assert/strict";
import {
  X402_CONFIG,
  buildX402PaymentRequirements,
  verifyAndSettleX402,
} from "../src/x402.mjs";

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function padAddr(addr) {
  return "0x" + "0".repeat(24) + addr.replace(/^0x/, "").toLowerCase();
}

test("1. x402 requirements payload matches Base Mainnet v1 + v2 standard & treasury payTo", () => {
  const { body, headers } = buildX402PaymentRequirements({
    resource: "https://agentqubit-beacon-v2.aqb-foundation.workers.dev/api/audit/deep",
    description: "Deep Audit",
    maxAmountRequired: X402_CONFIG.DEEP_AUDIT_PRICE_UNITS,
  });
  assert.equal(body.x402Version, 1);
  assert.equal(body.payTo, "0x2d3D0d01940900692aA9bEB4BA304470a54E2438");
  assert.equal(body.maxAmountRequired, "2000");
  assert.equal(body.amountUsd, "0.002");
  assert.equal(body.accepts.length, 2);
  assert.equal(body.accepts[0].network, "base");
  assert.equal(body.accepts[1].network, "eip155:8453");
  assert.ok(headers["PAYMENT-REQUIRED"]);
  assert.ok(headers["WWW-Authenticate"].includes("eip155:8453"));
});

test("2. x402 strictly rejects forged, random, underpaid, or wrong-recipient payment headers", async () => {
  const { body } = buildX402PaymentRequirements({
    resource: "https://aqb.test/api/audit/deep",
    description: "Deep Audit",
    maxAmountRequired: "5000",
  });

  // Forged demo string MUST fail
  const r1 = await verifyAndSettleX402("x402-demo-proof", body);
  assert.equal(r1.ok, false);
  assert.equal(r1.error, "INVALID_X402_PAYMENT_ENCODING");

  // Wrong recipient in EIP-3009 authorization MUST fail before calling facilitator
  const badRecipient = Buffer.from(
    JSON.stringify({
      x402Version: 1,
      scheme: "exact",
      network: "base",
      payload: {
        authorization: {
          from: "0x1111111111111111111111111111111111111111",
          to: "0x9999999999999999999999999999999999999999",
          value: "5000",
        },
        signature: "0x1234",
      },
    })
  ).toString("base64");
  const r2 = await verifyAndSettleX402(badRecipient, body);
  assert.equal(r2.ok, false);
  assert.equal(r2.error, "RECIPIENT_MISMATCH");

  // Underpaid authorization MUST fail
  const underpaid = Buffer.from(
    JSON.stringify({
      x402Version: 1,
      scheme: "exact",
      network: "base",
      payload: {
        authorization: {
          from: "0x1111111111111111111111111111111111111111",
          to: X402_CONFIG.PAY_TO,
          value: "4999",
        },
        signature: "0x1234",
      },
    })
  ).toString("base64");
  const r3 = await verifyAndSettleX402(underpaid, body);
  assert.equal(r3.ok, false);
  assert.equal(r3.error, "UNDERPAID_AUTHORIZATION");
});

test("3. x402 verifies & settles valid EIP-3009 payload via Facilitator (/verify + /settle)", async () => {
  const { body } = buildX402PaymentRequirements({
    resource: "https://aqb.test/api/audit/deep",
    description: "Deep Audit",
    maxAmountRequired: "5000",
  });

  const validHeader = Buffer.from(
    JSON.stringify({
      x402Version: 1,
      scheme: "exact",
      network: "base",
      payload: {
        authorization: {
          from: "0x1111111111111111111111111111111111111111",
          to: X402_CONFIG.PAY_TO,
          value: "5000",
        },
        signature: "0x" + "ab".repeat(65),
      },
    })
  ).toString("base64");

  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.endsWith("/verify")) {
      return {
        ok: true,
        json: async () => ({ isValid: true, payer: "0x1111111111111111111111111111111111111111" }),
      };
    }
    if (url.endsWith("/settle")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          transaction: "0x" + "cd".repeat(32),
          network: "base",
          payer: "0x1111111111111111111111111111111111111111",
        }),
      };
    }
    throw new Error("unexpected url");
  };

  const res = await verifyAndSettleX402(validHeader, body, { fetchFn: mockFetch });
  assert.equal(res.ok, true);
  assert.equal(res.mode, "x402-facilitator-eip3009");
  assert.equal(res.transaction, "0x" + "cd".repeat(32));
  assert.equal(calls.length, 2);
  assert.ok(res.receiptHeader);
});

test("4. x402 verifies direct Base Mainnet USDC Transfer tx proof & blocks replay", async () => {
  const { body } = buildX402PaymentRequirements({
    resource: "https://aqb.test/api/audit/deep",
    description: "Deep Audit",
    maxAmountRequired: "5000",
  });

  const txHash = "0x" + "99".repeat(32);
  const replaySet = new Set();
  const mockReceipt = async () => ({
    status: "success",
    logs: [
      {
        address: X402_CONFIG.USDC_BASE,
        topics: [
          ERC20_TRANSFER_TOPIC,
          padAddr("0x2222222222222222222222222222222222222222"),
          padAddr(X402_CONFIG.PAY_TO),
        ],
        data: "0x1388", // 5000 units = $0.005 USDC
      },
    ],
  });

  const first = await verifyAndSettleX402(`tx:${txHash}`, body, {
    fetchReceipt: mockReceipt,
    replaySet,
  });
  assert.equal(first.ok, true);
  assert.equal(first.mode, "onchain-usdc-tx");
  assert.equal(first.amountUnits, "5000");

  // Replay attempt with same txHash MUST be rejected
  const replay = await verifyAndSettleX402(`tx:${txHash}`, body, {
    fetchReceipt: mockReceipt,
    replaySet,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error, "TX_PROOF_ALREADY_REDEEMED");
});

test("5. x402 v2 nested accepted.network/scheme payload verifies & settles cleanly", async () => {
  const { body } = buildX402PaymentRequirements({
    resource: "https://aqb.test/api/audit/deep",
    description: "Deep Audit",
    maxAmountRequired: "2000",
  });
  const v2Header = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted: {
        scheme: "exact",
        network: "eip155:8453",
        amount: "2000",
        asset: X402_CONFIG.USDC_BASE,
        payTo: X402_CONFIG.PAY_TO,
      },
      payload: {
        authorization: {
          from: "0x1111111111111111111111111111111111111111",
          to: X402_CONFIG.PAY_TO,
          value: "2000",
        },
        signature: "0x" + "ef".repeat(65),
      },
    })
  ).toString("base64");

  let sentReq = null;
  const mockFetch = async (url, init) => {
    sentReq = JSON.parse(init.body);
    if (url.endsWith("/verify")) return { ok: true, json: async () => ({ isValid: true, payer: "0x1111111111111111111111111111111111111111" }) };
    return { ok: true, json: async () => ({ success: true, transaction: "0x" + "77".repeat(32), network: "eip155:8453" }) };
  };
  const res = await verifyAndSettleX402(v2Header, body, { fetchFn: mockFetch });
  assert.equal(res.ok, true);
  assert.equal(sentReq.x402Version, 2);
  assert.equal(sentReq.paymentRequirements.network, "eip155:8453");
  assert.equal(sentReq.paymentRequirements.amount, "2000");
});
