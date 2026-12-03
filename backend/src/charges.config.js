// Unified NSE/BSE F&O Charges wrapper delegating to effective-dated chargesEngine.js
const chargesEngine = require('./chargesEngine');

const CHARGES_CONFIG = {
  brokeragePerOrder: 20,
  stt: { buyRate: 0.0, sellRate: 0.0015 },
  exchangeTransaction: { NFO: 0.0003553, BFO: 0.00033 },
  sebiTurnover: 0.000001,
  gst: 0.18,
  stampDuty: { buyRate: 0.00003, sellRate: 0.0 },
};

function calculateOptionCharges({
  buyValue = 0,
  sellValue = 0,
  buyOrdersCount = 0,
  sellOrdersCount = 0,
  exchange = 'NFO',
  asOfDate = null,
}) {
  return chargesEngine.calculateRoundtripOptionCharges({
    buyValue,
    sellValue,
    buyOrdersCount,
    sellOrdersCount,
    exchange,
    instrumentCategory: 'OPTIONS',
    asOfDate,
  });
}

function estimateLegRoundtripCharges({ entryPrice, exitPrice, qty, exchange = 'NFO', asOfDate = null }) {
  const buyValue = (Number(entryPrice) || 0) * (Number(qty) || 0);
  const sellValue = (Number(exitPrice) || 0) * (Number(qty) || 0);
  return calculateOptionCharges({
    buyValue,
    sellValue,
    buyOrdersCount: 1,
    sellOrdersCount: 1,
    exchange,
    asOfDate,
  });
}

function estimateStrangleRoundtripCharges({
  ceEntry = 0,
  ceExit = 0,
  ceQty = 0,
  peEntry = 0,
  peExit = 0,
  peQty = 0,
  exchange = 'NFO',
  asOfDate = null,
}) {
  const buyValue = (ceEntry * ceQty) + (peEntry * peQty);
  const sellValue = (ceExit * ceQty) + (peExit * peQty);
  return calculateOptionCharges({
    buyValue,
    sellValue,
    buyOrdersCount: 2,
    sellOrdersCount: 2,
    exchange,
    asOfDate,
  });
}

module.exports = {
  CHARGES_CONFIG,
  calculateOptionCharges,
  estimateLegRoundtripCharges,
  estimateStrangleRoundtripCharges,
};
