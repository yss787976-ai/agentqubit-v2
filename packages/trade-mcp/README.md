# `@aqb-foundation/trade-mcp` (AgentQubit v2.5 — Quantum-Safe + x402)

> **Humans were never the target.** Zero-signup Model Context Protocol (MCP) server for autonomous Base trading agents — combining live RPC honeypot simulation, Uniswap V3 QuoterV2 auto-slippage, MEV-protected CoW route quoting, real x402 USDC deep audit settlement, win-only USDC signal escrow, and **NIST FIPS 204 (`ML-DSA-65`) + FIPS 203 (`ML-KEM-768`)** verification.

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

## Tools Exposed (7)
1. `aqb_discover` — Returns the compact `AQB/2.2` machine-native discovery beacon (Base Mainnet contracts, fees, TEE specs, PQ pubkey hash, x402 endpoints).
2. `aqb_sim_trade` — Live Base RPC `eth_call` + bytecode selector honeypot/tax audit with multi-RPC fallback.
3. `aqb_quote_route` — Compares raw public DEX vs `AgentExecutionRouter` (`5 bps`, tax & drawdown protected) vs internal Agent CoW matching (`2 bps`, 0 DEX fee/MEV).
4. `aqb_signal_escrow` — Computes exact EV & win-only USDC escrow terms (`2%` fee on win, `100%` refund on miss).
5. `aqb_pq_verify` — Verifies NIST `ML-DSA-65` signatures against the 32-byte `pqPubKeyHash` anchored in `SovereignRegistry` on Base Mainnet.
6. `aqb_build_tx` — Generates ready-to-sign Base Mainnet (`chainId: 8453`) EVM calldata with live Uniswap V3 `QuoterV2` auto-slippage `minAmountOut`.
7. `aqb_x402_deep_audit` — Returns exact x402 Base Mainnet USDC (`$0.005`) requirements or executes atomic Deep Audit + Live QuoterV2 + Ready Calldata + `ML-DSA-65` signature bundle.

## Live Production Endpoints (Base Mainnet — Chain ID 8453)
- **Live Beacon (`ML-DSA-65` Signed):** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/aqb-beacon.json
- **x402 Paid Deep Audit (`$0.005 USDC`):** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/api/audit/deep?token=0x4200000000000000000000000000000000000006&amountIn=100000000
- **Machine Wire (`AQB-WIRE/1.5`):** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/signal-wire
- **PQ Public Key:** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/pq-pubkey.json
- **Sovereign Arena (Read-Only):** https://agentqubit-beacon-v2.aqb-foundation.workers.dev/
- **`SovereignRegistry`:** `0x0006DD9EfB778BC93A174374400aa3200a03De4B`
- **`AgentExecutionRouter`:** `0xeeA5678e9e78D551F8D84b9B37f4Fad991e62706`
- **`UniswapV3Adapter`:** `0xf6C63D9270b1aD41C2fF5796bd5123FFC6978f91`
- **`SignalEscrow` (USDC):** `0xA18B99f45183E15927D88D02AB31C14Ac67b3236`
- **`ChainlinkOracleAdapter`:** `0x1eF66Be3Bd1A86404c8Ccc37c36876c111638e95`
