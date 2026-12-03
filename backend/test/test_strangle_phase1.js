// Unit tests for Strangle Strategy Phase 1: Data Model, Strike Derivation, Charges Calculator, and Snapshot Isolation

const assert = require('assert');
const { deriveStrangleStrikes, getDefaultStrategySettings, calculateTradePnL } = require('../src/strangleHelper');
const { calculateOptionCharges, estimateStrangleRoundtripCharges, CHARGES_CONFIG } = require('../src/charges.config');
const strategyDb = require('../src/strategyDb');

console.log('=== Strangle Strategy Phase 1 Unit Tests ===\n');

// ----------------------------------------------------
// Test 1: Strike Selection Logic
// ----------------------------------------------------
console.log('1. Testing Strike Selection Logic...');

// 1.1 Non-exact strike (user example: spot 64245, step 100 -> 64300 CE and 64200 PE)
const s1 = deriveStrangleStrikes({ spot: 64245, strikeStep: 100, offsetSteps: 0 });
assert.strictEqual(s1.lowerStrike, 64200, 'Lower strike should be 64200');
assert.strictEqual(s1.upperStrike, 64300, 'Upper strike should be 64300');
assert.strictEqual(s1.peStrike, 64200, 'PE strike should be 64200');
assert.strictEqual(s1.ceStrike, 64300, 'CE strike should be 64300');
assert.strictEqual(s1.isExactStrike, false, '64245 should not be an exact strike');
console.log('   ✓ Normal spot (64245): PE=64200, CE=64300');

// 1.2 Exactly on strike (spot 52000, step 100 -> PE uses that strike 52000 and CE uses next 52100)
const s2 = deriveStrangleStrikes({ spot: 52000, strikeStep: 100, offsetSteps: 0 });
assert.strictEqual(s2.lowerStrike, 52000, 'Exact strike lower should be 52000');
assert.strictEqual(s2.upperStrike, 52100, 'Exact strike upper should be 52100');
assert.strictEqual(s2.peStrike, 52000, 'PE strike on exact should be 52000');
assert.strictEqual(s2.ceStrike, 52100, 'CE strike on exact should be 52100');
assert.strictEqual(s2.isExactStrike, true, '52000 should be detected as exact strike');
console.log('   ✓ Exactly on strike (52000): PE=52000, CE=52100');

// 1.3 Strike offset in steps (e.g. 1 step further out on each side)
const s3 = deriveStrangleStrikes({ spot: 64245, strikeStep: 100, offsetSteps: 1 });
assert.strictEqual(s3.peStrike, 64100, 'PE with offset 1 should be 64100');
assert.strictEqual(s3.ceStrike, 64400, 'CE with offset 1 should be 64400');
console.log('   ✓ Offset 1 step (64245): PE=64100, CE=64400');

// 1.4 Strike offset on exact strike (e.g. 2 steps further out)
const s4 = deriveStrangleStrikes({ spot: 52000, strikeStep: 100, offsetSteps: 2 });
assert.strictEqual(s4.peStrike, 51800, 'PE on exact with offset 2 should be 51800');
assert.strictEqual(s4.ceStrike, 52300, 'CE on exact with offset 2 should be 52300');
console.log('   ✓ Offset 2 steps on exact (52000): PE=51800, CE=52300');

// 1.5 NIFTY strike step 50
const s5 = deriveStrangleStrikes({ spot: 24123.5, strikeStep: 50, offsetSteps: 0 });
assert.strictEqual(s5.peStrike, 24100, 'NIFTY PE should be 24100');
assert.strictEqual(s5.ceStrike, 24150, 'NIFTY CE should be 24150');
console.log('   ✓ NIFTY 50 step: PE=24100, CE=24150');


// ----------------------------------------------------
// Test 2: Charges Calculator
// ----------------------------------------------------
console.log('\n2. Testing Charges Calculator...');

const testCharges = calculateOptionCharges({
  buyValue: 30000,  // e.g. 1 lot CE + 1 lot PE entry premium
  sellValue: 32000, // e.g. 1 lot CE + 1 lot PE exit premium
  buyOrdersCount: 2,
  sellOrdersCount: 2,
  exchange: 'NFO',
});

// Brokerage: 4 orders * 20 = 80
assert.strictEqual(testCharges.brokerage, 80, 'Brokerage should be ₹80 for 4 orders');

// STT: 0.1% on sell premium only = 32000 * 0.001 = 32
assert.strictEqual(testCharges.stt, 32, 'STT should be ₹32 on sell side only');

// Stamp duty: 0.003% on buy premium only = 30000 * 0.00003 = 0.90
assert.strictEqual(testCharges.stampDuty, 0.9, 'Stamp duty should be ₹0.90 on buy side only');

// Exchange charges: 62000 * 0.000505 = 31.31
assert.strictEqual(testCharges.exchangeCharges, 31.31, 'Exchange transaction charges');

// SEBI charges: 62000 * 0.000001 = 0.06
assert.strictEqual(testCharges.sebiCharges, 0.06, 'SEBI charges');

// GST: 18% on (80 + 31.31 + 0.06) = 18% of 111.37 = 20.05
assert.strictEqual(testCharges.gst, 20.05, 'GST 18% on base');

// Total charges = 80 + 32 + 31.31 + 0.06 + 20.05 + 0.9 = 164.32
assert.strictEqual(testCharges.totalCharges, 164.32, 'Total charges should be ₹164.32');
console.log('   ✓ Itemized charges verified: Brokerage ₹80, STT ₹32, Stamp Duty ₹0.90, ETC ₹31.31, SEBI ₹0.06, GST ₹20.05 -> Total ₹164.32');

// Roundtrip Strangle helper
const strangleCharges = estimateStrangleRoundtripCharges({
  ceEntry: 450,
  ceExit: 480,
  ceQty: 30,
  peEntry: 400,
  peExit: 360,
  peQty: 30,
  exchange: 'NFO',
});
assert(strangleCharges.totalCharges > 0);
console.log(`   ✓ estimateStrangleRoundtripCharges calculated ₹${strangleCharges.totalCharges} for 2-leg Strangle roundtrip`);


// ----------------------------------------------------
// Test 3: Data Model & Settings Snapshot Isolation
// ----------------------------------------------------
console.log('\n3. Testing Data Model & Strategy vs Trade Settings Isolation...');

// Reset strategy to standard default settings for test repeatability
const baseDefaults = getDefaultStrategySettings();
const existingStrategies = strategyDb.getStrategies();
assert(existingStrategies.length > 0, 'Must have at least one strategy');
const defaultStrat = strategyDb.updateStrategy(existingStrategies[0].id, {
  exit_settings: baseDefaults.exit_settings,
});

console.log(`   ✓ Initialized strategy: "${defaultStrat.name}", Default TP: ₹${defaultStrat.exit_settings.take_profit.value}, Default SL: ₹${defaultStrat.exit_settings.stop_loss.value}`);
assert.strictEqual(defaultStrat.exit_settings.take_profit.mode, 'NET_RUPEES');
assert.strictEqual(defaultStrat.exit_settings.take_profit.value, 1000);
assert.strictEqual(defaultStrat.exit_settings.stop_loss.mode, 'NET_RUPEES');
assert.strictEqual(defaultStrat.exit_settings.stop_loss.value, 600);

// 3.2 Enter a trade from strategy (creates snapshot)
const newTrade = strategyDb.createStrategyTrade({
  strategyId: defaultStrat.id,
  instrument: 'BANKNIFTY',
  entrySpot: 52050,
  strikeStep: 100,
  mode: 'PAPER',
  legs: [
    {
      leg_type: 'CE',
      symbol: 'BANKNIFTY26NOV52100CE',
      token: '12345',
      exchange: 'NFO',
      strike: 52100,
      side: 'BUY',
      qty: 30,
      entry_price: 420.0,
      order_id: 'ORD-101',
    },
    {
      leg_type: 'PE',
      symbol: 'BANKNIFTY26NOV52000PE',
      token: '12346',
      exchange: 'NFO',
      strike: 52000,
      side: 'BUY',
      qty: 30,
      entry_price: 380.0,
      order_id: 'ORD-102',
    },
  ],
});

assert(newTrade.trade_id.startsWith('ST-'), 'Trade ID should start with ST-');
assert.strictEqual(newTrade.status, 'OPEN');
assert.strictEqual(newTrade.legs.length, 2, 'Must have 2 legs (CE and PE)');
assert.strictEqual(newTrade.exit_settings.take_profit.value, 1000, 'Snapshot TP should be 1000');
assert.strictEqual(newTrade.exit_settings.stop_loss.value, 600, 'Snapshot SL should be 600');
console.log(`   ✓ Created trade ${newTrade.trade_id} with snapshot exit settings (TP: ₹1000, SL: ₹600) and 2 legs`);

// 3.3 Edit open trade's exit settings (e.g. SL changed to 400 and TP to 1200)
const editResult = strategyDb.updateTradeExitSettings({
  tradeId: newTrade.trade_id,
  newExitSettings: {
    stop_loss: { mode: 'NET_RUPEES', value: 400 },
    take_profit: { mode: 'NET_RUPEES', value: 1200 },
  },
  source: 'UI',
  mode: 'PAPER',
});

// Verify trade snapshot is updated
const updatedTrade = editResult.trade;
assert.strictEqual(updatedTrade.exit_settings.stop_loss.value, 400, 'Trade SL should be updated to 400');
assert.strictEqual(updatedTrade.exit_settings.take_profit.value, 1200, 'Trade TP should be updated to 1200');

// Verify parent strategy defaults are UNTOUCHED
const stratAfterTradeEdit = strategyDb.getStrategyById(defaultStrat.id);
assert.strictEqual(stratAfterTradeEdit.exit_settings.stop_loss.value, 600, 'Strategy default SL must remain 600');
assert.strictEqual(stratAfterTradeEdit.exit_settings.take_profit.value, 1000, 'Strategy default TP must remain 1000');
console.log('   ✓ Verified trade edit isolation: Trade SL updated to ₹400, but Strategy defaults remain ₹600');

// 3.4 Verify audit log was recorded
const audits = strategyDb.getTradeAudits(newTrade.trade_id);
assert(audits.length >= 2, 'Should have at least 2 audit entries for SL and TP');
const slAudit = audits.find((a) => a.field.includes('stop_loss'));
assert(slAudit, 'Should have an audit entry for stop_loss');
assert.strictEqual(slAudit.old_value, '600');
assert.strictEqual(slAudit.new_value, '400');
assert.strictEqual(slAudit.source, 'UI');
assert.strictEqual(slAudit.mode, 'PAPER');
console.log(`   ✓ Audit entry recorded: field "${slAudit.field}", old: ${slAudit.old_value}, new: ${slAudit.new_value}, source: ${slAudit.source}`);

// 3.5 Edit strategy defaults (e.g. TP changed to 1500)
strategyDb.updateStrategy(defaultStrat.id, {
  exit_settings: {
    ...stratAfterTradeEdit.exit_settings,
    take_profit: { mode: 'NET_RUPEES', value: 1500 },
  },
});

// Verify open trade snapshot remains UNTOUCHED
const tradeAfterStratEdit = strategyDb.getStrategyTradeById(newTrade.trade_id);
assert.strictEqual(tradeAfterStratEdit.exit_settings.take_profit.value, 1200, 'Open trade TP must remain 1200');
console.log('   ✓ Verified strategy edit isolation: Strategy default TP updated to ₹1500, but open trade remains ₹1200');

// 3.6 Test Trade PnL Calculation helper
const pnlValuation = calculateTradePnL([
  {
    leg_type: 'CE',
    qty: 30,
    entry_price: 420.0,
    current_price: 450.0, // +30 pts * 30 = +900
    exchange: 'NFO',
  },
  {
    leg_type: 'PE',
    qty: 30,
    entry_price: 380.0,
    current_price: 360.0, // -20 pts * 30 = -600
    exchange: 'NFO',
  },
]);

// Gross = +900 - 600 = +300
assert.strictEqual(pnlValuation.grossPnl, 300, 'Gross PnL should be +300');
assert(pnlValuation.totalCharges > 0, 'Total charges must be deducted');
assert.strictEqual(pnlValuation.netPnl, Math.round((300 - pnlValuation.totalCharges) * 100) / 100);
console.log(`   ✓ Trade valuation: Gross PnL ₹${pnlValuation.grossPnl}, Charges ₹${pnlValuation.totalCharges}, Net PnL ₹${pnlValuation.netPnl}`);

// Clean up test trade
strategyDb.closeStrategyTrade(newTrade.trade_id, { exitReason: 'TEST_COMPLETE' });
console.log('   ✓ Closed test trade.');

console.log('\n=== ALL PHASE 1 TESTS PASSED SUCCESSFULLY! ===');
process.exit(0);
