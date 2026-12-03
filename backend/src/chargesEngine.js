const db = require('./db');
const { D, round2 } = require('./decimalMath');

/**
 * Effective-dated NSE/BSE F&O Charge Schedules.
 * Seeded idempotently into `charge_configurations` so every calculation uses
 * effective-dated rates stored in the database rather than hardcoded constants.
 */
const DEFAULT_EFFECTIVE_CHARGE_SCHEDULES = [
  // --- Historical Window: 2024-10-01 to 2026-03-31 ---
  {
    config_key: 'NFO_OPTIONS_BUY_2024_10',
    effective_from: '2024-10-01',
    effective_to: '2026-03-31',
    exchange: 'NFO',
    instrument_category: 'OPTIONS',
    side: 'BUY',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0,
    etc_rate: 0.0003553, // 0.03503% NSE + 0.0005% IPFT on premium
    sebi_rate: 0.000001, // Rs 10/crore
    stamp_duty_rate: 0.00003, // 0.003% buy side
    gst_rate: 0.18,
    notes: 'NSE Options Buy (Oct 2024 - Mar 2026)',
  },
  {
    config_key: 'NFO_OPTIONS_SELL_2024_10',
    effective_from: '2024-10-01',
    effective_to: '2026-03-31',
    exchange: 'NFO',
    instrument_category: 'OPTIONS',
    side: 'SELL',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0.001, // 0.10% STT on sell premium
    etc_rate: 0.0003553,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'NSE Options Sell (Oct 2024 - Mar 2026)',
  },
  {
    config_key: 'NFO_OPTIONS_EXERCISE_2024_10',
    effective_from: '2024-10-01',
    effective_to: '2026-03-31',
    exchange: 'NFO',
    instrument_category: 'OPTIONS',
    side: 'EXERCISE',
    brokerage_flat: 0,
    brokerage_pct: 0,
    stt_rate: 0.00125, // 0.125% on intrinsic value
    etc_rate: 0,
    sebi_rate: 0,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'NSE Options Exercise (Oct 2024 - Mar 2026)',
  },
  {
    config_key: 'NFO_FUTURES_BUY_2024_10',
    effective_from: '2024-10-01',
    effective_to: '2026-03-31',
    exchange: 'NFO',
    instrument_category: 'FUTURES',
    side: 'BUY',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0,
    etc_rate: 0.0000183, // ~Rs 183/crore (0.00173% + IPFT)
    sebi_rate: 0.000001,
    stamp_duty_rate: 0.00002, // 0.002% buy side
    gst_rate: 0.18,
    notes: 'NSE Futures Buy (Oct 2024 - Mar 2026)',
  },
  {
    config_key: 'NFO_FUTURES_SELL_2024_10',
    effective_from: '2024-10-01',
    effective_to: '2026-03-31',
    exchange: 'NFO',
    instrument_category: 'FUTURES',
    side: 'SELL',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0.0002, // 0.02% sell futures STT
    etc_rate: 0.0000183,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'NSE Futures Sell (Oct 2024 - Mar 2026)',
  },

  // --- Current Effective Window: 2026-04-01 onwards (Budget 2026 Revised STT) ---
  {
    config_key: 'NFO_OPTIONS_BUY_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'OPTIONS',
    side: 'BUY',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0,
    etc_rate: 0.0003553,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0.00003,
    gst_rate: 0.18,
    notes: 'NSE Options Buy (Effective Apr 2026)',
  },
  {
    config_key: 'NFO_OPTIONS_SELL_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'OPTIONS',
    side: 'SELL',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0.0015, // 0.15% STT on sell premium
    etc_rate: 0.0003553,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'NSE Options Sell (Effective Apr 2026)',
  },
  {
    config_key: 'NFO_OPTIONS_EXERCISE_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'OPTIONS',
    side: 'EXERCISE',
    brokerage_flat: 0,
    brokerage_pct: 0,
    stt_rate: 0.0015, // 0.15% STT on intrinsic value at expiry exercise
    etc_rate: 0,
    sebi_rate: 0,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'NSE Options Exercise (Effective Apr 2026)',
  },
  {
    config_key: 'NFO_FUTURES_BUY_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'FUTURES',
    side: 'BUY',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0,
    etc_rate: 0.0000183,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0.00002,
    gst_rate: 0.18,
    notes: 'NSE Futures Buy (Effective Apr 2026)',
  },
  {
    config_key: 'NFO_FUTURES_SELL_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'FUTURES',
    side: 'SELL',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0.0005, // 0.05% STT on futures sell turnover
    etc_rate: 0.0000183,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'NSE Futures Sell (Effective Apr 2026)',
  },
  // BSE F&O (BFO) schedules
  {
    config_key: 'BFO_OPTIONS_BUY_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'BFO',
    instrument_category: 'OPTIONS',
    side: 'BUY',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0,
    etc_rate: 0.00033,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0.00003,
    gst_rate: 0.18,
    notes: 'BSE Options Buy (Effective Apr 2026)',
  },
  {
    config_key: 'BFO_OPTIONS_SELL_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'BFO',
    instrument_category: 'OPTIONS',
    side: 'SELL',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0.0015,
    etc_rate: 0.00033,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'BSE Options Sell (Effective Apr 2026)',
  },
  {
    config_key: 'BFO_FUTURES_BUY_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'BFO',
    instrument_category: 'FUTURES',
    side: 'BUY',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0,
    etc_rate: 0.000015,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0.00002,
    gst_rate: 0.18,
    notes: 'BSE Futures Buy (Effective Apr 2026)',
  },
  {
    config_key: 'BFO_FUTURES_SELL_2026_04',
    effective_from: '2026-04-01',
    effective_to: null,
    exchange: 'BFO',
    instrument_category: 'FUTURES',
    side: 'SELL',
    brokerage_flat: 20,
    brokerage_pct: 0,
    stt_rate: 0.0005,
    etc_rate: 0.000015,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'BSE Futures Sell (Effective Apr 2026)',
  },
  // Physical Delivery Equity Settlement (Stock F&O Expiry)
  {
    config_key: 'NFO_DELIVERY_BUY_2026_04',
    effective_from: '2024-01-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'DELIVERY',
    side: 'BUY',
    brokerage_flat: 0,
    brokerage_pct: 0,
    stt_rate: 0.001, // 0.10% equity delivery STT
    etc_rate: 0.0000297, // NSE Cash EQ ETC
    sebi_rate: 0.000001,
    stamp_duty_rate: 0.00015, // 0.015% equity delivery stamp duty
    gst_rate: 0.18,
    notes: 'Stock F&O Physical Delivery Buy Obligation',
  },
  {
    config_key: 'NFO_DELIVERY_SELL_2026_04',
    effective_from: '2024-01-01',
    effective_to: null,
    exchange: 'NFO',
    instrument_category: 'DELIVERY',
    side: 'SELL',
    brokerage_flat: 0,
    brokerage_pct: 0,
    stt_rate: 0.001, // 0.10% equity delivery STT
    etc_rate: 0.0000297,
    sebi_rate: 0.000001,
    stamp_duty_rate: 0,
    gst_rate: 0.18,
    notes: 'Stock F&O Physical Delivery Sell Obligation',
  },
];

let seeded = false;
function ensureChargeConfigsSeeded() {
  if (seeded) return;
  const count = db.db.prepare('SELECT COUNT(*) as c FROM charge_configurations').get().c;
  if (count === 0) {
    for (const cfg of DEFAULT_EFFECTIVE_CHARGE_SCHEDULES) {
      db.upsertChargeConfig(cfg);
    }
  }
  seeded = true;
}

/**
 * Resolves the effective charge configuration from the database for a given
 * exchange, instrument category (OPTIONS | FUTURES | DELIVERY), side (BUY | SELL | EXERCISE),
 * and trade date.
 */
function resolveEffectiveConfig({ exchange = 'NFO', instrumentCategory = 'OPTIONS', side = 'BUY', asOfDate = null }) {
  ensureChargeConfigsSeeded();
  const ex = String(exchange || 'NFO').toUpperCase();
  const cat = String(instrumentCategory || 'OPTIONS').toUpperCase();
  const sd = String(side || 'BUY').toUpperCase();
  const dt = asOfDate || new Date().toISOString().slice(0, 10);

  let cfg = db.getEffectiveChargeConfig({ exchange: ex, instrumentCategory: cat, side: sd, asOfDate: dt });
  if (!cfg && ex !== 'NFO') {
    cfg = db.getEffectiveChargeConfig({ exchange: 'NFO', instrumentCategory: cat, side: sd, asOfDate: dt });
  }
  if (!cfg) {
    throw new Error(`No effective charge configuration found for ${ex} ${cat} ${sd} on ${dt}`);
  }
  return cfg;
}

/**
 * Calculates full statutory and brokerage charges for a single F&O execution or settlement.
 *
 * Turnover base:
 *  - OPTIONS: Premium × Quantity (or Intrinsic Value × Quantity for EXERCISE)
 *  - FUTURES: Futures Price × Quantity
 *  - DELIVERY: Settlement/Strike Price × Quantity
 */
function calculateTradeCharges({
  exchange = 'NFO',
  instrumentType = 'OPTIDX',
  instrumentCategory = null,
  side = 'BUY',
  price = 0,
  qty = 0,
  ordersCount = 1,
  asOfDate = null,
  brokerageOverride = null,
}) {
  const cat = instrumentCategory
    ? String(instrumentCategory).toUpperCase()
    : (String(instrumentType || '').startsWith('FUT') ? 'FUTURES' : 'OPTIONS');
  const cleanSide = String(side || 'BUY').toUpperCase();
  const px = D(price || 0);
  const q = D(Math.abs(Number(qty) || 0));
  const count = D(Math.max(0, Number(ordersCount) || 0));

  const cfg = resolveEffectiveConfig({
    exchange,
    instrumentCategory: cat,
    side: cleanSide,
    asOfDate,
  });

  const turnover = px.mul(q);

  // Brokerage: explicit setting/override -> DB flat/pct
  const settingBrok = brokerageOverride != null ? brokerageOverride : db.getSetting('brokerage_per_order', null);
  const flatRate = settingBrok != null && !isNaN(Number(settingBrok)) && Number(cfg.brokerage_flat) > 0
    ? D(settingBrok)
    : D(cfg.brokerage_flat || 0);
  const pctBrok = turnover.mul(D(cfg.brokerage_pct || 0));
  const brokerage = round2(flatRate.mul(count).plus(pctBrok));

  // Statutory levies computed on exact turnover base
  const stt = round2(turnover.mul(D(cfg.stt_rate || 0)));
  const exchangeCharges = round2(turnover.mul(D(cfg.etc_rate || 0)));
  const sebiCharges = round2(turnover.mul(D(cfg.sebi_rate || 0)));
  const stampDuty = round2(turnover.mul(D(cfg.stamp_duty_rate || 0)));

  // GST applies strictly to (Brokerage + Exchange Txn Charges + SEBI Turnover Fee)
  const gstBase = D(brokerage).plus(D(exchangeCharges)).plus(D(sebiCharges));
  const gst = round2(gstBase.mul(D(cfg.gst_rate || 0.18)));

  const totalCharges = round2(
    D(brokerage).plus(stt).plus(exchangeCharges).plus(sebiCharges).plus(stampDuty).plus(gst)
  );

  return {
    configKey: cfg.config_key,
    effectiveFrom: cfg.effective_from,
    exchange: cfg.exchange,
    instrumentCategory: cat,
    side: cleanSide,
    turnover: round2(turnover),
    brokerage,
    stt,
    exchangeCharges,
    sebiCharges,
    stampDuty,
    gst,
    totalCharges,
    breakdown: {
      brokerage,
      stt,
      exchangeCharges,
      sebiCharges,
      stampDuty,
      gst,
    },
  };
}

/**
 * Calculates combined charges for both BUY and SELL legs (compatible with charges.config.js callers).
 */
function calculateRoundtripOptionCharges({
  buyValue = 0,
  sellValue = 0,
  buyOrdersCount = 0,
  sellOrdersCount = 0,
  exchange = 'NFO',
  instrumentCategory = 'OPTIONS',
  asOfDate = null,
}) {
  const bRes = Number(buyValue) > 0 || Number(buyOrdersCount) > 0
    ? calculateTradeCharges({
        exchange,
        instrumentCategory,
        side: 'BUY',
        price: Number(buyValue) || 0,
        qty: 1,
        ordersCount: buyOrdersCount,
        asOfDate,
      })
    : { brokerage: 0, stt: 0, exchangeCharges: 0, sebiCharges: 0, stampDuty: 0, gst: 0, totalCharges: 0 };

  const sRes = Number(sellValue) > 0 || Number(sellOrdersCount) > 0
    ? calculateTradeCharges({
        exchange,
        instrumentCategory,
        side: 'SELL',
        price: Number(sellValue) || 0,
        qty: 1,
        ordersCount: sellOrdersCount,
        asOfDate,
      })
    : { brokerage: 0, stt: 0, exchangeCharges: 0, sebiCharges: 0, stampDuty: 0, gst: 0, totalCharges: 0 };

  const brokerage = round2(D(bRes.brokerage).plus(sRes.brokerage));
  const stt = round2(D(bRes.stt).plus(sRes.stt));
  const exchangeCharges = round2(D(bRes.exchangeCharges).plus(sRes.exchangeCharges));
  const sebiCharges = round2(D(bRes.sebiCharges).plus(sRes.sebiCharges));
  const stampDuty = round2(D(bRes.stampDuty).plus(sRes.stampDuty));
  const gst = round2(D(bRes.gst).plus(sRes.gst));
  const totalCharges = round2(D(brokerage).plus(stt).plus(exchangeCharges).plus(sebiCharges).plus(stampDuty).plus(gst));

  return {
    brokerage,
    stt,
    exchangeCharges,
    sebiCharges,
    gst,
    stampDuty,
    totalCharges,
    breakdown: { brokerage, stt, exchangeCharges, sebiCharges, gst, stampDuty },
  };
}

module.exports = {
  DEFAULT_EFFECTIVE_CHARGE_SCHEDULES,
  ensureChargeConfigsSeeded,
  resolveEffectiveConfig,
  calculateTradeCharges,
  calculateRoundtripOptionCharges,
};

