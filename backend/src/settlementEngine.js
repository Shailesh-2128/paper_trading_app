const db = require('./db');
const { D, round2 } = require('./decimalMath');
const { resolveInstrumentMetadata } = require('./instrumentHelper');
const chargesEngine = require('./chargesEngine');
const marginProvider = require('./marginProvider');
const walletEngine = require('./walletEngine');

/**
 * Runs idempotent Daily Mark-To-Market (MTM) settlement for all open Futures positions.
 *
 * Formulas:
 *  - Long Futures MTM  = (CurrentSettlementPrice - PreviousSettlementPrice) × Quantity
 *  - Short Futures MTM = (PreviousSettlementPrice - CurrentSettlementPrice) × |Quantity|
 *
 * After posting the MTM credit/debit to the wallet ledger, resets `last_settlement_price`
 * to `CurrentSettlementPrice` so subsequent runs never recognize duplicate P&L.
 */
async function runDailyFuturesMtm({
  userId = null,
  settlementPrices = {},
  mtmDate = null,
  riskParamsOverride = null,
} = {}) {
  const dateStr = mtmDate || new Date().toISOString().slice(0, 10);

  return walletEngine.withUserLock(userId, async () => {
    const positions = db.getPositions({ userId }).filter((p) => Number(p.net_qty) !== 0);
    const settled = [];
    const skipped = [];

    for (const rawPos of positions) {
      const meta = resolveInstrumentMetadata({
        symbol: rawPos.symbol,
        token: rawPos.token,
        exchange: rawPos.exchange,
        instrumentType: rawPos.instrument_type,
        expiry: rawPos.expiry,
        strike: rawPos.strike,
        optionType: rawPos.option_type,
        lotSize: rawPos.lot_size,
        underlying: rawPos.underlying,
      });

      if (!meta.isFutures) continue;

      const curPriceRaw = settlementPrices[meta.symbol]
        ?? settlementPrices[meta.token]
        ?? settlementPrices[`${meta.exchange}:${meta.token}`];
      if (curPriceRaw == null || Number(curPriceRaw) <= 0) {
        skipped.push({ symbol: meta.symbol, reason: 'Missing settlement price' });
        continue;
      }
      const currentSettlementPrice = round2(curPriceRaw);
      const uk = db.userKeyOf(userId || rawPos.user_id);
      const idempotencyKey = `MTM:${uk}:${meta.symbol}:${dateStr}`;

      const existingMtm = db.getFuturesMtmByIdempotencyKey(idempotencyKey);
      if (existingMtm) {
        skipped.push({ symbol: meta.symbol, reason: 'Already settled for date', mtmRecord: existingMtm });
        continue;
      }

      const prevPrice = round2(
        rawPos.last_settlement_price != null
          ? rawPos.last_settlement_price
          : (rawPos.net_qty > 0 ? rawPos.buy_avg_price : rawPos.sell_avg_price)
      );

      const qty = Number(rawPos.net_qty);
      const mtmPnl = qty > 0
        ? round2(D(currentSettlementPrice).minus(D(prevPrice)).mul(qty))
        : round2(D(prevPrice).minus(D(currentSettlementPrice)).mul(Math.abs(qty)));

      const now = new Date().toISOString();

      db.transaction(() => {
        db.upsertMarketPrice({
          exchange: meta.exchange,
          token: meta.token,
          symbol: meta.symbol,
          ltp: currentSettlementPrice,
          prev_settlement_price: prevPrice,
          settlement_price: currentSettlementPrice,
          price_date: dateStr,
          updated_at: now,
        });

        let ledgerId = null;
        if (mtmPnl !== 0) {
          const postRes = walletEngine.postLedgerEntries({
            userId: userId || rawPos.user_id,
            realizedGrossPnlDelta: mtmPnl,
            entries: [{
              entry_type: mtmPnl > 0 ? 'FUTURES_MTM_CREDIT' : 'FUTURES_MTM_DEBIT',
              amount: Math.abs(mtmPnl),
              cash_delta: mtmPnl,
              reference_type: 'MTM',
              reference_id: idempotencyKey,
              symbol: meta.symbol,
              idempotency_key: `LDG:${idempotencyKey}`,
              metadata: { mtmDate: dateStr, prevPrice, currentSettlementPrice, netQty: qty },
            }],
          });
          ledgerId = postRes.entries[0]?.ledger_id || null;
        }

        const updatedPos = db.savePosition({
          ...rawPos,
          mtm_settled_pnl: round2(D(rawPos.mtm_settled_pnl || 0).plus(D(mtmPnl))),
          last_settlement_price: currentSettlementPrice,
          last_mtm_date: dateStr,
          updated_at: now,
        });

        const mtmRec = db.insertFuturesMtm({
          user_id: userId || rawPos.user_id,
          user_key: uk,
          symbol: meta.symbol,
          token: meta.token,
          exchange: meta.exchange,
          mtm_date: dateStr,
          net_qty: qty,
          prev_settlement_price: prevPrice,
          current_settlement_price: currentSettlementPrice,
          mtm_pnl: mtmPnl,
          ledger_id: ledgerId,
          idempotency_key: idempotencyKey,
          created_at: now,
        });

        settled.push({ symbol: meta.symbol, mtmPnl, prevPrice, currentSettlementPrice, mtmRecord: mtmRec, position: updatedPos });
      });
    }

    return {
      mtmDate: dateStr,
      settledCount: settled.length,
      skippedCount: skipped.length,
      settled,
      skipped,
      wallet: walletEngine.getWalletSummary({ userId }),
    };
  });
}

/**
 * Idempotent Expiry Settlement Engine.
 *
 * Handles:
 *  A. Index Options (`OPTIDX`) -> Cash settlement on Intrinsic Value + Exercise STT on ITM Long Options
 *  B. Index Futures (`FUTIDX`) -> Final MTM settlement against Final Settlement Price
 *  C. Stock Options & Stock Futures (`OPTSTK`, `FUTSTK`) -> Physical Delivery Obligation tracking
 *     (`RECEIVE_STOCK` / `DELIVER_STOCK`, equity delivery STT & charges, funds obligation)
 */
async function runExpirySettlement({
  userId = null,
  expiryDate = null,
  settlementPrices = {},
  asOfDate = null,
  riskParamsOverride = null,
} = {}) {
  const targetExp = expiryDate || new Date().toISOString().slice(0, 10);

  return walletEngine.withUserLock(userId, async () => {
    const allOpen = db.getPositions({ userId }).filter((p) => Number(p.net_qty) !== 0);
    const results = [];
    const skipped = [];

    for (const rawPos of allOpen) {
      const meta = resolveInstrumentMetadata({
        symbol: rawPos.symbol,
        token: rawPos.token,
        exchange: rawPos.exchange,
        instrumentType: rawPos.instrument_type,
        expiry: rawPos.expiry,
        strike: rawPos.strike,
        optionType: rawPos.option_type,
        lotSize: rawPos.lot_size,
        underlying: rawPos.underlying,
      });

      if (!meta.expiryDate || meta.expiryDate > targetExp) {
        continue;
      }

      const uk = db.userKeyOf(userId || rawPos.user_id);
      const idempotencyKey = `SETTLE:${uk}:${meta.symbol}:${meta.expiryDate}`;

      const existingSettle = db.getSettlementByIdempotencyKey(idempotencyKey);
      if (existingSettle) {
        skipped.push({ symbol: meta.symbol, reason: 'Already settled', settlement: existingSettle });
        continue;
      }

      const spotPxRaw = settlementPrices[meta.underlying]
        ?? settlementPrices[meta.symbol]
        ?? settlementPrices[meta.token];
      if (spotPxRaw == null || Number(spotPxRaw) <= 0) {
        skipped.push({ symbol: meta.symbol, reason: `Missing final settlement spot price for ${meta.underlying}` });
        continue;
      }
      const spotSettlementPrice = round2(spotPxRaw);
      const qty = Number(rawPos.net_qty);
      const absQty = Math.abs(qty);
      const isLong = qty > 0;
      const entryAvg = isLong ? Number(rawPos.buy_avg_price || 0) : Number(rawPos.sell_avg_price || 0);
      const now = new Date().toISOString();

      const ledgerEntries = [];
      let payoff = 0;
      let intrinsicValue = 0;
      let totalCharges = 0;
      let realizedGrossPnl = 0;
      let realizedCashDelta = 0;
      let deliveryObligation = null;
      const settlementType = meta.isStockDerivative ? 'PHYSICAL_DELIVERY' : 'CASH_INDEX';

      if (meta.isOptions) {
        intrinsicValue = meta.optionType === 'CE'
          ? Math.max(0, round2(D(spotSettlementPrice).minus(D(meta.strike))))
          : Math.max(0, round2(D(meta.strike).minus(D(spotSettlementPrice))));

        const isItm = intrinsicValue > 0;

        if (!isItm) {
          // OTM Expiry (both Index & Stock Options expire worthless, zero physical delivery)
          payoff = 0;
          realizedGrossPnl = isLong
            ? round2(D(0).minus(D(entryAvg).mul(absQty)))
            : round2(D(entryAvg).mul(absQty));
          // Long option cost was already debited on entry; short option credit was already credited to cash (held in unreleased)
          realizedCashDelta = 0;
        } else if (!meta.isStockDerivative) {
          // A. ITM Index Option -> Cash Settlement
          const grossIntrinsicTotal = round2(D(intrinsicValue).mul(absQty));
          if (isLong) {
            payoff = grossIntrinsicTotal;
            realizedGrossPnl = round2(D(grossIntrinsicTotal).minus(D(entryAvg).mul(absQty)));
            realizedCashDelta = payoff;

            const exCharges = chargesEngine.calculateTradeCharges({
              exchange: meta.exchange,
              instrumentCategory: 'OPTIONS',
              side: 'EXERCISE',
              price: intrinsicValue,
              qty: absQty,
              ordersCount: 1,
              asOfDate: asOfDate || meta.expiryDate,
            });
            totalCharges = exCharges.totalCharges;

            ledgerEntries.push({
              entry_type: 'EXPIRY_SETTLEMENT',
              amount: payoff,
              cash_delta: payoff,
              reference_type: 'SETTLEMENT',
              reference_id: idempotencyKey,
              symbol: meta.symbol,
              idempotency_key: `LDG_PAY:${idempotencyKey}`,
              metadata: { type: 'INDEX_OPTION_ITM_LONG', intrinsicValue, spotSettlementPrice },
            });
            if (exCharges.stt > 0) {
              ledgerEntries.push({
                entry_type: 'STT',
                amount: exCharges.stt,
                cash_delta: -exCharges.stt,
                reference_type: 'SETTLEMENT',
                reference_id: idempotencyKey,
                symbol: meta.symbol,
                idempotency_key: `LDG_STT:${idempotencyKey}`,
              });
            }
          } else {
            // Short ITM Index Option -> cash outflow of intrinsic value
            payoff = -grossIntrinsicTotal;
            realizedGrossPnl = round2(D(entryAvg).mul(absQty).minus(D(grossIntrinsicTotal)));
            realizedCashDelta = payoff;

            ledgerEntries.push({
              entry_type: 'EXPIRY_SETTLEMENT',
              amount: grossIntrinsicTotal,
              cash_delta: payoff,
              reference_type: 'SETTLEMENT',
              reference_id: idempotencyKey,
              symbol: meta.symbol,
              idempotency_key: `LDG_PAY:${idempotencyKey}`,
              metadata: { type: 'INDEX_OPTION_ITM_SHORT', intrinsicValue, spotSettlementPrice },
            });
          }
        } else {
          // C1. ITM Stock Option -> Physical Delivery Obligation (Strike Price × Qty)
          const grossConsideration = round2(D(meta.strike).mul(absQty));
          const obligationSide = ((isLong && meta.optionType === 'CE') || (!isLong && meta.optionType === 'PE'))
            ? 'RECEIVE_STOCK'
            : 'DELIVER_STOCK';

          const delCharges = chargesEngine.calculateTradeCharges({
            exchange: meta.exchange,
            instrumentCategory: 'DELIVERY',
            side: obligationSide === 'RECEIVE_STOCK' ? 'BUY' : 'SELL',
            price: meta.strike,
            qty: absQty,
            ordersCount: 1,
            asOfDate: asOfDate || meta.expiryDate,
          });
          totalCharges = delCharges.totalCharges;

          // Payoff relative to cash value of delivered/received shares at spot
          const signedIntrinsicPayoff = isLong
            ? round2(D(intrinsicValue).mul(absQty))
            : -round2(D(intrinsicValue).mul(absQty));
          payoff = signedIntrinsicPayoff;
          realizedGrossPnl = isLong
            ? round2(D(signedIntrinsicPayoff).minus(D(entryAvg).mul(absQty)))
            : round2(D(entryAvg).mul(absQty).plus(D(signedIntrinsicPayoff)));

          // Physical Delivery Cash Obligation:
          // RECEIVE_STOCK: buyer pays Strike*Qty (-grossConsideration) + charges; receives stock worth Spot*Qty
          // DELIVER_STOCK: seller delivers stock worth Spot*Qty, receives Strike*Qty (+grossConsideration) - charges
          const netFundsObligation = obligationSide === 'RECEIVE_STOCK'
            ? round2(D(-grossConsideration).minus(D(totalCharges)))
            : round2(D(grossConsideration).minus(D(totalCharges)));

          ledgerEntries.push({
            entry_type: 'DELIVERY_OBLIGATION',
            amount: grossConsideration,
            cash_delta: obligationSide === 'RECEIVE_STOCK' ? -grossConsideration : grossConsideration,
            reference_type: 'DELIVERY',
            reference_id: idempotencyKey,
            symbol: meta.symbol,
            idempotency_key: `LDG_DLV:${idempotencyKey}`,
            metadata: { obligationSide, stockQty: absQty, strike: meta.strike, spotSettlementPrice },
          });

          const delChargeItems = [
            ['STT', delCharges.stt],
            ['EXCHANGE_CHARGES', delCharges.exchangeCharges],
            ['SEBI_CHARGES', delCharges.sebiCharges],
            ['STAMP_DUTY', delCharges.stampDuty],
            ['GST', delCharges.gst],
          ];
          for (const [eType, cAmt] of delChargeItems) {
            if (cAmt > 0) {
              ledgerEntries.push({
                entry_type: eType,
                amount: cAmt,
                cash_delta: -cAmt,
                reference_type: 'DELIVERY',
                reference_id: idempotencyKey,
                symbol: meta.symbol,
                idempotency_key: `LDG_DLV_${eType}:${idempotencyKey}`,
              });
            }
          }

          deliveryObligation = {
            underlying: meta.underlying,
            symbol: meta.symbol,
            instrument_type: meta.instrumentType,
            obligation_side: obligationSide,
            stock_qty: absQty,
            settlement_price: meta.strike,
            gross_consideration: grossConsideration,
            delivery_stt: delCharges.stt,
            delivery_charges: delCharges.totalCharges,
            delivery_margin_blocked: 0,
            net_funds_obligation: netFundsObligation,
            status: 'SETTLED',
            settled_at: now,
          };
          realizedCashDelta = obligationSide === 'RECEIVE_STOCK' ? -grossConsideration : grossConsideration;
        }
      } else if (meta.isFutures) {
        // Futures Expiry Settlement
        const lastSett = rawPos.last_settlement_price != null ? Number(rawPos.last_settlement_price) : entryAvg;
        const finalIncrementalMtm = round2(D(spotSettlementPrice).minus(D(lastSett)).mul(qty));
        payoff = finalIncrementalMtm;
        realizedGrossPnl = round2(D(spotSettlementPrice).minus(D(entryAvg)).mul(qty));

        if (!meta.isStockDerivative) {
          // B. Index Futures -> Cash Settlement of final incremental MTM
          if (finalIncrementalMtm !== 0) {
            ledgerEntries.push({
              entry_type: 'EXPIRY_SETTLEMENT',
              amount: Math.abs(finalIncrementalMtm),
              cash_delta: finalIncrementalMtm,
              reference_type: 'SETTLEMENT',
              reference_id: idempotencyKey,
              symbol: meta.symbol,
              idempotency_key: `LDG_FUT_STL:${idempotencyKey}`,
              metadata: { type: 'INDEX_FUTURES_SETTLEMENT', spotSettlementPrice, lastSett },
            });
          }
          realizedCashDelta = finalIncrementalMtm;
        } else {
          // C2. Stock Futures -> Final MTM + Physical Delivery Obligation at Final Settlement Price
          if (finalIncrementalMtm !== 0) {
            ledgerEntries.push({
              entry_type: 'EXPIRY_SETTLEMENT',
              amount: Math.abs(finalIncrementalMtm),
              cash_delta: finalIncrementalMtm,
              reference_type: 'SETTLEMENT',
              reference_id: idempotencyKey,
              symbol: meta.symbol,
              idempotency_key: `LDG_FUT_STL:${idempotencyKey}`,
              metadata: { type: 'STOCK_FUTURES_FINAL_MTM', spotSettlementPrice, lastSett },
            });
          }

          const grossConsideration = round2(D(spotSettlementPrice).mul(absQty));
          const obligationSide = isLong ? 'RECEIVE_STOCK' : 'DELIVER_STOCK';
          const delCharges = chargesEngine.calculateTradeCharges({
            exchange: meta.exchange,
            instrumentCategory: 'DELIVERY',
            side: obligationSide === 'RECEIVE_STOCK' ? 'BUY' : 'SELL',
            price: spotSettlementPrice,
            qty: absQty,
            ordersCount: 1,
            asOfDate: asOfDate || meta.expiryDate,
          });
          totalCharges = delCharges.totalCharges;

          const netFundsObligation = obligationSide === 'RECEIVE_STOCK'
            ? round2(D(-grossConsideration).minus(D(totalCharges)))
            : round2(D(grossConsideration).minus(D(totalCharges)));

          ledgerEntries.push({
            entry_type: 'DELIVERY_OBLIGATION',
            amount: grossConsideration,
            cash_delta: obligationSide === 'RECEIVE_STOCK' ? -grossConsideration : grossConsideration,
            reference_type: 'DELIVERY',
            reference_id: idempotencyKey,
            symbol: meta.symbol,
            idempotency_key: `LDG_DLV:${idempotencyKey}`,
            metadata: { obligationSide, stockQty: absQty, settlementPrice: spotSettlementPrice },
          });

          const delChargeItems = [
            ['STT', delCharges.stt],
            ['EXCHANGE_CHARGES', delCharges.exchangeCharges],
            ['SEBI_CHARGES', delCharges.sebiCharges],
            ['STAMP_DUTY', delCharges.stampDuty],
            ['GST', delCharges.gst],
          ];
          for (const [eType, cAmt] of delChargeItems) {
            if (cAmt > 0) {
              ledgerEntries.push({
                entry_type: eType,
                amount: cAmt,
                cash_delta: -cAmt,
                reference_type: 'DELIVERY',
                reference_id: idempotencyKey,
                symbol: meta.symbol,
                idempotency_key: `LDG_DLV_${eType}:${idempotencyKey}`,
              });
            }
          }

          deliveryObligation = {
            underlying: meta.underlying,
            symbol: meta.symbol,
            instrument_type: meta.instrumentType,
            obligation_side: obligationSide,
            stock_qty: absQty,
            settlement_price: spotSettlementPrice,
            gross_consideration: grossConsideration,
            delivery_stt: delCharges.stt,
            delivery_charges: delCharges.totalCharges,
            delivery_margin_blocked: 0,
            net_funds_obligation: netFundsObligation,
            status: 'SETTLED',
            settled_at: now,
          };
          realizedCashDelta = round2(D(finalIncrementalMtm).plus(obligationSide === 'RECEIVE_STOCK' ? -grossConsideration : grossConsideration));
        }
      }

      // Recompute portfolio margin after removing this expired position to release exact blocked margin
      const walletBefore = walletEngine.getWalletSummary({ userId: userId || rawPos.user_id });
      const remainingOpen = db.getPositions({ userId: userId || rawPos.user_id })
        .filter((p) => Number(p.net_qty) !== 0 && p.symbol !== meta.symbol);

      let newPortfolioMargin = 0;
      const hasRemainingRisk = remainingOpen.some((p) => {
        const m = resolveInstrumentMetadata({ symbol: p.symbol, token: p.token, exchange: p.exchange, instrumentType: p.instrument_type });
        return m.isFutures || Number(p.net_qty) < 0;
      });

      if (hasRemainingRisk) {
        const snap = { spots: settlementPrices, asOfDate: asOfDate || meta.expiryDate };
        const mRes = await marginProvider.calculatePortfolioMargin({
          userId: userId || rawPos.user_id,
          positions: remainingOpen,
          marketSnapshot: snap,
          riskParamsOverride,
        });
        newPortfolioMargin = mRes.totalRequiredMargin;
      }

      const marginReleaseAmt = round2(Math.max(0, D(walletBefore.blockedMargin).minus(D(newPortfolioMargin)).toNumber()));
      if (marginReleaseAmt > 0) {
        ledgerEntries.push({
          entry_type: 'MARGIN_RELEASE',
          amount: marginReleaseAmt,
          cash_delta: 0,
          blocked_margin_delta: -marginReleaseAmt,
          reference_type: 'SETTLEMENT',
          reference_id: idempotencyKey,
          symbol: meta.symbol,
          idempotency_key: `LDG_MREL:${idempotencyKey}`,
        });
      }

      const unreleasedRelease = Number(rawPos.unreleased_premium_credit || 0);
      if (unreleasedRelease > 0) {
        ledgerEntries.push({
          entry_type: 'EXPIRY_SETTLEMENT',
          amount: unreleasedRelease,
          cash_delta: 0,
          unreleased_premium_delta: -unreleasedRelease,
          reference_type: 'SETTLEMENT',
          reference_id: idempotencyKey,
          symbol: meta.symbol,
          idempotency_key: `LDG_PREMREL:${idempotencyKey}`,
          metadata: { note: 'Release held short-option premium credit upon expiry settlement' },
        });
      }

      // Execute settlement persistence atomically
      db.transaction(() => {
        const newRealised = round2(D(rawPos.realised_pnl || 0).plus(D(realizedGrossPnl)));
        const newCharges = round2(D(rawPos.total_charges ?? rawPos.total_brokerage ?? 0).plus(D(totalCharges)));

        db.savePosition({
          ...rawPos,
          net_qty: 0,
          buy_qty: 0,
          buy_avg_price: 0,
          sell_qty: 0,
          sell_avg_price: 0,
          realised_pnl: newRealised,
          gross_realised_pnl: newRealised,
          total_charges: newCharges,
          net_realised_pnl: round2(D(newRealised).minus(D(newCharges))),
          used_margin: 0,
          unreleased_premium_credit: 0,
          mtm_settled_pnl: 0,
          last_settlement_price: null,
          exit_rules: null,
          status: 'SETTLED',
          closed_at: now,
          updated_at: now,
        });

        // For futures wallet realized_gross_pnl already tracked earlier MTM; only add incremental final MTM!
        const walletRealizedDelta = meta.isFutures ? payoff : realizedGrossPnl;

        walletEngine.postLedgerEntries({
          userId: userId || rawPos.user_id,
          entries: ledgerEntries,
          realizedGrossPnlDelta: walletRealizedDelta,
          chargesDelta: totalCharges,
        });

        const settlementRec = db.insertSettlement({
          user_id: userId || rawPos.user_id,
          user_key: uk,
          position_id: rawPos.id,
          symbol: meta.symbol,
          token: meta.token,
          exchange: meta.exchange,
          instrument_type: meta.instrumentType,
          settlement_type: settlementType,
          expiry_date: meta.expiryDate,
          spot_settlement_price: spotSettlementPrice,
          strike: meta.strike,
          option_type: meta.optionType,
          net_qty: qty,
          intrinsic_value: intrinsicValue,
          payoff,
          realized_pnl: realizedGrossPnl,
          charges: totalCharges,
          net_cash_impact: round2(D(realizedCashDelta).minus(D(totalCharges))),
          status: 'SETTLED',
          idempotency_key: idempotencyKey,
          settled_at: now,
        });

        let savedDelivery = null;
        if (deliveryObligation) {
          savedDelivery = db.insertDeliveryObligation({
            ...deliveryObligation,
            settlement_id: settlementRec.settlement_id,
            user_id: userId || rawPos.user_id,
            user_key: uk,
          });
        }

        results.push({
          symbol: meta.symbol,
          settlement: settlementRec,
          deliveryObligation: savedDelivery,
        });
      });
    }

    return {
      expiryDate: targetExp,
      settledCount: results.length,
      skippedCount: skipped.length,
      results,
      skipped,
      wallet: walletEngine.getWalletSummary({ userId }),
    };
  });
}

module.exports = {
  runDailyFuturesMtm,
  runExpirySettlement,
};

