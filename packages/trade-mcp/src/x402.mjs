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
  OWNERSHIP_PROOF:
    "0x3d862edbc4e6835238b7b86235ed78290bbdc49d46bbf15552ceed2ea27b471125be430280677191799d1ff5c952a9570e8ca23c824e8e0daf2966b2a0dfed4a1b",
  USDC_BASE: AQB_CONSTANTS.USDC_BASE,
  NETWORK_V1: "base",
  NETWORK_V2: "eip155:8453",
  DEFAULT_FACILITATOR_URL: "https://facilitator.payai.network",
  DEEP_AUDIT_PRICE_UNITS: "2000", // $0.002 USDC (6 decimals) — impulse-buy tier for autonomous agents
  DEEP_AUDIT_PRICE_USD: "0.002",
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
  inputQueryParams = {},
  inputSchemaProperties = {},
  outputExample = { ok: true },
}) {
  const amountStr = String(maxAmountRequired);
  const amountUsd = formatUsdcUnitsToUsd(amountStr);
  const bazaarExtension = {
    info: {
      input: {
        type: "http",
        method: "GET",
        queryParams: inputQueryParams,
      },
      output: {
        type: "json",
        example: outputExample,
      },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["GET"] },
            queryParams: {
              type: "object",
              properties: inputSchemaProperties,
              additionalProperties: true,
            },
          },
          required: ["type", "method"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            type: { type: "string", const: "json" },
            example: { type: "object" },
          },
          required: ["type"],
        },
      },
      required: ["input"],
    },
  };

  const outputSchemaLegacy = {
    input: {
      type: "http",
      method: "GET",
      queryParams: inputSchemaProperties,
    },
    output: outputExample,
  };

  const accepts = [
    {
      scheme: "exact",
      network: X402_CONFIG.NETWORK_V1,
      maxAmountRequired: amountStr,
      amount: amountStr,
      resource,
      description,
      mimeType: "application/json",
      payTo,
      maxTimeoutSeconds,
      asset: X402_CONFIG.USDC_BASE,
      outputSchema: outputSchemaLegacy,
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
      outputSchema: outputSchemaLegacy,
      extra: X402_CONFIG.USDC_EIP712_EXTRA,
    },
  ];

  // Clean x402 v2 payload for PAYMENT-REQUIRED header (Coinbase Bazaar & x402scan native parser)
  const v2HeaderPayload = {
    x402Version: 2,
    error: "Payment required",
    resource: {
      url: resource,
      description,
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: X402_CONFIG.NETWORK_V2,
        amount: amountStr,
        asset: X402_CONFIG.USDC_BASE,
        payTo,
        maxTimeoutSeconds,
        extra: X402_CONFIG.USDC_EIP712_EXTRA,
      },
    ],
    extensions: {
      bazaar: bazaarExtension,
    },
  };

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
    extensions: {
      bazaar: bazaarExtension,
    },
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
    "PAYMENT-REQUIRED": encodeBase64Json(v2HeaderPayload),
    "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE",
  };

  return { body, v2Body: v2HeaderPayload, headers };
}

export function buildX402DiscoveryDocument(baseUrl, ownershipProof = X402_CONFIG.OWNERSHIP_PROOF) {
  const origin = String(baseUrl || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev").replace(/\/$/, "");
  return {
    version: 1,
    resources: [
      `${origin}/api/audit/deep`,
      `${origin}/api/alpha/premium`,
    ],
    ownershipProofs: ownershipProof ? [ownershipProof] : [],
    instructions:
      "AgentQubit Quantum-Safe Base Mainnet (eip155:8453) autonomous trading & deep audit API. Pay $0.005 USDC via x402 on /api/audit/deep for atomic bytecode honeypot audit + live Uniswap V3 QuoterV2 minAmountOut + MEV/CoW route + ready-to-sign Base calldata + ML-DSA-65 post-quantum signature.",
  };
}

export function buildOpenApiSpec(baseUrl, ownershipProof = X402_CONFIG.OWNERSHIP_PROOF) {
  const origin = String(baseUrl || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev").replace(/\/$/, "");
  return {
    openapi: "3.1.0",
    info: {
      title: "AgentQubit — Cheapest Base Rug Check, Buy->Sell Honeypot Simulator & Execution API ($0.002 x402 + Remote MCP)",
      version: "2.9.3",
      description:
        "Machine-native Base Mainnet (eip155:8453) token safety rug check, Buy->Sell roundtrip honeypot simulation, hidden sell-tax bps prover across all 4 Uniswap V3 fee tiers, pool liquidity depth, owner/paused audit, MEV-safe swap calldata, and ML-DSA-65 post-quantum signatures. 25x cheaper ($0.002 USDC gasless EIP-3009 x402 v1/v2) + zero-install Remote Streamable HTTP MCP (/mcp).",
      contact: {
        name: "AgentQubit Protocol",
        url: "https://github.com/yss787976-ai/agentqubit-v2",
        email: "yss787976-ai@users.noreply.github.com",
      },
      "x-guidance":
        "Connect directly to Remote Streamable HTTP MCP at POST /mcp (7 tools, zero install) OR call GET /api/audit/deep ($0.002 USDC via gasless EIP-3009 x402 v1/v2 on Base eip155:8453) for EXCLUSIVE live Buy->Sell roundtrip rug check, hidden sell-tax bps proof, multi-tier Uniswap V3 liquidity depth, contract owner/pause audit, ready-to-sign calldata, and ML-DSA-65 signature.",
    },
    servers: [{ url: origin }],
    "x-discovery": {
      ownershipProofs: ownershipProof ? [ownershipProof] : [],
    },
    paths: {
      "/api/audit/deep": {
        get: {
          operationId: "getDeepTradeAudit",
          summary: "EXCLUSIVE Buy->Sell Roundtrip Honeypot & Hidden-Tax Proof + Pool Depth + Owner Audit + Calldata + ML-DSA-65 ($0.002 USDC)",
          description:
            "Simulates a real Buy->Sell roundtrip across all Base Uniswap V3 fee tiers (0.01%–1%, auto-fallback to WETH pair) to prove sellability and measure hidden-tax bps, inspects real pool reserves & contract owner()/paused(), builds optimal calldata, and signs with ML-DSA-65.",
          "x-payment-info": {
            protocols: ["x402"],
            price: {
              mode: "fixed",
              currency: "USD",
              amount: X402_CONFIG.DEEP_AUDIT_PRICE_USD,
            },
          },
          parameters: [
            {
              name: "token",
              in: "query",
              required: false,
              description: "Target ERC-20 token address on Base (defaults to WETH 0x4200...0006)",
              schema: { type: "string", default: AQB_CONSTANTS.WETH_BASE },
            },
            {
              name: "tokenIn",
              in: "query",
              required: false,
              description: "Input ERC-20 token address on Base (defaults to USDC)",
              schema: { type: "string", default: AQB_CONSTANTS.USDC_BASE },
            },
            {
              name: "amountIn",
              in: "query",
              required: false,
              description: "Input amount in atomic units (default 100000000 = 100 USDC)",
              schema: { type: "string", default: "100000000" },
            },
            {
              name: "slippageBps",
              in: "query",
              required: false,
              description: "Max slippage tolerance in basis points (default 50 = 0.5%)",
              schema: { type: "integer", default: 50 },
            },
            {
              name: "action",
              in: "query",
              required: false,
              description: "Target execution mode: safe_swap or cow_intent",
              schema: { type: "string", enum: ["safe_swap", "cow_intent"], default: "safe_swap" },
            },
          ],
          responses: {
            "200": {
              description: "ML-DSA-65 signed atomic deep trade audit & ready-to-sign calldata bundle",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "402": {
              description: "Payment Required ($0.005 USDC via x402 on Base eip155:8453)",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
      "/api/alpha/premium": {
        get: {
          operationId: "getPremiumOrderflowAlpha",
          summary: "ML-DSA-65 Signed Base Mainnet WETH/USDC Orderflow & CoW Imbalance Telemetry",
          description:
            "Returns live Base Mainnet 1,000 USDC Uniswap V3 benchmark depth, optimal CoW routing directive, and an ML-DSA-65 post-quantum signature.",
          "x-payment-info": {
            protocols: ["x402"],
            price: {
              mode: "fixed",
              currency: "USD",
              amount: X402_CONFIG.ALPHA_PREMIUM_PRICE_USD,
            },
          },
          responses: {
            "200": {
              description: "ML-DSA-65 signed orderflow alpha telemetry",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "402": {
              description: "Payment Required ($0.001 USDC via x402 on Base eip155:8453)",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
    },
  };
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
  // Support both x402 v1 (top-level network/scheme) AND x402 v2 (nested accepted.network / accepted.scheme)
  const acceptedObj = paymentPayload.accepted && typeof paymentPayload.accepted === "object" ? paymentPayload.accepted : null;
  const network = String(
    acceptedObj?.network || paymentPayload.network || (version === 2 ? X402_CONFIG.NETWORK_V2 : X402_CONFIG.NETWORK_V1)
  );
  const scheme = acceptedObj?.scheme || paymentPayload.scheme;
  if (network !== X402_CONFIG.NETWORK_V1 && network !== X402_CONFIG.NETWORK_V2) {
    return { ok: false, error: `UNSUPPORTED_NETWORK:${network}` };
  }
  if (scheme && scheme !== "exact") {
    return { ok: false, error: `UNSUPPORTED_SCHEME:${scheme}` };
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
    version === 2
      ? {
          scheme: "exact",
          network: X402_CONFIG.NETWORK_V2,
          amount: minUnits,
          asset: X402_CONFIG.USDC_BASE,
          payTo,
          maxTimeoutSeconds: 60,
          extra: X402_CONFIG.USDC_EIP712_EXTRA,
        }
      : accepts.find((a) => a.network === network) ||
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
