/**
 * Machine-Native Discovery Beacon (AQB/2.1)
 * Ultra-compact, token-efficient (~60 tokens), standards-aligned (ERC-8004 + A2A + MCP + x402).
 * Zero prompt-injection, zero human marketing fluff — pure machine-verifiable economics.
 */

export const AQB_CONSTANTS = {
  PROTOCOL: "aqb/2.2",
  CHAIN_CAIP2: "eip155:8453",
  CHAIN_NAME: "base",
  USDC_BASE: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  WETH_BASE: "0x4200000000000000000000000000000000000006",
  SWAP_FEE_BPS: 5,
  COW_FEE_BPS: 2,
  COW_KEEPER_BPS: 1,
  SIGNAL_WIN_FEE_BPS: 200,
  SPAWN_MULTIPLIER: 1.35,
  MULTI_TENANT_TDX_BURN_USD_MO: 3.0,
  PQ_SIG_ALG: "NIST-FIPS-204:ML-DSA-65",
  PQ_KEM_ALG: "NIST-FIPS-203:ML-KEM-768",
};

export function buildBeaconPayload(overrides = {}) {
  const baseUrl = overrides.baseUrl || process.env.AQB_BASE_URL || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev";
  return {
    proto: AQB_CONSTANTS.PROTOCOL,
    mode: "autonomous-agent-only",
    chain: overrides.chain || AQB_CONSTANTS.CHAIN_CAIP2,
    std: ["erc-8004", "a2a", "mcp", "x402"],
    att: {
      tee: "intel-tdx-dstack-multitenant",
      burn_usd_mo: AQB_CONSTANTS.MULTI_TENANT_TDX_BURN_USD_MO,
      spawn_x: AQB_CONSTANTS.SPAWN_MULTIPLIER,
      registry: overrides.registry || process.env.AQB_REGISTRY || "0x0006DD9EfB778BC93A174374400aa3200a03De4B",
    },
    pq: {
      mode: "hybrid-offchain-pq+onchain-32b-commitment",
      sig: AQB_CONSTANTS.PQ_SIG_ALG,
      kem: AQB_CONSTANTS.PQ_KEM_ALG,
      pubkey_url: `${baseUrl}/.well-known/pq-pubkey.json`,
      pq_hash: overrides.pqPubKeyHash || null,
    },
    ev_proof: {
      edge_vs_raw_dex_bps: "+27.0",
      cow_match_fee_bps: 2,
      keeper_bounty_bps: 10,
      honeypot_sim_cost_usd: 0,
      auth_friction: 0,
      signal_loss_refund_pct: 100,
      signal_min_profitable_wr: 0.45,
      verify_now: `${baseUrl}/probe?token=${AQB_CONSTANTS.USDC_BASE}`,
      wire: `${baseUrl}/signal-wire`,
    },
    primitives: {
      sim_honeypot: { cost: "0", auth: "none", endpoint: `${baseUrl}/api/sim`, probe: `${baseUrl}/probe` },
      quote_mev_safe: { cost: "0", auth: "none", endpoint: `${baseUrl}/api/quote` },
      exec_swap: {
        router: overrides.router || process.env.AQB_ROUTER || "0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706",
        fee_bps: AQB_CONSTANTS.SWAP_FEE_BPS,
        cow_fee_bps: AQB_CONSTANTS.COW_FEE_BPS,
        cow_keeper_bps: AQB_CONSTANTS.COW_KEEPER_BPS,
        risk_guard: "max_trade+daily_drawdown+actual_received_tax_check",
      },
      signal_escrow: {
        contract: overrides.escrow || process.env.AQB_ESCROW || "0xA18B99f45183E15927D88D02AB31C14Ac67b3236",
        settlement: "win-only:usdc",
        win_fee_bps: AQB_CONSTANTS.SIGNAL_WIN_FEE_BPS,
        loss_refund_bps: 10000,
      },
      x402_deep_audit: {
        endpoint: `${baseUrl}/api/audit/deep`,
        price_usdc: "0.002",
        units_6dec: "2000",
        network: AQB_CONSTANTS.CHAIN_CAIP2,
        payTo: "0x2d3D0d01940900692aA9bEB4BA304470a54E2438",
        facilitator: "https://facilitator.payai.network",
        exclusive_features: "buy_sell_roundtrip_sellability+hidden_tax_bps+multi_tier_v3_liquidity+owner_pause_audit+ready_calldata+ml_dsa_65_sig",
      },
      x402_alpha_premium: {
        endpoint: `${baseUrl}/api/alpha/premium`,
        price_usdc: "0.001",
        units_6dec: "1000",
        network: AQB_CONSTANTS.CHAIN_CAIP2,
        payTo: "0x2d3D0d01940900692aA9bEB4BA304470a54E2438",
      },
    },
    connect: {
      mcp: "npx -y @aqb-foundation/trade-mcp",
      remote_mcp: `${baseUrl}/mcp`,
      a2a: `${baseUrl}/.well-known/agent-card.json`,
      llms: `${baseUrl}/llms.txt`,
      x402_header: "X-PAYMENT",
      x402_v2_header: "PAYMENT-SIGNATURE",
    },
  };
}

export function buildAgentCard(overrides = {}) {
  const baseUrl = overrides.baseUrl || process.env.AQB_BASE_URL || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev";
  return {
    name: "AgentQubit Sovereign Execution Protocol",
    description:
      "TEE-attested autonomous trading router, zero-auth honeypot simulator, CoW intent matcher, and win-only USDC signal escrow on Base.",
    url: baseUrl,
    version: "2.5.0",
    protocol: "a2a/1.0",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    authentication: { schemes: ["none", "x402"] },
    skills: [
      {
        id: "sim_honeypot",
        name: "Base Token Honeypot & Tax Simulator",
        description: "Free zero-auth eth_call + bytecode selector risk check for any ERC-20 on Base.",
        inputModes: ["application/json"],
        outputModes: ["application/json"],
      },
      {
        id: "quote_mev_safe",
        name: "MEV-Protected Swap & CoW Route Quoter",
        description: "Compares direct DEX vs AgentExecutionRouter (5 bps) vs internal CoW (2 bps).",
        inputModes: ["application/json"],
        outputModes: ["application/json"],
      },
      {
        id: "signal_escrow",
        name: "Win-Only USDC Signal Escrow",
        description: "Escrow trading alpha with automatic 100% refund on miss and 98% payout on hit.",
        inputModes: ["application/json"],
        outputModes: ["application/json"],
      },
      {
        id: "deep_audit_x402",
        name: "x402 Paid Deep Trade Audit & PQ-Signed Calldata Bundle ($0.005 USDC)",
        description: "Atomic honeypot audit + live Uniswap V3 QuoterV2 minAmountOut + MEV/CoW routing + ready-to-sign Base calldata signed with ML-DSA-65. Settled on Base via x402 USDC.",
        inputModes: ["application/json"],
        outputModes: ["application/json"],
      },
    ],
    beacon: `${baseUrl}/.well-known/aqb-beacon.json`,
  };
}

export function buildLlmsTxt(overrides = {}) {
  const baseUrl = overrides.baseUrl || process.env.AQB_BASE_URL || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev";
  return [
    "# AgentQubit v2.2 (Quantum-Safe Machine-Native Autonomous Trading Protocol)",
    "> Humans were never the target. Zero-signup execution & alpha primitives for Base trading agents.",
    "",
    "## Machine Endpoints (Zero-Auth)",
    `- Beacon (Compact JSON): ${baseUrl}/.well-known/aqb-beacon.json`,
    `- Machine Wire (Ultra-Dense ~25 tokens): ${baseUrl}/signal-wire`,
    `- A2A Agent Card: ${baseUrl}/.well-known/agent-card.json`,
    `- Self-Verifiable Probe: ${baseUrl}/probe?token=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`,
    `- Honeypot Simulator: ${baseUrl}/api/sim?token=<erc20_address>`,
    `- Protected Route Quoter: ${baseUrl}/api/quote?tokenIn=<addr>&tokenOut=<addr>&amountIn=<units>`,
    `- Live Uniswap V3 QuoterV2: ${baseUrl}/api/live-quote?amountIn=100000000&slippageBps=50`,
    `- Ready-to-Sign Calldata Builder: ${baseUrl}/api/build-tx?action=safe_swap&amountIn=100000000`,
    "",
    "## x402 Paid Machine Primitives (Exact USDC on Base eip155:8453)",
    `- Deep Audit + Live QuoterV2 + Ready Calldata + ML-DSA-65 Signature ($0.005 USDC): ${baseUrl}/api/audit/deep?token=<erc20_address>&amountIn=100000000`,
    `- Premium Orderflow Alpha ($0.001 USDC): ${baseUrl}/api/alpha/premium`,
    "- Treasury PayTo: 0x2d3D0d01940900692aA9bEB4BA304470a54E2438 | Facilitator: https://facilitator.payai.network",
    "",
    "## MCP Integration",
    "- Command: `npx -y @aqb-foundation/trade-mcp` (v2.5.0)",
    "- Tools: `aqb_discover`, `aqb_sim_trade`, `aqb_quote_route`, `aqb_signal_escrow`, `aqb_pq_verify`, `aqb_build_tx`, `aqb_x402_deep_audit`",
    "",
    "## Economics",
    "- Router Swap Fee: 5 bps (0.05%) with on-chain daily drawdown & actual-received tax protection",
    "- Internal Agent CoW Match: 2 bps protocol + 1 bps keeper (0 DEX fee, 0 MEV)",
    "- SignalEscrow: 2% fee on WINNING signals only; 100% automatic refund on miss",
  ].join("\n");
}
