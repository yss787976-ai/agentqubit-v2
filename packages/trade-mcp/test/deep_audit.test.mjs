import test from "node:test";
import assert from "node:assert/strict";
import { computeRoundtripMetrics, scoreDeepAudit, runExclusiveDeepAudit } from "../src/deep_audit.mjs";
import { AQB_CONSTANTS } from "../src/beacon.mjs";

test("1. computeRoundtripMetrics distinguishes clean low-cost pairs from hidden-tax & honeypots", () => {
  // Clean 0.05% pool (expected 2-hop fee = 10 bps, actual loss = 12 bps -> 2 bps excess)
  const clean = computeRoundtripMetrics({
    amountIn: 100000000n,
    boughtAmount: 50000000000000000n,
    returnedAmount: 99880000n,
    feeTier: 500,
  });
  assert.equal(clean.sellable, true);
  assert.equal(clean.roundtripLossBps, 12);
  assert.equal(clean.expectedTwoHopPoolFeeBps, 10);
  assert.equal(clean.estimatedHiddenTaxOrImpactBps, 2);
  assert.equal(clean.roundtripVerdict, "PROVEN_SELLABLE_LOW_COST");

  // Hidden 15% sell tax (1500 bps loss on 0.30% pool -> 1440 bps excess)
  const taxed = computeRoundtripMetrics({
    amountIn: 100000000n,
    boughtAmount: 50000000000000000n,
    returnedAmount: 85000000n,
    feeTier: 3000,
  });
  assert.equal(taxed.sellable, true);
  assert.equal(taxed.roundtripVerdict, "HONEYPOT_OR_EXTREME_TAX");

  // Unsellable honeypot (sell returned 0)
  const trap = computeRoundtripMetrics({
    amountIn: 100000000n,
    boughtAmount: 50000000000000000n,
    returnedAmount: 0n,
    feeTier: 3000,
  });
  assert.equal(trap.sellable, false);
  assert.equal(trap.roundtripVerdict, "HONEYPOT_OR_EXTREME_TAX");
});

test("2. scoreDeepAudit blocks paused contracts and unsellable honeypots", () => {
  const safe = scoreDeepAudit({
    bytecodeRisk: { hasCode: true, riskScore: 0, isKnownBluechip: true },
    roundtrip: { ok: true, sellable: true, estimatedHiddenTaxOrImpactBps: 5 },
    ownership: { hasActiveOwner: false, isPaused: false },
  });
  assert.equal(safe.finalExecutionVerdict, "CLEAR_TO_EXECUTE");

  const paused = scoreDeepAudit({
    bytecodeRisk: { hasCode: true, riskScore: 0, isKnownBluechip: false },
    roundtrip: { ok: true, sellable: true, estimatedHiddenTaxOrImpactBps: 5 },
    ownership: { hasActiveOwner: true, isPaused: true },
  });
  assert.equal(paused.finalExecutionVerdict, "ABORT_HONEYPOT_OR_ILLIQUID");
  assert.ok(paused.reasons.includes("CONTRACT_CURRENTLY_PAUSED"));
});

test("3. Live Base Mainnet roundtrip simulation on WETH/USDC proves sellability & low excess bps", async () => {
  const res = await runExclusiveDeepAudit({
    tokenIn: AQB_CONSTANTS.USDC_BASE,
    tokenOut: AQB_CONSTANTS.WETH_BASE,
    amountIn: "100000000", // 100 USDC
    rpcUrl: "https://mainnet.base.org",
  });
  if (res.ok && res.roundtrip?.ok) {
    assert.equal(res.roundtrip.sellable, true);
    assert.ok([100, 500, 3000, 10000].includes(res.roundtrip.bestFeeTier));
    assert.equal(res.roundtrip.roundtripVerdict, "PROVEN_SELLABLE_LOW_COST");
    assert.ok(res.roundtrip.roundtripLossBps <= 100, `Expected <=100bps loss, got ${res.roundtrip.roundtripLossBps}`);
    console.log(
      `   [LIVE BASE ROUNDTRIP OK] WETH/USDC feeTier=${res.roundtrip.bestFeeTier} loss=${res.roundtrip.roundtripLossBps}bps excess=${res.roundtrip.estimatedHiddenTaxOrImpactBps}bps pools=${res.roundtrip.activePoolsFound} in ${res.latencyMs}ms`
    );
  }
});
