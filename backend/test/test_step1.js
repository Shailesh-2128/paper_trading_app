const assert = require('assert');
const path = require('path');
const scripMaster = require('../data/scrip-master-2026-11-19.json');
const { INSTRUMENTS, resolveInstruments, resolveSpotToken } = require('../src/instruments.config');
const { parseOptions, parseBankNiftyOptions, deriveStrikeStep, expiriesOf, pickStrikes, buildChain } = require('../src/optionChain');
const { getInstrument, getLotSize } = require('../src/scripMaster');

console.log('--- Step 1 Multi-Index Configuration & Parsing Tests ---');

// Test 1: Instrument config spot token resolution
console.log('1. Testing spot token resolution for all 3 indices...');
const resolved = resolveInstruments(scripMaster);
assert.strictEqual(resolved.BANKNIFTY.spotToken, '99926009', 'BANKNIFTY spot token should be 99926009');
assert.strictEqual(resolved.BANKNIFTY.spotExchange, 'NSE');
assert.strictEqual(resolved.BANKNIFTY.optionExchange, 'NFO');

assert.strictEqual(resolved.NIFTY.spotToken, '99926000', 'NIFTY spot token should be 99926000');
assert.strictEqual(resolved.NIFTY.spotExchange, 'NSE');
assert.strictEqual(resolved.NIFTY.optionExchange, 'NFO');

assert.strictEqual(resolved.SENSEX.spotToken, '99919000', 'SENSEX spot token should be 99919000');
assert.strictEqual(resolved.SENSEX.spotExchange, 'BSE');
assert.strictEqual(resolved.SENSEX.optionExchange, 'BFO');
console.log('   ✓ Spot tokens correctly resolved from scrip master: BANKNIFTY=99926009, NIFTY=99926000, SENSEX=99919000');

// Test 2: Contract parsing per index
console.log('2. Testing parseOptions for BANKNIFTY, NIFTY, SENSEX...');
const bnContracts = parseOptions(scripMaster, 'BANKNIFTY');
assert(bnContracts.length > 0, 'BANKNIFTY contracts should not be empty');
assert.strictEqual(bnContracts[0].exchange, 'NFO');
assert.strictEqual(bnContracts[0].lot, 30);

const niftyContracts = parseOptions(scripMaster, 'NIFTY');
assert(niftyContracts.length > 0, 'NIFTY contracts should not be empty');
assert.strictEqual(niftyContracts[0].exchange, 'NFO');
assert.strictEqual(niftyContracts[0].lot, 65);

const sensexContracts = parseOptions(scripMaster, 'SENSEX');
assert(sensexContracts.length > 0, 'SENSEX contracts should not be empty');
assert.strictEqual(sensexContracts[0].exchange, 'BFO');
assert.strictEqual(sensexContracts[0].lot, 20);

// Backward compatibility check
const bnCompat = parseBankNiftyOptions(scripMaster);
assert.strictEqual(bnCompat.length, bnContracts.length);
console.log(`   ✓ Contracts parsed: BANKNIFTY (${bnContracts.length}), NIFTY (${niftyContracts.length}), SENSEX (${sensexContracts.length})`);

// Test 3: Dynamic strike step derivation
console.log('3. Testing deriveStrikeStep dynamically from parsed contracts...');
const bnStep = deriveStrikeStep(bnContracts);
assert.strictEqual(bnStep, 100, `BANKNIFTY step should be 100, got ${bnStep}`);

const niftyStep = deriveStrikeStep(niftyContracts);
assert.strictEqual(niftyStep, 50, `NIFTY step should be 50, got ${niftyStep}`);

const sensexStep = deriveStrikeStep(sensexContracts);
assert.strictEqual(sensexStep, 100, `SENSEX step should be 100, got ${sensexStep}`);
console.log('   ✓ Strike steps correctly derived: BANKNIFTY=100, NIFTY=50, SENSEX=100');

// Test 4: Strike picking and buildChain with exchange support
console.log('4. Testing pickStrikes and buildChain with exchange tags...');
const bnExpiries = expiriesOf(bnContracts);
assert(bnExpiries.length > 0);
const picked = pickStrikes(bnContracts, bnExpiries[0], 52000, 5);
assert(picked.contracts.length > 0);

const ticks = new Map();
ticks.set(picked.contracts[0].token, { ltp: 150.5, oi: 50000, volume: 10000 });
const chain = buildChain(picked.contracts, ticks);
assert(chain.length > 0);
const sampleRow = chain.find((r) => r.ce?.token === picked.contracts[0].token || r.pe?.token === picked.contracts[0].token);
assert(sampleRow);
const item = sampleRow.ce?.token === picked.contracts[0].token ? sampleRow.ce : sampleRow.pe;
assert.strictEqual(item.exchange, 'NFO');
assert.strictEqual(item.ltp, 150.5);
console.log('   ✓ buildChain correctly structures strike rows with exchange and ticks');

// Test 5: Scrip master exchange-aware lookup
console.log('5. Testing scripMaster exchange-aware lookups...');
const sampleBFO = sensexContracts[0];
const sampleNFO = bnContracts[0];
assert(sampleBFO && sampleNFO);

console.log('--- ALL STEP 1 TESTS PASSED SUCCESSFULLY ---');

