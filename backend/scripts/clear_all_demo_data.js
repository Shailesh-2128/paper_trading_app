// Script to remove all demo and past data from SQLite and PostgreSQL
require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const pgDb = require('../src/pgDb');

const dbPath = path.join(__dirname, '..', 'data', 'trading.db');
const db = new Database(dbPath);

console.log('--- Clearing All Demo and Historical Data ---');

// 1. Clear SQLite
db.transaction(() => {
  db.prepare('DELETE FROM daily_pnl_records').run();
  db.prepare('DELETE FROM strategy_trade_audits').run();
  db.prepare('DELETE FROM strategy_trade_legs').run();
  db.prepare('DELETE FROM strategy_trades').run();
  db.prepare('DELETE FROM trades').run();
  db.prepare('DELETE FROM orders').run();
  db.prepare('DELETE FROM positions').run();
  db.prepare("UPDATE settings SET value = '1000000' WHERE key = 'paper_balance'").run();
})();
console.log('✓ Cleared all orders, trades, positions, strategy trades, audits, and daily P&L records in SQLite.');
console.log('✓ Reset paper balance to initial ₹10,00,000.');

// 2. Clear PostgreSQL (if configured)
async function clearPg() {
  const pool = pgDb.getPool();
  if (!pool) {
    console.log('No PostgreSQL DATABASE_URL, skipping PG cleanup.');
    return;
  }
  try {
    await pool.query('DELETE FROM strategy_trade_audits');
    await pool.query('DELETE FROM strategy_trade_legs');
    await pool.query('DELETE FROM strategy_trades');
    await pool.query('DELETE FROM trades');
    await pool.query('DELETE FROM orders');
    await pool.query('DELETE FROM positions');
    console.log('✓ Cleared all orders, trades, positions, and strategy records in PostgreSQL cloud database.');
    await pool.end();
  } catch (err) {
    console.warn('[PG Cleanup Notice]', err.message);
  }
}

clearPg().then(() => {
  console.log('--- ALL DEMO AND TEST DATA REMOVED SUCCESSFULLY ---');
  process.exit(0);
});

