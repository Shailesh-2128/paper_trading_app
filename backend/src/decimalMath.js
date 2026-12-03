const Decimal = require('decimal.js');

// Configure Decimal for financial precision (high intermediate precision, standard half-up rounding)
Decimal.set({
  precision: 28,
  rounding: Decimal.ROUND_HALF_UP,
});

/**
 * Wraps any numeric/string/Decimal value into a safe Decimal instance.
 * Throws if NaN or Infinity when strict=true.
 */
function D(val, defaultVal = 0) {
  if (val === null || val === undefined || val === '') {
    return new Decimal(defaultVal);
  }
  if (val instanceof Decimal) return val;
  const str = String(val).trim();
  if (!str) return new Decimal(defaultVal);
  const dec = new Decimal(str);
  if (!dec.isFinite()) {
    throw new Error(`Invalid finite numeric value: ${val}`);
  }
  return dec;
}

/**
 * Rounds to 2 decimal places (INR paise precision) returning a plain JS Number.
 */
function round2(val) {
  return Number(D(val).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

/**
 * Rounds to 4 decimal places (ledger / charge rate precision) returning a plain JS Number.
 */
function round4(val) {
  return Number(D(val).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4));
}

/**
 * Rounds a price to the nearest exchange tick size (default ₹0.05 for NSE F&O).
 */
function roundTick(val, tickSize = 0.05) {
  const tick = D(tickSize || 0.05);
  if (tick.lte(0)) return round2(val);
  const price = D(val);
  const steps = price.div(tick).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  return Number(steps.mul(tick).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

/**
 * Sums an iterable of values with Decimal precision, rounded to 2 decimal places.
 */
function sum2(values) {
  let total = new Decimal(0);
  for (const v of values) {
    total = total.plus(D(v, 0));
  }
  return Number(total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

function add2(a, b) {
  return round2(D(a).plus(D(b)));
}

function sub2(a, b) {
  return round2(D(a).minus(D(b)));
}

function mul2(a, b) {
  return round2(D(a).mul(D(b)));
}

function div2(a, b) {
  const denom = D(b);
  if (denom.isZero()) return 0;
  return round2(D(a).div(denom));
}

module.exports = {
  Decimal,
  D,
  round2,
  round4,
  roundTick,
  sum2,
  add2,
  sub2,
  mul2,
  div2,
};

