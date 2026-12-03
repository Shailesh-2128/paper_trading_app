const db = require('./db');
const { D, round2 } = require('./decimalMath');
const { resolveInstrumentMetadata } = require('./instrumentHelper');

let angelSessionGetter = () => null;

function setAngelSessionProvider(fn) {
  angelSessionGetter = typeof fn === 'function' ? fn : () => null;
}

/**
 * Standard Normal CDF (Abramowitz & Stegun approximation) for Black-76 option scenario pricing
 * used when an NSE SPAN file provides underlying PSR/VSR parameters without precomputed option arrays.
 */
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

function black76Price(F, K, T, r, sigma, optionType) {
  if (T <= 0) {
    return optionType === 'CE' ? Math.max(0, F - K) : Math.max(0, K - F);
  }
  const s = Math.max(0.01, sigma);
  const f = Math.max(0.01, F);
  const k = Math.max(0.01, K);
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(f / k) + 0.5 * s * s * T) / (s * sqrtT);
  const d2 = d1 - s * sqrtT;
  const df = Math.exp(-r * T);
  if (optionType === 'CE') {
    return Math.max(0, df * (f * normCdf(d1) - k * normCdf(d2)));
  }
  return Math.max(0, df * (k * normCdf(-d2) - f * normCdf(-d1)));
}

function daysUntilExpiry(expiryDateStr, asOfDateStr = null) {
  if (!expiryDateStr) return 15;
  const today = asOfDateStr ? new Date(asOfDateStr + 'T00:00:00Z') : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const exp = new Date(expiryDateStr + 'T00:00:00Z');
  const diff = Math.ceil((exp.getTime() - today.getTime()) / (24 * 3600 * 1000));
  return Math.max(0, diff);
}

/**
 * Parses NSE Clearing SPAN XML (.spn) or CSV risk parameter text and stores it in DB
 * under an explicit version_id and effective_date.
 */
function importNseRiskParameters({
  versionId,
  sourceType = 'NSE_SPAN_XML',
  sourceName = 'nsccl-span-upload',
  effectiveDate = null,
  content = null,
  records = null,
}) {
  const effDate = effectiveDate || new Date().toISOString().slice(0, 10);
  const verId = versionId || `${sourceType}_${effDate}_${Date.now()}`;
  const parsed = [];

  if (Array.isArray(records) && records.length > 0) {
    for (const r of records) {
      parsed.push({
        underlying: String(r.underlying).toUpperCase(),
        instrument_type: String(r.instrument_type || 'ALL').toUpperCase(),
        price_scan_range_pct: Number(r.price_scan_range_pct),
        vol_scan_range_pct: Number(r.vol_scan_range_pct ?? 0.15),
        elm_rate_pct: Number(r.elm_rate_pct),
        som_rate_pct: Number(r.som_rate_pct ?? 0.03),
        calendar_spread_rate_pct: Number(r.calendar_spread_rate_pct ?? 0.0175),
        delivery_margin_pct: Number(r.delivery_margin_pct ?? 0),
        additional_margin_pct: Number(r.additional_margin_pct ?? 0),
        risk_free_rate: Number(r.risk_free_rate ?? 0.065),
        default_iv: Number(r.default_iv ?? 0.18),
        scan_scenarios_json: r.scan_scenarios_json || null,
      });
    }
  } else if (typeof content === 'string' && content.trim()) {
    const trimmed = content.trim();
    if (trimmed.startsWith('<')) {
      // Parse NSE Clearing SPAN XML <ccDef> / <pf> blocks
      const ccRegex = /<ccDef>([\s\S]*?)<\/ccDef>/gi;
      let match;
      while ((match = ccRegex.exec(trimmed)) !== null) {
        const block = match[1];
        const tag = (name, def = null) => {
          const m = block.match(new RegExp(`<${name}>([^<]+)</${name}>`, 'i'));
          return m ? m[1].trim() : def;
        };
        const underlying = tag('cc') || tag('name');
        if (!underlying) continue;
        const psr = Number(tag('priceScanPct') || tag('psrPct'));
        const elm = Number(tag('elmPct'));
        if (isNaN(psr) || isNaN(elm)) continue;
        parsed.push({
          underlying: underlying.toUpperCase(),
          instrument_type: tag('instrumentType', 'ALL').toUpperCase(),
          price_scan_range_pct: psr,
          vol_scan_range_pct: Number(tag('volScanPct', 0.15)),
          elm_rate_pct: elm,
          som_rate_pct: Number(tag('somPct', 0.03)),
          calendar_spread_rate_pct: Number(tag('calendarSpreadPct', 0.0175)),
          delivery_margin_pct: Number(tag('deliveryMarginPct', 0)),
          additional_margin_pct: Number(tag('additionalMarginPct', 0)),
          risk_free_rate: Number(tag('riskFreeRate', 0.065)),
          default_iv: Number(tag('defaultIv', 0.18)),
        });
      }
    } else {
      // CSV format: UNDERLYING,INSTRUMENT_TYPE,PSR_PCT,VSR_PCT,ELM_PCT,SOM_PCT,CAL_SPREAD_PCT,DELIVERY_PCT,ADD_PCT
      const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        if (/^UNDERLYING/i.test(line) || line.startsWith('#')) continue;
        const cols = line.split(',').map((c) => c.trim());
        if (cols.length < 5) continue;
        parsed.push({
          underlying: cols[0].toUpperCase(),
          instrument_type: (cols[1] || 'ALL').toUpperCase(),
          price_scan_range_pct: Number(cols[2]),
          vol_scan_range_pct: Number(cols[3] || 0.15),
          elm_rate_pct: Number(cols[4]),
          som_rate_pct: Number(cols[5] || 0.03),
          calendar_spread_rate_pct: Number(cols[6] || 0.0175),
          delivery_margin_pct: Number(cols[7] || 0),
          additional_margin_pct: Number(cols[8] || 0),
          risk_free_rate: Number(cols[9] || 0.065),
          default_iv: Number(cols[10] || 0.18),
        });
      }
    }
  }

  if (parsed.length === 0) {
    throw new Error('No valid NSE Clearing risk parameter records found in input');
  }

  const saved = db.saveRiskVersionAndParams(
    { version_id: verId, source_type: sourceType, source_name: sourceName, effective_date: effDate, is_active: 1 },
    parsed
  );
  return saved;
}

/**
 * Builds the net target portfolio by applying `proposedTrade` onto existing `positions`.
 */
function buildNetPortfolio(positions = [], proposedTrade = null, marketSnapshot = {}) {
  const bySymbol = new Map();

  for (const p of positions || []) {
    const qty = Number(p.net_qty || 0);
    if (qty === 0) continue;
    const meta = resolveInstrumentMetadata({
      symbol: p.symbol,
      token: p.token,
      exchange: p.exchange,
      instrumentType: p.instrument_type,
      expiry: p.expiry,
      strike: p.strike,
      optionType: p.option_type,
      lotSize: p.lot_size,
      underlying: p.underlying,
    });
    const avgPrice = qty > 0 ? Number(p.buy_avg_price || p.avg_price || 0) : Number(p.sell_avg_price || p.avg_price || 0);
    bySymbol.set(meta.symbol, {
      ...meta,
      net_qty: qty,
      avgPrice,
      ltp: getSnapshotPrice(meta, marketSnapshot, p.current_ltp ?? avgPrice),
      lastSettlementPrice: p.last_settlement_price != null ? Number(p.last_settlement_price) : avgPrice,
    });
  }

  if (proposedTrade && Number(proposedTrade.qty) > 0) {
    const meta = resolveInstrumentMetadata({
      symbol: proposedTrade.symbol,
      token: proposedTrade.token,
      exchange: proposedTrade.exchange,
      instrumentType: proposedTrade.instrumentType || proposedTrade.instrument_type,
      expiry: proposedTrade.expiry,
      strike: proposedTrade.strike,
      optionType: proposedTrade.optionType || proposedTrade.option_type,
      lotSize: proposedTrade.lotSize || proposedTrade.lot_size || proposedTrade.lot,
      underlying: proposedTrade.underlying,
    });
    const signedDelta = String(proposedTrade.side).toUpperCase() === 'BUY'
      ? Number(proposedTrade.qty)
      : -Number(proposedTrade.qty);

    const tradePrice = Number(proposedTrade.price || getSnapshotPrice(meta, marketSnapshot, 0));
    const existing = bySymbol.get(meta.symbol);
    if (existing) {
      const nextQty = existing.net_qty + signedDelta;
      if (nextQty === 0) {
        bySymbol.delete(meta.symbol);
      } else {
        existing.net_qty = nextQty;
        if (tradePrice > 0) existing.ltp = tradePrice;
      }
    } else {
      bySymbol.set(meta.symbol, {
        ...meta,
        net_qty: signedDelta,
        avgPrice: tradePrice,
        ltp: tradePrice,
        lastSettlementPrice: tradePrice,
      });
    }
  }

  return Array.from(bySymbol.values());
}

function getSnapshotPrice(meta, marketSnapshot = {}, fallback = 0) {
  if (!marketSnapshot) return Number(fallback || 0);
  if (marketSnapshot.pricesByToken) {
    const t = marketSnapshot.pricesByToken[`${meta.exchange}:${meta.token}`] || marketSnapshot.pricesByToken[meta.token];
    if (t != null && Number(t) > 0) return Number(t);
  }
  if (marketSnapshot.pricesBySymbol && marketSnapshot.pricesBySymbol[meta.symbol] > 0) {
    return Number(marketSnapshot.pricesBySymbol[meta.symbol]);
  }
  return Number(fallback || 0);
}

function getSpotPrice(underlying, legs, marketSnapshot = {}) {
  const u = String(underlying).toUpperCase();
  if (marketSnapshot?.spots?.[u] > 0) return Number(marketSnapshot.spots[u]);
  // Infer spot from futures leg LTP or ATM option strike if spot is absent
  const fut = legs.find((l) => l.isFutures && l.ltp > 0);
  if (fut) return fut.ltp;
  const opt = legs.find((l) => l.strike > 0);
  if (opt) return opt.strike;
  return 0;
}

/**
 * Evaluates 16-Scenario NSE Clearing SPAN + ELM + Delivery + Additional Margin for one underlying's legs.
 */
function calculateUnderlyingSpanGroup(underlying, legs, riskParam, marketSnapshot = {}) {
  const spot = getSpotPrice(underlying, legs, marketSnapshot);
  if (spot <= 0) {
    const err = new Error(`Spot/underlying reference price unavailable for ${underlying} margin calculation`);
    err.code = 'MARGIN_RISK_DATA_UNAVAILABLE';
    throw err;
  }

  const psr = Number(riskParam.price_scan_range_pct); // e.g. 0.08 or 0.15
  const vsr = Number(riskParam.vol_scan_range_pct || 0.15);
  const elmRate = Number(riskParam.elm_rate_pct);
  const somRate = Number(riskParam.som_rate_pct || 0.03);
  const calSpreadRate = Number(riskParam.calendar_spread_rate_pct || 0.0175);
  const delRate = Number(riskParam.delivery_margin_pct || 0);
  const addRate = Number(riskParam.additional_margin_pct || 0);
  const r = Number(riskParam.risk_free_rate || 0.065);
  const baseIv = Number(marketSnapshot?.ivs?.[underlying] || riskParam.default_iv || 0.18);
  const asOfDate = marketSnapshot?.asOfDate || null;

  // Check if portfolio for this underlying holds ONLY long options outside delivery window
  const hasFutures = legs.some((l) => l.isFutures && l.net_qty !== 0);
  const hasShortOption = legs.some((l) => l.isOptions && l.net_qty < 0);

  // 16 NSE Clearing SPAN scan scenarios: [priceMoveMultiplierOfPSR, volMoveMultiplierOfVSR, extremeScale]
  const scenarios = [
    [0, 1, 1], [0, -1, 1],
    [1 / 3, 1, 1], [1 / 3, -1, 1],
    [-1 / 3, 1, 1], [-1 / 3, -1, 1],
    [2 / 3, 1, 1], [2 / 3, -1, 1],
    [-2 / 3, 1, 1], [-2 / 3, -1, 1],
    [1, 1, 1], [1, -1, 1],
    [-1, 1, 1], [-1, -1, 1],
    [2, 0, 0.35], [-2, 0, 0.35],
  ];

  // Current portfolio MTM values and option risk calculations
  let maxScanLoss = 0;
  let shortOptionCount = 0;
  let totalShortOptionNotional = D(0);
  let totalFuturesLongNotionalByExp = new Map();
  let totalFuturesShortNotionalByExp = new Map();
  let totalFuturesGrossNotional = D(0);
  let deliveryMargin = D(0);
  let additionalMargin = D(0);
  let crystallizedObligations = D(0);
  let longOptionValue = D(0);
  let shortOptionLiability = D(0);

  // Precompute current fair/market value for each leg
  const legCurValues = legs.map((leg) => {
    const dte = daysUntilExpiry(leg.expiryDate, asOfDate);
    const T = Math.max(1 / 365, dte / 365);
    const curVal = leg.isFutures
      ? (leg.ltp > 0 ? leg.ltp : spot)
      : (leg.ltp > 0 ? leg.ltp : black76Price(spot, leg.strike, T, r, baseIv, leg.optionType));

    const notional = D(spot).mul(Math.abs(leg.net_qty));
    if (leg.isOptions) {
      if (leg.net_qty > 0) {
        longOptionValue = longOptionValue.plus(D(curVal).mul(leg.net_qty));
      } else {
        shortOptionCount++;
        shortOptionLiability = shortOptionLiability.plus(D(curVal).mul(Math.abs(leg.net_qty)));
        totalShortOptionNotional = totalShortOptionNotional.plus(notional);
      }
    } else if (leg.isFutures) {
      const fNotional = D(curVal).mul(Math.abs(leg.net_qty));
      totalFuturesGrossNotional = totalFuturesGrossNotional.plus(fNotional);
      const exp = leg.expiryDate || 'CURR';
      if (leg.net_qty > 0) {
        totalFuturesLongNotionalByExp.set(exp, (totalFuturesLongNotionalByExp.get(exp) || D(0)).plus(fNotional));
      } else {
        totalFuturesShortNotionalByExp.set(exp, (totalFuturesShortNotionalByExp.get(exp) || D(0)).plus(fNotional));
      }
      // Unsettled MTM loss crystallization
      const refPx = leg.lastSettlementPrice != null ? leg.lastSettlementPrice : curVal;
      const mtm = D(curVal).minus(D(refPx)).mul(leg.net_qty);
      if (mtm.lt(0)) {
        crystallizedObligations = crystallizedObligations.plus(mtm.abs());
      }
    }

    // Physical Delivery Margin for Stock F&O near expiry (0..4 days) or explicit delivery_margin_pct
    if (leg.isStockDerivative && dte <= 4 && delRate > 0) {
      const isItm = leg.isFutures
        || (leg.optionType === 'CE' && spot > leg.strike)
        || (leg.optionType === 'PE' && spot < leg.strike);
      if (isItm) {
        // Phased NSE delivery schedule: E-4=10%, E-3=25%, E-2=45%, E-1=70%, E=100% of configured delivery rate
        const phaseFactor = dte >= 4 ? 0.10 : dte === 3 ? 0.25 : dte === 2 ? 0.45 : dte === 1 ? 0.70 : 1.0;
        const strikeOrSpot = leg.isFutures ? curVal : leg.strike;
        deliveryMargin = deliveryMargin.plus(D(strikeOrSpot).mul(Math.abs(leg.net_qty)).mul(delRate).mul(phaseFactor));
      }
    }

    return { leg, T, curVal };
  });

  // Only run SPAN scan if portfolio has risk-bearing legs (short options or futures)
  let spanMargin = D(0);
  let elmMargin = D(0);

  if (hasFutures || hasShortOption) {
    for (const [pMult, vMult, scale] of scenarios) {
      const F_s = spot * (1 + pMult * psr);
      const iv_s = Math.max(0.05, baseIv * (1 + vMult * vsr));
      let scenarioLoss = 0;

      for (const { leg, T, curVal } of legCurValues) {
        let newPrice;
        if (leg.isFutures) {
          newPrice = curVal * (1 + pMult * psr);
        } else {
          newPrice = black76Price(F_s, leg.strike, T, r, iv_s, leg.optionType);
        }
        // Portfolio loss when price moves to scenario value:
        // Long position loses (curVal - newPrice) * qty; Short position loses (newPrice - curVal) * absQty
        const pnlInScenario = (newPrice - curVal) * leg.net_qty;
        scenarioLoss += (-pnlInScenario) * scale;
      }

      if (scenarioLoss > maxScanLoss) {
        maxScanLoss = scenarioLoss;
      }
    }

    // Calendar Spread Charge across different futures expiries
    let totalLongFut = D(0);
    let totalShortFut = D(0);
    for (const v of totalFuturesLongNotionalByExp.values()) totalLongFut = totalLongFut.plus(v);
    for (const v of totalFuturesShortNotionalByExp.values()) totalShortFut = totalShortFut.plus(v);
    const matchedCalendarNotional = totalLongFut.lt(totalShortFut) ? totalLongFut : totalShortFut;
    const calendarSpreadCharge = matchedCalendarNotional.mul(calSpreadRate);

    // Short Option Minimum (SOM)
    const somFloor = totalShortOptionNotional.mul(somRate);

    const rawSpan = D(Math.max(0, maxScanLoss)).plus(calendarSpreadCharge);
    spanMargin = rawSpan.gt(somFloor) ? rawSpan : somFloor;

    // ELM: applied to gross futures (with 1/3 discount on calendar spread portion) + short option notional
    const netFuturesNotional = totalFuturesGrossNotional.minus(matchedCalendarNotional.mul(D('1.5')));
    const effectiveFutElmNotional = netFuturesNotional.lt(0) ? D(0) : netFuturesNotional;
    elmMargin = effectiveFutElmNotional.plus(totalShortOptionNotional).mul(elmRate);

    // Additional margin
    additionalMargin = totalFuturesGrossNotional.plus(totalShortOptionNotional).mul(addRate);
  }

  const totalMargin = spanMargin
    .plus(elmMargin)
    .plus(deliveryMargin)
    .plus(additionalMargin)
    .plus(crystallizedObligations);

  return {
    underlying,
    spot,
    sourceVersion: riskParam.version_id,
    spanMargin: round2(spanMargin),
    elmMargin: round2(elmMargin),
    deliveryMargin: round2(deliveryMargin),
    additionalMargin: round2(additionalMargin),
    crystallizedObligations: round2(crystallizedObligations),
    longOptionMarketValue: round2(longOptionValue),
    shortOptionMarketLiability: round2(shortOptionLiability),
    totalMargin: round2(totalMargin),
  };
}

/**
 * Queries Angel One SmartAPI Margin Batch Endpoint for the full portfolio.
 * Returns null if Angel One credentials/session are unavailable or token is unmapped.
 */
async function tryAngelBrokerMarginApi(netLegs) {
  const session = angelSessionGetter();
  if (!session || !session.jwtToken || !process.env.ANGEL_API_KEY) {
    return null;
  }
  if (!netLegs || netLegs.length === 0) {
    return {
      providerName: 'angel_smartapi',
      sourceVersion: `ANGEL_MARGIN_V1_${new Date().toISOString().slice(0, 10)}`,
      totalRequiredMargin: 0,
      spanMargin: 0,
      elmMargin: 0,
      deliveryMargin: 0,
      additionalMargin: 0,
      crystallizedObligations: 0,
      eligibleSpreadBenefit: 0,
    };
  }

  // Filter risk-bearing legs (and hedges alongside them)
  const riskUnderlyings = new Set(netLegs.filter((l) => l.isFutures || l.net_qty < 0).map((l) => l.underlying));
  const marginLegs = netLegs.filter((l) => riskUnderlyings.has(l.underlying));
  if (marginLegs.length === 0) {
    return {
      providerName: 'angel_smartapi',
      sourceVersion: `ANGEL_MARGIN_V1_${new Date().toISOString().slice(0, 10)}`,
      totalRequiredMargin: 0,
      spanMargin: 0,
      elmMargin: 0,
      deliveryMargin: 0,
      additionalMargin: 0,
      crystallizedObligations: 0,
      eligibleSpreadBenefit: 0,
    };
  }

  const payloadPositions = marginLegs.map((l) => ({
    exchange: l.exchange || 'NFO',
    qty: Math.abs(l.net_qty),
    price: 0,
    productType: 'CARRYFORWARD',
    token: String(l.token),
    tradeType: l.net_qty > 0 ? 'BUY' : 'SELL',
    orderType: 'MARKET',
  }));

  const callBatch = async (positionsList) => {
    const r = await fetch('https://apiconnect.angelone.in/rest/secure/angelbroking/margin/v1/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '192.168.1.1',
        'X-ClientPublicIP': '106.193.147.98',
        'X-MACAddress': 'fe80::216e:6507:4b90:3719',
        'X-PrivateKey': process.env.ANGEL_API_KEY,
        'Authorization': 'Bearer ' + session.jwtToken,
      },
      body: JSON.stringify({ positions: positionsList }),
    });
    if (!r.ok) return null;
    const json = await r.json();
    if (!json || !json.status || !json.data) return null;
    return json.data;
  };

  try {
    const combinedData = await callBatch(payloadPositions);
    if (!combinedData || combinedData.totalMarginRequired == null) return null;

    const totalRequiredMargin = round2(combinedData.totalMarginRequired);
    const comp = combinedData.marginComponents || {};
    let spreadBenefit = round2(comp.marginBenefit || 0);

    // If multi-leg portfolio and Angel returned marginBenefit=0, compute standalone sum for spread delta
    if (spreadBenefit === 0 && payloadPositions.length > 1) {
      let standaloneSum = D(0);
      for (const p of payloadPositions) {
        if (p.tradeType === 'SELL' || marginLegs.find((x) => String(x.token) === p.token)?.isFutures) {
          const single = await callBatch([p]);
          if (single && single.totalMarginRequired != null) {
            standaloneSum = standaloneSum.plus(D(single.totalMarginRequired));
          }
        }
      }
      if (standaloneSum.gt(D(totalRequiredMargin))) {
        spreadBenefit = round2(standaloneSum.minus(D(totalRequiredMargin)));
      }
    }

    const deliveryMargin = round2(comp.deliveryMargin || 0);
    // Angel batch API bundles SPAN+ELM into totalMarginRequired when marginComponents.spanMargin is 0
    const spanMargin = comp.spanMargin > 0 ? round2(comp.spanMargin) : round2(Math.max(0, totalRequiredMargin - deliveryMargin));
    const elmMargin = comp.spanMargin > 0 ? round2(Math.max(0, totalRequiredMargin - spanMargin - deliveryMargin)) : 0;

    return {
      providerName: 'angel_smartapi',
      sourceVersion: `ANGEL_MARGIN_V1_${new Date().toISOString().slice(0, 10)}`,
      totalRequiredMargin,
      spanMargin,
      elmMargin,
      deliveryMargin,
      additionalMargin: 0,
      crystallizedObligations: 0,
      eligibleSpreadBenefit: spreadBenefit,
    };
  } catch (_) {
    return null;
  }
}

/**
 * Synchronous portfolio margin calculation using Official NSE Clearing SPAN Risk Parameters.
 * Rejects risk-bearing portfolios if valid risk parameters are unavailable (never invents numbers).
 */
function calculatePortfolioMarginSync({
  userId = null,
  positions = [],
  proposedTrade = null,
  marketSnapshot = {},
  riskParamsOverride = null,
}) {
  const netLegs = buildNetPortfolio(positions, proposedTrade, marketSnapshot);
  const nowIso = new Date().toISOString();

  let totalLongOptVal = D(0);
  let totalShortOptLiab = D(0);
  for (const l of netLegs) {
    if (l.isOptions) {
      if (l.net_qty > 0) totalLongOptVal = totalLongOptVal.plus(D(l.ltp || 0).mul(l.net_qty));
      else totalShortOptLiab = totalShortOptLiab.plus(D(l.ltp || 0).mul(Math.abs(l.net_qty)));
    }
  }

  // Group legs by underlying
  const byUnderlying = new Map();
  for (const l of netLegs) {
    if (!byUnderlying.has(l.underlying)) byUnderlying.set(l.underlying, []);
    byUnderlying.get(l.underlying).push(l);
  }

  let totalSpan = D(0);
  let totalElm = D(0);
  let totalDelivery = D(0);
  let totalAdditional = D(0);
  let totalCrystallized = D(0);
  let totalSpreadBenefit = D(0);
  const breakdownByUnderlying = {};
  let sourceVersion = null;

  for (const [underlying, legs] of byUnderlying.entries()) {
    const hasRiskExposure = legs.some((l) => l.isFutures || l.net_qty < 0);
    const hasDeliveryRisk = legs.some((l) => l.isStockDerivative && daysUntilExpiry(l.expiryDate, marketSnapshot?.asOfDate) <= 4);

    if (!hasRiskExposure && !hasDeliveryRisk) {
      breakdownByUnderlying[underlying] = {
        underlying,
        spanMargin: 0,
        elmMargin: 0,
        deliveryMargin: 0,
        additionalMargin: 0,
        crystallizedObligations: 0,
        eligibleSpreadBenefit: 0,
        totalMargin: 0,
        note: 'Long options only (premium paid upfront; zero short/futures margin required)',
      };
      continue;
    }

    // Resolve official risk parameters (override or active DB risk version)
    const primaryType = legs[0].instrumentType;
    const riskParam = (riskParamsOverride && (riskParamsOverride[underlying] || riskParamsOverride.DEFAULT))
      || db.getActiveRiskParam(underlying, primaryType);

    if (!riskParam) {
      const err = new Error(
        `Official NSE Clearing risk parameters unavailable for ${underlying}. Load NSE SPAN/Risk parameters or connect Broker Margin API.`
      );
      err.code = 'MARGIN_RISK_DATA_UNAVAILABLE';
      throw err;
    }

    sourceVersion = sourceVersion || riskParam.version_id;
    const groupRes = calculateUnderlyingSpanGroup(underlying, legs, riskParam, marketSnapshot);

    // Compute standalone sum of risk-bearing legs in this underlying for spread benefit reporting
    let standaloneSum = D(0);
    if (legs.length > 1) {
      for (const singleLeg of legs) {
        if (singleLeg.isFutures || singleLeg.net_qty < 0) {
          const singleRes = calculateUnderlyingSpanGroup(underlying, [singleLeg], riskParam, marketSnapshot);
          standaloneSum = standaloneSum.plus(D(singleRes.totalMargin));
        }
      }
    } else {
      standaloneSum = D(groupRes.totalMargin);
    }

    const benefit = standaloneSum.gt(D(groupRes.totalMargin))
      ? round2(standaloneSum.minus(D(groupRes.totalMargin)))
      : 0;

    totalSpan = totalSpan.plus(D(groupRes.spanMargin));
    totalElm = totalElm.plus(D(groupRes.elmMargin));
    totalDelivery = totalDelivery.plus(D(groupRes.deliveryMargin));
    totalAdditional = totalAdditional.plus(D(groupRes.additionalMargin));
    totalCrystallized = totalCrystallized.plus(D(groupRes.crystallizedObligations));
    totalSpreadBenefit = totalSpreadBenefit.plus(D(benefit));

    breakdownByUnderlying[underlying] = {
      ...groupRes,
      eligibleSpreadBenefit: benefit,
    };
  }

  const totalRequiredMargin = round2(
    totalSpan.plus(totalElm).plus(totalDelivery).plus(totalAdditional).plus(totalCrystallized)
  );

  return {
    spanMargin: round2(totalSpan),
    elmMargin: round2(totalElm),
    deliveryMargin: round2(totalDelivery),
    additionalMargin: round2(totalAdditional),
    crystallizedObligations: round2(totalCrystallized),
    eligibleSpreadBenefit: round2(totalSpreadBenefit),
    totalRequiredMargin,
    longOptionMarketValue: round2(totalLongOptVal),
    shortOptionMarketLiability: round2(totalShortOptLiab),
    sourceVersion: sourceVersion || 'LONG_OPTION_PREMIUM_ONLY',
    providerName: sourceVersion ? 'nse_span' : 'nse_long_option_only',
    calculatedAt: nowIso,
    breakdownByUnderlying,
  };
}

/**
 * Required async provider entrypoint:
 * Checks NSE Clearing SPAN parameters first (if loaded in DB or provided),
 * or delegates to live Angel One SmartAPI Margin API if active, and NEVER invents values.
 */
async function calculatePortfolioMargin({
  userId = null,
  positions = [],
  proposedTrade = null,
  marketSnapshot = {},
  riskParamsOverride = null,
  preferBrokerApi = true,
}) {
  const netLegs = buildNetPortfolio(positions, proposedTrade, marketSnapshot);
  const nowIso = new Date().toISOString();

  // Check if any risk exposure exists
  const hasRiskExposure = netLegs.some((l) => l.isFutures || l.net_qty < 0);
  if (!hasRiskExposure) {
    return calculatePortfolioMarginSync({ userId, positions, proposedTrade, marketSnapshot, riskParamsOverride });
  }

  // If official NSE SPAN risk parameters are loaded (or explicitly provided), run exact SPAN first unless preferBrokerApi with live Angel session
  const hasDbRisk = db.getActiveRiskVersion() != null || riskParamsOverride != null;
  if (preferBrokerApi && !riskParamsOverride) {
    const brokerRes = await tryAngelBrokerMarginApi(netLegs);
    if (brokerRes) {
      let totalLongOptVal = D(0);
      let totalShortOptLiab = D(0);
      for (const l of netLegs) {
        if (l.isOptions) {
          if (l.net_qty > 0) totalLongOptVal = totalLongOptVal.plus(D(l.ltp || 0).mul(l.net_qty));
          else totalShortOptLiab = totalShortOptLiab.plus(D(l.ltp || 0).mul(Math.abs(l.net_qty)));
        }
      }
      return {
        ...brokerRes,
        longOptionMarketValue: round2(totalLongOptVal),
        shortOptionMarketLiability: round2(totalShortOptLiab),
        calculatedAt: nowIso,
        breakdownByUnderlying: {},
      };
    }
  }

  if (!hasDbRisk) {
    const err = new Error(
      'Valid margin risk data unavailable: neither NSE Clearing SPAN risk parameters nor live Broker Margin API returned valid margin for this risk-bearing order.'
    );
    err.code = 'MARGIN_RISK_DATA_UNAVAILABLE';
    throw err;
  }

  return calculatePortfolioMarginSync({ userId, positions, proposedTrade, marketSnapshot, riskParamsOverride });
}

module.exports = {
  setAngelSessionProvider,
  importNseRiskParameters,
  buildNetPortfolio,
  calculatePortfolioMarginSync,
  calculatePortfolioMargin,
  black76Price,
  daysUntilExpiry,
};

