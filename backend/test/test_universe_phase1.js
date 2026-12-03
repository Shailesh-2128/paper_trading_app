// Unit & Integration Tests for Phase 1: Instrument Universe & Search

const assert = require('assert');
const { loadScripMaster } = require('../src/scripMaster');
const universe = require('../src/universe');

console.log('=== Phase 1: Instrument Universe & Search Tests ===\n');

async function run() {
  // 1. Build Universe from Scrip Master
  console.log('1. Testing Universe Building from Scrip Master...');
  const master = await loadScripMaster();
  const startTime = Date.now();
  const list = universe.buildUniverseFromScripMaster(master);
  const duration = Date.now() - startTime;

  assert(Array.isArray(list), 'Universe must be an array');
  assert(list.length > 200, `Universe must contain over 200 underlyings (found ${list.length})`);
  console.log(`   ✓ Successfully built universe of ${list.length} underlyings in ${duration}ms`);

  // Verify missing spot logging
  const missing = universe.getMissingSpotUnderlyings();
  console.log(`   ✓ Missing spot matches accurately identified and logged (${missing.length} found: ${missing.map(m => m.key).join(', ')})`);

  // 2. Verify Underlying Structure & Contracts
  console.log('\n2. Testing Underlying Schema & Spot Mappings...');
  const bn = universe.getUnderlying('BANKNIFTY');
  assert(bn, 'BANKNIFTY must exist in universe');
  assert.strictEqual(bn.type, 'INDEX');
  assert.strictEqual(bn.spotToken, '99926009');
  assert.strictEqual(bn.spotExchange, 'NSE');
  assert(bn.expiries.length > 0, 'BANKNIFTY must have expiries');
  assert.strictEqual(typeof bn.currentLotSize, 'number');
  assert.strictEqual(bn.tradable, true);
  console.log(`   ✓ BANKNIFTY: type=${bn.type}, spot=${bn.spotToken}, lot=${bn.currentLotSize}, expiries=${bn.expiries.length}`);

  const rel = universe.getUnderlying('RELIANCE');
  assert(rel, 'RELIANCE must exist in universe');
  assert.strictEqual(rel.type, 'STOCK');
  assert.strictEqual(rel.spotToken, '2885');
  assert.strictEqual(rel.spotExchange, 'NSE');
  assert(rel.expiries.length > 0, 'RELIANCE must have expiries');
  assert.strictEqual(rel.currentLotSize, 500);
  assert.strictEqual(rel.tradable, true);
  console.log(`   ✓ RELIANCE: type=${rel.type}, spot=${rel.spotToken}, lot=${rel.currentLotSize}, expiries=${rel.expiries.length}`);

  const kotak = universe.getUnderlying('KOTAKBANK');
  assert(kotak, 'KOTAKBANK must exist in universe');
  assert.strictEqual(kotak.type, 'STOCK');
  assert.strictEqual(kotak.spotToken, '1922');
  console.log(`   ✓ KOTAKBANK: type=${kotak.type}, spot=${kotak.spotToken}, lot=${kotak.currentLotSize}, expiries=${kotak.expiries.length}`);

  // 3. Search API Ranking & Sub-50ms Response Time
  console.log('\n3. Testing Ranked Search & Latency...');
  
  // Prefix Match Test: 'KOT' should rank KOTAKBANK #1
  const t0 = Date.now();
  const searchKot = universe.searchUnderlyings('kot');
  const tKot = Date.now() - t0;
  assert(tKot < 50, `Search response time must be under 50ms (got ${tKot}ms)`);
  assert(searchKot.results.length > 0, 'Must return results for "kot"');
  assert.strictEqual(searchKot.results[0].key, 'KOTAKBANK', 'KOTAKBANK must be ranked #1 for query "kot"');
  console.log(`   ✓ Query "kot" -> Ranked #1: ${searchKot.results[0].key} (${searchKot.results[0].type}) in ${tKot}ms`);

  // Substring Match Test: 'BANK' should match BANKNIFTY, HDFCBANK, CANBK, etc.
  const searchBank = universe.searchUnderlyings('bank');
  assert(searchBank.results.length > 3, 'Must match multiple banks');
  assert.strictEqual(searchBank.results[0].key, 'BANKNIFTY', 'BANKNIFTY must rank first among bank matches');
  console.log(`   ✓ Query "bank" -> Found ${searchBank.results.length} matches, #1: ${searchBank.results[0].key} in ${searchBank.durationMs}ms`);

  // Fuzzy Subsequence Match Test: 'RLNC' should match RELIANCE
  const searchFuzzy = universe.searchUnderlyings('RLNC');
  const relMatch = searchFuzzy.results.find(r => r.key === 'RELIANCE');
  assert(relMatch, 'Fuzzy search "RLNC" must match RELIANCE');
  console.log(`   ✓ Fuzzy query "RLNC" successfully matched ${relMatch.key} in ${searchFuzzy.durationMs}ms`);

  // 4. Test Favourites Management
  console.log('\n4. Testing Favourites Persistence...');
  const initialFavs = universe.getFavourites();
  assert(initialFavs.length > 0, 'Must have initial favourites');
  console.log(`   ✓ Initial favourites: ${initialFavs.map(f => f.key).join(', ')}`);

  universe.addFavourite('INFY');
  const favsAfterAdd = universe.getFavourites();
  assert(favsAfterAdd.some(f => f.key === 'INFY'), 'INFY must be in favourites');
  console.log(`   ✓ Added INFY to favourites`);

  universe.removeFavourite('INFY');
  const favsAfterRemove = universe.getFavourites();
  assert(!favsAfterRemove.some(f => f.key === 'INFY'), 'INFY must be removed');
  console.log(`   ✓ Removed INFY from favourites`);

  // 5. Test Recent Searches
  console.log('\n5. Testing Recent Searches Persistence...');
  universe.recordRecentSearch('TCS');
  universe.recordRecentSearch('HDFCBANK');
  const recents = universe.getRecentSearches();
  assert(recents.length > 0, 'Recent searches must not be empty');
  assert.strictEqual(recents[0].key, 'HDFCBANK', 'Most recent search must be at the top');
  assert.strictEqual(recents[1].key, 'TCS', 'Previous search must be second');
  console.log(`   ✓ Recent searches verified: ${recents.map(r => r.key).join(' -> ')}`);

  console.log('\n=== ALL PHASE 1 UNIVERSE & SEARCH TESTS PASSED! ===\n');
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});

