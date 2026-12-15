import assert from "node:assert/strict";
import { SovereignAgent } from "./agent.mjs";
import { verifyPayloadPq } from "../../trade-mcp/src/pq.mjs";

async function runTests() {
  // 1. Multi-Tenant TDX defaults ($3/mo burn, 1.35x spawn threshold)
  const agent0 = new SovereignAgent({ id: "agent-0", seedUsd: 200 });
  assert.equal(agent0.monthlyBurnUsd, 3.0);
  assert.equal(agent0.spawnMultiplier, 1.35);
  assert.equal(agent0.nextSpawnTargetUsd, 270.0);
  assert.equal(agent0.getRunwayDays(), 2000);

  // 2. Event-Driven LLM gate: flat prices must NOT spend LLM calls
  const flatPrices = [3000, 3001, 2999, 3000, 3002, 2998, 3001, 3000, 2999, 3000];
  const sigFlat = agent0.evaluateQuantSignal(flatPrices);
  assert.equal(sigFlat.triggered, false);
  assert.equal(agent0.llmCallsCount, 0);

  // 3. Sharp anomaly wakes LLM gate; honeypot verdict blocks execution
  const shockPrices = [3000, 3001, 3000, 3002, 3000, 3001, 2999, 3000, 3001, 2850];
  const sigShock = agent0.evaluateQuantSignal(shockPrices);
  assert.equal(sigShock.triggered, true);
  assert.equal(sigShock.direction, "LONG");

  const blocked = await agent0.decideWithEventDrivenLLM(sigShock, "HIGH_RISK_HONEYPOT_SUSPECT");
  assert.equal(blocked.action, "SKIP");
  assert.equal(agent0.llmCallsCount, 1);

  const allowed = await agent0.decideWithEventDrivenLLM(sigShock, "SAFE_TO_TRADE");
  assert.equal(allowed.action, "LONG");
  assert.equal(allowed.positionUsd, 30.0); // 15% of $200

  // 4. Daily drawdown circuit breaker (-5% cap)
  agent0.applyTradeAndDailyBurn({ tradeReturnPct: -0.9, deductDailyBurn: false });
  assert.equal(agent0.dailyLocked, true);
  assert.equal(Number(agent0.equityUsd.toFixed(2)), 190.0); // Capped at -5% ($200 -> $190)

  // 5. Darwinian Spawning at 1.35x ($270+)
  const spawner = new SovereignAgent({ id: "agent-0", seedUsd: 200 });
  spawner.equityUsd = 272.0; // Crossed 1.35x ($270)
  const step = spawner.applyTradeAndDailyBurn({ tradeReturnPct: 0, deductDailyBurn: true });
  assert.ok(step.spawnedChild, "Expected Agent #0 to spawn Gen-1 child at 1.35x");
  assert.equal(step.spawnedChild.generation, 1);
  assert.equal(step.spawnedChild.parentId, "agent-0");
  assert.ok(step.spawnedChild.equityUsd > 90);

  // 6. Pay-to-Live automatic death when runway depletes
  const dying = new SovereignAgent({ id: "agent-low", seedUsd: 0.05 });
  const death = dying.applyTradeAndDailyBurn({ tradeReturnPct: 0, deductDailyBurn: true });
  assert.equal(death.alive, false);
  assert.equal(death.deathReason, "RUNWAY_DEPLETED_PAY_TO_LIVE");

  // 7. Hybrid Post-Quantum Agent-to-Agent signed & encrypted Alpha handoff (ML-DSA-65 + ML-KEM-768)
  const seller = new SovereignAgent({ id: "agent-seller", seedUsd: 200 });
  const buyer = new SovereignAgent({ id: "agent-buyer", seedUsd: 200 });
  const alpha = { pair: "WETH/USDC", dir: "LONG", targetBps: 150 };
  const signed = seller.signSignalPq(alpha);
  const v = verifyPayloadPq(signed.payload, signed.signatureHex, signed.dsaPublicKeyHex, seller.tee.pqPubKeyHash);
  assert.equal(v.valid, true);
  const encrypted = seller.encryptAlphaFor(signed, buyer.tee.pqKemPublicKeyHex);
  const decrypted = buyer.decryptAlpha(encrypted);
  assert.deepEqual(decrypted.payload, alpha);

  console.log("[AGENT-ZERO TESTS PASSED] All 7 sovereign + post-quantum lifecycle assertions verified.");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
