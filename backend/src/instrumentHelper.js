const { getInstrument } = require('./scripMaster');
const db = require('./db');

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

/**
 * Parses Angel One scrip master expiry format ("29DEC2026" or "2026-12-29") -> ISO "YYYY-MM-DD".
 */
function normalizeExpiryDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toUpperCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (s.length >= 9) {
    const d = Number(s.slice(0, 2));
    const m = MONTHS[s.slice(2, 5)];
    const y = Number(s.slice(5, 9));
    if (!isNaN(d) && m !== undefined && !isNaN(y)) {
      return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
    }
  }
  return null;
}

/**
 * Infers structured NSE F&O metadata from ScripMaster, DB `instruments` table, or explicit symbol/fields.
 */
function resolveInstrumentMetadata({
  symbol,
  token,
  exchange = 'NFO',
  instrumentType = null,
  expiry = null,
  strike = null,
  optionType = null,
  lotSize = null,
  underlying = null,
}) {
  const sm = token ? getInstrument(token, exchange) : null;
  const dbInst = token ? db.getInstrumentRecord(token, exchange) : null;

  const resolvedSymbol = (symbol || sm?.symbol || dbInst?.symbol || '').trim().toUpperCase();
  const resolvedExchange = (exchange || sm?.exch_seg || dbInst?.exchange || 'NFO').toUpperCase();

  let instType = (instrumentType || sm?.instrumenttype || dbInst?.instrument_type || '').toUpperCase();
  let optType = optionType ? optionType.toUpperCase() : (dbInst?.option_type || null);

  if (!optType) {
    if (resolvedSymbol.endsWith('CE')) optType = 'CE';
    else if (resolvedSymbol.endsWith('PE')) optType = 'PE';
  }

  // Parse underlying & expiry from NSE/Angel symbol if ScripMaster is unavailable (e.g. unit tests)
  let parsedUnderlying = underlying || sm?.name || dbInst?.underlying || null;
  let parsedExpiry = normalizeExpiryDate(expiry || sm?.expiry || dbInst?.expiry_date);
  let parsedStrike = strike != null ? Number(strike) : (sm?.strike != null && sm.strike > 0 ? Number(sm.strike) : (dbInst?.strike ? Number(dbInst.strike) : null));

  const symMatch = resolvedSymbol.match(/^([A-Z0-9&-]+?)(\d{2}[A-Z]{3}\d{2})(FUT|(\d+(?:\.\d+)?)(CE|PE))$/);
  if (symMatch) {
    if (!parsedUnderlying) parsedUnderlying = symMatch[1];
    if (!parsedExpiry) {
      const dd = Number(symMatch[2].slice(0, 2));
      const mmm = MONTHS[symMatch[2].slice(2, 5)];
      const yyyy = 2000 + Number(symMatch[2].slice(5, 7));
      if (!isNaN(dd) && mmm !== undefined) {
        parsedExpiry = new Date(Date.UTC(yyyy, mmm, dd)).toISOString().slice(0, 10);
      }
    }
    if (symMatch[3] === 'FUT') {
      optType = null;
      parsedStrike = 0;
    } else if (symMatch[4] && symMatch[5]) {
      if (parsedStrike == null) parsedStrike = Number(symMatch[4]);
      optType = symMatch[5];
    }
  }

  const indexUnderlyings = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50', 'SENSEX', 'BANKEX']);
  if (!instType) {
    const isIdx = parsedUnderlying && indexUnderlyings.has(parsedUnderlying.toUpperCase());
    if (resolvedSymbol.endsWith('FUT') || optType === 'XX') {
      instType = isIdx ? 'FUTIDX' : 'FUTSTK';
      optType = null;
    } else if (optType === 'CE' || optType === 'PE') {
      instType = isIdx ? 'OPTIDX' : 'OPTSTK';
    } else {
      instType = isIdx ? 'OPTIDX' : 'OPTSTK';
    }
  }

  const isFutures = instType.startsWith('FUT');
  const isOptions = instType.startsWith('OPT');
  const instrumentCategory = isFutures ? 'FUTURES' : 'OPTIONS';
  const isStockDerivative = instType === 'OPTSTK' || instType === 'FUTSTK';
  const settlementType = isStockDerivative ? 'PHYSICAL' : 'CASH';

  // Angel One stores tick_size in paise*100 (e.g. 5 or 10) in raw JSON, converted by scripMaster
  const resolvedLot = Number(lotSize || sm?.lot || dbInst?.lot_size || 1);
  let tickSize = Number(sm?.tick_size || dbInst?.tick_size || 0.05);
  if (tickSize >= 1) tickSize = tickSize / 100; // normalize Angel 5 -> 0.05, 10 -> 0.10
  if (tickSize <= 0) tickSize = 0.05;

  return {
    token: String(token || sm?.token || ''),
    exchange: resolvedExchange,
    symbol: resolvedSymbol,
    underlying: (parsedUnderlying || resolvedSymbol).toUpperCase(),
    instrumentType: instType,
    instrumentCategory,
    optionType: isFutures ? null : optType,
    strike: isFutures ? 0 : (parsedStrike || 0),
    expiryDate: parsedExpiry,
    lotSize: resolvedLot > 0 ? resolvedLot : 1,
    tickSize,
    settlementType,
    isFutures,
    isOptions,
    isStockDerivative,
  };
}

/**
 * Validates that an F&O contract has not passed its expiry date.
 */
function assertNotExpired(meta, asOfDate = null) {
  if (!meta.expiryDate) return;
  const today = asOfDate || new Date().toISOString().slice(0, 10);
  if (meta.expiryDate < today) {
    const err = new Error(`Contract ${meta.symbol} expired on ${meta.expiryDate} (current date: ${today})`);
    err.code = 'EXPIRED_CONTRACT';
    throw err;
  }
}

module.exports = {
  normalizeExpiryDate,
  resolveInstrumentMetadata,
  assertNotExpired,
};

