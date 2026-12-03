const fs = require('fs');
const path = require('path');

const URL =
  'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json';
const DATA_DIR = path.join(__dirname, '..', 'data');

let masterCache = null;
let tokenMap = null;

function initTokenMap(data) {
  tokenMap = new Map();
  for (const item of data) {
    const inst = {
      token: String(item.token),
      symbol: item.symbol,
      name: item.name,
      expiry: item.expiry,
      strike: Number(item.strike) / 100,
      lot: Number(item.lotsize) || 1,
      instrumenttype: item.instrumenttype,
      exch_seg: item.exch_seg,
      tick_size: Number(item.tick_size) || 0.05,
    };
    // Primary key: exchange:token to prevent cross-exchange collisions (e.g. NFO vs BFO)
    tokenMap.set(`${item.exch_seg}:${item.token}`, inst);
    // Fallback: token only
    if (!tokenMap.has(String(item.token))) {
      tokenMap.set(String(item.token), inst);
    }
  }
}

// Downloads the instrument list once per day and caches it on disk.
async function loadScripMaster() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const file = path.join(DATA_DIR, `scrip-master-${today}.json`);

  let data;
  if (fs.existsSync(file)) {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } else {
    console.log('Downloading scrip master...');
    const res = await fetch(URL);
    if (!res.ok) throw new Error('Scrip master download failed: ' + res.status);
    const text = await res.text();
    fs.writeFileSync(file, text);
    data = JSON.parse(text);
  }

  masterCache = data;
  initTokenMap(data);
  return data;
}

function getInstrument(token, exchange = null) {
  if (!tokenMap && masterCache) {
    initTokenMap(masterCache);
  }
  if (!tokenMap) return null;
  const strToken = String(token);
  if (exchange) {
    const key = `${exchange}:${strToken}`;
    if (tokenMap.has(key)) return tokenMap.get(key);
  }
  return tokenMap.get(strToken) || null;
}

function getLotSize(token, exchange = null) {
  const inst = getInstrument(token, exchange);
  return inst ? inst.lot : 1;
}

module.exports = { loadScripMaster, getInstrument, getLotSize };
