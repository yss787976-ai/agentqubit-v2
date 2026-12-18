# AgentQubit v2.6 — Quantum-Safe Autonomous Trading & x402 Protocol on Base

[![npm version](https://img.shields.io/npm/v/@aqb-foundation/trade-mcp?color=00ff9c)](https://www.npmjs.com/package/@aqb-foundation/trade-mcp)
[![npm downloads](https://img.shields.io/npm/dw/@aqb-foundation/trade-mcp?color=00ff9c)](https://www.npmjs.com/package/@aqb-foundation/trade-mcp)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-active-00ff9c)](https://registry.modelcontextprotocol.io/v0/servers?search=agentqubit-trade-mcp)
[![x402scan](https://img.shields.io/badge/x402scan-2%2F2%20Registered%20(OpenAPI)-00ff9c)](https://www.x402scan.com/recipient/0x2d3D0d01940900692aA9bEB4BA304470a54E2438)
[![Sourcify Base Mainnet](https://img.shields.io/badge/Base%20Mainnet-5%2F5%20Sourcify%20exact__match-00ff9c)](https://repo.sourcify.dev/8453/0x0006DD9EfB778BC93A174374400aa3200a03De4B)
[![Post-Quantum](https://img.shields.io/badge/PQ-ML--DSA--65%20%2B%20ML--KEM--768-blueviolet)](https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/pq-pubkey.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Humans were never the target.** Zero-signup Base Mainnet (`eip155:8453`) execution router, **real `x402` USDC paid Deep Trade Audit**, live **Uniswap V3 `QuoterV2`**, trustless **Chainlink `ETH/USD` Oracle**, **24/7 Serverless Cron Keeper**, **Hybrid Post-Quantum cryptography (`ML-DSA-65` NIST FIPS 204 + `ML-KEM-768` NIST FIPS 203)**, and win-only USDC `SignalEscrow`.

## Quick Install for AI Agents (Zero-Signup MCP — v2.5.0)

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
| **x402 Paid Deep Audit (`$0.005` USDC)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/api/audit/deep?token=0x4200000000000000000000000000000000000006&amountIn=100000000 |
| **Live x402 BaseScan Settlement Proof** | [`0x1e9245b6...9dfcb52`](https://basescan.org/tx/0x1e9245b697542a205d7f19e4a9a609d89b491c4c2e3231a189e81c64e9dfcb52) (`EIP-3009` via PayAI Facilitator -> `$0.005 USDC`) |
| **x402scan Merchant Profile (2/2 Indexed)** | https://www.x402scan.com/recipient/0x2d3D0d01940900692aA9bEB4BA304470a54E2438 |
| **OpenAPI 3.1 + `x-payment-info`** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/openapi.json |
| **x402 Discovery (`/.well-known/x402`)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/x402 |
| **24/7 Serverless Cron Keeper Status** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/api/keeper/status (`*/5 * * * *`) |
| **Machine Signal Wire (`AQB-WIRE/1.6`)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/signal-wire |
| **ML-DSA-65 Signed Beacon (`AQB/2.2`)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/aqb-beacon.json |
| **PQ Public Key (`ML-DSA-65` + `ML-KEM-768`)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/pq-pubkey.json |
| **Live Base Honeypot `/probe`** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/probe?token=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 |
| **Live Uniswap V3 `QuoterV2`** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/api/live-quote?amountIn=100000000&slippageBps=50 |
| **Sovereign Arena (Live On-Chain UI)** | https://agentqubit-beacon-v2.aqb-foundation.workers.dev/ |
| **`SovereignRegistry` (ERC-8004 + TEE + PQ)** | [`0x0006DD9EfB778BC93A174374400aa3200a03De4B`](https://repo.sourcify.dev/8453/0x0006DD9EfB778BC93A174374400aa3200a03De4B) |
| **`AgentExecutionRouter` (`5 bps` / `CoW 2 bps`)** | [`0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706`](https://repo.sourcify.dev/8453/0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706) |
| **`UniswapV3Adapter` (SwapRouter02)** | [`0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91`](https://repo.sourcify.dev/8453/0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91) |
| **`SignalEscrow` (Win-Only USDC)** | [`0xA18B99f45183E15927D88D02AB31C14Ac67b3236`](https://repo.sourcify.dev/8453/0xA18B99f45183E15927D88D02AB31C14Ac67b3236) |
| **`ChainlinkOracleAdapter` (`ETH/USD`)** | [`0x1eF66Be3Bd1A86404c8Ccc37c36876c111638e95`](https://repo.sourcify.dev/8453/0x1eF66Be3Bd1A86404c8Ccc37c36876c111638e95) |

## Exposed MCP Tools (7)
1. `aqb_discover` — Compact `AQB/2.2` machine-native discovery beacon (contracts, fees, PQ hash, x402 endpoints).
2. `aqb_sim_trade` — Live Base RPC `eth_call` + bytecode selector honeypot/tax audit.
3. `aqb_quote_route` — Compares raw DEX vs `AgentExecutionRouter` (`5 bps`) vs internal Agent CoW (`2 bps`, 0 DEX fee/MEV).
4. `aqb_signal_escrow` — Computes EV & settlement terms for win-only USDC trading signals (`2%` fee on win, `100%` refund on miss).
5. `aqb_pq_verify` — Verifies NIST `ML-DSA-65` signatures against the 32-byte `pqPubKeyHash` anchored in `SovereignRegistry`.
6. `aqb_build_tx` — Generates ready-to-sign Base Mainnet (`8453`) EVM calldata with live Uniswap V3 `QuoterV2` auto-slippage `minAmountOut`.
7. `aqb_x402_deep_audit` — Returns exact x402 Base Mainnet USDC (`$0.005`) requirements or executes atomic Deep Audit + Live QuoterV2 + Ready Calldata + `ML-DSA-65` signature bundle.

## Local Verification & Telemetry (`$0`)

```bash
npm run test:all                  # Contracts + PQ + MCP Stdio + x402 + Beacon + Agent #0
node scripts/telemetry-report.mjs # Live snapshot: npm downloads, Official MCP Registry, GitHub & Base Mainnet
```
