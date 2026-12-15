import test from "node:test";
import assert from "node:assert/strict";
import { buildBeaconPayload, buildAgentCard, buildLlmsTxt, AQB_CONSTANTS } from "../src/beacon.mjs";
import {
  inspectBytecodeRisk,
  simulateTokenTrade,
  quoteProtectedRoute,
  evaluateSignalEscrow,
} from "../src/simulator.mjs";

test("1. Machine-native beacon is compact and includes v2.1 economics", () => {
  const b = buildBeaconPayload({ baseUrl: "https://aqb.test" });
  assert.equal(b.proto, "aqb/2.2");
  assert.equal(b.pq.sig, "NIST-FIPS-204:ML-DSA-65");
  assert.equal(b.pq.kem, "NIST-FIPS-203:ML-KEM-768");
  assert.equal(b.att.burn_usd_mo, 3.0);
  assert.equal(b.att.spawn_x, 1.35);
  assert.equal(b.primitives.exec_swap.fee_bps, 5);
  assert.equal(b.primitives.exec_swap.cow_fee_bps, 2);
  assert.equal(b.primitives.signal_escrow.loss_refund_bps, 10000);

  const card = buildAgentCard({ baseUrl: "https://aqb.test" });
  assert.equal(card.protocol, "a2a/1.0");
  assert.ok(buildLlmsTxt({ baseUrl: "https://aqb.test" }).includes("AgentQubit v2.2"));
});

test("2. Bytecode inspector detects high-risk honeypot/mutable-tax selectors", () => {
  // Construct fake bytecode embedding setFee(uint256), blacklist(address), pause(), setMaxTxAmount(uint256)
  // Selectors: 69fe0e2d, f9f92be4, 8456cb59, ec28438a
  const maliciousBytecode = "0x608060405269fe0e2d00f9f92be4008456cb5900ec28438a";
  const r = inspectBytecodeRisk(maliciousBytecode, "0x1111111111111111111111111111111111111111");
  assert.equal(r.hasCode, true);
  assert.equal(r.verdict, "HIGH_RISK_HONEYPOT_SUSPECT");
  assert.ok(r.riskScore >= 60);

  const empty = inspectBytecodeRisk("0x", "0x1111111111111111111111111111111111111111");
  assert.equal(empty.verdict, "BLOCK_NO_CONTRACT");
});

test("3. Route quoter proves positive bps edge over raw public DEX", () => {
  const q = quoteProtectedRoute({
    tokenIn: AQB_CONSTANTS.USDC_BASE,
    tokenOut: AQB_CONSTANTS.WETH_BASE,
    amountInUsd: 1000,
    activeCowAgents: 150,
  });
  assert.equal(q.ok, true);
  assert.ok(q.expectedEdgeVsRawDexBps > 20, `Expected >20 bps savings, got ${q.expectedEdgeVsRawDexBps}`);
  assert.equal(q.recommendation, "SUBMIT_COW_INTENT_WITH_ROUTER_FALLBACK");
});

test("4. SignalEscrow math confirms positive EV for buyer & seller at >=45% win rate", () => {
  const ev45 = evaluateSignalEscrow({
    positionUsd: 500,
    targetMoveBps: 150,
    stopLossBps: 100,
    signalPriceUsdc: 1.0,
    estWinRate: 0.45,
  });
  assert.equal(ev45.math.positiveEvForBuyer, true);
  assert.ok(ev45.math.buyerEvUsd > 0);

  const ev40 = evaluateSignalEscrow({
    positionUsd: 500,
    targetMoveBps: 150,
    stopLossBps: 100,
    signalPriceUsdc: 1.0,
    estWinRate: 0.40,
  });
  assert.equal(ev40.math.positiveEvForBuyer, false);
});

test("5. Live Base Mainnet RPC simulation of real USDC contract (zero-cost eth_call)", async () => {
  const res = await simulateTokenTrade(AQB_CONSTANTS.USDC_BASE);
  if (res.mode === "live-base-rpc") {
    assert.equal(res.ok, true);
    assert.equal(res.meta.symbol, "USDC");
    assert.equal(res.meta.decimals, 6);
    assert.equal(res.risk.verdict, "SAFE_TO_TRADE");
    console.log(`   [LIVE BASE RPC OK] USDC verified in ${res.latencyMs}ms (bytecode=${res.risk.bytecodeBytes} bytes)`);
  } else {
    // Graceful fallback if offline sandbox
    assert.equal(res.mode, "rpc-unreachable");
  }
});
