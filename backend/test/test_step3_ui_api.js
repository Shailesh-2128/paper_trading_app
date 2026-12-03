const assert = require('assert');
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const scripMaster = require('../data/scrip-master-2026-11-19.json');
const { INSTRUMENTS, resolveInstruments } = require('../src/instruments.config');
const { parseOptions, deriveStrikeStep, expiriesOf, pickStrikes, buildChain } = require('../src/optionChain');

console.log('--- Step 3 Multi-Index API & WebSocket Protocol Tests ---');

// Setup mock server
const resolvedConfigs = resolveInstruments(scripMaster);
const indexData = {};
for (const key of Object.keys(INSTRUMENTS)) {
  const contracts = parseOptions(scripMaster, key);
  const strikeStep = deriveStrikeStep(contracts);
  const exps = expiriesOf(contracts);
  const lotSize = contracts[0]?.lot || resolvedConfigs[key].defaultLotSize;
  indexData[key] = {
    contracts,
    expiries: exps,
    strikeStep,
    spot: key === 'BANKNIFTY' ? 52140 : key === 'NIFTY' ? 24180 : 79850,
    change: 150.25,
    pctChange: 0.35,
    lotSize,
  };
}

let currentIndex = 'BANKNIFTY';
let activeExpiry = indexData.BANKNIFTY.expiries[0];

const app = express();
app.use(express.json());

app.get('/api/instruments', (_req, res) => {
  const result = {};
  for (const [key, cfg] of Object.entries(resolvedConfigs)) {
    result[key] = {
      key: cfg.key,
      displayName: cfg.displayName,
      scripName: cfg.scripName,
      optionExchange: cfg.optionExchange,
      spotExchange: cfg.spotExchange,
      spotToken: cfg.spotToken,
      strikeStep: indexData[key].strikeStep,
      lotSize: indexData[key].lotSize,
      expiries: indexData[key].expiries,
      spot: indexData[key].spot,
      change: indexData[key].change,
      pctChange: indexData[key].pctChange,
    };
  }
  res.json(result);
});

app.get('/api/expiries', (req, res) => {
  const idx = (req.query.index || currentIndex).toUpperCase();
  const data = indexData[idx] || indexData.BANKNIFTY;
  res.json(data.expiries);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({
    type: 'init',
    index: currentIndex,
    indices: Object.keys(INSTRUMENTS).map(k => ({ key: k, displayName: resolvedConfigs[k].displayName })),
    expiries: indexData[currentIndex].expiries,
    allExpiries: {
      BANKNIFTY: indexData.BANKNIFTY.expiries,
      NIFTY: indexData.NIFTY.expiries,
      SENSEX: indexData.SENSEX.expiries,
    },
  }));

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'select') {
      if (msg.index && indexData[msg.index]) {
        currentIndex = msg.index;
      }
      activeExpiry = msg.expiry || indexData[currentIndex].expiries[0];
      const curData = indexData[currentIndex];
      const { contracts } = pickStrikes(curData.contracts, activeExpiry, curData.spot, 5);
      const rows = buildChain(contracts, new Map());
      ws.send(JSON.stringify({
        type: 'chain',
        index: currentIndex,
        displayName: resolvedConfigs[currentIndex].displayName,
        spot: curData.spot,
        spots: {
          BANKNIFTY: { spot: indexData.BANKNIFTY.spot, change: 100, pctChange: 0.2 },
          NIFTY: { spot: indexData.NIFTY.spot, change: 50, pctChange: 0.2 },
          SENSEX: { spot: indexData.SENSEX.spot, change: 200, pctChange: 0.25 },
        },
        expiry: activeExpiry,
        expiries: curData.expiries,
        allExpiries: {
          BANKNIFTY: indexData.BANKNIFTY.expiries,
          NIFTY: indexData.NIFTY.expiries,
          SENSEX: indexData.SENSEX.expiries,
        },
        lotSize: curData.lotSize,
        strikeStep: curData.strikeStep,
        exchange: resolvedConfigs[currentIndex].optionExchange,
        rows,
      }));
    }
  });
});

server.listen(0, () => {
  const port = server.address().port;
  console.log(`Test server running on port ${port}`);

  // Test 1: GET /api/instruments
  console.log('1. Testing GET /api/instruments...');
  http.get(`http://localhost:${port}/api/instruments`, (res) => {
    let body = '';
    res.on('data', c => body += c);
    res.on('end', () => {
      const data = JSON.parse(body);
      assert(data.BANKNIFTY, 'BANKNIFTY must exist');
      assert.strictEqual(data.BANKNIFTY.strikeStep, 100);
      assert.strictEqual(data.BANKNIFTY.lotSize, 30);

      assert(data.NIFTY, 'NIFTY must exist');
      assert.strictEqual(data.NIFTY.strikeStep, 50);
      assert.strictEqual(data.NIFTY.lotSize, 65);

      assert(data.SENSEX, 'SENSEX must exist');
      assert.strictEqual(data.SENSEX.strikeStep, 100);
      assert.strictEqual(data.SENSEX.lotSize, 20);
      assert.strictEqual(data.SENSEX.optionExchange, 'BFO');
      console.log('   ✓ /api/instruments returns all 3 indices with correct strike steps and lots');

      // Test 2: GET /api/expiries?index=NIFTY
      console.log('2. Testing GET /api/expiries?index=NIFTY and SENSEX...');
      http.get(`http://localhost:${port}/api/expiries?index=NIFTY`, (res2) => {
        let body2 = '';
        res2.on('data', c => body2 += c);
        res2.on('end', () => {
          const niftyExps = JSON.parse(body2);
          assert(niftyExps.length > 0);

          http.get(`http://localhost:${port}/api/expiries?index=SENSEX`, (res3) => {
            let body3 = '';
            res3.on('data', c => body3 += c);
            res3.on('end', () => {
              const sensexExps = JSON.parse(body3);
              assert(sensexExps.length > 0);
              console.log(`   ✓ NIFTY expiries (${niftyExps.length}) and SENSEX expiries (${sensexExps.length}) returned correctly`);

              // Test 3: WebSocket protocol
              console.log('3. Testing WebSocket multi-index protocol...');
              const wsClient = new WebSocket(`ws://localhost:${port}`);
              let step = 0;

              wsClient.on('open', () => {
                // Connected
              });

              wsClient.on('message', (msgRaw) => {
                const msg = JSON.parse(msgRaw);
                if (step === 0 && msg.type === 'init') {
                  assert.strictEqual(msg.index, 'BANKNIFTY');
                  assert(msg.allExpiries.BANKNIFTY);
                  assert(msg.allExpiries.NIFTY);
                  assert(msg.allExpiries.SENSEX);
                  console.log('   ✓ Client received init with allExpiries for BANKNIFTY, NIFTY, and SENSEX');
                  
                  // Now request switch to NIFTY
                  step = 1;
                  wsClient.send(JSON.stringify({ type: 'select', index: 'NIFTY', expiry: msg.allExpiries.NIFTY[0] }));
                } else if (step === 1 && msg.type === 'chain') {
                  assert.strictEqual(msg.index, 'NIFTY');
                  assert.strictEqual(msg.lotSize, 65);
                  assert.strictEqual(msg.strikeStep, 50);
                  assert.strictEqual(msg.exchange, 'NFO');
                  assert(msg.rows.length > 0);
                  console.log(`   ✓ Switched to NIFTY: received ${msg.rows.length} strike rows, lot 65, step 50, exchange NFO`);

                  // Now request switch to SENSEX
                  step = 2;
                  wsClient.send(JSON.stringify({ type: 'select', index: 'SENSEX', expiry: msg.allExpiries.SENSEX[0] }));
                } else if (step === 2 && msg.type === 'chain') {
                  assert.strictEqual(msg.index, 'SENSEX');
                  assert.strictEqual(msg.lotSize, 20);
                  assert.strictEqual(msg.strikeStep, 100);
                  assert.strictEqual(msg.exchange, 'BFO');
                  assert(msg.rows.length > 0);
                  console.log(`   ✓ Switched to SENSEX: received ${msg.rows.length} strike rows, lot 20, step 100, exchange BFO`);

                  wsClient.close();
                  server.close(() => {
                    console.log('--- ALL STEP 3 TESTS PASSED! ---');
                    process.exit(0);
                  });
                }
              });
            });
          });
        });
      });
    });
  });
});

