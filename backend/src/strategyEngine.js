// BANKNIFTY Strangle Strategy Execution & Evaluation Engine
// Manages PAPER entry execution, one-leg-failure safeguards, real-time P&L tracking,
// and automated exits (TP/SL across 4 modes, Profit Lock, Trailing Stop, Grace Period, 15:15 IST Square-off).

const strategyDb = require('./strategyDb');
const {
  deriveStrangleStrikes,
  calculateTradePnL,
  evaluateTradeExitRules,
  getMetricValue,
} = require('./strangleHelper');
const { INSTRUMENTS } = require('./instruments.config');

let engineDeps = {
  getIndexData: () => ({}),
  getUnderlyingData: (k) => null,
  getTicks: () => new Map(),
  placeOrder: null,
  getInstrument: () => null,
  broadcast: () => {},
};

// Concurrency locks to guarantee idempotency and prevent double exits
const exitingTrades = new Set();
const exitingLegs = new Set();

let schedulerInterval = null;
let evaluatorInterval = null;

function initStrategyEngine({ getIndexData, getUnderlyingData, getTicks, placeOrder, getInstrument, broadcast }) {
  engineDeps.getIndexData = getIndexData || engineDeps.getIndexData;
  engineDeps.getUnderlyingData = getUnderlyingData || engineDeps.getUnderlyingData;
  engineDeps.getTicks = getTicks || engineDeps.getTicks;
  engineDeps.placeOrder = placeOrder || engineDeps.placeOrder;
  engineDeps.getInstrument = getInstrument || engineDeps.getInstrument;
  engineDeps.broadcast = broadcast || engineDeps.broadcast;

  startStrategyScheduler();
}

/**
 * Triggers entry execution for a Strangle strategy.
 * Works seamlessly for ANY underlying (Indices and F&O Stocks) with uneven strike gaps.
 * Uses listed-strike picker, derives CE (above spot) and PE (below spot),
 * enforces one-leg failure protection, and captures audit trail.
 */
async function triggerStrategyEntry(strategyId, {
  forceSpot = null,
  mode = 'PAPER',
  underlying = null,
  expiry = null,
  lots = null,
  customExitSettings = null,
} = {}) {
  const strat = strategyDb.getStrategyById(strategyId);
  if (!strat) throw new Error(`Strategy ${strategyId} not found`);

  const instrumentKey = (underlying || strat.instrument || 'BANKNIFTY').toUpperCase();
  const uData = (engineDeps.getUnderlyingData ? engineDeps.getUnderlyingData(instrumentKey) : null)
    || engineDeps.getIndexData()[instrumentKey]
    || {};

  const currentSpot = forceSpot !== null ? Number(forceSpot) : (uData.spot || engineDeps.getIndexData()[instrumentKey]?.spot);

  if (!currentSpot || isNaN(currentSpot) || currentSpot <= 0) {
    throw new Error(`Cannot enter strategy: live spot for ${instrumentKey} is unavailable or zero. (Spot: ${currentSpot})`);
  }

  // 1. Select expiry
  const availableExpiries = uData.expiries || engineDeps.getIndexData()[instrumentKey]?.expiries || [];
  if (availableExpiries.length === 0) {
    throw new Error(`No option expiries found for ${instrumentKey}`);
  }

  let selectedExpiry = (expiry && availableExpiries.includes(expiry)) ? expiry : availableExpiries[0];
  if (!expiry) {
    if (strat.expiry_rule === 'next' && availableExpiries.length > 1) {
      selectedExpiry = availableExpiries[1];
    } else if (strat.expiry_rule && strat.expiry_rule !== 'nearest' && strat.expiry_rule !== 'next') {
      if (availableExpiries.includes(strat.expiry_rule)) {
        selectedExpiry = strat.expiry_rule;
      }
    }
  }

  // 2. Derive strikes from listed contracts (handles uneven gaps!)
  const contracts = uData.contracts || engineDeps.getIndexData()[instrumentKey]?.contracts || [];
  const strikes = deriveStrangleStrikes({
    spot: currentSpot,
    strikeStep: uData.strikeStep || 100,
    offsetSteps: strat.strike_offset_steps || 0,
    contracts,
    expiry: selectedExpiry,
  });

  // 3. Resolve lot size and quantity
  const universe = require('./universe');
  const uMeta = universe.getUnderlying ? universe.getUnderlying(instrumentKey) : null;
  const lotSize = (uMeta && uMeta.lotSizeByExpiry && uMeta.lotSizeByExpiry[selectedExpiry])
    || uMeta?.currentLotSize
    || uMeta?.defaultLotSize
    || uData.lotSize
    || 1;
  const numLots = Math.max(1, parseInt(lots || strat.lots, 10) || 1);
  const totalQty = numLots * lotSize;

  // 4. Find CE and PE contracts
  const expiryContracts = contracts.filter((c) => c.expiry === selectedExpiry);

  const ceContract = expiryContracts.find(
    (c) => c.strike === strikes.ceStrike && (c.type === 'CE' || c.optionType === 'CE' || c.symbol.endsWith('CE'))
  );
  const peContract = expiryContracts.find(
    (c) => c.strike === strikes.peStrike && (c.type === 'PE' || c.optionType === 'PE' || c.symbol.endsWith('PE'))
  );

  if (!ceContract) {
    throw new Error(`CE contract for strike ${strikes.ceStrike} on expiry ${selectedExpiry} not found for ${instrumentKey}`);
  }
  if (!peContract) {
    throw new Error(`PE contract for strike ${strikes.peStrike} on expiry ${selectedExpiry} not found for ${instrumentKey}`);
  }

  if (!engineDeps.placeOrder) {
    throw new Error('placeOrder dependency is not initialized in strategy engine');
  }

  console.log(`[STRATEGY ENTRY] Initiating Strangle for ${instrumentKey} | Spot: ${currentSpot} | CE: ${ceContract.symbol} (${strikes.ceStrike}) | PE: ${peContract.symbol} (${strikes.peStrike}) | Lots: ${numLots} (Qty: ${totalQty})`);

  // Calculate limit price with buffer if order type is LIMIT
  let ceLimitPrice = null;
  let peLimitPrice = null;
  const buffer = Number(strat.limit_buffer_points) || 2.0;

  if (strat.order_type === 'LIMIT') {
    const ticks = engineDeps.getTicks();
    const ceTick = ticks.get(`${ceContract.exchange}:${ceContract.token}`) || ticks.get(String(ceContract.token));
    const peTick = ticks.get(`${peContract.exchange}:${peContract.token}`) || ticks.get(String(peContract.token));
    const fallbackPrice = Math.max(5, Math.round(currentSpot * 0.015 * 100) / 100);
    const ceBase = ceTick?.ltp || fallbackPrice;
    const peBase = peTick?.ltp || fallbackPrice;
    ceLimitPrice = Math.round((ceBase + buffer) * 100) / 100;
    peLimitPrice = Math.round((peBase + buffer) * 100) / 100;
  }

  let ceOrderResult = null;
  let peOrderResult = null;

  // 4. Place CE Leg Order
  try {
    ceOrderResult = await Promise.resolve(engineDeps.placeOrder({
      symbol: ceContract.symbol,
      token: String(ceContract.token),
      exchange: ceContract.exchange || 'NFO',
      side: 'BUY',
      qty: totalQty,
      orderType: strat.order_type || 'LIMIT',
      price: ceLimitPrice,
      product: 'INTRADAY',
      source: 'strategy',
    }));
  } catch (err) {
    console.error(`[STRATEGY ENTRY FAILED] CE leg order rejected: ${err.message}`);
    throw new Error(`Strategy entry aborted: CE leg failed - ${err.message}`);
  }

  // 5. Place PE Leg Order with One-Leg-Failure Safeguard
  try {
    peOrderResult = await Promise.resolve(engineDeps.placeOrder({
      symbol: peContract.symbol,
      token: String(peContract.token),
      exchange: peContract.exchange || 'NFO',
      side: 'BUY',
      qty: totalQty,
      orderType: strat.order_type || 'LIMIT',
      price: peLimitPrice,
      product: 'INTRADAY',
      source: 'strategy',
    }));
  } catch (err) {
    console.error(`[CRITICAL] PE leg failed after CE filled: ${err.message}. Triggering emergency square-off for CE leg!`);

    // Square off the filled CE leg immediately
    try {
      await Promise.resolve(engineDeps.placeOrder({
        symbol: ceContract.symbol,
        token: String(ceContract.token),
        exchange: ceContract.exchange || 'NFO',
        side: 'SELL',
        qty: totalQty,
        orderType: 'MARKET',
        price: ceLimitPrice || ceOrderResult?.order?.avg_price || null,
        product: 'INTRADAY',
        source: 'strategy_emergency_close',
      }));
      console.log(`[SAFEGUARD] Successfully squared off CE leg (${ceContract.symbol}) to prevent naked exposure.`);
    } catch (squareErr) {
      console.error(`[ALERT] Failed to square off CE leg automatically: ${squareErr.message}`);
    }

    throw new Error(`ENTRY_FAILED: PE leg failed (${err.message}). CE leg was automatically closed to protect capital.`);
  }

  // 6. Both legs filled successfully -> Create Strategy Trade record with settings snapshot
  const legs = [
    {
      leg_type: 'CE',
      symbol: ceContract.symbol,
      token: ceContract.token,
      exchange: ceContract.exchange || 'NFO',
      strike: strikes.ceStrike,
      side: 'BUY',
      qty: totalQty,
      entry_price: ceOrderResult.order.avg_price || ceOrderResult.order.price || 0,
      ltp: ceOrderResult.order.avg_price || 0,
      bid: ceOrderResult.order.avg_price || 0,
      order_id: ceOrderResult.order.order_id,
    },
    {
      leg_type: 'PE',
      symbol: peContract.symbol,
      token: peContract.token,
      exchange: peContract.exchange || 'NFO',
      strike: strikes.peStrike,
      side: 'BUY',
      qty: totalQty,
      entry_price: peOrderResult.order.avg_price || peOrderResult.order.price || 0,
      ltp: peOrderResult.order.avg_price || 0,
      bid: peOrderResult.order.avg_price || 0,
      order_id: peOrderResult.order.order_id,
    },
  ];

  const strategyTrade = strategyDb.createStrategyTrade({
    strategyId: strat.id,
    instrument: instrumentKey,
    entrySpot: currentSpot,
    strikeStep: uData.strikeStep || 100,
    mode,
    legs,
    customExitSettings,
  });

  // Update strategy last run date
  strategyDb.updateStrategy(strat.id, {
    last_run_date: new Date().toISOString().slice(0, 10),
  });

  console.log(`[STRATEGY ENTRY SUCCESS] Created trade ${strategyTrade.trade_id} with CE @ ₹${legs[0].entry_price} & PE @ ₹${legs[1].entry_price}`);

  // Broadcast update
  engineDeps.broadcast({
    type: 'strategy_trade_opened',
    trade: strategyTrade,
  });

  return strategyTrade;
}

/**
 * Executes square-off for a single leg with automatic retry (1 retry on failure).
 * Returns { success, order, exitPrice, error }
 */
async function executeLegExit(leg, maxRetries = 1) {
  let attempts = 0;
  let lastError = null;

  while (attempts <= maxRetries) {
    try {
      const orderResult = await Promise.resolve(engineDeps.placeOrder({
        symbol: leg.symbol,
        token: String(leg.token),
        exchange: leg.exchange || 'NFO',
        side: 'SELL',
        qty: leg.qty,
        orderType: 'MARKET',
        price: leg.ltp || leg.entry_price || null,
        product: 'INTRADAY',
        source: 'strategy_exit',
      }));
      const filledOrder = orderResult?.order;
      const exitPrice = filledOrder?.avg_price || filledOrder?.price || leg.ltp || leg.entry_price;
      return {
        success: true,
        order: filledOrder,
        exitPrice,
      };
    } catch (err) {
      lastError = err;
      attempts++;
      if (attempts <= maxRetries) {
        console.warn(`[EXIT RETRY] Retrying exit for ${leg.symbol} (attempt ${attempts}): ${err.message}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  console.error(`[CRITICAL ALERT] Failed to exit leg ${leg.symbol} after retry: ${lastError?.message}`);
  engineDeps.broadcast({
    type: 'strategy_alert',
    level: 'CRITICAL',
    message: `Leg ${leg.symbol} square-off failed after retry: ${lastError?.message}`,
    trade_id: leg.trade_id,
  });

  return {
    success: false,
    error: lastError?.message,
    exitPrice: leg.ltp || leg.entry_price,
  };
}

/**
 * Closes an open strategy trade by squaring off all open legs.
 * Idempotent: Can only execute once per trade; subsequent calls return the closed trade.
 */
async function closeStrategyTrade(tradeId, { exitReason = 'MANUAL' } = {}) {
  const trade = strategyDb.getStrategyTradeById(tradeId);
  if (!trade) throw new Error(`Trade ${tradeId} not found`);
  if (trade.status === 'CLOSED') return trade;

  if (exitingTrades.has(tradeId)) {
    console.warn(`[EXIT GUARD] Trade ${tradeId} is already in the process of exiting.`);
    return trade;
  }

  exitingTrades.add(tradeId);
  try {
    console.log(`[STRATEGY EXIT] Closing trade ${tradeId} | Reason: ${exitReason}`);

    // Square off all open legs with retry
    for (const leg of trade.legs) {
      if (leg.status === 'OPEN' && leg.qty > 0) {
        const exitRes = await executeLegExit(leg, 1);
        strategyDb.closeStrategyLeg(tradeId, leg.leg_type, {
          exitPrice: exitRes.exitPrice,
          exitOrderId: exitRes.order?.order_id,
          exitReason,
        });
      }
    }

    const closed = strategyDb.closeStrategyTrade(tradeId, { exitReason });

    engineDeps.broadcast({
      type: 'strategy_trade_closed',
      trade: closed,
    });

    return closed;
  } finally {
    exitingTrades.delete(tradeId);
  }
}

/**
 * Closes a single leg (e.g. CE or PE only) for PER_LEG exits or user manual action.
 */
async function closeStrategyTradeLeg(tradeId, legType, { exitReason = 'LEG_EXIT' } = {}) {
  const lockKey = `${tradeId}:${legType}`;
  if (exitingLegs.has(lockKey)) {
    console.warn(`[EXIT GUARD] Leg ${lockKey} is already exiting.`);
    return strategyDb.getStrategyTradeById(tradeId);
  }

  const trade = strategyDb.getStrategyTradeById(tradeId);
  if (!trade) throw new Error(`Trade ${tradeId} not found`);

  const leg = trade.legs.find((l) => l.leg_type === legType);
  if (!leg) throw new Error(`Leg ${legType} not found in trade ${tradeId}`);
  if (leg.status !== 'OPEN') return trade;

  exitingLegs.add(lockKey);
  try {
    console.log(`[STRATEGY LEG EXIT] Closing ${legType} leg of trade ${tradeId} | Reason: ${exitReason}`);
    const exitRes = await executeLegExit(leg, 1);
    const updatedTrade = strategyDb.closeStrategyLeg(tradeId, legType, {
      exitPrice: exitRes.exitPrice,
      exitOrderId: exitRes.order?.order_id,
      exitReason,
    });

    engineDeps.broadcast({
      type: 'strategy_leg_closed',
      trade: updatedTrade,
      legType,
      exitReason,
    });

    return updatedTrade;
  } finally {
    exitingLegs.delete(lockKey);
  }
}

/**
 * Pauses automated exits (TP/SL/Lock/Trailing) for a given number of minutes.
 */
function pauseTradeExits(tradeId, minutes = 5) {
  const pauseUntil = new Date(Date.now() + minutes * 60 * 1000).toISOString();
  const trade = strategyDb.setTradePause(tradeId, pauseUntil);
  engineDeps.broadcast({
    type: 'strategy_trade_paused',
    trade_id: tradeId,
    pause_until: pauseUntil,
  });
  return trade;
}

/**
 * Resumes automated exits for a trade.
 */
function resumeTradeExits(tradeId) {
  const trade = strategyDb.setTradePause(tradeId, null);
  engineDeps.broadcast({
    type: 'strategy_trade_resumed',
    trade_id: tradeId,
  });
  return trade;
}

/**
 * Evaluates live P&L and checks automated exit triggers for all open strategy trades.
 * Runs on every price tick and continuously on a 1-second safety net timer.
 */
async function evaluateOpenTrades({ checkExits = true, nowTimestamp = null, currentIstTime = null } = {}) {
  const openTrades = strategyDb.getStrategyTrades({ status: 'OPEN' });
  const pausedTrades = strategyDb.getStrategyTrades({ status: 'PAUSED' });
  const activeTrades = [...openTrades, ...pausedTrades];

  if (activeTrades.length === 0) return [];

  const ticks = engineDeps.getTicks();
  const updatedTrades = [];
  const nowIst = currentIstTime || getCurrentIstTime();
  const nowMs = nowTimestamp || Date.now();

  for (const trade of activeTrades) {
    if (exitingTrades.has(trade.trade_id)) continue;

    const valuationSource = trade.exit_settings?.valuation_price_source || 'BID';

    const enrichedLegs = trade.legs.map((leg) => {
      const tick = ticks.get(`${leg.exchange}:${leg.token}`) || ticks.get(String(leg.token));
      const curLtp = tick?.ltp != null ? tick.ltp : (leg.ltp || leg.entry_price);
      const curBid = tick?.depth?.buy?.[0]?.price != null
        ? (tick.depth.buy[0].price / 100)
        : (tick?.bid != null ? tick.bid : curLtp);
      const valuationPrice = valuationSource === 'BID' ? curBid : curLtp;

      if (leg.status === 'OPEN') {
        strategyDb.updateLegTicks(trade.trade_id, leg.leg_type, { ltp: curLtp, bid: curBid });
      }

      return {
        ...leg,
        current_price: valuationPrice,
        ltp: curLtp,
        bid: curBid,
      };
    });

    const pnl = calculateTradePnL(enrichedLegs);
    strategyDb.updateTradePnLValuation(trade.trade_id, {
      grossPnl: pnl.grossPnl,
      netPnl: pnl.netPnl,
      totalCharges: pnl.totalCharges,
    });

    // Automated exit condition evaluation
    if (checkExits && trade.status === 'OPEN') {
      const decision = evaluateTradeExitRules({
        trade,
        pnlSummary: pnl,
        currentIstTime: nowIst,
        nowTimestamp: nowMs,
      });

      // Persist ratcheted state updates (peak profit, profit lock, trailing stop)
      if (decision.stateUpdates && Object.keys(decision.stateUpdates).length > 0) {
        strategyDb.updateTradeRuntimeState(trade.trade_id, decision.stateUpdates);
      }

      // Execute automated exits if triggered
      if (decision.shouldExit) {
        if (decision.basis === 'PER_LEG') {
          for (const item of (decision.legsToClose || [])) {
            await closeStrategyTradeLeg(trade.trade_id, item.leg_type, { exitReason: item.exitReason });
          }
        } else {
          // COMBINED
          console.log(`[EXIT TRIGGER] Strangle ${trade.trade_id} triggered ${decision.exitReason} (${trade.exit_settings?.take_profit?.mode || 'NET_RUPEES'}: ${decision.currentProfit})`);
          await closeStrategyTrade(trade.trade_id, { exitReason: decision.exitReason });
        }
      }
    }

    const freshTrade = strategyDb.getStrategyTradeById(trade.trade_id);
    if (freshTrade) {
      updatedTrades.push({
        ...freshTrade,
        pnlSummary: pnl,
      });
    }
  }

  return updatedTrades;
}

/**
 * Handles incoming market tick for real-time evaluation.
 */
function handleTick(token, ltp, bid = null) {
  evaluateOpenTrades({ checkExits: true });
}

// ---------------- TIME-BASED SCHEDULER & EVALUATOR SAFETY NET ----------------

function getCurrentIstTime() {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false });
}

function getCurrentIstDate() {
  const d = new Date();
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function timeStringToSeconds(t) {
  const [h, m, s] = (t || '00:00:00').split(':').map(Number);
  return (h || 0) * 3600 + (m || 0) * 60 + (s || 0);
}

async function checkScheduledEntries() {
  const strategies = strategyDb.getStrategies();
  const nowTime = getCurrentIstTime();
  const today = getCurrentIstDate();
  const nowSec = timeStringToSeconds(nowTime);

  for (const strat of strategies) {
    if (!strat.enabled) continue;
    if (strat.run_once_per_day && strat.last_run_date === today) continue;

    const entrySec = timeStringToSeconds(strat.entry_time || '09:30:00');
    const diff = nowSec - entrySec;

    // Entry window: from entry_time up to entry_time + 60 seconds
    if (diff >= 0 && diff <= 60) {
      const instrumentKey = strat.instrument || 'BANKNIFTY';
      const indexData = engineDeps.getIndexData()[instrumentKey] || {};
      const spot = indexData.spot;

      if (spot && spot > 0) {
        console.log(`[SCHEDULE TRIGGER] Auto-executing ${strat.name} at IST ${nowTime} | Spot: ${spot}`);
        try {
          await triggerStrategyEntry(strat.id);
        } catch (err) {
          console.error(`[SCHEDULE TRIGGER ERROR] Auto-entry failed: ${err.message}`);
        }
      }
    } else if (diff > 60 && strat.last_run_date !== today) {
      // Past entry window without spot -> skip today
      console.log(`[SCHEDULE GUARD] ${strat.name}: No live spot received by ${strat.entry_time} + 60s. Skipping for today (${today}).`);
      strategyDb.updateStrategy(strat.id, { last_run_date: today });
    }
  }
}

function startStrategyScheduler() {
  if (!schedulerInterval) {
    schedulerInterval = setInterval(checkScheduledEntries, 1000);
  }
  if (!evaluatorInterval) {
    // 1-second safety net evaluator loop
    evaluatorInterval = setInterval(async () => {
      try {
        await evaluateOpenTrades({ checkExits: true });
      } catch (err) {
        console.error('[EVALUATOR SAFETY NET ERROR]', err.message);
      }
    }, 1000);
  }
}

function stopStrategyScheduler() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
  if (evaluatorInterval) {
    clearInterval(evaluatorInterval);
    evaluatorInterval = null;
  }
}

function getActiveTradesSnapshot() {
  const openTrades = strategyDb.getStrategyTrades({ status: 'OPEN' });
  const pausedTrades = strategyDb.getStrategyTrades({ status: 'PAUSED' });
  return [...openTrades, ...pausedTrades];
}

module.exports = {
  initStrategyEngine,
  triggerStrategyEntry,
  evaluateOpenTrades,
  getActiveTradesSnapshot,
  closeStrategyTrade,
  closeStrategyTradeLeg,
  pauseTradeExits,
  resumeTradeExits,
  handleTick,
  checkScheduledEntries,
  startStrategyScheduler,
  stopStrategyScheduler,
  getCurrentIstTime,
  getCurrentIstDate,
};
