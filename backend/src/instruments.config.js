// Configuration for supported indices: BANKNIFTY, NIFTY 50, and SENSEX
// Spot tokens and strike steps are derived dynamically from the scrip master at startup.

const INSTRUMENTS = {
  BANKNIFTY: {
    key: 'BANKNIFTY',
    displayName: 'BANKNIFTY',
    scripName: 'BANKNIFTY',
    optionExchange: 'NFO',
    spotExchange: 'NSE',
    spotExchangeType: 1, // 1 = NSE Cash
    optionExchangeType: 2, // 2 = NSE F&O
    spotToken: null, // Resolved at startup from scrip master
    strikeStep: 100, // Derived dynamically from contracts
    defaultLotSize: 30,
  },
  NIFTY: {
    key: 'NIFTY',
    displayName: 'NIFTY 50',
    scripName: 'NIFTY',
    optionExchange: 'NFO',
    spotExchange: 'NSE',
    spotExchangeType: 1, // 1 = NSE Cash
    optionExchangeType: 2, // 2 = NSE F&O
    spotToken: null,
    strikeStep: 50,
    defaultLotSize: 65,
  },
  SENSEX: {
    key: 'SENSEX',
    displayName: 'SENSEX',
    scripName: 'SENSEX',
    optionExchange: 'BFO',
    spotExchange: 'BSE',
    spotExchangeType: 3, // 3 = BSE Cash
    optionExchangeType: 4, // 4 = BSE F&O
    spotToken: null,
    strikeStep: 100,
    defaultLotSize: 20,
  },
};

// Resolves spot token for an instrument from the Angel One scrip master.
function resolveSpotToken(scripMaster, config) {
  const row = scripMaster.find(
    (r) =>
      r.exch_seg === config.spotExchange &&
      (r.name === config.scripName || r.symbol === config.scripName) &&
      (r.instrumenttype === 'AMXIDX' || r.instrumenttype === 'INDEX' || r.instrumenttype === '')
  );
  if (!row) {
    throw new Error(
      `Could not resolve spot index token for ${config.key} (${config.scripName}) in ${config.spotExchange}`
    );
  }
  return String(row.token);
}

// Resolves all spot tokens and attaches them to a deep copy of configs
function resolveInstruments(scripMaster) {
  const resolved = {};
  for (const [key, cfg] of Object.entries(INSTRUMENTS)) {
    const spotToken = resolveSpotToken(scripMaster, cfg);
    resolved[key] = {
      ...cfg,
      spotToken,
    };
  }
  return resolved;
}

module.exports = {
  INSTRUMENTS,
  resolveSpotToken,
  resolveInstruments,
};

