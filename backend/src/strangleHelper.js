// Helper utilities for the BANKNIFTY Strangle Strategy

const { calculateOptionCharges, estimateStrangleRoundtripCharges } = require('./charges.config');

/**
 * Derives CE and PE strikes for a Long Strangle given spot price and strike step.
 *
 * Rules:
 * - lower = floor(spot / step) * step
 * - upper = lower + step
 * - Buy CE at upper and PE at lower
 *   (e.g., spot 64245, step 100 -> 64300 CE and 64200 PE)
 * - If spot is exactly on a strike, PE uses that strike and CE uses the next
 *   (e.g., spot 52000, step 100 -> 52000 PE and 52100 CE)
 * - Also allow an offset in steps (e.g. 1 step further out on each side)
 *
 * @param {Object} params
 * @param {number} params.spot - Current index spot price
 * @param {number} params.strikeStep - Strike interval for the index (e.g., 100 for BANKNIFTY)
 * @param {number} params.offsetSteps - Additional steps out of the money (default 0)
 * @param {Array} [params.contracts] - Optional listed contracts array
 * @param {string} [params.expiry] - Optional target expiry date
 * @returns {Object} { lowerStrike, upperStrike, peStrike, ceStrike, isExactStrike, offsetSteps }
 */
function deriveStrangleStrikes({ spot, strikeStep = 100, offsetSteps = 0, contracts = null, expiry = null }) {
  const numSpot = Number(spot);
  const offset = Math.max(0, parseInt(offsetSteps, 10) || 0);

  if (isNaN(numSpot) || numSpot <= 0) {
    throw new Error(`Invalid spot price for strike derivation: ${spot}`);
  }

  // 1. Listed-Strike selection if contracts provided (handles uneven strikes for stocks)
  if (Array.isArray(contracts) && contracts.length > 0) {
    const forExp = expiry ? contracts.filter((c) => c.expiry === expiry) : contracts;
    const sortedStrikes = [...new Set(forExp.map((c) => c.strike))].sort((a, b) => a - b);
    if (sortedStrikes.length > 0) {
      let lowerIdx = 0;
      let upperIdx = sortedStrikes.length - 1;

      // Find largest strike <= spot
      for (let i = sortedStrikes.length - 1; i >= 0; i--) {
        if (sortedStrikes[i] <= numSpot) {
          lowerIdx = i;
          break;
        }
      }

      // Check if spot is exactly on a strike
      const exactMatch = sortedStrikes.find((s) => Math.abs(s - numSpot) < 0.001);
      const isExactStrike = exactMatch !== undefined;

      if (isExactStrike) {
        lowerIdx = sortedStrikes.indexOf(exactMatch);
        upperIdx = Math.min(sortedStrikes.length - 1, lowerIdx + 1);
      } else {
        // Find smallest strike > spot
        upperIdx = lowerIdx;
        for (let i = 0; i < sortedStrikes.length; i++) {
          if (sortedStrikes[i] > numSpot) {
            upperIdx = i;
            break;
          }
        }
      }

      // Apply offset further OTM
      const peIdx = Math.max(0, lowerIdx - offset);
      const ceIdx = Math.min(sortedStrikes.length - 1, upperIdx + offset);

      return {
        lowerStrike: sortedStrikes[lowerIdx],
        upperStrike: sortedStrikes[upperIdx],
        peStrike: sortedStrikes[peIdx],
        ceStrike: sortedStrikes[ceIdx],
        offsetSteps: offset,
        isExactStrike,
      };
    }
  }

  // 2. Mathematical derivation fallback
  const step = Number(strikeStep) || 100;
  const remainder = numSpot % step;
  const isExactStrike = Math.abs(remainder) < 0.0001 || Math.abs(remainder - step) < 0.0001;

  let lowerStrike;
  let upperStrike;

  if (isExactStrike) {
    // If spot is exactly on a strike, PE uses that strike and CE uses the next
    lowerStrike = Math.round(numSpot);
    upperStrike = lowerStrike + step;
  } else {
    lowerStrike = Math.floor(numSpot / step) * step;
    upperStrike = lowerStrike + step;
  }

  // Apply offset further OTM (PE moves down, CE moves up)
  const peStrike = lowerStrike - (offset * step);
  const ceStrike = upperStrike + (offset * step);

  return {
    lowerStrike,
    upperStrike,
    peStrike,
    ceStrike,
    offsetSteps: offset,
    isExactStrike,
  };
}

/**
 * Standard default settings for a Strangle strategy.
 */
function getDefaultStrategySettings() {
  return {
    instrument: 'BANKNIFTY',
    entry_time: '09:30:00', // IST
    expiry_rule: 'nearest', // 'nearest' | 'next' | 'YYYY-MM-DD'
    strike_offset_steps: 0,
    lots: 1,
    order_type: 'LIMIT', // 'LIMIT' | 'MARKET'
    limit_buffer_points: 2.0,
    fill_timeout_seconds: 15,
    run_once_per_day: true,
    exit_settings: {
      take_profit: { mode: 'NET_RUPEES', value: 1000 },
      stop_loss: { mode: 'NET_RUPEES', value: 600 },
      pnl_basis: 'COMBINED', // 'COMBINED' | 'PER_LEG'
      profit_lock: {
        enabled: false,
        lock_trigger: 1500, // when profit reaches 1500
        lock_stop: 500,     // move stop to 500
      },
      trailing_stop: {
        enabled: false,
        trail_start: 1200,    // after reaching 1200 profit
        trail_distance: 300,  // trail by 300
      },
      stop_grace_seconds: 15, // stop is not checked during grace window after entry
      valuation_price_source: 'BID', // 'BID' | 'LTP'
      square_off_time: '15:15:00', // IST auto square-off
    },
  };
}

/**
 * Computes PnL metrics for open legs given current valuation prices.
 *
 * @param {Object} params
 * @param {Array} params.legs - Array of leg objects { leg_type, qty, entry_price, current_price, exchange }
 * @returns {Object} PnL summary
 */
/**
 * Computes PnL metrics for legs given current valuation prices.
 * Properly accounts for open legs vs legs that were already closed.
 *
 * @param {Array} legs - Array of leg objects { leg_type, qty, entry_price, current_price, exit_price, status, exchange }
 * @returns {Object} PnL summary
 */
function calculateTradePnL(legs) {
  let grossPnl = 0;
  let totalEntryPremium = 0;
  let totalCurrentValuation = 0;
  let totalPoints = 0;
  let totalQty = 0;

  let totalBuyVal = 0;
  let totalSellVal = 0;
  const exchange = legs[0]?.exchange || 'NFO';

  const legMetrics = legs.map((leg) => {
    const qty = Number(leg.qty) || 0;
    const entryPrice = Number(leg.entry_price) || 0;
    const isClosed = leg.status === 'CLOSED';

    // If leg is closed, valuation is its locked exit_price
    let curPrice = entryPrice;
    if (isClosed) {
      curPrice = leg.exit_price != null ? Number(leg.exit_price) : (leg.ltp != null ? Number(leg.ltp) : entryPrice);
    } else {
      curPrice = Number(leg.current_price) !== undefined && leg.current_price !== null
        ? Number(leg.current_price)
        : (leg.ltp != null ? Number(leg.ltp) : entryPrice);
    }

    // For BUY legs, profit is (curPrice - entryPrice) * qty
    const legGross = Math.round((curPrice - entryPrice) * qty * 100) / 100;
    const legPoints = Math.round((curPrice - entryPrice) * 100) / 100;
    const legEntryVal = entryPrice * qty;
    const legCurVal = curPrice * qty;

    grossPnl += legGross;
    totalEntryPremium += legEntryVal;
    totalCurrentValuation += legCurVal;
    totalPoints += legPoints;
    totalQty += qty;

    totalBuyVal += legEntryVal;
    totalSellVal += legCurVal;

    return {
      leg_type: leg.leg_type,
      status: leg.status || 'OPEN',
      qty,
      entryPrice,
      curPrice,
      grossPnl: legGross,
      points: legPoints,
      entryVal: legEntryVal,
      curVal: legCurVal,
    };
  });

  // Calculate full estimated roundtrip charges
  const charges = calculateOptionCharges({
    buyValue: totalBuyVal,
    sellValue: totalSellVal,
    buyOrdersCount: legs.length,
    sellOrdersCount: legs.length,
    exchange,
  });

  const netPnl = Math.round((grossPnl - charges.totalCharges) * 100) / 100;
  const premiumPct = totalEntryPremium > 0 ? Math.round((grossPnl / totalEntryPremium) * 10000) / 100 : 0;

  return {
    grossPnl: Math.round(grossPnl * 100) / 100,
    netPnl,
    totalCharges: charges.totalCharges,
    chargesBreakdown: charges.breakdown,
    totalEntryPremium: Math.round(totalEntryPremium * 100) / 100,
    totalCurrentValuation: Math.round(totalCurrentValuation * 100) / 100,
    totalPoints: Math.round(totalPoints * 100) / 100,
    premiumPct,
    legMetrics,
  };
}

/**
 * Extracts the metric value according to mode (NET_RUPEES, GROSS_RUPEES, PREMIUM_PCT, POINTS)
 * for either the combined trade or a specific leg.
 */
function getMetricValue(mode = 'NET_RUPEES', pnlSummary, legMetric = null) {
  if (legMetric) {
    switch (mode) {
      case 'POINTS':
        return legMetric.points;
      case 'GROSS_RUPEES':
        return legMetric.grossPnl;
      case 'PREMIUM_PCT':
        return legMetric.entryVal > 0 ? Math.round((legMetric.grossPnl / legMetric.entryVal) * 10000) / 100 : 0;
      case 'NET_RUPEES':
      default: {
        // Approximate single-leg share of roundtrip charges
        const legShare = (pnlSummary.legMetrics?.length || 2) > 0 ? 1 / (pnlSummary.legMetrics.length || 2) : 0.5;
        const estLegCharges = Math.round((pnlSummary.totalCharges * legShare) * 100) / 100;
        return Math.round((legMetric.grossPnl - estLegCharges) * 100) / 100;
      }
    }
  }

  // Combined metrics
  switch (mode) {
    case 'POINTS':
      return pnlSummary.totalPoints;
    case 'GROSS_RUPEES':
      return pnlSummary.grossPnl;
    case 'PREMIUM_PCT':
      return pnlSummary.premiumPct;
    case 'NET_RUPEES':
    default:
      return pnlSummary.netPnl;
  }
}

/**
 * Evaluates all exit conditions for an open trade:
 * - Stop Grace Period
 * - 15:15 IST Square-off Time
 * - Profit Lock Trigger & Ratchet
 * - Trailing Stop Trigger & Dynamic Ratchet
 * - Take Profit in 4 modes (NET_RUPEES, GROSS_RUPEES, PREMIUM_PCT, POINTS)
 * - Stop Loss in 4 modes
 * - Bases: COMBINED and PER_LEG
 */
function evaluateTradeExitRules({ trade, pnlSummary, currentIstTime, nowTimestamp = null }) {
  if (!trade || (trade.status !== 'OPEN' && trade.status !== 'PAUSED')) {
    return { shouldExit: false, reason: null };
  }

  const now = nowTimestamp || Date.now();

  // 1. Check if exits are paused by user
  if (trade.pause_until && new Date(trade.pause_until).getTime() > now) {
    return { shouldExit: false, paused: true, pauseUntil: trade.pause_until };
  }

  const exitSettings = trade.exit_settings || {};
  const basis = exitSettings.pnl_basis || 'COMBINED';
  const tp = exitSettings.take_profit || { mode: 'NET_RUPEES', value: 1000 };
  const sl = exitSettings.stop_loss || { mode: 'NET_RUPEES', value: 600 };
  const lock = exitSettings.profit_lock;
  const trail = exitSettings.trailing_stop;
  const state = exitSettings.state || {};
  const stateUpdates = {};

  // 2. Check 15:15 IST Square-Off Time (active during intraday trading window up to 15:30)
  const squareOffTime = exitSettings.square_off_time || '15:15:00';
  if (currentIstTime && currentIstTime >= squareOffTime && currentIstTime <= '15:30:00') {
    return {
      shouldExit: true,
      exitReason: 'TIME',
      basis,
      legsToClose: 'ALL',
      message: `Square-off time ${squareOffTime} IST reached.`,
      stateUpdates,
    };
  }

  // 3. Check Stop Grace Period
  const entryTime = new Date(trade.entry_time).getTime();
  const elapsedSec = (now - entryTime) / 1000;
  const graceSec = Number(exitSettings.stop_grace_seconds) || 15;
  const inGracePeriod = elapsedSec < graceSec;

  // ----------------------------------------------------
  // Branch A: COMBINED BASIS
  // ----------------------------------------------------
  if (basis === 'COMBINED') {
    const currentProfit = getMetricValue(tp.mode, pnlSummary);

    // Track peak profit
    const prevPeak = state.peak_profit != null ? state.peak_profit : currentProfit;
    const peakProfit = Math.max(prevPeak, currentProfit);
    if (peakProfit !== state.peak_profit) {
      stateUpdates.peak_profit = peakProfit;
      state.peak_profit = peakProfit;
    }

    // Profit Lock Check
    let profitLocked = !!state.profit_locked;
    if (lock && lock.enabled) {
      const trigger = Number(lock.lock_trigger);
      if (!profitLocked && currentProfit >= trigger) {
        profitLocked = true;
        stateUpdates.profit_locked = true;
        stateUpdates.lock_stop_level = Number(lock.lock_stop);
        state.profit_locked = true;
        state.lock_stop_level = Number(lock.lock_stop);
      }
    }

    // Trailing Stop Check
    if (trail && trail.enabled) {
      const trailStart = Number(trail.trail_start);
      const trailDist = Number(trail.trail_distance);
      if (peakProfit >= trailStart) {
        const dynamicStop = Math.round((peakProfit - trailDist) * 100) / 100;
        stateUpdates.trailing_stop_level = dynamicStop;
        state.trailing_stop_level = dynamicStop;
      }
    }

    // Trigger Evaluation:
    // 1. Take Profit
    if (currentProfit >= Number(tp.value)) {
      return {
        shouldExit: true,
        exitReason: 'TAKE_PROFIT',
        basis: 'COMBINED',
        legsToClose: 'ALL',
        currentProfit,
        threshold: tp.value,
        mode: tp.mode,
        stateUpdates,
      };
    }

    // If in grace period, skip checking stops
    if (!inGracePeriod) {
      // 2. Trailing Stop Exit
      if (trail && trail.enabled && state.trailing_stop_level != null) {
        if (currentProfit <= state.trailing_stop_level) {
          return {
            shouldExit: true,
            exitReason: 'TRAILING',
            basis: 'COMBINED',
            legsToClose: 'ALL',
            currentProfit,
            threshold: state.trailing_stop_level,
            mode: tp.mode,
            stateUpdates,
          };
        }
      }

      // 3. Profit Lock Exit
      if (lock && lock.enabled && profitLocked && state.lock_stop_level != null) {
        if (currentProfit <= state.lock_stop_level) {
          return {
            shouldExit: true,
            exitReason: 'PROFIT_LOCK',
            basis: 'COMBINED',
            legsToClose: 'ALL',
            currentProfit,
            threshold: state.lock_stop_level,
            mode: tp.mode,
            stateUpdates,
          };
        }
      }

      // 4. Standard Stop Loss Exit
      const slThreshold = -Math.abs(Number(sl.value));
      if (currentProfit <= slThreshold) {
        return {
          shouldExit: true,
          exitReason: 'STOP_LOSS',
          basis: 'COMBINED',
          legsToClose: 'ALL',
          currentProfit,
          threshold: slThreshold,
          mode: sl.mode,
          stateUpdates,
        };
      }
    }

    return {
      shouldExit: false,
      inGracePeriod,
      currentProfit,
      stateUpdates,
    };
  }

  // ----------------------------------------------------
  // Branch B: PER_LEG BASIS
  // ----------------------------------------------------
  const legsToClose = [];

  for (const leg of (pnlSummary.legMetrics || [])) {
    // Check if this leg is still open in trade
    const dbLeg = trade.legs?.find((l) => l.leg_type === leg.leg_type);
    if (dbLeg && dbLeg.status !== 'OPEN') continue;

    const legProfit = getMetricValue(tp.mode, pnlSummary, leg);

    // Leg Take Profit
    if (legProfit >= Number(tp.value)) {
      legsToClose.push({
        leg_type: leg.leg_type,
        exitReason: 'TAKE_PROFIT',
        profit: legProfit,
      });
      continue;
    }

    // Leg Stop Loss (checked outside grace period)
    if (!inGracePeriod) {
      const legSlThreshold = -Math.abs(Number(sl.value));
      if (legProfit <= legSlThreshold) {
        legsToClose.push({
          leg_type: leg.leg_type,
          exitReason: 'STOP_LOSS',
          profit: legProfit,
        });
      }
    }
  }

  if (legsToClose.length > 0) {
    return {
      shouldExit: true,
      basis: 'PER_LEG',
      legsToClose,
      stateUpdates,
    };
  }

  return {
    shouldExit: false,
    inGracePeriod,
    stateUpdates,
  };
}

module.exports = {
  deriveStrangleStrikes,
  getDefaultStrategySettings,
  calculateTradePnL,
  getMetricValue,
  evaluateTradeExitRules,
};

