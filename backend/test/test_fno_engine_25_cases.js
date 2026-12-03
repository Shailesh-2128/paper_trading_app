const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../src/db');
const { D, round2 } = require('../src/decimalMath');
const chargesEngine = require('../src/chargesEngine');
const marginProvider = require('../src/marginProvider');
const walletEngine = require('../src/walletEngine');
const orderEngine = require('../src/orderEngine');
const settlementEngine = require('../src/settlementEngine');

// Realistic NSE Clearing SPAN risk parameter XML fixture (not invented numbers in engine; explicit test fixture loaded via official importer)
const TEST_NSE_SPAN_XML = `
<spanFile>
  <ccDef>
    <cc>NIFTY</cc>
    <instrumentType>ALL</instrumentType>
    <priceScanPct>0.08</priceScanPct>
    <volScanPct>0.15</volScanPct>
    <elmPct>0.02</elmPct>
    <somPct>0.03</somPct>
    <calendarSpreadPct>0.0175</calendarSpreadPct>
    <deliveryMarginPct>0</deliveryMarginPct>
    <additionalMarginPct>0</additionalMarginPct>
    <riskFreeRate>0.065</riskFreeRate>
    <defaultIv>0.16</defaultIv>
  </ccDef>
  <ccDef>
    <cc>BANKNIFTY</cc>
    <instrumentType>ALL</instrumentType>
    <priceScanPct>0.095</priceScanPct>
    <volScanPct>0.15</volScanPct>
    <elmPct>0.02</elmPct>
    <somPct>0.03</somPct>
    <calendarSpreadPct>0.0175</calendarSpreadPct>
    <deliveryMarginPct>0</deliveryMarginPct>
    <additionalMarginPct>0</additionalMarginPct>
    <riskFreeRate>0.065</riskFreeRate>
    <defaultIv>0.18</defaultIv>
  </ccDef>
  <ccDef>
    <cc>RELIANCE</cc>
    <instrumentType>ALL</instrumentType>
    <priceScanPct>0.15</priceScanPct>
    <volScanPct>0.20</volScanPct>
    <elmPct>0.035</elmPct>
    <somPct>0.04</somPct>
    <calendarSpreadPct>0.02</calendarSpreadPct>
    <deliveryMarginPct>0.20</deliveryMarginPct>
    <additionalMarginPct>0</additionalMarginPct>
    <riskFreeRate>0.065</riskFreeRate>
    <defaultIv>0.24</defaultIv>
  </ccDef>
</spanFile>
`;

const mockTicks = new Map();
orderEngine.setLtpProvider((token, exch) => mockTicks.get(`${exch || 'NFO'}:${token}`) ?? mockTicks.get(String(token)) ?? null);
orderEngine.setSpotProvider(() => ({ NIFTY: 25000, BANKNIFTY: 55000, RELIANCE: 1300 }));

function setupTestPortfolio(balance = 1000000) {
  db.setSetting('slippage_pct', '0'); // Exact price assertions without synthetic slippage noise
  db.setSetting('brokerage_per_order', '20');
  orderEngine.resetPortfolio(balance);
}

function loadSpanRiskFixture() {
  return marginProvider.importNseRiskParameters({
    versionId: 'NSE_SPAN_TEST_2026_12_03',
    sourceType: 'NSE_SPAN_XML',
    effectiveDate: '2026-12-03',
    content: TEST_NSE_SPAN_XML,
  });
}

async function run25Cases() {
  console.log('=== Running Mandatory 25 NSE F&O Engine Test Cases ===\n');

  // Ensure risk data rejection is checked BEFORE loading fixture
  setupTestPortfolio(500000);
  db.db.exec('DELETE FROM margin_risk_parameters; DELETE FROM margin_risk_versions;');
  assert.throws(() => {
    orderEngine.placeOrder({
      symbol: 'NIFTY29DEC2625000CE',
      token: '10001',
      exchange: 'NFO',
      side: 'SELL',
      qty: 65,
      orderType: 'LIMIT',
      price: 200,
      instrumentType: 'OPTIDX',
      expiry: '2026-12-29',
      strike: 25000,
      optionType: 'CE',
      lotSize: 65,
      underlying: 'NIFTY',
    });
  }, (err) => err.code === 'MARGIN_RISK_DATA_UNAVAILABLE');
  console.log('✓ Pre-check: Missing NSE risk data strictly rejects risk-increasing SELL order (no invented margin)');

  // Load NSE Clearing SPAN risk parameters XML
  loadSpanRiskFixture();

  // Case 1: BUY one CE lot
  setupTestPortfolio(500000);
  const c1 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
  });
  assert.strictEqual(c1.positionIntent, 'BUY_TO_OPEN');
  assert.strictEqual(c1.position.net_qty, 65);
  assert.strictEqual(c1.order.premium_amount, 6500);
  assert.strictEqual(c1.wallet.blockedMargin, 0);
  assert.strictEqual(c1.wallet.cashBalance, round2(500000 - 6500 - c1.charges.totalCharges));
  console.log('✓ Case 1: BUY one CE lot passed');

  // Case 2: BUY one PE lot
  const c2 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2624800PE',
    token: '10002',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 80,
    lotSize: 65,
  });
  assert.strictEqual(c2.positionIntent, 'BUY_TO_OPEN');
  assert.strictEqual(c2.position.net_qty, 65);
  assert.strictEqual(c2.order.premium_amount, 5200);
  console.log('✓ Case 2: BUY one PE lot passed');

  // Case 3: SELL one CE lot without existing position
  setupTestPortfolio(500000);
  const c3 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 150,
    lotSize: 65,
  });
  assert.strictEqual(c3.positionIntent, 'SELL_TO_OPEN');
  assert.strictEqual(c3.position.net_qty, -65);
  assert(c3.wallet.blockedMargin > 50000, 'Short CE must block SPAN+ELM margin');
  assert.strictEqual(c3.wallet.unreleasedPremiumCredit, 9750, 'Premium received must be held unreleased against new trades');
  assert.strictEqual(c3.wallet.availableFunds, round2(500000 - c3.wallet.blockedMargin - c3.charges.totalCharges));
  console.log('✓ Case 3: SELL one CE lot without existing position passed (Margin blocked: ₹' + c3.wallet.blockedMargin + ')');

  // Case 4: SELL one PE lot without existing position
  const c4 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2624800PE',
    token: '10002',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 140,
    lotSize: 65,
  });
  assert.strictEqual(c4.positionIntent, 'SELL_TO_OPEN');
  assert.strictEqual(c4.position.net_qty, -65);
  console.log('✓ Case 4: SELL one PE lot without existing position passed');

  // Case 5: BUY CE followed by SELL CE (SELL TO CLOSE - must NOT apply short margin)
  setupTestPortfolio(50000);
  orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
  });
  const c5 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 130,
    lotSize: 65,
  });
  assert.strictEqual(c5.positionIntent, 'SELL_TO_CLOSE');
  assert.strictEqual(c5.position.net_qty, 0);
  assert.strictEqual(c5.position.gross_realised_pnl, 1950);
  assert.strictEqual(c5.wallet.blockedMargin, 0);
  console.log('✓ Case 5: BUY CE followed by SELL CE (SELL_TO_CLOSE) passed');

  // Case 6: SELL CE followed by BUY CE (BUY TO CLOSE - releases short margin & premium hold)
  setupTestPortfolio(500000);
  const s6 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 150,
    lotSize: 65,
  });
  assert(s6.wallet.blockedMargin > 0);
  const c6 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 110,
    lotSize: 65,
  });
  assert.strictEqual(c6.positionIntent, 'BUY_TO_CLOSE');
  assert.strictEqual(c6.position.net_qty, 0);
  assert.strictEqual(c6.position.gross_realised_pnl, 2600);
  assert.strictEqual(c6.wallet.blockedMargin, 0);
  assert.strictEqual(c6.wallet.unreleasedPremiumCredit, 0);
  console.log('✓ Case 6: SELL CE followed by BUY CE (BUY_TO_CLOSE) passed');

  // Case 7: BUY futures
  setupTestPortfolio(500000);
  const c7 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC26FUT',
    token: '10010',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 25000,
    lotSize: 65,
  });
  assert.strictEqual(c7.positionIntent, 'BUY_TO_OPEN');
  assert.strictEqual(c7.position.instrument_type, 'FUTIDX');
  assert(c7.wallet.blockedMargin > 100000, 'Long Futures must require SPAN+ELM margin');
  console.log('✓ Case 7: BUY futures passed (Margin blocked: ₹' + c7.wallet.blockedMargin + ')');

  // Case 8: SELL futures
  setupTestPortfolio(500000);
  const c8 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC26FUT',
    token: '10010',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 25000,
    lotSize: 65,
  });
  assert.strictEqual(c8.positionIntent, 'SELL_TO_OPEN');
  assert.strictEqual(c8.position.net_qty, -65);
  assert(c8.wallet.blockedMargin > 100000, 'Short Futures must require SPAN+ELM margin');
  console.log('✓ Case 8: SELL futures passed');

  // Case 9: Partial square-off
  setupTestPortfolio(500000);
  orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 130,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
  });
  const c9 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 120,
    lotSize: 65,
  });
  assert.strictEqual(c9.positionIntent, 'SELL_TO_CLOSE');
  assert.strictEqual(c9.position.net_qty, 65);
  assert.strictEqual(c9.position.buy_avg_price, 100);
  assert.strictEqual(c9.position.gross_realised_pnl, 1300);
  console.log('✓ Case 9: Partial square-off passed');

  // Case 10: Complete square-off
  const c10 = orderEngine.closePosition(c9.position.id, { price: 110 });
  assert.strictEqual(c10.position.net_qty, 0);
  assert.strictEqual(c10.position.status, 'CLOSED');
  assert.strictEqual(c10.position.gross_realised_pnl, 1950);
  console.log('✓ Case 10: Complete square-off passed');

  // Case 11: Position reversal (Long 65 -> SELL 130 -> Closed 65 + Short 65)
  setupTestPortfolio(500000);
  orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
  });
  const c11 = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'SELL',
    qty: 130,
    orderType: 'LIMIT',
    price: 120,
    lotSize: 65,
  });
  assert.strictEqual(c11.positionIntent, 'REVERSAL');
  assert.strictEqual(c11.position.net_qty, -65);
  assert.strictEqual(c11.position.sell_avg_price, 120);
  assert.strictEqual(c11.position.gross_realised_pnl, 1300);
  assert(c11.wallet.blockedMargin > 0, 'Reversal to short must block margin');
  console.log('✓ Case 11: Position reversal passed');

  // Case 12: Insufficient available funds
  setupTestPortfolio(5000);
  assert.throws(() => {
    orderEngine.placeOrder({
      symbol: 'NIFTY29DEC2625000CE',
      token: '10001',
      exchange: 'NFO',
      side: 'SELL',
      qty: 65,
      orderType: 'LIMIT',
      price: 100,
      lotSize: 65,
    });
  }, (err) => err.code === 'INSUFFICIENT_FUNDS');
  console.log('✓ Case 12: Insufficient available funds passed');

  // Case 13 & 14: Portfolio Margin Recalculation & Spread Margin Calculation
  setupTestPortfolio(500000);
  const nakedSell = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 200,
    lotSize: 65,
  });
  const marginNaked = nakedSell.wallet.blockedMargin;

  // Now BUY 25200CE hedge -> Bear Call Spread! Portfolio margin must drop significantly and release blocked margin!
  const hedgeBuy = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC2625200CE',
    token: '10003',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 120,
    lotSize: 65,
  });
  const marginSpread = hedgeBuy.wallet.blockedMargin;
  assert(marginSpread < marginNaked, `Spread margin (₹${marginSpread}) must be lower than naked short margin (₹${marginNaked})`);
  assert(hedgeBuy.margin.eligibleSpreadBenefit > 0, 'Spread benefit must be reported > 0');
  console.log(`✓ Cases 13 & 14: Portfolio margin recalculation & Spread benefit passed (Naked ₹${marginNaked} -> Spread ₹${marginSpread}, Benefit ₹${hedgeBuy.margin.eligibleSpreadBenefit})`);

  // Case 15: Futures daily MTM (credit/debit + reference reset preventing duplicates)
  setupTestPortfolio(500000);
  const futOrd = orderEngine.placeOrder({
    symbol: 'NIFTY29DEC26FUT',
    token: '10010',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 25000,
    lotSize: 65,
  });
  const cashBeforeMtm = futOrd.wallet.cashBalance;
  const mtmRes1 = await settlementEngine.runDailyFuturesMtm({
    settlementPrices: { NIFTY29DEC26FUT: 25100 },
    mtmDate: '2026-12-03',
  });
  assert.strictEqual(mtmRes1.settledCount, 1);
  assert.strictEqual(mtmRes1.settled[0].mtmPnl, 6500);
  assert.strictEqual(mtmRes1.wallet.cashBalance, round2(cashBeforeMtm + 6500));

  // Duplicate MTM run for same date must skip cleanly
  const mtmDup = await settlementEngine.runDailyFuturesMtm({
    settlementPrices: { NIFTY29DEC26FUT: 25100 },
    mtmDate: '2026-12-03',
  });
  assert.strictEqual(mtmDup.settledCount, 0);
  assert.strictEqual(mtmDup.wallet.cashBalance, round2(cashBeforeMtm + 6500));

  // Next day MTM with same price 25100 -> 0 MTM (no duplicate profit!)
  const mtmNextDay = await settlementEngine.runDailyFuturesMtm({
    settlementPrices: { NIFTY29DEC26FUT: 25100 },
    mtmDate: '2026-12-04',
  });
  assert.strictEqual(mtmNextDay.settled[0].mtmPnl, 0);
  assert.strictEqual(mtmNextDay.wallet.cashBalance, round2(cashBeforeMtm + 6500));
  console.log('✓ Case 15: Futures daily MTM & duplicate protection passed');

  // Case 16: Option expiry ITM (Index CE)
  setupTestPortfolio(500000);
  const itmBuy = orderEngine.placeOrder({
    symbol: 'NIFTY10DEC2625000CE',
    token: '10021',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
  });
  const itmSettle = await settlementEngine.runExpirySettlement({
    expiryDate: '2026-12-10',
    settlementPrices: { NIFTY: 25200 },
    asOfDate: '2026-12-10',
  });
  assert.strictEqual(itmSettle.settledCount, 1);
  assert.strictEqual(itmSettle.results[0].settlement.intrinsic_value, 200);
  assert.strictEqual(itmSettle.results[0].settlement.payoff, 13000); // 200 * 65
  assert.strictEqual(itmSettle.results[0].settlement.realized_pnl, 6500); // (200 - 100) * 65
  assert(itmSettle.results[0].settlement.charges > 0, 'ITM exercise STT must be applied');
  console.log('✓ Case 16: Option expiry ITM passed');

  // Case 17: Option expiry OTM (Short option keeps full premium)
  setupTestPortfolio(500000);
  orderEngine.placeOrder({
    symbol: 'NIFTY10DEC2625500CE',
    token: '10022',
    exchange: 'NFO',
    side: 'SELL',
    qty: 65,
    orderType: 'LIMIT',
    price: 50,
    lotSize: 65,
  });
  const otmSettle = await settlementEngine.runExpirySettlement({
    expiryDate: '2026-12-10',
    settlementPrices: { NIFTY: 25200 },
    asOfDate: '2026-12-10',
  });
  assert.strictEqual(otmSettle.settledCount, 1);
  assert.strictEqual(otmSettle.results[0].settlement.intrinsic_value, 0);
  assert.strictEqual(otmSettle.results[0].settlement.payoff, 0);
  assert.strictEqual(otmSettle.results[0].settlement.realized_pnl, 3250);
  assert.strictEqual(otmSettle.wallet.blockedMargin, 0);
  assert.strictEqual(otmSettle.wallet.unreleasedPremiumCredit, 0);
  console.log('✓ Case 17: Option expiry OTM passed');

  // Case 18: Stock derivative physical delivery (OPTSTK ITM)
  setupTestPortfolio(1000000);
  orderEngine.placeOrder({
    symbol: 'RELIANCE29DEC261200CE',
    token: '20001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 500,
    orderType: 'LIMIT',
    price: 40,
    lotSize: 500,
    instrumentType: 'OPTSTK',
    underlying: 'RELIANCE',
    strike: 1200,
    optionType: 'CE',
    expiry: '2026-12-29',
  });
  const dlvSettle = await settlementEngine.runExpirySettlement({
    expiryDate: '2026-12-29',
    settlementPrices: { RELIANCE: 1300 },
    asOfDate: '2026-12-29',
  });
  assert.strictEqual(dlvSettle.settledCount, 1);
  assert.strictEqual(dlvSettle.results[0].settlement.settlement_type, 'PHYSICAL_DELIVERY');
  assert(dlvSettle.results[0].deliveryObligation, 'Must create physical delivery obligation');
  assert.strictEqual(dlvSettle.results[0].deliveryObligation.obligation_side, 'RECEIVE_STOCK');
  assert.strictEqual(dlvSettle.results[0].deliveryObligation.stock_qty, 500);
  assert.strictEqual(dlvSettle.results[0].deliveryObligation.gross_consideration, 600000); // 1200 * 500
  assert(dlvSettle.results[0].deliveryObligation.delivery_stt > 0, 'Delivery STT must be computed');
  console.log('✓ Case 18: Stock derivative physical delivery passed');

  // Case 19: Duplicate order submission (idempotencyKey)
  setupTestPortfolio(500000);
  const d1 = await orderEngine.placeOrderAsync({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
    idempotencyKey: 'DUP-TEST-KEY-1',
  });
  const d2 = await orderEngine.placeOrderAsync({
    symbol: 'NIFTY29DEC2625000CE',
    token: '10001',
    exchange: 'NFO',
    side: 'BUY',
    qty: 65,
    orderType: 'LIMIT',
    price: 100,
    lotSize: 65,
    idempotencyKey: 'DUP-TEST-KEY-1',
  });
  assert.strictEqual(d2.duplicate, true);
  assert.strictEqual(d2.order.order_id, d1.order.order_id);
  assert.strictEqual(d2.position.net_qty, 65);
  console.log('✓ Case 19: Duplicate order submission prevented idempotently');

  // Case 20: Duplicate settlement execution
  const stlDup = await settlementEngine.runExpirySettlement({
    expiryDate: '2026-12-29',
    settlementPrices: { RELIANCE: 1300 },
  });
  assert.strictEqual(stlDup.settledCount, 0);
  console.log('✓ Case 20: Duplicate settlement execution prevented');

  // Case 21: Simultaneous order requests (only 1 order can fit in ₹10,000 balance!)
  setupTestPortfolio(10000);
  const concurrentResults = await Promise.allSettled([
    orderEngine.placeOrderAsync({
      symbol: 'NIFTY29DEC2625000CE',
      token: '10001',
      exchange: 'NFO',
      side: 'BUY',
      qty: 65,
      orderType: 'LIMIT',
      price: 100, // ~6,527 required
      lotSize: 65,
    }),
    orderEngine.placeOrderAsync({
      symbol: 'NIFTY29DEC2625000CE',
      token: '10001',
      exchange: 'NFO',
      side: 'BUY',
      qty: 65,
      orderType: 'LIMIT',
      price: 100,
      lotSize: 65,
    }),
  ]);
  const succeededCount = concurrentResults.filter((r) => r.status === 'fulfilled').length;
  const rejectedCount = concurrentResults.filter((r) => r.status === 'rejected' && r.reason.code === 'INSUFFICIENT_FUNDS').length;
  assert.strictEqual(succeededCount, 1, 'Exactly 1 concurrent order should succeed');
  assert.strictEqual(rejectedCount, 1, 'Second concurrent order must fail with INSUFFICIENT_FUNDS');
  console.log('✓ Case 21: Simultaneous order race protection passed');

  // Case 22: Incorrect lot size
  assert.throws(() => {
    orderEngine.placeOrder({
      symbol: 'NIFTY29DEC2625000CE',
      token: '10001',
      exchange: 'NFO',
      side: 'BUY',
      qty: 50, // NIFTY lot is 65
      orderType: 'LIMIT',
      price: 100,
      lotSize: 65,
    });
  }, (err) => err.code === 'INVALID_LOT_SIZE');
  console.log('✓ Case 22: Incorrect lot size rejected');

  // Case 23: Expired contract
  assert.throws(() => {
    orderEngine.placeOrder({
      symbol: 'NIFTY20NOV2525000CE',
      token: '10099',
      exchange: 'NFO',
      side: 'BUY',
      qty: 65,
      orderType: 'LIMIT',
      price: 100,
      lotSize: 65,
      expiry: '2025-11-20',
      asOfDate: '2026-12-03',
    });
  }, (err) => err.code === 'EXPIRED_CONTRACT');
  console.log('✓ Case 23: Expired contract rejected');

  // Case 24: Charges calculation (Options BUY/SELL & Futures BUY/SELL effective-dated rates)
  const chOptBuy = chargesEngine.calculateTradeCharges({
    exchange: 'NFO', instrumentCategory: 'OPTIONS', side: 'BUY', price: 100, qty: 100, ordersCount: 1, asOfDate: '2026-12-03',
  });
  assert.strictEqual(chOptBuy.stt, 0);
  assert.strictEqual(chOptBuy.stampDuty, 0.30); // 10,000 * 0.00003
  assert.strictEqual(chOptBuy.brokerage, 20);
  const chOptSell = chargesEngine.calculateTradeCharges({
    exchange: 'NFO', instrumentCategory: 'OPTIONS', side: 'SELL', price: 100, qty: 100, ordersCount: 1, asOfDate: '2026-12-03',
  });
  assert.strictEqual(chOptSell.stt, 15); // 10,000 * 0.0015 (Budget 2026)
  assert.strictEqual(chOptSell.stampDuty, 0);
  const chFutSellHist = chargesEngine.calculateTradeCharges({
    exchange: 'NFO', instrumentCategory: 'FUTURES', side: 'SELL', price: 25000, qty: 65, ordersCount: 1, asOfDate: '2025-05-01',
  });
  assert.strictEqual(chFutSellHist.stt, 325); // 1,625,000 * 0.0002 (historical 2025 rate)
  const chFutSellCurr = chargesEngine.calculateTradeCharges({
    exchange: 'NFO', instrumentCategory: 'FUTURES', side: 'SELL', price: 25000, qty: 65, ordersCount: 1, asOfDate: '2026-12-03',
  });
  assert.strictEqual(chFutSellCurr.stt, 812.5); // 1,625,000 * 0.0005 (current rate)
  console.log('✓ Case 24: Effective-dated charges calculation passed across Options/Futures BUY & SELL');

  // Case 25: Wallet ledger reconciliation & blocked margin non-expense audit
  const recon = walletEngine.reconcileWallet();
  assert.strictEqual(recon.isReconciled, true, `Wallet discrepancy found: ${JSON.stringify(recon)}`);
  const marginEntries = db.getWalletLedger({ limit: 500 }).filter((e) => e.entry_type === 'MARGIN_BLOCK' || e.entry_type === 'MARGIN_RELEASE');
  for (const me of marginEntries) {
    assert.strictEqual(me.cash_delta, 0, 'Blocked margin must NEVER alter cash balance as an expense');
  }
  console.log('✓ Case 25: Wallet ledger reconciliation & margin non-expense verified:', recon);

  // Additional Express API & Basket Margin integration smoke check
  setupTestPortfolio(500000);
  const basketEst = await orderEngine.estimateBasketMarginAsync({
    items: [
      { symbol: 'NIFTY29DEC2625000CE', token: '10001', exchange: 'NFO', side: 'SELL', qty: 65, orderType: 'LIMIT', price: 200, lotSize: 65 },
      { symbol: 'NIFTY29DEC2625200CE', token: '10003', exchange: 'NFO', side: 'BUY', qty: 65, orderType: 'LIMIT', price: 120, lotSize: 65 },
    ],
  });
  assert.strictEqual(basketEst.totalLegs, 2);
  assert.strictEqual(basketEst.totalBuyPremium, 7800);
  assert.strictEqual(basketEst.totalSellPremium, 13000);
  assert(basketEst.charges.totalCharges > 40, 'Basket charges must include brokerage + STT + ETC + SEBI + Stamp + GST');
  assert(basketEst.eligibleSpreadBenefit > 0, 'Basket spread benefit must be computed across combined legs');
  assert(basketEst.totalRequiredMargin < 150000, 'Spread basket capital must be much lower than naked short margin');
  console.log(`✓ Basket Margin & Charges verified: Required ₹${basketEst.totalRequiredMargin}, Charges ₹${basketEst.charges.totalCharges}, Spread Benefit ₹${basketEst.eligibleSpreadBenefit}`);

  const app = express();
  app.use(express.json());
  app.get('/api/wallet', (_req, res) => res.json({ success: true, wallet: orderEngine.getFundsSummary(), reconciliation: walletEngine.reconcileWallet() }));
  app.get('/api/wallet/ledger', (_req, res) => res.json({ success: true, entries: db.getWalletLedger() }));
  app.get('/api/charges/estimate', (req, res) => res.json({ success: true, ...chargesEngine.calculateTradeCharges(req.query) }));
  app.get('/api/settlements', (_req, res) => res.json({ success: true, settlements: db.getSettlements(), deliveryObligations: db.getDeliveryObligations() }));

  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, resolve));
  const baseUrl = `http://localhost:${srv.address().port}`;
  try {
    const wJson = await (await fetch(`${baseUrl}/api/wallet`)).json();
    assert.strictEqual(wJson.reconciliation.isReconciled, true);
    const lJson = await (await fetch(`${baseUrl}/api/wallet/ledger`)).json();
    assert(lJson.entries.length > 0);
    const chJson = await (await fetch(`${baseUrl}/api/charges/estimate?exchange=NFO&instrumentCategory=OPTIONS&side=SELL&price=100&qty=100`)).json();
    assert.strictEqual(chJson.stt, 15);
    console.log('✓ API endpoints integration verified cleanly');
  } finally {
    srv.close();
  }

  console.log('\n=== ALL 25 NSE F&O ENGINE TEST CASES PASSED 100%! ===');
}

run25Cases().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
