// Instrument Universe & Fast Ranked Search Engine
// Builds in-memory + SQLite cache of all Index and Stock option underlyings from Angel One scrip master.

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const { db } = require('./db');

// Initialize database tables
db.exec(`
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
`);

// Insert default favourites if empty
const favCount = db.prepare('SELECT COUNT(*) as count FROM user_favourites').get().count;
if (favCount === 0) {
  const insertFav = db.prepare('INSERT OR IGNORE INTO user_favourites (underlying_key, created_at) VALUES (?, ?)');
  const now = new Date().toISOString();
  ['BANKNIFTY', 'NIFTY', 'SENSEX', 'RELIANCE', 'HDFCBANK'].forEach((k) => insertFav.run(k, now));
}

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

function parseExpiryDate(s) {
  if (!s || s.length < 9) return null;
  const d = Number(s.slice(0, 2));
  const m = MONTHS[s.slice(2, 5).toUpperCase()];
  const y = Number(s.slice(5));
  if (isNaN(d) || m === undefined || isNaN(y)) return null;
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
}

// Known Index Cash Spot Tokens
const INDEX_CONFIGS = {
  BANKNIFTY: { spotToken: '99926009', spotExchange: 'NSE', spotExchangeType: 1, displayName: 'Nifty Bank' },
  NIFTY: { spotToken: '99926000', spotExchange: 'NSE', spotExchangeType: 1, displayName: 'Nifty 50' },
  FINNIFTY: { spotToken: '99926037', spotExchange: 'NSE', spotExchangeType: 1, displayName: 'Nifty Financial Services' },
  MIDCPNIFTY: { spotToken: '99926074', spotExchange: 'NSE', spotExchangeType: 1, displayName: 'Nifty Midcap Select' },
  NIFTYNXT50: { spotToken: '99926013', spotExchange: 'NSE', spotExchangeType: 1, displayName: 'Nifty Next 50' },
  SENSEX: { spotToken: '99919000', spotExchange: 'BSE', spotExchangeType: 3, displayName: 'BSE SENSEX' },
  BANKEX: { spotToken: '99919012', spotExchange: 'BSE', spotExchangeType: 3, displayName: 'BSE BANKEX' },
};

// In-memory universe store
let universeList = [];
let universeMap = new Map();
let fnoBanSet = new Set(); // Populated by ban list in Phase 5
let missingSpotUnderlyings = [];

/**
 * Builds universe from scrip master and syncs into SQLite cache
 */
function buildUniverseFromScripMaster(master) {
  const t0 = Date.now();
  const today = new Date().toISOString().slice(0, 10);

  // 1. Map NSE cash equities (symbol ends in -EQ)
  const nseCashMap = new Map();
  for (const r of master) {
    if (r.exch_seg === 'NSE' && r.symbol && r.symbol.endsWith('-EQ')) {
      const cleanSym = r.symbol.slice(0, -3);
      if (!nseCashMap.has(cleanSym)) nseCashMap.set(cleanSym, r);
      if (r.name && !nseCashMap.has(r.name)) nseCashMap.set(r.name, r);
    }
  }

  // 2. Filter option contracts (NFO & BFO, OPTIDX & OPTSTK)
  const rawOptions = master.filter(
    (r) =>
      (r.exch_seg === 'NFO' || r.exch_seg === 'BFO') &&
      (r.instrumenttype === 'OPTIDX' || r.instrumenttype === 'OPTSTK') &&
      r.name &&
      r.name.trim() !== ''
  );

  // Group by underlying name
  const grouped = new Map();
  for (const opt of rawOptions) {
    const name = opt.name.trim().toUpperCase();
    const primaryOptExchange = (name === 'SENSEX' || name === 'BANKEX') ? 'BFO' : 'NFO';
    if (opt.exch_seg !== primaryOptExchange) continue;

    const isoExpiry = parseExpiryDate(opt.expiry);
    if (!isoExpiry || isoExpiry < today) continue; // Exclude expired contracts

    if (!grouped.has(name)) {
      grouped.set(name, {
        key: name,
        type: opt.instrumenttype === 'OPTIDX' ? 'INDEX' : 'STOCK',
        optionExchange: primaryOptExchange,
        optionExchangeType: primaryOptExchange === 'NFO' ? 2 : 4,
        expiriesSet: new Set(),
        lotSizeByExpiry: {},
        contractsCount: 0,
      });
    }

    const item = grouped.get(name);
    item.expiriesSet.add(isoExpiry);
    const lot = Number(opt.lotsize) || 1;
    if (!item.lotSizeByExpiry[isoExpiry]) {
      item.lotSizeByExpiry[isoExpiry] = lot;
    }
    item.contractsCount++;
  }

  // 3. Resolve spot tokens and create final records
  const resultList = [];
  const missingSpots = [];
  const now = new Date().toISOString();

  for (const [key, item] of grouped.entries()) {
    let spotToken = null;
    let spotExchange = 'NSE';
    let spotExchangeType = 1;
    let displayName = key;

    if (item.type === 'INDEX') {
      const cfg = INDEX_CONFIGS[key];
      if (cfg) {
        spotToken = cfg.spotToken;
        spotExchange = cfg.spotExchange;
        spotExchangeType = cfg.spotExchangeType;
        displayName = cfg.displayName;
      }
    } else {
      const eq = nseCashMap.get(key);
      if (eq) {
        spotToken = String(eq.token);
        spotExchange = 'NSE';
        spotExchangeType = 1;
        displayName = key;
      }
    }

    if (!spotToken) {
      missingSpots.push({ key, type: item.type });
    }

    const sortedExpiries = Array.from(item.expiriesSet).sort();
    const nearestExpiry = sortedExpiries[0] || null;
    const currentLotSize = nearestExpiry ? item.lotSizeByExpiry[nearestExpiry] || 1 : 1;
    const isBanned = fnoBanSet.has(key);
    const tradable = sortedExpiries.length > 0 && spotToken !== null && !isBanned ? 1 : 0;

    resultList.push({
      key,
      displayName,
      type: item.type,
      spotToken,
      spotExchange,
      spotExchangeType,
      optionExchange: item.optionExchange,
      optionExchangeType: item.optionExchangeType,
      expiries: sortedExpiries,
      lotSizeByExpiry: item.lotSizeByExpiry,
      currentLotSize,
      nearestExpiry,
      tradable: Boolean(tradable),
      totalContracts: item.contractsCount,
      updatedAt: now,
    });
  }

  // Sort: Indices first, then Stocks alphabetically
  resultList.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'INDEX' ? -1 : 1;
    return a.key.localeCompare(b.key);
  });

  // 4. Update SQLite cache
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO underlying_universe (
      key, display_name, type, spot_token, spot_exchange, spot_exchange_type,
      option_exchange, option_exchange_type, expiries, lot_size_by_expiry,
      current_lot_size, nearest_expiry, tradable, total_contracts, updated_at
    ) VALUES (
      @key, @displayName, @type, @spotToken, @spotExchange, @spotExchangeType,
      @optionExchange, @optionExchangeType, @expiries, @lotSizeByExpiry,
      @currentLotSize, @nearestExpiry, @tradable, @totalContracts, @updatedAt
    )
  `);

  const tx = db.transaction((rows) => {
    for (const row of rows) {
      insertStmt.run({
        ...row,
        expiries: JSON.stringify(row.expiries),
        lotSizeByExpiry: JSON.stringify(row.lotSizeByExpiry),
        tradable: row.tradable ? 1 : 0,
      });
    }
  });
  tx(resultList);

  // Update in-memory state
  universeList = resultList;
  universeMap = new Map(resultList.map((u) => [u.key, u]));
  missingSpotUnderlyings = missingSpots;

  console.log(`[UNIVERSE] Built universe of ${resultList.length} underlyings in ${Date.now() - t0}ms (${missingSpots.length} missing spot matches logged).`);
  if (missingSpots.length > 0) {
    console.log(`[UNIVERSE] Missing spot underlyings:`, missingSpots.map((m) => `${m.key} (${m.type})`).join(', '));
  }

  return universeList;
}

/**
 * Loads universe from SQLite into memory for sub-10ms startup
 */
function loadUniverseFromDb() {
  const rows = db.prepare('SELECT * FROM underlying_universe ORDER BY type DESC, key ASC').all();
  if (rows.length === 0) return false;

  universeList = rows.map((r) => ({
    key: r.key,
    displayName: r.display_name,
    type: r.type,
    spotToken: r.spot_token,
    spotExchange: r.spot_exchange,
    spotExchangeType: r.spot_exchange_type,
    optionExchange: r.option_exchange,
    optionExchangeType: r.option_exchange_type,
    expiries: JSON.parse(r.expiries),
    lotSizeByExpiry: JSON.parse(r.lot_size_by_expiry),
    currentLotSize: r.current_lot_size,
    nearestExpiry: r.nearest_expiry,
    tradable: Boolean(r.tradable),
    totalContracts: r.total_contracts,
    updatedAt: r.updated_at,
  }));

  universeMap = new Map(universeList.map((u) => [u.key, u]));
  console.log(`[UNIVERSE] Loaded ${universeList.length} underlyings from SQLite cache into memory.`);
  return true;
}

/**
 * High-performance ranked search in memory (< 50ms requirement, typically < 5ms).
 * Ranking:
 * 1. Exact match (score 1000)
 * 2. Prefix match on key (score 500)
 * 3. Word boundary prefix on displayName (score 300)
 * 4. Substring contains (score 200)
 * 5. Fuzzy subsequence (score 50)
 * Plus bonus for favourites (+40) and indices (+20)
 */
function searchUnderlyings(query, limit = 20) {
  const t0 = Date.now();
  const q = (query || '').trim().toUpperCase();

  const favKeys = new Set(getFavourites().map((f) => f.key));

  if (!q) {
    // Return favourites first, then major indices
    const favItems = universeList.filter((u) => favKeys.has(u.key));
    const otherMajor = universeList.filter((u) => !favKeys.has(u.key) && u.type === 'INDEX').slice(0, limit - favItems.length);
    return [...favItems, ...otherMajor].slice(0, limit);
  }

  const scored = [];

  for (const item of universeList) {
    const key = item.key;
    const disp = item.displayName.toUpperCase();
    let score = 0;

    if (key === q) {
      score = 1000;
    } else if (key.startsWith(q)) {
      score = 500 - (key.length - q.length);
    } else if (disp.startsWith(q) || disp.includes(' ' + q)) {
      score = 300;
    } else if (key.includes(q)) {
      score = 200 - key.indexOf(q);
    } else if (disp.includes(q)) {
      score = 100;
    } else {
      // Fuzzy subsequence test
      let qIdx = 0;
      for (let i = 0; i < key.length && qIdx < q.length; i++) {
        if (key[i] === q[qIdx]) qIdx++;
      }
      if (qIdx === q.length) {
        score = 50 - (key.length - q.length);
      }
    }

    if (score > 0) {
      if (favKeys.has(key)) score += 40;
      if (item.type === 'INDEX') score += 20;
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const results = scored.slice(0, limit).map((s) => s.item);

  const durationMs = Date.now() - t0;
  return { results, count: results.length, durationMs };
}

/**
 * Gets underlying by key
 */
function getUnderlying(key) {
  if (!key) return null;
  return universeMap.get(key.toUpperCase()) || null;
}

/**
 * Gets all underlyings
 */
function getAllUnderlyings() {
  return universeList;
}

/**
 * Favourites Management
 */
function getFavourites() {
  const rows = db.prepare('SELECT underlying_key FROM user_favourites ORDER BY id ASC').all();
  return rows.map((r) => universeMap.get(r.underlying_key)).filter(Boolean);
}

function addFavourite(key) {
  const k = key.toUpperCase();
  const now = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO user_favourites (underlying_key, created_at) VALUES (?, ?)').run(k, now);
  return getFavourites();
}

function removeFavourite(key) {
  const k = key.toUpperCase();
  db.prepare('DELETE FROM user_favourites WHERE underlying_key = ?').run(k);
  return getFavourites();
}

/**
 * Recent Searches Management
 */
function getRecentSearches(limit = 10) {
  const rows = db.prepare('SELECT underlying_key, searched_at FROM user_recent_searches ORDER BY id DESC LIMIT ?').all(limit);
  return rows
    .map((r) => {
      const item = universeMap.get(r.underlying_key);
      return item ? { ...item, searchedAt: r.searched_at } : null;
    })
    .filter(Boolean);
}

function recordRecentSearch(key) {
  const k = key.toUpperCase();
  const now = new Date().toISOString();
  // Delete older entry if present, keep most recent at top
  db.prepare('DELETE FROM user_recent_searches WHERE underlying_key = ?').run(k);
  db.prepare('INSERT INTO user_recent_searches (underlying_key, searched_at) VALUES (?, ?)').run(k, now);
  // Cap table at 25 entries
  db.prepare('DELETE FROM user_recent_searches WHERE id NOT IN (SELECT id FROM user_recent_searches ORDER BY id DESC LIMIT 25)').run();
  return getRecentSearches();
}

module.exports = {
  db,
  buildUniverseFromScripMaster,
  loadUniverseFromDb,
  searchUnderlyings,
  getUnderlying,
  getAllUnderlyings,
  getFavourites,
  addFavourite,
  removeFavourite,
  getRecentSearches,
  recordRecentSearch,
  getMissingSpotUnderlyings: () => missingSpotUnderlyings,
};

