require('dotenv').config();
const path = require('path');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const { WebSocketServer } = require('ws');
const { login, createFeed } = require('./angel');
const { loadScripMaster } = require('./scripMaster');
const { INSTRUMENTS, resolveInstruments } = require('./instruments.config');
const { parseOptions, deriveStrikeStep, expiriesOf, pickStrikes, buildChain } = require('./optionChain');
const db = require('./db');
const pgDb = require('./pgDb');
const orderEngine = require('./orderEngine');
const chargesEngine = require('./chargesEngine');
const marginProvider = require('./marginProvider');
const walletEngine = require('./walletEngine');
const settlementEngine = require('./settlementEngine');
const strategyDb = require('./strategyDb');
const strategyEngine = require('./strategyEngine');
const calendarDb = require('./calendarDb');
const universe = require('./universe');

const PORT = process.env.PORT || 3000;
const STRIKES_EACH_SIDE = 10;

// Multi-index registry
let globalScripMaster = null;
const spotTokenMap = new Map(); // spotToken -> underlyingKey
let resolvedConfigs = {};
let currentIndex = 'BANKNIFTY';
const indexData = {
  BANKNIFTY: { contracts: [], expiries: [], strikeStep: 100, spot: null, open: null, change: 0, pctChange: 0, lotSize: 30, spotExchange: 'NSE', spotExchangeType: 1, optionExchange: 'NFO', optionExchangeType: 2 },
  NIFTY: { contracts: [], expiries: [], strikeStep: 50, spot: null, open: null, change: 0, pctChange: 0, lotSize: 65, spotExchange: 'NSE', spotExchangeType: 1, optionExchange: 'NFO', optionExchangeType: 2 },
  SENSEX: { contracts: [], expiries: [], strikeStep: 100, spot: null, open: null, change: 0, pctChange: 0, lotSize: 20, spotExchange: 'BSE', spotExchangeType: 3, optionExchange: 'BFO', optionExchangeType: 4 },
};

const ticks = new Map(); // token or exchange:token -> { ltp, oi, volume, bid, ask }
let feed = null;
let active = null; // { underlying, index, expiry, contracts, strikes, visibleStrikes, tokens, centerStrike, centerIndex, nextBelowSpot, nextAboveSpot, optionExchange, optionExchangeType }
let globalSession = null;
let activeWss = null;
const subscribedPositionTokens = new Map(); // token -> { exchange, exchangeType, mode, symbol }

function broadcast(msg) {
  if (!activeWss) return;
  const payload = typeof msg === 'string' ? msg : JSON.stringify(msg);
  activeWss.clients.forEach((c) => {
    if (c.readyState === 1 && c.user) {
      c.send(payload);
    }
  });
}

const EXCH_SEG_TO_TYPE = {
  NSE: 1,
  NFO: 2,
  BSE: 3,
  BFO: 4,
};

const EXCH_TYPE_TO_SEG = {
  1: 'NSE',
  2: 'NFO',
  3: 'BSE',
  4: 'BFO',
};

function getOrLoadUnderlyingData(key) {
  const normKey = (key || 'BANKNIFTY').toUpperCase();
  if (indexData[normKey] && indexData[normKey].contracts && indexData[normKey].contracts.length > 0) {
    return indexData[normKey];
  }

  const u = universe.getUnderlying ? universe.getUnderlying(normKey) : null;
  if (!u && !INSTRUMENTS[normKey]) {
    return indexData[normKey] || null;
  }

  const contracts = globalScripMaster ? parseOptions(globalScripMaster, normKey) : (indexData[normKey]?.contracts || []);
  const strikeStep = deriveStrikeStep(contracts);
  const exps = expiriesOf(contracts).length > 0 ? expiriesOf(contracts) : ((u && u.expiries) || []);
  const defaultLot = u?.defaultLotSize || contracts[0]?.lot || resolvedConfigs[normKey]?.defaultLotSize || 1;

  const spotExchType = (u?.spotExchange === 'BSE' || resolvedConfigs[normKey]?.spotExchange === 'BSE') ? 3 : 1;
  const optExchType = ((u?.optionExchange || resolvedConfigs[normKey]?.optionExchange) === 'BFO') ? 4 : 2;

  indexData[normKey] = {
    key: normKey,
    displayName: u?.displayName || resolvedConfigs[normKey]?.displayName || normKey,
    type: u?.type || (INSTRUMENTS[normKey] ? 'INDEX' : 'STOCK'),
    contracts,
    expiries: exps,
    strikeStep,
    spot: indexData[normKey]?.spot || null,
    open: indexData[normKey]?.open || null,
    change: indexData[normKey]?.change || 0,
    pctChange: indexData[normKey]?.pctChange || 0,
    lotSize: defaultLot,
    spotToken: u?.spotToken || resolvedConfigs[normKey]?.spotToken || null,
    spotExchange: u?.spotExchange || resolvedConfigs[normKey]?.spotExchange || 'NSE',
    spotExchangeType: spotExchType,
    optionExchange: u?.optionExchange || resolvedConfigs[normKey]?.optionExchange || 'NFO',
    optionExchangeType: optExchType,
  };

  if (indexData[normKey].spotToken) {
    spotTokenMap.set(String(indexData[normKey].spotToken), normKey);
  }

  return indexData[normKey];
}

function onTick(t) {
  const token = String(t.token).replace(/"/g, '');
  const ltp = Number(t.last_traded_price) / 100; // feed sends paise

  // Check if tick matches any known spot token
  const spotKey = spotTokenMap.get(token) || Object.entries(resolvedConfigs).find(([_, cfg]) => cfg.spotToken === token)?.[0];
  if (spotKey) {
    const uData = indexData[spotKey];
    if (uData) {
      if (uData.open === null && ltp > 0) {
        uData.open = ltp;
      }
      const base = uData.open || ltp;
      const chg = ltp - base;
      const pct = base > 0 ? (chg / base) * 100 : 0;

      const firstSpot = uData.spot === null;
      uData.spot = ltp;
      uData.change = Number(chg.toFixed(2));
      uData.pctChange = Number(pct.toFixed(2));

      // If this is the current index and we have no active subscription yet, initialize expiry
      if (spotKey === currentIndex && firstSpot && !active && uData.expiries && uData.expiries.length) {
        selectUnderlyingAndExpiry(currentIndex, uData.expiries[0]);
      }
    }
    return;
  }

  // Extract bid and ask from feed depth or tick
  let bid = null;
  let ask = null;
  if (t.best_5_buy_data?.[0]?.price) {
    bid = Number(t.best_5_buy_data[0].price) / 100;
  } else if (t.depth?.buy?.[0]?.price) {
    bid = Number(t.depth.buy[0].price) / 100;
  } else if (t.bid != null) {
    bid = Number(t.bid);
  }
  if (t.best_5_sell_data?.[0]?.price) {
    ask = Number(t.best_5_sell_data[0].price) / 100;
  } else if (t.depth?.sell?.[0]?.price) {
    ask = Number(t.depth.sell[0].price) / 100;
  } else if (t.ask != null) {
    ask = Number(t.ask);
  }

  // Store option / equity tick
  const exchSeg = EXCH_TYPE_TO_SEG[t.exchange_type] || t.exchange || (t.exchange_type === 2 ? 'NFO' : t.exchange_type === 4 ? 'BFO' : 'NSE');
  const tickObj = {
    ltp,
    oi: Number(t.open_interest) || 0,
    oi_change: Number(t.open_interest_change || t.oi_change) || 0,
    volume: Number(t.volume_trade_for_the_day || t.volume) || 0,
    bid,
    ask,
  };
  ticks.set(token, tickObj);
  if (exchSeg) {
    ticks.set(`${exchSeg}:${token}`, tickObj);
  }
  if (t.exchange && t.exchange !== exchSeg) {
    ticks.set(`${t.exchange}:${token}`, tickObj);
  }

  // Notify strategy engine for real-time exit evaluation
  strategyEngine.handleTick(token, ltp);
  orderEngine.evaluatePositionExits(token, ltp, ticks, broadcast);
}

function selectUnderlyingAndExpiry(underlyingKey, expiry) {
  const rawKey = (underlyingKey || currentIndex || 'BANKNIFTY').toUpperCase();
  const targetData = getOrLoadUnderlyingData(rawKey) || indexData.BANKNIFTY;
  if (!targetData) return;

  const targetKey = targetData.key || rawKey;

  const targetExpiry = expiry && targetData.expiries.includes(expiry)
    ? expiry
    : targetData.expiries[0];

  if (!targetExpiry) {
    console.warn(`[SELECT] No expiries found for underlying ${targetKey}`);
    return;
  }

  const isPermanentSpot = (k) => ['BANKNIFTY', 'NIFTY', 'SENSEX'].includes(k);

  // If switching underlying or expiry, cleanly unsubscribe old option contracts first
  if (active && (currentIndex !== targetKey || active.expiry !== targetExpiry)) {
    try {
      if (feed && active.tokens && active.tokens.length > 0) {
        feed.unsubscribe(active.optionExchangeType || 2, active.tokens, 3);
        console.log(`[FEED] Unsubscribed ${active.tokens.length} option contracts from ${currentIndex} (${active.optionExchange || 'NFO'})`);
      }
    } catch (err) {
      console.warn(`[FEED] Option unsubscribe warning:`, err.message);
    }

    // Also unsubscribe previous non-permanent spot if switching underlying
    if (feed && currentIndex !== targetKey && !isPermanentSpot(currentIndex)) {
      const prevData = indexData[currentIndex];
      if (prevData && prevData.spotToken) {
        try {
          feed.unsubscribe(prevData.spotExchangeType || 1, [prevData.spotToken], 1);
          console.log(`[FEED] Unsubscribed previous spot ticker for ${currentIndex} (${prevData.spotToken})`);
        } catch (e) {
          console.warn(`[FEED] Spot unsubscribe warning:`, e.message);
        }
      }
    }
  }

  // If new underlying is a non-permanent spot (e.g. stock like KOTAKBANK, RELIANCE), subscribe its spot token in mode 1
  if (feed && currentIndex !== targetKey && !isPermanentSpot(targetKey) && targetData.spotToken) {
    try {
      feed.subscribe(targetData.spotExchangeType || 1, [targetData.spotToken], 1);
      console.log(`[FEED] Subscribed spot ticker for ${targetKey} (${targetData.spotToken}, exchType ${targetData.spotExchangeType || 1})`);
    } catch (e) {
      console.warn(`[FEED] Spot subscribe warning:`, e.message);
    }
  }

  currentIndex = targetKey;
  const currentSpot = targetData.spot;

  // If spot not yet received from feed, derive median strike as initial center
  let center = currentSpot;
  if ((center === null || center === undefined) && targetData.contracts.length > 0) {
    const forExp = targetData.contracts.filter((c) => c.expiry === targetExpiry);
    const sorted = [...new Set(forExp.map((c) => c.strike))].sort((a, b) => a - b);
    center = sorted[Math.floor(sorted.length / 2)] || 1000;
  }

  // Set initial fallback spot to center strike so UI and ATM calculations work immediately before live tick
  if (targetData.spot == null && center) {
    targetData.spot = center;
  }

  const { contracts, strikes, visibleStrikes, centerStrike, centerIndex, nextBelowSpot, nextAboveSpot } = pickStrikes(
    targetData.contracts,
    targetExpiry,
    center || 1000,
    STRIKES_EACH_SIDE
  );
  const tokens = contracts.map((c) => c.token);

  active = {
    underlying: currentIndex,
    index: currentIndex,
    expiry: targetExpiry,
    contracts,
    strikes,
    visibleStrikes,
    tokens,
    centerStrike,
    centerIndex,
    nextBelowSpot,
    nextAboveSpot,
    optionExchange: targetData.optionExchange || 'NFO',
    optionExchangeType: targetData.optionExchangeType || 2,
  };

  if (feed && tokens.length > 0) {
    feed.subscribe(active.optionExchangeType, tokens, 3);
    const activeStockSpotCount = (!isPermanentSpot(currentIndex) && targetData.spotToken) ? 1 : 0;
    const totalTokens = 3 + activeStockSpotCount + tokens.length; // 3 permanent + 1 active stock spot (if any) + options
    console.log(`[FEED] Subscribed ${tokens.length} contracts for ${currentIndex} (${active.optionExchange}), expiry ${targetExpiry}, center ${centerStrike}`);
    console.log(`[FEED] Total active WebSocket tokens: ${totalTokens} (3 permanent spots + ${activeStockSpotCount} active spot + ${tokens.length} options) — safe under broker limit (max 50/conn).`);
  }
}

const selectIndexAndExpiry = selectUnderlyingAndExpiry;

async function syncPositionSubscriptions() {
  if (!feed) return;
  try {
    const allPositions = db.getPositions();
    const openPositions = allPositions.filter((p) => p && p.net_qty !== 0 && p.token);
    const activeOpenTokens = new Set(openPositions.map((p) => String(p.token)));

    // 1. Subscribe new open position tokens
    const tokensToSubscribeByExchType = {};
    const tokensForHttpQuote = {};

    for (const p of openPositions) {
      const token = String(p.token);
      const exch = (p.exchange || 'NFO').toUpperCase();
      const exchType = EXCH_SEG_TO_TYPE[exch] || 2;

      if (!subscribedPositionTokens.has(token)) {
        if (!tokensToSubscribeByExchType[exchType]) {
          tokensToSubscribeByExchType[exchType] = [];
        }
        tokensToSubscribeByExchType[exchType].push(token);
        subscribedPositionTokens.set(token, { exchange: exch, exchangeType: exchType, symbol: p.symbol });

        if (!tokensForHttpQuote[exch]) tokensForHttpQuote[exch] = [];
        tokensForHttpQuote[exch].push(token);
      }
    }

    for (const [exchTypeStr, tokList] of Object.entries(tokensToSubscribeByExchType)) {
      const exchType = Number(exchTypeStr);
      try {
        feed.subscribe(exchType, tokList, 2); // Mode 2: Quote (includes LTP, bid, ask, volume)
        console.log(`[POSITION FEED] Subscribed ${tokList.length} open position token(s) on exchangeType ${exchType}: [${tokList.join(', ')}]`);
      } catch (err) {
        console.warn(`[POSITION FEED] Failed to subscribe position tokens:`, err.message);
      }
    }

    // 2. Fetch HTTP marketData to immediately populate ticks before first WS tick arrives
    if (globalSession && globalSession.api && Object.keys(tokensForHttpQuote).length > 0) {
      try {
        const md = await globalSession.api.marketData({
          mode: 'LTP',
          exchangeTokens: tokensForHttpQuote,
        });
        if (md && md.data && Array.isArray(md.data.fetched)) {
          for (const item of md.data.fetched) {
            const tok = String(item.symbolToken);
            const ltp = Number(item.ltp);
            if (tok && !isNaN(ltp) && ltp > 0) {
              const existing = ticks.get(tok) || {};
              const updated = { ...existing, ltp };
              ticks.set(tok, updated);
              if (item.exchange) {
                ticks.set(`${item.exchange}:${tok}`, updated);
              }
            }
          }
          console.log(`[POSITION FEED] Fetched initial HTTP quotes for ${md.data.fetched.length} open position(s)`);
        }
      } catch (e) {
        // HTTP quote is optional helper; ignore if rate limited or offline
      }
    }

    // 3. Unsubscribe closed positions (unless they are part of active option chain or spot tokens)
    for (const [tok, meta] of subscribedPositionTokens.entries()) {
      if (!activeOpenTokens.has(tok)) {
        const isInActiveChain = active && active.tokens && active.tokens.includes(tok);
        const isSpot = spotTokenMap.has(tok);
        if (!isInActiveChain && !isSpot) {
          try {
            feed.unsubscribe(meta.exchangeType, [tok], 2);
            console.log(`[POSITION FEED] Unsubscribed closed position token ${tok} (${meta.exchange})`);
          } catch (_) {}
        }
        subscribedPositionTokens.delete(tok);
      }
    }
  } catch (err) {
    console.warn('[POSITION FEED] syncPositionSubscriptions error:', err.message);
  }
}

function getSnapshotPayload(userId = null) {
  const curData = indexData[currentIndex] || indexData.BANKNIFTY;
  const spotsSummary = {};
  for (const [k, v] of Object.entries(indexData)) {
    spotsSummary[k] = {
      spot: v.spot,
      change: v.change,
      pctChange: v.pctChange,
      strikeStep: v.strikeStep,
      lotSize: v.lotSize,
    };
  }

  const openStrategyTrades = strategyEngine?.getActiveTradesSnapshot ? strategyEngine.getActiveTradesSnapshot() : [];
  const chainResult = active ? buildChain(active.contracts, ticks) : { rows: [], summary: {} };

  // Get specific lot size for selected expiry if available
  const uMeta = universe.getUnderlying ? universe.getUnderlying(currentIndex) : null;
  const activeExpiry = active ? active.expiry : curData?.expiries?.[0];
  const lotSize = (uMeta && uMeta.lotSizeByExpiry && uMeta.lotSizeByExpiry[activeExpiry])
    || curData?.lotSize || 1;

  return {
    type: 'chain',
    index: currentIndex,
    underlying: currentIndex,
    displayName: curData?.displayName || resolvedConfigs[currentIndex]?.displayName || currentIndex,
    underlyingType: curData?.type || 'INDEX',
    spot: curData?.spot,
    spots: spotsSummary,
    expiry: activeExpiry,
    expiries: curData?.expiries || [],
    allExpiries: {
      BANKNIFTY: indexData.BANKNIFTY?.expiries || [],
      NIFTY: indexData.NIFTY?.expiries || [],
      SENSEX: indexData.SENSEX?.expiries || [],
      ...(indexData[currentIndex] ? { [currentIndex]: indexData[currentIndex].expiries } : {}),
    },
    lotSize,
    strikeStep: curData?.strikeStep,
    exchange: curData?.optionExchange || resolvedConfigs[currentIndex]?.optionExchange || 'NFO',
    rows: chainResult.rows,
    summary: chainResult.summary,
    positions: orderEngine.getLivePositions({ userId }),
    pnl: orderEngine.getPnlSummary({ userId }),
    funds: orderEngine.getFundsSummary({ userId }),
    strategyTrades: openStrategyTrades,
    strategies: strategyDb.getStrategies(),
    ticks: Object.fromEntries(ticks.entries()),
    ts: Date.now(),
  };
}

async function main() {
  // 1. Restore complete state from Neon PostgreSQL DB (balance, positions, orders, trades, calendar, strategies)
  try {
    await pgDb.hydrateAllFromPg(db.db);
  } catch (err) {
    console.error('[STARTUP] PostgreSQL state hydration warning:', err.message);
  }

  const session = await login();
  globalSession = session;
  marginProvider.setAngelSessionProvider(() => globalSession);
  console.log('Angel One login OK');

  const scripMaster = await loadScripMaster();
  globalScripMaster = scripMaster;
  universe.buildUniverseFromScripMaster(scripMaster);
  resolvedConfigs = resolveInstruments(scripMaster);

  // Initialize all indices dynamically
  for (const key of Object.keys(INSTRUMENTS)) {
    const contracts = parseOptions(scripMaster, key);
    const strikeStep = deriveStrikeStep(contracts);
    const exps = expiriesOf(contracts);
    const lotSize = contracts[0]?.lot || resolvedConfigs[key].defaultLotSize;
    indexData[key] = {
      key,
      displayName: resolvedConfigs[key].displayName,
      type: 'INDEX',
      contracts,
      expiries: exps,
      strikeStep,
      spot: null,
      open: null,
      change: 0,
      pctChange: 0,
      lotSize,
      spotToken: resolvedConfigs[key].spotToken,
      spotExchange: resolvedConfigs[key].spotExchange,
      spotExchangeType: resolvedConfigs[key].spotExchangeType,
      optionExchange: resolvedConfigs[key].optionExchange,
      optionExchangeType: resolvedConfigs[key].optionExchangeType,
    };
    if (resolvedConfigs[key].spotToken) {
      spotTokenMap.set(String(resolvedConfigs[key].spotToken), key);
    }
    console.log(`[INIT] ${key}: ${contracts.length} contracts, step ${strikeStep}, lot ${lotSize}, ${exps.length} expiries`);
  }

  feed = await createFeed(session, onTick);

  // Subscribe to all spot tokens in LTP mode (mode 1)
  // NSE cash (exchangeType 1): BANKNIFTY and NIFTY
  const nseSpotTokens = [resolvedConfigs.BANKNIFTY.spotToken, resolvedConfigs.NIFTY.spotToken].filter(Boolean);
  if (nseSpotTokens.length > 0) {
    feed.subscribe(1, nseSpotTokens, 1);
  }
  // BSE cash (exchangeType 3): SENSEX
  const bseSpotTokens = [resolvedConfigs.SENSEX.spotToken].filter(Boolean);
  if (bseSpotTokens.length > 0) {
    feed.subscribe(3, bseSpotTokens, 1);
  }
  console.log(`[FEED] Subscribed all 3 spot tickers: NSE [${nseSpotTokens.join(', ')}], BSE [${bseSpotTokens.join(', ')}]`);

  // Default initial active selection
  selectIndexAndExpiry('BANKNIFTY', indexData.BANKNIFTY.expiries[0]);

  globalSession = session;
  try {
    await syncPositionSubscriptions();
  } catch (err) {
    console.warn('[STARTUP] Initial position sync warning:', err.message);
  }

  // Connect live ticks to the order engine for PAPER fills and live P&L
  orderEngine.setLtpProvider((token, exchange) => {
    if (exchange) {
      const byExch = ticks.get(`${exchange}:${token}`);
      if (byExch?.ltp != null) return byExch.ltp;
    }
    return ticks.get(String(token))?.ltp ?? null;
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(cookieParser());

  // Unauthenticated Healthcheck Endpoints for Docker / Load Balancers
  const healthHandler = (_req, res) => {
    res.status(200).json({
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      pgConfigured: Boolean(pgDb.getPool && pgDb.getPool()),
      timestamp: new Date().toISOString(),
    });
  };
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  // Authentication extraction middleware (runs before route matching)
  app.use((req, _res, next) => {
    const authHdr = req.headers.authorization;
    const token = req.cookies?.token || (authHdr && authHdr.startsWith('Bearer ') ? authHdr.slice(7) : null);
    if (token) {
      const user = pgDb.verifyToken(token);
      if (user) req.user = user;
    }
    next();
  });

  // Public Authentication Endpoints & Pages
  app.get('/login', (req, res) => {
    if (req.user && !req.query.switch) return res.redirect('/');
    res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
  });
  app.get('/signup', (req, res) => {
    if (req.user && !req.query.switch) return res.redirect('/');
    res.sendFile(path.join(__dirname, '..', 'public', 'signup.html'));
  });

  app.post('/api/auth/signup', async (req, res) => {
    try {
      const { name, email, password, phone } = req.body;
      if (!name || !email || !password) {
        return res.status(400).json({ success: false, error: 'Name, email, and password are required' });
      }
      const user = await pgDb.createUser({ name, email, password, phone });
      const token = pgDb.generateToken(user);
      res.cookie('token', token, { httpOnly: true, path: '/', maxAge: 7 * 24 * 3600 * 1000, sameSite: 'lax' });
      res.json({ success: true, user, token });
    } catch (err) {
      const msg = err.code === 'EMAIL_EXISTS' || (err.message && err.message.toLowerCase().includes('already exists'))
        ? 'An account with this email already exists. Please sign in.'
        : err.message;
      res.status(400).json({ success: false, error: msg, code: err.code });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ success: false, error: 'Email and password are required' });
      }
      const user = await pgDb.findUserByEmail(email);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Invalid email or password' });
      }
      const valid = await pgDb.verifyPassword(password, user.password_hash);
      if (!valid) {
        return res.status(401).json({ success: false, error: 'Invalid email or password' });
      }
      const safeUser = { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role };
      const token = pgDb.generateToken(safeUser);
      res.cookie('token', token, { httpOnly: true, path: '/', maxAge: 7 * 24 * 3600 * 1000, sameSite: 'lax' });
      res.json({ success: true, user: safeUser, token });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/auth/me', async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const user = await pgDb.findUserById(req.user.id);
    res.json({ success: true, user: user || req.user });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie('token', { path: '/' });
    res.json({ success: true, message: 'Logged out successfully' });
  });

  // Strict Authentication Guard: Protect all remaining APIs, pages, and dynamic views
  app.use((req, res, next) => {
    // Allow static non-html assets (css, js, images, icons, fonts)
    if (/\.(css|js|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot)$/i.test(req.path)) {
      return next();
    }

    // If authenticated, allow request to proceed
    if (req.user) {
      return next();
    }

    // Unauthenticated API request -> 401 Unauthorized
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ success: false, error: 'Authentication required. Please log in.' });
    }

    // Unauthenticated page request -> Redirect to /login
    return res.redirect('/login');
  });

  // Protected Static Files & Pages
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.get('/', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
  app.get('/strategy', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'strategy.html')));
  app.get('/calendar', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'calendar.html')));

  app.get('/api/instruments', (_req, res) => {
    const result = {};
    for (const [key, cfg] of Object.entries(resolvedConfigs)) {
      result[key] = {
        key: cfg.key,
        displayName: cfg.displayName,
        scripName: cfg.scripName,
        optionExchange: cfg.optionExchange,
        spotExchange: cfg.spotExchange,
        spotToken: cfg.spotToken,
        strikeStep: indexData[key].strikeStep,
        lotSize: indexData[key].lotSize,
        expiries: indexData[key].expiries,
        spot: indexData[key].spot,
        change: indexData[key].change,
        pctChange: indexData[key].pctChange,
      };
    }
    res.json(result);
  });

  app.get('/api/expiries', (req, res) => {
    const idx = (req.query.index || req.query.underlying || currentIndex).toUpperCase();
    const data = getOrLoadUnderlyingData(idx) || (universe.getUnderlying ? universe.getUnderlying(idx) : null) || indexData.BANKNIFTY;
    res.json(data?.expiries || []);
  });

  // Instrument Universe & Fast Search APIs
  app.get('/api/underlyings', (req, res) => {
    try {
      const q = req.query.q || '';
      const limit = parseInt(req.query.limit, 10) || 20;
      const searchRes = universe.searchUnderlyings(q, limit);
      res.json(searchRes);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/underlyings/:key', (req, res) => {
    const item = universe.getUnderlying(req.params.key);
    if (!item) return res.status(404).json({ error: `Underlying ${req.params.key} not found` });
    res.json({ success: true, underlying: item });
  });

  app.get('/api/favourites', (_req, res) => {
    res.json({ success: true, favourites: universe.getFavourites() });
  });

  app.post('/api/favourites', (req, res) => {
    if (!req.body.key) return res.status(400).json({ error: 'Key is required' });
    const favs = universe.addFavourite(req.body.key);
    res.json({ success: true, favourites: favs });
  });

  app.delete('/api/favourites/:key', (req, res) => {
    const favs = universe.removeFavourite(req.params.key);
    res.json({ success: true, favourites: favs });
  });

  app.get('/api/recents', (_req, res) => {
    res.json({ success: true, recents: universe.getRecentSearches() });
  });

  app.post('/api/recents', (req, res) => {
    if (!req.body.key) return res.status(400).json({ error: 'Key is required' });
    const recents = universe.recordRecentSearch(req.body.key);
    res.json({ success: true, recents });
  });

  // Futures Contract Lookup API (NIFTY, BANKNIFTY, FINNIFTY & Stock Futures)
  app.get('/api/futures', (req, res) => {
    try {
      const underlying = req.query.underlying ? String(req.query.underlying).trim().toUpperCase() : null;
      const today = new Date().toISOString().slice(0, 10);
      const { normalizeExpiryDate } = require('./instrumentHelper');
      const list = (globalScripMaster || [])
        .filter((r) => (r.exch_seg === 'NFO' || r.exch_seg === 'BFO') && (r.instrumenttype === 'FUTIDX' || r.instrumenttype === 'FUTSTK'))
        .filter((r) => !underlying || (r.name && r.name.toUpperCase() === underlying))
        .map((r) => ({
          token: String(r.token),
          symbol: r.symbol,
          underlying: (r.name || '').toUpperCase(),
          exchange: r.exch_seg,
          instrumentType: r.instrumenttype,
          expiry: normalizeExpiryDate(r.expiry),
          lotSize: Number(r.lotsize) || 1,
          tickSize: (Number(r.tick_size) || 5) / 100,
          ltp: ticks.get(`${r.exch_seg}:${r.token}`)?.ltp || ticks.get(String(r.token))?.ltp || null,
        }))
        .filter((r) => r.expiry && r.expiry >= today)
        .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.symbol.localeCompare(b.symbol));
      res.json({ success: true, count: list.length, futures: list.slice(0, 100) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Orders API
  app.post('/api/orders', async (req, res) => {
    try {
      const idempotencyKey = req.body.idempotencyKey || req.headers['idempotency-key'] || null;
      const orderPayload = {
        ...req.body,
        idempotencyKey,
        userId: req.user?.id || null,
      };
      const result = await orderEngine.placeOrderAsync(orderPayload);
      syncPositionSubscriptions().catch(() => {});
      res.json({ success: true, ...result });
    } catch (err) {
      const status = err.code === 'MARGIN_RISK_DATA_UNAVAILABLE' ? 422 : 400;
      res.status(status).json({
        success: false,
        error: err.message,
        code: err.code,
        requiredMargin: err.requiredMargin,
        availableBalance: err.availableBalance,
      });
    }
  });

  app.post('/api/orders/estimate', async (req, res) => {
    try {
      const estimate = await orderEngine.estimateOrderMarginAsync({
        ...req.body,
        userId: req.user?.id || null,
      });
      res.json({ success: true, ...estimate });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message, code: err.code });
    }
  });

  app.get('/api/margin/estimate', async (req, res) => {
    try {
      const estimate = await orderEngine.estimateOrderMarginAsync({
        ...req.query,
        qty: req.query.qty ? Number(req.query.qty) : 0,
        price: req.query.price ? Number(req.query.price) : null,
        strike: req.query.strike ? Number(req.query.strike) : null,
        lotSize: req.query.lotSize ? Number(req.query.lotSize) : null,
        userId: req.user?.id || null,
      });
      res.json({ success: true, ...estimate });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message, code: err.code });
    }
  });

  app.post('/api/margin/estimate', async (req, res) => {
    try {
      const estimate = await orderEngine.estimateOrderMarginAsync({
        ...req.body,
        userId: req.user?.id || null,
      });
      res.json({ success: true, ...estimate });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message, code: err.code });
    }
  });

  app.post('/api/margin/risk-params/import', (req, res) => {
    try {
      const saved = marginProvider.importNseRiskParameters(req.body);
      res.json({ success: true, ...saved });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/charges/estimate', (req, res) => {
    try {
      const result = chargesEngine.calculateTradeCharges({
        exchange: req.query.exchange || 'NFO',
        instrumentType: req.query.instrumentType || 'OPTIDX',
        instrumentCategory: req.query.instrumentCategory || null,
        side: req.query.side || 'BUY',
        price: Number(req.query.price) || 0,
        qty: Number(req.query.qty) || 0,
        ordersCount: req.query.ordersCount != null ? Number(req.query.ordersCount) : 1,
        asOfDate: req.query.asOfDate || null,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/charges/estimate', (req, res) => {
    try {
      const result = chargesEngine.calculateTradeCharges(req.body);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/charges/summary', (req, res) => {
    try {
      const userId = req.user?.id || null;
      const fromDate = req.query.from || null;
      const toDate = req.query.to || null;
      const summary = orderEngine.getChargesSummary({ userId, fromDate, toDate });
      res.json({ success: true, ...summary });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Basket Orders Execution API (executes BUY/hedge legs before SELL legs for spread margin benefit)
  app.post('/api/orders/basket', async (req, res) => {
    try {
      const items = req.body.items || req.body.legs || [];
      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ success: false, error: 'Basket must contain at least 1 order item' });
      }
      const userId = req.user?.id || null;
      const results = [];
      const errors = [];

      const indexed = items.map((item, idx) => ({ item, idx }));
      indexed.sort((a, b) => {
        const aBuy = String(a.item.side || 'BUY').toUpperCase() === 'BUY' ? 0 : 1;
        const bBuy = String(b.item.side || 'BUY').toUpperCase() === 'BUY' ? 0 : 1;
        return aBuy - bBuy || a.idx - b.idx;
      });

      for (const { item, idx } of indexed) {
        try {
          const qty = item.qty || ((parseInt(item.lots, 10) || 1) * (parseInt(item.lot || item.lotSize, 10) || 1));
          const orderPayload = {
            ...item,
            qty,
            userId,
            source: item.source || 'basket',
          };
          const orderRes = await orderEngine.placeOrderAsync(orderPayload);
          results.push({ itemIndex: idx, symbol: item.symbol, success: true, ...orderRes });
        } catch (err) {
          errors.push({ itemIndex: idx, symbol: item.symbol, success: false, error: err.message, code: err.code });
        }
      }

      const allSuccess = errors.length === 0;
      syncPositionSubscriptions().catch(() => {});
      res.json({
        success: allSuccess,
        executedCount: results.length,
        failedCount: errors.length,
        results,
        errors,
        funds: orderEngine.getFundsSummary({ userId }),
        positions: orderEngine.getLivePositions({ userId }),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Basket Margin & Capital Estimate API (Full portfolio + spread margin + statutory charges)
  app.post('/api/orders/basket/estimate', async (req, res) => {
    try {
      const items = req.body.items || req.body.legs || [];
      const userId = req.user?.id || null;
      const estimate = await orderEngine.estimateBasketMarginAsync({ items, userId });
      res.json(estimate);
    } catch (err) {
      const status = err.code === 'MARGIN_RISK_DATA_UNAVAILABLE' ? 422 : 400;
      res.status(status).json({ success: false, error: err.message, code: err.code });
    }
  });

  app.get('/api/orders', (req, res) => {
    const limit = parseInt(req.query.limit, 10) || 100;
    const offset = parseInt(req.query.offset, 10) || 0;
    res.json(db.getOrders({ limit, offset, userId: req.user?.id || null }));
  });

  app.get('/api/orders/:id', (req, res) => {
    const ord = db.getOrder(req.params.id);
    if (!ord) return res.status(404).json({ success: false, error: 'Order not found' });
    if (req.user && ord.user_id && Number(ord.user_id) !== Number(req.user.id)) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const events = db.getOrderEvents(ord.order_id);
    res.json({ success: true, order: ord, events });
  });

  app.delete('/api/orders/:id', (req, res) => {
    try {
      const cancelled = orderEngine.cancelOrder(req.params.id, req.user?.id || null);
      res.json({ success: true, order: cancelled });
    } catch (err) {
      const status = err.message.includes('Forbidden') ? 403 : err.message.includes('not found') ? 404 : 400;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  app.get('/api/trades', (req, res) => {
    const limit = parseInt(req.query.limit, 10) || 100;
    const offset = parseInt(req.query.offset, 10) || 0;
    res.json(db.getTrades({ limit, offset, userId: req.user?.id || null }));
  });

  // Positions & PnL API
  app.get('/api/positions', (req, res) => {
    res.json(orderEngine.getLivePositions({ userId: req.user?.id || null }));
  });

  app.get('/api/positions/:id', (req, res) => {
    const userId = req.user?.id || null;
    const live = orderEngine.getLivePositions({ userId });
    const pos = live.find((p) => String(p.id) === String(req.params.id) || p.symbol === req.params.id);
    if (!pos) return res.status(404).json({ success: false, error: 'Position not found' });
    res.json({ success: true, position: pos });
  });

  app.post('/api/positions/square-off', async (req, res) => {
    try {
      const userId = req.user?.id || null;
      if (req.body.all) {
        const result = await orderEngine.squareOffAllPositionsAsync({ userId });
        syncPositionSubscriptions().catch(() => {});
        return res.json({ success: true, ...result });
      }
      const target = req.body.id || req.body.symbol;
      if (!target) {
        return res.status(400).json({ success: false, error: 'Position id, symbol, or all=true is required' });
      }
      const result = await orderEngine.closePositionAsync(target, {
        userId,
        qty: req.body.qty || null,
        price: req.body.price != null ? req.body.price : null,
      });
      syncPositionSubscriptions().catch(() => {});
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/positions/:id/close', async (req, res) => {
    try {
      const result = await orderEngine.closePositionAsync(req.params.id, { userId: req.user?.id || null });
      syncPositionSubscriptions().catch(() => {});
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Update Automated Exit Rules (TP / SL / Trailing SL) on an Open Position
  app.post('/api/positions/exit-rules', (req, res) => {
    try {
      const { id, symbol, rules } = req.body;
      const target = id || symbol;
      if (!target) {
        return res.status(400).json({ success: false, error: 'Position id or symbol is required' });
      }
      const position = orderEngine.updatePositionExitRules(target, rules, req.user?.id || null);
      res.json({
        success: true,
        position,
        positions: orderEngine.getLivePositions({ userId: req.user?.id || null }),
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Convert / Edit Position Product Type (e.g. INTRADAY <-> TILL EXPIRY / CARRYFORWARD)
  app.post('/api/positions/:id/convert', (req, res) => {
    try {
      const { product } = req.body;
      const position = orderEngine.updatePositionProduct(req.params.id, product, req.user?.id || null);
      res.json({ success: true, position, positions: orderEngine.getLivePositions({ userId: req.user?.id || null }) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.patch('/api/positions/:id', (req, res) => {
    try {
      const { product } = req.body;
      const position = orderEngine.updatePositionProduct(req.params.id, product, req.user?.id || null);
      res.json({ success: true, position, positions: orderEngine.getLivePositions({ userId: req.user?.id || null }) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/positions/square-off-all', async (req, res) => {
    try {
      const result = await orderEngine.squareOffAllPositionsAsync({ userId: req.user?.id || null });
      syncPositionSubscriptions().catch(() => {});
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/pnl', (req, res) => {
    res.json(orderEngine.getPnlSummary({ userId: req.user?.id || null }));
  });

  // Wallet & Immutable Ledger API
  app.get('/api/wallet', (req, res) => {
    const userId = req.user?.id || null;
    const funds = orderEngine.getFundsSummary({ userId });
    const reconciliation = walletEngine.reconcileWallet({ userId });
    res.json({ success: true, wallet: funds, reconciliation });
  });

  app.get('/api/wallet/ledger', (req, res) => {
    const userId = req.user?.id || null;
    const limit = parseInt(req.query.limit, 10) || 200;
    const offset = parseInt(req.query.offset, 10) || 0;
    const entries = db.getWalletLedger({ userId, limit, offset });
    const reconciliation = walletEngine.reconcileWallet({ userId });
    res.json({ success: true, entries, reconciliation });
  });

  app.post('/api/wallet/deposit', (req, res) => {
    try {
      const userId = req.user?.id || null;
      const result = walletEngine.depositFunds(req.body.amount, {
        userId,
        idempotencyKey: req.body.idempotencyKey || req.headers['idempotency-key'] || null,
        note: req.body.note || 'Wallet deposit',
      });
      res.json({ success: true, ...result, funds: orderEngine.getFundsSummary({ userId }) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/wallet/withdraw', (req, res) => {
    try {
      const userId = req.user?.id || null;
      const result = walletEngine.withdrawFunds(req.body.amount, {
        userId,
        idempotencyKey: req.body.idempotencyKey || req.headers['idempotency-key'] || null,
        note: req.body.note || 'Wallet withdrawal',
      });
      res.json({ success: true, ...result, funds: orderEngine.getFundsSummary({ userId }) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message, code: err.code });
    }
  });

  // Settlements & Daily Futures MTM API
  app.get('/api/settlements', (req, res) => {
    const userId = req.user?.id || null;
    res.json({
      success: true,
      settlements: db.getSettlements({ userId }),
      deliveryObligations: db.getDeliveryObligations({ userId }),
    });
  });

  app.post('/api/settlements/mtm', async (req, res) => {
    try {
      const result = await settlementEngine.runDailyFuturesMtm({
        userId: req.user?.id || null,
        settlementPrices: req.body.settlementPrices || {},
        mtmDate: req.body.mtmDate || null,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/settlements/expiry', async (req, res) => {
    try {
      const result = await settlementEngine.runExpirySettlement({
        userId: req.user?.id || null,
        expiryDate: req.body.expiryDate || null,
        settlementPrices: req.body.settlementPrices || {},
        asOfDate: req.body.asOfDate || null,
      });
      syncPositionSubscriptions().catch(() => {});
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Funds & Portfolio Reset API
  app.get('/api/funds', (req, res) => {
    res.json(orderEngine.getFundsSummary({ userId: req.user?.id || null }));
  });

  app.post('/api/funds/add', (req, res) => {
    try {
      const funds = orderEngine.addBalance(req.body.amount, { userId: req.user?.id || null });
      res.json({ success: true, funds });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/portfolio/reset', (req, res) => {
    try {
      const funds = orderEngine.resetPortfolio(req.body.balance, { userId: req.user?.id || null });
      res.json({ success: true, funds });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Settings & Mode API
  app.get('/api/settings', (_req, res) => {
    res.json(db.getAllSettings());
  });

  app.post('/api/settings/mode', (req, res) => {
    const { mode, confirmed } = req.body;
    const oldMode = db.getSetting('mode', 'PAPER');
    if (mode === 'LIVE') {
      if (process.env.ENABLE_LIVE !== 'true') {
        return res.status(403).json({ success: false, error: 'ENABLE_LIVE=true not set in .env' });
      }
      if (!confirmed) {
        return res.status(400).json({ success: false, error: 'UI confirmation required to switch to LIVE' });
      }
    }
    db.setSetting('mode', mode);
    console.log(`[MODE CHANGE] Mode changed from ${oldMode} to ${mode} at ${new Date().toISOString()}`);
    res.json({ success: true, mode });
  });

  // Strategy API Endpoints
  app.get('/api/strategies', (_req, res) => {
    res.json(strategyDb.getStrategies());
  });

  app.get('/api/strategies/:id', (req, res) => {
    const strat = strategyDb.getStrategyById(Number(req.params.id));
    if (!strat) return res.status(404).json({ success: false, error: 'Strategy not found' });
    res.json(strat);
  });

  app.patch('/api/strategies/:id', (req, res) => {
    try {
      const updated = strategyDb.updateStrategy(Number(req.params.id), req.body);
      res.json({ success: true, strategy: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  function parseExitSettingsPayload(b) {
    if (!b) return null;
    let custom = null;
    if (b.exitSettings || b.tp_value != null || b.sl_value != null || b.profit_lock_enabled !== undefined || b.trailing_stop_enabled !== undefined) {
      custom = b.exitSettings ? { ...b.exitSettings } : {};
      if (b.tp_mode) custom.tp_mode = b.tp_mode;
      if (b.tp_value != null) custom.tp_value = Number(b.tp_value);
      if (b.sl_mode) custom.sl_mode = b.sl_mode;
      if (b.sl_value != null) custom.sl_value = Number(b.sl_value);
      if (b.profit_lock_enabled !== undefined) custom.profit_lock_enabled = !!b.profit_lock_enabled;
      if (b.lock_trigger_profit != null) custom.lock_trigger_profit = Number(b.lock_trigger_profit);
      if (b.lock_stop_profit != null) custom.lock_stop_profit = Number(b.lock_stop_profit);
      if (b.trailing_stop_enabled !== undefined) custom.trailing_stop_enabled = !!b.trailing_stop_enabled;
      if (b.trail_trigger_profit != null) custom.trail_trigger_profit = Number(b.trail_trigger_profit);
      if (b.trail_distance != null) custom.trail_distance = Number(b.trail_distance);
    }
    return custom;
  }

  app.post('/api/strategies/trigger', async (req, res) => {
    try {
      const mode = db.getSetting('mode', 'PAPER');
      const stratId = Number(req.body.strategyId) || 1;
      const customExitSettings = parseExitSettingsPayload(req.body);
      const trade = await strategyEngine.triggerStrategyEntry(stratId, {
        forceSpot: req.body.forceSpot || null,
        underlying: req.body.underlying || req.body.instrument || null,
        expiry: req.body.expiry || null,
        lots: req.body.lots || null,
        customExitSettings,
        mode,
      });
      res.json({ success: true, trade });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/strategies/:id/trigger', async (req, res) => {
    try {
      const mode = db.getSetting('mode', 'PAPER');
      const customExitSettings = parseExitSettingsPayload(req.body);
      const trade = await strategyEngine.triggerStrategyEntry(Number(req.params.id), {
        forceSpot: req.body.forceSpot || null,
        underlying: req.body.underlying || req.body.instrument || null,
        expiry: req.body.expiry || null,
        lots: req.body.lots || null,
        customExitSettings,
        mode,
      });
      res.json({ success: true, trade });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Strategy Trades API
  app.get('/api/strategy-trades', async (_req, res) => {
    try {
      const evaluated = (await strategyEngine.evaluateOpenTrades()) || [];
      const allTrades = strategyDb.getStrategyTrades({ limit: 100 });
      const merged = allTrades.map((t) => {
        const live = Array.isArray(evaluated) ? evaluated.find((e) => e.trade_id === t.trade_id) : null;
        return live || t;
      });
      res.json(merged);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/strategy-trades/:id', (req, res) => {
    const trade = strategyDb.getStrategyTradeById(req.params.id);
    if (!trade) return res.status(404).json({ success: false, error: 'Trade not found' });
    const audits = strategyDb.getTradeAudits(req.params.id);
    res.json({ ...trade, audits });
  });

  app.patch('/api/strategy-trades/:id/exit-settings', (req, res) => {
    try {
      const mode = db.getSetting('mode', 'PAPER');
      const result = strategyDb.updateTradeExitSettings({
        tradeId: req.params.id,
        newExitSettings: req.body,
        source: req.body.source || 'UI',
        mode,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/strategy-trades/:id/close', async (req, res) => {
    try {
      const closed = await strategyEngine.closeStrategyTrade(req.params.id, {
        exitReason: req.body.reason || 'MANUAL',
      });
      res.json({ success: true, trade: closed });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/strategy-trades/:id/close-leg', async (req, res) => {
    try {
      const updated = await strategyEngine.closeStrategyTradeLeg(req.params.id, req.body.leg_type, {
        exitReason: req.body.reason || 'MANUAL',
      });
      res.json({ success: true, trade: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/strategy-trades/:id/pause', (req, res) => {
    try {
      const minutes = parseInt(req.body.minutes, 10) || 5;
      const trade = strategyEngine.pauseTradeExits(req.params.id, minutes);
      res.json({ success: true, trade });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/strategy-trades/:id/resume', (req, res) => {
    try {
      const trade = strategyEngine.resumeTradeExits(req.params.id);
      res.json({ success: true, trade });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/strategy-trades/:id/audit', (req, res) => {
    res.json(strategyDb.getTradeAudits(req.params.id));
  });

  // Calendar & Trading Journal API Endpoints
  app.get('/api/calendar/month', (req, res) => {
    try {
      const data = calendarDb.getMonthCalendar(req.query.month);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/calendar/day', (req, res) => {
    try {
      const data = calendarDb.getDayDetails(req.query.date);
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });
  activeWss = wss;
  wss.on('error', () => {});

  strategyEngine.initStrategyEngine({
    getIndexData: () => indexData,
    getUnderlyingData: (k) => getOrLoadUnderlyingData(k),
    getTicks: () => ticks,
    placeOrder: orderEngine.placeOrderAsync,
    getInstrument: require('./scripMaster').getInstrument,
    broadcast: (msg) => {
      const payload = typeof msg === 'string' ? msg : JSON.stringify(msg);
      wss.clients.forEach((c) => c.readyState === 1 && c.user && c.send(payload));
    },
  });

  wss.on('connection', (client, req) => {
    // Authenticate WebSocket connection
    let token = null;
    if (req && req.headers && req.headers.cookie) {
      const parsedCookies = Object.fromEntries(
        req.headers.cookie.split(';').map((c) => {
          const parts = c.trim().split('=');
          return [parts[0], decodeURIComponent(parts.slice(1).join('='))];
        })
      );
      token = parsedCookies.token;
    }
    if (!token && req && req.url) {
      try {
        const parsedUrl = new URL(req.url, 'http://localhost');
        token = parsedUrl.searchParams.get('token');
      } catch (_) {}
    }

    const user = token ? pgDb.verifyToken(token) : null;
    if (!user) {
      try {
        client.send(JSON.stringify({ type: 'error', error: 'Authentication required. Please log in.' }));
      } catch (_) {}
      client.close(4001, 'Unauthorized');
      return;
    }

    client.user = user;

    client.send(JSON.stringify({
      type: 'init',
      user: { id: user.id, name: user.name, email: user.email },
      index: currentIndex,
      underlying: currentIndex,
      indices: Object.keys(INSTRUMENTS).map((k) => ({
        key: k,
        displayName: resolvedConfigs[k]?.displayName || k,
        lotSize: indexData[k].lotSize,
        strikeStep: indexData[k].strikeStep,
      })),
      expiries: indexData[currentIndex].expiries,
      allExpiries: {
        BANKNIFTY: indexData.BANKNIFTY.expiries,
        NIFTY: indexData.NIFTY.expiries,
        SENSEX: indexData.SENSEX.expiries,
      },
      settings: db.getAllSettings(),
      positions: orderEngine.getLivePositions({ userId: user.id }),
      pnl: orderEngine.getPnlSummary({ userId: user.id }),
      funds: orderEngine.getFundsSummary({ userId: user.id }),
    }));

    client.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'select') {
          selectUnderlyingAndExpiry(msg.underlying || msg.index || currentIndex, msg.expiry);
          // Broadcast immediate update upon selection to authenticated clients
          wss.clients.forEach((c) => {
            if (c.readyState === 1 && c.user) {
              c.send(JSON.stringify(getSnapshotPayload(c.user.id)));
            }
          });
        }
      } catch (_) {}
    });
  });

  // Push a snapshot to each authenticated client twice a second.
  let snapshotCycle = 0;
  setInterval(() => {
    snapshotCycle++;
    // Periodically re-sync open positions subscriptions every 5 seconds (every 10 cycles of 500ms)
    if (snapshotCycle % 10 === 0) {
      syncPositionSubscriptions().catch(() => {});
    }

    if (!active) return;
    const curData = indexData[currentIndex];
    const curSpot = curData?.spot;

    // Spot re-centring check: if spot drifted > 4 strikes from the centre strike
    if (curSpot != null && active.strikes && active.strikes.length > 0) {
      let closestIdx = 0;
      let minDiff = Math.abs(active.strikes[0] - curSpot);
      for (let i = 1; i < active.strikes.length; i++) {
        const diff = Math.abs(active.strikes[i] - curSpot);
        if (diff < minDiff) {
          minDiff = diff;
          closestIdx = i;
        }
      }
      if (Math.abs(closestIdx - active.centerIndex) > 4) {
        console.log(`[RECENTRE] ${currentIndex} spot (${curSpot}) drifted ${Math.abs(closestIdx - active.centerIndex)} strikes from center (index ${active.centerIndex}, strike ${active.centerStrike}). Re-centring...`);
        selectUnderlyingAndExpiry(currentIndex, active.expiry);
      }
    }

    wss.clients.forEach((c) => {
      if (c.readyState === 1 && c.user) {
        c.send(JSON.stringify(getSnapshotPayload(c.user.id)));
      }
    });
  }, 500);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[PORT CONFLICT] Port ${PORT} is already in use by another process.`);
      console.error(`To resolve this, please stop the other process on port ${PORT} or configure a different PORT in .env.\n`);
      process.exit(1);
    } else {
      throw err;
    }
  });

  server.listen(PORT, '0.0.0.0', () => console.log(`Open http://0.0.0.0:${PORT}`));

  const gracefulShutdown = async (signal) => {
    console.log(`[SHUTDOWN] Received ${signal}. Closing server...`);
    try {
      wss.clients.forEach((c) => { try { c.close(1001, 'Server shutting down'); } catch (_) {} });
      wss.close();
      server.close(async () => {
        try {
          const pool = pgDb.getPool ? pgDb.getPool() : null;
          if (pool) await pool.end();
        } catch (_) {}
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    } catch (_) {
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
}

// Export internal state/handlers for automated testing without starting the network server
module.exports = {
  indexData,
  onTick,
  selectUnderlyingAndExpiry,
  selectIndexAndExpiry,
  getOrLoadUnderlyingData,
  setFeed: (f) => { feed = f; },
  setConfigs: (c) => { resolvedConfigs = c; },
  setScripMaster: (sm) => {
    globalScripMaster = sm;
    if (sm && universe.getAllUnderlyings().length === 0) {
      universe.buildUniverseFromScripMaster(sm);
    }
  },
  getCurrentIndex: () => currentIndex,
  getActive: () => active,
  getSnapshotPayload: (userId) => getSnapshotPayload(userId),
  getTicks: () => ticks,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
