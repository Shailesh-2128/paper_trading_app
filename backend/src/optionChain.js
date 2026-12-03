// Generic Option Chain Parser and Strike Picker for ANY Underlying (Indices and F&O Stocks)
// Supports uneven strikes, listed-strike lookup, bid/ask depth, liquidity flags, and PCR modeling.

const universe = require('./universe');

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

// "28NOV2026" -> "2026-11-28"
function parseExpiry(s) {
  if (!s || s.length < 9) return null;
  const d = Number(s.slice(0, 2));
  const m = MONTHS[s.slice(2, 5).toUpperCase()];
  const y = Number(s.slice(5));
  if (isNaN(d) || m === undefined || isNaN(y)) return null;
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
}

/**
 * Parses option contracts for ANY specified underlying (Index or F&O Stock).
 * Matches OPTIDX or OPTSTK contracts in NFO or BFO.
 *
 * @param {Array} master - Scrip master array
 * @param {string|Object} underlyingKey - Underlying key (e.g. 'KOTAKBANK', 'RELIANCE', 'BANKNIFTY')
 * @returns {Array} List of parsed option contract objects
 */
function parseOptions(master, underlyingKey) {
  const key = (typeof underlyingKey === 'string' ? underlyingKey : (underlyingKey?.key || underlyingKey?.name || 'BANKNIFTY')).toUpperCase();
  const today = new Date().toISOString().slice(0, 10);

  // Look up underlying profile from universe if available
  const u = universe.getUnderlying ? universe.getUnderlying(key) : null;
  const optExchange = u?.optionExchange || (key === 'SENSEX' || key === 'BANKEX' ? 'BFO' : 'NFO');

  return master
    .filter((r) => {
      if (!r.name || r.name.toUpperCase() !== key) return false;
      if (r.exch_seg !== optExchange) return false;
      return r.instrumenttype === 'OPTIDX' || r.instrumenttype === 'OPTSTK';
    })
    .map((r) => ({
      token: String(r.token),
      symbol: r.symbol,
      underlying: key,
      exchange: r.exch_seg,
      expiry: parseExpiry(r.expiry),
      strike: Number(r.strike) / 100, // scrip master stores strike x 100
      type: r.symbol.endsWith('CE') ? 'CE' : 'PE',
      lot: Number(r.lotsize),
      tickSize: Number(r.tick_size || 5) / 100,
    }))
    .filter((r) => r.expiry && r.expiry >= today);
}

// Backward compatibility alias for BANKNIFTY
function parseBankNiftyOptions(master) {
  return parseOptions(master, 'BANKNIFTY');
}

/**
 * Extracts sorted unique expiries from parsed contracts
 */
function expiriesOf(contracts) {
  return [...new Set(contracts.map((c) => c.expiry).filter(Boolean))].sort();
}

/**
 * Derives median strike interval from listed contracts (for information/display only).
 * Note: Never use this to calculate strikes! Always use actual listed strikes.
 */
function deriveStrikeStep(contracts) {
  if (!contracts || contracts.length < 2) return 100;
  const strikes = [...new Set(contracts.map((c) => c.strike))].sort((a, b) => a - b);
  if (strikes.length < 2) return 100;
  const diffCounts = new Map();
  for (let i = 1; i < strikes.length; i++) {
    const diff = Math.round((strikes[i] - strikes[i - 1]) * 100) / 100;
    if (diff > 0) {
      diffCounts.set(diff, (diffCounts.get(diff) || 0) + 1);
    }
  }
  let bestStep = 100;
  let maxCount = -1;
  for (const [step, count] of diffCounts.entries()) {
    if (count > maxCount) {
      maxCount = count;
      bestStep = step;
    }
  }
  return bestStep;
}

/**
 * Picks strikes from the actual sorted list of listed strikes for the chosen expiry.
 * Handles uneven strike gaps safely: picks "next below spot" and "next above spot"
 * directly from the listed strikes without any fixed step assumption.
 * Slices 10 to 12 strikes each side of spot.
 *
 * @param {Array} contracts - All parsed contracts for the underlying
 * @param {string} expiry - Target expiry date (YYYY-MM-DD)
 * @param {number} spot - Current live cash spot price
 * @param {number} n - Number of strikes to include on each side of ATM (default 12)
 * @returns {Object} { contracts, strikes, visibleStrikes, centerStrike, centerIndex, nextBelowSpot, nextAboveSpot }
 */
function pickStrikes(contracts, expiry, spot, n = 12) {
  const forExpiry = contracts.filter((c) => c.expiry === expiry);
  if (forExpiry.length === 0) {
    return {
      contracts: [],
      strikes: [],
      visibleStrikes: [],
      centerStrike: null,
      centerIndex: -1,
      nextBelowSpot: null,
      nextAboveSpot: null,
    };
  }

  // Sorted unique strikes from actual listed contracts (handles uneven strike spacing)
  const strikes = [...new Set(forExpiry.map((c) => c.strike))].sort((a, b) => a - b);
  if (strikes.length === 0) {
    return {
      contracts: [],
      strikes: [],
      visibleStrikes: [],
      centerStrike: null,
      centerIndex: -1,
      nextBelowSpot: null,
      nextAboveSpot: null,
    };
  }

  const numSpot = Number(spot);
  let centerIdx = Math.floor(strikes.length / 2);
  let nextBelow = null;
  let nextAbove = null;

  if (numSpot && !isNaN(numSpot) && numSpot > 0) {
    // 1. Find ATM strike: closest listed strike to spot
    centerIdx = 0;
    let minDiff = Math.abs(strikes[0] - numSpot);
    for (let i = 1; i < strikes.length; i++) {
      const diff = Math.abs(strikes[i] - numSpot);
      if (diff < minDiff) {
        minDiff = diff;
        centerIdx = i;
      }
    }

    // 2. Next strike below spot: largest listed strike <= spot
    for (let i = strikes.length - 1; i >= 0; i--) {
      if (strikes[i] <= numSpot) {
        nextBelow = strikes[i];
        break;
      }
    }
    if (nextBelow === null) nextBelow = strikes[0];

    // 3. Next strike above spot: smallest listed strike >= spot
    for (let i = 0; i < strikes.length; i++) {
      if (strikes[i] > numSpot) {
        nextAbove = strikes[i];
        break;
      }
    }
    if (nextAbove === null) nextAbove = strikes[strikes.length - 1];

    // Exact on strike check
    const exactMatch = strikes.find((s) => Math.abs(s - numSpot) < 0.001);
    if (exactMatch !== undefined) {
      nextBelow = exactMatch;
      const exactIdx = strikes.indexOf(exactMatch);
      nextAbove = exactIdx + 1 < strikes.length ? strikes[exactIdx + 1] : exactMatch;
    }
  }

  // Slice visible window: n strikes below and n strikes above center
  const startIdx = Math.max(0, centerIdx - n);
  const endIdx = Math.min(strikes.length, centerIdx + n + 1);
  const visibleStrikes = new Set(strikes.slice(startIdx, endIdx));

  return {
    contracts: forExpiry.filter((c) => visibleStrikes.has(c.strike)),
    strikes,
    visibleStrikes: Array.from(visibleStrikes),
    centerStrike: strikes[centerIdx],
    centerIndex: centerIdx,
    nextBelowSpot: nextBelow,
    nextAboveSpot: nextAbove,
  };
}

/**
 * Builds the complete option chain matrix for the selected contracts.
 * Populates OI, OI Change, Volume, Bid, Ask, LTP, Spread % and Liquidity warning flags.
 * Computes Totals and PCR across visible strikes.
 *
 * @param {Array} contracts - Selected visible contracts
 * @param {Map} ticks - Live ticks map
 * @param {Object} liquidityConfig - Illiquidity thresholds (spread %, minVolume, minOi)
 * @returns {Object} { rows, summary }
 */
function buildChain(contracts, ticks, liquidityConfig = { maxSpreadPct: 3.0, minVolume: 100, minOi: 50 }) {
  const rows = new Map();

  let totalCeOi = 0;
  let totalPeOi = 0;
  let totalCeOiChange = 0;
  let totalPeOiChange = 0;
  let totalCeVolume = 0;
  let totalPeVolume = 0;

  for (const c of contracts) {
    if (!rows.has(c.strike)) {
      rows.set(c.strike, { strike: c.strike, ce: null, pe: null });
    }

    const t = ticks.get(`${c.exchange}:${c.token}`) || ticks.get(String(c.token)) || {};
    const ltp = t.ltp != null ? Number(t.ltp) : null;
    const oi = Number(t.oi || t.open_interest || 0);
    const oiChange = Number(t.oi_change || t.open_interest_change || 0);
    const volume = Number(t.volume || t.volume_trade_for_the_day || 0);

    // Extract bid and ask from feed depth or tick
    let bid = t.bid != null ? Number(t.bid) : null;
    let ask = t.ask != null ? Number(t.ask) : null;
    if (bid == null && t.depth?.buy?.[0]?.price) {
      bid = Number(t.depth.buy[0].price) / 100;
    }
    if (ask == null && t.depth?.sell?.[0]?.price) {
      ask = Number(t.depth.sell[0].price) / 100;
    }

    // Liquidity Analysis
    let spreadPct = null;
    if (ltp != null && ltp > 0 && bid != null && ask != null && ask >= bid) {
      spreadPct = Math.round(((ask - bid) / ltp) * 10000) / 100;
    }

    const illiquidReasons = [];
    if (spreadPct != null && spreadPct > (liquidityConfig.maxSpreadPct || 3.0)) {
      illiquidReasons.push(`Wide spread (${spreadPct}% > ${liquidityConfig.maxSpreadPct}%)`);
    }
    if (volume < (liquidityConfig.minVolume || 100)) {
      illiquidReasons.push(`Low volume (${volume} < ${liquidityConfig.minVolume})`);
    }
    if (oi < (liquidityConfig.minOi || 50)) {
      illiquidReasons.push(`Low OI (${oi} < ${liquidityConfig.minOi})`);
    }

    const isIlliquid = illiquidReasons.length > 0;

    const legData = {
      token: c.token,
      symbol: c.symbol,
      underlying: c.underlying,
      exchange: c.exchange,
      expiry: c.expiry,
      strike: c.strike,
      lot: c.lot,
      ltp,
      bid,
      ask,
      oi,
      oiChange,
      volume,
      spreadPct,
      isIlliquid,
      illiquidReasons,
    };

    if (c.type === 'CE') {
      rows.get(c.strike).ce = legData;
      totalCeOi += oi;
      totalCeOiChange += oiChange;
      totalCeVolume += volume;
    } else {
      rows.get(c.strike).pe = legData;
      totalPeOi += oi;
      totalPeOiChange += oiChange;
      totalPeVolume += volume;
    }
  }

  const sortedRows = [...rows.values()].sort((a, b) => a.strike - b.strike);
  const pcr = totalCeOi > 0 ? Math.round((totalPeOi / totalCeOi) * 100) / 100 : null;

  return {
    rows: sortedRows,
    summary: {
      totalCeOi,
      totalPeOi,
      totalCeOiChange,
      totalPeOiChange,
      totalCeVolume,
      totalPeVolume,
      pcr,
      pcrNote: 'PCR covers only visible strikes shown',
    },
  };
}

module.exports = {
  parseExpiry,
  parseOptions,
  parseBankNiftyOptions,
  deriveStrikeStep,
  expiriesOf,
  pickStrikes,
  buildChain,
};
