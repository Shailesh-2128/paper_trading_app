const assert = require('assert');
const scripMaster = require('../data/scrip-master-2026-11-19.json');
const { INSTRUMENTS, resolveInstruments } = require('../src/instruments.config');
const { parseOptions, deriveStrikeStep, expiriesOf } = require('../src/optionChain');
const server = require('../src/server');

console.log('--- Step 2 Multi-Index Feed & Subscription Management Tests ---');

// Mock feed tracker
const feedLog = [];
const mockFeed = {
  subscribe: (exchangeType, tokens, mode) => {
    feedLog.push({ action: 'subscribe', exchangeType, count: tokens.length, tokens: [...tokens], mode });
  },
  unsubscribe: (exchangeType, tokens, mode) => {
    feedLog.push({ action: 'unsubscribe', exchangeType, count: tokens.length, tokens: [...tokens], mode });
  },
};

server.setFeed(mockFeed);
const resolvedConfigs = resolveInstruments(scripMaster);
server.setConfigs(resolvedConfigs);

// Initialize server.indexData
for (const key of Object.keys(INSTRUMENTS)) {
  const contracts = parseOptions(scripMaster, key);
  const strikeStep = deriveStrikeStep(contracts);
  const exps = expiriesOf(contracts);
  const lotSize = contracts[0]?.lot || resolvedConfigs[key].defaultLotSize;
  server.indexData[key].contracts = contracts;
  server.indexData[key].expiries = exps;
  server.indexData[key].strikeStep = strikeStep;
  server.indexData[key].lotSize = lotSize;
  server.indexData[key].spot = null;
  server.indexData[key].open = null;
  server.indexData[key].change = 0;
  server.indexData[key].pctChange = 0;
}

// Test 1: Spot token ticks across all 3 indices
console.log('1. Testing spot ticks for BANKNIFTY, NIFTY, and SENSEX...');
server.onTick({ token: resolvedConfigs.BANKNIFTY.spotToken, last_traded_price: '5200000' }); // 52000.00
server.onTick({ token: resolvedConfigs.NIFTY.spotToken, last_traded_price: '2400000' }); // 24000.00
server.onTick({ token: resolvedConfigs.SENSEX.spotToken, last_traded_price: '7950000' }); // 79500.00

assert.strictEqual(server.indexData.BANKNIFTY.spot, 52000);
assert.strictEqual(server.indexData.NIFTY.spot, 24000);
assert.strictEqual(server.indexData.SENSEX.spot, 79500);

// Tick price change test
server.onTick({ token: resolvedConfigs.NIFTY.spotToken, last_traded_price: '2412000' }); // 24120.00 (+120, +0.5%)
assert.strictEqual(server.indexData.NIFTY.spot, 24120);
assert.strictEqual(server.indexData.NIFTY.change, 120);
assert.strictEqual(server.indexData.NIFTY.pctChange, 0.5);
console.log('   ✓ All 3 spot indices accurately updated with spot, change, and pctChange');

// Test 2: Initial selection of BANKNIFTY
console.log('2. Testing initial selection of BANKNIFTY...');
feedLog.length = 0;
server.selectIndexAndExpiry('BANKNIFTY', server.indexData.BANKNIFTY.expiries[0]);
assert.strictEqual(server.getCurrentIndex(), 'BANKNIFTY');
const bnActive = server.getActive();
assert.strictEqual(bnActive.index, 'BANKNIFTY');
assert(bnActive.tokens.length > 0);
assert.strictEqual(feedLog.length, 1);
assert.strictEqual(feedLog[0].action, 'subscribe');
assert.strictEqual(feedLog[0].exchangeType, 2); // NFO
console.log(`   ✓ Subscribed ${bnActive.tokens.length} BANKNIFTY contracts on exchangeType 2 (NFO)`);

// Test 3: Switching to NIFTY (clean unsubscribe old, subscribe new)
console.log('3. Testing switch to NIFTY...');
feedLog.length = 0;
server.selectIndexAndExpiry('NIFTY', server.indexData.NIFTY.expiries[0]);
assert.strictEqual(server.getCurrentIndex(), 'NIFTY');
const niftyActive = server.getActive();
assert.strictEqual(niftyActive.index, 'NIFTY');
// Should have 1 unsubscribe (old BANKNIFTY tokens) and 1 subscribe (new NIFTY tokens)
assert.strictEqual(feedLog.length, 2);
assert.strictEqual(feedLog[0].action, 'unsubscribe');
assert.strictEqual(feedLog[0].exchangeType, 2); // NFO
assert.strictEqual(feedLog[1].action, 'subscribe');
assert.strictEqual(feedLog[1].exchangeType, 2); // NFO
console.log(`   ✓ Successfully unsubscribed ${feedLog[0].count} BANKNIFTY contracts and subscribed ${feedLog[1].count} NIFTY contracts`);

// Test 4: Switching to SENSEX on BSE F&O (exchangeType 4)
console.log('4. Testing switch to SENSEX (BFO)...');
feedLog.length = 0;
server.selectIndexAndExpiry('SENSEX', server.indexData.SENSEX.expiries[0]);
assert.strictEqual(server.getCurrentIndex(), 'SENSEX');
const sensexActive = server.getActive();
assert.strictEqual(sensexActive.index, 'SENSEX');
// Unsubscribed NFO (exchangeType 2), subscribed BFO (exchangeType 4)
assert.strictEqual(feedLog.length, 2);
assert.strictEqual(feedLog[0].action, 'unsubscribe');
assert.strictEqual(feedLog[0].exchangeType, 2); // old NIFTY was NFO
assert.strictEqual(feedLog[1].action, 'subscribe');
assert.strictEqual(feedLog[1].exchangeType, 4); // SENSEX options is BFO
console.log(`   ✓ Successfully unsubscribed old NFO contracts and subscribed ${feedLog[1].count} SENSEX contracts on exchangeType 4 (BFO)`);

// Test 5: Re-centring with index-specific strike step
console.log('5. Testing re-centring detection...');
assert.strictEqual(server.indexData.NIFTY.strikeStep, 50);
assert.strictEqual(server.indexData.BANKNIFTY.strikeStep, 100);
assert.strictEqual(server.indexData.SENSEX.strikeStep, 100);
console.log('   ✓ Strike steps respected: NIFTY=50, BANKNIFTY=100, SENSEX=100');

console.log('--- ALL STEP 2 FEED TESTS PASSED! ---');
process.exit(0);

