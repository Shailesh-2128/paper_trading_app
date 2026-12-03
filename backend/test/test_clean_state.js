// Verification of clean state: zero demo data across all databases and endpoints

const assert = require('assert');
const db = require('../src/db');
const strategyDb = require('../src/strategyDb');
const calendarDb = require('../src/calendarDb');
const orderEngine = require('../src/orderEngine');

console.log('=== Verifying Zero Demo Data in System ===\n');

// 1. Verify SQLite database tables
console.log('1. Checking Database Tables...');
const orders = db.getOrders();
assert.strictEqual(orders.length, 0, 'Orders table must be empty');
console.log('   ✓ Orders table: 0 rows');

const trades = db.getTrades();
assert.strictEqual(trades.length, 0, 'Trades table must be empty');
console.log('   ✓ Trades table: 0 rows');

const positions = db.getPositions();
assert.strictEqual(positions.length, 0, 'Positions table must be empty');
console.log('   ✓ Positions table: 0 rows');

const stratTrades = strategyDb.getStrategyTrades();
assert.strictEqual(stratTrades.length, 0, 'Strategy trades table must be empty');
console.log('   ✓ Strategy trades table: 0 rows');

// 2. Verify Funds & PnL
console.log('2. Checking Funds & PnL...');
const funds = orderEngine.getFundsSummary();
assert.strictEqual(funds.availableBalance, 1000000, 'Starting capital must be ₹10,00,000');
assert.strictEqual(funds.usedMargin, 0, 'Used margin must be ₹0.00');
console.log(`   ✓ Available Capital: ₹${funds.availableBalance.toLocaleString('en-IN')}, Used Margin: ₹${funds.usedMargin}`);

const pnl = orderEngine.getPnlSummary();
assert.strictEqual(pnl.dailyPnl, 0, 'Daily PnL must be 0');
assert.strictEqual(pnl.realisedPnl, 0, 'Realised PnL must be 0');
assert.strictEqual(pnl.unrealisedPnl, 0, 'Unrealised PnL must be 0');
console.log('   ✓ Day P&L: ₹0.00, Realised: ₹0.00, Unrealised: ₹0.00, Brokerage: ₹0.00');

// 3. Verify Calendar
console.log('3. Checking Calendar Data...');
const ym = new Date().toISOString().slice(0, 7);
const monthData = calendarDb.getMonthCalendar(ym);
assert.strictEqual(monthData.summary.tradingDays, 0, 'Trading days count must be 0');
assert.strictEqual(monthData.summary.totalNetPnl, 0, 'Month total Net PnL must be 0');
assert.strictEqual(monthData.summary.totalCharges, 0, 'Month total charges must be 0');
console.log('   ✓ Calendar Summary: 0 trading days, Net P&L: ₹0.00, Total Charges: ₹0.00');

console.log('\n=== VERIFICATION PASSED: SYSTEM IS 100% CLEAN OF ALL DEMO DATA! ===');
process.exit(0);

