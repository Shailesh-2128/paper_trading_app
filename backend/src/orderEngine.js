const db = require('./db');
const { D, round2, round4, roundTick } = require('./decimalMath');
const { resolveInstrumentMetadata, assertNotExpired } = require('./instrumentHelper');
const chargesEngine = require('./chargesEngine');
const marginProvider = require('./marginProvider');
const walletEngine = require('./walletEngine');

let ltpProvider = () => null;
let spotProvider = () => ({});

function setLtpProvider(fn) {
  ltpProvider = typeof fn === 'function' ? fn : () => null;
}

function setSpotProvider(fn) {
  spotProvider = typeof fn === 'function' ? fn : () => ({});
}

function getLtp(token, exchange = null) {
  try {
    return ltpProvider(token, exchange);
  } catch (_) {
    return null;
  }
}

function buildMarketSnapshot(meta, overridePrice = null, asOfDate = null) {
  const spots = spotProvider() || {};
  const pricesByToken = {};
  const pricesBySymbol = {};
  if (meta && meta.token && overridePrice > 0) {
    pricesByToken[`${meta.exchange}:${meta.token}`] = overridePrice;
    pricesByToken[String(meta.token)] = overridePrice;
    pricesBySymbol[meta.symbol] = overridePrice;
  }
  return {
    spots,
    pricesByToken,
    pricesBySymbol,
    asOfDate: asOfDate || new Date().toISOString().slice(0, 10),
  };
}

/**
 * Classifies order intent relative to the user's existing position in that contract.
 */
function classifyPositionIntent(oldNetQty, side, orderQty) {
  const oldQty = Number(oldNetQty || 0);
  const q = Number(orderQty);
  const s = String(side).toUpperCase();

  if (oldQty === 0) {
    return {
      intent: s === 'BUY' ? 'BUY_TO_OPEN' : 'SELL_TO_OPEN',
      closeQty: 0,
      openQty: q,
      isReversal: false,
    };
  }
  if (oldQty > 0) {
    if (s === 'BUY') {
      return { intent: 'BUY_TO_OPEN', closeQty: 0, openQty: q, isReversal: false };
    }
    if (q <= oldQty) {
      return { intent: 'SELL_TO_CLOSE', closeQty: q, openQty: 0, isReversal: false };
    }
    return { intent: 'REVERSAL', closeQty: oldQty, openQty: q - oldQty, isReversal: true };
  }
  // oldQty < 0 (currently Short)
  const absShort = Math.abs(oldQty);
  if (s === 'SELL') {
    return { intent: 'SELL_TO_OPEN', closeQty: 0, openQty: q, isReversal: false };
  }
  if (q <= absShort) {
    return { intent: 'BUY_TO_CLOSE', closeQty: q, openQty: 0, isReversal: false };
  }
  return { intent: 'REVERSAL', closeQty: absShort, openQty: q - absShort, isReversal: true };
}

/**
 * Evaluates order inputs, execution price (with configurable slippage),
 * full statutory charges, and portfolio margin delta.
 */
function prepareOrderEvaluation({
  symbol,
  token,
  exchange = 'NFO',
  side,
  qty,
  orderType = 'MARKET',
  price = null,
  product = 'INTRADAY',
  userId = null,
  instrumentType = null,
  expiry = null,
  strike = null,
  optionType = null,
  lotSize = null,
  underlying = null,
  asOfDate = null,
  riskParamsOverride = null,
  marketSnapshot = null,
  applySlippage = true,
}) {
  if (!symbol) throw new Error('Missing required field: symbol');
  if (!token) throw new Error('Missing required field: token');
  if (!side || !['BUY', 'SELL'].includes(String(side).toUpperCase())) {
    throw new Error('Invalid side: must be BUY or SELL');
  }
  const cleanSide = String(side).toUpperCase();

  const numQty = parseInt(qty, 10);
  if (isNaN(numQty) || numQty <= 0 || Number(qty) !== numQty) {
    throw new Error('Invalid quantity: must be positive integer');
  }

  const cleanOrderType = (orderType || 'MARKET').toUpperCase();
  if (!['MARKET', 'LIMIT'].includes(cleanOrderType)) {
    throw new Error('Invalid orderType: must be MARKET or LIMIT');
  }

  let numPrice = price != null && price !== '' ? Number(price) : null;
  if (numPrice != null && (isNaN(numPrice) || numPrice < 0)) {
    throw new Error('Invalid price: must be a non-negative number');
  }
  if (cleanOrderType === 'LIMIT' && (numPrice == null || numPrice <= 0)) {
    throw new Error('Limit order requires a valid positive price');
  }

  const meta = resolveInstrumentMetadata({
    symbol,
    token,
    exchange,
    instrumentType,
    expiry,
    strike,
    optionType,
    lotSize,
    underlying,
  });

  // Check expired contract
  assertNotExpired(meta, asOfDate);

  // Lot-size validation
  if (meta.lotSize > 1 && numQty % meta.lotSize !== 0) {
    const err = new Error(`Quantity (${numQty}) must be a multiple of lot size (${meta.lotSize})`);
    err.code = 'INVALID_LOT_SIZE';
    throw err;
  }

  // Resolve market / fill price
  const currentLtp = getLtp(meta.token, meta.exchange);
  let basePrice;
  if (cleanOrderType === 'MARKET') {
    if (currentLtp != null && currentLtp > 0) {
      basePrice = currentLtp;
    } else if (numPrice != null && numPrice > 0) {
      basePrice = numPrice;
    } else {
      throw new Error(`No market tick available for ${meta.symbol} (${meta.token}). Please specify a price or wait for market tick.`);
    }
  } else {
    basePrice = numPrice;
  }

  let slippage = 0;
  let fillPrice = round2(basePrice);
  if (applySlippage) {
    const slippagePct = parseFloat(db.getSetting('slippage_pct', '0.05')) || 0;
    if (slippagePct > 0) {
      const rawSlip = D(basePrice).mul(D(slippagePct).div(100));
      slippage = round2(rawSlip);
      const rawFill = cleanSide === 'BUY' ? D(basePrice).plus(rawSlip) : D(basePrice).minus(rawSlip);
      fillPrice = Math.max(meta.tickSize || 0.05, roundTick(rawFill, meta.tickSize || 0.05));
    }
  }

  const walletSummary = walletEngine.getWalletSummary({ userId });
  const existingPos = db.getPosition(meta.symbol, userId);
  const oldNetQty = existingPos ? Number(existingPos.net_qty || 0) : 0;
  const intentInfo = classifyPositionIntent(oldNetQty, cleanSide, numQty);

  const charges = chargesEngine.calculateTradeCharges({
    exchange: meta.exchange,
    instrumentType: meta.instrumentType,
    instrumentCategory: meta.instrumentCategory,
    side: cleanSide,
    price: fillPrice,
    qty: numQty,
    ordersCount: 1,
    asOfDate,
  });

  const snap = marketSnapshot || buildMarketSnapshot(meta, fillPrice, asOfDate);
  if (meta.token && !snap.pricesByToken[`${meta.exchange}:${meta.token}`]) {
    snap.pricesByToken[`${meta.exchange}:${meta.token}`] = fillPrice;
    snap.pricesByToken[String(meta.token)] = fillPrice;
    snap.pricesBySymbol[meta.symbol] = fillPrice;
  }

  // Enrich open positions with current LTP for portfolio margin evaluation
  const openPositions = db.getPositions({ userId }).filter((p) => Number(p.net_qty) !== 0).map((p) => {
    const livePx = getLtp(p.token, p.exchange);
    return { ...p, current_ltp: livePx != null ? livePx : (p.net_qty > 0 ? p.buy_avg_price : p.sell_avg_price) };
  });

  return {
    meta,
    cleanSide,
    numQty,
    cleanOrderType,
    numPrice,
    basePrice,
    fillPrice,
    slippage,
    product: (product || 'INTRADAY').toUpperCase(),
    walletSummary,
    existingPos,
    oldNetQty,
    intentInfo,
    charges,
    snap,
    openPositions,
    asOfDate,
    riskParamsOverride,
  };
}

/**
 * Computes financial requirements (premium flow, margin change, charges, sufficiency)
 * given a `marginResult` for the proposed post-trade portfolio.
 */
function finalizeMarginFinancials(evalData, afterMarginResult, beforeMarginResult = null) {
  const {
    meta,
    cleanSide,
    numQty,
    fillPrice,
    walletSummary,
    existingPos,
    oldNetQty,
    intentInfo,
    charges,
  } = evalData;

  const prevBlockedMargin = D(walletSummary.blockedMargin);
  const newPortfolioMargin = D(afterMarginResult.totalRequiredMargin || 0);
  const marginDelta = round2(newPortfolioMargin.minus(prevBlockedMargin));

  // Option premium flows vs Futures margin-only flows
  let premiumPayable = 0;
  let premiumReceivable = 0;
  let optionBuyCashOutflow = D(0);
  let optionCloseProceedsCredit = D(0);
  let newShortOptionHeldPremium = D(0);
  let releasedShortOptionHeldPremium = D(0);

  if (meta.isOptions) {
    const totalPrem = D(fillPrice).mul(numQty);
    if (cleanSide === 'BUY') {
      premiumPayable = round2(totalPrem);
      optionBuyCashOutflow = totalPrem;
      if (intentInfo.closeQty > 0 && existingPos) {
        const absOld = Math.abs(oldNetQty);
        const existingHeld = D(existingPos.unreleased_premium_credit || D(existingPos.sell_avg_price || 0).mul(absOld));
        releasedShortOptionHeldPremium = absOld > 0
          ? D(round2(existingHeld.mul(intentInfo.closeQty).div(absOld)))
          : D(0);
      }
    } else {
      // SELL options
      premiumReceivable = round2(totalPrem);
      if (intentInfo.closeQty > 0) {
        // Closing Long option frees real proceeds immediately
        optionCloseProceedsCredit = D(fillPrice).mul(intentInfo.closeQty);
      }
      if (intentInfo.openQty > 0) {
        // Short option premium received is NOT usable as available funds to fund new margin/trades
        newShortOptionHeldPremium = D(fillPrice).mul(intentInfo.openQty);
      }
    }
  }

  // Futures incremental realized P&L impact when closing/reducing
  let futuresCloseCashImpact = D(0);
  if (meta.isFutures && intentInfo.closeQty > 0 && existingPos) {
    const refPx = D(
      existingPos.last_settlement_price != null
        ? existingPos.last_settlement_price
        : (oldNetQty > 0 ? existingPos.buy_avg_price : existingPos.sell_avg_price)
    );
    futuresCloseCashImpact = oldNetQty > 0
      ? D(fillPrice).minus(refPx).mul(intentInfo.closeQty)
      : refPx.minus(D(fillPrice)).mul(intentInfo.closeQty);
  }

  // Net required upfront liquidity check:
  // Available after = availableFunds + releasedShortMargin + releasedShortHeldPrem + optionCloseProceeds + futuresCloseCash - optionBuyOutflow - additionalMarginNeeded - charges
  const availBefore = D(walletSummary.availableFunds);
  const availAfter = availBefore
    .minus(D(marginDelta)) // positive marginDelta reduces available; negative releases available
    .minus(optionBuyCashOutflow)
    .plus(optionCloseProceedsCredit)
    .plus(releasedShortOptionHeldPremium)
    .plus(futuresCloseCashImpact)
    .minus(D(charges.totalCharges));

  // Explicit requiredFunds display amount for BUY vs SELL
  let requiredMargin = 0;
  if (meta.isOptions && cleanSide === 'BUY' && intentInfo.openQty > 0) {
    requiredMargin = round2(D(premiumPayable).plus(D(marginDelta > 0 ? marginDelta : 0)).plus(D(charges.totalCharges)));
  } else if (intentInfo.openQty === 0) {
    // Pure close: required margin is only any cash shortfall/charges (usually 0 or brokerage)
    requiredMargin = round2(D(marginDelta > 0 ? marginDelta : 0).plus(D(charges.totalCharges)));
  } else {
    requiredMargin = round2(D(marginDelta > 0 ? marginDelta : 0).plus(D(charges.totalCharges)));
  }

  // Strictly block opening new risk if available funds go negative
  const isPureClose = intentInfo.openQty === 0;
  const allowNegativeClose = isPureClose && Boolean(evalData.forceClose);
  const canPlace = availAfter.gte(0) || allowNegativeClose;

  return {
    orderAmount: round2(D(fillPrice).mul(numQty)),
    premiumPayable,
    premiumReceivable,
    brokerage: charges.brokerage,
    charges,
    requiredMargin,
    requiredBuyAmount: meta.isOptions && cleanSide === 'BUY' ? requiredMargin : 0,
    requiredSellMargin: (meta.isOptions && cleanSide === 'SELL' && intentInfo.openQty > 0) || meta.isFutures ? requiredMargin : 0,
    portfolioMarginAfter: round2(newPortfolioMargin),
    marginDelta,
    spanMargin: afterMarginResult.spanMargin,
    elmMargin: afterMarginResult.elmMargin,
    deliveryMargin: afterMarginResult.deliveryMargin,
    additionalMargin: afterMarginResult.additionalMargin,
    crystallizedObligations: afterMarginResult.crystallizedObligations,
    eligibleSpreadBenefit: afterMarginResult.eligibleSpreadBenefit,
    marginSourceVersion: afterMarginResult.sourceVersion,
    marginProvider: afterMarginResult.providerName,
    availableBalance: round2(availBefore),
    availableFunds: round2(availBefore),
    balanceAfterTrade: round2(availAfter),
    canPlace,
    positionIntent: intentInfo.intent,
    closeQty: intentInfo.closeQty,
    openQty: intentInfo.openQty,
    optionBuyCashOutflow: round2(optionBuyCashOutflow),
    optionCloseProceedsCredit: round2(optionCloseProceedsCredit),
    newShortOptionHeldPremium: round2(newShortOptionHeldPremium),
    releasedShortOptionHeldPremium: round2(releasedShortOptionHeldPremium),
    futuresCloseCashImpact: round2(futuresCloseCashImpact),
  };
}

/**
 * Core atomic database persistence for a validated order evaluation.
 */
function commitOrderExecution({
  evalData,
  marginSummary,
  afterMarginResult,
  source = 'manual',
  idempotencyKey = null,
  userId = null,
  exitRules = null,
}) {
  const {
    meta,
    cleanSide,
    numQty,
    cleanOrderType,
    numPrice,
    fillPrice,
    slippage,
    product,
    existingPos,
    oldNetQty,
    intentInfo,
    charges,
  } = evalData;

  const mode = db.getSetting('mode', 'PAPER');
  const now = new Date().toISOString();
  const orderId = 'ORD-' + Date.now() + '-' + Math.floor(Math.random() * 100000);
  const tradeId = 'TRD-' + Date.now() + '-' + Math.floor(Math.random() * 100000);
  const uk = db.userKeyOf(userId);

  return db.transaction(() => {
    // Re-check idempotency inside transaction
    if (idempotencyKey) {
      const existingOrd = db.getOrderByIdempotencyKey(idempotencyKey, userId);
      if (existingOrd) {
        return {
          duplicate: true,
          order: existingOrd,
          trade: db.db.prepare('SELECT * FROM trades WHERE order_id = ?').get(existingOrd.order_id) || null,
          position: db.getPosition(existingOrd.symbol, userId),
          funds: getFundsSummary({ userId }),
          charges: existingOrd.charges_breakdown ? JSON.parse(existingOrd.charges_breakdown) : null,
        };
      }
    }

    // Ensure instrument master row exists
    db.upsertInstrument({
      token: meta.token,
      exchange: meta.exchange,
      symbol: meta.symbol,
      underlying: meta.underlying,
      instrument_type: meta.instrumentType,
      option_type: meta.optionType,
      strike: meta.strike,
      expiry_date: meta.expiryDate,
      lot_size: meta.lotSize,
      tick_size: meta.tickSize,
      settlement_type: meta.settlementType,
      is_active: 1,
      updated_at: now,
    });

    // Calculate Position Netting, Average Price, Reversal & Gross/Net Realized PnL
    let pos = existingPos
      ? { ...existingPos }
      : {
          user_id: userId || null,
          user_key: uk,
          symbol: meta.symbol,
          token: String(meta.token),
          exchange: meta.exchange,
          product,
          net_qty: 0,
          buy_qty: 0,
          buy_avg_price: 0,
          sell_qty: 0,
          sell_avg_price: 0,
          realised_pnl: 0,
          gross_realised_pnl: 0,
          net_realised_pnl: 0,
          total_brokerage: 0,
          total_charges: 0,
          used_margin: 0,
          unreleased_premium_credit: 0,
          mtm_settled_pnl: 0,
          last_settlement_price: null,
          last_mtm_date: null,
          mode,
          underlying: meta.underlying,
          instrument_type: meta.instrumentType,
          expiry: meta.expiryDate,
          option_type: meta.optionType,
          strike: meta.strike,
          lot_size: meta.lotSize,
          status: 'OPEN',
          closed_at: null,
          updated_at: now,
        };

    pos.user_key = uk;
    pos.underlying = meta.underlying;
    pos.instrument_type = meta.instrumentType;
    pos.expiry = meta.expiryDate;
    pos.option_type = meta.optionType;
    pos.strike = meta.strike;
    pos.lot_size = meta.lotSize;

    let tradeRealizedGrossPnl = D(0);
    let mtmReleasedOnClose = D(0);

    if (oldNetQty === 0) {
      if (cleanSide === 'BUY') {
        pos.net_qty = numQty;
        pos.buy_qty = numQty;
        pos.buy_avg_price = fillPrice;
        pos.sell_qty = 0;
        pos.sell_avg_price = 0;
      } else {
        pos.net_qty = -numQty;
        pos.sell_qty = numQty;
        pos.sell_avg_price = fillPrice;
        pos.buy_qty = 0;
        pos.buy_avg_price = 0;
      }
      if (meta.isFutures) {
        pos.last_settlement_price = fillPrice;
        pos.mtm_settled_pnl = 0;
      }
    } else if (oldNetQty > 0) {
      if (cleanSide === 'BUY') {
        const newQty = oldNetQty + numQty;
        pos.buy_avg_price = round2(
          D(pos.buy_avg_price).mul(oldNetQty).plus(D(fillPrice).mul(numQty)).div(newQty)
        );
        pos.buy_qty = Number(pos.buy_qty || 0) + numQty;
        pos.net_qty = newQty;
        if (meta.isFutures && pos.last_settlement_price == null) {
          pos.last_settlement_price = pos.buy_avg_price;
        }
      } else {
        const closeQty = intentInfo.closeQty;
        tradeRealizedGrossPnl = D(fillPrice).minus(D(pos.buy_avg_price)).mul(closeQty);
        pos.realised_pnl = round2(D(pos.realised_pnl || 0).plus(tradeRealizedGrossPnl));
        pos.gross_realised_pnl = pos.realised_pnl;
        pos.sell_qty = Number(pos.sell_qty || 0) + closeQty;
        pos.net_qty = oldNetQty - numQty;

        if (meta.isFutures && Number(pos.mtm_settled_pnl || 0) !== 0) {
          mtmReleasedOnClose = D(pos.mtm_settled_pnl).mul(closeQty).div(oldNetQty);
          pos.mtm_settled_pnl = round2(D(pos.mtm_settled_pnl).minus(mtmReleasedOnClose));
        }

        if (pos.net_qty < 0) {
          // Reversed to Short
          const shortQty = Math.abs(pos.net_qty);
          pos.sell_qty = shortQty;
          pos.sell_avg_price = fillPrice;
          pos.buy_qty = 0;
          pos.buy_avg_price = 0;
          if (meta.isFutures) {
            pos.last_settlement_price = fillPrice;
            pos.mtm_settled_pnl = 0;
          }
        } else if (pos.net_qty === 0) {
          pos.buy_qty = 0;
          pos.buy_avg_price = 0;
          pos.sell_qty = 0;
          pos.sell_avg_price = 0;
          pos.last_settlement_price = null;
          pos.mtm_settled_pnl = 0;
        }
      }
    } else {
      // Currently Short (oldNetQty < 0)
      const currentShortQty = Math.abs(oldNetQty);
      if (cleanSide === 'SELL') {
        const newShortQty = currentShortQty + numQty;
        pos.sell_avg_price = round2(
          D(pos.sell_avg_price).mul(currentShortQty).plus(D(fillPrice).mul(numQty)).div(newShortQty)
        );
        pos.sell_qty = Number(pos.sell_qty || 0) + numQty;
        pos.net_qty = -newShortQty;
        if (meta.isFutures && pos.last_settlement_price == null) {
          pos.last_settlement_price = pos.sell_avg_price;
        }
      } else {
        const closeQty = intentInfo.closeQty;
        tradeRealizedGrossPnl = D(pos.sell_avg_price).minus(D(fillPrice)).mul(closeQty);
        pos.realised_pnl = round2(D(pos.realised_pnl || 0).plus(tradeRealizedGrossPnl));
        pos.gross_realised_pnl = pos.realised_pnl;
        pos.buy_qty = Number(pos.buy_qty || 0) + closeQty;
        pos.net_qty = oldNetQty + numQty;

        if (meta.isFutures && Number(pos.mtm_settled_pnl || 0) !== 0) {
          mtmReleasedOnClose = D(pos.mtm_settled_pnl).mul(closeQty).div(currentShortQty);
          pos.mtm_settled_pnl = round2(D(pos.mtm_settled_pnl).minus(mtmReleasedOnClose));
        }

        if (pos.net_qty > 0) {
          // Reversed to Long
          const longQty = pos.net_qty;
          pos.buy_qty = longQty;
          pos.buy_avg_price = fillPrice;
          pos.sell_qty = 0;
          pos.sell_avg_price = 0;
          if (meta.isFutures) {
            pos.last_settlement_price = fillPrice;
            pos.mtm_settled_pnl = 0;
          }
        } else if (pos.net_qty === 0) {
          pos.buy_qty = 0;
          pos.buy_avg_price = 0;
          pos.sell_qty = 0;
          pos.sell_avg_price = 0;
          pos.last_settlement_price = null;
          pos.mtm_settled_pnl = 0;
        }
      }
    }

    // Track position unreleased premium credit & used margin
    if (meta.isOptions) {
      if (pos.net_qty < 0) {
        const curHeld = D(pos.unreleased_premium_credit || 0)
          .minus(D(marginSummary.releasedShortOptionHeldPremium || 0))
          .plus(D(marginSummary.newShortOptionHeldPremium || 0));
        pos.unreleased_premium_credit = round2(curHeld.lt(0) ? 0 : curHeld);
      } else {
        pos.unreleased_premium_credit = 0;
      }
    }

    // Exit rules handling (preserve existing SL/TP feature)
    if (pos.net_qty !== 0) {
      pos.status = 'OPEN';
      pos.closed_at = null;
      if (exitRules && (exitRules.tp_value || exitRules.sl_value || exitRules.trailing_enabled)) {
        pos.exit_rules = JSON.stringify(buildPositionExitRulesObj(pos, exitRules));
      }
    } else {
      pos.status = 'CLOSED';
      pos.closed_at = now;
      pos.exit_rules = null;
      pos.used_margin = 0;
      pos.unreleased_premium_credit = 0;
    }

    // Update position charges & net realized P&L
    pos.total_brokerage = round2(D(pos.total_brokerage || 0).plus(D(charges.brokerage)));
    pos.total_charges = round2(D(pos.total_charges || 0).plus(D(charges.totalCharges)));
    pos.net_realised_pnl = round2(D(pos.gross_realised_pnl || 0).minus(D(pos.total_charges || 0)));

    // Set position used_margin from underlying margin breakdown if open
    if (pos.net_qty !== 0) {
      const uBreakdown = afterMarginResult?.breakdownByUnderlying?.[meta.underlying];
      if (pos.isFutures || pos.net_qty < 0 || meta.isFutures) {
        pos.used_margin = round2(uBreakdown?.totalMargin != null ? uBreakdown.totalMargin : afterMarginResult.totalRequiredMargin);
      } else {
        // Long option does not block margin; display 0 used margin (capital tied up is premium paid)
        pos.used_margin = 0;
      }
    }
    pos.updated_at = now;

    // 1. Insert Order
    const orderRecord = db.insertOrder({
      user_id: userId || null,
      order_id: orderId,
      symbol: meta.symbol,
      token: String(meta.token),
      exchange: meta.exchange,
      side: cleanSide,
      qty: numQty,
      order_type: cleanOrderType,
      price: numPrice,
      product,
      status: 'COMPLETE',
      filled_qty: numQty,
      avg_price: fillPrice,
      slippage,
      brokerage: charges.brokerage,
      source: source || 'manual',
      mode,
      reject_reason: null,
      idempotency_key: idempotencyKey || null,
      position_intent: intentInfo.intent,
      instrument_type: meta.instrumentType,
      expiry: meta.expiryDate,
      strike: meta.strike,
      option_type: meta.optionType,
      lot_size: meta.lotSize,
      total_charges: charges.totalCharges,
      charges_breakdown: charges.breakdown,
      blocked_margin: marginSummary.marginDelta > 0 ? marginSummary.marginDelta : 0,
      premium_amount: meta.isOptions ? round2(D(fillPrice).mul(numQty)) : 0,
      created_at: now,
      updated_at: now,
    });

    db.insertOrderEvent({
      order_id: orderId,
      user_id: userId || null,
      event_type: 'EXECUTED',
      previous_status: 'VALIDATED',
      new_status: 'COMPLETE',
      details: {
        intent: intentInfo.intent,
        fillPrice,
        qty: numQty,
        charges: charges.breakdown,
        marginDelta: marginSummary.marginDelta,
      },
      created_at: now,
    });

    // 2. Insert Trade
    const netTradePnl = round2(tradeRealizedGrossPnl.minus(D(charges.totalCharges)));
    const premiumFlowSigned = meta.isOptions
      ? (cleanSide === 'BUY' ? -round2(D(fillPrice).mul(numQty)) : round2(D(fillPrice).mul(numQty)))
      : 0;

    const tradeRecord = db.insertTrade({
      user_id: userId || null,
      trade_id: tradeId,
      order_id: orderId,
      symbol: meta.symbol,
      token: String(meta.token),
      exchange: meta.exchange,
      side: cleanSide,
      qty: numQty,
      price: fillPrice,
      slippage,
      brokerage: charges.brokerage,
      mode,
      position_intent: intentInfo.intent,
      instrument_type: meta.instrumentType,
      expiry: meta.expiryDate,
      strike: meta.strike,
      option_type: meta.optionType,
      lot_size: meta.lotSize,
      turnover: charges.turnover,
      stt: charges.stt,
      gst: charges.gst,
      exchange_charges: charges.exchangeCharges,
      sebi_charges: charges.sebiCharges,
      stamp_duty: charges.stampDuty,
      total_charges: charges.totalCharges,
      realized_gross_pnl: round2(tradeRealizedGrossPnl),
      realized_net_pnl: netTradePnl,
      premium_flow: premiumFlowSigned,
      margin_impact: marginSummary.marginDelta,
      executed_at: now,
    });

    // 3. Save Margin Snapshot
    db.insertMarginSnapshot({
      user_id: userId || null,
      trigger_type: 'ORDER',
      reference_id: orderId,
      provider: afterMarginResult.providerName,
      source_version: afterMarginResult.sourceVersion,
      span_margin: afterMarginResult.spanMargin,
      elm_margin: afterMarginResult.elmMargin,
      delivery_margin: afterMarginResult.deliveryMargin,
      additional_margin: afterMarginResult.additionalMargin,
      crystallized_obligations: afterMarginResult.crystallizedObligations,
      spread_benefit: afterMarginResult.eligibleSpreadBenefit,
      total_required_margin: afterMarginResult.totalRequiredMargin,
      portfolio_json: {
        symbol: meta.symbol,
        side: cleanSide,
        qty: numQty,
        intent: intentInfo.intent,
      },
      calculated_at: now,
    });

    // 4. Save Updated Position
    const savedPos = db.savePosition(pos);

    // 5. Post Immutable Wallet Ledger Entries Atomically
    const ledgerEntries = [];

    if (meta.isOptions) {
      if (cleanSide === 'BUY') {
        const debit = round2(D(fillPrice).mul(numQty));
        ledgerEntries.push({
          entry_type: 'OPTION_PREMIUM_DEBIT',
          amount: debit,
          cash_delta: -debit,
          unreleased_premium_delta: -round2(marginSummary.releasedShortOptionHeldPremium || 0),
          reference_type: 'TRADE',
          reference_id: tradeId,
          symbol: meta.symbol,
          metadata: { orderId, qty: numQty, price: fillPrice, intent: intentInfo.intent },
        });
      } else {
        const credit = round2(D(fillPrice).mul(numQty));
        ledgerEntries.push({
          entry_type: 'OPTION_PREMIUM_CREDIT',
          amount: credit,
          cash_delta: credit,
          unreleased_premium_delta: round2(marginSummary.newShortOptionHeldPremium || 0),
          reference_type: 'TRADE',
          reference_id: tradeId,
          symbol: meta.symbol,
          metadata: { orderId, qty: numQty, price: fillPrice, intent: intentInfo.intent },
        });
      }
    } else if (meta.isFutures && intentInfo.closeQty > 0) {
      const cashFlow = round2(marginSummary.futuresCloseCashImpact || 0);
      if (cashFlow !== 0) {
        ledgerEntries.push({
          entry_type: cashFlow >= 0 ? 'REALIZED_PNL_CREDIT' : 'REALIZED_PNL_DEBIT',
          amount: Math.abs(cashFlow),
          cash_delta: cashFlow,
          reference_type: 'TRADE',
          reference_id: tradeId,
          symbol: meta.symbol,
          metadata: { orderId, closeQty: intentInfo.closeQty, fillPrice, intent: intentInfo.intent },
        });
      }
    }

    // Margin Block / Release entries (NOT expenses: cash_delta = 0)
    if (marginSummary.marginDelta > 0) {
      ledgerEntries.push({
        entry_type: 'MARGIN_BLOCK',
        amount: marginSummary.marginDelta,
        cash_delta: 0,
        blocked_margin_delta: marginSummary.marginDelta,
        reference_type: 'ORDER',
        reference_id: orderId,
        symbol: meta.symbol,
        metadata: { provider: afterMarginResult.providerName, sourceVersion: afterMarginResult.sourceVersion },
      });
    } else if (marginSummary.marginDelta < 0) {
      const rel = Math.abs(marginSummary.marginDelta);
      ledgerEntries.push({
        entry_type: 'MARGIN_RELEASE',
        amount: rel,
        cash_delta: 0,
        blocked_margin_delta: -rel,
        reference_type: 'ORDER',
        reference_id: orderId,
        symbol: meta.symbol,
        metadata: { provider: afterMarginResult.providerName, sourceVersion: afterMarginResult.sourceVersion },
      });
    }

    // Itemized Charges Ledger Entries (Expenses)
    const chargeItems = [
      ['BROKERAGE', charges.brokerage],
      ['STT', charges.stt],
      ['EXCHANGE_CHARGES', charges.exchangeCharges],
      ['SEBI_CHARGES', charges.sebiCharges],
      ['STAMP_DUTY', charges.stampDuty],
      ['GST', charges.gst],
    ];
    for (const [entryType, amt] of chargeItems) {
      if (amt > 0) {
        ledgerEntries.push({
          entry_type: entryType,
          amount: amt,
          cash_delta: -amt,
          reference_type: 'TRADE',
          reference_id: tradeId,
          symbol: meta.symbol,
          metadata: { orderId, configKey: charges.configKey },
        });
      }
    }

    const walletRes = walletEngine.postLedgerEntries({
      userId,
      entries: ledgerEntries,
      realizedGrossPnlDelta: meta.isFutures
        ? round2(marginSummary.futuresCloseCashImpact || 0)
        : round2(tradeRealizedGrossPnl),
      chargesDelta: charges.totalCharges,
    });

    return {
      order: orderRecord,
      trade: tradeRecord,
      position: savedPos,
      funds: getFundsSummary({ userId, walletOverride: walletRes.wallet }),
      wallet: walletRes.wallet,
      charges,
      margin: marginSummary,
      positionIntent: intentInfo.intent,
      ledgerEntries: walletRes.entries,
    };
  });
}

function buildPositionExitRulesObj(pos, rules) {
  const isLong = pos.net_qty > 0;
  const entryPrice = isLong ? pos.buy_avg_price : pos.sell_avg_price;
  let target_price = null;
  let stoploss_price = null;
  const tpVal = parseFloat(rules.tp_value) || 0;
  const slVal = parseFloat(rules.sl_value) || 0;
  const tpMode = (rules.tp_mode || 'POINTS').toUpperCase();
  const slMode = (rules.sl_mode || 'POINTS').toUpperCase();

  if (tpVal > 0) {
    if (tpMode === 'POINTS') target_price = isLong ? entryPrice + tpVal : Math.max(0.05, entryPrice - tpVal);
    else if (tpMode === 'PRICE') target_price = tpVal;
    else if (tpMode === 'RUPEES') {
      const pts = tpVal / Math.abs(pos.net_qty);
      target_price = isLong ? entryPrice + pts : Math.max(0.05, entryPrice - pts);
    }
  }
  if (slVal > 0) {
    if (slMode === 'POINTS') stoploss_price = isLong ? Math.max(0.05, entryPrice - slVal) : entryPrice + slVal;
    else if (slMode === 'PRICE') stoploss_price = slVal;
    else if (slMode === 'RUPEES') {
      const pts = slVal / Math.abs(pos.net_qty);
      stoploss_price = isLong ? Math.max(0.05, entryPrice - pts) : entryPrice + pts;
    }
  }

  const trailEnabled = !!rules.trailing_enabled;
  const trailStep = parseFloat(rules.trail_step) || 10;
  const trailDist = parseFloat(rules.trail_dist) || 10;
  const trailingStopLevel = stoploss_price || (trailEnabled ? (isLong ? Math.max(0.05, entryPrice - trailDist) : entryPrice + trailDist) : null);

  return {
    enabled: true,
    tp_mode: tpMode,
    tp_value: tpVal,
    target_price: target_price ? round2(target_price) : null,
    sl_mode: slMode,
    sl_value: slVal,
    stoploss_price: stoploss_price ? round2(stoploss_price) : null,
    trailing_enabled: trailEnabled,
    trail_step: trailStep,
    trail_dist: trailDist,
    peak_price: entryPrice,
    trailing_stop_level: trailingStopLevel ? round2(trailingStopLevel) : null,
  };
}

/**
 * Synchronous Order Placement (uses NSE Clearing SPAN risk parameters in DB/override).
 */
function placeOrder(params) {
  const mode = db.getSetting('mode', 'PAPER');
  if (mode === 'LIVE') {
    if (process.env.ENABLE_LIVE !== 'true') {
      const err = new Error('LIVE trading is disabled. Set ENABLE_LIVE=true in .env and confirm in UI.');
      err.code = 'LIVE_DISABLED';
      throw err;
    }
    const err = new Error('LIVE order placement is not supported in Paper mode engine.');
    err.code = 'LIVE_NOT_READY';
    throw err;
  }

  const userId = params.userId || null;
  if (params.idempotencyKey) {
    const existingOrd = db.getOrderByIdempotencyKey(params.idempotencyKey, userId);
    if (existingOrd) {
      return {
        duplicate: true,
        order: existingOrd,
        trade: db.db.prepare('SELECT * FROM trades WHERE order_id = ?').get(existingOrd.order_id) || null,
        position: db.getPosition(existingOrd.symbol, userId),
        funds: getFundsSummary({ userId }),
      };
    }
  }

  const evalData = prepareOrderEvaluation(params);
  evalData.forceClose = !!params.forceClose;

  const afterMarginResult = marginProvider.calculatePortfolioMarginSync({
    userId,
    positions: evalData.openPositions,
    proposedTrade: {
      symbol: evalData.meta.symbol,
      token: evalData.meta.token,
      exchange: evalData.meta.exchange,
      side: evalData.cleanSide,
      qty: evalData.numQty,
      price: evalData.fillPrice,
      instrumentType: evalData.meta.instrumentType,
      expiry: evalData.meta.expiryDate,
      strike: evalData.meta.strike,
      optionType: evalData.meta.optionType,
      lotSize: evalData.meta.lotSize,
      underlying: evalData.meta.underlying,
    },
    marketSnapshot: evalData.snap,
    riskParamsOverride: params.riskParamsOverride || null,
  });

  const marginSummary = finalizeMarginFinancials(evalData, afterMarginResult);

  if (!marginSummary.canPlace) {
    const err = new Error(
      `Insufficient funds: Required ₹${marginSummary.requiredMargin.toLocaleString('en-IN', {
        minimumFractionDigits: 2,
      })}, Available ₹${marginSummary.availableBalance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
    );
    err.code = 'INSUFFICIENT_FUNDS';
    err.requiredMargin = marginSummary.requiredMargin;
    err.availableBalance = marginSummary.availableBalance;
    throw err;
  }

  return commitOrderExecution({
    evalData,
    marginSummary,
    afterMarginResult,
    source: params.source || 'manual',
    idempotencyKey: params.idempotencyKey || null,
    userId,
    exitRules: params.exit_rules || params.exitRules || null,
  });
}

/**
 * Concurrency-safe Asynchronous Order Placement:
 * Acquires per-user mutex + PostgreSQL `SELECT ... FOR UPDATE` row lock,
 * supports Broker Margin API (`angel_smartapi`) and NSE Clearing SPAN (`nse_span`),
 * enforces strict idempotency & no double-spending.
 */
async function placeOrderAsync(params) {
  const mode = db.getSetting('mode', 'PAPER');
  if (mode === 'LIVE') {
    if (process.env.ENABLE_LIVE !== 'true') {
      const err = new Error('LIVE trading is disabled. Set ENABLE_LIVE=true in .env and confirm in UI.');
      err.code = 'LIVE_DISABLED';
      throw err;
    }
    const err = new Error('LIVE order placement is not supported in Paper mode engine.');
    err.code = 'LIVE_NOT_READY';
    throw err;
  }

  const userId = params.userId || null;

  return walletEngine.withUserLock(userId, async () => {
    if (params.idempotencyKey) {
      const existingOrd = db.getOrderByIdempotencyKey(params.idempotencyKey, userId);
      if (existingOrd) {
        return {
          duplicate: true,
          order: existingOrd,
          trade: db.db.prepare('SELECT * FROM trades WHERE order_id = ?').get(existingOrd.order_id) || null,
          position: db.getPosition(existingOrd.symbol, userId),
          funds: getFundsSummary({ userId }),
        };
      }
    }

    const evalData = prepareOrderEvaluation(params);
    evalData.forceClose = !!params.forceClose;

    const afterMarginResult = await marginProvider.calculatePortfolioMargin({
      userId,
      positions: evalData.openPositions,
      proposedTrade: {
        symbol: evalData.meta.symbol,
        token: evalData.meta.token,
        exchange: evalData.meta.exchange,
        side: evalData.cleanSide,
        qty: evalData.numQty,
        price: evalData.fillPrice,
        instrumentType: evalData.meta.instrumentType,
        expiry: evalData.meta.expiryDate,
        strike: evalData.meta.strike,
        optionType: evalData.meta.optionType,
        lotSize: evalData.meta.lotSize,
        underlying: evalData.meta.underlying,
      },
      marketSnapshot: evalData.snap,
      riskParamsOverride: params.riskParamsOverride || null,
    });

    const marginSummary = finalizeMarginFinancials(evalData, afterMarginResult);

    if (!marginSummary.canPlace) {
      const err = new Error(
        `Insufficient funds: Required ₹${marginSummary.requiredMargin.toLocaleString('en-IN', {
          minimumFractionDigits: 2,
        })}, Available ₹${marginSummary.availableBalance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
      );
      err.code = 'INSUFFICIENT_FUNDS';
      err.requiredMargin = marginSummary.requiredMargin;
      err.availableBalance = marginSummary.availableBalance;
      throw err;
    }

    return commitOrderExecution({
      evalData,
      marginSummary,
      afterMarginResult,
      source: params.source || 'manual',
      idempotencyKey: params.idempotencyKey || null,
      userId,
      exitRules: params.exit_rules || params.exitRules || null,
    });
  });
}

function estimateOrderMargin(params) {
  const evalData = prepareOrderEvaluation({ ...params, applySlippage: false });
  const afterMarginResult = marginProvider.calculatePortfolioMarginSync({
    userId: params.userId || null,
    positions: evalData.openPositions,
    proposedTrade: {
      symbol: evalData.meta.symbol,
      token: evalData.meta.token,
      exchange: evalData.meta.exchange,
      side: evalData.cleanSide,
      qty: evalData.numQty,
      price: evalData.fillPrice,
      instrumentType: evalData.meta.instrumentType,
      expiry: evalData.meta.expiryDate,
      strike: evalData.meta.strike,
      optionType: evalData.meta.optionType,
      lotSize: evalData.meta.lotSize,
      underlying: evalData.meta.underlying,
    },
    marketSnapshot: evalData.snap,
    riskParamsOverride: params.riskParamsOverride || null,
  });
  return finalizeMarginFinancials(evalData, afterMarginResult);
}

async function estimateOrderMarginAsync(params) {
  const evalData = prepareOrderEvaluation({ ...params, applySlippage: false });
  const afterMarginResult = await marginProvider.calculatePortfolioMargin({
    userId: params.userId || null,
    positions: evalData.openPositions,
    proposedTrade: {
      symbol: evalData.meta.symbol,
      token: evalData.meta.token,
      exchange: evalData.meta.exchange,
      side: evalData.cleanSide,
      qty: evalData.numQty,
      price: evalData.fillPrice,
      instrumentType: evalData.meta.instrumentType,
      expiry: evalData.meta.expiryDate,
      strike: evalData.meta.strike,
      optionType: evalData.meta.optionType,
      lotSize: evalData.meta.lotSize,
      underlying: evalData.meta.underlying,
    },
    marketSnapshot: evalData.snap,
    riskParamsOverride: params.riskParamsOverride || null,
  });
  return finalizeMarginFinancials(evalData, afterMarginResult);
}

/**
 * Estimates combined portfolio margin, spread benefit, and itemized statutory charges
 * across all legs of a multi-leg Basket Order simultaneously.
 */
async function estimateBasketMarginAsync({ items = [], userId = null, riskParamsOverride = null } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    const funds = walletEngine.getWalletSummary({ userId });
    return {
      success: true,
      totalLegs: 0,
      totalBuyPremium: 0,
      totalSellPremium: 0,
      charges: { brokerage: 0, stt: 0, exchangeCharges: 0, sebiCharges: 0, stampDuty: 0, gst: 0, totalCharges: 0 },
      spanMargin: 0,
      elmMargin: 0,
      deliveryMargin: 0,
      additionalMargin: 0,
      eligibleSpreadBenefit: 0,
      totalRequiredMargin: 0,
      availableBalance: funds.availableFunds,
      balanceAfterBasket: funds.availableFunds,
      hasSufficientFunds: true,
      estimates: [],
    };
  }

  const walletSummary = walletEngine.getWalletSummary({ userId });
  const baseOpenPositions = db.getPositions({ userId }).filter((p) => Number(p.net_qty) !== 0).map((p) => {
    const livePx = getLtp(p.token, p.exchange);
    return { ...p, current_ltp: livePx != null ? livePx : (p.net_qty > 0 ? p.buy_avg_price : p.sell_avg_price) };
  });

  // Track simulated positions map by symbol to fold basket legs sequentially
  const simBySymbol = new Map();
  for (const p of baseOpenPositions) {
    simBySymbol.set(p.symbol, { ...p });
  }

  const combinedSnap = {
    spots: spotProvider() || {},
    pricesByToken: {},
    pricesBySymbol: {},
    asOfDate: new Date().toISOString().slice(0, 10),
  };

  let sumBrokerage = D(0);
  let sumStt = D(0);
  let sumEtc = D(0);
  let sumSebi = D(0);
  let sumStamp = D(0);
  let sumGst = D(0);
  let sumTotalCharges = D(0);

  let sumBuyOptionPrem = D(0);
  let sumSellOptionPrem = D(0);
  let sumCloseLongProceeds = D(0);
  let sumReleasedShortHeld = D(0);
  let sumFuturesCloseCash = D(0);
  const estimates = [];

  for (const item of items) {
    const qty = item.qty || ((parseInt(item.lots, 10) || 1) * (parseInt(item.lot || item.lotSize, 10) || 1));
    const evalData = prepareOrderEvaluation({ ...item, qty, userId, applySlippage: false });
    const { meta, cleanSide, numQty, fillPrice, charges } = evalData;

    combinedSnap.pricesByToken[`${meta.exchange}:${meta.token}`] = fillPrice;
    combinedSnap.pricesByToken[String(meta.token)] = fillPrice;
    combinedSnap.pricesBySymbol[meta.symbol] = fillPrice;

    sumBrokerage = sumBrokerage.plus(D(charges.brokerage));
    sumStt = sumStt.plus(D(charges.stt));
    sumEtc = sumEtc.plus(D(charges.exchangeCharges));
    sumSebi = sumSebi.plus(D(charges.sebiCharges));
    sumStamp = sumStamp.plus(D(charges.stampDuty));
    sumGst = sumGst.plus(D(charges.gst));
    sumTotalCharges = sumTotalCharges.plus(D(charges.totalCharges));

    // Determine intent against current simulated position for this symbol
    const curSimPos = simBySymbol.get(meta.symbol);
    const oldQty = curSimPos ? Number(curSimPos.net_qty || 0) : 0;
    const intentInfo = classifyPositionIntent(oldQty, cleanSide, numQty);

    if (meta.isOptions) {
      const prem = D(fillPrice).mul(numQty);
      if (cleanSide === 'BUY') {
        sumBuyOptionPrem = sumBuyOptionPrem.plus(prem);
        if (intentInfo.closeQty > 0 && curSimPos) {
          const absOld = Math.abs(oldQty);
          const curHeld = D(curSimPos.unreleased_premium_credit || D(curSimPos.sell_avg_price || 0).mul(absOld));
          const rel = absOld > 0 ? D(round2(curHeld.mul(intentInfo.closeQty).div(absOld))) : D(0);
          sumReleasedShortHeld = sumReleasedShortHeld.plus(rel);
        }
      } else {
        sumSellOptionPrem = sumSellOptionPrem.plus(prem);
        if (intentInfo.closeQty > 0) {
          sumCloseLongProceeds = sumCloseLongProceeds.plus(D(fillPrice).mul(intentInfo.closeQty));
        }
      }
    } else if (meta.isFutures && intentInfo.closeQty > 0 && curSimPos) {
      const refPx = D(curSimPos.last_settlement_price != null ? curSimPos.last_settlement_price : (oldQty > 0 ? curSimPos.buy_avg_price : curSimPos.sell_avg_price));
      const futCash = oldQty > 0 ? D(fillPrice).minus(refPx).mul(intentInfo.closeQty) : refPx.minus(D(fillPrice)).mul(intentInfo.closeQty);
      sumFuturesCloseCash = sumFuturesCloseCash.plus(futCash);
    }

    // Apply net qty delta into simBySymbol
    const signedDelta = cleanSide === 'BUY' ? numQty : -numQty;
    const nextQty = oldQty + signedDelta;
    if (nextQty === 0) {
      simBySymbol.delete(meta.symbol);
    } else if (curSimPos) {
      curSimPos.net_qty = nextQty;
      curSimPos.current_ltp = fillPrice;
      if (nextQty > 0 && oldQty <= 0) curSimPos.buy_avg_price = fillPrice;
      else if (nextQty < 0 && oldQty >= 0) curSimPos.sell_avg_price = fillPrice;
    } else {
      simBySymbol.set(meta.symbol, {
        symbol: meta.symbol,
        token: meta.token,
        exchange: meta.exchange,
        instrument_type: meta.instrumentType,
        expiry: meta.expiryDate,
        strike: meta.strike,
        option_type: meta.optionType,
        lot_size: meta.lotSize,
        underlying: meta.underlying,
        net_qty: nextQty,
        buy_avg_price: nextQty > 0 ? fillPrice : 0,
        sell_avg_price: nextQty < 0 ? fillPrice : 0,
        current_ltp: fillPrice,
        last_settlement_price: fillPrice,
      });
    }

    // Also compute standalone per-leg margin/cost for UI row display
    let standaloneRequired = round2(D(charges.totalCharges));
    let legMarginResult = null;
    try {
      legMarginResult = await marginProvider.calculatePortfolioMargin({
        userId,
        positions: [],
        proposedTrade: {
          symbol: meta.symbol,
          token: meta.token,
          exchange: meta.exchange,
          side: cleanSide,
          qty: numQty,
          price: fillPrice,
          instrumentType: meta.instrumentType,
          expiry: meta.expiryDate,
          strike: meta.strike,
          optionType: meta.optionType,
          lotSize: meta.lotSize,
          underlying: meta.underlying,
        },
        marketSnapshot: combinedSnap,
        riskParamsOverride,
      });
      const legPremCost = (meta.isOptions && cleanSide === 'BUY') ? D(fillPrice).mul(numQty) : D(0);
      standaloneRequired = round2(D(legMarginResult.totalRequiredMargin).plus(legPremCost).plus(D(charges.totalCharges)));
    } catch (e) {
      // Risk data unavailable or missing for this leg — propagate clearly if portfolio requires margin
      standaloneRequired = null;
      legMarginResult = { error: e.message, code: e.code };
    }

    estimates.push({
      id: item.id || null,
      symbol: meta.symbol,
      side: cleanSide,
      qty: numQty,
      price: fillPrice,
      orderAmount: round2(D(fillPrice).mul(numQty)),
      charges,
      standaloneMargin: legMarginResult?.totalRequiredMargin ?? null,
      requiredMargin: standaloneRequired,
      marginError: legMarginResult?.error || null,
      positionIntent: intentInfo.intent,
    });
  }

  // Evaluate FULL COMBINED PORTFOLIO MARGIN across existing positions + all basket legs together
  const netPositionsAfterBasket = Array.from(simBySymbol.values());
  const portfolioMarginRes = await marginProvider.calculatePortfolioMargin({
    userId,
    positions: netPositionsAfterBasket,
    proposedTrade: null,
    marketSnapshot: combinedSnap,
    riskParamsOverride,
  });

  // Also compute standalone sum across basket legs for accurate spread benefit reporting
  const prevBlockedMargin = D(walletSummary.blockedMargin);
  const portfolioMarginAfter = D(portfolioMarginRes.totalRequiredMargin || 0);
  const marginDelta = round2(portfolioMarginAfter.minus(prevBlockedMargin));

  const availBefore = D(walletSummary.availableFunds);
  const availAfter = availBefore
    .minus(D(marginDelta))
    .minus(sumBuyOptionPrem)
    .plus(sumCloseLongProceeds)
    .plus(sumReleasedShortHeld)
    .plus(sumFuturesCloseCash)
    .minus(sumTotalCharges);

  const totalRequiredMargin = round2(DecimalMaxZero(availBefore.minus(availAfter)));

  // If basket reduced standalone sum margin (spread), highlight spread benefit clearly
  let standaloneBasketRiskSum = D(0);
  for (const est of estimates) {
    if (est.standaloneMargin != null) standaloneBasketRiskSum = standaloneBasketRiskSum.plus(D(est.standaloneMargin));
  }
  const combinedStandalonePlusExisting = standaloneBasketRiskSum.plus(prevBlockedMargin);
  const spreadBenefit = portfolioMarginRes.eligibleSpreadBenefit > 0
    ? portfolioMarginRes.eligibleSpreadBenefit
    : (combinedStandalonePlusExisting.gt(portfolioMarginAfter)
        ? round2(combinedStandalonePlusExisting.minus(portfolioMarginAfter))
        : 0);

  return {
    success: true,
    totalLegs: items.length,
    totalBuyPremium: round2(sumBuyOptionPrem),
    totalSellPremium: round2(sumSellOptionPrem),
    charges: {
      brokerage: round2(sumBrokerage),
      stt: round2(sumStt),
      exchangeCharges: round2(sumEtc),
      sebiCharges: round2(sumSebi),
      stampDuty: round2(sumStamp),
      gst: round2(sumGst),
      totalCharges: round2(sumTotalCharges),
    },
    spanMargin: portfolioMarginRes.spanMargin,
    elmMargin: portfolioMarginRes.elmMargin,
    deliveryMargin: portfolioMarginRes.deliveryMargin,
    additionalMargin: portfolioMarginRes.additionalMargin,
    eligibleSpreadBenefit: spreadBenefit,
    portfolioMarginBefore: round2(prevBlockedMargin),
    portfolioMarginAfter: round2(portfolioMarginAfter),
    marginDelta,
    totalRequiredMargin,
    availableBalance: round2(availBefore),
    balanceAfterBasket: round2(availAfter),
    hasSufficientFunds: availAfter.gte(0),
    marginProvider: portfolioMarginRes.providerName,
    marginSourceVersion: portfolioMarginRes.sourceVersion,
    estimates,
  };
}

function DecimalMaxZero(d) {
  return d.lt(0) ? D(0) : d;
}

function closePosition(idOrSymbol, options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  let pos;
  if (typeof idOrSymbol === 'number' || (!isNaN(Number(idOrSymbol)) && String(idOrSymbol).trim() !== '')) {
    pos = db.getPositionById(Number(idOrSymbol));
  }
  if (!pos) pos = db.getPosition(String(idOrSymbol), userId);

  if (!pos) throw new Error('Position not found');
  if (pos.net_qty === 0) throw new Error('Position is already closed');

  const side = pos.net_qty > 0 ? 'SELL' : 'BUY';
  const closeQty = options?.qty ? Math.min(Math.abs(pos.net_qty), Number(options.qty)) : Math.abs(pos.net_qty);

  return placeOrder({
    symbol: pos.symbol,
    token: pos.token,
    exchange: pos.exchange,
    side,
    qty: closeQty,
    orderType: options?.orderType || 'MARKET',
    price: (typeof options === 'object' && options?.price != null) ? options.price : null,
    product: pos.product,
    source: (typeof options === 'object' && options?.source) ? options.source : 'manual',
    userId: userId || pos.user_id,
    instrumentType: pos.instrument_type,
    expiry: pos.expiry,
    strike: pos.strike,
    optionType: pos.option_type,
    lotSize: pos.lot_size,
    underlying: pos.underlying,
    forceClose: true,
    riskParamsOverride: options?.riskParamsOverride || null,
  });
}

async function closePositionAsync(idOrSymbol, options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  let pos;
  if (typeof idOrSymbol === 'number' || (!isNaN(Number(idOrSymbol)) && String(idOrSymbol).trim() !== '')) {
    pos = db.getPositionById(Number(idOrSymbol));
  }
  if (!pos) pos = db.getPosition(String(idOrSymbol), userId);

  if (!pos) throw new Error('Position not found');
  if (pos.net_qty === 0) throw new Error('Position is already closed');

  const side = pos.net_qty > 0 ? 'SELL' : 'BUY';
  const closeQty = options?.qty ? Math.min(Math.abs(pos.net_qty), Number(options.qty)) : Math.abs(pos.net_qty);

  return placeOrderAsync({
    symbol: pos.symbol,
    token: pos.token,
    exchange: pos.exchange,
    side,
    qty: closeQty,
    orderType: options?.orderType || 'MARKET',
    price: (typeof options === 'object' && options?.price != null) ? options.price : null,
    product: pos.product,
    source: (typeof options === 'object' && options?.source) ? options.source : 'manual',
    userId: userId || pos.user_id,
    instrumentType: pos.instrument_type,
    expiry: pos.expiry,
    strike: pos.strike,
    optionType: pos.option_type,
    lotSize: pos.lot_size,
    underlying: pos.underlying,
    forceClose: true,
    riskParamsOverride: options?.riskParamsOverride || null,
  });
}

function updatePositionProduct(idOrSymbol, newProduct, userId = null) {
  if (!newProduct) throw new Error('Product type is required');
  let pos;
  if (typeof idOrSymbol === 'number' || (!isNaN(Number(idOrSymbol)) && String(idOrSymbol).trim() !== '')) {
    pos = db.getPositionById(Number(idOrSymbol));
  }
  if (!pos) pos = db.getPosition(String(idOrSymbol), userId);

  if (!pos) throw new Error('Position not found');
  if (pos.net_qty === 0) throw new Error('Cannot edit a closed position');

  pos.product = String(newProduct).trim().toUpperCase();
  pos.updated_at = new Date().toISOString();
  return db.savePosition(pos) || pos;
}

function getLivePositions(options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  const positions = db.getPositions({ userId });
  return positions.map((p) => {
    const isLong = p.net_qty > 0;
    const isShort = p.net_qty < 0;
    const avgEntry = isLong ? Number(p.buy_avg_price || 0) : isShort ? Number(p.sell_avg_price || 0) : Number(p.buy_avg_price || p.sell_avg_price || 0);
    const ltp = getLtp(p.token, p.exchange) ?? avgEntry;

    let unrealisedPnl = 0;
    if (isLong) {
      unrealisedPnl = round2(D(ltp).minus(D(avgEntry)).mul(p.net_qty));
    } else if (isShort) {
      unrealisedPnl = round2(D(avgEntry).minus(D(ltp)).mul(Math.abs(p.net_qty)));
    }

    const grossRealisedPnl = round2(p.gross_realised_pnl != null ? p.gross_realised_pnl : (p.realised_pnl || 0));
    const totalCharges = round2(p.total_charges != null ? p.total_charges : (p.total_brokerage || 0));
    const netRealisedPnl = round2(D(grossRealisedPnl).minus(D(totalCharges)));
    const totalPnl = round2(D(grossRealisedPnl).plus(D(unrealisedPnl)).minus(D(totalCharges)));

    return {
      ...p,
      avg_entry_price: avgEntry,
      current_ltp: ltp,
      unrealised_pnl: unrealisedPnl,
      gross_realised_pnl: grossRealisedPnl,
      net_realised_pnl: netRealisedPnl,
      total_charges: totalCharges,
      total_pnl: totalPnl,
    };
  });
}

function getPnlSummary(options = {}) {
  const enriched = getLivePositions(options);
  let realisedPnl = D(0);
  let unrealisedPnl = D(0);
  let totalCharges = D(0);
  let totalBrokerage = D(0);

  for (const pos of enriched) {
    realisedPnl = realisedPnl.plus(D(pos.gross_realised_pnl || pos.realised_pnl || 0));
    unrealisedPnl = unrealisedPnl.plus(D(pos.unrealised_pnl || 0));
    totalCharges = totalCharges.plus(D(pos.total_charges != null ? pos.total_charges : (pos.total_brokerage || 0)));
    totalBrokerage = totalBrokerage.plus(D(pos.total_brokerage || 0));
  }

  const grossPnl = round2(realisedPnl.plus(unrealisedPnl));
  const netPnl = round2(D(grossPnl).minus(totalCharges));

  return {
    realisedPnl: round2(realisedPnl),
    grossRealisedPnl: round2(realisedPnl),
    unrealisedPnl: round2(unrealisedPnl),
    grossPnl,
    totalCharges: round2(totalCharges),
    totalBrokerage: round2(totalCharges), // frontend displays totalBrokerage as charges total
    pureBrokerage: round2(totalBrokerage),
    netPnl,
    dailyPnl: netPnl,
  };
}

function getFundsSummary(options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  const wallet = options?.walletOverride || walletEngine.getWalletSummary({ userId });
  const pnl = getPnlSummary({ userId });
  const positions = getLivePositions({ userId });

  let longOptionMarketValue = D(0);
  let shortOptionMtmLiability = D(0);
  let unsettledFuturesPnl = D(0);

  for (const p of positions) {
    if (p.net_qty === 0) continue;
    const meta = resolveInstrumentMetadata({
      symbol: p.symbol,
      token: p.token,
      exchange: p.exchange,
      instrumentType: p.instrument_type,
    });
    const curLtp = D(p.current_ltp || 0);
    if (meta.isOptions) {
      if (p.net_qty > 0) {
        longOptionMarketValue = longOptionMarketValue.plus(curLtp.mul(p.net_qty));
      } else {
        shortOptionMtmLiability = shortOptionMtmLiability.plus(curLtp.mul(Math.abs(p.net_qty)));
      }
    } else if (meta.isFutures) {
      const refPx = D(p.last_settlement_price != null ? p.last_settlement_price : p.avg_entry_price);
      const futUnsettled = p.net_qty > 0
        ? curLtp.minus(refPx).mul(p.net_qty)
        : refPx.minus(curLtp).mul(Math.abs(p.net_qty));
      unsettledFuturesPnl = unsettledFuturesPnl.plus(futUnsettled);
    }
  }

  const equity = round2(
    D(wallet.cashBalance)
      .plus(longOptionMarketValue)
      .minus(shortOptionMtmLiability)
      .plus(unsettledFuturesPnl)
  );

  return {
    ...wallet,
    realisedPnl: pnl.realisedPnl,
    unrealisedPnl: pnl.unrealisedPnl,
    grossPnl: pnl.grossPnl,
    totalBrokerage: pnl.totalCharges,
    totalCharges: pnl.totalCharges,
    netPnl: pnl.netPnl,
    equity,
    totalEquity: equity,
  };
}

function addBalance(amount, options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  walletEngine.depositFunds(amount, { userId, idempotencyKey: options?.idempotencyKey });
  return getFundsSummary({ userId });
}

function resetPortfolio(startingBalance = 0, options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  walletEngine.resetWallet(startingBalance, { userId });
  return getFundsSummary({ userId });
}

function squareOffAllPositions(options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  const open = db.getPositions({ userId }).filter((p) => p.net_qty !== 0);
  const results = [];
  for (const pos of open) {
    try {
      const res = closePosition(pos.id, { userId, forceClose: true });
      results.push({ symbol: pos.symbol, success: true, order: res.order });
    } catch (err) {
      results.push({ symbol: pos.symbol, success: false, error: err.message });
    }
  }
  return {
    squaredOffCount: results.filter((r) => r.success).length,
    results,
    funds: getFundsSummary({ userId }),
  };
}

async function squareOffAllPositionsAsync(options = {}) {
  const userId = typeof options === 'object' ? options?.userId : options;
  const open = db.getPositions({ userId }).filter((p) => p.net_qty !== 0);
  const results = [];
  for (const pos of open) {
    try {
      const res = await closePositionAsync(pos.id, { userId, forceClose: true });
      results.push({ symbol: pos.symbol, success: true, order: res.order });
    } catch (err) {
      results.push({ symbol: pos.symbol, success: false, error: err.message });
    }
  }
  return {
    squaredOffCount: results.filter((r) => r.success).length,
    results,
    funds: getFundsSummary({ userId }),
  };
}

function cancelOrder(orderId, userId = null) {
  const ord = db.getOrder(orderId);
  if (!ord) throw new Error('Order not found');
  if (userId && ord.user_id && Number(ord.user_id) !== Number(userId)) {
    throw new Error('Forbidden: You do not own this order');
  }
  if (ord.status === 'COMPLETE') {
    throw new Error('Cannot cancel an already executed order');
  }
  if (ord.status === 'CANCELLED') return ord;

  const updated = db.updateOrderStatus(ord.order_id, {
    status: 'CANCELLED',
    cancelled_at: new Date().toISOString(),
  });
  db.insertOrderEvent({
    order_id: ord.order_id,
    user_id: ord.user_id,
    event_type: 'CANCELLED',
    previous_status: ord.status,
    new_status: 'CANCELLED',
  });
  return updated;
}

// Updates or removes exit rules on an open position (preserving existing feature)
function updatePositionExitRules(idOrSymbol, rules, userId = null) {
  let pos;
  if (typeof idOrSymbol === 'number' || (!isNaN(Number(idOrSymbol)) && String(idOrSymbol).trim() !== '')) {
    pos = db.getPositionById(Number(idOrSymbol));
  }
  if (!pos) pos = db.getPosition(String(idOrSymbol), userId);
  if (!pos) throw new Error('Position not found');
  if (pos.net_qty === 0) throw new Error('Cannot set exit rules on closed position');

  if (!rules || !rules.enabled) {
    pos.exit_rules = null;
  } else {
    pos.exit_rules = JSON.stringify(buildPositionExitRulesObj(pos, rules));
  }
  pos.updated_at = new Date().toISOString();
  return db.savePosition(pos);
}

// Continuous WebSocket tick monitor for Position Exits (TP / SL / Trailing SL)
function evaluatePositionExits(token, ltp, ticks = null, broadcast = null) {
  if (!ltp || ltp <= 0) return;
  const openPositions = db.getPositions().filter((p) => p.net_qty !== 0 && p.exit_rules);
  if (openPositions.length === 0) return;

  for (const pos of openPositions) {
    if (String(pos.token) !== String(token)) continue;
    let rules;
    try {
      rules = typeof pos.exit_rules === 'string' ? JSON.parse(pos.exit_rules) : pos.exit_rules;
    } catch (_) {
      continue;
    }
    if (!rules || !rules.enabled) continue;

    const isLong = pos.net_qty > 0;
    let shouldExit = false;
    let exitReason = '';
    let updatedRules = false;

    if (rules.target_price != null) {
      if ((isLong && ltp >= rules.target_price) || (!isLong && ltp <= rules.target_price)) {
        shouldExit = true;
        exitReason = `TARGET_PROFIT: LTP ₹${ltp} hit Target ₹${rules.target_price}`;
      }
    }

    if (!shouldExit && rules.trailing_enabled) {
      const step = parseFloat(rules.trail_step) || 10;
      const dist = parseFloat(rules.trail_dist) || 10;
      const peak = rules.peak_price || (isLong ? pos.buy_avg_price : pos.sell_avg_price);

      if (isLong) {
        if (ltp > peak && (ltp - peak) >= step) {
          rules.peak_price = ltp;
          const newSl = round2(ltp - dist);
          if (rules.trailing_stop_level == null || newSl > rules.trailing_stop_level) {
            rules.trailing_stop_level = newSl;
            rules.stoploss_price = newSl;
            updatedRules = true;
          }
        }
        if (rules.trailing_stop_level != null && ltp <= rules.trailing_stop_level) {
          shouldExit = true;
          exitReason = `TRAILING_STOP_LOSS: LTP ₹${ltp} hit Trailing SL ₹${rules.trailing_stop_level}`;
        }
      } else {
        if (ltp < peak && (peak - ltp) >= step) {
          rules.peak_price = ltp;
          const newSl = round2(ltp + dist);
          if (rules.trailing_stop_level == null || newSl < rules.trailing_stop_level) {
            rules.trailing_stop_level = newSl;
            rules.stoploss_price = newSl;
            updatedRules = true;
          }
        }
        if (rules.trailing_stop_level != null && ltp >= rules.trailing_stop_level) {
          shouldExit = true;
          exitReason = `TRAILING_STOP_LOSS: LTP ₹${ltp} hit Trailing SL ₹${rules.trailing_stop_level}`;
        }
      }
    }

    if (!shouldExit && rules.stoploss_price != null) {
      if ((isLong && ltp <= rules.stoploss_price) || (!isLong && ltp >= rules.stoploss_price)) {
        shouldExit = true;
        exitReason = `STOP_LOSS: LTP ₹${ltp} hit Stop Loss ₹${rules.stoploss_price}`;
      }
    }

    if (shouldExit) {
      console.log(`[AUTO EXIT TRIGGER] ${pos.symbol}: ${exitReason}`);
      try {
        closePosition(pos.id, {
          price: ltp,
          source: `AUTO:${exitReason.split(':')[0]}`,
          userId: pos.user_id,
          forceClose: true,
        });
        if (broadcast) {
          broadcast({
            type: 'exit_triggered',
            symbol: pos.symbol,
            reason: exitReason,
            ltp,
            userId: pos.user_id,
          });
        }
      } catch (err) {
        console.error(`[AUTO EXIT ERROR] Failed to close ${pos.symbol}:`, err.message);
      }
    } else if (updatedRules) {
      pos.exit_rules = JSON.stringify(rules);
      pos.updated_at = new Date().toISOString();
      db.savePosition(pos);
    }
  }
}

function toIstDateStr(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (Number.isNaN(d.getTime())) return String(ts || '').slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

function createEmptyChargesBucket(extra = {}) {
  return {
    tradesCount: 0,
    buyCount: 0,
    sellCount: 0,
    turnover: D(0),
    brokerage: D(0),
    stt: D(0),
    exchangeCharges: D(0),
    sebiCharges: D(0),
    stampDuty: D(0),
    gst: D(0),
    totalCharges: D(0),
    ...extra,
  };
}

function accumulateChargeBucket(bucket, item) {
  bucket.tradesCount += 1;
  if (item.side === 'BUY') bucket.buyCount += 1;
  else if (item.side === 'SELL') bucket.sellCount += 1;
  bucket.turnover = bucket.turnover.plus(item.turnover);
  bucket.brokerage = bucket.brokerage.plus(item.brokerage);
  bucket.stt = bucket.stt.plus(item.stt);
  bucket.exchangeCharges = bucket.exchangeCharges.plus(item.exchangeCharges);
  bucket.sebiCharges = bucket.sebiCharges.plus(item.sebiCharges);
  bucket.stampDuty = bucket.stampDuty.plus(item.stampDuty);
  bucket.gst = bucket.gst.plus(item.gst);
  bucket.totalCharges = bucket.totalCharges.plus(item.totalCharges);
}

function finalizeChargeBucket(bucket) {
  const totalCharges = round2(bucket.totalCharges);
  const brokerage = round2(bucket.brokerage);
  const turnover = round2(bucket.turnover);
  const taxesAndFees = round2(D(totalCharges).minus(D(brokerage)));
  return {
    tradesCount: bucket.tradesCount,
    buyCount: bucket.buyCount,
    sellCount: bucket.sellCount,
    turnover,
    brokerage,
    stt: round2(bucket.stt),
    exchangeCharges: round2(bucket.exchangeCharges),
    sebiCharges: round2(bucket.sebiCharges),
    stampDuty: round2(bucket.stampDuty),
    gst: round2(bucket.gst),
    taxesAndFees,
    totalCharges,
    effectiveRatePct: turnover > 0 ? round2(D(totalCharges).div(D(turnover)).mul(100)) : 0,
  };
}

/**
 * Returns lifetime (till now) and date-wise (IST) itemized trading charges paid across all executed trades.
 */
function getChargesSummary(options = {}) {
  const userId = typeof options === 'object' ? (options?.userId ?? null) : options;
  const fromDate = typeof options === 'object' && options?.fromDate ? String(options.fromDate).slice(0, 10) : null;
  const toDate = typeof options === 'object' && options?.toDate ? String(options.toDate).slice(0, 10) : null;

  const trades = db.getAllTrades({ userId });
  const todayIst = toIstDateStr(new Date());

  const tillNowBucket = createEmptyChargesBucket();
  const todayBucket = createEmptyChargesBucket();
  const filteredBucket = createEmptyChargesBucket();
  const allDatesSet = new Set();
  const byDate = new Map();

  let firstTradeDate = null;
  let lastTradeDate = null;

  for (const t of trades) {
    const dateStr = toIstDateStr(t.executed_at);
    allDatesSet.add(dateStr);
    if (!firstTradeDate || dateStr < firstTradeDate) firstTradeDate = dateStr;
    if (!lastTradeDate || dateStr > lastTradeDate) lastTradeDate = dateStr;

    const qty = Math.abs(Number(t.qty || 0));
    const price = Number(t.price || 0);
    const turnover = D(t.turnover != null && Number(t.turnover) > 0 ? t.turnover : (price * qty));
    const brokerage = D(t.brokerage || 0);
    const stt = D(t.stt || 0);
    const exchangeCharges = D(t.exchange_charges || 0);
    const sebiCharges = D(t.sebi_charges || 0);
    const stampDuty = D(t.stamp_duty || 0);
    const gst = D(t.gst || 0);
    const componentSum = brokerage.plus(stt).plus(exchangeCharges).plus(sebiCharges).plus(stampDuty).plus(gst);
    const totalCharges = D(t.total_charges != null && Number(t.total_charges) > 0 ? t.total_charges : componentSum);
    const side = String(t.side || '').toUpperCase();

    const item = {
      side,
      turnover,
      brokerage,
      stt,
      exchangeCharges,
      sebiCharges,
      stampDuty,
      gst,
      totalCharges,
    };

    accumulateChargeBucket(tillNowBucket, item);
    if (dateStr === todayIst) {
      accumulateChargeBucket(todayBucket, item);
    }

    if (fromDate && dateStr < fromDate) continue;
    if (toDate && dateStr > toDate) continue;

    accumulateChargeBucket(filteredBucket, item);
    if (!byDate.has(dateStr)) {
      byDate.set(dateStr, {
        bucket: createEmptyChargesBucket(),
        trades: [],
      });
    }
    const dayEntry = byDate.get(dateStr);
    accumulateChargeBucket(dayEntry.bucket, item);
    dayEntry.trades.push({
      trade_id: t.trade_id,
      order_id: t.order_id,
      symbol: t.symbol,
      exchange: t.exchange,
      side,
      qty,
      price: round2(price),
      turnover: round2(turnover),
      brokerage: round2(brokerage),
      stt: round2(stt),
      exchange_charges: round2(exchangeCharges),
      sebi_charges: round2(sebiCharges),
      stamp_duty: round2(stampDuty),
      gst: round2(gst),
      total_charges: round2(totalCharges),
      executed_at: t.executed_at,
    });
  }

  const dateWise = Array.from(byDate.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, entry]) => ({
      date,
      ...finalizeChargeBucket(entry.bucket),
      trades: entry.trades,
    }));

  return {
    todayDate: todayIst,
    tillNow: {
      ...finalizeChargeBucket(tillNowBucket),
      tradingDaysCount: allDatesSet.size,
      firstTradeDate,
      lastTradeDate,
    },
    today: finalizeChargeBucket(todayBucket),
    filtered: {
      ...finalizeChargeBucket(filteredBucket),
      tradingDaysCount: dateWise.length,
      fromDate,
      toDate,
    },
    dateWise,
  };
}

module.exports = {
  placeOrder,
  placeOrderAsync,
  cancelOrder,
  closePosition,
  closePositionAsync,
  updatePositionProduct,
  squareOffAllPositions,
  squareOffAllPositionsAsync,
  updatePositionExitRules,
  evaluatePositionExits,
  getLivePositions,
  getPnlSummary,
  getChargesSummary,
  getFundsSummary,
  estimateOrderMargin,
  estimateOrderMarginAsync,
  estimateBasketMarginAsync,
  addBalance,
  resetPortfolio,
  setLtpProvider,
  setSpotProvider,
  getLtp,
  classifyPositionIntent,
};
