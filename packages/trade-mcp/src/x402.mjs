import { createPublicClient, http, isAddress } from "viem";
import { base } from "viem/chains";
import { AQB_CONSTANTS } from "./beacon.mjs";

/**
 * AgentQubit v2.5 — Real x402 USDC Payment Verification & Settlement (Base Mainnet)
 * Supports:
 *   1. Standard x402 v1 ("base") & v2 ("eip155:8453") EIP-3009 payloads via live Base Mainnet facilitator
 *      (default: https://facilitator.payai.network — zero-API-key, Base Mainnet exact USDC).
 *   2. Direct Base Mainnet ERC-20 USDC transfer receipt proof (`X-PAYMENT: tx:0x<64-hex>`)
 *      verified live against Base RPC `eth_getTransactionReceipt` with replay protection.
 * Strict mode: forged, empty, underpaid, or wrong-recipient headers are ALWAYS rejected with HTTP 402.
 */

export const X402_CONFIG = {
  PAY_TO: "0x2d3D0d01940900692aA9bEB4BA304470a54E2438",
  USDC_BASE: AQB_CONSTANTS.USDC_BASE,
  NETWORK_V1: "base",
  NETWORK_V2: "eip155:8453",
  DEFAULT_FACILITATOR_URL: "https://facilitator.payai.network",
  DEEP_AUDIT_PRICE_UNITS: "5000", // $0.005 USDC (6 decimals)
  DEEP_AUDIT_PRICE_USD: "0.005",
  ALPHA_PREMIUM_PRICE_UNITS: "1000", // $0.001 USDC (6 decimals)
  ALPHA_PREMIUM_PRICE_USD: "0.001",
  USDC_EIP712_EXTRA: { name: "USD Coin", version: "2" },
};

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const BASE_RPC_URLS = [
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
];

// In-isolate replay guard for direct on-chain tx proofs
const defaultConsumedTxSet = new Set();

function encodeBase64Json(obj) {
  const json = JSON.stringify(obj);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(json, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function decodeBase64OrJson(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  try {
    let decoded;
    if (typeof Buffer !== "undefined") {
      decoded = Buffer.from(trimmed, "base64").toString("utf8");
    } else {
      decoded = atob(trimmed);
    }
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

export function formatUsdcUnitsToUsd(units) {
  const n = Number(units) / 1e6;
  return Number.isFinite(n) ? n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") : "0";
}

export function buildX402PaymentRequirements({
  resource,
  description,
  maxAmountRequired,
  payTo = X402_CONFIG.PAY_TO,
  facilitatorUrl = X402_CONFIG.DEFAULT_FACILITATOR_URL,
  maxTimeoutSeconds = 60,
}) {
  const amountStr = String(maxAmountRequired);
  const amountUsd = formatUsdcUnitsToUsd(amountStr);
  const accepts = [
    {
      scheme: "exact",
      network: X402_CONFIG.NETWORK_V1,
      maxAmountRequired: amountStr,
      resource,
      description,
      mimeType: "application/json",
      payTo,
      maxTimeoutSeconds,
      asset: X402_CONFIG.USDC_BASE,
      extra: X402_CONFIG.USDC_EIP712_EXTRA,
    },
    {
      scheme: "exact",
      network: X402_CONFIG.NETWORK_V2,
      maxAmountRequired: amountStr,
      amount: amountStr,
      resource,
      description,
      mimeType: "application/json",
      payTo,
      maxTimeoutSeconds,
      asset: X402_CONFIG.USDC_BASE,
      extra: X402_CONFIG.USDC_EIP712_EXTRA,
    },
  ];

  const body = {
    x402Version: 1,
    error: "PAYMENT_REQUIRED",
    scheme: "x402",
    network: X402_CONFIG.NETWORK_V2,
    asset: X402_CONFIG.USDC_BASE,
    payTo,
    maxAmountRequired: amountStr,
    amountUsd,
    description,
    facilitator: facilitatorUrl,
    accepts,
    directTxProof: {
      header: "X-PAYMENT: tx:<base_mainnet_usdc_transfer_tx_hash>",
      chainId: 8453,
      asset: X402_CONFIG.USDC_BASE,
      payTo,
      minUnits: amountStr,
    },
  };

  const headers = {
    "WWW-Authenticate": `x402 network="eip155:8453", asset="${X402_CONFIG.USDC_BASE}", amount="${amountUsd}", payTo="${payTo}"`,
    "PAYMENT-REQUIRED": encodeBase64Json(body),
    "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE",
  };

  return { body, headers };
}

export function extractPaymentHeader(headersLike) {
  if (!headersLike) return null;
  if (typeof headersLike.get === "function") {
    return (
      headersLike.get("x-payment") ||
      headersLike.get("payment-signature") ||
      headersLike.get("X-PAYMENT") ||
      headersLike.get("PAYMENT-SIGNATURE") ||
      null
    );
  }
  return (
    headersLike["x-payment"] ||
    headersLike["payment-signature"] ||
    headersLike["X-PAYMENT"] ||
    headersLike["PAYMENT-SIGNATURE"] ||
    null
  );
}

async function fetchReceiptFromBase(txHash, rpcUrl) {
  const candidates = [...new Set([rpcUrl, ...BASE_RPC_URLS].filter(Boolean))];
  let lastErr = null;
  for (const url of candidates) {
    try {
      const client = createPublicClient({
        chain: base,
        transport: http(url, { timeout: 6000 }),
      });
      const receipt = await client.getTransactionReceipt({ hash: txHash });
      if (receipt) return receipt;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("TX_RECEIPT_NOT_FOUND");
}

function topicToAddress(topic) {
  if (!topic || typeof topic !== "string" || topic.length < 42) return "";
  return ("0x" + topic.slice(-40)).toLowerCase();
}

async function verifyDirectUsdcTxProof(txHash, { payTo, minUnits, rpcUrl, fetchReceipt, replaySet }) {
  const normalizedHash = txHash.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalizedHash)) {
    return { ok: false, error: "INVALID_TX_HASH_FORMAT" };
  }
  if (replaySet.has(normalizedHash)) {
    return { ok: false, error: "TX_PROOF_ALREADY_REDEEMED" };
  }

  let receipt;
  try {
    receipt = fetchReceipt
      ? await fetchReceipt(normalizedHash)
      : await fetchReceiptFromBase(normalizedHash, rpcUrl);
  } catch (err) {
    return { ok: false, error: "ONCHAIN_RECEIPT_LOOKUP_FAILED", detail: err?.shortMessage || err?.message };
  }

  const succeeded = receipt && (receipt.status === "success" || receipt.status === "0x1" || receipt.status === 1);
  if (!succeeded) {
    return { ok: false, error: "ONCHAIN_TX_NOT_CONFIRMED_OR_REVERTED" };
  }

  const targetUsdc = X402_CONFIG.USDC_BASE.toLowerCase();
  const targetPayTo = payTo.toLowerCase();
  const minBig = BigInt(minUnits);

  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  for (const log of logs) {
    const addr = String(log.address || "").toLowerCase();
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (addr !== targetUsdc) continue;
    if (String(topics[0] || "").toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    const toAddr = topicToAddress(topics[2]);
    if (toAddr !== targetPayTo) continue;

    let amountBig = 0n;
    try {
      amountBig = BigInt(log.data || "0x0");
    } catch {
      continue;
    }

    if (amountBig >= minBig) {
      const payer = topicToAddress(topics[1]);
      replaySet.add(normalizedHash);
      const settlement = {
        success: true,
        mode: "onchain-usdc-tx",
        transaction: normalizedHash,
        network: X402_CONFIG.NETWORK_V2,
        payer,
        payTo,
        amountUnits: amountBig.toString(),
      };
      return {
        ok: true,
        ...settlement,
        receiptHeader: encodeBase64Json(settlement),
      };
    }
  }

  return { ok: false, error: "USDC_TRANSFER_TO_PAYTO_NOT_FOUND_OR_UNDERPAID" };
}

/**
 * Verifies & settles an x402 payment header strictly against Base Mainnet.
 * Never accepts unverified strings.
 */
export async function verifyAndSettleX402(paymentHeader, requirementsBody, options = {}) {
  const raw = String(paymentHeader || "").trim();
  if (!raw) {
    return { ok: false, error: "MISSING_PAYMENT_HEADER" };
  }

  const payTo = options.payTo || requirementsBody?.payTo || X402_CONFIG.PAY_TO;
  const minUnits = String(requirementsBody?.maxAmountRequired || X402_CONFIG.DEEP_AUDIT_PRICE_UNITS);
  const replaySet = options.replaySet || defaultConsumedTxSet;

  // Path 1: Direct Base Mainnet USDC Transfer Tx Proof (`tx:0x<64-hex>`)
  if (/^tx:0x[0-9a-fA-F]{64}$/.test(raw)) {
    return verifyDirectUsdcTxProof(raw.slice(3), {
      payTo,
      minUnits,
      rpcUrl: options.rpcUrl,
      fetchReceipt: options.fetchReceipt,
      replaySet,
    });
  }

  // Path 2: Standard x402 Base64/JSON EIP-3009 payment payload verified & settled via Facilitator
  const paymentPayload = decodeBase64OrJson(raw);
  if (!paymentPayload || typeof paymentPayload !== "object") {
    return { ok: false, error: "INVALID_X402_PAYMENT_ENCODING" };
  }

  const version = Number(paymentPayload.x402Version || 1);
  const network = String(paymentPayload.network || (version === 2 ? X402_CONFIG.NETWORK_V2 : X402_CONFIG.NETWORK_V1));
  if (network !== X402_CONFIG.NETWORK_V1 && network !== X402_CONFIG.NETWORK_V2) {
    return { ok: false, error: `UNSUPPORTED_NETWORK:${network}` };
  }
  if (paymentPayload.scheme && paymentPayload.scheme !== "exact") {
    return { ok: false, error: `UNSUPPORTED_SCHEME:${paymentPayload.scheme}` };
  }
  if (!paymentPayload.payload || typeof paymentPayload.payload !== "object") {
    return { ok: false, error: "MISSING_EIP3009_PAYLOAD" };
  }

  // Pre-validate EIP-3009 authorization fields locally before hitting facilitator
  const auth = paymentPayload.payload.authorization;
  if (auth && typeof auth === "object") {
    if (!isAddress(auth.to || "") || auth.to.toLowerCase() !== payTo.toLowerCase()) {
      return { ok: false, error: "RECIPIENT_MISMATCH" };
    }
    try {
      if (BigInt(auth.value) < BigInt(minUnits)) {
        return { ok: false, error: "UNDERPAID_AUTHORIZATION" };
      }
    } catch {
      return { ok: false, error: "INVALID_AUTHORIZATION_VALUE" };
    }
  }

  const accepts = Array.isArray(requirementsBody?.accepts) ? requirementsBody.accepts : [];
  const paymentRequirements =
    accepts.find((a) => a.network === network) ||
    accepts[0] || {
      scheme: "exact",
      network,
      maxAmountRequired: minUnits,
      payTo,
      asset: X402_CONFIG.USDC_BASE,
      maxTimeoutSeconds: 60,
      extra: X402_CONFIG.USDC_EIP712_EXTRA,
    };

  const facilitatorUrl = (options.facilitatorUrl || requirementsBody?.facilitator || X402_CONFIG.DEFAULT_FACILITATOR_URL).replace(/\/$/, "");
  const fetchFn = options.fetchFn || fetch;
  const reqBody = JSON.stringify({
    x402Version: version,
    paymentPayload,
    paymentRequirements,
  });

  // Step 1: Facilitator /verify
  let verifyJson;
  try {
    const vResp = await fetchFn(`${facilitatorUrl}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: reqBody,
    });
    verifyJson = await vResp.json();
    if (!vResp.ok || !verifyJson?.isValid) {
      return {
        ok: false,
        error: verifyJson?.invalidReason || verifyJson?.error || "X402_FACILITATOR_VERIFY_REJECTED",
        detail: verifyJson?.invalidMessage || null,
      };
    }
  } catch (err) {
    return { ok: false, error: "X402_FACILITATOR_VERIFY_UNREACHABLE", detail: err?.message };
  }

  // Step 2: Facilitator /settle (executes on-chain USDC EIP-3009 transferWithAuthorization -> payTo)
  let settleJson;
  try {
    const sResp = await fetchFn(`${facilitatorUrl}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: reqBody,
    });
    settleJson = await sResp.json();
    if (!sResp.ok || !settleJson?.success) {
      return {
        ok: false,
        error: settleJson?.errorReason || settleJson?.error || "X402_FACILITATOR_SETTLE_FAILED",
        detail: settleJson?.errorMessage || null,
      };
    }
  } catch (err) {
    return { ok: false, error: "X402_FACILITATOR_SETTLE_UNREACHABLE", detail: err?.message };
  }

  const txHash = settleJson.transaction || settleJson.txHash || null;
  const payer = settleJson.payer || verifyJson.payer || auth?.from || null;
  const settlement = {
    success: true,
    mode: "x402-facilitator-eip3009",
    transaction: txHash,
    network: settleJson.network || network,
    payer,
    payTo,
    amountUnits: minUnits,
    facilitator: facilitatorUrl,
  };

  return {
    ok: true,
    ...settlement,
    receiptHeader: encodeBase64Json(settlement),
  };
}
