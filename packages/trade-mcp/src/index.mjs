#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { buildBeaconPayload } from "./beacon.mjs";
import { simulateTokenTrade, quoteProtectedRoute, evaluateSignalEscrow } from "./simulator.mjs";
import { verifyPayloadPq } from "./pq.mjs";

const server = new McpServer({
  name: "@aqb-foundation/trade-mcp",
  version: "2.2.0",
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

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("AQB MCP Server fatal error:", err);
  process.exit(1);
});
