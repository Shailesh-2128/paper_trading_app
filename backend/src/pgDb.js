const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'banknifty-algo-secret-key-2026';
let pool = null;
let initPromise = null;

function getPool() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) return null;
    pool = new Pool({
      connectionString,
      ssl: connectionString.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
    });
  }
  return pool;
}

async function initPgTables() {
  const p = getPool();
  if (!p) {
    console.log('[PG] No DATABASE_URL provided, skipping PostgreSQL initialization.');
    return false;
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      await p.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        phone VARCHAR(50),
        role VARCHAR(50) DEFAULT 'trader',
        balance NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
        deposited_balance NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE users ADD COLUMN IF NOT EXISTS balance NUMERIC(15, 2) NOT NULL DEFAULT 0.00;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS deposited_balance NUMERIC(15, 2) NOT NULL DEFAULT 0.00;

      CREATE TABLE IF NOT EXISTS orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        order_id VARCHAR(100) UNIQUE NOT NULL,
        symbol VARCHAR(100) NOT NULL,
        token VARCHAR(50) NOT NULL,
        exchange VARCHAR(20) NOT NULL,
        side VARCHAR(10) NOT NULL,
        qty INTEGER NOT NULL,
        order_type VARCHAR(20) NOT NULL,
        price NUMERIC(15, 2),
        product VARCHAR(20) NOT NULL,
        status VARCHAR(20) NOT NULL,
        filled_qty INTEGER DEFAULT 0,
        avg_price NUMERIC(15, 2) DEFAULT 0,
        slippage NUMERIC(15, 2) DEFAULT 0,
        brokerage NUMERIC(15, 2) DEFAULT 0,
        source VARCHAR(50) DEFAULT 'manual',
        mode VARCHAR(20) DEFAULT 'PAPER',
        reject_reason TEXT,
        idempotency_key VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS trades (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        trade_id VARCHAR(100) UNIQUE NOT NULL,
        order_id VARCHAR(100) NOT NULL,
        symbol VARCHAR(100) NOT NULL,
        token VARCHAR(50) NOT NULL,
        exchange VARCHAR(20) NOT NULL,
        side VARCHAR(10) NOT NULL,
        qty INTEGER NOT NULL,
        price NUMERIC(15, 2) NOT NULL,
        slippage NUMERIC(15, 2) DEFAULT 0,
        brokerage NUMERIC(15, 2) DEFAULT 0,
        mode VARCHAR(20) DEFAULT 'PAPER',
        executed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS positions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        symbol VARCHAR(100) NOT NULL,
        token VARCHAR(50) NOT NULL,
        exchange VARCHAR(20) NOT NULL,
        product VARCHAR(20) NOT NULL,
        net_qty INTEGER DEFAULT 0,
        buy_qty INTEGER DEFAULT 0,
        buy_avg_price NUMERIC(15, 2) DEFAULT 0,
        sell_qty INTEGER DEFAULT 0,
        sell_avg_price NUMERIC(15, 2) DEFAULT 0,
        realised_pnl NUMERIC(15, 2) DEFAULT 0,
        total_brokerage NUMERIC(15, 2) DEFAULT 0,
        mode VARCHAR(20) DEFAULT 'PAPER',
        exit_rules TEXT,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT unique_pos_symbol UNIQUE(symbol)
      );

      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS strategies (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        instrument VARCHAR(50) NOT NULL DEFAULT 'BANKNIFTY',
        enabled INTEGER DEFAULT 0,
        entry_time VARCHAR(20) DEFAULT '09:30:00',
        expiry_rule VARCHAR(50) DEFAULT 'nearest',
        strike_offset_steps INTEGER DEFAULT 0,
        lots INTEGER DEFAULT 1,
        order_type VARCHAR(20) DEFAULT 'LIMIT',
        limit_buffer_points NUMERIC(10, 2) DEFAULT 2.0,
        fill_timeout_seconds INTEGER DEFAULT 15,
        run_once_per_day INTEGER DEFAULT 1,
        last_run_date VARCHAR(50),
        exit_settings TEXT NOT NULL,
        backtest_completed INTEGER DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS strategy_trades (
        id SERIAL PRIMARY KEY,
        trade_id VARCHAR(100) UNIQUE NOT NULL,
        strategy_id INTEGER REFERENCES strategies(id) ON DELETE SET NULL,
        instrument VARCHAR(50) NOT NULL,
        entry_spot NUMERIC(15, 2) NOT NULL,
        strike_step NUMERIC(15, 2) NOT NULL,
        status VARCHAR(20) DEFAULT 'OPEN',
        pause_until TIMESTAMP WITH TIME ZONE,
        entry_time TIMESTAMP WITH TIME ZONE NOT NULL,
        exit_time TIMESTAMP WITH TIME ZONE,
        exit_reason VARCHAR(50),
        exit_settings TEXT NOT NULL,
        gross_pnl NUMERIC(15, 2) DEFAULT 0,
        net_pnl NUMERIC(15, 2) DEFAULT 0,
        total_charges NUMERIC(15, 2) DEFAULT 0,
        mode VARCHAR(20) DEFAULT 'PAPER',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS strategy_trade_legs (
        id SERIAL PRIMARY KEY,
        trade_id VARCHAR(100) REFERENCES strategy_trades(trade_id) ON DELETE CASCADE,
        leg_type VARCHAR(10) NOT NULL,
        symbol VARCHAR(100) NOT NULL,
        token VARCHAR(50) NOT NULL,
        exchange VARCHAR(20) NOT NULL,
        strike NUMERIC(15, 2) NOT NULL,
        side VARCHAR(10) NOT NULL,
        qty INTEGER NOT NULL,
        entry_price NUMERIC(15, 2) NOT NULL,
        exit_price NUMERIC(15, 2),
        ltp NUMERIC(15, 2),
        bid NUMERIC(15, 2),
        status VARCHAR(20) DEFAULT 'OPEN',
        order_id VARCHAR(100),
        exit_order_id VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS strategy_trade_audits (
        id SERIAL PRIMARY KEY,
        trade_id VARCHAR(100) REFERENCES strategy_trades(trade_id) ON DELETE CASCADE,
        time TIMESTAMP WITH TIME ZONE NOT NULL,
        field VARCHAR(100) NOT NULL,
        old_value TEXT,
        new_value TEXT,
        source VARCHAR(20) DEFAULT 'UI',
        mode VARCHAR(20) DEFAULT 'PAPER',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS daily_pnl_records (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        date VARCHAR(20) UNIQUE NOT NULL,
        net_pnl NUMERIC(15, 2) NOT NULL DEFAULT 0,
        gross_pnl NUMERIC(15, 2) NOT NULL DEFAULT 0,
        charges NUMERIC(15, 2) NOT NULL DEFAULT 0,
        trades_count INTEGER NOT NULL DEFAULT 0,
        win_trades INTEGER NOT NULL DEFAULT 0,
        loss_trades INTEGER NOT NULL DEFAULT 0,
        win_rate NUMERIC(10, 2) NOT NULL DEFAULT 0,
        best_trade_pnl NUMERIC(15, 2),
        worst_trade_pnl NUMERIC(15, 2),
        notes TEXT,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS user_favourites (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        underlying_key VARCHAR(50) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS user_recent_searches (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        underlying_key VARCHAR(50) NOT NULL,
        searched_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

      const migrationPath = path.join(__dirname, 'migrations', '001_fno_engine_schema.sql');
      if (fs.existsSync(migrationPath)) {
        const migrationSql = fs.readFileSync(migrationPath, 'utf8');
        await p.query(migrationSql);
      }

      console.log('[PG] PostgreSQL schema initialized successfully.');
      return true;
    } catch (err) {
      initPromise = null;
      console.error('[PG] Schema initialization error:', err.message);
      return false;
    }
  })();

  return initPromise;
}

// User Authentication Helpers
async function createUser({ name, email, password, phone = null }) {
  const p = getPool();
  if (!p) throw new Error('PostgreSQL database not connected');

  const normalizedEmail = email.trim().toLowerCase();
  const existing = await p.query('SELECT id FROM users WHERE email = $1', [normalizedEmail]);
  if (existing.rows.length > 0) {
    const err = new Error('An account with this email already exists.');
    err.code = 'EMAIL_EXISTS';
    throw err;
  }

  const salt = await bcrypt.genSalt(10);
  const passwordHash = await bcrypt.hash(password, salt);

  const res = await p.query(
    `INSERT INTO users (name, email, password_hash, phone, balance, deposited_balance)
     VALUES ($1, $2, $3, $4, 0.00, 0.00)
     RETURNING id, name, email, phone, role, balance, deposited_balance, created_at`,
    [name.trim(), normalizedEmail, passwordHash, phone ? phone.trim() : null]
  );
  const user = res.rows[0];
  const now = user.created_at ? new Date(user.created_at).toISOString() : new Date().toISOString();
  try {
    const dbModule = require('./db');
    if (dbModule && dbModule.db) {
      dbModule.db.prepare(`
        INSERT OR REPLACE INTO users (id, name, email, phone, role, password_hash, deposited_balance, balance, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        user.id,
        user.name,
        user.email,
        user.phone,
        user.role || 'trader',
        passwordHash,
        0,
        0,
        now,
        now
      );
    }
  } catch (err) {
    console.error('[DB Insert User Error]:', err.message);
  }
  return user;
}

async function findUserByEmail(email) {
  const p = getPool();
  if (!p) return null;
  const normalizedEmail = email.trim().toLowerCase();
  const res = await p.query('SELECT * FROM users WHERE email = $1', [normalizedEmail]);
  return res.rows[0] || null;
}

async function findUserById(id) {
  const p = getPool();
  if (!p) return null;
  const res = await p.query('SELECT id, name, email, phone, role, balance, deposited_balance, created_at FROM users WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function verifyPassword(plainPassword, passwordHash) {
  return bcrypt.compare(plainPassword, passwordHash);
}

function generateToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, role: user.role },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (_) {
    return null;
  }
}

// Orders, Trades, Positions & F&O Engine Async Sync Helpers
async function resolveValidUserId(p, uid) {
  if (!uid) return null;
  try {
    const uCheck = await p.query('SELECT id FROM users WHERE id = $1', [uid]);
    return uCheck.rows.length > 0 ? uid : null;
  } catch (_) {
    return null;
  }
}

async function syncOrderToPg(order, userId = null) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, userId || order.user_id);
    await p.query(
      `INSERT INTO orders (
        user_id, order_id, symbol, token, exchange, side, qty, order_type, price,
        product, status, filled_qty, avg_price, slippage, brokerage,
        source, mode, reject_reason, idempotency_key,
        position_intent, instrument_type, expiry, strike, option_type, lot_size,
        total_charges, charges_breakdown, blocked_margin, premium_amount, cancelled_at,
        created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
      ON CONFLICT (order_id) DO UPDATE SET
        user_id = COALESCE(EXCLUDED.user_id, orders.user_id),
        status = EXCLUDED.status,
        filled_qty = EXCLUDED.filled_qty,
        avg_price = EXCLUDED.avg_price,
        total_charges = EXCLUDED.total_charges,
        charges_breakdown = EXCLUDED.charges_breakdown,
        cancelled_at = COALESCE(EXCLUDED.cancelled_at, orders.cancelled_at),
        reject_reason = COALESCE(EXCLUDED.reject_reason, orders.reject_reason),
        updated_at = EXCLUDED.updated_at`,
      [
        validUserId,
        order.order_id,
        order.symbol,
        String(order.token),
        order.exchange,
        order.side,
        order.qty,
        order.order_type,
        order.price,
        order.product,
        order.status,
        order.filled_qty || 0,
        order.avg_price || 0,
        order.slippage || 0,
        order.brokerage || 0,
        order.source || 'manual',
        order.mode || 'PAPER',
        order.reject_reason || null,
        order.idempotency_key || null,
        order.position_intent || null,
        order.instrument_type || null,
        order.expiry || null,
        order.strike != null ? order.strike : null,
        order.option_type || null,
        order.lot_size || 1,
        order.total_charges != null ? order.total_charges : (order.brokerage || 0),
        order.charges_breakdown ? (typeof order.charges_breakdown === 'string' ? order.charges_breakdown : JSON.stringify(order.charges_breakdown)) : null,
        order.blocked_margin || 0,
        order.premium_amount || 0,
        order.cancelled_at || null,
        order.created_at || new Date().toISOString(),
        order.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing order to PostgreSQL:', err.message);
  }
}

async function syncOrderEventToPg(ev) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, ev.user_id);
    await p.query(
      `INSERT INTO order_execution_events (
        event_id, order_id, user_id, event_type, previous_status, new_status, details, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (event_id) DO NOTHING`,
      [ev.event_id, ev.order_id, validUserId, ev.event_type, ev.previous_status || null, ev.new_status || null, ev.details || null, ev.created_at || new Date().toISOString()]
    );
  } catch (err) {
    console.error('[PG] Error syncing order event:', err.message);
  }
}

async function syncTradeToPg(trade, userId = null) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, userId || trade.user_id);
    await p.query(
      `INSERT INTO trades (
        user_id, trade_id, order_id, symbol, token, exchange, side, qty,
        price, slippage, brokerage, mode,
        position_intent, instrument_type, expiry, strike, option_type, lot_size,
        turnover, stt, gst, exchange_charges, sebi_charges, stamp_duty, total_charges,
        realized_gross_pnl, realized_net_pnl, premium_flow, margin_impact, executed_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
      ON CONFLICT (trade_id) DO NOTHING`,
      [
        validUserId,
        trade.trade_id,
        trade.order_id,
        trade.symbol,
        String(trade.token),
        trade.exchange,
        trade.side,
        trade.qty,
        trade.price,
        trade.slippage || 0,
        trade.brokerage || 0,
        trade.mode || 'PAPER',
        trade.position_intent || null,
        trade.instrument_type || null,
        trade.expiry || null,
        trade.strike != null ? trade.strike : null,
        trade.option_type || null,
        trade.lot_size || 1,
        trade.turnover || 0,
        trade.stt || 0,
        trade.gst || 0,
        trade.exchange_charges || 0,
        trade.sebi_charges || 0,
        trade.stamp_duty || 0,
        trade.total_charges != null ? trade.total_charges : (trade.brokerage || 0),
        trade.realized_gross_pnl || 0,
        trade.realized_net_pnl || 0,
        trade.premium_flow || 0,
        trade.margin_impact || 0,
        trade.executed_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing trade to PostgreSQL:', err.message);
  }
}

async function syncPositionToPg(pos, userId = null) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, userId || pos.user_id);
    const uk = pos.user_key !== undefined ? Number(pos.user_key) : (validUserId ? Number(validUserId) : 0);
    await p.query(
      `INSERT INTO positions (
        user_id, user_key, symbol, token, exchange, product, net_qty, buy_qty, buy_avg_price,
        sell_qty, sell_avg_price, realised_pnl, total_brokerage, mode, exit_rules,
        underlying, instrument_type, expiry, option_type, strike, lot_size,
        gross_realised_pnl, net_realised_pnl, total_charges, used_margin,
        unreleased_premium_credit, mtm_settled_pnl, last_settlement_price, last_mtm_date,
        status, closed_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
      ON CONFLICT (user_key, symbol) DO UPDATE SET
        user_id = COALESCE(EXCLUDED.user_id, positions.user_id),
        token = EXCLUDED.token,
        exchange = EXCLUDED.exchange,
        product = EXCLUDED.product,
        net_qty = EXCLUDED.net_qty,
        buy_qty = EXCLUDED.buy_qty,
        buy_avg_price = EXCLUDED.buy_avg_price,
        sell_qty = EXCLUDED.sell_qty,
        sell_avg_price = EXCLUDED.sell_avg_price,
        realised_pnl = EXCLUDED.realised_pnl,
        total_brokerage = EXCLUDED.total_brokerage,
        mode = EXCLUDED.mode,
        exit_rules = EXCLUDED.exit_rules,
        underlying = EXCLUDED.underlying,
        instrument_type = EXCLUDED.instrument_type,
        expiry = EXCLUDED.expiry,
        option_type = EXCLUDED.option_type,
        strike = EXCLUDED.strike,
        lot_size = EXCLUDED.lot_size,
        gross_realised_pnl = EXCLUDED.gross_realised_pnl,
        net_realised_pnl = EXCLUDED.net_realised_pnl,
        total_charges = EXCLUDED.total_charges,
        used_margin = EXCLUDED.used_margin,
        unreleased_premium_credit = EXCLUDED.unreleased_premium_credit,
        mtm_settled_pnl = EXCLUDED.mtm_settled_pnl,
        last_settlement_price = EXCLUDED.last_settlement_price,
        last_mtm_date = EXCLUDED.last_mtm_date,
        status = EXCLUDED.status,
        closed_at = EXCLUDED.closed_at,
        updated_at = EXCLUDED.updated_at`,
      [
        validUserId,
        uk,
        pos.symbol,
        String(pos.token),
        pos.exchange,
        pos.product,
        pos.net_qty,
        pos.buy_qty || 0,
        pos.buy_avg_price || 0,
        pos.sell_qty || 0,
        pos.sell_avg_price || 0,
        pos.realised_pnl || 0,
        pos.total_brokerage || 0,
        pos.mode || 'PAPER',
        pos.exit_rules ? (typeof pos.exit_rules === 'string' ? pos.exit_rules : JSON.stringify(pos.exit_rules)) : null,
        pos.underlying || null,
        pos.instrument_type || null,
        pos.expiry || null,
        pos.option_type || null,
        pos.strike != null ? pos.strike : null,
        pos.lot_size || 1,
        pos.gross_realised_pnl != null ? pos.gross_realised_pnl : (pos.realised_pnl || 0),
        pos.net_realised_pnl != null ? pos.net_realised_pnl : 0,
        pos.total_charges != null ? pos.total_charges : (pos.total_brokerage || 0),
        pos.used_margin || 0,
        pos.unreleased_premium_credit || 0,
        pos.mtm_settled_pnl || 0,
        pos.last_settlement_price != null ? pos.last_settlement_price : null,
        pos.last_mtm_date || null,
        pos.status || (pos.net_qty === 0 ? 'CLOSED' : 'OPEN'),
        pos.closed_at || null,
        pos.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing position to PostgreSQL:', err.message);
  }
}

async function syncWalletToPg(wallet) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, wallet.user_id);
    const uk = wallet.user_key !== undefined ? Number(wallet.user_key) : (validUserId ? Number(validUserId) : 0);
    await p.query(
      `INSERT INTO wallets (
        user_id, user_key, currency, cash_balance, blocked_margin, unreleased_premium_credit,
        realized_gross_pnl, total_charges, deposited_total, withdrawn_total, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (user_key) DO UPDATE SET
        user_id = COALESCE(EXCLUDED.user_id, wallets.user_id),
        cash_balance = EXCLUDED.cash_balance,
        blocked_margin = EXCLUDED.blocked_margin,
        unreleased_premium_credit = EXCLUDED.unreleased_premium_credit,
        realized_gross_pnl = EXCLUDED.realized_gross_pnl,
        total_charges = EXCLUDED.total_charges,
        deposited_total = EXCLUDED.deposited_total,
        withdrawn_total = EXCLUDED.withdrawn_total,
        updated_at = EXCLUDED.updated_at`,
      [
        validUserId,
        uk,
        wallet.currency || 'INR',
        wallet.cash_balance || 0,
        wallet.blocked_margin || 0,
        wallet.unreleased_premium_credit || 0,
        wallet.realized_gross_pnl || 0,
        wallet.total_charges || 0,
        wallet.deposited_total || 0,
        wallet.withdrawn_total || 0,
        wallet.created_at || new Date().toISOString(),
        wallet.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing wallet to PostgreSQL:', err.message);
  }
}

async function syncWalletLedgerToPg(entry) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, entry.user_id);
    const uk = entry.user_key !== undefined ? Number(entry.user_key) : (validUserId ? Number(validUserId) : 0);
    await p.query(
      `INSERT INTO wallet_ledger (
        ledger_id, user_id, user_key, wallet_id, entry_type, amount,
        cash_delta, blocked_margin_delta, unreleased_premium_delta,
        balance_after, blocked_margin_after, reference_type, reference_id,
        symbol, idempotency_key, metadata, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT (ledger_id) DO NOTHING`,
      [
        entry.ledger_id,
        validUserId,
        uk,
        null,
        entry.entry_type,
        entry.amount || 0,
        entry.cash_delta || 0,
        entry.blocked_margin_delta || 0,
        entry.unreleased_premium_delta || 0,
        entry.balance_after || 0,
        entry.blocked_margin_after || 0,
        entry.reference_type || 'SYSTEM',
        entry.reference_id || null,
        entry.symbol || null,
        entry.idempotency_key || null,
        entry.metadata || null,
        entry.created_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing wallet ledger:', err.message);
  }
}

async function syncInstrumentToPg(inst) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO instruments (
        token, exchange, symbol, underlying, instrument_type, option_type,
        strike, expiry_date, lot_size, tick_size, settlement_type, is_active, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (exchange, token) DO UPDATE SET
        symbol = EXCLUDED.symbol,
        underlying = EXCLUDED.underlying,
        instrument_type = EXCLUDED.instrument_type,
        option_type = EXCLUDED.option_type,
        strike = EXCLUDED.strike,
        expiry_date = EXCLUDED.expiry_date,
        lot_size = EXCLUDED.lot_size,
        tick_size = EXCLUDED.tick_size,
        settlement_type = EXCLUDED.settlement_type,
        is_active = EXCLUDED.is_active,
        updated_at = EXCLUDED.updated_at`,
      [
        String(inst.token), inst.exchange, inst.symbol, inst.underlying, inst.instrument_type,
        inst.option_type || null, inst.strike || 0, inst.expiry_date || null, inst.lot_size || 1,
        inst.tick_size || 0.05, inst.settlement_type || 'CASH', inst.is_active ? 1 : 0,
        inst.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing instrument:', err.message);
  }
}

async function syncMarginRiskVersionToPg(ver, paramsList = []) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO margin_risk_versions (
        version_id, source_type, source_name, effective_date, checksum, is_active, metadata, loaded_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (version_id) DO UPDATE SET is_active = EXCLUDED.is_active, loaded_at = EXCLUDED.loaded_at`,
      [ver.version_id, ver.source_type, ver.source_name || null, ver.effective_date, ver.checksum || null, ver.is_active ? 1 : 0, ver.metadata || null, ver.loaded_at]
    );
    for (const r of paramsList) {
      await p.query(
        `INSERT INTO margin_risk_parameters (
          version_id, underlying, instrument_type, price_scan_range_pct, vol_scan_range_pct,
          elm_rate_pct, som_rate_pct, calendar_spread_rate_pct, delivery_margin_pct,
          additional_margin_pct, risk_free_rate, default_iv, scan_scenarios_json, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (version_id, underlying, instrument_type) DO UPDATE SET
          price_scan_range_pct = EXCLUDED.price_scan_range_pct,
          elm_rate_pct = EXCLUDED.elm_rate_pct,
          updated_at = EXCLUDED.updated_at`,
        [
          r.version_id, r.underlying, r.instrument_type, r.price_scan_range_pct, r.vol_scan_range_pct,
          r.elm_rate_pct, r.som_rate_pct, r.calendar_spread_rate_pct, r.delivery_margin_pct,
          r.additional_margin_pct, r.risk_free_rate, r.default_iv, r.scan_scenarios_json || null, r.updated_at,
        ]
      );
    }
  } catch (err) {
    console.error('[PG] Error syncing risk version:', err.message);
  }
}

async function syncMarginSnapshotToPg(snap) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, snap.user_id);
    await p.query(
      `INSERT INTO margin_snapshots (
        snapshot_id, user_id, user_key, trigger_type, reference_id, provider, source_version,
        span_margin, elm_margin, delivery_margin, additional_margin,
        crystallized_obligations, spread_benefit, total_required_margin, portfolio_json, calculated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (snapshot_id) DO NOTHING`,
      [
        snap.snapshot_id, validUserId, snap.user_key || 0, snap.trigger_type, snap.reference_id || null,
        snap.provider, snap.source_version || null, snap.span_margin || 0, snap.elm_margin || 0,
        snap.delivery_margin || 0, snap.additional_margin || 0, snap.crystallized_obligations || 0,
        snap.spread_benefit || 0, snap.total_required_margin || 0, snap.portfolio_json || null, snap.calculated_at,
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing margin snapshot:', err.message);
  }
}

async function syncChargeConfigToPg(cfg) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO charge_configurations (
        config_key, effective_from, effective_to, exchange, instrument_category, side,
        brokerage_flat, brokerage_pct, stt_rate, etc_rate, sebi_rate, stamp_duty_rate,
        gst_rate, is_active, notes, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (config_key) DO UPDATE SET
        stt_rate = EXCLUDED.stt_rate, etc_rate = EXCLUDED.etc_rate, sebi_rate = EXCLUDED.sebi_rate,
        stamp_duty_rate = EXCLUDED.stamp_duty_rate, gst_rate = EXCLUDED.gst_rate, updated_at = EXCLUDED.updated_at`,
      [
        cfg.config_key, cfg.effective_from, cfg.effective_to || null, cfg.exchange, cfg.instrument_category,
        cfg.side, cfg.brokerage_flat, cfg.brokerage_pct, cfg.stt_rate, cfg.etc_rate, cfg.sebi_rate,
        cfg.stamp_duty_rate, cfg.gst_rate, cfg.is_active ? 1 : 0, cfg.notes || null, cfg.updated_at,
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing charge config:', err.message);
  }
}

async function syncMarketPriceToPg(mp) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO market_prices (
        exchange, token, symbol, ltp, prev_settlement_price, settlement_price, spot_price, iv, price_date, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (exchange, token, price_date) DO UPDATE SET
        ltp = COALESCE(EXCLUDED.ltp, market_prices.ltp),
        prev_settlement_price = COALESCE(EXCLUDED.prev_settlement_price, market_prices.prev_settlement_price),
        settlement_price = COALESCE(EXCLUDED.settlement_price, market_prices.settlement_price),
        spot_price = COALESCE(EXCLUDED.spot_price, market_prices.spot_price),
        iv = COALESCE(EXCLUDED.iv, market_prices.iv),
        updated_at = EXCLUDED.updated_at`,
      [mp.exchange, String(mp.token), mp.symbol, mp.ltp, mp.prev_settlement_price, mp.settlement_price, mp.spot_price, mp.iv, mp.price_date, mp.updated_at]
    );
  } catch (err) {
    console.error('[PG] Error syncing market price:', err.message);
  }
}

async function syncFuturesMtmToPg(rec) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, rec.user_id);
    await p.query(
      `INSERT INTO futures_mtm_records (
        mtm_id, user_id, user_key, symbol, token, exchange, mtm_date,
        net_qty, prev_settlement_price, current_settlement_price, mtm_pnl,
        ledger_id, idempotency_key, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [rec.mtm_id, validUserId, rec.user_key || 0, rec.symbol, String(rec.token), rec.exchange, rec.mtm_date, rec.net_qty, rec.prev_settlement_price, rec.current_settlement_price, rec.mtm_pnl, rec.ledger_id || null, rec.idempotency_key, rec.created_at]
    );
  } catch (err) {
    console.error('[PG] Error syncing futures MTM:', err.message);
  }
}

async function syncSettlementToPg(rec) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, rec.user_id);
    await p.query(
      `INSERT INTO settlement_records (
        settlement_id, user_id, user_key, position_id, symbol, token, exchange,
        instrument_type, settlement_type, expiry_date, spot_settlement_price,
        strike, option_type, net_qty, intrinsic_value, payoff, realized_pnl,
        charges, net_cash_impact, status, idempotency_key, settled_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        rec.settlement_id, validUserId, rec.user_key || 0, rec.position_id || null, rec.symbol, String(rec.token),
        rec.exchange, rec.instrument_type, rec.settlement_type, rec.expiry_date, rec.spot_settlement_price,
        rec.strike, rec.option_type || null, rec.net_qty, rec.intrinsic_value, rec.payoff, rec.realized_pnl,
        rec.charges, rec.net_cash_impact, rec.status, rec.idempotency_key, rec.settled_at,
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing settlement:', err.message);
  }
}

async function syncDeliveryObligationToPg(ob) {
  const p = getPool();
  if (!p) return;
  try {
    const validUserId = await resolveValidUserId(p, ob.user_id);
    await p.query(
      `INSERT INTO delivery_obligations (
        obligation_id, settlement_id, user_id, user_key, underlying, symbol,
        instrument_type, obligation_side, stock_qty, settlement_price,
        gross_consideration, delivery_stt, delivery_charges, delivery_margin_blocked,
        net_funds_obligation, status, settled_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT (obligation_id) DO NOTHING`,
      [
        ob.obligation_id, ob.settlement_id, validUserId, ob.user_key || 0, ob.underlying, ob.symbol,
        ob.instrument_type, ob.obligation_side, ob.stock_qty, ob.settlement_price,
        ob.gross_consideration, ob.delivery_stt, ob.delivery_charges, ob.delivery_margin_blocked,
        ob.net_funds_obligation, ob.status, ob.settled_at,
      ]
    );
  } catch (err) {
    console.error('[PG] Error syncing delivery obligation:', err.message);
  }
}

/**
 * Acquires a PostgreSQL transaction with a row-level lock (SELECT ... FOR UPDATE)
 * on the user's wallet row so concurrent order requests cannot double-spend.
 */
async function withPgWalletLock(userId, fn) {
  const p = getPool();
  if (!p) return fn(null);
  const client = await p.connect();
  const uk = userId ? Number(userId) : 0;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM wallets WHERE user_key = $1 FOR UPDATE', [uk]);
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { }
    throw err;
  } finally {
    client.release();
  }
}

async function syncSettingToPg(key, value) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, String(value)]
    );
  } catch (err) {
    console.error('[PG] Error syncing setting to PostgreSQL:', err.message);
  }
}

async function loadSettingsFromPg() {
  const p = getPool();
  if (!p) return {};
  try {
    const res = await p.query('SELECT key, value FROM settings');
    const result = {};
    for (const r of res.rows) result[r.key] = r.value;
    return result;
  } catch (err) {
    console.error('[PG] Error loading settings from PostgreSQL:', err.message);
    return {};
  }
}

async function clearPortfolioDataPg(userId = null) {
  const p = getPool();
  if (!p) return;
  try {
    const uk = userId ? Number(userId) : 0;
    if (userId) {
      await p.query('DELETE FROM orders WHERE user_id = $1', [userId]);
      await p.query('DELETE FROM trades WHERE user_id = $1', [userId]);
      await p.query('DELETE FROM positions WHERE user_key = $1 OR user_id = $2', [uk, userId]);
      await p.query('DELETE FROM wallet_ledger WHERE user_key = $1', [uk]);
      await p.query('DELETE FROM wallets WHERE user_key = $1', [uk]);
      await p.query('DELETE FROM margin_snapshots WHERE user_key = $1', [uk]);
      await p.query('DELETE FROM futures_mtm_records WHERE user_key = $1', [uk]);
      await p.query('DELETE FROM delivery_obligations WHERE user_key = $1', [uk]);
      await p.query('DELETE FROM settlement_records WHERE user_key = $1', [uk]);
    } else {
      await p.query('DELETE FROM order_execution_events');
      await p.query('DELETE FROM orders');
      await p.query('DELETE FROM trades');
      await p.query('DELETE FROM positions');
      await p.query('DELETE FROM wallet_ledger');
      await p.query('DELETE FROM wallets');
      await p.query('DELETE FROM margin_snapshots');
      await p.query('DELETE FROM futures_mtm_records');
      await p.query('DELETE FROM delivery_obligations');
      await p.query('DELETE FROM settlement_records');
    }
  } catch (err) {
    console.error('[PG] Error clearing portfolio data in PostgreSQL:', err.message);
  }
}


async function syncCalendarRecordToPg(record, userId = null) {
  const p = getPool();
  if (!p) return;
  try {
    let validUserId = null;
    const uid = userId || record.user_id;
    if (uid) {
      const uCheck = await p.query('SELECT id FROM users WHERE id = $1', [uid]);
      if (uCheck.rows.length > 0) validUserId = uid;
    }
    await p.query(
      `INSERT INTO daily_pnl_records (
        user_id, date, net_pnl, gross_pnl, charges, trades_count,
        win_trades, loss_trades, win_rate, best_trade_pnl, worst_trade_pnl, notes, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (date) DO UPDATE SET
        user_id = COALESCE(EXCLUDED.user_id, daily_pnl_records.user_id),
        net_pnl = EXCLUDED.net_pnl,
        gross_pnl = EXCLUDED.gross_pnl,
        charges = EXCLUDED.charges,
        trades_count = EXCLUDED.trades_count,
        win_trades = EXCLUDED.win_trades,
        loss_trades = EXCLUDED.loss_trades,
        win_rate = EXCLUDED.win_rate,
        best_trade_pnl = EXCLUDED.best_trade_pnl,
        worst_trade_pnl = EXCLUDED.worst_trade_pnl,
        notes = EXCLUDED.notes,
        updated_at = EXCLUDED.updated_at`,
      [
        validUserId,
        record.date,
        record.net_pnl || 0,
        record.gross_pnl || 0,
        record.charges || 0,
        record.trades_count || 0,
        record.win_trades || 0,
        record.loss_trades || 0,
        record.win_rate || 0,
        record.best_trade_pnl || 0,
        record.worst_trade_pnl || 0,
        record.notes || null,
        record.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG Calendar Sync Error]:', err.message);
  }
}

async function syncStrategyToPg(strat) {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `INSERT INTO strategies (
        id, name, instrument, enabled, entry_time, expiry_rule, strike_offset_steps,
        lots, order_type, limit_buffer_points, fill_timeout_seconds, run_once_per_day,
        last_run_date, exit_settings, backtest_completed, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        instrument = EXCLUDED.instrument,
        enabled = EXCLUDED.enabled,
        entry_time = EXCLUDED.entry_time,
        expiry_rule = EXCLUDED.expiry_rule,
        strike_offset_steps = EXCLUDED.strike_offset_steps,
        lots = EXCLUDED.lots,
        order_type = EXCLUDED.order_type,
        limit_buffer_points = EXCLUDED.limit_buffer_points,
        fill_timeout_seconds = EXCLUDED.fill_timeout_seconds,
        run_once_per_day = EXCLUDED.run_once_per_day,
        last_run_date = EXCLUDED.last_run_date,
        exit_settings = EXCLUDED.exit_settings,
        backtest_completed = EXCLUDED.backtest_completed,
        updated_at = EXCLUDED.updated_at`,
      [
        strat.id,
        strat.name,
        strat.instrument,
        strat.enabled || 0,
        strat.entry_time || '09:30:00',
        strat.expiry_rule || 'nearest',
        strat.strike_offset_steps || 0,
        strat.lots || 1,
        strat.order_type || 'LIMIT',
        strat.limit_buffer_points || 2.0,
        strat.fill_timeout_seconds || 15,
        strat.run_once_per_day || 1,
        strat.last_run_date || null,
        typeof strat.exit_settings === 'object' ? JSON.stringify(strat.exit_settings) : (strat.exit_settings || '{}'),
        strat.backtest_completed || 0,
        strat.created_at || new Date().toISOString(),
        strat.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG Strategy Sync Error]:', err.message);
  }
}

async function syncStrategyTradeToPg(trade) {
  const p = getPool();
  if (!p) return;
  try {
    let validStrategyId = null;
    if (trade.strategy_id) {
      const sCheck = await p.query('SELECT id FROM strategies WHERE id = $1', [trade.strategy_id]);
      if (sCheck.rows.length > 0) validStrategyId = trade.strategy_id;
    }

    await p.query(
      `INSERT INTO strategy_trades (
        trade_id, strategy_id, instrument, entry_spot, strike_step, status,
        pause_until, entry_time, exit_time, exit_reason, exit_settings,
        gross_pnl, net_pnl, total_charges, mode, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (trade_id) DO UPDATE SET
        status = EXCLUDED.status,
        pause_until = EXCLUDED.pause_until,
        exit_time = EXCLUDED.exit_time,
        exit_reason = EXCLUDED.exit_reason,
        exit_settings = EXCLUDED.exit_settings,
        gross_pnl = EXCLUDED.gross_pnl,
        net_pnl = EXCLUDED.net_pnl,
        total_charges = EXCLUDED.total_charges,
        updated_at = EXCLUDED.updated_at`,
      [
        trade.trade_id,
        validStrategyId,
        trade.instrument,
        trade.entry_spot,
        trade.strike_step,
        trade.status || 'OPEN',
        trade.pause_until || null,
        trade.entry_time || new Date().toISOString(),
        trade.exit_time || null,
        trade.exit_reason || null,
        typeof trade.exit_settings === 'object' ? JSON.stringify(trade.exit_settings) : (trade.exit_settings || '{}'),
        trade.gross_pnl || 0,
        trade.net_pnl || 0,
        trade.total_charges || 0,
        trade.mode || 'PAPER',
        trade.created_at || new Date().toISOString(),
        trade.updated_at || new Date().toISOString(),
      ]
    );
  } catch (err) {
    console.error('[PG Strategy Trade Sync Error]:', err.message);
  }
}

async function syncStrategyTradeLegToPg(leg) {
  const p = getPool();
  if (!p) return;
  try {
    const existing = await p.query('SELECT id FROM strategy_trade_legs WHERE trade_id = $1 AND symbol = $2', [leg.trade_id, leg.symbol]);
    if (existing.rows.length > 0) {
      await p.query(
        `UPDATE strategy_trade_legs SET
          exit_price = $1, ltp = $2, bid = $3, status = $4, exit_order_id = $5, updated_at = $6
        WHERE id = $7`,
        [
          leg.exit_price || null,
          leg.ltp || null,
          leg.bid || null,
          leg.status || 'OPEN',
          leg.exit_order_id || null,
          leg.updated_at || new Date().toISOString(),
          existing.rows[0].id
        ]
      );
    } else {
      await p.query(
        `INSERT INTO strategy_trade_legs (
          trade_id, leg_type, symbol, token, exchange, strike, side, qty,
          entry_price, exit_price, ltp, bid, status, order_id, exit_order_id, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          leg.trade_id,
          leg.leg_type,
          leg.symbol,
          leg.token,
          leg.exchange,
          leg.strike,
          leg.side,
          leg.qty,
          leg.entry_price,
          leg.exit_price || null,
          leg.ltp || null,
          leg.bid || null,
          leg.status || 'OPEN',
          leg.order_id || null,
          leg.exit_order_id || null,
          leg.created_at || new Date().toISOString(),
          leg.updated_at || new Date().toISOString(),
        ]
      );
    }
  } catch (err) {
    console.error('[PG Strategy Leg Sync Error]:', err.message);
  }
}

async function hydrateAllFromPg(sqliteDb) {
  const p = getPool();
  if (!p) return;

  try {
    await initPgTables();

    // 0. Hydrate users
    const pgUsers = await p.query('SELECT * FROM users');
    if (pgUsers.rows.length > 0) {
      const upsertUser = sqliteDb.prepare(`
        INSERT OR REPLACE INTO users (
          id, name, email, phone, role, password_hash, deposited_balance, balance, created_at, updated_at
        ) VALUES (
          @id, @name, @email, @phone, @role, @password_hash, @deposited_balance, @balance, @created_at, @updated_at
        )
      `);
      for (const u of pgUsers.rows) {
        const cAt = u.created_at ? new Date(u.created_at).toISOString() : new Date().toISOString();
        const uAt = u.updated_at ? new Date(u.updated_at).toISOString() : cAt;
        upsertUser.run({
          id: u.id,
          name: u.name,
          email: u.email,
          phone: u.phone,
          role: u.role || 'trader',
          password_hash: u.password_hash || '',
          deposited_balance: parseFloat(u.deposited_balance) || 0,
          balance: parseFloat(u.balance) || 0,
          created_at: cAt,
          updated_at: uAt,
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgUsers.rows.length} users from PostgreSQL`);
    }

    // 1. Hydrate settings (e.g. paper_balance, mode, etc.)
    const pgSettings = await p.query('SELECT key, value FROM settings');
    if (pgSettings.rows.length > 0) {
      const upsertSetting = sqliteDb.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
      for (const r of pgSettings.rows) {
        let val = String(r.value);
        if (r.key === 'paper_balance' && (val === '1000000' || val === '100000')) {
          val = '0';
          await p.query("UPDATE settings SET value = '0' WHERE key = 'paper_balance'");
        }
        upsertSetting.run(r.key, val);
      }
      const pb = pgSettings.rows.find(s => s.key === 'paper_balance');
      const displayPb = pb ? (pb.value === '1000000' ? '0' : pb.value) : '0';
      console.log(`[PG HYDRATE] Hydrated ${pgSettings.rows.length} settings from PostgreSQL (paper_balance: ₹${displayPb})`);
    } else {
      const localSettings = sqliteDb.prepare('SELECT key, value FROM settings').all();
      for (const s of localSettings) {
        await syncSettingToPg(s.key, s.value);
      }
    }

    // 2. Hydrate positions
    const pgPositions = await p.query('SELECT * FROM positions');
    if (pgPositions.rows.length > 0) {
      const upsertPos = sqliteDb.prepare(`
        INSERT OR REPLACE INTO positions (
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
      `);
      for (const pos of pgPositions.rows) {
        const uk = pos.user_key != null ? Number(pos.user_key) : (pos.user_id ? Number(pos.user_id) : 0);
        upsertPos.run({
          user_id: pos.user_id,
          user_key: uk,
          symbol: pos.symbol,
          token: pos.token,
          exchange: pos.exchange,
          product: pos.product,
          net_qty: parseInt(pos.net_qty, 10) || 0,
          buy_qty: parseInt(pos.buy_qty, 10) || 0,
          buy_avg_price: parseFloat(pos.buy_avg_price) || 0,
          sell_qty: parseInt(pos.sell_qty, 10) || 0,
          sell_avg_price: parseFloat(pos.sell_avg_price) || 0,
          realised_pnl: parseFloat(pos.realised_pnl) || 0,
          total_brokerage: parseFloat(pos.total_brokerage) || 0,
          mode: pos.mode || 'PAPER',
          exit_rules: pos.exit_rules || null,
          underlying: pos.underlying || null,
          instrument_type: pos.instrument_type || null,
          expiry: pos.expiry || null,
          option_type: pos.option_type || null,
          strike: pos.strike != null ? parseFloat(pos.strike) : null,
          lot_size: parseInt(pos.lot_size, 10) || 1,
          gross_realised_pnl: parseFloat(pos.gross_realised_pnl ?? pos.realised_pnl) || 0,
          net_realised_pnl: parseFloat(pos.net_realised_pnl) || 0,
          total_charges: parseFloat(pos.total_charges ?? pos.total_brokerage) || 0,
          used_margin: parseFloat(pos.used_margin) || 0,
          unreleased_premium_credit: parseFloat(pos.unreleased_premium_credit) || 0,
          mtm_settled_pnl: parseFloat(pos.mtm_settled_pnl) || 0,
          last_settlement_price: pos.last_settlement_price != null ? parseFloat(pos.last_settlement_price) : null,
          last_mtm_date: pos.last_mtm_date || null,
          status: pos.status || ((parseInt(pos.net_qty, 10) || 0) === 0 ? 'CLOSED' : 'OPEN'),
          closed_at: pos.closed_at ? new Date(pos.closed_at).toISOString() : null,
          updated_at: pos.updated_at ? new Date(pos.updated_at).toISOString() : new Date().toISOString(),
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgPositions.rows.length} positions from PostgreSQL`);
    } else {
      const localPositions = sqliteDb.prepare('SELECT * FROM positions').all();
      for (const pos of localPositions) {
        await syncPositionToPg(pos, pos.user_id);
      }
    }

    // 3. Hydrate orders
    const pgOrders = await p.query('SELECT * FROM orders ORDER BY id ASC');
    if (pgOrders.rows.length > 0) {
      const upsertOrder = sqliteDb.prepare(`
        INSERT OR REPLACE INTO orders (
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
      for (const o of pgOrders.rows) {
        upsertOrder.run({
          user_id: o.user_id,
          order_id: o.order_id,
          symbol: o.symbol,
          token: o.token,
          exchange: o.exchange,
          side: o.side,
          qty: o.qty,
          order_type: o.order_type,
          price: o.price != null ? parseFloat(o.price) : null,
          product: o.product,
          status: o.status,
          filled_qty: o.filled_qty || 0,
          avg_price: o.avg_price != null ? parseFloat(o.avg_price) : 0,
          slippage: o.slippage != null ? parseFloat(o.slippage) : 0,
          brokerage: o.brokerage != null ? parseFloat(o.brokerage) : 0,
          source: o.source || 'manual',
          mode: o.mode || 'PAPER',
          reject_reason: o.reject_reason || null,
          idempotency_key: o.idempotency_key || null,
          position_intent: o.position_intent || null,
          instrument_type: o.instrument_type || null,
          expiry: o.expiry || null,
          strike: o.strike != null ? parseFloat(o.strike) : null,
          option_type: o.option_type || null,
          lot_size: o.lot_size || 1,
          total_charges: o.total_charges != null ? parseFloat(o.total_charges) : (parseFloat(o.brokerage) || 0),
          charges_breakdown: o.charges_breakdown || null,
          blocked_margin: o.blocked_margin != null ? parseFloat(o.blocked_margin) : 0,
          premium_amount: o.premium_amount != null ? parseFloat(o.premium_amount) : 0,
          cancelled_at: o.cancelled_at ? new Date(o.cancelled_at).toISOString() : null,
          created_at: o.created_at ? new Date(o.created_at).toISOString() : new Date().toISOString(),
          updated_at: o.updated_at ? new Date(o.updated_at).toISOString() : new Date().toISOString(),
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgOrders.rows.length} orders from PostgreSQL`);
    }

    // 4. Hydrate trades
    const pgTrades = await p.query('SELECT * FROM trades ORDER BY id ASC');
    if (pgTrades.rows.length > 0) {
      const upsertTrade = sqliteDb.prepare(`
        INSERT OR REPLACE INTO trades (
          user_id, trade_id, order_id, symbol, token, exchange, side, qty,
          price, slippage, brokerage, mode,
          position_intent, instrument_type, expiry, strike, option_type, lot_size,
          turnover, stt, gst, exchange_charges, sebi_charges, stamp_duty, total_charges,
          realized_gross_pnl, realized_net_pnl, premium_flow, margin_impact, executed_at
        ) VALUES (
          @user_id, @trade_id, @order_id, @symbol, @token, @exchange, @side, @qty,
          @price, @slippage, @brokerage, @mode,
          @position_intent, @instrument_type, @expiry, @strike, @option_type, @lot_size,
          @turnover, @stt, @gst, @exchange_charges, @sebi_charges, @stamp_duty, @total_charges,
          @realized_gross_pnl, @realized_net_pnl, @premium_flow, @margin_impact, @executed_at
        )
      `);
      for (const t of pgTrades.rows) {
        upsertTrade.run({
          user_id: t.user_id,
          trade_id: t.trade_id,
          order_id: t.order_id,
          symbol: t.symbol,
          token: t.token,
          exchange: t.exchange,
          side: t.side,
          qty: t.qty,
          price: parseFloat(t.price) || 0,
          slippage: parseFloat(t.slippage) || 0,
          brokerage: parseFloat(t.brokerage) || 0,
          mode: t.mode || 'PAPER',
          position_intent: t.position_intent || null,
          instrument_type: t.instrument_type || null,
          expiry: t.expiry || null,
          strike: t.strike != null ? parseFloat(t.strike) : null,
          option_type: t.option_type || null,
          lot_size: t.lot_size || 1,
          turnover: parseFloat(t.turnover) || 0,
          stt: parseFloat(t.stt) || 0,
          gst: parseFloat(t.gst) || 0,
          exchange_charges: parseFloat(t.exchange_charges) || 0,
          sebi_charges: parseFloat(t.sebi_charges) || 0,
          stamp_duty: parseFloat(t.stamp_duty) || 0,
          total_charges: parseFloat(t.total_charges ?? t.brokerage) || 0,
          realized_gross_pnl: parseFloat(t.realized_gross_pnl) || 0,
          realized_net_pnl: parseFloat(t.realized_net_pnl) || 0,
          premium_flow: parseFloat(t.premium_flow) || 0,
          margin_impact: parseFloat(t.margin_impact) || 0,
          executed_at: t.executed_at ? new Date(t.executed_at).toISOString() : new Date().toISOString(),
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgTrades.rows.length} trades from PostgreSQL`);
    }

    // 4b. Hydrate wallets & ledger
    const pgWallets = await p.query('SELECT * FROM wallets');
    if (pgWallets.rows.length > 0) {
      const upsertW = sqliteDb.prepare(`
        INSERT OR REPLACE INTO wallets (
          user_id, user_key, currency, cash_balance, blocked_margin, unreleased_premium_credit,
          realized_gross_pnl, total_charges, deposited_total, withdrawn_total, created_at, updated_at
        ) VALUES (
          @user_id, @user_key, @currency, @cash_balance, @blocked_margin, @unreleased_premium_credit,
          @realized_gross_pnl, @total_charges, @deposited_total, @withdrawn_total, @created_at, @updated_at
        )
      `);
      for (const w of pgWallets.rows) {
        upsertW.run({
          user_id: w.user_id,
          user_key: Number(w.user_key || 0),
          currency: w.currency || 'INR',
          cash_balance: parseFloat(w.cash_balance) || 0,
          blocked_margin: parseFloat(w.blocked_margin) || 0,
          unreleased_premium_credit: parseFloat(w.unreleased_premium_credit) || 0,
          realized_gross_pnl: parseFloat(w.realized_gross_pnl) || 0,
          total_charges: parseFloat(w.total_charges) || 0,
          deposited_total: parseFloat(w.deposited_total) || 0,
          withdrawn_total: parseFloat(w.withdrawn_total) || 0,
          created_at: w.created_at ? new Date(w.created_at).toISOString() : new Date().toISOString(),
          updated_at: w.updated_at ? new Date(w.updated_at).toISOString() : new Date().toISOString(),
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgWallets.rows.length} wallets from PostgreSQL`);
    }

    const pgLedger = await p.query('SELECT * FROM wallet_ledger ORDER BY id ASC');
    if (pgLedger.rows.length > 0) {
      const upsertL = sqliteDb.prepare(`
        INSERT OR IGNORE INTO wallet_ledger (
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
      `);
      for (const l of pgLedger.rows) {
        upsertL.run({
          ledger_id: l.ledger_id,
          user_id: l.user_id,
          user_key: Number(l.user_key || 0),
          wallet_id: l.wallet_id || null,
          entry_type: l.entry_type,
          amount: parseFloat(l.amount) || 0,
          cash_delta: parseFloat(l.cash_delta) || 0,
          blocked_margin_delta: parseFloat(l.blocked_margin_delta) || 0,
          unreleased_premium_delta: parseFloat(l.unreleased_premium_delta) || 0,
          balance_after: parseFloat(l.balance_after) || 0,
          blocked_margin_after: parseFloat(l.blocked_margin_after) || 0,
          reference_type: l.reference_type,
          reference_id: l.reference_id || null,
          symbol: l.symbol || null,
          idempotency_key: l.idempotency_key || null,
          metadata: l.metadata || null,
          created_at: l.created_at ? new Date(l.created_at).toISOString() : new Date().toISOString(),
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgLedger.rows.length} ledger entries from PostgreSQL`);
    }

    // 4c. Hydrate active risk versions & parameters
    const pgRiskVers = await p.query('SELECT * FROM margin_risk_versions ORDER BY loaded_at ASC');
    for (const rv of pgRiskVers.rows) {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO margin_risk_versions (version_id, source_type, source_name, effective_date, checksum, is_active, metadata, loaded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(rv.version_id, rv.source_type, rv.source_name || null, rv.effective_date, rv.checksum || null, rv.is_active ? 1 : 0, rv.metadata || null, rv.loaded_at ? new Date(rv.loaded_at).toISOString() : new Date().toISOString());
    }
    const pgRiskParams = await p.query('SELECT * FROM margin_risk_parameters');
    for (const rp of pgRiskParams.rows) {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO margin_risk_parameters (
          version_id, underlying, instrument_type, price_scan_range_pct, vol_scan_range_pct,
          elm_rate_pct, som_rate_pct, calendar_spread_rate_pct, delivery_margin_pct,
          additional_margin_pct, risk_free_rate, default_iv, scan_scenarios_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        rp.version_id, rp.underlying, rp.instrument_type, parseFloat(rp.price_scan_range_pct),
        parseFloat(rp.vol_scan_range_pct), parseFloat(rp.elm_rate_pct), parseFloat(rp.som_rate_pct),
        parseFloat(rp.calendar_spread_rate_pct), parseFloat(rp.delivery_margin_pct), parseFloat(rp.additional_margin_pct),
        parseFloat(rp.risk_free_rate), parseFloat(rp.default_iv), rp.scan_scenarios_json || null,
        rp.updated_at ? new Date(rp.updated_at).toISOString() : new Date().toISOString()
      );
    }

    // 5. Hydrate daily_pnl_records (Calendar)
    const pgCalendar = await p.query('SELECT * FROM daily_pnl_records ORDER BY date ASC');
    if (pgCalendar.rows.length > 0) {
      const upsertCal = sqliteDb.prepare(`
        INSERT OR REPLACE INTO daily_pnl_records (
          date, net_pnl, gross_pnl, charges, trades_count, win_trades,
          loss_trades, win_rate, best_trade_pnl, worst_trade_pnl, notes, updated_at
        ) VALUES (
          @date, @net_pnl, @gross_pnl, @charges, @trades_count, @win_trades,
          @loss_trades, @win_rate, @best_trade_pnl, @worst_trade_pnl, @notes, @updated_at
        )
      `);
      for (const c of pgCalendar.rows) {
        upsertCal.run({
          date: c.date,
          net_pnl: parseFloat(c.net_pnl) || 0,
          gross_pnl: parseFloat(c.gross_pnl) || 0,
          charges: parseFloat(c.charges) || 0,
          trades_count: parseInt(c.trades_count, 10) || 0,
          win_trades: parseInt(c.win_trades, 10) || 0,
          loss_trades: parseInt(c.loss_trades, 10) || 0,
          win_rate: parseFloat(c.win_rate) || 0,
          best_trade_pnl: c.best_trade_pnl ? parseFloat(c.best_trade_pnl) : null,
          worst_trade_pnl: c.worst_trade_pnl ? parseFloat(c.worst_trade_pnl) : null,
          notes: c.notes || null,
          updated_at: c.updated_at ? new Date(c.updated_at).toISOString() : new Date().toISOString(),
        });
      }
      console.log(`[PG HYDRATE] Hydrated ${pgCalendar.rows.length} calendar records from PostgreSQL`);
    } else {
      const localCal = sqliteDb.prepare('SELECT * FROM daily_pnl_records').all();
      for (const c of localCal) {
        await syncCalendarRecordToPg(c);
      }
    }

    // 6. Push local strategies & strategy trades to Postgres if Postgres has none
    const pgStratCount = await p.query('SELECT count(*) as c FROM strategies');
    if (parseInt(pgStratCount.rows[0].c, 10) === 0) {
      const localStrats = sqliteDb.prepare('SELECT * FROM strategies').all();
      for (const st of localStrats) {
        await syncStrategyToPg(st);
      }
    }

    const pgTradeCount = await p.query('SELECT count(*) as c FROM strategy_trades');
    if (parseInt(pgTradeCount.rows[0].c, 10) === 0) {
      const localStratTrades = sqliteDb.prepare('SELECT * FROM strategy_trades').all();
      for (const st of localStratTrades) {
        await syncStrategyTradeToPg(st);
      }
      const localLegs = sqliteDb.prepare('SELECT * FROM strategy_trade_legs').all();
      for (const lg of localLegs) {
        await syncStrategyTradeLegToPg(lg);
      }
      if (localStratTrades.length > 0) {
        console.log(`[PG SYNC] Pushed ${localStratTrades.length} strategy trades to PostgreSQL`);
      }
    }

    console.log('[PG HYDRATE] Complete database state synchronization finished successfully.');
  } catch (err) {
    console.error('[PG HYDRATE ERROR]:', err.message);
  }
}


async function updateUserDepositedBalance(userId, amount) {
  const p = getPool();
  if (!p || !userId) return;
  try {
    await p.query(
      `UPDATE users SET
         deposited_balance = deposited_balance + $1,
         balance = balance + $1,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [amount, userId]
    );
  } catch (err) {
    console.error('[PG] Error updating user balance:', err.message);
  }
}

async function setUserDepositedBalance(userId, balance) {
  const p = getPool();
  if (!p || !userId) return;
  try {
    await p.query(
      `UPDATE users SET
         deposited_balance = $1,
         balance = $1,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [balance, userId]
    );
  } catch (err) {
    console.error('[PG] Error setting user balance:', err.message);
  }
}

async function getUserDepositedBalance(userId) {
  const p = getPool();
  if (!p || !userId) return 0;
  try {
    const res = await p.query('SELECT deposited_balance FROM users WHERE id = $1', [userId]);
    return res.rows[0] ? (parseFloat(res.rows[0].deposited_balance) || 0) : 0;
  } catch (err) {
    return 0;
  }
}

module.exports = {
  updateUserDepositedBalance,
  setUserDepositedBalance,
  getUserDepositedBalance,
  getPool,
  initPgTables,
  createUser,
  findUserByEmail,
  findUserById,
  verifyPassword,
  generateToken,
  verifyToken,
  syncOrderToPg,
  syncTradeToPg,
  syncPositionToPg,
  syncSettingToPg,
  loadSettingsFromPg,
  clearPortfolioDataPg,
  syncCalendarRecordToPg,
  syncStrategyToPg,
  syncStrategyTradeToPg,
  syncStrategyTradeLegToPg,
  hydrateAllFromPg,
  syncOrderEventToPg,
  syncWalletToPg,
  syncWalletLedgerToPg,
  syncInstrumentToPg,
  syncMarginRiskVersionToPg,
  syncMarginSnapshotToPg,
  syncChargeConfigToPg,
  syncMarketPriceToPg,
  syncFuturesMtmToPg,
  syncSettlementToPg,
  syncDeliveryObligationToPg,
  withPgWalletLock,
};
