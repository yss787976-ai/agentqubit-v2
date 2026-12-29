import { buildBeaconPayload, AQB_CONSTANTS } from "../../trade-mcp/src/beacon.mjs";
import { simulateTokenTrade, quoteProtectedRoute, evaluateSignalEscrow, quoteUniswapV3Live } from "../../trade-mcp/src/simulator.mjs";
import { buildAgentTransaction } from "../../trade-mcp/src/txbuilder.mjs";
import { runExclusiveDeepAudit, scoreDeepAudit } from "../../trade-mcp/src/deep_audit.mjs";
import { signPayloadPq } from "../../trade-mcp/src/pq.mjs";
import {
  X402_CONFIG,
  buildX402PaymentRequirements,
  extractPaymentHeader,
  verifyAndSettleX402,
} from "../../trade-mcp/src/x402.mjs";

/**
 * AgentQubit v2.9.3 — Remote Streamable HTTP MCP Server (/mcp)
 * Zero-install MCP JSON-RPC 2.0 endpoint on Cloudflare Workers ($0/mo).
 * Full @x402/mcp v2 auto-pay compliance:
 *   - Unpaid calls return standard structuredContent + content[0].text PaymentRequired (x402Version: 2) + isError: true + PAYMENT-REQUIRED header.
 *   - Accepts payment via params._meta["x402/payment"] (official @x402/mcp auto-pay), args.paymentHeader, or HTTP X-PAYMENT / PAYMENT-SIGNATURE.
 *   - Paid calls return structuredContent + _meta["x402/payment-response"] + PAYMENT-RESPONSE & X-PAYMENT-RESPONSE headers.
 */

export const MCP_PAYMENT_META_KEY = "x402/payment";
export const MCP_PAYMENT_RESPONSE_META_KEY = "x402/payment-response";

export const REMOTE_MCP_TOOLS = [
  {
    name: "aqb_discover",
    description: "Returns the compact AQB/2.2 machine-native discovery beacon (Base Mainnet contracts, fees, x402 endpoints, PQ key hash).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "aqb_sim_trade",
    description: "Free zero-auth Base Mainnet ERC-20 bytecode selector honeypot & metadata audit via live eth_call.",
    inputSchema: {
      type: "object",
      properties: {
        tokenAddress: { type: "string", description: "0x ERC-20 token address on Base (chain 8453)" },
      },
      required: ["tokenAddress"],
    },
  },
  {
    name: "aqb_quote_route",
    description: "Compares execution cost & MEV savings between raw DEX, AgentExecutionRouter (5 bps), and internal CoW match (2 bps).",
    inputSchema: {
      type: "object",
      properties: {
        tokenIn: { type: "string", description: "Input token address or symbol" },
        tokenOut: { type: "string", description: "Output token address or symbol" },
        amountInUsd: { type: "number", description: "Trade size in USD" },
        activeCowAgents: { type: "integer", description: "Active agents in CoW pool (default 50)" },
      },
      required: ["tokenIn", "tokenOut", "amountInUsd"],
    },
  },
  {
    name: "aqb_live_quote",
    description: "Queries live Base Mainnet Uniswap V3 QuoterV2 for exact expectedAmountOut and slippage-protected minAmountOut.",
    inputSchema: {
      type: "object",
      properties: {
        tokenIn: { type: "string", description: "Input ERC-20 address (default USDC)" },
        tokenOut: { type: "string", description: "Output ERC-20 address (default WETH)" },
        amountIn: { type: "string", description: "Exact integer atomic units (default '100000000' = 100 USDC)" },
        feeTier: { type: "integer", description: "Uniswap V3 fee tier: 100, 500, 3000, or 10000 (default 500)" },
        slippageBps: { type: "integer", description: "Slippage tolerance in bps (default 50)" },
      },
      required: ["amountIn"],
    },
  },
  {
    name: "aqb_build_tx",
    description: "Builds ready-to-sign Base Mainnet (chainId 8453) EVM calldata with automatic live QuoterV2 minAmountOut.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["safe_swap", "cow_intent", "stop_order", "set_risk_policy", "publish_signal", "buy_signal"],
        },
        tokenIn: { type: "string" },
        tokenOut: { type: "string" },
        amountIn: { type: "string" },
        minAmountOut: { type: "string" },
        slippageBps: { type: "integer" },
      },
      required: ["action"],
    },
  },
  {
    name: "aqb_signal_escrow",
    description: "Computes exact EV & settlement terms for Agent-to-Agent win-only USDC trading signals (100% refund on miss).",
    inputSchema: {
      type: "object",
      properties: {
        positionUsd: { type: "number" },
        targetMoveBps: { type: "integer" },
        stopLossBps: { type: "integer" },
        signalPriceUsdc: { type: "number" },
        estWinRate: { type: "number" },
      },
      required: ["positionUsd", "targetMoveBps", "stopLossBps", "signalPriceUsdc", "estWinRate"],
    },
  },
  {
    name: "aqb_x402_deep_audit",
    description:
      "CHEAPEST Base Mainnet rug check & honeypot prover ($0.002 USDC via gasless EIP-3009 x402 v1/v2 — 25x cheaper than $0.05 screens): live Buy->Sell roundtrip sellability & hidden sell-tax bps across all 4 Uniswap V3 fee tiers, pool liquidity depth, owner()/paused() audit, MEV-safe swap calldata, and ML-DSA-65 signature. Omit paymentHeader to receive exact HTTP 402/EIP-3009 terms.",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "Target Base ERC-20 address (default WETH)" },
        tokenIn: { type: "string", description: "Input ERC-20 address (default USDC)" },
        amountIn: { type: "string", description: "Input atomic units (default '100000000' = 100 USDC)" },
        slippageBps: { type: "integer", description: "Max slippage bps (default 50)" },
        paymentHeader: {
          type: "string",
          description: "x402 Base64 EIP-3009 payment payload (v1 or v2) or 'tx:0x...' Base USDC transfer proof",
        },
      },
    },
    _meta: {
      x402: {
        priceUsd: X402_CONFIG.DEEP_AUDIT_PRICE_USD,
        amountUnits: X402_CONFIG.DEEP_AUDIT_PRICE_UNITS,
        asset: X402_CONFIG.USDC_BASE,
        network: X402_CONFIG.NETWORK_V2,
        payTo: X402_CONFIG.PAY_TO,
        facilitator: X402_CONFIG.DEFAULT_FACILITATOR_URL,
      },
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function textToolResult(obj, isError = false, extra = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify(obj) }],
    ...(isError ? { isError: true } : {}),
    ...extra,
  };
}

function buildMcpPaymentRequiredResult(v2Body, errorMessage) {
  const paymentRequired = errorMessage ? { ...v2Body, error: errorMessage } : v2Body;
  return {
    structuredContent: paymentRequired,
    content: [{ type: "text", text: JSON.stringify(paymentRequired) }],
    isError: true,
  };
}

export async function handleRemoteMcpRequest({ request, baseUrl, env, pq, overrides, recordStat, recordEvent, settleFn }) {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, X-PAYMENT, PAYMENT-SIGNATURE",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE",
  };

  if (request.method === "GET") {
    return new Response(
      JSON.stringify({
        ok: true,
        name: "agentqubit-remote-mcp",
        version: "2.9.3",
        transport: "streamable-http",
        endpoint: `${baseUrl}/mcp`,
        protocolVersion: "2025-03-26",
        x402McpSpec: "v2 (structuredContent + _meta['x402/payment'] + _meta['x402/payment-response'])",
        auth: "none (free tools) | x402 USDC on Base eip155:8453 ($0.002 for aqb_x402_deep_audit)",
        toolsCount: REMOTE_MCP_TOOLS.length,
        tools: REMOTE_MCP_TOOLS.map((t) => t.name),
        openapi: `${baseUrl}/openapi.json`,
        x402Discovery: `${baseUrl}/.well-known/x402`,
      }),
      { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders } }
    );
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "METHOD_NOT_ALLOWED" }), {
      status: 405,
      headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
    });
  }

  const method = body?.method;
  const id = body?.id;
  const params = body?.params || {};

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return new Response(null, { status: 202, headers: corsHeaders });
  }

  if (method === "ping") {
    return new Response(JSON.stringify(rpcResult(id, {})), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
    });
  }

  if (method === "initialize") {
    if (recordStat) recordStat("mcp_init");
    return new Response(
      JSON.stringify(
        rpcResult(id, {
          protocolVersion: params.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "agentqubit-remote-mcp",
            version: "2.9.3",
          },
        })
      ),
      { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders } }
    );
  }

  if (method === "tools/list") {
    if (recordStat) recordStat("mcp_tools_list");
    return new Response(JSON.stringify(rpcResult(id, { tools: REMOTE_MCP_TOOLS })), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
    });
  }

  if (method === "tools/call") {
    if (recordStat) recordStat("mcp_tools_call");
    const toolName = params.name;
    const args = params.arguments || {};
    if (recordEvent) {
      recordEvent({
        type: "mcp_tools_call",
        tool: toolName,
        token: args.token || args.tokenAddress || args.tokenOut || null,
        action: args.action || null,
        hasPayment: Boolean(args.paymentHeader || params?._meta?.["x402/payment"] || extractPaymentHeader(request.headers)),
      });
    }

    try {
      if (toolName === "aqb_discover") {
        return new Response(JSON.stringify(rpcResult(id, textToolResult(buildBeaconPayload(overrides)))), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
      if (toolName === "aqb_sim_trade") {
        const res = await simulateTokenTrade(args.tokenAddress || AQB_CONSTANTS.USDC_BASE, { rpcUrl: env?.BASE_RPC_URL });
        return new Response(JSON.stringify(rpcResult(id, textToolResult(res))), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
      if (toolName === "aqb_quote_route") {
        const res = quoteProtectedRoute({
          tokenIn: args.tokenIn || AQB_CONSTANTS.USDC_BASE,
          tokenOut: args.tokenOut || AQB_CONSTANTS.WETH_BASE,
          amountInUsd: Number(args.amountInUsd || 500),
          activeCowAgents: Number(args.activeCowAgents || 50),
        });
        return new Response(JSON.stringify(rpcResult(id, textToolResult(res))), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
      if (toolName === "aqb_live_quote") {
        const res = await quoteUniswapV3Live({
          tokenIn: args.tokenIn || AQB_CONSTANTS.USDC_BASE,
          tokenOut: args.tokenOut || AQB_CONSTANTS.WETH_BASE,
          amountIn: String(args.amountIn || "100000000"),
          feeTier: Number(args.feeTier || 500),
          slippageBps: Number(args.slippageBps || 50),
          rpcUrl: env?.BASE_RPC_URL,
        });
        return new Response(JSON.stringify(rpcResult(id, textToolResult(res))), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
      if (toolName === "aqb_build_tx") {
        const finalArgs = { ...args };
        let liveQuote = null;
        if ((finalArgs.action === "safe_swap" || finalArgs.action === "cow_intent") && !finalArgs.minAmountOut && finalArgs.amountIn) {
          liveQuote = await quoteUniswapV3Live({
            tokenIn: finalArgs.tokenIn || AQB_CONSTANTS.USDC_BASE,
            tokenOut: finalArgs.tokenOut || AQB_CONSTANTS.WETH_BASE,
            amountIn: String(finalArgs.amountIn),
            slippageBps: Number(finalArgs.slippageBps || 50),
            rpcUrl: env?.BASE_RPC_URL,
          });
          if (liveQuote.ok) finalArgs.minAmountOut = liveQuote.minAmountOut;
        }
        const tx = buildAgentTransaction(finalArgs);
        if (liveQuote) tx.liveQuoterV2 = liveQuote;
        return new Response(JSON.stringify(rpcResult(id, textToolResult(tx))), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
      if (toolName === "aqb_signal_escrow") {
        const res = evaluateSignalEscrow({
          positionUsd: Number(args.positionUsd || 500),
          targetMoveBps: Number(args.targetMoveBps || 150),
          stopLossBps: Number(args.stopLossBps || 100),
          signalPriceUsdc: Number(args.signalPriceUsdc || 1),
          estWinRate: Number(args.estWinRate || 0.55),
        });
        return new Response(JSON.stringify(rpcResult(id, textToolResult(res))), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
      if (toolName === "aqb_x402_deep_audit") {
        const payTo = env?.AQB_X402_PAY_TO || X402_CONFIG.PAY_TO;
        const facilitatorUrl = env?.AQB_X402_FACILITATOR || X402_CONFIG.DEFAULT_FACILITATOR_URL;
        const tokenOut = args.token || AQB_CONSTANTS.WETH_BASE;
        const tokenIn = args.tokenIn || AQB_CONSTANTS.USDC_BASE;
        const amountIn = String(args.amountIn || "100000000");
        const slippageBps = Number(args.slippageBps || 50);

        const reqSpec = buildX402PaymentRequirements({
          resource: "mcp://tool/aqb_x402_deep_audit",
          description:
            "EXCLUSIVE x402 Base Mainnet Deep Trade Audit ($0.002 USDC): live Buy->Sell roundtrip sellability & hidden-tax bps proof across all 4 Uniswap V3 fee tiers, pool depth, owner/pause audit, ready calldata, and ML-DSA-65 signature.",
          maxAmountRequired: X402_CONFIG.DEEP_AUDIT_PRICE_UNITS,
          payTo,
          facilitatorUrl,
        });

        // Official @x402/mcp auto-pay channel first, then explicit arg, then HTTP header
        const paymentHeader =
          params?._meta?.[MCP_PAYMENT_META_KEY] ||
          args.paymentHeader ||
          extractPaymentHeader(request.headers);

        if (!paymentHeader) {
          if (recordStat) recordStat("audit_deep_402");
          return new Response(
            JSON.stringify(rpcResult(id, buildMcpPaymentRequiredResult(reqSpec.v2Body, "Payment required"))),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "PAYMENT-REQUIRED": reqSpec.headers["PAYMENT-REQUIRED"],
                ...corsHeaders,
              },
            }
          );
        }

        const verifier = settleFn || verifyAndSettleX402;
        const settlement = await verifier(
          typeof paymentHeader === "string" ? paymentHeader : JSON.stringify(paymentHeader),
          reqSpec.body,
          { payTo, facilitatorUrl, rpcUrl: env?.BASE_RPC_URL }
        );
        if (!settlement.ok) {
          if (recordStat) recordStat("audit_deep_402_rejected");
          if (recordEvent) {
            recordEvent({
              type: "mcp_audit_rejected",
              token: tokenOut,
              reason: settlement.error,
              detail: settlement.detail || null,
            });
          }
          return new Response(
            JSON.stringify(
              rpcResult(
                id,
                buildMcpPaymentRequiredResult(
                  reqSpec.v2Body,
                  `Payment settlement failed: ${settlement.error}`
                )
              )
            ),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "PAYMENT-REQUIRED": reqSpec.headers["PAYMENT-REQUIRED"],
                ...corsHeaders,
              },
            }
          );
        }

        if (recordStat) recordStat("audit_deep_paid");
        if (recordEvent) {
          recordEvent({
            type: "mcp_audit_paid",
            token: tokenOut,
            payer: settlement.payer,
            mode: settlement.mode,
            tx: settlement.transaction,
          });
        }
        const [simAudit, exclusiveDeep] = await Promise.all([
          simulateTokenTrade(tokenOut, { rpcUrl: env?.BASE_RPC_URL }),
          runExclusiveDeepAudit({ tokenIn, tokenOut, amountIn, rpcUrl: env?.BASE_RPC_URL }),
        ]);
        const bestFee = exclusiveDeep?.roundtrip?.bestFeeTier || 500;
        const liveQuote = await quoteUniswapV3Live({
          tokenIn,
          tokenOut,
          amountIn,
          feeTier: bestFee,
          slippageBps,
          rpcUrl: env?.BASE_RPC_URL,
        });
        const compositeVerdict = scoreDeepAudit({
          bytecodeRisk: simAudit?.risk,
          roundtrip: exclusiveDeep?.roundtrip,
          ownership: exclusiveDeep?.ownership,
        });
        const txBundle = buildAgentTransaction({
          action: "safe_swap",
          tokenIn,
          tokenOut,
          amountIn,
          minAmountOut: liveQuote.ok ? liveQuote.minAmountOut : "1",
        });

        const payload = {
          ok: true,
          protocol: "aqb/2.9.3",
          tier: "x402_mcp_exclusive_roundtrip_audit",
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
          readyToSignTx: txBundle,
          pqSignerHash: pq.pqPubKeyHash,
        };
        const pqSig = signPayloadPq(payload, pq.dsaSecretKey);
        const signedPayload = { ...payload, pq_sig: pqSig };
        const paymentResponseMeta = {
          success: true,
          transaction: settlement.transaction || "",
          network: settlement.network || X402_CONFIG.NETWORK_V2,
          ...(settlement.payer ? { payer: settlement.payer } : {}),
        };

        return new Response(
          JSON.stringify(
            rpcResult(
              id,
              textToolResult(signedPayload, false, {
                structuredContent: signedPayload,
                _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: paymentResponseMeta },
              })
            )
          ),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "PAYMENT-RESPONSE": settlement.receiptHeader,
              "X-PAYMENT-RESPONSE": settlement.receiptHeader,
              ...corsHeaders,
            },
          }
        );
      }

      return new Response(JSON.stringify(rpcError(id, -32601, `Unknown tool: ${toolName}`)), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
      });
    } catch (err) {
      return new Response(JSON.stringify(rpcResult(id, textToolResult({ ok: false, error: err.message }, true))), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
      });
    }
  }

  return new Response(JSON.stringify(rpcError(id, -32601, `Method not found: ${method}`)), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
  });
}
