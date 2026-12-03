// Daily P&L Performance Calendar & Trading Journal Data Store
// Computes daily P&L aggregates, monthly metrics, and detailed day trading history.

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const strategyDb = require('./strategyDb');
const dbModule = require('./db');
const pgDb = require('./pgDb');

const { db } = require('./db');

// Initialize daily P&L records table
db.exec(`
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
`);

function saveDaySummary(record) {
  if (!record || !record.date) return;
  const stmt = db.prepare(`
    INSERT INTO daily_pnl_records (
      date, net_pnl, gross_pnl, charges, trades_count, win_trades,
      loss_trades, win_rate, best_trade_pnl, worst_trade_pnl, notes, updated_at
    ) VALUES (
      @date, @net_pnl, @gross_pnl, @charges, @trades_count, @win_trades,
      @loss_trades, @win_rate, @best_trade_pnl, @worst_trade_pnl, @notes, @updated_at
    )
    ON CONFLICT(date) DO UPDATE SET
      net_pnl = excluded.net_pnl,
      gross_pnl = excluded.gross_pnl,
      charges = excluded.charges,
      trades_count = excluded.trades_count,
      win_trades = excluded.win_trades,
      loss_trades = excluded.loss_trades,
      win_rate = excluded.win_rate,
      best_trade_pnl = excluded.best_trade_pnl,
      worst_trade_pnl = excluded.worst_trade_pnl,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `);
  stmt.run({
    date: record.date,
    net_pnl: record.net_pnl || 0,
    gross_pnl: record.gross_pnl || 0,
    charges: record.charges || 0,
    trades_count: record.trades_count || 0,
    win_trades: record.win_trades || 0,
    loss_trades: record.loss_trades || 0,
    win_rate: record.win_rate || 0,
    best_trade_pnl: record.best_trade_pnl || null,
    worst_trade_pnl: record.worst_trade_pnl || null,
    notes: record.notes || null,
    updated_at: record.updated_at || new Date().toISOString(),
  });
  pgDb.syncCalendarRecordToPg(record).catch(() => {});
}

// Clear any demo records from daily_pnl_records
function clearDailyPnlRecords() {
  db.prepare('DELETE FROM daily_pnl_records').run();
}

/**
 * Returns dynamic live trading P&L aggregate for today's date.
 */
function getTodayLiveAggregate() {
  const today = new Date().toISOString().slice(0, 10);
  const strategyTrades = strategyDb.getStrategyTrades({ limit: 100 });
  const todaysStratTrades = strategyTrades.filter((t) => (t.entry_time || t.created_at || '').startsWith(today));

  let netPnl = 0;
  let grossPnl = 0;
  let charges = 0;
  let winCount = 0;
  let lossCount = 0;
  let best = 0;
  let worst = 0;

  for (const t of todaysStratTrades) {
    const net = Number(t.net_pnl) || 0;
    const gross = Number(t.gross_pnl) || 0;
    const chg = Number(t.total_charges) || 0;

    netPnl += net;
    grossPnl += gross;
    charges += chg;

    if (net > 0) winCount++;
    else if (net < 0) lossCount++;

    if (net > best) best = net;
    if (net < worst) worst = net;
  }

  // Also include regular positions realised PnL
  const regularPositions = dbModule.getPositions();
  for (const p of regularPositions) {
    if ((p.updated_at || '').startsWith(today)) {
      const pnl = Number(p.realised_pnl) || 0;
      const bkg = Number(p.total_brokerage) || 0;
      netPnl += (pnl - bkg);
      grossPnl += pnl;
      charges += bkg;
    }
  }

  const tradesCount = todaysStratTrades.length;
  const winRate = tradesCount > 0 ? Math.round((winCount / tradesCount) * 1000) / 10 : 0;

  return {
    date: today,
    net_pnl: Math.round(netPnl * 100) / 100,
    gross_pnl: Math.round(grossPnl * 100) / 100,
    charges: Math.round(charges * 100) / 100,
    trades_count: tradesCount,
    win_trades: winCount,
    loss_trades: lossCount,
    win_rate: winRate,
    best_trade_pnl: best,
    worst_trade_pnl: worst,
    notes: tradesCount > 0 ? `Today: ${tradesCount} algo trades executed` : 'Waiting for market entry',
    is_today: true,
  };
}

/**
 * Returns full monthly P&L calendar data and metrics.
 * @param {string} yearMonth - e.g. "2026-11"
 */
function getMonthCalendar(yearMonth) {
  const ym = yearMonth || new Date().toISOString().slice(0, 7);
  const today = new Date().toISOString().slice(0, 10);

  // Fetch all recorded days for this month
  const rows = db.prepare('SELECT * FROM daily_pnl_records WHERE date LIKE ? ORDER BY date ASC').all(`${ym}%`);

  const daysMap = {};
  for (const r of rows) {
    daysMap[r.date] = {
      ...r,
      status: r.net_pnl > 0 ? 'PROFIT' : r.net_pnl < 0 ? 'LOSS' : 'BREAKEVEN',
      is_today: r.date === today,
    };
  }

  // Inject/overlay live today's data if month is current month
  if (today.startsWith(ym)) {
    const todayLive = getTodayLiveAggregate();
    if (todayLive.trades_count > 0 || todayLive.net_pnl !== 0) {
      saveDaySummary(todayLive);
    }
    daysMap[today] = {
      ...todayLive,
      status: todayLive.net_pnl > 0 ? 'PROFIT' : todayLive.net_pnl < 0 ? 'LOSS' : 'BREAKEVEN',
      is_today: true,
    };
  }

  // Calculate monthly summary metrics
  let totalNetPnl = 0;
  let totalGrossPnl = 0;
  let totalCharges = 0;
  let greenDays = 0;
  let redDays = 0;
  let totalTrades = 0;
  let bestDay = null;
  let worstDay = null;

  for (const [d, data] of Object.entries(daysMap)) {
    if (data.trades_count > 0 || data.net_pnl !== 0) {
      totalNetPnl += data.net_pnl;
      totalGrossPnl += data.gross_pnl;
      totalCharges += data.charges;
      totalTrades += data.trades_count;

      if (data.net_pnl > 0) greenDays++;
      else if (data.net_pnl < 0) redDays++;

      if (!bestDay || data.net_pnl > bestDay.net_pnl) {
        bestDay = { date: d, net_pnl: data.net_pnl };
      }
      if (!worstDay || data.net_pnl < worstDay.net_pnl) {
        worstDay = { date: d, net_pnl: data.net_pnl };
      }
    }
  }

  const tradingDays = greenDays + redDays;
  const winRate = tradingDays > 0 ? Math.round((greenDays / tradingDays) * 1000) / 10 : 0;

  return {
    month: ym,
    days: daysMap,
    summary: {
      totalNetPnl: Math.round(totalNetPnl * 100) / 100,
      totalGrossPnl: Math.round(totalGrossPnl * 100) / 100,
      totalCharges: Math.round(totalCharges * 100) / 100,
      tradingDays,
      greenDays,
      redDays,
      totalTrades,
      winRatePct: winRate,
      bestDay,
      worstDay,
    },
  };
}

/**
 * Returns detailed history of all trades for a specific calendar date.
 */
function getDayDetails(date) {
  const targetDate = date || new Date().toISOString().slice(0, 10);

  // 1. Get record summary
  let daySummary = db.prepare('SELECT * FROM daily_pnl_records WHERE date = ?').get(targetDate);
  const today = new Date().toISOString().slice(0, 10);
  if (targetDate === today) {
    daySummary = getTodayLiveAggregate();
  }

  // 2. Get Strategy Trades for this day
  const strategyTrades = strategyDb.getStrategyTrades({ limit: 100 });
  const dayStratTrades = strategyTrades.filter((t) => (t.entry_time || t.created_at || '').startsWith(targetDate));

  // 3. Get Regular Trades for this day
  const allRegularTrades = dbModule.getTrades({ limit: 200 });
  const dayRegularTrades = allRegularTrades.filter((t) => (t.executed_at || '').startsWith(targetDate));

  // 4. Get Regular Orders for this day
  const allOrders = dbModule.getOrders({ limit: 200 });
  const dayOrders = allOrders.filter((o) => (o.created_at || '').startsWith(targetDate));

  return {
    date: targetDate,
    summary: daySummary || {
      date: targetDate,
      net_pnl: 0,
      gross_pnl: 0,
      charges: 0,
      trades_count: 0,
      win_trades: 0,
      loss_trades: 0,
      win_rate: 0,
      notes: 'No trades executed on this date',
    },
    strategyTrades: dayStratTrades,
    regularTrades: dayRegularTrades,
    orders: dayOrders,
  };
}

module.exports = {
  db,
  saveDaySummary,
  getMonthCalendar,
  getDayDetails,
  getTodayLiveAggregate,
  clearDailyPnlRecords,
};

