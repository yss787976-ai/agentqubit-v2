/**
 * AgentQubit v2.6 — Ready-to-Run x402 Deep Audit Client (Base Mainnet eip155:8453)
 * Pays $0.005 USDC via EIP-3009 (gasless for payer — settled by PayAI Facilitator)
 * and receives an ML-DSA-65 signed atomic bundle:
 *   - Live Base bytecode honeypot & mutable-tax check
 *   - Live Uniswap V3 QuoterV2 expectedAmountOut & 50bps slippage-protected minAmountOut
 *   - MEV vs CoW route comparison
 *   - Ready-to-sign Base Mainnet EVM calldata (ERC20.approve + AgentExecutionRouter.executeSafeSwap)
 *
 * Usage:
 *   AGENT_PRIVATE_KEY=0x... node examples/x402-audit-client.mjs [tokenAddress] [amountInUsdcUnits]
 */
import crypto from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";

const BASE_URL = process.env.AQB_BASE_URL || "https://agentqubit-beacon-v2.aqb-foundation.workers.dev";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TOKEN_OUT = process.argv[2] || "0x4200000000000000000000000000000000000006"; // WETH
const AMOUNT_IN = process.argv[3] || "100000000"; // 100 USDC (6 decimals)

const pk = process.env.AGENT_PRIVATE_KEY;
if (!pk) {
  console.error("Set AGENT_PRIVATE_KEY=0x... (Base wallet holding >= $0.005 USDC; 0 ETH gas needed for EIP-3009)");
  process.exit(1);
}
const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
const endpoint = `${BASE_URL}/api/audit/deep?token=${TOKEN_OUT}&amountIn=${AMOUNT_IN}&slippageBps=50`;

// 1. Probe endpoint -> receive standard HTTP 402 Payment Required challenge
const probe = await fetch(endpoint);
if (probe.status !== 402) {
  console.log(await probe.text());
  process.exit(0);
}
const challenge = await probe.json();
const payTo = challenge.payTo;
const amountUnits = String(challenge.maxAmountRequired || "5000");

// 2. Sign gasless EIP-3009 TransferWithAuthorization for exact USDC on Base Mainnet
const now = Math.floor(Date.now() / 1000);
const authorization = {
  from: account.address,
  to: payTo,
  value: amountUnits,
  validAfter: String(now - 60),
  validBefore: String(now + 300),
  nonce: "0x" + crypto.randomBytes(32).toString("hex"),
};

const signature = await account.signTypedData({
  domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE },
  types: {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  },
  primaryType: "TransferWithAuthorization",
  message: {
    ...authorization,
    value: BigInt(authorization.value),
    validAfter: BigInt(authorization.validAfter),
    validBefore: BigInt(authorization.validBefore),
  },
});

const xPayment = Buffer.from(
  JSON.stringify({ x402Version: 1, scheme: "exact", network: "base", payload: { signature, authorization } }),
  "utf8"
).toString("base64");

// 3. Re-request with X-PAYMENT -> settles on Base Mainnet & returns ML-DSA-65 signed audit + calldata
const paid = await fetch(endpoint, { headers: { "X-PAYMENT": xPayment } });
const result = await paid.json();
console.log(JSON.stringify(result, null, 2));
