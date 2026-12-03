const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Run tests
async function runTests() {
  console.log('--- Starting Order Engine & DB Unit Tests ---');

  const { loadScripMaster, getInstrument, getLotSize } = require('../src/scripMaster');
  await loadScripMaster();

  // 1. Scrip master instrument lookup test
  console.log('Test 1: Instrument & Lot Size Lookup...');
  const bnOpt = getInstrument('53227'); // BANKNIFTY option token from earlier
  assert(bnOpt, 'Instrument 53227 should be found');
  assert.strictEqual(bnOpt.lot, 30, 'BANKNIFTY lot size should be 30');
  console.log('✓ Scrip master lookup passed (lot size: 30)');

  // 2. Order engine tests
  const db = require('../src/db');
  const {
    placeOrder,
    closePosition,
    getLivePositions,
    getPnlSummary,
    getFundsSummary,
    estimateOrderMargin,
    addBalance,
    resetPortfolio,
    setLtpProvider,
  } = require('../src/orderEngine');

  // Set mock LTP provider
  const mockTicks = new Map();
  mockTicks.set('53227', 450.0);
  setLtpProvider((token) => mockTicks.get(token) || null);

  // Clean test tables and reset balance to 10L
  resetPortfolio(1000000);

  // Test 2: Lot size validation
  console.log('Test 2: Lot Size Validation...');
  assert.throws(() => {
    placeOrder({
      symbol: bnOpt.symbol,
      token: bnOpt.token,
      side: 'BUY',
      qty: 25, // not multiple of 30
      orderType: 'LIMIT',
      price: 450,
    });
  }, /must be a multiple of lot size/);
  console.log('✓ Lot size validation rejected invalid quantity');

  // Test 3: Buy 1 lot (30 qty) at market
  console.log('Test 3: Paper Buy 1 lot at market with slippage...');
  const buyRes = placeOrder({
    symbol: bnOpt.symbol,
    token: bnOpt.token,
    exchange: 'NFO',
    side: 'BUY',
    qty: 30,
    orderType: 'MARKET',
  });

  assert.strictEqual(buyRes.order.status, 'COMPLETE');
  assert.strictEqual(buyRes.order.qty, 30);
  assert.strictEqual(buyRes.order.filled_qty, 30);
  // Base price is 450.0. Slippage is 0.05% = 0.23 -> fill price = 450.25 (tick 0.05)
  assert.strictEqual(buyRes.order.avg_price, 450.25);
  assert.strictEqual(buyRes.position.net_qty, 30);
  assert.strictEqual(buyRes.position.buy_avg_price, 450.25);
  console.log('✓ Buy order filled at', buyRes.order.avg_price, 'Position net_qty:', buyRes.position.net_qty);

  // Test 4: Live unrealised P&L calculation
  console.log('Test 4: Unrealised P&L...');
  // Market moves up to 470.25
  mockTicks.set('53227', 470.25);
  let livePositions = getLivePositions();
  let pos = livePositions.find((p) => p.symbol === bnOpt.symbol);
  // (470.25 - 450.25) * 30 = 600.00
  assert.strictEqual(pos.unrealised_pnl, 600);
  console.log('✓ Unrealised P&L when price is 470.25 is ₹' + pos.unrealised_pnl);

  // Test 5: Close position via closePosition()
  console.log('Test 5: Close Position...');
  const closeRes = closePosition(pos.id);
  assert.strictEqual(closeRes.order.side, 'SELL');
  assert.strictEqual(closeRes.order.qty, 30);
  // Sell fill price at base 470.25 with 0.05% slippage (~0.24) -> 470.00
  assert.strictEqual(closeRes.position.net_qty, 0);
  // Realised P&L: (470.00 - 450.25) * 30 = 592.5
  assert.strictEqual(closeRes.position.realised_pnl, 592.5);
  // Brokerage: 2 orders * 20 = 40
  assert.strictEqual(closeRes.position.total_brokerage, 40);
  console.log('✓ Position closed! Realised P&L:', closeRes.position.realised_pnl, 'Total brokerage:', closeRes.position.total_brokerage);

  // Test 6: Summary P&L (with full statutory charges: brokerage + STT + ETC + SEBI + Stamp Duty + GST)
  console.log('Test 6: PnL Summary...');
  const summary = getPnlSummary();
  assert.strictEqual(summary.realisedPnl, 592.5);
  assert.strictEqual(summary.unrealisedPnl, 0);
  assert.strictEqual(summary.pureBrokerage, 40);
  assert(summary.totalCharges > 40, 'Total charges must include statutory levies');
  assert.strictEqual(summary.netPnl, Math.round((592.5 - summary.totalCharges) * 100) / 100);
  console.log('✓ PnL summary verified:', summary);

  // Test 7: LIVE safety
  console.log('Test 7: LIVE Safety Enforcements...');
  db.setSetting('mode', 'LIVE');
  assert.throws(() => {
    placeOrder({
      symbol: bnOpt.symbol,
      token: bnOpt.token,
      side: 'BUY',
      qty: 30,
      orderType: 'LIMIT',
      price: 450,
    });
  }, /LIVE trading is disabled/);
  db.setSetting('mode', 'PAPER');
  console.log('✓ LIVE safety passed');

  // Test 8: Funds & Margin Estimation
  console.log('Test 8: Margin Estimation & Insufficient Balance...');
  const estimate = estimateOrderMargin({
    symbol: bnOpt.symbol,
    token: bnOpt.token,
    side: 'BUY',
    qty: 30,
    price: 450,
    orderType: 'LIMIT',
  });
  // 30 * 450 = 13,500 premium + statutory buy charges (20 brokerage + ETC + SEBI + Stamp + GST)
  assert.strictEqual(estimate.requiredMargin, Math.round((13500 + estimate.charges.totalCharges) * 100) / 100);
  assert.strictEqual(estimate.canPlace, true);
  console.log('✓ Margin estimation verified: required ₹' + estimate.requiredMargin);

  // Insufficient funds check: reset balance to ₹1,000 via wallet ledger and try placing ₹13,529.69 order
  resetPortfolio(1000);
  assert.throws(() => {
    placeOrder({
      symbol: bnOpt.symbol,
      token: bnOpt.token,
      side: 'BUY',
      qty: 30,
      orderType: 'LIMIT',
      price: 450,
    });
  }, /Insufficient funds/);
  console.log('✓ Order rejected due to insufficient funds as expected');

  // Test 9: Add Balance
  console.log('Test 9: Add Balance...');
  const afterAdd = addBalance(50000);
  assert.strictEqual(afterAdd.depositedBalance, 51000);
  console.log('✓ Added balance successfully. New deposited capital:', afterAdd.depositedBalance);

  // Test 10: Reset Portfolio & History
  console.log('Test 10: Reset Portfolio & Delete Past Data...');
  const afterReset = resetPortfolio(1000000);
  assert.strictEqual(afterReset.depositedBalance, 1000000);
  assert.strictEqual(afterReset.availableBalance, 1000000);
  assert.strictEqual(afterReset.usedMargin, 0);
  assert.strictEqual(db.getOrders().length, 0);
  assert.strictEqual(db.getPositions().length, 0);
  console.log('✓ Reset portfolio cleared all orders and positions, reset balance to ₹10,00,000');

  console.log('\n--- ALL UNIT TESTS PASSED! ---');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});

