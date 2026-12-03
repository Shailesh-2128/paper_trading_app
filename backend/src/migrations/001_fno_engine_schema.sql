-- Migration 001: Complete NSE F&O Trading Calculation Engine Schema (PostgreSQL)
-- Preserves all existing tables, users, positions, orders, and trades.

-- 1. Instruments Master Table
CREATE TABLE IF NOT EXISTS instruments (
  id SERIAL PRIMARY KEY,
  token VARCHAR(50) NOT NULL,
  exchange VARCHAR(20) NOT NULL,
  symbol VARCHAR(120) NOT NULL,
  underlying VARCHAR(60) NOT NULL,
  instrument_type VARCHAR(20) NOT NULL, -- OPTIDX, OPTSTK, FUTIDX, FUTSTK, EQ, INDEX
  option_type VARCHAR(10),              -- CE, PE, or NULL for Futures/Spot
  strike NUMERIC(15, 4) DEFAULT 0,
  expiry_date VARCHAR(20),              -- ISO YYYY-MM-DD
  lot_size INTEGER NOT NULL DEFAULT 1,
  tick_size NUMERIC(10, 4) NOT NULL DEFAULT 0.05,
  settlement_type VARCHAR(20) NOT NULL DEFAULT 'CASH', -- CASH or PHYSICAL
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT unique_inst_exch_token UNIQUE(exchange, token)
);
CREATE INDEX IF NOT EXISTS idx_instruments_symbol ON instruments(symbol);
CREATE INDEX IF NOT EXISTS idx_instruments_underlying_exp ON instruments(underlying, expiry_date);

-- 2. Extend existing Orders Table safely
ALTER TABLE orders ADD COLUMN IF NOT EXISTS position_intent VARCHAR(30);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS instrument_type VARCHAR(20);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS expiry VARCHAR(20);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS strike NUMERIC(15, 4);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS option_type VARCHAR(10);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS lot_size INTEGER DEFAULT 1;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_charges NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS charges_breakdown TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS blocked_margin NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS premium_amount NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP WITH TIME ZONE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key ON orders(COALESCE(user_id, 0), idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 3. Order Execution Events Audit Log
CREATE TABLE IF NOT EXISTS order_execution_events (
  id SERIAL PRIMARY KEY,
  event_id VARCHAR(100) UNIQUE NOT NULL,
  order_id VARCHAR(100) NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event_type VARCHAR(40) NOT NULL,
  previous_status VARCHAR(30),
  new_status VARCHAR(30),
  details TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_execution_events(order_id);

-- 4. Extend existing Trades Table safely
ALTER TABLE trades ADD COLUMN IF NOT EXISTS position_intent VARCHAR(30);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS instrument_type VARCHAR(20);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS expiry VARCHAR(20);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS strike NUMERIC(15, 4);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS option_type VARCHAR(10);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS lot_size INTEGER DEFAULT 1;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS turnover NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS stt NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS gst NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS exchange_charges NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS sebi_charges NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS stamp_duty NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS total_charges NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS realized_gross_pnl NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS realized_net_pnl NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS premium_flow NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS margin_impact NUMERIC(18, 4) DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_trades_order_id ON trades(order_id);

-- 5. Extend existing Positions Table safely & scope uniqueness by user_key
ALTER TABLE positions ADD COLUMN IF NOT EXISTS user_key INTEGER NOT NULL DEFAULT 0;
UPDATE positions SET user_key = COALESCE(user_id, 0) WHERE user_key IS DISTINCT FROM COALESCE(user_id, 0);
ALTER TABLE positions DROP CONSTRAINT IF EXISTS unique_pos_symbol;
CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_user_key_symbol ON positions(user_key, symbol);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS underlying VARCHAR(60);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS instrument_type VARCHAR(20);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS expiry VARCHAR(20);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS option_type VARCHAR(10);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS strike NUMERIC(15, 4);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS lot_size INTEGER DEFAULT 1;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS gross_realised_pnl NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS net_realised_pnl NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS total_charges NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS used_margin NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS unreleased_premium_credit NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS mtm_settled_pnl NUMERIC(18, 4) DEFAULT 0;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS last_settlement_price NUMERIC(18, 4);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS last_mtm_date VARCHAR(20);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'OPEN';
ALTER TABLE positions ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP WITH TIME ZONE;

-- 6. Wallets Table (Normalized cash + blocked margin + unreleased option credit)
CREATE TABLE IF NOT EXISTS wallets (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  user_key INTEGER UNIQUE NOT NULL DEFAULT 0,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  cash_balance NUMERIC(18, 4) NOT NULL DEFAULT 0,
  blocked_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
  unreleased_premium_credit NUMERIC(18, 4) NOT NULL DEFAULT 0,
  realized_gross_pnl NUMERIC(18, 4) NOT NULL DEFAULT 0,
  total_charges NUMERIC(18, 4) NOT NULL DEFAULT 0,
  deposited_total NUMERIC(18, 4) NOT NULL DEFAULT 0,
  withdrawn_total NUMERIC(18, 4) NOT NULL DEFAULT 0,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 7. Immutable Wallet Ledger Transactions
CREATE TABLE IF NOT EXISTS wallet_ledger (
  id SERIAL PRIMARY KEY,
  ledger_id VARCHAR(100) UNIQUE NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_key INTEGER NOT NULL DEFAULT 0,
  wallet_id INTEGER REFERENCES wallets(id) ON DELETE CASCADE,
  entry_type VARCHAR(50) NOT NULL,
  amount NUMERIC(18, 4) NOT NULL,
  cash_delta NUMERIC(18, 4) NOT NULL DEFAULT 0,
  blocked_margin_delta NUMERIC(18, 4) NOT NULL DEFAULT 0,
  unreleased_premium_delta NUMERIC(18, 4) NOT NULL DEFAULT 0,
  balance_after NUMERIC(18, 4) NOT NULL,
  blocked_margin_after NUMERIC(18, 4) NOT NULL DEFAULT 0,
  reference_type VARCHAR(40) NOT NULL,
  reference_id VARCHAR(100),
  symbol VARCHAR(120),
  idempotency_key VARCHAR(160) UNIQUE,
  metadata TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wallet_ledger_user_key ON wallet_ledger(user_key, id DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_ledger_ref ON wallet_ledger(reference_type, reference_id);

-- 8. Margin Risk Parameter Versions & Risk Parameters
CREATE TABLE IF NOT EXISTS margin_risk_versions (
  version_id VARCHAR(100) PRIMARY KEY,
  source_type VARCHAR(40) NOT NULL, -- NSE_SPAN_XML, NSE_RISK_CSV, BROKER_ANGEL_API
  source_name VARCHAR(200),
  effective_date VARCHAR(20) NOT NULL,
  checksum VARCHAR(128),
  is_active INTEGER NOT NULL DEFAULT 1,
  metadata TEXT,
  loaded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS margin_risk_parameters (
  id SERIAL PRIMARY KEY,
  version_id VARCHAR(100) REFERENCES margin_risk_versions(version_id) ON DELETE CASCADE,
  underlying VARCHAR(60) NOT NULL,
  instrument_type VARCHAR(20) NOT NULL, -- FUTIDX, FUTSTK, OPTIDX, OPTSTK, ALL
  price_scan_range_pct NUMERIC(10, 6) NOT NULL,
  vol_scan_range_pct NUMERIC(10, 6) NOT NULL DEFAULT 0.15,
  elm_rate_pct NUMERIC(10, 6) NOT NULL,
  som_rate_pct NUMERIC(10, 6) NOT NULL DEFAULT 0.03,
  calendar_spread_rate_pct NUMERIC(10, 6) NOT NULL DEFAULT 0.0175,
  delivery_margin_pct NUMERIC(10, 6) NOT NULL DEFAULT 0,
  additional_margin_pct NUMERIC(10, 6) NOT NULL DEFAULT 0,
  risk_free_rate NUMERIC(10, 6) NOT NULL DEFAULT 0.065,
  default_iv NUMERIC(10, 6) NOT NULL DEFAULT 0.18,
  scan_scenarios_json TEXT,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT unique_risk_ver_under_type UNIQUE(version_id, underlying, instrument_type)
);

-- 9. Portfolio Margin Snapshots
CREATE TABLE IF NOT EXISTS margin_snapshots (
  id SERIAL PRIMARY KEY,
  snapshot_id VARCHAR(100) UNIQUE NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_key INTEGER NOT NULL DEFAULT 0,
  trigger_type VARCHAR(40) NOT NULL, -- ESTIMATE, ORDER, SQUARE_OFF, MTM, SETTLEMENT
  reference_id VARCHAR(100),
  provider VARCHAR(60) NOT NULL,
  source_version VARCHAR(100),
  span_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
  elm_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
  delivery_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
  additional_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
  crystallized_obligations NUMERIC(18, 4) NOT NULL DEFAULT 0,
  spread_benefit NUMERIC(18, 4) NOT NULL DEFAULT 0,
  total_required_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
  portfolio_json TEXT,
  calculated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_margin_snapshots_user_key ON margin_snapshots(user_key, id DESC);

-- 10. Effective-Dated Charge Configurations
CREATE TABLE IF NOT EXISTS charge_configurations (
  id SERIAL PRIMARY KEY,
  config_key VARCHAR(120) UNIQUE NOT NULL,
  effective_from VARCHAR(20) NOT NULL,
  effective_to VARCHAR(20),
  exchange VARCHAR(20) NOT NULL,
  instrument_category VARCHAR(20) NOT NULL, -- OPTIONS, FUTURES, DELIVERY
  side VARCHAR(20) NOT NULL,                -- BUY, SELL, EXERCISE
  brokerage_flat NUMERIC(12, 4) NOT NULL DEFAULT 20,
  brokerage_pct NUMERIC(12, 8) NOT NULL DEFAULT 0,
  stt_rate NUMERIC(12, 8) NOT NULL DEFAULT 0,
  etc_rate NUMERIC(12, 8) NOT NULL DEFAULT 0,
  sebi_rate NUMERIC(12, 8) NOT NULL DEFAULT 0.000001,
  stamp_duty_rate NUMERIC(12, 8) NOT NULL DEFAULT 0,
  gst_rate NUMERIC(12, 6) NOT NULL DEFAULT 0.18,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 11. Market Prices & Official Settlement Prices
CREATE TABLE IF NOT EXISTS market_prices (
  id SERIAL PRIMARY KEY,
  exchange VARCHAR(20) NOT NULL,
  token VARCHAR(50) NOT NULL,
  symbol VARCHAR(120) NOT NULL,
  ltp NUMERIC(18, 4),
  prev_settlement_price NUMERIC(18, 4),
  settlement_price NUMERIC(18, 4),
  spot_price NUMERIC(18, 4),
  iv NUMERIC(10, 6),
  price_date VARCHAR(20) NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT unique_mkt_price_date UNIQUE(exchange, token, price_date)
);

-- 12. Futures Daily MTM Records (Idempotent)
CREATE TABLE IF NOT EXISTS futures_mtm_records (
  id SERIAL PRIMARY KEY,
  mtm_id VARCHAR(100) UNIQUE NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_key INTEGER NOT NULL DEFAULT 0,
  symbol VARCHAR(120) NOT NULL,
  token VARCHAR(50) NOT NULL,
  exchange VARCHAR(20) NOT NULL,
  mtm_date VARCHAR(20) NOT NULL,
  net_qty INTEGER NOT NULL,
  prev_settlement_price NUMERIC(18, 4) NOT NULL,
  current_settlement_price NUMERIC(18, 4) NOT NULL,
  mtm_pnl NUMERIC(18, 4) NOT NULL,
  ledger_id VARCHAR(100),
  idempotency_key VARCHAR(160) UNIQUE NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 13. Expiry Settlement Records (Idempotent)
CREATE TABLE IF NOT EXISTS settlement_records (
  id SERIAL PRIMARY KEY,
  settlement_id VARCHAR(100) UNIQUE NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_key INTEGER NOT NULL DEFAULT 0,
  position_id INTEGER,
  symbol VARCHAR(120) NOT NULL,
  token VARCHAR(50) NOT NULL,
  exchange VARCHAR(20) NOT NULL,
  instrument_type VARCHAR(20) NOT NULL,
  settlement_type VARCHAR(30) NOT NULL, -- CASH_INDEX, PHYSICAL_DELIVERY
  expiry_date VARCHAR(20) NOT NULL,
  spot_settlement_price NUMERIC(18, 4) NOT NULL,
  strike NUMERIC(15, 4),
  option_type VARCHAR(10),
  net_qty INTEGER NOT NULL,
  intrinsic_value NUMERIC(18, 4) NOT NULL DEFAULT 0,
  payoff NUMERIC(18, 4) NOT NULL DEFAULT 0,
  realized_pnl NUMERIC(18, 4) NOT NULL DEFAULT 0,
  charges NUMERIC(18, 4) NOT NULL DEFAULT 0,
  net_cash_impact NUMERIC(18, 4) NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'SETTLED',
  idempotency_key VARCHAR(160) UNIQUE NOT NULL,
  settled_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 14. Physical Delivery Obligations (Stock Options & Stock Futures)
CREATE TABLE IF NOT EXISTS delivery_obligations (
  id SERIAL PRIMARY KEY,
  obligation_id VARCHAR(100) UNIQUE NOT NULL,
  settlement_id VARCHAR(100) REFERENCES settlement_records(settlement_id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_key INTEGER NOT NULL DEFAULT 0,
  underlying VARCHAR(60) NOT NULL,
  symbol VARCHAR(120) NOT NULL,
  instrument_type VARCHAR(20) NOT NULL,
  obligation_side VARCHAR(30) NOT NULL, -- RECEIVE_STOCK, DELIVER_STOCK
  stock_qty INTEGER NOT NULL,
  settlement_price NUMERIC(18, 4) NOT NULL,
  gross_consideration NUMERIC(18, 4) NOT NULL,
  delivery_stt NUMERIC(18, 4) NOT NULL DEFAULT 0,
  delivery_charges NUMERIC(18, 4) NOT NULL DEFAULT 0,
  delivery_margin_blocked NUMERIC(18, 4) NOT NULL DEFAULT 0,
  net_funds_obligation NUMERIC(18, 4) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING', -- PENDING, SETTLED
  settled_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

