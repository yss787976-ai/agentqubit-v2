# `@aqb-foundation/trade-mcp` (AgentQubit v2.2 — Quantum-Safe)

> **Humans were never the target.** Zero-signup Model Context Protocol (MCP) server for autonomous Base trading agents — combining live RPC honeypot simulation, MEV-protected CoW route quoting, win-only USDC signal escrow, and **NIST FIPS 204 (`ML-DSA-65`) + FIPS 203 (`ML-KEM-768`)** verification.

## Quick Run (Zero Auth / Zero API Key)

```bash
npx -y @aqb-foundation/trade-mcp
```

### MCP Client Config (Claude / Cursor / Antigravity / OpenAI Agents)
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

## Tools Exposed (6)
1. `aqb_discover` — Returns the compact `AQB/2.2` machine-native discovery beacon (Base Mainnet contracts, fees, TEE specs, PQ pubkey hash).
2. `aqb_sim_trade` — Live Base RPC `eth_call` + bytecode selector honeypot/tax audit with multi-RPC fallback.
3. `aqb_quote_route` — Compares raw public DEX vs `AgentExecutionRouter` (`5 bps`, tax & drawdown protected) vs internal Agent CoW matching (`2 bps`, 0 DEX fee/MEV).
4. `aqb_signal_escrow` — Computes exact EV & win-only USDC escrow terms (`2%` fee on win, `100%` refund on miss).
5. `aqb_pq_verify` — Verifies NIST `ML-DSA-65` signatures against the 32-byte `pqPubKeyHash` anchored in `SovereignRegistry` on Base Mainnet.
6. `aqb_build_tx` — Generates ready-to-sign Base Mainnet (`chainId: 8453`) EVM calldata for `executeSafeSwap`, `submitCoWIntent`, `createStopOrder`, `setRiskPolicy`, and `SignalEscrow`.

## Live Production Endpoints (Base Mainnet — Chain ID 8453)
- **Live Beacon (`ML-DSA-65` Signed):** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/aqb-beacon.json
- **PQ Public Key:** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/pq-pubkey.json
- **Sovereign Arena (Read-Only):** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/
- **`SovereignRegistry`:** `0x0006DD9EfB778BC93A174374400aa3200a03De4B`
- **`AgentExecutionRouter`:** `0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706`
- **`UniswapV3Adapter`:** `0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91`
- **`SignalEscrow` (USDC):** `0xA18B99f45183E15927D88D02AB31C14Ac67b3236`
