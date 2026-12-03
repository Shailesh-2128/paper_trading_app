// Unit and Integration Tests for Strangle Strategy Phase 2 Backend:
// Entry logic in PAPER mode, One-leg-failure handling, Live P&L evaluation, and Square-off.

const assert = require('assert');
const strategyDb = require('../src/strategyDb');
const strategyEngine = require('../src/strategyEngine');
const orderEngine = require('../src/orderEngine');
const { loadScripMaster } = require('../src/scripMaster');
const { parseOptions } = require('../src/optionChain');

console.log('=== Strangle Strategy Phase 2 Backend Tests ===\n');

async function run() {
  // 1. Prepare Mock/Test Environment
  const master = await loadScripMaster();
  const bnContracts = parseOptions(master, 'BANKNIFTY');

  // Find nearest expiry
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

  // Track placed orders
  const placedOrders = [];
  let simulatePeFailure = false;

  function mockPlaceOrder(params) {
    if (simulatePeFailure && params.side === 'BUY' && params.symbol.includes('PE')) {
      throw new Error('Broker margin limit reached for PE leg');
    }
    const orderResult = orderEngine.placeOrder(params);
    placedOrders.push({ params, orderResult });
    return orderResult;
  }

  // Ensure plenty of balance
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

  // ----------------------------------------------------
  // Test 1: Successful PAPER Strangle Entry
  // ----------------------------------------------------
  console.log('1. Testing Successful PAPER Strangle Entry...');
  placedOrders.length = 0;

  const trade = await strategyEngine.triggerStrategyEntry(strat.id, {
    forceSpot: 52050,
    mode: 'PAPER',
  });

  assert(trade, 'Trade must be created');
  assert.strictEqual(trade.status, 'OPEN');
  assert.strictEqual(trade.legs.length, 2, 'Should have 2 legs');
  assert.strictEqual(trade.entry_spot, 52050);

  // Spot 52050, step 100 -> lower 52000 (PE), upper 52100 (CE)
  const ceLeg = trade.legs.find((l) => l.leg_type === 'CE');
  const peLeg = trade.legs.find((l) => l.leg_type === 'PE');
  assert(ceLeg, 'Must have CE leg');
  assert(peLeg, 'Must have PE leg');
  assert.strictEqual(ceLeg.strike, 52100, 'CE strike should be 52100');
  assert.strictEqual(peLeg.strike, 52000, 'PE strike should be 52000');
  assert.strictEqual(ceLeg.qty, 30);
  assert.strictEqual(peLeg.qty, 30);

  // Check placed orders
  assert.strictEqual(placedOrders.length, 2, 'Should have placed 2 buy orders');
  console.log(`   ✓ Successfully opened Strangle ${trade.trade_id} with CE (52100 @ ₹${ceLeg.entry_price}) and PE (52000 @ ₹${peLeg.entry_price})`);

  // ----------------------------------------------------
  // Test 2: Live P&L Evaluation with simulated ticks
  // ----------------------------------------------------
  console.log('\n2. Testing Live P&L Evaluation on Open Trades...');

  // Simulate price moves: CE goes up from 400 to 450 (+50 pts), PE drops from 400 to 380 (-20 pts)
  mockTicks.set(`NFO:${ceLeg.token}`, { ltp: 450.0 });
  mockTicks.set(`NFO:${peLeg.token}`, { ltp: 380.0 });

  const evaluatedTrades = await strategyEngine.evaluateOpenTrades({ checkExits: false });
  const curTrade = evaluatedTrades.find((t) => t.trade_id === trade.trade_id);
  assert(curTrade, 'Trade must be evaluated');

  // Dynamic calculation based on actual fill prices
  const expectedGross = Math.round(((450.0 - ceLeg.entry_price) * 30 + (380.0 - peLeg.entry_price) * 30) * 100) / 100;
  assert.strictEqual(curTrade.gross_pnl, expectedGross, `Gross PnL should be ₹${expectedGross}`);
  assert(curTrade.net_pnl > 0, 'Net PnL should be positive after deducting charges');
  assert(curTrade.total_charges > 0, 'Total charges must be deducted');
  console.log(`   ✓ Live valuation calculated: Gross PnL ₹${curTrade.gross_pnl}, Charges ₹${curTrade.total_charges}, Net PnL ₹${curTrade.net_pnl}`);

  // ----------------------------------------------------
  // Test 3: Close Strategy Trade (Square-Off)
  // ----------------------------------------------------
  console.log('\n3. Testing Strategy Trade Square-Off...');
  placedOrders.length = 0;

  const closedTrade = await strategyEngine.closeStrategyTrade(trade.trade_id, { exitReason: 'MANUAL' });
  assert.strictEqual(closedTrade.status, 'CLOSED');
  assert.strictEqual(closedTrade.exit_reason, 'MANUAL');
  assert.strictEqual(placedOrders.length, 2, 'Should have placed 2 sell orders to square off');
  assert.strictEqual(placedOrders[0].params.side, 'SELL');
  assert.strictEqual(placedOrders[1].params.side, 'SELL');
  console.log('   ✓ Both legs squared off with market SELL orders and status marked CLOSED');

  // ----------------------------------------------------
  // Test 4: One-Leg-Failure Safeguard
  // ----------------------------------------------------
  console.log('\n4. Testing One-Leg-Failure Safeguard...');
  simulatePeFailure = true;
  placedOrders.length = 0;

  let failedError = null;
  try {
    await strategyEngine.triggerStrategyEntry(strat.id, {
      forceSpot: 52050,
      mode: 'PAPER',
    });
  } catch (err) {
    failedError = err;
  }

  assert(failedError, 'Entry must fail when PE leg fails');
  assert(failedError.message.includes('ENTRY_FAILED'), 'Error message must contain ENTRY_FAILED');
  console.log(`   ✓ Caught expected failure: "${failedError.message}"`);

  // Verify that the CE leg was squared off immediately (placedOrders: 1 BUY CE, then 1 SELL CE)
  assert.strictEqual(placedOrders.length, 2, 'Must have 1 buy order followed by 1 emergency sell order');
  assert.strictEqual(placedOrders[0].params.side, 'BUY', 'First order was BUY CE');
  assert.strictEqual(placedOrders[1].params.side, 'SELL', 'Second order was emergency SELL CE');
  assert.strictEqual(placedOrders[1].params.source, 'strategy_emergency_close', 'Emergency close source verified');
  console.log('   ✓ Safeguard verified: Filled CE leg was immediately squared off to prevent naked position!');

  console.log('\n=== ALL PHASE 2 BACKEND TESTS PASSED! ===');
  strategyEngine.stopStrategyScheduler();
  process.exit(0);
}

run().catch((err) => {
  console.error('Test failed:', err);
  strategyEngine.stopStrategyScheduler();
  process.exit(1);
});
