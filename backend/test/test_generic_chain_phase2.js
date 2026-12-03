// test/test_generic_chain_phase2.js
// Phase 2 Comprehensive Test Suite:
// Generic Option Chain for ANY Underlying (OPTIDX and OPTSTK),
// Uneven strike selection, liquidity analysis, PCR summary, subscription switching & token limits.

const assert = require('assert');
const path = require('path');
const { loadScripMaster } = require('../src/scripMaster');
const { parseOptions, pickStrikes, buildChain, expiriesOf, deriveStrikeStep } = require('../src/optionChain');
const universe = require('../src/universe');
const server = require('../src/server');
const { resolveInstruments } = require('../src/instruments.config');

async function runPhase2Tests() {
  console.log('=== Phase 2: Generic Option Chain & Subscription Tests ===\n');

  const scripMaster = await loadScripMaster();
  universe.buildUniverseFromScripMaster(scripMaster);
  server.setScripMaster(scripMaster);
  const resolvedConfigs = resolveInstruments(scripMaster);
  server.setConfigs(resolvedConfigs);

  // 1. OPTSTK and OPTIDX Parsing
  console.log('1. Testing OPTSTK and OPTIDX Contract Parsing...');
  const bankniftyContracts = parseOptions(scripMaster, 'BANKNIFTY');
  assert(bankniftyContracts.length > 0, 'BANKNIFTY should have option contracts');
  assert.strictEqual(bankniftyContracts[0].exchange, 'NFO');
  assert(bankniftyContracts[0].lot > 0);
  console.log(`   ✓ BANKNIFTY (OPTIDX): ${bankniftyContracts.length} contracts, exchange=${bankniftyContracts[0].exchange}, lot=${bankniftyContracts[0].lot}`);

  const sensexContracts = parseOptions(scripMaster, 'SENSEX');
  assert(sensexContracts.length > 0, 'SENSEX should have option contracts');
  assert.strictEqual(sensexContracts[0].exchange, 'BFO');
  console.log(`   ✓ SENSEX (OPTIDX): ${sensexContracts.length} contracts, exchange=${sensexContracts[0].exchange}, lot=${sensexContracts[0].lot}`);

  const kotakContracts = parseOptions(scripMaster, 'KOTAKBANK');
  assert(kotakContracts.length > 0, 'KOTAKBANK should have stock option contracts');
  assert.strictEqual(kotakContracts[0].exchange, 'NFO');
  assert.strictEqual(kotakContracts[0].lot, 2000);
  console.log(`   ✓ KOTAKBANK (OPTSTK): ${kotakContracts.length} contracts, exchange=${kotakContracts[0].exchange}, lot=${kotakContracts[0].lot}`);

  const relianceContracts = parseOptions(scripMaster, 'RELIANCE');
  assert(relianceContracts.length > 0, 'RELIANCE should have stock option contracts');
  assert.strictEqual(relianceContracts[0].exchange, 'NFO');
  assert.strictEqual(relianceContracts[0].lot, 500);
  console.log(`   ✓ RELIANCE (OPTSTK): ${relianceContracts.length} contracts, exchange=${relianceContracts[0].exchange}, lot=${relianceContracts[0].lot}`);

  // 2. Uneven Strike Gap Handling & Strike Selection
  console.log('\n2. Testing Listed-Strike Picker with Uneven Strike Gaps...');
  const relianceExpiries = expiriesOf(relianceContracts);
  const relExp = relianceExpiries[0];
  const relForExp = relianceContracts.filter(c => c.expiry === relExp);
  const relStrikes = [...new Set(relForExp.map(c => c.strike))].sort((a, b) => a - b);

  // Check that strikes exist and test strike selection
  assert(relStrikes.length >= 10, 'RELIANCE should have listed strikes');
  
  // Test A: Spot between strikes (e.g. spot = relStrikes[10] + 5.5)
  const spotA = relStrikes[10] + 5.5;
  const pickedA = pickStrikes(relianceContracts, relExp, spotA, 12);
  assert(pickedA.centerStrike !== null);
  assert(pickedA.nextBelowSpot <= spotA, 'nextBelowSpot must be <= spot');
  assert(pickedA.nextAboveSpot > spotA, 'nextAboveSpot must be > spot');
  console.log(`   ✓ Spot ${spotA}: ATM=${pickedA.centerStrike}, NextBelow=${pickedA.nextBelowSpot}, NextAbove=${pickedA.nextAboveSpot}`);

  // Test B: Spot exactly on a listed strike
  const exactStrike = relStrikes[Math.floor(relStrikes.length / 2)];
  const pickedB = pickStrikes(relianceContracts, relExp, exactStrike, 12);
  assert.strictEqual(pickedB.centerStrike, exactStrike, 'ATM must equal exact strike when spot matches');
  assert.strictEqual(pickedB.nextBelowSpot, exactStrike, 'Next below must be exact strike');
  assert(pickedB.nextAboveSpot >= exactStrike, 'Next above must be > or = exact strike');
  console.log(`   ✓ Spot exactly on strike ${exactStrike}: ATM=${pickedB.centerStrike}, NextBelow=${pickedB.nextBelowSpot}, NextAbove=${pickedB.nextAboveSpot}`);

  // Test C: Window sizing (10 to 12 strikes each side)
  assert(pickedA.visibleStrikes.length <= 25, 'Visible strikes must be bounded to ~25 (ATM ± 12)');
  console.log(`   ✓ Sliced visible strikes: ${pickedA.visibleStrikes.length} strikes selected (${pickedA.contracts.length} CE+PE contracts)`);

  // 3. Liquidity Flags and Analysis
  console.log('\n3. Testing Liquidity Analysis & Warning Flags...');
  const mockTicks = new Map();
  const testContracts = pickedA.contracts.slice(0, 4);

  // Normal liquid contract
  mockTicks.set(testContracts[0].token, {
    ltp: 50.0,
    bid: 49.5,
    ask: 50.5,
    volume: 500,
    oi: 1000,
    oi_change: 50,
  });

  // Illiquid: wide spread (ask=60, bid=40, ltp=50 -> spread % = (60-40)/50 = 40% > 3%)
  mockTicks.set(testContracts[1].token, {
    ltp: 50.0,
    bid: 40.0,
    ask: 60.0,
    volume: 300,
    oi: 500,
    oi_change: -10,
  });

  // Illiquid: low volume (< 100)
  mockTicks.set(testContracts[2].token, {
    ltp: 25.0,
    bid: 24.8,
    ask: 25.2,
    volume: 15, // < 100
    oi: 500,
    oi_change: 0,
  });

  // Illiquid: low OI (< 50)
  mockTicks.set(testContracts[3].token, {
    ltp: 15.0,
    bid: 14.9,
    ask: 15.1,
    volume: 200,
    oi: 20, // < 50
    oi_change: 5,
  });

  const chain = buildChain(testContracts, mockTicks, { maxSpreadPct: 3.0, minVolume: 100, minOi: 50 });
  const allLegs = chain.rows.flatMap(r => [r.ce, r.pe].filter(Boolean));

  const liquidLeg = allLegs.find(l => l.token === testContracts[0].token);
  assert(liquidLeg && !liquidLeg.isIlliquid, 'Normal contract should be liquid');
  console.log(`   ✓ Liquid contract verified: spread=${liquidLeg.spreadPct}%, vol=${liquidLeg.volume}, oi=${liquidLeg.oi}, isIlliquid=${liquidLeg.isIlliquid}`);

  const wideSpreadLeg = allLegs.find(l => l.token === testContracts[1].token);
  assert(wideSpreadLeg && wideSpreadLeg.isIlliquid, 'Wide spread contract must be flagged illiquid');
  assert(wideSpreadLeg.illiquidReasons.some(r => r.includes('Wide spread')));
  console.log(`   ✓ Wide spread contract flagged illiquid: ${wideSpreadLeg.illiquidReasons.join('; ')}`);

  const lowVolLeg = allLegs.find(l => l.token === testContracts[2].token);
  assert(lowVolLeg && lowVolLeg.isIlliquid, 'Low volume contract must be flagged illiquid');
  assert(lowVolLeg.illiquidReasons.some(r => r.includes('Low volume')));
  console.log(`   ✓ Low volume contract flagged illiquid: ${lowVolLeg.illiquidReasons.join('; ')}`);

  const lowOiLeg = allLegs.find(l => l.token === testContracts[3].token);
  assert(lowOiLeg && lowOiLeg.isIlliquid, 'Low OI contract must be flagged illiquid');
  assert(lowOiLeg.illiquidReasons.some(r => r.includes('Low OI')));
  console.log(`   ✓ Low OI contract flagged illiquid: ${lowOiLeg.illiquidReasons.join('; ')}`);

  // 4. PCR and Summary
  console.log('\n4. Testing PCR and Chain Summary...');
  assert(chain.summary.totalCeOi !== undefined);
  assert(chain.summary.totalPeOi !== undefined);
  assert.strictEqual(chain.summary.pcrNote, 'PCR covers only visible strikes shown');
  console.log(`   ✓ Total CE OI: ${chain.summary.totalCeOi}, Total PE OI: ${chain.summary.totalPeOi}, PCR: ${chain.summary.pcr}`);
  console.log(`   ✓ PCR Disclaimer verified: "${chain.summary.pcrNote}"`);

  // 5. Subscription Switching & Token Count Limits
  console.log('\n5. Testing Generic Subscription Switching & Broker Token Limits...');
  const unsubscribedCalls = [];
  const subscribedCalls = [];

  const mockFeed = {
    subscribe: (exchangeType, tokens, mode) => {
      subscribedCalls.push({ exchangeType, count: tokens.length, tokens, mode });
    },
    unsubscribe: (exchangeType, tokens, mode) => {
      unsubscribedCalls.push({ exchangeType, count: tokens.length, tokens, mode });
    },
  };
  server.setFeed(mockFeed);

  // Step A: Select Stock KOTAKBANK
  console.log('   Switching to KOTAKBANK (Stock Option)...');
  const kotakExpiries = universe.getUnderlying('KOTAKBANK').expiries;
  server.selectUnderlyingAndExpiry('KOTAKBANK', kotakExpiries[0]);
  assert.strictEqual(server.getCurrentIndex(), 'KOTAKBANK');
  const kotakActive = server.getActive();
  assert(kotakActive.tokens.length > 0);
  assert.strictEqual(kotakActive.optionExchange, 'NFO');

  // Verify KOTAKBANK spot token (1922) was subscribed
  const kotakSpotSub = subscribedCalls.find(c => c.exchangeType === 1 && c.tokens.includes('1922'));
  assert(kotakSpotSub, 'KOTAKBANK cash spot token (1922) must be subscribed in mode 1');
  console.log(`   ✓ Subscribed KOTAKBANK cash spot token (1922) and ${kotakActive.tokens.length} option tokens`);

  // Step B: Switch to RELIANCE
  console.log('   Switching to RELIANCE (Stock Option)...');
  unsubscribedCalls.length = 0;
  subscribedCalls.length = 0;

  server.selectUnderlyingAndExpiry('RELIANCE', relianceExpiries[0]);
  assert.strictEqual(server.getCurrentIndex(), 'RELIANCE');
  const relActive = server.getActive();

  // Verify old KOTAKBANK spot and options were unsubscribed
  const kotakSpotUnsub = unsubscribedCalls.find(c => c.exchangeType === 1 && c.tokens.includes('1922'));
  assert(kotakSpotUnsub, 'Previous KOTAKBANK spot token must be unsubscribed');
  const kotakOptUnsub = unsubscribedCalls.find(c => c.exchangeType === 2);
  assert(kotakOptUnsub, 'Previous KOTAKBANK option tokens must be unsubscribed');

  // Verify RELIANCE spot token (2885) and options were subscribed
  const relSpotSub = subscribedCalls.find(c => c.exchangeType === 1 && c.tokens.includes('2885'));
  assert(relSpotSub, 'RELIANCE cash spot token (2885) must be subscribed');
  console.log(`   ✓ Cleanly unsubscribed KOTAKBANK (${kotakOptUnsub.count} options + 1 spot) and subscribed RELIANCE (${relActive.tokens.length} options + 1 spot)`);

  // Total tokens verification
  const totalTokens = 3 + 1 + relActive.tokens.length; // 3 permanent index spots + 1 active stock spot + visible options
  assert(totalTokens <= 50, `Total tokens (${totalTokens}) must be <= Angel One limit (50)`);
  console.log(`   ✓ Total active tokens = ${totalTokens} (safe under 50 limit)`);

  // 6. Spot Drift Re-centring (> 4 strikes)
  console.log('\n6. Testing Spot Drift Re-centring Detection (> 4 strikes)...');
  const initialCenterIdx = relActive.centerIndex;
  const initialCenterStrike = relActive.centerStrike;
  const targetDriftIdx = Math.min(relActive.strikes.length - 1, initialCenterIdx + 5);
  const driftedSpot = relActive.strikes[targetDriftIdx];

  // Feed the drifted spot
  server.onTick({ token: '2885', last_traded_price: String(driftedSpot * 100) });
  const curRelData = server.getOrLoadUnderlyingData('RELIANCE');
  assert.strictEqual(curRelData.spot, driftedSpot);

  // Check if drift > 4 strikes is detected
  let closestIdx = 0;
  let minDiff = Math.abs(relActive.strikes[0] - driftedSpot);
  for (let i = 1; i < relActive.strikes.length; i++) {
    const diff = Math.abs(relActive.strikes[i] - driftedSpot);
    if (diff < minDiff) {
      minDiff = diff;
      closestIdx = i;
    }
  }
  const strikeDistance = Math.abs(closestIdx - relActive.centerIndex);
  assert(strikeDistance >= 5, `Expected drift >= 5 strikes, got ${strikeDistance}`);

  // Trigger re-centring
  server.selectUnderlyingAndExpiry('RELIANCE', relActive.expiry);
  const recentredActive = server.getActive();
  assert.strictEqual(recentredActive.centerStrike, driftedSpot, 'Center strike must be re-centred to new spot strike');
  console.log(`   ✓ Spot shifted from ${initialCenterStrike} to ${driftedSpot} (${strikeDistance} strikes away). Successfully re-centred!`);

  console.log('\n=== ALL PHASE 2 TESTS PASSED SUCCESSFULLY! ===\n');
  process.exit(0);
}

runPhase2Tests().catch((err) => {
  console.error('Phase 2 Test Error:', err);
  process.exit(1);
});
