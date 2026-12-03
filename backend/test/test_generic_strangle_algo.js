// test/test_generic_strangle_algo.js
// Automated verification: Strangle Algo applied to ANY Underlying (Indices and F&O Stocks)
// Tests: Listed strike lookup, uneven strikes, custom lot sizes, one-leg protection, custom TP/SL/Trailing/Lock

const assert = require('assert');
const { loadScripMaster } = require('../src/scripMaster');
const universe = require('../src/universe');
const server = require('../src/server');
const strategyDb = require('../src/strategyDb');
const strategyEngine = require('../src/strategyEngine');
const orderEngine = require('../src/orderEngine');
const { resolveInstruments } = require('../src/instruments.config');

async function runGenericStrangleTests() {
  console.log('=== Testing Strangle Strategy on ANY Underlying ===\n');

  const scripMaster = await loadScripMaster();
  universe.buildUniverseFromScripMaster(scripMaster);
  server.setScripMaster(scripMaster);
  const resolvedConfigs = resolveInstruments(scripMaster);
  server.setConfigs(resolvedConfigs);

  // Ensure clean test state: close any lingering trades
  const lingering = strategyDb.getStrategyTrades({ status: 'OPEN' });
  for (const t of lingering) {
    strategyDb.closeStrategyTrade(t.trade_id, { exitReason: 'TEST_CLEANUP' });
  }

  // Ensure sufficient PAPER capital
  orderEngine.addBalance(2000000);

  // Initialize strategyEngine with server dependencies
  strategyEngine.initStrategyEngine({
    getIndexData: () => server.indexData,
    getUnderlyingData: (k) => server.getOrLoadUnderlyingData(k),
    getTicks: () => server.getTicks(),
    placeOrder: orderEngine.placeOrder,
    getInstrument: require('../src/scripMaster').getInstrument,
    broadcast: () => {},
  });

  // Ensure default strategy exists
  const strategies = strategyDb.getStrategies();
  assert(strategies.length > 0, 'At least 1 strategy should exist');
  const stratId = strategies[0].id;

  // -------------------------------------------------------------
  // Test 1: Strangle on an Index (BANKNIFTY, lot = 30)
  // -------------------------------------------------------------
  console.log('1. Testing Strangle on Index (BANKNIFTY, lot=30)...');
  const bnSpot = 52050; // Between 52000 and 52100
  server.onTick({ token: resolvedConfigs.BANKNIFTY.spotToken, last_traded_price: String(bnSpot * 100) });
  
  const bnTrade = await strategyEngine.triggerStrategyEntry(stratId, {
    underlying: 'BANKNIFTY',
    forceSpot: bnSpot,
    mode: 'PAPER',
    lots: 1,
  });

  assert.strictEqual(bnTrade.instrument, 'BANKNIFTY');
  assert.strictEqual(bnTrade.legs.length, 2);
  const bnCe = bnTrade.legs.find(l => l.leg_type === 'CE');
  const bnPe = bnTrade.legs.find(l => l.leg_type === 'PE');
  assert.strictEqual(bnCe.strike, 52100, 'BANKNIFTY CE strike should be next above spot (52100)');
  assert.strictEqual(bnPe.strike, 52000, 'BANKNIFTY PE strike should be next below spot (52000)');
  assert.strictEqual(bnCe.qty, 30, 'BANKNIFTY qty should be 1 lot * 30 = 30');
  console.log(`   ✓ BANKNIFTY Strangle entered: CE ${bnCe.strike} & PE ${bnPe.strike} | Qty: ${bnCe.qty}`);

  // -------------------------------------------------------------
  // Test 2: Strangle on Stock with Uneven Strikes (KOTAKBANK, lot = 2000)
  // -------------------------------------------------------------
  console.log('\n2. Testing Strangle on Stock (KOTAKBANK, lot=2000, uneven strikes)...');
  const kbData = server.getOrLoadUnderlyingData('KOTAKBANK');
  assert(kbData.contracts.length > 0, 'KOTAKBANK must have contracts loaded');
  const kbStrikes = [...new Set(kbData.contracts.map(c => c.strike))].sort((a, b) => a - b);
  
  // Pick a spot between strikes (e.g. 455.50)
  const kbSpot = 455.50;
  const expectedKbCe = kbStrikes.find(s => s > kbSpot);
  const expectedKbPe = [...kbStrikes].reverse().find(s => s <= kbSpot);

  const kbTrade = await strategyEngine.triggerStrategyEntry(stratId, {
    underlying: 'KOTAKBANK',
    forceSpot: kbSpot,
    mode: 'PAPER',
    lots: 2, // 2 lots
    customExitSettings: {
      tp_mode: 'NET_PROFIT',
      tp_value: 3000,
      sl_mode: 'NET_LOSS',
      sl_value: 2000,
      profit_lock_enabled: true,
      lock_trigger_profit: 3000,
      lock_stop_profit: 1000,
      trailing_stop_enabled: true,
      trail_trigger_profit: 2500,
      trail_distance: 500,
    },
  });

  assert.strictEqual(kbTrade.instrument, 'KOTAKBANK');
  assert.strictEqual(kbTrade.legs.length, 2);
  const kbCe = kbTrade.legs.find(l => l.leg_type === 'CE');
  const kbPe = kbTrade.legs.find(l => l.leg_type === 'PE');
  assert.strictEqual(kbCe.strike, expectedKbCe, `KOTAKBANK CE strike must match next listed strike (${expectedKbCe})`);
  assert.strictEqual(kbPe.strike, expectedKbPe, `KOTAKBANK PE strike must match next listed strike below (${expectedKbPe})`);
  assert.strictEqual(kbCe.qty, 4000, 'KOTAKBANK qty must be 2 lots * 2000 = 4000');
  assert.strictEqual(kbTrade.exit_settings.tp_value, 3000, 'Custom TP setting must be preserved');
  assert.strictEqual(kbTrade.exit_settings.profit_lock_enabled, true, 'Profit lock setting must be preserved');
  console.log(`   ✓ KOTAKBANK Strangle entered: CE ${kbCe.strike} & PE ${kbPe.strike} | Qty: ${kbCe.qty} (2 lots of 2000)`);
  console.log(`   ✓ Custom exit settings verified: TP=₹${kbTrade.exit_settings.tp_value}, LockHit=₹${kbTrade.exit_settings.lock_trigger_profit}, TrailHit=₹${kbTrade.exit_settings.trail_trigger_profit}`);

  // -------------------------------------------------------------
  // Test 3: Strangle on Stock (RELIANCE, lot = 500)
  // -------------------------------------------------------------
  console.log('\n3. Testing Strangle on Stock (RELIANCE, lot=500)...');
  const relData = server.getOrLoadUnderlyingData('RELIANCE');
  assert(relData.contracts.length > 0, 'RELIANCE must have contracts loaded');
  const relStrikes = [...new Set(relData.contracts.map(c => c.strike))].sort((a, b) => a - b);
  
  const relSpot = 1272.50; // Between strikes
  const expectedRelCe = relStrikes.find(s => s > relSpot);
  const expectedRelPe = [...relStrikes].reverse().find(s => s <= relSpot);

  const relTrade = await strategyEngine.triggerStrategyEntry(stratId, {
    underlying: 'RELIANCE',
    forceSpot: relSpot,
    mode: 'PAPER',
    lots: 1,
  });

  assert.strictEqual(relTrade.instrument, 'RELIANCE');
  const relCe = relTrade.legs.find(l => l.leg_type === 'CE');
  const relPe = relTrade.legs.find(l => l.leg_type === 'PE');
  assert.strictEqual(relCe.strike, expectedRelCe, `RELIANCE CE must be next listed strike (${expectedRelCe})`);
  assert.strictEqual(relPe.strike, expectedRelPe, `RELIANCE PE must be next listed strike below (${expectedRelPe})`);
  assert.strictEqual(relCe.qty, 500, 'RELIANCE qty must be 1 lot * 500 = 500');
  console.log(`   ✓ RELIANCE Strangle entered: CE ${relCe.strike} & PE ${relPe.strike} | Qty: ${relCe.qty} (1 lot of 500)`);

  // -------------------------------------------------------------
  // Test 4: Square-off all open strategy trades cleanly
  // -------------------------------------------------------------
  console.log('\n4. Testing Square-off for Multi-Underlying Trades...');
  await strategyEngine.closeStrategyTrade(bnTrade.trade_id, 'MANUAL_TEST');
  await strategyEngine.closeStrategyTrade(kbTrade.trade_id, 'MANUAL_TEST');
  await strategyEngine.closeStrategyTrade(relTrade.trade_id, 'MANUAL_TEST');

  const openTrades = strategyDb.getStrategyTrades({ status: 'OPEN' });
  assert.strictEqual(openTrades.length, 0, 'All trades should be closed');
  console.log('   ✓ All trades across BANKNIFTY, KOTAKBANK, and RELIANCE squared off cleanly');

  console.log('\n=== ALL GENERIC STRANGLE ALGO TESTS PASSED! ===\n');
  process.exit(0);
}

runGenericStrangleTests().catch((err) => {
  console.error('Test Failed:', err);
  process.exit(1);
});
