const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const pgDb = require('./pgDb');

// In-Memory SQLite instance (Fast transactional state + mirrored to Neon PostgreSQL when DATABASE_URL is set)
const db = new Database(':memory:');

function userKeyOf(userId) {
  return userId ? Number(userId) : 0;
}

// Initialize SQLite local tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    phone TEXT,
    role TEXT DEFAULT 'trader',
    balance REAL DEFAULT 0,
    deposited_balance REAL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS instruments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    symbol TEXT NOT NULL,
    underlying TEXT NOT NULL,
    instrument_type TEXT NOT NULL,
    option_type TEXT,
    strike REAL DEFAULT 0,
    expiry_date TEXT,
    lot_size INTEGER NOT NULL DEFAULT 1,
    tick_size REAL NOT NULL DEFAULT 0.05,
    settlement_type TEXT NOT NULL DEFAULT 'CASH',
    is_active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    UNIQUE(exchange, token)
  );

  CREATE TABLE IF NOT EXISTS daily_pnl_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT UNIQUE NOT NULL,
    net_pnl REAL NOT NULL,
    gross_pnl REAL NOT NULL,
    charges REAL NOT NULL,
    trades_count INTEGER NOT NULL,
    win_trades INTEGER NOT NULL,
    loss_trades INTEGER NOT NULL,
    win_rate REAL NOT NULL,
    best_trade_pnl REAL,
    worst_trade_pnl REAL,
    notes TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strategies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    instrument TEXT NOT NULL DEFAULT 'BANKNIFTY',
    enabled INTEGER DEFAULT 0,
    entry_time TEXT DEFAULT '09:30:00',
    expiry_rule TEXT DEFAULT 'nearest',
    strike_offset_steps INTEGER DEFAULT 0,
    lots INTEGER DEFAULT 1,
    order_type TEXT DEFAULT 'LIMIT',
    limit_buffer_points REAL DEFAULT 2.0,
    fill_timeout_seconds INTEGER DEFAULT 15,
    run_once_per_day INTEGER DEFAULT 1,
    last_run_date TEXT,
    exit_settings TEXT NOT NULL,
    backtest_completed INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strategy_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trade_id TEXT UNIQUE NOT NULL,
    strategy_id INTEGER,
    instrument TEXT NOT NULL,
    entry_spot REAL NOT NULL,
    strike_step REAL NOT NULL,
    status TEXT DEFAULT 'OPEN',
    pause_until TEXT,
    entry_time TEXT NOT NULL,
    exit_time TEXT,
    exit_reason TEXT,
    exit_settings TEXT NOT NULL,
    gross_pnl REAL DEFAULT 0,
    net_pnl REAL DEFAULT 0,
    total_charges REAL DEFAULT 0,
    mode TEXT DEFAULT 'PAPER',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strategy_trade_legs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trade_id TEXT NOT NULL,
    leg_type TEXT NOT NULL,
    symbol TEXT NOT NULL,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    strike REAL NOT NULL,
    side TEXT NOT NULL,
    qty INTEGER NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL,
    ltp REAL,
    bid REAL,
    status TEXT DEFAULT 'OPEN',
    order_id TEXT,
    exit_order_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strategy_trade_audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trade_id TEXT NOT NULL,
    time TEXT NOT NULL,
    field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    source TEXT DEFAULT 'UI',
    mode TEXT DEFAULT 'PAPER',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS underlying_universe (
    key TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    type TEXT NOT NULL,
    spot_token TEXT,
    spot_exchange TEXT,
    spot_exchange_type INTEGER,
    option_exchange TEXT,
    option_exchange_type INTEGER,
    expiries TEXT NOT NULL,
    lot_size_by_expiry TEXT NOT NULL,
    current_lot_size INTEGER,
    nearest_expiry TEXT,
    tradable INTEGER DEFAULT 1,
    total_contracts INTEGER,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_favourites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    underlying_key TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_recent_searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    underlying_key TEXT UNIQUE NOT NULL,
    searched_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    order_id TEXT UNIQUE NOT NULL,
    symbol TEXT NOT NULL,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    side TEXT NOT NULL,
    qty INTEGER NOT NULL,
    order_type TEXT NOT NULL,
    price REAL,
    product TEXT NOT NULL,
    status TEXT NOT NULL,
    filled_qty INTEGER DEFAULT 0,
    avg_price REAL DEFAULT 0,
    slippage REAL DEFAULT 0,
    brokerage REAL DEFAULT 0,
    source TEXT DEFAULT 'manual',
    mode TEXT DEFAULT 'PAPER',
    reject_reason TEXT,
    idempotency_key TEXT,
    position_intent TEXT,
    instrument_type TEXT,
    expiry TEXT,
    strike REAL,
    option_type TEXT,
    lot_size INTEGER DEFAULT 1,
    total_charges REAL DEFAULT 0,
    charges_breakdown TEXT,
    blocked_margin REAL DEFAULT 0,
    premium_amount REAL DEFAULT 0,
    cancelled_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_sqlite_orders_idem
    ON orders(COALESCE(user_id, 0), idempotency_key)
    WHERE idempotency_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS order_execution_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT UNIQUE NOT NULL,
    order_id TEXT NOT NULL,
    user_id INTEGER,
    event_type TEXT NOT NULL,
    previous_status TEXT,
    new_status TEXT,
    details TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    trade_id TEXT UNIQUE NOT NULL,
    order_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    side TEXT NOT NULL,
    qty INTEGER NOT NULL,
    price REAL NOT NULL,
    slippage REAL DEFAULT 0,
    brokerage REAL DEFAULT 0,
    mode TEXT DEFAULT 'PAPER',
    position_intent TEXT,
    instrument_type TEXT,
    expiry TEXT,
    strike REAL,
    option_type TEXT,
    lot_size INTEGER DEFAULT 1,
    turnover REAL DEFAULT 0,
    stt REAL DEFAULT 0,
    gst REAL DEFAULT 0,
    exchange_charges REAL DEFAULT 0,
    sebi_charges REAL DEFAULT 0,
    stamp_duty REAL DEFAULT 0,
    total_charges REAL DEFAULT 0,
    realized_gross_pnl REAL DEFAULT 0,
    realized_net_pnl REAL DEFAULT 0,
    premium_flow REAL DEFAULT 0,
    margin_impact REAL DEFAULT 0,
    executed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    user_key INTEGER NOT NULL DEFAULT 0,
    symbol TEXT NOT NULL,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    product TEXT NOT NULL,
    net_qty INTEGER DEFAULT 0,
    buy_qty INTEGER DEFAULT 0,
    buy_avg_price REAL DEFAULT 0,
    sell_qty INTEGER DEFAULT 0,
    sell_avg_price REAL DEFAULT 0,
    realised_pnl REAL DEFAULT 0,
    total_brokerage REAL DEFAULT 0,
    mode TEXT DEFAULT 'PAPER',
    exit_rules TEXT,
    underlying TEXT,
    instrument_type TEXT,
    expiry TEXT,
    option_type TEXT,
    strike REAL,
    lot_size INTEGER DEFAULT 1,
    gross_realised_pnl REAL DEFAULT 0,
    net_realised_pnl REAL DEFAULT 0,
    total_charges REAL DEFAULT 0,
    used_margin REAL DEFAULT 0,
    unreleased_premium_credit REAL DEFAULT 0,
    mtm_settled_pnl REAL DEFAULT 0,
    last_settlement_price REAL,
    last_mtm_date TEXT,
    status TEXT DEFAULT 'OPEN',
    closed_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(user_key, symbol)
  );

  CREATE TABLE IF NOT EXISTS wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    user_key INTEGER UNIQUE NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'INR',
    cash_balance REAL NOT NULL DEFAULT 0,
    blocked_margin REAL NOT NULL DEFAULT 0,
    unreleased_premium_credit REAL NOT NULL DEFAULT 0,
    realized_gross_pnl REAL NOT NULL DEFAULT 0,
    total_charges REAL NOT NULL DEFAULT 0,
    deposited_total REAL NOT NULL DEFAULT 0,
    withdrawn_total REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS wallet_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ledger_id TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    user_key INTEGER NOT NULL DEFAULT 0,
    wallet_id INTEGER,
    entry_type TEXT NOT NULL,
    amount REAL NOT NULL,
    cash_delta REAL NOT NULL DEFAULT 0,
    blocked_margin_delta REAL NOT NULL DEFAULT 0,
    unreleased_premium_delta REAL NOT NULL DEFAULT 0,
    balance_after REAL NOT NULL,
    blocked_margin_after REAL NOT NULL DEFAULT 0,
    reference_type TEXT NOT NULL,
    reference_id TEXT,
    symbol TEXT,
    idempotency_key TEXT UNIQUE,
    metadata TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS margin_risk_versions (
    version_id TEXT PRIMARY KEY,
    source_type TEXT NOT NULL,
    source_name TEXT,
    effective_date TEXT NOT NULL,
    checksum TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    metadata TEXT,
    loaded_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS margin_risk_parameters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version_id TEXT NOT NULL,
    underlying TEXT NOT NULL,
    instrument_type TEXT NOT NULL,
    price_scan_range_pct REAL NOT NULL,
    vol_scan_range_pct REAL NOT NULL DEFAULT 0.15,
    elm_rate_pct REAL NOT NULL,
    som_rate_pct REAL NOT NULL DEFAULT 0.03,
    calendar_spread_rate_pct REAL NOT NULL DEFAULT 0.0175,
    delivery_margin_pct REAL NOT NULL DEFAULT 0,
    additional_margin_pct REAL NOT NULL DEFAULT 0,
    risk_free_rate REAL NOT NULL DEFAULT 0.065,
    default_iv REAL NOT NULL DEFAULT 0.18,
    scan_scenarios_json TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(version_id, underlying, instrument_type)
  );

  CREATE TABLE IF NOT EXISTS margin_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_id TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    user_key INTEGER NOT NULL DEFAULT 0,
    trigger_type TEXT NOT NULL,
    reference_id TEXT,
    provider TEXT NOT NULL,
    source_version TEXT,
    span_margin REAL NOT NULL DEFAULT 0,
    elm_margin REAL NOT NULL DEFAULT 0,
    delivery_margin REAL NOT NULL DEFAULT 0,
    additional_margin REAL NOT NULL DEFAULT 0,
    crystallized_obligations REAL NOT NULL DEFAULT 0,
    spread_benefit REAL NOT NULL DEFAULT 0,
    total_required_margin REAL NOT NULL DEFAULT 0,
    portfolio_json TEXT,
    calculated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS charge_configurations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    config_key TEXT UNIQUE NOT NULL,
    effective_from TEXT NOT NULL,
    effective_to TEXT,
    exchange TEXT NOT NULL,
    instrument_category TEXT NOT NULL,
    side TEXT NOT NULL,
    brokerage_flat REAL NOT NULL DEFAULT 20,
    brokerage_pct REAL NOT NULL DEFAULT 0,
    stt_rate REAL NOT NULL DEFAULT 0,
    etc_rate REAL NOT NULL DEFAULT 0,
    sebi_rate REAL NOT NULL DEFAULT 0.000001,
    stamp_duty_rate REAL NOT NULL DEFAULT 0,
    gst_rate REAL NOT NULL DEFAULT 0.18,
    is_active INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_prices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exchange TEXT NOT NULL,
    token TEXT NOT NULL,
    symbol TEXT NOT NULL,
    ltp REAL,
    prev_settlement_price REAL,
    settlement_price REAL,
    spot_price REAL,
    iv REAL,
    price_date TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(exchange, token, price_date)
  );

  CREATE TABLE IF NOT EXISTS futures_mtm_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mtm_id TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    user_key INTEGER NOT NULL DEFAULT 0,
    symbol TEXT NOT NULL,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    mtm_date TEXT NOT NULL,
    net_qty INTEGER NOT NULL,
    prev_settlement_price REAL NOT NULL,
    current_settlement_price REAL NOT NULL,
    mtm_pnl REAL NOT NULL,
    ledger_id TEXT,
    idempotency_key TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settlement_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    settlement_id TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    user_key INTEGER NOT NULL DEFAULT 0,
    position_id INTEGER,
    symbol TEXT NOT NULL,
    token TEXT NOT NULL,
    exchange TEXT NOT NULL,
    instrument_type TEXT NOT NULL,
    settlement_type TEXT NOT NULL,
    expiry_date TEXT NOT NULL,
    spot_settlement_price REAL NOT NULL,
    strike REAL,
    option_type TEXT,
    net_qty INTEGER NOT NULL,
    intrinsic_value REAL NOT NULL DEFAULT 0,
    payoff REAL NOT NULL DEFAULT 0,
    realized_pnl REAL NOT NULL DEFAULT 0,
    charges REAL NOT NULL DEFAULT 0,
    net_cash_impact REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'SETTLED',
    idempotency_key TEXT UNIQUE NOT NULL,
    settled_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS delivery_obligations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    obligation_id TEXT UNIQUE NOT NULL,
    settlement_id TEXT NOT NULL,
    user_id INTEGER,
    user_key INTEGER NOT NULL DEFAULT 0,
    underlying TEXT NOT NULL,
    symbol TEXT NOT NULL,
    instrument_type TEXT NOT NULL,
    obligation_side TEXT NOT NULL,
    stock_qty INTEGER NOT NULL,
    settlement_price REAL NOT NULL,
    gross_consideration REAL NOT NULL,
    delivery_stt REAL NOT NULL DEFAULT 0,
    delivery_charges REAL NOT NULL DEFAULT 0,
    delivery_margin_blocked REAL NOT NULL DEFAULT 0,
    net_funds_obligation REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    settled_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Insert default settings if not already set
const insertSettingStmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
insertSettingStmt.run('mode', 'PAPER');
insertSettingStmt.run('slippage_pct', '0.05');
insertSettingStmt.run('brokerage_per_order', '20');
insertSettingStmt.run('paper_balance', '0');

// Initialize PostgreSQL schema if DATABASE_URL is configured
pgDb.initPgTables().catch((err) => {
  console.warn('[DB] PostgreSQL init notice:', err.message);
});

// Settings helpers
function getSetting(key, defaultValue = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : defaultValue;
}

function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
  pgDb.syncSettingToPg(key, value).catch(() => {});
}

function getAllSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const result = {};
  for (const r of rows) result[r.key] = r.value;
  return result;
}

// Instruments helpers
function upsertInstrument(inst) {
  const now = inst.updated_at || new Date().toISOString();
  const payload = {
    token: String(inst.token),
    exchange: inst.exchange || 'NFO',
    symbol: inst.symbol,
    underlying: inst.underlying || inst.name || '',
    instrument_type: inst.instrument_type || inst.instrumenttype || 'OPTIDX',
    option_type: inst.option_type || null,
    strike: inst.strike != null ? Number(inst.strike) : 0,
    expiry_date: inst.expiry_date || inst.expiry || null,
    lot_size: Number(inst.lot_size || inst.lot || 1),
    tick_size: Number(inst.tick_size || inst.tickSize || 0.05),
    settlement_type: inst.settlement_type || 'CASH',
    is_active: inst.is_active !== undefined ? (inst.is_active ? 1 : 0) : 1,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO instruments (
      token, exchange, symbol, underlying, instrument_type, option_type,
      strike, expiry_date, lot_size, tick_size, settlement_type, is_active, updated_at
    ) VALUES (
      @token, @exchange, @symbol, @underlying, @instrument_type, @option_type,
      @strike, @expiry_date, @lot_size, @tick_size, @settlement_type, @is_active, @updated_at
    )
    ON CONFLICT(exchange, token) DO UPDATE SET
      symbol = excluded.symbol,
      underlying = excluded.underlying,
      instrument_type = excluded.instrument_type,
      option_type = excluded.option_type,
      strike = excluded.strike,
      expiry_date = excluded.expiry_date,
      lot_size = excluded.lot_size,
      tick_size = excluded.tick_size,
      settlement_type = excluded.settlement_type,
      is_active = excluded.is_active,
      updated_at = excluded.updated_at
  `).run(payload);
  pgDb.syncInstrumentToPg(payload).catch(() => {});
  return payload;
}

function getInstrumentRecord(token, exchange = 'NFO') {
  return db.prepare('SELECT * FROM instruments WHERE token = ? AND exchange = ?').get(String(token), exchange)
    || db.prepare('SELECT * FROM instruments WHERE token = ?').get(String(token));
}

// Orders helpers
function insertOrder(order) {
  const stmt = db.prepare(`
    INSERT INTO orders (
      user_id, order_id, symbol, token, exchange, side, qty, order_type, price,
      product, status, filled_qty, avg_price, slippage, brokerage,
      source, mode, reject_reason, idempotency_key,
      position_intent, instrument_type, expiry, strike, option_type, lot_size,
      total_charges, charges_breakdown, blocked_margin, premium_amount, cancelled_at,
      created_at, updated_at
    ) VALUES (
      @user_id, @order_id, @symbol, @token, @exchange, @side, @qty, @order_type, @price,
      @product, @status, @filled_qty, @avg_price, @slippage, @brokerage,
      @source, @mode, @reject_reason, @idempotency_key,
      @position_intent, @instrument_type, @expiry, @strike, @option_type, @lot_size,
      @total_charges, @charges_breakdown, @blocked_margin, @premium_amount, @cancelled_at,
      @created_at, @updated_at
    )
  `);
  stmt.run({
    user_id: order.user_id || null,
    order_id: order.order_id,
    symbol: order.symbol,
    token: String(order.token),
    exchange: order.exchange,
    side: order.side,
    qty: order.qty,
    order_type: order.order_type,
    price: order.price,
    product: order.product,
    status: order.status,
    filled_qty: order.filled_qty || 0,
    avg_price: order.avg_price || 0,
    slippage: order.slippage || 0,
    brokerage: order.brokerage || 0,
    source: order.source || 'manual',
    mode: order.mode || 'PAPER',
    reject_reason: order.reject_reason || null,
    idempotency_key: order.idempotency_key || null,
    position_intent: order.position_intent || null,
    instrument_type: order.instrument_type || null,
    expiry: order.expiry || null,
    strike: order.strike != null ? order.strike : null,
    option_type: order.option_type || null,
    lot_size: order.lot_size || 1,
    total_charges: order.total_charges != null ? order.total_charges : (order.brokerage || 0),
    charges_breakdown: order.charges_breakdown
      ? (typeof order.charges_breakdown === 'string' ? order.charges_breakdown : JSON.stringify(order.charges_breakdown))
      : null,
    blocked_margin: order.blocked_margin || 0,
    premium_amount: order.premium_amount || 0,
    cancelled_at: order.cancelled_at || null,
    created_at: order.created_at,
    updated_at: order.updated_at,
  });

  const savedOrder = getOrder(order.order_id);
  pgDb.syncOrderToPg(savedOrder, order.user_id).catch((e) => console.error('[PG Order Sync Error]', e.message));
  return savedOrder;
}

function getOrder(orderId) {
  return db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId)
    || (!isNaN(Number(orderId)) ? db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId)) : null);
}

function getOrderByIdempotencyKey(idempotencyKey, userId = null) {
  if (!idempotencyKey) return null;
  if (userId) {
    return db.prepare('SELECT * FROM orders WHERE idempotency_key = ? AND (user_id = ? OR user_id IS NULL)').get(idempotencyKey, userId);
  }
  return db.prepare('SELECT * FROM orders WHERE idempotency_key = ? AND user_id IS NULL').get(idempotencyKey)
    || db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(idempotencyKey);
}

function getOrders({ limit = 100, offset = 0, userId = null } = {}) {
  if (userId) {
    return db.prepare('SELECT * FROM orders WHERE user_id = ? OR user_id IS NULL ORDER BY id DESC LIMIT ? OFFSET ?').all(userId, limit, offset);
  }
  return db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
}

function updateOrderStatus(orderId, { status, cancelled_at = null, reject_reason = null }) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE orders SET status = ?, cancelled_at = COALESCE(?, cancelled_at), reject_reason = COALESCE(?, reject_reason), updated_at = ?
    WHERE order_id = ?
  `).run(status, cancelled_at, reject_reason, now, orderId);
  const updated = getOrder(orderId);
  if (updated) {
    pgDb.syncOrderToPg(updated, updated.user_id).catch(() => {});
  }
  return updated;
}

function insertOrderEvent(ev) {
  const now = ev.created_at || new Date().toISOString();
  const payload = {
    event_id: ev.event_id || ('EVT-' + Date.now() + '-' + Math.floor(Math.random() * 100000)),
    order_id: ev.order_id,
    user_id: ev.user_id || null,
    event_type: ev.event_type,
    previous_status: ev.previous_status || null,
    new_status: ev.new_status || null,
    details: ev.details ? (typeof ev.details === 'string' ? ev.details : JSON.stringify(ev.details)) : null,
    created_at: now,
  };
  db.prepare(`
    INSERT INTO order_execution_events (event_id, order_id, user_id, event_type, previous_status, new_status, details, created_at)
    VALUES (@event_id, @order_id, @user_id, @event_type, @previous_status, @new_status, @details, @created_at)
  `).run(payload);
  pgDb.syncOrderEventToPg(payload).catch(() => {});
  return payload;
}

function getOrderEvents(orderId) {
  return db.prepare('SELECT * FROM order_execution_events WHERE order_id = ? ORDER BY id ASC').all(orderId);
}

// Trades helpers
function insertTrade(trade) {
  const stmt = db.prepare(`
    INSERT INTO trades (
      user_id, trade_id, order_id, symbol, token, exchange, side, qty,
      price, slippage, brokerage, mode,
      position_intent, instrument_type, expiry, strike, option_type, lot_size,
      turnover, stt, gst, exchange_charges, sebi_charges, stamp_duty, total_charges,
      realized_gross_pnl, realized_net_pnl, premium_flow, margin_impact,
      executed_at
    ) VALUES (
      @user_id, @trade_id, @order_id, @symbol, @token, @exchange, @side, @qty,
      @price, @slippage, @brokerage, @mode,
      @position_intent, @instrument_type, @expiry, @strike, @option_type, @lot_size,
      @turnover, @stt, @gst, @exchange_charges, @sebi_charges, @stamp_duty, @total_charges,
      @realized_gross_pnl, @realized_net_pnl, @premium_flow, @margin_impact,
      @executed_at
    )
  `);
  const payload = {
    user_id: trade.user_id || null,
    trade_id: trade.trade_id,
    order_id: trade.order_id,
    symbol: trade.symbol,
    token: String(trade.token),
    exchange: trade.exchange,
    side: trade.side,
    qty: trade.qty,
    price: trade.price,
    slippage: trade.slippage || 0,
    brokerage: trade.brokerage || 0,
    mode: trade.mode || 'PAPER',
    position_intent: trade.position_intent || null,
    instrument_type: trade.instrument_type || null,
    expiry: trade.expiry || null,
    strike: trade.strike != null ? trade.strike : null,
    option_type: trade.option_type || null,
    lot_size: trade.lot_size || 1,
    turnover: trade.turnover || 0,
    stt: trade.stt || 0,
    gst: trade.gst || 0,
    exchange_charges: trade.exchange_charges || 0,
    sebi_charges: trade.sebi_charges || 0,
    stamp_duty: trade.stamp_duty || 0,
    total_charges: trade.total_charges != null ? trade.total_charges : (trade.brokerage || 0),
    realized_gross_pnl: trade.realized_gross_pnl || 0,
    realized_net_pnl: trade.realized_net_pnl || 0,
    premium_flow: trade.premium_flow || 0,
    margin_impact: trade.margin_impact || 0,
    executed_at: trade.executed_at,
  };
  stmt.run(payload);
  pgDb.syncTradeToPg(payload, payload.user_id).catch((e) => console.error('[PG Trade Sync Error]', e.message));
  return payload;
}

function getTrades({ limit = 100, offset = 0, userId = null } = {}) {
  if (userId) {
    return db.prepare('SELECT * FROM trades WHERE user_id = ? OR user_id IS NULL ORDER BY id DESC LIMIT ? OFFSET ?').all(userId, limit, offset);
  }
  return db.prepare('SELECT * FROM trades ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
}

function getAllTrades({ userId = null } = {}) {
  if (userId) {
    return db.prepare('SELECT * FROM trades WHERE user_id = ? OR user_id IS NULL ORDER BY id DESC').all(userId);
  }
  return db.prepare('SELECT * FROM trades ORDER BY id DESC').all();
}

// Positions helpers (user_key scoped, preserving legacy user_id IS NULL lookup fallback)
function getPosition(symbol, userId = null) {
  const uk = userKeyOf(userId);
  const exact = db.prepare('SELECT * FROM positions WHERE user_key = ? AND symbol = ?').get(uk, symbol);
  if (exact) return exact;
  if (uk !== 0) {
    return db.prepare('SELECT * FROM positions WHERE user_key = 0 AND symbol = ?').get(symbol);
  }
  return db.prepare('SELECT * FROM positions WHERE symbol = ?').get(symbol);
}

function getPositionById(id) {
  return db.prepare('SELECT * FROM positions WHERE id = ?').get(id);
}

function getPositions({ userId = null } = {}) {
  if (userId) {
    return db.prepare('SELECT * FROM positions WHERE user_key = ? OR user_id = ? OR user_id IS NULL ORDER BY id DESC').all(userKeyOf(userId), userId);
  }
  return db.prepare('SELECT * FROM positions ORDER BY id DESC').all();
}

function savePosition(pos) {
  const uk = pos.user_key !== undefined ? Number(pos.user_key) : userKeyOf(pos.user_id);
  const existing = db.prepare('SELECT * FROM positions WHERE user_key = ? AND symbol = ?').get(uk, pos.symbol);
  const userId = pos.user_id !== undefined ? pos.user_id : (existing ? existing.user_id : (uk > 0 ? uk : null));
  const payload = {
    ...pos,
    user_id: userId,
    user_key: uk,
    buy_qty: pos.buy_qty || 0,
    buy_avg_price: pos.buy_avg_price || 0,
    sell_qty: pos.sell_qty || 0,
    sell_avg_price: pos.sell_avg_price || 0,
    realised_pnl: pos.realised_pnl || 0,
    total_brokerage: pos.total_brokerage || 0,
    mode: pos.mode || 'PAPER',
    exit_rules: pos.exit_rules ? (typeof pos.exit_rules === 'string' ? pos.exit_rules : JSON.stringify(pos.exit_rules)) : null,
    underlying: pos.underlying || (existing ? existing.underlying : null),
    instrument_type: pos.instrument_type || (existing ? existing.instrument_type : null),
    expiry: pos.expiry || (existing ? existing.expiry : null),
    option_type: pos.option_type !== undefined ? pos.option_type : (existing ? existing.option_type : null),
    strike: pos.strike !== undefined ? pos.strike : (existing ? existing.strike : null),
    lot_size: pos.lot_size || (existing ? existing.lot_size : 1),
    gross_realised_pnl: pos.gross_realised_pnl !== undefined ? pos.gross_realised_pnl : (pos.realised_pnl || 0),
    net_realised_pnl: pos.net_realised_pnl !== undefined ? pos.net_realised_pnl : ((pos.realised_pnl || 0) - (pos.total_charges ?? pos.total_brokerage ?? 0)),
    total_charges: pos.total_charges !== undefined ? pos.total_charges : (pos.total_brokerage || 0),
    used_margin: pos.used_margin || 0,
    unreleased_premium_credit: pos.unreleased_premium_credit || 0,
    mtm_settled_pnl: pos.mtm_settled_pnl || 0,
    last_settlement_price: pos.last_settlement_price !== undefined ? pos.last_settlement_price : (existing ? existing.last_settlement_price : null),
    last_mtm_date: pos.last_mtm_date || (existing ? existing.last_mtm_date : null),
    status: pos.status || (pos.net_qty === 0 ? 'CLOSED' : 'OPEN'),
    closed_at: pos.closed_at || (pos.net_qty === 0 ? (existing?.closed_at || pos.updated_at) : null),
  };

  if (existing) {
    db.prepare(`
      UPDATE positions SET
        user_id = @user_id,
        token = @token,
        exchange = @exchange,
        product = @product,
        net_qty = @net_qty,
        buy_qty = @buy_qty,
        buy_avg_price = @buy_avg_price,
        sell_qty = @sell_qty,
        sell_avg_price = @sell_avg_price,
        realised_pnl = @realised_pnl,
        total_brokerage = @total_brokerage,
        mode = @mode,
        exit_rules = @exit_rules,
        underlying = @underlying,
        instrument_type = @instrument_type,
        expiry = @expiry,
        option_type = @option_type,
        strike = @strike,
        lot_size = @lot_size,
        gross_realised_pnl = @gross_realised_pnl,
        net_realised_pnl = @net_realised_pnl,
        total_charges = @total_charges,
        used_margin = @used_margin,
        unreleased_premium_credit = @unreleased_premium_credit,
        mtm_settled_pnl = @mtm_settled_pnl,
        last_settlement_price = @last_settlement_price,
        last_mtm_date = @last_mtm_date,
        status = @status,
        closed_at = @closed_at,
        updated_at = @updated_at
      WHERE user_key = @user_key AND symbol = @symbol
    `).run(payload);
  } else {
    db.prepare(`
      INSERT INTO positions (
        user_id, user_key, symbol, token, exchange, product, net_qty, buy_qty, buy_avg_price,
        sell_qty, sell_avg_price, realised_pnl, total_brokerage, mode, exit_rules,
        underlying, instrument_type, expiry, option_type, strike, lot_size,
        gross_realised_pnl, net_realised_pnl, total_charges, used_margin,
        unreleased_premium_credit, mtm_settled_pnl, last_settlement_price, last_mtm_date,
        status, closed_at, updated_at
      ) VALUES (
        @user_id, @user_key, @symbol, @token, @exchange, @product, @net_qty, @buy_qty, @buy_avg_price,
        @sell_qty, @sell_avg_price, @realised_pnl, @total_brokerage, @mode, @exit_rules,
        @underlying, @instrument_type, @expiry, @option_type, @strike, @lot_size,
        @gross_realised_pnl, @net_realised_pnl, @total_charges, @used_margin,
        @unreleased_premium_credit, @mtm_settled_pnl, @last_settlement_price, @last_mtm_date,
        @status, @closed_at, @updated_at
      )
    `).run(payload);
  }

  const saved = db.prepare('SELECT * FROM positions WHERE user_key = ? AND symbol = ?').get(uk, pos.symbol);
  pgDb.syncPositionToPg(saved, payload.user_id).catch((e) => console.error('[PG Position Sync Error]', e.message));
  return saved;
}

// Wallets & Ledger helpers
function getWallet(userId = null) {
  const uk = userKeyOf(userId);
  return db.prepare('SELECT * FROM wallets WHERE user_key = ?').get(uk);
}

function saveWallet(wallet) {
  const uk = wallet.user_key !== undefined ? Number(wallet.user_key) : userKeyOf(wallet.user_id);
  const existing = db.prepare('SELECT * FROM wallets WHERE user_key = ?').get(uk);
  const now = wallet.updated_at || new Date().toISOString();
  const payload = {
    user_id: wallet.user_id || (uk > 0 ? uk : null),
    user_key: uk,
    currency: wallet.currency || 'INR',
    cash_balance: Number(wallet.cash_balance || 0),
    blocked_margin: Number(wallet.blocked_margin || 0),
    unreleased_premium_credit: Number(wallet.unreleased_premium_credit || 0),
    realized_gross_pnl: Number(wallet.realized_gross_pnl || 0),
    total_charges: Number(wallet.total_charges || 0),
    deposited_total: Number(wallet.deposited_total || 0),
    withdrawn_total: Number(wallet.withdrawn_total || 0),
    created_at: existing?.created_at || wallet.created_at || now,
    updated_at: now,
  };
  if (existing) {
    db.prepare(`
      UPDATE wallets SET
        user_id = COALESCE(@user_id, user_id),
        cash_balance = @cash_balance,
        blocked_margin = @blocked_margin,
        unreleased_premium_credit = @unreleased_premium_credit,
        realized_gross_pnl = @realized_gross_pnl,
        total_charges = @total_charges,
        deposited_total = @deposited_total,
        withdrawn_total = @withdrawn_total,
        updated_at = @updated_at
      WHERE user_key = @user_key
    `).run(payload);
  } else {
    db.prepare(`
      INSERT INTO wallets (
        user_id, user_key, currency, cash_balance, blocked_margin,
        unreleased_premium_credit, realized_gross_pnl, total_charges,
        deposited_total, withdrawn_total, created_at, updated_at
      ) VALUES (
        @user_id, @user_key, @currency, @cash_balance, @blocked_margin,
        @unreleased_premium_credit, @realized_gross_pnl, @total_charges,
        @deposited_total, @withdrawn_total, @created_at, @updated_at
      )
    `).run(payload);
  }
  const saved = db.prepare('SELECT * FROM wallets WHERE user_key = ?').get(uk);
  pgDb.syncWalletToPg(saved).catch(() => {});
  return saved;
}

function insertWalletLedger(entry) {
  if (entry.idempotency_key) {
    const existing = db.prepare('SELECT * FROM wallet_ledger WHERE idempotency_key = ?').get(entry.idempotency_key);
    if (existing) return existing;
  }
  const now = entry.created_at || new Date().toISOString();
  const payload = {
    ledger_id: entry.ledger_id || ('LDG-' + Date.now() + '-' + Math.floor(Math.random() * 1000000)),
    user_id: entry.user_id || null,
    user_key: entry.user_key !== undefined ? Number(entry.user_key) : userKeyOf(entry.user_id),
    wallet_id: entry.wallet_id || null,
    entry_type: entry.entry_type,
    amount: Number(entry.amount || 0),
    cash_delta: Number(entry.cash_delta || 0),
    blocked_margin_delta: Number(entry.blocked_margin_delta || 0),
    unreleased_premium_delta: Number(entry.unreleased_premium_delta || 0),
    balance_after: Number(entry.balance_after || 0),
    blocked_margin_after: Number(entry.blocked_margin_after || 0),
    reference_type: entry.reference_type || 'SYSTEM',
    reference_id: entry.reference_id || null,
    symbol: entry.symbol || null,
    idempotency_key: entry.idempotency_key || null,
    metadata: entry.metadata ? (typeof entry.metadata === 'string' ? entry.metadata : JSON.stringify(entry.metadata)) : null,
    created_at: now,
  };
  db.prepare(`
    INSERT INTO wallet_ledger (
      ledger_id, user_id, user_key, wallet_id, entry_type, amount,
      cash_delta, blocked_margin_delta, unreleased_premium_delta,
      balance_after, blocked_margin_after, reference_type, reference_id,
      symbol, idempotency_key, metadata, created_at
    ) VALUES (
      @ledger_id, @user_id, @user_key, @wallet_id, @entry_type, @amount,
      @cash_delta, @blocked_margin_delta, @unreleased_premium_delta,
      @balance_after, @blocked_margin_after, @reference_type, @reference_id,
      @symbol, @idempotency_key, @metadata, @created_at
    )
  `).run(payload);
  pgDb.syncWalletLedgerToPg(payload).catch(() => {});
  return payload;
}

function getWalletLedger({ userId = null, limit = 200, offset = 0 } = {}) {
  const uk = userKeyOf(userId);
  return db.prepare('SELECT * FROM wallet_ledger WHERE user_key = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(uk, limit, offset);
}

// Margin risk versions, parameters & snapshots
function saveRiskVersionAndParams(version, paramsList = []) {
  const now = version.loaded_at || new Date().toISOString();
  if (version.deactivateOthers !== false) {
    db.prepare('UPDATE margin_risk_versions SET is_active = 0').run();
  }
  const verPayload = {
    version_id: version.version_id,
    source_type: version.source_type || 'NSE_SPAN_XML',
    source_name: version.source_name || null,
    effective_date: version.effective_date || now.slice(0, 10),
    checksum: version.checksum || null,
    is_active: version.is_active !== undefined ? (version.is_active ? 1 : 0) : 1,
    metadata: version.metadata ? (typeof version.metadata === 'string' ? version.metadata : JSON.stringify(version.metadata)) : null,
    loaded_at: now,
  };
  db.prepare(`
    INSERT OR REPLACE INTO margin_risk_versions (
      version_id, source_type, source_name, effective_date, checksum, is_active, metadata, loaded_at
    ) VALUES (
      @version_id, @source_type, @source_name, @effective_date, @checksum, @is_active, @metadata, @loaded_at
    )
  `).run(verPayload);

  const insertParam = db.prepare(`
    INSERT OR REPLACE INTO margin_risk_parameters (
      version_id, underlying, instrument_type, price_scan_range_pct, vol_scan_range_pct,
      elm_rate_pct, som_rate_pct, calendar_spread_rate_pct, delivery_margin_pct,
      additional_margin_pct, risk_free_rate, default_iv, scan_scenarios_json, updated_at
    ) VALUES (
      @version_id, @underlying, @instrument_type, @price_scan_range_pct, @vol_scan_range_pct,
      @elm_rate_pct, @som_rate_pct, @calendar_spread_rate_pct, @delivery_margin_pct,
      @additional_margin_pct, @risk_free_rate, @default_iv, @scan_scenarios_json, @updated_at
    )
  `);

  const formattedParams = paramsList.map((p) => ({
    version_id: verPayload.version_id,
    underlying: String(p.underlying).toUpperCase(),
    instrument_type: String(p.instrument_type || 'ALL').toUpperCase(),
    price_scan_range_pct: Number(p.price_scan_range_pct),
    vol_scan_range_pct: Number(p.vol_scan_range_pct ?? 0.15),
    elm_rate_pct: Number(p.elm_rate_pct),
    som_rate_pct: Number(p.som_rate_pct ?? 0.03),
    calendar_spread_rate_pct: Number(p.calendar_spread_rate_pct ?? 0.0175),
    delivery_margin_pct: Number(p.delivery_margin_pct ?? 0),
    additional_margin_pct: Number(p.additional_margin_pct ?? 0),
    risk_free_rate: Number(p.risk_free_rate ?? 0.065),
    default_iv: Number(p.default_iv ?? 0.18),
    scan_scenarios_json: p.scan_scenarios_json ? (typeof p.scan_scenarios_json === 'string' ? p.scan_scenarios_json : JSON.stringify(p.scan_scenarios_json)) : null,
    updated_at: now,
  }));

  const tx = db.transaction((rows) => {
    for (const r of rows) insertParam.run(r);
  });
  tx(formattedParams);
  pgDb.syncMarginRiskVersionToPg(verPayload, formattedParams).catch(() => {});
  return { version: verPayload, count: formattedParams.length };
}

function getActiveRiskVersion() {
  return db.prepare('SELECT * FROM margin_risk_versions WHERE is_active = 1 ORDER BY loaded_at DESC LIMIT 1').get();
}

function getActiveRiskParam(underlying, instrumentType = 'ALL', versionId = null) {
  const u = String(underlying || '').toUpperCase();
  const instType = String(instrumentType || 'ALL').toUpperCase();
  const ver = versionId ? { version_id: versionId } : getActiveRiskVersion();
  if (!ver) return null;
  return db.prepare('SELECT * FROM margin_risk_parameters WHERE version_id = ? AND underlying = ? AND instrument_type = ?').get(ver.version_id, u, instType)
    || db.prepare("SELECT * FROM margin_risk_parameters WHERE version_id = ? AND underlying = ? AND instrument_type = 'ALL'").get(ver.version_id, u)
    || null;
}

function insertMarginSnapshot(snap) {
  const now = snap.calculated_at || new Date().toISOString();
  const payload = {
    snapshot_id: snap.snapshot_id || ('MSN-' + Date.now() + '-' + Math.floor(Math.random() * 100000)),
    user_id: snap.user_id || null,
    user_key: snap.user_key !== undefined ? Number(snap.user_key) : userKeyOf(snap.user_id),
    trigger_type: snap.trigger_type || 'ESTIMATE',
    reference_id: snap.reference_id || null,
    provider: snap.provider || 'UNKNOWN',
    source_version: snap.source_version || null,
    span_margin: Number(snap.span_margin || 0),
    elm_margin: Number(snap.elm_margin || 0),
    delivery_margin: Number(snap.delivery_margin || 0),
    additional_margin: Number(snap.additional_margin || 0),
    crystallized_obligations: Number(snap.crystallized_obligations || 0),
    spread_benefit: Number(snap.spread_benefit || 0),
    total_required_margin: Number(snap.total_required_margin || 0),
    portfolio_json: snap.portfolio_json ? (typeof snap.portfolio_json === 'string' ? snap.portfolio_json : JSON.stringify(snap.portfolio_json)) : null,
    calculated_at: now,
  };
  db.prepare(`
    INSERT INTO margin_snapshots (
      snapshot_id, user_id, user_key, trigger_type, reference_id, provider, source_version,
      span_margin, elm_margin, delivery_margin, additional_margin,
      crystallized_obligations, spread_benefit, total_required_margin, portfolio_json, calculated_at
    ) VALUES (
      @snapshot_id, @user_id, @user_key, @trigger_type, @reference_id, @provider, @source_version,
      @span_margin, @elm_margin, @delivery_margin, @additional_margin,
      @crystallized_obligations, @spread_benefit, @total_required_margin, @portfolio_json, @calculated_at
    )
  `).run(payload);
  pgDb.syncMarginSnapshotToPg(payload).catch(() => {});
  return payload;
}

// Charge configurations helpers
function upsertChargeConfig(cfg) {
  const now = cfg.updated_at || new Date().toISOString();
  const payload = {
    config_key: cfg.config_key,
    effective_from: cfg.effective_from,
    effective_to: cfg.effective_to || null,
    exchange: String(cfg.exchange || 'NFO').toUpperCase(),
    instrument_category: String(cfg.instrument_category).toUpperCase(),
    side: String(cfg.side).toUpperCase(),
    brokerage_flat: Number(cfg.brokerage_flat ?? 20),
    brokerage_pct: Number(cfg.brokerage_pct ?? 0),
    stt_rate: Number(cfg.stt_rate ?? 0),
    etc_rate: Number(cfg.etc_rate ?? 0),
    sebi_rate: Number(cfg.sebi_rate ?? 0.000001),
    stamp_duty_rate: Number(cfg.stamp_duty_rate ?? 0),
    gst_rate: Number(cfg.gst_rate ?? 0.18),
    is_active: cfg.is_active !== undefined ? (cfg.is_active ? 1 : 0) : 1,
    notes: cfg.notes || null,
    updated_at: now,
  };
  db.prepare(`
    INSERT OR REPLACE INTO charge_configurations (
      config_key, effective_from, effective_to, exchange, instrument_category, side,
      brokerage_flat, brokerage_pct, stt_rate, etc_rate, sebi_rate, stamp_duty_rate,
      gst_rate, is_active, notes, updated_at
    ) VALUES (
      @config_key, @effective_from, @effective_to, @exchange, @instrument_category, @side,
      @brokerage_flat, @brokerage_pct, @stt_rate, @etc_rate, @sebi_rate, @stamp_duty_rate,
      @gst_rate, @is_active, @notes, @updated_at
    )
  `).run(payload);
  pgDb.syncChargeConfigToPg(payload).catch(() => {});
  return payload;
}

function getEffectiveChargeConfig({ exchange = 'NFO', instrumentCategory, side, asOfDate = null }) {
  const dt = asOfDate || new Date().toISOString().slice(0, 10);
  const ex = String(exchange || 'NFO').toUpperCase();
  const cat = String(instrumentCategory).toUpperCase();
  const sd = String(side).toUpperCase();
  return db.prepare(`
    SELECT * FROM charge_configurations
    WHERE is_active = 1
      AND exchange = ?
      AND instrument_category = ?
      AND side = ?
      AND effective_from <= ?
      AND (effective_to IS NULL OR effective_to >= ?)
    ORDER BY effective_from DESC
    LIMIT 1
  `).get(ex, cat, sd, dt, dt);
}

// Market prices & settlement prices
function upsertMarketPrice(mp) {
  const now = mp.updated_at || new Date().toISOString();
  const priceDate = mp.price_date || now.slice(0, 10);
  const payload = {
    exchange: mp.exchange || 'NFO',
    token: String(mp.token),
    symbol: mp.symbol,
    ltp: mp.ltp != null ? Number(mp.ltp) : null,
    prev_settlement_price: mp.prev_settlement_price != null ? Number(mp.prev_settlement_price) : null,
    settlement_price: mp.settlement_price != null ? Number(mp.settlement_price) : null,
    spot_price: mp.spot_price != null ? Number(mp.spot_price) : null,
    iv: mp.iv != null ? Number(mp.iv) : null,
    price_date: priceDate,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO market_prices (
      exchange, token, symbol, ltp, prev_settlement_price, settlement_price,
      spot_price, iv, price_date, updated_at
    ) VALUES (
      @exchange, @token, @symbol, @ltp, @prev_settlement_price, @settlement_price,
      @spot_price, @iv, @price_date, @updated_at
    )
    ON CONFLICT(exchange, token, price_date) DO UPDATE SET
      ltp = COALESCE(excluded.ltp, ltp),
      prev_settlement_price = COALESCE(excluded.prev_settlement_price, prev_settlement_price),
      settlement_price = COALESCE(excluded.settlement_price, settlement_price),
      spot_price = COALESCE(excluded.spot_price, spot_price),
      iv = COALESCE(excluded.iv, iv),
      updated_at = excluded.updated_at
  `).run(payload);
  pgDb.syncMarketPriceToPg(payload).catch(() => {});
  return payload;
}

// Futures MTM & Expiry Settlement helpers
function getFuturesMtmByIdempotencyKey(idempotencyKey) {
  return db.prepare('SELECT * FROM futures_mtm_records WHERE idempotency_key = ?').get(idempotencyKey);
}

function insertFuturesMtm(rec) {
  const now = rec.created_at || new Date().toISOString();
  const payload = {
    mtm_id: rec.mtm_id || ('MTM-' + Date.now() + '-' + Math.floor(Math.random() * 100000)),
    user_id: rec.user_id || null,
    user_key: rec.user_key !== undefined ? Number(rec.user_key) : userKeyOf(rec.user_id),
    symbol: rec.symbol,
    token: String(rec.token),
    exchange: rec.exchange || 'NFO',
    mtm_date: rec.mtm_date,
    net_qty: Number(rec.net_qty),
    prev_settlement_price: Number(rec.prev_settlement_price),
    current_settlement_price: Number(rec.current_settlement_price),
    mtm_pnl: Number(rec.mtm_pnl),
    ledger_id: rec.ledger_id || null,
    idempotency_key: rec.idempotency_key,
    created_at: now,
  };
  db.prepare(`
    INSERT INTO futures_mtm_records (
      mtm_id, user_id, user_key, symbol, token, exchange, mtm_date,
      net_qty, prev_settlement_price, current_settlement_price, mtm_pnl,
      ledger_id, idempotency_key, created_at
    ) VALUES (
      @mtm_id, @user_id, @user_key, @symbol, @token, @exchange, @mtm_date,
      @net_qty, @prev_settlement_price, @current_settlement_price, @mtm_pnl,
      @ledger_id, @idempotency_key, @created_at
    )
  `).run(payload);
  pgDb.syncFuturesMtmToPg(payload).catch(() => {});
  return payload;
}

function getSettlementByIdempotencyKey(idempotencyKey) {
  return db.prepare('SELECT * FROM settlement_records WHERE idempotency_key = ?').get(idempotencyKey);
}

function insertSettlement(rec) {
  const now = rec.settled_at || new Date().toISOString();
  const payload = {
    settlement_id: rec.settlement_id || ('STL-' + Date.now() + '-' + Math.floor(Math.random() * 100000)),
    user_id: rec.user_id || null,
    user_key: rec.user_key !== undefined ? Number(rec.user_key) : userKeyOf(rec.user_id),
    position_id: rec.position_id || null,
    symbol: rec.symbol,
    token: String(rec.token),
    exchange: rec.exchange || 'NFO',
    instrument_type: rec.instrument_type,
    settlement_type: rec.settlement_type,
    expiry_date: rec.expiry_date,
    spot_settlement_price: Number(rec.spot_settlement_price),
    strike: rec.strike != null ? Number(rec.strike) : null,
    option_type: rec.option_type || null,
    net_qty: Number(rec.net_qty),
    intrinsic_value: Number(rec.intrinsic_value || 0),
    payoff: Number(rec.payoff || 0),
    realized_pnl: Number(rec.realized_pnl || 0),
    charges: Number(rec.charges || 0),
    net_cash_impact: Number(rec.net_cash_impact || 0),
    status: rec.status || 'SETTLED',
    idempotency_key: rec.idempotency_key,
    settled_at: now,
  };
  db.prepare(`
    INSERT INTO settlement_records (
      settlement_id, user_id, user_key, position_id, symbol, token, exchange,
      instrument_type, settlement_type, expiry_date, spot_settlement_price,
      strike, option_type, net_qty, intrinsic_value, payoff, realized_pnl,
      charges, net_cash_impact, status, idempotency_key, settled_at
    ) VALUES (
      @settlement_id, @user_id, @user_key, @position_id, @symbol, @token, @exchange,
      @instrument_type, @settlement_type, @expiry_date, @spot_settlement_price,
      @strike, @option_type, @net_qty, @intrinsic_value, @payoff, @realized_pnl,
      @charges, @net_cash_impact, @status, @idempotency_key, @settled_at
    )
  `).run(payload);
  pgDb.syncSettlementToPg(payload).catch(() => {});
  return payload;
}

function getSettlements({ userId = null, limit = 100 } = {}) {
  if (userId) {
    return db.prepare('SELECT * FROM settlement_records WHERE user_key = ? OR user_id = ? OR user_id IS NULL ORDER BY id DESC LIMIT ?').all(userKeyOf(userId), userId, limit);
  }
  return db.prepare('SELECT * FROM settlement_records ORDER BY id DESC LIMIT ?').all(limit);
}

function insertDeliveryObligation(ob) {
  const now = ob.settled_at || new Date().toISOString();
  const payload = {
    obligation_id: ob.obligation_id || ('DLV-' + Date.now() + '-' + Math.floor(Math.random() * 100000)),
    settlement_id: ob.settlement_id,
    user_id: ob.user_id || null,
    user_key: ob.user_key !== undefined ? Number(ob.user_key) : userKeyOf(ob.user_id),
    underlying: ob.underlying,
    symbol: ob.symbol,
    instrument_type: ob.instrument_type,
    obligation_side: ob.obligation_side,
    stock_qty: Number(ob.stock_qty),
    settlement_price: Number(ob.settlement_price),
    gross_consideration: Number(ob.gross_consideration),
    delivery_stt: Number(ob.delivery_stt || 0),
    delivery_charges: Number(ob.delivery_charges || 0),
    delivery_margin_blocked: Number(ob.delivery_margin_blocked || 0),
    net_funds_obligation: Number(ob.net_funds_obligation),
    status: ob.status || 'PENDING',
    settled_at: now,
  };
  db.prepare(`
    INSERT INTO delivery_obligations (
      obligation_id, settlement_id, user_id, user_key, underlying, symbol,
      instrument_type, obligation_side, stock_qty, settlement_price,
      gross_consideration, delivery_stt, delivery_charges, delivery_margin_blocked,
      net_funds_obligation, status, settled_at
    ) VALUES (
      @obligation_id, @settlement_id, @user_id, @user_key, @underlying, @symbol,
      @instrument_type, @obligation_side, @stock_qty, @settlement_price,
      @gross_consideration, @delivery_stt, @delivery_charges, @delivery_margin_blocked,
      @net_funds_obligation, @status, @settled_at
    )
  `).run(payload);
  pgDb.syncDeliveryObligationToPg(payload).catch(() => {});
  return payload;
}

function getDeliveryObligations({ userId = null, limit = 100 } = {}) {
  if (userId) {
    return db.prepare('SELECT * FROM delivery_obligations WHERE user_key = ? OR user_id = ? OR user_id IS NULL ORDER BY id DESC LIMIT ?').all(userKeyOf(userId), userId, limit);
  }
  return db.prepare('SELECT * FROM delivery_obligations ORDER BY id DESC LIMIT ?').all(limit);
}

function clearPortfolioData(userId = null) {
  const uk = userKeyOf(userId);
  db.transaction(() => {
    if (userId) {
      db.prepare('DELETE FROM orders WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM trades WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM positions WHERE user_key = ? OR user_id = ?').run(uk, userId);
      db.prepare('DELETE FROM wallet_ledger WHERE user_key = ?').run(uk);
      db.prepare('DELETE FROM wallets WHERE user_key = ?').run(uk);
      db.prepare('DELETE FROM margin_snapshots WHERE user_key = ?').run(uk);
      db.prepare('DELETE FROM futures_mtm_records WHERE user_key = ?').run(uk);
      db.prepare('DELETE FROM delivery_obligations WHERE user_key = ?').run(uk);
      db.prepare('DELETE FROM settlement_records WHERE user_key = ?').run(uk);
    } else {
      db.prepare('DELETE FROM order_execution_events').run();
      db.prepare('DELETE FROM orders').run();
      db.prepare('DELETE FROM trades').run();
      db.prepare('DELETE FROM positions').run();
      db.prepare('DELETE FROM wallet_ledger').run();
      db.prepare('DELETE FROM wallets').run();
      db.prepare('DELETE FROM margin_snapshots').run();
      db.prepare('DELETE FROM futures_mtm_records').run();
      db.prepare('DELETE FROM delivery_obligations').run();
      db.prepare('DELETE FROM settlement_records').run();
    }
  })();
  pgDb.clearPortfolioDataPg(userId).catch(() => {});
}

function transaction(fn) {
  return db.transaction(fn)();
}

function getUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function updateUserDepositedBalance(userId, amount) {
  const user = getUserById(userId);
  const current = user ? (parseFloat(user.deposited_balance) || 0) : 0;
  const updated = Math.round((current + amount) * 100) / 100;
  db.prepare('UPDATE users SET deposited_balance = ?, balance = ?, updated_at = ? WHERE id = ?').run(
    updated, updated, new Date().toISOString(), userId
  );
  return pgDb.updateUserDepositedBalance(userId, amount).catch((e) => {
    console.error('[PG update balance error]:', e.message);
  });
}

function setUserDepositedBalance(userId, balance) {
  db.prepare('UPDATE users SET deposited_balance = ?, balance = ?, updated_at = ? WHERE id = ?').run(
    balance, balance, new Date().toISOString(), userId
  );
  return pgDb.setUserDepositedBalance(userId, balance).catch((e) => {
    console.error('[PG set balance error]:', e.message);
  });
}

module.exports = {
  userKeyOf,
  getUserById,
  updateUserDepositedBalance,
  setUserDepositedBalance,
  db,
  pgDb,
  getSetting,
  setSetting,
  getAllSettings,
  clearPortfolioData,
  upsertInstrument,
  getInstrumentRecord,
  insertOrder,
  getOrder,
  getOrderByIdempotencyKey,
  getOrders,
  updateOrderStatus,
  insertOrderEvent,
  getOrderEvents,
  insertTrade,
  getTrades,
  getAllTrades,
  getPosition,
  getPositionById,
  getPositions,
  savePosition,
  getWallet,
  saveWallet,
  insertWalletLedger,
  getWalletLedger,
  saveRiskVersionAndParams,
  getActiveRiskVersion,
  getActiveRiskParam,
  insertMarginSnapshot,
  upsertChargeConfig,
  getEffectiveChargeConfig,
  upsertMarketPrice,
  getFuturesMtmByIdempotencyKey,
  insertFuturesMtm,
  getSettlementByIdempotencyKey,
  insertSettlement,
  getSettlements,
  insertDeliveryObligation,
  getDeliveryObligations,
  transaction,
};
