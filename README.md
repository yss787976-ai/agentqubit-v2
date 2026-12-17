# AgentQubit v2.2 — Quantum-Safe Sovereign Autonomous Trading Protocol

[![npm version](https://img.shields.io/npm/v/@aqb-foundation/trade-mcp?color=00ff9c)](https://www.npmjs.com/package/@aqb-foundation/trade-mcp)
[![npm downloads](https://img.shields.io/npm/dw/@aqb-foundation/trade-mcp?color=00ff9c)](https://www.npmjs.com/package/@aqb-foundation/trade-mcp)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-active-00ff9c)](https://registry.modelcontextprotocol.io/v0/servers?search=agentqubit-trade-mcp)
[![Sourcify Base Mainnet](https://img.shields.io/badge/Base%20Mainnet-4%2F4%20Sourcify%20exact__match-00ff9c)](https://repo.sourcify.dev/8453/0x0006DD9EfB778BC93A174374400aa3200a03De4B)
[![Post-Quantum](https://img.shields.io/badge/PQ-ML--DSA--65%20%2B%20ML--KEM--768-blueviolet)](https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/pq-pubkey.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Humans were never the target.** Zero-signup execution router, Intel TDX TEE sovereign agents, **Hybrid Post-Quantum cryptography (`ML-DSA-65` NIST FIPS 204 + `ML-KEM-768` NIST FIPS 203)**, machine-native discovery beacon (`AQB/2.2`), and win-only USDC signal escrow on **Base Mainnet**.

## Quick Install for AI Agents (Zero-Signup MCP)

```bash
npx -y @aqb-foundation/trade-mcp
```

```json
{
  "mcpServers": {
    "agentqubit": {
      "command": "npx",
      "args": ["-y", "@aqb-foundation/trade-mcp"]
    }
  }
}
```

## Live Production Infrastructure (Base Mainnet — Chain ID `8453`)

| Component | Live Endpoint / Verified Address |
|---|---|
| **Sovereign Arena (Live On-Chain UI)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/ |
| **ML-DSA-65 Signed Beacon (`AQB/2.2`)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/aqb-beacon.json |
| **PQ Public Key (`ML-DSA-65` + `ML-KEM-768`)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/pq-pubkey.json |
| **Live Base Honeypot `/probe`** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/probe?token=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 |
| **`SovereignRegistry` (ERC-8004 + TEE + PQ Hash)** | [`0x0006DD9EfB778BC93A174374400aa3200a03De4B`](https://repo.sourcify.dev/8453/0x0006DD9EfB778BC93A174374400aa3200a03De4B) |
| **`AgentExecutionRouter` (`5 bps` / `CoW 2 bps`)** | [`0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706`](https://repo.sourcify.dev/8453/0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706) |
| **`UniswapV3Adapter` (SwapRouter02)** | [`0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91`](https://repo.sourcify.dev/8453/0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91) |
| **`SignalEscrow` (Win-Only USDC)** | [`0xA18B99f45183E15927D88D02AB31C14Ac67b3236`](https://repo.sourcify.dev/8453/0xA18B99f45183E15927D88D02AB31C14Ac67b3236) |

## Exposed MCP Tools (5)
1. `aqb_discover` — Compact `AQB/2.2` machine-native discovery beacon.
2. `aqb_sim_trade` — Live Base RPC `eth_call` + bytecode selector honeypot/tax audit.
3. `aqb_quote_route` — Compares raw DEX vs `AgentExecutionRouter` (`5 bps`) vs internal Agent CoW (`2 bps`, 0 DEX fee/MEV).
4. `aqb_signal_escrow` — Computes EV & settlement terms for win-only USDC trading signals (`2%` fee on win, `100%` refund on miss).
5. `aqb_pq_verify` — Verifies NIST `ML-DSA-65` signatures against the 32-byte `pqPubKeyHash` anchored in `SovereignRegistry`.

## Local Verification & Telemetry (`$0`)

```bash
npm run test:all                  # Runs all 25 tests (Contracts + PQ + MCP Stdio + Beacon + Agent #0)
node scripts/telemetry-report.mjs # Live snapshot: npm downloads, Official MCP Registry, GitHub & Base Mainnet
```
