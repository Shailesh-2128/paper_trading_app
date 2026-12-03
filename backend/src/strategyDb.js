// Strategy, Trades, Legs, and Audit Data Store
// Connects with SQLite and maintains complete trade settings snapshot isolation.

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { getDefaultStrategySettings } = require('./strangleHelper');
const pgDb = require('./pgDb');

const { db } = require('./db');

// Initialize strategy tables
db.exec(`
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
    updated_at TEXT NOT NULL,
    FOREIGN KEY(strategy_id) REFERENCES strategies(id) ON DELETE SET NULL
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
    updated_at TEXT NOT NULL,
    FOREIGN KEY(trade_id) REFERENCES strategy_trades(trade_id) ON DELETE CASCADE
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
    created_at TEXT NOT NULL,
    FOREIGN KEY(trade_id) REFERENCES strategy_trades(trade_id) ON DELETE CASCADE
  );
`);

// Insert default BANKNIFTY Strangle Strategy if none exists
const existingCount = db.prepare('SELECT COUNT(*) as count FROM strategies').get().count;
if (existingCount === 0) {
  const defaults = getDefaultStrategySettings();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO strategies (
      name, instrument, enabled, entry_time, expiry_rule, strike_offset_steps,
      lots, order_type, limit_buffer_points, fill_timeout_seconds, run_once_per_day,
      exit_settings, backtest_completed, created_at, updated_at
    ) VALUES (
      'BANKNIFTY Strangle', 'BANKNIFTY', 0, @entry_time, @expiry_rule, @strike_offset_steps,
      @lots, @order_type, @limit_buffer_points, @fill_timeout_seconds, @run_once_per_day,
      @exit_settings, 0, @created_at, @updated_at
    )
  `).run({
    entry_time: defaults.entry_time,
    expiry_rule: defaults.expiry_rule,
    strike_offset_steps: defaults.strike_offset_steps,
    lots: defaults.lots,
    order_type: defaults.order_type,
    limit_buffer_points: defaults.limit_buffer_points,
    fill_timeout_seconds: defaults.fill_timeout_seconds,
    run_once_per_day: defaults.run_once_per_day ? 1 : 0,
    exit_settings: JSON.stringify(defaults.exit_settings),
    created_at: now,
    updated_at: now,
  });
}

// ---------------- STRATEGY METHODS ----------------

function getStrategies() {
  const rows = db.prepare('SELECT * FROM strategies ORDER BY id ASC').all();
  return rows.map(formatStrategyRow);
}

function getStrategyById(id) {
  const row = db.prepare('SELECT * FROM strategies WHERE id = ?').get(id);
  return row ? formatStrategyRow(row) : null;
}

function formatStrategyRow(row) {
  return {
    ...row,
    enabled: Boolean(row.enabled),
    run_once_per_day: Boolean(row.run_once_per_day),
    backtest_completed: Boolean(row.backtest_completed),
    exit_settings: typeof row.exit_settings === 'string' ? JSON.parse(row.exit_settings) : row.exit_settings,
  };
}

function updateStrategy(id, updates) {
  const strat = getStrategyById(id);
  if (!strat) throw new Error(`Strategy with id ${id} not found`);

  const now = new Date().toISOString();
  const merged = {
    ...strat,
    ...updates,
    updated_at: now,
  };

  if (updates.exit_settings) {
    merged.exit_settings = JSON.stringify(updates.exit_settings);
  } else if (typeof merged.exit_settings === 'object') {
    merged.exit_settings = JSON.stringify(merged.exit_settings);
  }

  db.prepare(`
    UPDATE strategies SET
      name = @name,
      instrument = @instrument,
      enabled = @enabled,
      entry_time = @entry_time,
      expiry_rule = @expiry_rule,
      strike_offset_steps = @strike_offset_steps,
      lots = @lots,
      order_type = @order_type,
      limit_buffer_points = @limit_buffer_points,
      fill_timeout_seconds = @fill_timeout_seconds,
      run_once_per_day = @run_once_per_day,
      last_run_date = @last_run_date,
      exit_settings = @exit_settings,
      backtest_completed = @backtest_completed,
      updated_at = @updated_at
    WHERE id = @id
  `).run({
    id,
    name: merged.name,
    instrument: merged.instrument,
    enabled: merged.enabled ? 1 : 0,
    entry_time: merged.entry_time,
    expiry_rule: merged.expiry_rule,
    strike_offset_steps: merged.strike_offset_steps,
    lots: merged.lots,
    order_type: merged.order_type,
    limit_buffer_points: merged.limit_buffer_points,
    fill_timeout_seconds: merged.fill_timeout_seconds,
    run_once_per_day: merged.run_once_per_day ? 1 : 0,
    last_run_date: merged.last_run_date || null,
    exit_settings: merged.exit_settings,
    backtest_completed: merged.backtest_completed ? 1 : 0,
    updated_at: now,
  });

  return getStrategyById(id);
}

// ---------------- STRATEGY TRADE METHODS ----------------

/**
 * Creates a trade from a strategy with snapshot exit settings.
 * Ensures strict separation between strategy default settings and trade settings.
 */
function createStrategyTrade({
  strategyId,
  instrument = 'BANKNIFTY',
  entrySpot,
  strikeStep = 100,
  mode = 'PAPER',
  legs = [],
  customExitSettings = null,
}) {
  const strat = strategyId ? getStrategyById(strategyId) : null;
  const defaults = strat ? strat.exit_settings : getDefaultStrategySettings().exit_settings;
  const snapshotSettings = customExitSettings || JSON.parse(JSON.stringify(defaults));

  const tradeId = `ST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const now = new Date().toISOString();

  return db.transaction(() => {
    db.prepare(`
      INSERT INTO strategy_trades (
        trade_id, strategy_id, instrument, entry_spot, strike_step, status,
        entry_time, exit_settings, gross_pnl, net_pnl, total_charges, mode,
        created_at, updated_at
      ) VALUES (
        @trade_id, @strategy_id, @instrument, @entry_spot, @strike_step, 'OPEN',
        @entry_time, @exit_settings, 0, 0, 0, @mode, @created_at, @updated_at
      )
    `).run({
      trade_id: tradeId,
      strategy_id: strategyId || null,
      instrument,
      entry_spot: entrySpot,
      strike_step: strikeStep,
      entry_time: now,
      exit_settings: JSON.stringify(snapshotSettings),
      mode,
      created_at: now,
      updated_at: now,
    });

    const insertLegStmt = db.prepare(`
      INSERT INTO strategy_trade_legs (
        trade_id, leg_type, symbol, token, exchange, strike, side, qty,
        entry_price, exit_price, ltp, bid, status, order_id, created_at, updated_at
      ) VALUES (
        @trade_id, @leg_type, @symbol, @token, @exchange, @strike, @side, @qty,
        @entry_price, NULL, @ltp, @bid, 'OPEN', @order_id, @created_at, @updated_at
      )
    `);

    for (const leg of legs) {
      insertLegStmt.run({
        trade_id: tradeId,
        leg_type: leg.leg_type,
        symbol: leg.symbol,
        token: String(leg.token),
        exchange: leg.exchange || 'NFO',
        strike: leg.strike,
        side: leg.side || 'BUY',
        qty: leg.qty,
        entry_price: leg.entry_price,
        ltp: leg.ltp || leg.entry_price,
        bid: leg.bid || leg.entry_price,
        order_id: leg.order_id || null,
        created_at: now,
        updated_at: now,
      });
    }

    const saved = getStrategyTradeById(tradeId);
    if (saved) {
      pgDb.syncStrategyTradeToPg(saved).catch(() => {});
      if (saved.legs) {
        saved.legs.forEach(l => pgDb.syncStrategyTradeLegToPg(l).catch(() => {}));
      }
    }
    return saved;
  })();
}

function getStrategyTradeById(tradeId) {
  const row = db.prepare('SELECT * FROM strategy_trades WHERE trade_id = ?').get(tradeId);
  if (!row) return null;

  const legs = db.prepare('SELECT * FROM strategy_trade_legs WHERE trade_id = ? ORDER BY id ASC').all(tradeId);
  return {
    ...row,
    exit_settings: typeof row.exit_settings === 'string' ? JSON.parse(row.exit_settings) : row.exit_settings,
    legs,
  };
}

function getStrategyTrades({ status = null, limit = 50 } = {}) {
  let query = 'SELECT * FROM strategy_trades';
  const params = [];
  if (status) {
    query += ' WHERE status = ?';
    params.push(status);
  }
  query += ' ORDER BY id DESC LIMIT ?';
  params.push(limit);

  const rows = db.prepare(query).all(...params);
  return rows.map((row) => {
    const legs = db.prepare('SELECT * FROM strategy_trade_legs WHERE trade_id = ? ORDER BY id ASC').all(row.trade_id);
    return {
      ...row,
      exit_settings: typeof row.exit_settings === 'string' ? JSON.parse(row.exit_settings) : row.exit_settings,
      legs,
    };
  });
}

/**
 * Updates an open trade's exit settings and records an audit log for each changed field.
 * Strict isolation: Does NOT change the parent strategy defaults!
 */
function updateTradeExitSettings({
  tradeId,
  newExitSettings,
  source = 'UI',
  mode = 'PAPER',
}) {
  const trade = getStrategyTradeById(tradeId);
  if (!trade) throw new Error(`Trade ${tradeId} not found`);
  if (trade.status !== 'OPEN' && trade.status !== 'PAUSED') {
    throw new Error(`Cannot update exit settings for trade with status: ${trade.status}`);
  }

  const oldSettings = trade.exit_settings;
  const mergedSettings = { ...oldSettings, ...newExitSettings };
  const now = new Date().toISOString();

  // Audit differences between old and new settings
  const auditEntries = [];

  function recordDiff(pathPrefix, oldVal, newVal) {
    if (typeof newVal === 'object' && newVal !== null && !Array.isArray(newVal)) {
      for (const k of Object.keys(newVal)) {
        recordDiff(pathPrefix ? `${pathPrefix}.${k}` : k, oldVal ? oldVal[k] : undefined, newVal[k]);
      }
    } else if (oldVal !== newVal) {
      auditEntries.push({
        trade_id: tradeId,
        time: now,
        field: pathPrefix,
        old_value: oldVal !== undefined ? String(oldVal) : null,
        new_value: newVal !== undefined ? String(newVal) : null,
        source,
        mode,
        created_at: now,
      });
    }
  }

  recordDiff('', oldSettings, newExitSettings);

  return db.transaction(() => {
    // 1. Update strategy trade exit settings
    db.prepare(`
      UPDATE strategy_trades SET
        exit_settings = @exit_settings,
        updated_at = @updated_at
      WHERE trade_id = @trade_id
    `).run({
      trade_id: tradeId,
      exit_settings: JSON.stringify(mergedSettings),
      updated_at: now,
    });

    // 2. Insert audit records
    const insertAuditStmt = db.prepare(`
      INSERT INTO strategy_trade_audits (
        trade_id, time, field, old_value, new_value, source, mode, created_at
      ) VALUES (
        @trade_id, @time, @field, @old_value, @new_value, @source, @mode, @created_at
      )
    `);

    for (const audit of auditEntries) {
      insertAuditStmt.run(audit);
    }

    return {
      trade: getStrategyTradeById(tradeId),
      audits: auditEntries,
    };
  })();
}

/**
 * Updates a leg's tick data (ltp, bid)
 */
function updateLegTicks(tradeId, legType, { ltp, bid }) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE strategy_trade_legs SET
      ltp = COALESCE(@ltp, ltp),
      bid = COALESCE(@bid, bid),
      updated_at = @updated_at
    WHERE trade_id = @trade_id AND leg_type = @leg_type
  `).run({
    trade_id: tradeId,
    leg_type: legType,
    ltp: ltp !== undefined ? ltp : null,
    bid: bid !== undefined ? bid : null,
    updated_at: now,
  });
}

/**
 * Updates runtime state for a trade (e.g. peak_profit, profit_locked, etc.) inside exit_settings
 */
function updateTradeRuntimeState(tradeId, stateUpdate) {
  const trade = getStrategyTradeById(tradeId);
  if (!trade) return null;
  const exitSettings = trade.exit_settings || {};
  exitSettings.state = { ...(exitSettings.state || {}), ...stateUpdate };
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE strategy_trades SET
      exit_settings = @exit_settings,
      updated_at = @updated_at
    WHERE trade_id = @trade_id
  `).run({
    trade_id: tradeId,
    exit_settings: JSON.stringify(exitSettings),
    updated_at: now,
  });
  return exitSettings.state;
}

/**
 * Sets or clears pause timer for auto TP/SL
 */
function setTradePause(tradeId, pauseUntil) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE strategy_trades SET
      status = CASE WHEN @pause_until IS NOT NULL THEN 'PAUSED' ELSE 'OPEN' END,
      pause_until = @pause_until,
      updated_at = @updated_at
    WHERE trade_id = @trade_id AND status != 'CLOSED'
  `).run({
    trade_id: tradeId,
    pause_until: pauseUntil,
    updated_at: now,
  });
  const updatedTrade = getStrategyTradeById(tradeId);
  if (updatedTrade) {
    pgDb.syncStrategyTradeToPg(updatedTrade).catch(() => {});
    const closedLeg = (updatedTrade.legs || []).find(l => l.leg_type === legType);
    if (closedLeg) pgDb.syncStrategyTradeLegToPg(closedLeg).catch(() => {});
  }
  return updatedTrade;
}

/**
 * Closes an individual leg of a strategy trade.
 * If all legs of the trade become CLOSED, the trade status is also set to CLOSED.
 */
function closeStrategyLeg(tradeId, legType, { exitPrice = null, exitOrderId = null, exitReason = null } = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE strategy_trade_legs SET
      status = 'CLOSED',
      exit_price = COALESCE(@exit_price, exit_price, ltp),
      exit_order_id = COALESCE(@exit_order_id, exit_order_id),
      updated_at = @updated_at
    WHERE trade_id = @trade_id AND leg_type = @leg_type AND status = 'OPEN'
  `).run({
    trade_id: tradeId,
    leg_type: legType,
    exit_price: exitPrice,
    exit_order_id: exitOrderId,
    updated_at: now,
  });

  // Check remaining open legs
  const remainingOpen = db.prepare('SELECT COUNT(*) as count FROM strategy_trade_legs WHERE trade_id = ? AND status = ?').get(tradeId, 'OPEN');
  if (remainingOpen.count === 0) {
    db.prepare(`
      UPDATE strategy_trades SET
        status = 'CLOSED',
        exit_reason = COALESCE(@exit_reason, exit_reason, 'LEG_EXITS'),
        exit_time = COALESCE(exit_time, @exit_time),
        updated_at = @updated_at
      WHERE trade_id = @trade_id AND status != 'CLOSED'
    `).run({
      trade_id: tradeId,
      exit_reason: exitReason,
      exit_time: now,
      updated_at: now,
    });
  }

  return getStrategyTradeById(tradeId);
}

/**
 * Updates trade PnL valuation
 */
function updateTradePnLValuation(tradeId, { grossPnl, netPnl, totalCharges }) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE strategy_trades SET
      gross_pnl = @gross_pnl,
      net_pnl = @net_pnl,
      total_charges = @total_charges,
      updated_at = @updated_at
    WHERE trade_id = @trade_id
  `).run({
    trade_id: tradeId,
    gross_pnl: grossPnl,
    net_pnl: netPnl,
    total_charges: totalCharges,
    updated_at: now,
  });
  const t = getStrategyTradeById(tradeId);
  if (t) pgDb.syncStrategyTradeToPg(t).catch(() => {});
}

/**
 * Closes an open trade with an exit reason
 */
function closeStrategyTrade(tradeId, { exitReason = 'MANUAL', exitTime = null } = {}) {
  const now = exitTime || new Date().toISOString();
  db.prepare(`
    UPDATE strategy_trades SET
      status = 'CLOSED',
      exit_reason = @exit_reason,
      exit_time = @exit_time,
      updated_at = @updated_at
    WHERE trade_id = @trade_id
  `).run({
    trade_id: tradeId,
    exit_reason: exitReason,
    exit_time: now,
    updated_at: now,
  });

  db.prepare(`
    UPDATE strategy_trade_legs SET
      status = 'CLOSED',
      updated_at = @updated_at
    WHERE trade_id = @trade_id AND status = 'OPEN'
  `).run({
    trade_id: tradeId,
    updated_at: now,
  });

  const closedTrade = getStrategyTradeById(tradeId);
  if (closedTrade) {
    pgDb.syncStrategyTradeToPg(closedTrade).catch(() => {});
    (closedTrade.legs || []).forEach(l => pgDb.syncStrategyTradeLegToPg(l).catch(() => {}));
  }
  return closedTrade;
}

/**
 * Fetches audit log for a trade
 */
function getTradeAudits(tradeId) {
  return db.prepare('SELECT * FROM strategy_trade_audits WHERE trade_id = ? ORDER BY id ASC').all(tradeId);
}

module.exports = {
  db,
  getStrategies,
  getStrategyById,
  updateStrategy,
  createStrategyTrade,
  getStrategyTradeById,
  getStrategyTrades,
  updateTradeExitSettings,
  updateLegTicks,
  updateTradePnLValuation,
  updateTradeRuntimeState,
  setTradePause,
  closeStrategyLeg,
  closeStrategyTrade,
  getTradeAudits,
};

