import test from "node:test";
import assert from "node:assert/strict";
import { evaluateAgent0Signal, defaultStrategyState, AGENT0_STRATEGY_CONFIG } from "../src/agent0_trader.mjs";

test("1. Agent #0 buys on >=0.65% Chainlink dip WITH uptick stabilization, and holds during falling knife", () => {
  const basePrices = Array(18).fill(1500);
  // Falling knife: cur (1485) < prev (1488) -> must HOLD and wait for uptick
  const falling = [1485, 1488, ...basePrices];
  const rFall = evaluateAgent0Signal({
    prices: falling,
    state: defaultStrategyState(),
    usdcBalanceUnits: 21000000n,
    wethBalanceUnits: 0n,
  });
  assert.equal(rFall.action, "HOLD");
  assert.ok(rFall.reason.includes("DIP_DETECTED_WAITING_UPTICK"));

  // Stabilized dip: cur (1488) >= prev (1485), still ~-0.75% below SMA -> must BUY $5 USDC
  const stabilized = [1488, 1485, ...basePrices];
  const rBuy = evaluateAgent0Signal({
    prices: stabilized,
    state: defaultStrategyState(),
    usdcBalanceUnits: 21000000n,
    wethBalanceUnits: 0n,
  });
  assert.equal(rBuy.action, "BUY");
  assert.equal(rBuy.buyAmountUnits, 5000000n);
});

test("2. Agent #0 strictly enforces $10 reserve floor, 30m cooldown, and 4/day trade cap", () => {
  const dipPrices = [1488, 1485, ...Array(18).fill(1500)];
  const now = Date.now();

  // Below reserve floor ($14 < $10 reserve + $5 slice)
  const lowBal = evaluateAgent0Signal({
    prices: dipPrices,
    state: defaultStrategyState(),
    usdcBalanceUnits: 14000000n,
    wethBalanceUnits: 0n,
    nowMs: now,
  });
  assert.equal(lowBal.action, "HOLD");
  assert.equal(lowBal.reason, "USDC_BELOW_RESERVE_FLOOR");

  // Cooldown active (traded 10 mins ago)
  const coolState = { ...defaultStrategyState(), lastTradeTs: now - 10 * 60 * 1000 };
  const rCool = evaluateAgent0Signal({
    prices: dipPrices,
    state: coolState,
    usdcBalanceUnits: 21000000n,
    wethBalanceUnits: 0n,
    nowMs: now,
  });
  assert.equal(rCool.action, "HOLD");
  assert.ok(rCool.reason.includes("COOLDOWN_ACTIVE"));

  // 4 trades in last 24h cap
  const capState = {
    ...defaultStrategyState(),
    lastTradeTs: now - 60 * 60 * 1000,
    recentTrades: [{ ts: now - 1e6 }, { ts: now - 2e6 }, { ts: now - 3e6 }, { ts: now - 4e6 }],
  };
  const rCap = evaluateAgent0Signal({
    prices: dipPrices,
    state: capState,
    usdcBalanceUnits: 21000000n,
    wethBalanceUnits: 0n,
    nowMs: now,
  });
  assert.equal(rCap.action, "HOLD");
  assert.ok(rCap.reason.includes("DAILY_TRADE_CAP_REACHED"));
});

test("3. Agent #0 takes profit at +1.0% and cuts loss at -2.0%", () => {
  const openState = {
    ...defaultStrategyState(),
    openPosition: { entryPriceUsd: 1500, amountWethUnits: "3330000000000000", costUsdc: 5.0 },
  };

  // +0.5% -> HOLD
  const rHold = evaluateAgent0Signal({
    prices: [1507.5, 1505, 1502, 1500, 1499],
    state: openState,
    usdcBalanceUnits: 16000000n,
    wethBalanceUnits: 5000000000000000n,
  });
  assert.equal(rHold.action, "HOLD");

  // +1.1% -> SELL (TAKE PROFIT)
  const rTp = evaluateAgent0Signal({
    prices: [1516.5, 1510, 1505, 1502, 1500],
    state: openState,
    usdcBalanceUnits: 16000000n,
    wethBalanceUnits: 5000000000000000n,
  });
  assert.equal(rTp.action, "SELL");
  assert.ok(rTp.reason.includes("TAKE_PROFIT_HIT"));

  // -2.1% -> SELL (STOP LOSS)
  const rSl = evaluateAgent0Signal({
    prices: [1468.5, 1480, 1490, 1495, 1500],
    state: openState,
    usdcBalanceUnits: 16000000n,
    wethBalanceUnits: 5000000000000000n,
  });
  assert.equal(rSl.action, "SELL");
  assert.ok(rSl.reason.includes("STOP_LOSS_TRIGGERED"));
});
