// Unit and Integration Tests for Strangle Strategy Phase 3:
// Automated Exit Evaluator, TP/SL across all 4 modes, COMBINED vs PER_LEG,
// Stop Grace Period, Profit Lock, Trailing Stop, 15:15 IST Square-off,
// Idempotency and Leg Exit Retry Mechanism.

const assert = require('assert');
const strategyDb = require('../src/strategyDb');
const strategyEngine = require('../src/strategyEngine');
const orderEngine = require('../src/orderEngine');
const { loadScripMaster } = require('../src/scripMaster');
const { parseOptions } = require('../src/optionChain');
const { evaluateTradeExitRules, getMetricValue, calculateTradePnL } = require('../src/strangleHelper');

console.log('=== Strangle Strategy Phase 3 Exit Evaluator Tests ===\n');

async function run() {
  // 1. Setup Mock Market Environment
  const master = await loadScripMaster();
  const bnContracts = parseOptions(master, 'BANKNIFTY');
  const expiries = Array.from(new Set(bnContracts.map((c) => c.expiry))).sort();
  const testExpiry = expiries[0];

  const mockIndexData = {
    BANKNIFTY: {
      spot: 52050,
      strikeStep: 100,
      lotSize: 30,
      expiries: [testExpiry],
      contracts: bnContracts,
    },
  };

  const mockTicks = new Map();
  const placedOrders = [];
  let failFirstSellAttempt = false;
  let sellAttemptsCount = 0;

  function mockPlaceOrder(params) {
    if (params.side === 'SELL' && failFirstSellAttempt && sellAttemptsCount === 0) {
      sellAttemptsCount++;
      throw new Error('Simulated transient exchange network timeout on first attempt');
    }
    const orderResult = orderEngine.placeOrder(params);
    placedOrders.push({ params, orderResult });
    return orderResult;
  }

  // Ensure ample balance for paper execution
  orderEngine.addBalance(2000000);
  orderEngine.setLtpProvider(() => 400.0);

  strategyEngine.initStrategyEngine({
    getIndexData: () => mockIndexData,
    getTicks: () => mockTicks,
    placeOrder: mockPlaceOrder,
    getInstrument: () => null,
    broadcast: () => {},
  });

  const strategies = strategyDb.getStrategies();
  const strat = strategies[0];

  // =========================================================================
  // Test 1: Stop Grace Period Protection
  // =========================================================================
  console.log('1. Testing Stop Grace Period (Stops ignored within 15s of entry)...');
  const trade1 = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  const ce1 = trade1.legs.find((l) => l.leg_type === 'CE');
  const pe1 = trade1.legs.find((l) => l.leg_type === 'PE');

  // Simulate immediate severe loss: both legs drop to 300 (-100 pts each, -₹6,000 loss)
  mockTicks.set(`NFO:${ce1.token}`, { ltp: 300.0, bid: 300.0 });
  mockTicks.set(`NFO:${pe1.token}`, { ltp: 300.0, bid: 300.0 });

  // Evaluate at t = 5 seconds after entry (within 15s grace window)
  const entryMs = new Date(trade1.entry_time).getTime();
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: entryMs + 5000 });

  const trade1Check = strategyDb.getStrategyTradeById(trade1.trade_id);
  assert.strictEqual(trade1Check.status, 'OPEN', 'Trade must remain OPEN during grace period despite deep loss');
  console.log('   ✓ Stop loss skipped during grace period (trade remained OPEN at 5s)');

  // Now evaluate at t = 20 seconds after entry (grace window expired)
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: entryMs + 20000 });
  const trade1Closed = strategyDb.getStrategyTradeById(trade1.trade_id);
  assert.strictEqual(trade1Closed.status, 'CLOSED', 'Trade must close once grace period expires');
  assert.strictEqual(trade1Closed.exit_reason, 'STOP_LOSS', 'Exit reason must be STOP_LOSS');
  console.log(`   ✓ Stop loss triggered after grace period expired (exit_reason: ${trade1Closed.exit_reason})`);

  // =========================================================================
  // Test 2: Take Profit in NET_RUPEES Mode (Combined)
  // =========================================================================
  console.log('\n2. Testing Take Profit in NET_RUPEES Mode (+₹1,000 net target)...');
  const trade2 = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  const ce2 = trade2.legs.find((l) => l.leg_type === 'CE');
  const pe2 = trade2.legs.find((l) => l.leg_type === 'PE');

  // CE moves from 400 to 460 (+60 pts), PE drops from 400 to 380 (-20 pts)
  // Net points = +40 pts * 30 qty = +₹1,200 gross, Net after ~₹150 charges = ~+₹1,050
  mockTicks.set(`NFO:${ce2.token}`, { ltp: 460.0, bid: 460.0 });
  mockTicks.set(`NFO:${pe2.token}`, { ltp: 380.0, bid: 380.0 });

  await strategyEngine.evaluateOpenTrades({ checkExits: true });
  const trade2Closed = strategyDb.getStrategyTradeById(trade2.trade_id);
  assert.strictEqual(trade2Closed.status, 'CLOSED');
  assert.strictEqual(trade2Closed.exit_reason, 'TAKE_PROFIT');
  assert(trade2Closed.net_pnl >= 1000, `Net P&L (${trade2Closed.net_pnl}) must be >= 1000`);
  console.log(`   ✓ Net TP triggered successfully (Net P&L: ₹${trade2Closed.net_pnl}, Reason: ${trade2Closed.exit_reason})`);

  // =========================================================================
  // Test 3: GROSS_RUPEES, PREMIUM_PCT, and POINTS Exit Modes
  // =========================================================================
  console.log('\n3. Testing Exit Rule Evaluator across All 4 Modes...');
  const mockPnl = {
    grossPnl: 1200,
    netPnl: 1050,
    totalCharges: 150,
    totalPoints: 40,
    premiumPct: 5.0,
    totalEntryPremium: 24000,
  };

  // GROSS_RUPEES test
  const grossTrade = {
    status: 'OPEN',
    entry_time: new Date(Date.now() - 30000).toISOString(),
    exit_settings: {
      pnl_basis: 'COMBINED',
      take_profit: { mode: 'GROSS_RUPEES', value: 1200 },
      stop_loss: { mode: 'GROSS_RUPEES', value: 600 },
    },
  };
  const grossDecision = evaluateTradeExitRules({ trade: grossTrade, pnlSummary: mockPnl });
  assert.strictEqual(grossDecision.shouldExit, true);
  assert.strictEqual(grossDecision.exitReason, 'TAKE_PROFIT');
  console.log('   ✓ GROSS_RUPEES mode evaluated correctly');

  // PREMIUM_PCT test
  const pctTrade = {
    status: 'OPEN',
    entry_time: new Date(Date.now() - 30000).toISOString(),
    exit_settings: {
      pnl_basis: 'COMBINED',
      take_profit: { mode: 'PREMIUM_PCT', value: 5.0 },
      stop_loss: { mode: 'PREMIUM_PCT', value: 3.0 },
    },
  };
  const pctDecision = evaluateTradeExitRules({ trade: pctTrade, pnlSummary: mockPnl });
  assert.strictEqual(pctDecision.shouldExit, true);
  assert.strictEqual(pctDecision.exitReason, 'TAKE_PROFIT');
  console.log('   ✓ PREMIUM_PCT mode evaluated correctly');

  // POINTS mode test
  const pointsTrade = {
    status: 'OPEN',
    entry_time: new Date(Date.now() - 30000).toISOString(),
    exit_settings: {
      pnl_basis: 'COMBINED',
      take_profit: { mode: 'POINTS', value: 40 },
      stop_loss: { mode: 'POINTS', value: 20 },
    },
  };
  const pointsDecision = evaluateTradeExitRules({ trade: pointsTrade, pnlSummary: mockPnl });
  assert.strictEqual(pointsDecision.shouldExit, true);
  assert.strictEqual(pointsDecision.exitReason, 'TAKE_PROFIT');
  console.log('   ✓ POINTS mode evaluated correctly');

  // =========================================================================
  // Test 4: Profit Lock Ratcheting
  // =========================================================================
  console.log('\n4. Testing Profit Lock (Lock stop at ₹500 when profit hits ₹1,500)...');
  mockTicks.clear();
  const tradeLock = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  const ceLock = tradeLock.legs.find((l) => l.leg_type === 'CE');
  const peLock = tradeLock.legs.find((l) => l.leg_type === 'PE');

  // Update trade exit settings to enable profit lock
  strategyDb.updateTradeExitSettings({
    tradeId: tradeLock.trade_id,
    newExitSettings: {
      take_profit: { mode: 'NET_RUPEES', value: 3000 },
      stop_loss: { mode: 'NET_RUPEES', value: 800 },
      profit_lock: { enabled: true, lock_trigger: 1500, lock_stop: 500 },
    },
  });

  const lockEntryMs = new Date(tradeLock.entry_time).getTime();

  // Price surges: CE rises +80 pts -> +₹2,400 gross, ~+₹2,250 net (triggers lock at ₹1,500)
  mockTicks.set(`NFO:${ceLock.token}`, { ltp: ceLock.entry_price + 80, bid: ceLock.entry_price + 80 });
  mockTicks.set(`NFO:${peLock.token}`, { ltp: peLock.entry_price, bid: peLock.entry_price });
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: lockEntryMs + 20000 });

  const lockedState = strategyDb.getStrategyTradeById(tradeLock.trade_id);
  assert.strictEqual(lockedState.status, 'OPEN');
  assert.strictEqual(lockedState.exit_settings.state?.profit_locked, true, 'Profit lock must be activated');
  console.log(`   ✓ Profit lock activated at ₹${lockedState.net_pnl} profit (lock stop set to ₹500)`);

  // Price drops back: net profit retraces below lock_stop ₹500 (CE drops to entry_price + 10 pts -> +₹300 gross, ~+₹150 net)
  mockTicks.set(`NFO:${ceLock.token}`, { ltp: ceLock.entry_price + 10, bid: ceLock.entry_price + 10 });
  mockTicks.set(`NFO:${peLock.token}`, { ltp: peLock.entry_price, bid: peLock.entry_price });
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: lockEntryMs + 25000 });

  const lockExited = strategyDb.getStrategyTradeById(tradeLock.trade_id);
  assert.strictEqual(lockExited.status, 'CLOSED');
  assert.strictEqual(lockExited.exit_reason, 'PROFIT_LOCK');
  console.log(`   ✓ Profit Lock exit triggered when profit dropped below ₹500 (Reason: ${lockExited.exit_reason})`);

  // =========================================================================
  // Test 5: Trailing Stop Ratcheting
  // =========================================================================
  console.log('\n5. Testing Trailing Stop (Trail by ₹300 after profit hits ₹1,200)...');
  mockTicks.clear();
  const tradeTrail = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  const ceTrail = tradeTrail.legs.find((l) => l.leg_type === 'CE');
  const peTrail = tradeTrail.legs.find((l) => l.leg_type === 'PE');

  strategyDb.updateTradeExitSettings({
    tradeId: tradeTrail.trade_id,
    newExitSettings: {
      take_profit: { mode: 'NET_RUPEES', value: 4000 },
      stop_loss: { mode: 'NET_RUPEES', value: 1000 },
      trailing_stop: { enabled: true, trail_start: 1200, trail_distance: 300 },
    },
  });

  const trailEntryMs = new Date(tradeTrail.entry_time).getTime();

  // Peak profit reaches ~₹2,250 net (+80 pts on CE)
  mockTicks.set(`NFO:${ceTrail.token}`, { ltp: ceTrail.entry_price + 80, bid: ceTrail.entry_price + 80 });
  mockTicks.set(`NFO:${peTrail.token}`, { ltp: peTrail.entry_price, bid: peTrail.entry_price });
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: trailEntryMs + 20000 });

  const trailingState = strategyDb.getStrategyTradeById(tradeTrail.trade_id);
  assert.strictEqual(trailingState.status, 'OPEN');
  assert(trailingState.exit_settings.state?.peak_profit >= 1800);
  assert(trailingState.exit_settings.state?.trailing_stop_level != null);
  console.log(`   ✓ Peak profit tracked at ₹${trailingState.exit_settings.state.peak_profit}, Dynamic Stop trailed to ₹${trailingState.exit_settings.state.trailing_stop_level}`);

  // Profit drops below dynamic trailing stop level (e.g. CE drops to entry + 40 pts -> ~+₹1,050 net)
  mockTicks.set(`NFO:${ceTrail.token}`, { ltp: ceTrail.entry_price + 40, bid: ceTrail.entry_price + 40 });
  mockTicks.set(`NFO:${peTrail.token}`, { ltp: peTrail.entry_price, bid: peTrail.entry_price });
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: trailEntryMs + 25000 });

  const trailingClosed = strategyDb.getStrategyTradeById(tradeTrail.trade_id);
  assert.strictEqual(trailingClosed.status, 'CLOSED');
  assert.strictEqual(trailingClosed.exit_reason, 'TRAILING');
  console.log(`   ✓ Trailing Stop exit triggered on profit pullback (Reason: ${trailingClosed.exit_reason})`);

  // =========================================================================
  // Test 6: PER_LEG Basis (Independent Leg Exits)
  // =========================================================================
  console.log('\n6. Testing PER_LEG Basis (Individual Leg Exits)...');
  mockTicks.clear();
  const tradePerLeg = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  const ceLeg = tradePerLeg.legs.find((l) => l.leg_type === 'CE');
  const peLeg = tradePerLeg.legs.find((l) => l.leg_type === 'PE');

  strategyDb.updateTradeExitSettings({
    tradeId: tradePerLeg.trade_id,
    newExitSettings: {
      pnl_basis: 'PER_LEG',
      take_profit: { mode: 'POINTS', value: 30 },
      stop_loss: { mode: 'POINTS', value: 20 },
    },
  });

  const perLegEntryMs = new Date(tradePerLeg.entry_time).getTime();

  // CE jumps +35 pts (hits TP), PE moves down only -5 pts (remains OPEN)
  mockTicks.set(`NFO:${ceLeg.token}`, { ltp: ceLeg.entry_price + 35 });
  mockTicks.set(`NFO:${peLeg.token}`, { ltp: peLeg.entry_price - 5 });
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: perLegEntryMs + 20000 });

  const check1 = strategyDb.getStrategyTradeById(tradePerLeg.trade_id);
  const ceAfter = check1.legs.find((l) => l.leg_type === 'CE');
  const peAfter = check1.legs.find((l) => l.leg_type === 'PE');

  assert.strictEqual(ceAfter.status, 'CLOSED', 'CE leg must be CLOSED after hitting TP');
  assert.strictEqual(peAfter.status, 'OPEN', 'PE leg must still be OPEN');
  assert.strictEqual(check1.status, 'OPEN', 'Trade must remain OPEN while PE is active');
  console.log('   ✓ CE leg closed individually on +35 pts TP while PE leg remained OPEN');

  // Now PE drops -25 pts (hits SL)
  mockTicks.set(`NFO:${peLeg.token}`, { ltp: peLeg.entry_price - 25 });
  await strategyEngine.evaluateOpenTrades({ checkExits: true, nowTimestamp: perLegEntryMs + 25000 });

  const check2 = strategyDb.getStrategyTradeById(tradePerLeg.trade_id);
  const peFinal = check2.legs.find((l) => l.leg_type === 'PE');
  assert.strictEqual(peFinal.status, 'CLOSED', 'PE leg must now be CLOSED');
  assert.strictEqual(check2.status, 'CLOSED', 'Trade must be CLOSED after both legs exit');
  console.log('   ✓ PE leg closed individually on -25 pts SL, concluding trade');

  // =========================================================================
  // Test 7: 15:15 IST Square-Off Guard
  // =========================================================================
  console.log('\n7. Testing 15:15 IST Square-Off Guard...');
  const tradeTime = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  const decisionTime = evaluateTradeExitRules({
    trade: tradeTime,
    pnlSummary: { grossPnl: 0, netPnl: 0, totalCharges: 150 },
    currentIstTime: '15:15:01',
    nowTimestamp: Date.now() + 60000,
  });
  assert.strictEqual(decisionTime.shouldExit, true);
  assert.strictEqual(decisionTime.exitReason, 'TIME');
  console.log(`   ✓ Square-off triggered at 15:15:01 IST with reason ${decisionTime.exitReason}`);

  // =========================================================================
  // Test 8: Pause and Resume Exits
  // =========================================================================
  console.log('\n8. Testing Pause & Resume Exits...');
  const tradePause = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });
  strategyEngine.pauseTradeExits(tradePause.trade_id, 10);

  const pausedTrade = strategyDb.getStrategyTradeById(tradePause.trade_id);
  assert.strictEqual(pausedTrade.status, 'PAUSED');
  assert(pausedTrade.pause_until != null);

  const pauseDecision = evaluateTradeExitRules({
    trade: pausedTrade,
    pnlSummary: { grossPnl: 5000, netPnl: 4800, totalCharges: 200 },
    currentIstTime: '11:00:00',
    nowTimestamp: Date.now(),
  });
  assert.strictEqual(pauseDecision.shouldExit, false, 'Should not exit while trade is paused');
  assert.strictEqual(pauseDecision.paused, true);
  console.log('   ✓ Automated exits suspended while paused');

  strategyEngine.resumeTradeExits(tradePause.trade_id);
  const resumedTrade = strategyDb.getStrategyTradeById(tradePause.trade_id);
  assert.strictEqual(resumedTrade.status, 'OPEN');
  assert.strictEqual(resumedTrade.pause_until, null);
  console.log('   ✓ Automated exits resumed cleanly');

  // =========================================================================
  // Test 9: Idempotency & Exit Retry Mechanism
  // =========================================================================
  console.log('\n9. Testing Idempotency & Leg Exit Retry Handling...');
  failFirstSellAttempt = true;
  sellAttemptsCount = 0;

  const tradeRetry = await strategyEngine.triggerStrategyEntry(strat.id, { forceSpot: 52050, mode: 'PAPER' });

  // First sell attempt will simulate network error, engine should retry and succeed
  const retryResult = await strategyEngine.closeStrategyTrade(tradeRetry.trade_id, { exitReason: 'MANUAL' });
  assert.strictEqual(retryResult.status, 'CLOSED');
  assert.strictEqual(sellAttemptsCount, 1, 'Simulated first-attempt failure was encountered');
  console.log('   ✓ Leg exit automatically retried after transient failure and closed cleanly');

  // Second close attempt must be idempotent
  const secondClose = await strategyEngine.closeStrategyTrade(tradeRetry.trade_id, { exitReason: 'MANUAL' });
  assert.strictEqual(secondClose.status, 'CLOSED');
  console.log('   ✓ Idempotent: repeated close call safely returned already CLOSED trade');

  console.log('\n=== ALL PHASE 3 EXIT EVALUATOR TESTS PASSED! ===\n');
  strategyEngine.stopStrategyScheduler();
  process.exit(0);
}

run().catch((err) => {
  console.error('Test failed:', err);
  strategyEngine.stopStrategyScheduler();
  process.exit(1);
});
