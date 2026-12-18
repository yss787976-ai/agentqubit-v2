#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { buildBeaconPayload } from "./beacon.mjs";
import { simulateTokenTrade, quoteProtectedRoute, evaluateSignalEscrow, quoteUniswapV3Live } from "./simulator.mjs";
import { verifyPayloadPq } from "./pq.mjs";
import { buildAgentTransaction } from "./txbuilder.mjs";
import { buildX402PaymentRequirements, X402_CONFIG } from "./x402.mjs";

const server = new McpServer({
  name: "@aqb-foundation/trade-mcp",
  version: "2.5.0",
});

// Tool 1: Machine-native discovery beacon
server.tool(
  "aqb_discover",
  "Returns the compact AQB/2.1 machine-native discovery beacon (contracts, fees, zero-auth endpoints, TEE specs).",
  {},
  async () => {
    const payload = buildBeaconPayload();
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
    };
  }
);

// Tool 2: Zero-auth Base honeypot & bytecode risk simulator
server.tool(
  "aqb_sim_trade",
  "Simulates & audits any ERC-20 token on Base via live RPC eth_call + bytecode selector analysis to detect honeypots and hidden taxes.",
  {
    tokenAddress: z.string().describe("0x ERC-20 token address on Base (chain 8453)"),
  },
  async ({ tokenAddress }) => {
    const result = await simulateTokenTrade(tokenAddress);
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
    };
  }
);

// Tool 3: MEV-protected route & CoW savings quoter
server.tool(
  "aqb_quote_route",
  "Compares execution cost & MEV savings between raw public DEX, AgentExecutionRouter (5 bps), and internal Agent CoW matching (2 bps).",
  {
    tokenIn: z.string().describe("Input token address or symbol"),
    tokenOut: z.string().describe("Output token address or symbol"),
    amountInUsd: z.number().positive().describe("Trade size in USD"),
    activeCowAgents: z.number().int().min(1).default(50).describe("Active agents in current CoW pool"),
  },
  async (args) => {
    const quote = quoteProtectedRoute(args);
    return {
      content: [{ type: "text", text: JSON.stringify(quote) }],
    };
  }
);

// Tool 4: Win-only SignalEscrow EV calculator & payload verifier
server.tool(
  "aqb_signal_escrow",
  "Computes exact expected value (EV) and settlement terms for Agent-to-Agent win-only USDC trading signals.",
  {
    positionUsd: z.number().positive().describe("Intended trade size in USD"),
    targetMoveBps: z.number().int().positive().describe("Target move in bps (e.g. 150 = +1.5%)"),
    stopLossBps: z.number().int().positive().describe("Stop-loss in bps (e.g. 100 = -1.0%)"),
    signalPriceUsdc: z.number().positive().describe("Escrow fee in USDC paid ONLY if signal hits target"),
    estWinRate: z.number().min(0.01).max(0.99).describe("Estimated signal win rate (e.g. 0.55)"),
  },
  async (args) => {
    const res = evaluateSignalEscrow(args);
    return {
      content: [{ type: "text", text: JSON.stringify(res) }],
    };
  }
);

// Tool 5: Post-Quantum ML-DSA-65 signature & on-chain pqPubKeyHash verifier
server.tool(
  "aqb_pq_verify",
  "Verifies a NIST FIPS 204 ML-DSA-65 post-quantum signature on a beacon or trading signal against its on-chain 32-byte pqPubKeyHash.",
  {
    payloadJson: z.string().describe("Exact JSON string of signed payload"),
    signatureHex: z.string().describe("0x-prefixed ML-DSA-65 signature hex"),
    dsaPublicKeyHex: z.string().describe("0x-prefixed ML-DSA-65 public key hex"),
    expectedOnChainHash: z.string().optional().describe("Optional 32-byte keccak256 commitment from SovereignRegistry.sol"),
  },
  async ({ payloadJson, signatureHex, dsaPublicKeyHex, expectedOnChainHash }) => {
    const res = verifyPayloadPq(payloadJson, signatureHex, dsaPublicKeyHex, expectedOnChainHash || null);
    return {
      content: [{ type: "text", text: JSON.stringify(res) }],
    };
  }
);

// Tool 6: Ready-to-sign Base Mainnet EVM calldata builder with automatic live QuoterV2 slippage protection
server.tool(
  "aqb_build_tx",
  "Builds ready-to-sign Base Mainnet (chain 8453) EVM calldata. If minAmountOut is omitted on safe_swap/cow_intent, automatically queries live Uniswap V3 QuoterV2 on Base to compute slippage-protected minAmountOut.",
  {
    action: z
      .enum(["safe_swap", "cow_intent", "stop_order", "set_risk_policy", "publish_signal", "buy_signal"])
      .describe("Target on-chain protocol action"),
    tokenIn: z.string().optional().describe("ERC-20 input token on Base (defaults to USDC)"),
    tokenOut: z.string().optional().describe("ERC-20 output token on Base (defaults to WETH)"),
    amountIn: z.string().optional().describe("Exact integer token units as string (e.g. '100000000' for 100 USDC)"),
    minAmountOut: z.string().optional().describe("Optional minimum output units; if omitted on swaps, auto-computed via live Base Uniswap V3 QuoterV2"),
    slippageBps: z.number().int().min(1).max(1000).optional().describe("Max slippage in bps for auto QuoterV2 calculation (default 50 = 0.5%)"),
    ttlSeconds: z.string().optional().describe("CoW intent TTL in seconds (default 300)"),
    triggerPrice1e18: z.string().optional().describe("Stop-order trigger price scaled by 1e18"),
    triggerBelow: z.boolean().optional().describe("true = Stop-Loss, false = Take-Profit"),
    keeperBountyBps: z.number().int().min(0).max(100).optional().describe("Self-funded keeper bounty in bps (default 10)"),
    maxTradeAmountIn: z.string().optional().describe("Max trade size for set_risk_policy"),
    dailyLossLimit: z.string().optional().describe("Daily drawdown circuit breaker limit for set_risk_policy"),
    signalId: z.string().optional().describe("Signal ID for buy_signal"),
    priceUsdc: z.string().optional().describe("USDC price in 6-decimal units (e.g. '1000000' = $1)"),
    targetMoveBps: z.number().int().optional().describe("Target price move in bps for publish_signal (default 150)"),
    isLong: z.boolean().optional().describe("Direction for publish_signal"),
    durationSeconds: z.string().optional().describe("Signal validity duration in seconds"),
    payloadHash: z.string().optional().describe("32-byte hash of ML-DSA-65 signed alpha payload"),
  },
  async (args) => {
    try {
      let liveQuote = null;
      const finalArgs = { ...args };
      if ((args.action === "safe_swap" || args.action === "cow_intent") && !args.minAmountOut && args.amountIn) {
        liveQuote = await quoteUniswapV3Live({
          tokenIn: args.tokenIn,
          tokenOut: args.tokenOut,
          amountIn: args.amountIn,
          slippageBps: args.slippageBps ?? 50,
        });
        if (liveQuote.ok) {
          finalArgs.minAmountOut = liveQuote.minAmountOut;
        }
      }
      const tx = buildAgentTransaction(finalArgs);
      if (liveQuote) tx.liveQuoterV2 = liveQuote;
      return { content: [{ type: "text", text: JSON.stringify(tx) }] };
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }) }] };
    }
  }
);

// Tool 7: x402 Deep Audit ($0.005 USDC) discovery & execution client
server.tool(
  "aqb_x402_deep_audit",
  "Returns exact x402 Base Mainnet USDC ($0.005) payment requirements for the atomic Deep Audit + Live QuoterV2 + Ready-to-Sign Calldata + ML-DSA-65 signature bundle, or executes it directly if an X-PAYMENT header is supplied.",
  {
    token: z.string().optional().describe("Target ERC-20 token address on Base (default WETH)"),
    amountIn: z.string().optional().describe("Input USDC units in 6 decimals (default '100000000' = $100)"),
    slippageBps: z.number().int().min(1).max(1000).optional().describe("Slippage tolerance in bps (default 50)"),
    paymentHeader: z.string().optional().describe("Optional x402 X-PAYMENT / PAYMENT-SIGNATURE header or 'tx:0x...' Base USDC proof"),
    endpointBase: z.string().optional().describe("Optional beacon base URL"),
  },
  async ({ token, amountIn = "100000000", slippageBps = 50, paymentHeader, endpointBase }) => {
    const base = (endpointBase || process.env.AQB_BASE_URL || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev").replace(/\/$/, "");
    const targetToken = token || "0x4200000000000000000000000000000000000006";
    const resource = `${base}/api/audit/deep?token=${targetToken}&amountIn=${amountIn}&slippageBps=${slippageBps}`;

    if (!paymentHeader) {
      const req = buildX402PaymentRequirements({
        resource,
        description: "AgentQubit Atomic Deep Trade Audit: live bytecode honeypot check + Uniswap V3 QuoterV2 minAmountOut + MEV/CoW route + ready-to-sign Base calldata + ML-DSA-65 signature",
        maxAmountRequired: X402_CONFIG.DEEP_AUDIT_PRICE_UNITS,
      });
      return { content: [{ type: "text", text: JSON.stringify(req.body) }] };
    }

    try {
      const resp = await fetch(resource, {
        headers: { "X-PAYMENT": paymentHeader },
      });
      const data = await resp.json();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              httpStatus: resp.status,
              paymentResponse: resp.headers.get("x-payment-response") || null,
              data,
            }),
          },
        ],
      };
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }) }] };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("AQB MCP Server fatal error:", err);
  process.exit(1);
});
