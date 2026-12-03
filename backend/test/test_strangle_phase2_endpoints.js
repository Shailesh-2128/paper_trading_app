// End-to-End API and Page Routes Verification for Strangle Strategy

const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const strategyDb = require('../src/strategyDb');
const strategyEngine = require('../src/strategyEngine');
const orderEngine = require('../src/orderEngine');
const { loadScripMaster } = require('../src/scripMaster');
const { parseOptions } = require('../src/optionChain');

console.log('=== Strangle Strategy Phase 2 Endpoints & UI Tests ===\n');

async function run() {
  const master = await loadScripMaster();
  const bnContracts = parseOptions(master, 'BANKNIFTY');
  const expiries = Array.from(new Set(bnContracts.map((c) => c.expiry))).sort();

  const mockIndexData = {
    BANKNIFTY: {
      spot: 52050,
      strikeStep: 100,
      lotSize: 30,
      expiries: [expiries[0]],
      contracts: bnContracts,
    },
  };

  const mockTicks = new Map();
  orderEngine.addBalance(2000000);
  orderEngine.setLtpProvider(() => 410.0);

  strategyEngine.initStrategyEngine({
    getIndexData: () => mockIndexData,
    getTicks: () => mockTicks,
    placeOrder: orderEngine.placeOrder,
    getInstrument: () => null,
    broadcast: () => {},
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Page Routes
  app.get('/strategy', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'strategy.html')));

  // Strategy API Endpoints
  app.get('/api/strategies', (_req, res) => res.json(strategyDb.getStrategies()));
  app.get('/api/strategies/:id', (req, res) => {
    const s = strategyDb.getStrategyById(Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(s);
  });
  app.patch('/api/strategies/:id', (req, res) => {
    try {
      const s = strategyDb.updateStrategy(Number(req.params.id), req.body);
      res.json({ success: true, strategy: s });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.post('/api/strategies/:id/trigger', async (req, res) => {
    try {
      const trade = await strategyEngine.triggerStrategyEntry(Number(req.params.id), {
        forceSpot: req.body.forceSpot || null,
        mode: 'PAPER',
      });
      res.json({ success: true, trade });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/strategy-trades', (_req, res) => {
    const evaluated = strategyEngine.evaluateOpenTrades();
    const all = strategyDb.getStrategyTrades({ limit: 50 });
    const merged = all.map((t) => evaluated.find((e) => e.trade_id === t.trade_id) || t);
    res.json(merged);
  });
  app.get('/api/strategy-trades/:id', (req, res) => {
    const t = strategyDb.getStrategyTradeById(req.params.id);
    if (!t) return res.status(404).json({ error: 'Not found' });
    res.json(t);
  });
  app.patch('/api/strategy-trades/:id/exit-settings', (req, res) => {
    try {
      const result = strategyDb.updateTradeExitSettings({
        tradeId: req.params.id,
        newExitSettings: req.body,
        source: 'UI',
        mode: 'PAPER',
      });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.post('/api/strategy-trades/:id/close', (req, res) => {
    try {
      const closed = strategyEngine.closeStrategyTrade(req.params.id, { exitReason: 'MANUAL' });
      res.json({ success: true, trade: closed });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.get('/api/strategy-trades/:id/audit', (req, res) => {
    res.json(strategyDb.getTradeAudits(req.params.id));
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  console.log(`Test server running on port ${port}`);

  function makeReq(method, path, body = null) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: 'localhost',
          port,
          path,
          method,
          headers: { 'Content-Type': 'application/json' },
        },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode, data: JSON.parse(data) });
            } catch (_) {
              resolve({ status: res.statusCode, raw: data });
            }
          });
        }
      );
      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  // 1. Verify GET /strategy HTML page serves correctly
  console.log('1. Testing GET /strategy HTML page...');
  const pageRes = await makeReq('GET', '/strategy');
  assert.strictEqual(pageRes.status, 200, 'Page must return status 200');
  assert(pageRes.raw.includes('BankNifty Algo Trader'), 'Page must contain branding');
  assert(pageRes.raw.includes('BANKNIFTY Long Strangle'), 'Page must contain strategy title');
  assert(pageRes.raw.includes('sidebar-nav'), 'Page must contain sidebar navigation');
  console.log('   ✓ GET /strategy served valid HTML (contains sidebar, branding, and Strangle hero banner)');

  // 2. Verify GET /api/strategies
  console.log('2. Testing GET /api/strategies...');
  const stratRes = await makeReq('GET', '/api/strategies');
  assert.strictEqual(stratRes.status, 200);
  assert(stratRes.data.length > 0, 'Must have strategies');
  const strat = stratRes.data[0];
  assert.strictEqual(strat.instrument, 'BANKNIFTY');
  console.log(`   ✓ Found strategy: "${strat.name}" (${strat.instrument}), Entry Time: ${strat.entry_time}`);

  // 3. Verify POST /api/strategies/:id/trigger entry
  console.log('3. Testing POST /api/strategies/:id/trigger...');
  const entryRes = await makeReq('POST', `/api/strategies/${strat.id}/trigger`, { forceSpot: 52050 });
  assert.strictEqual(entryRes.status, 200);
  assert.strictEqual(entryRes.data.success, true);
  const tradeId = entryRes.data.trade.trade_id;
  assert(tradeId.startsWith('ST-'), 'Trade ID must start with ST-');
  console.log(`   ✓ Strategy entry triggered: Trade ${tradeId} created with status OPEN`);

  // 4. Verify GET /api/strategy-trades
  console.log('4. Testing GET /api/strategy-trades...');
  const tradesRes = await makeReq('GET', '/api/strategy-trades');
  assert.strictEqual(tradesRes.status, 200);
  const curTrade = tradesRes.data.find((t) => t.trade_id === tradeId);
  assert(curTrade, 'New trade must be present in strategy trades');
  assert.strictEqual(curTrade.status, 'OPEN');
  assert.strictEqual(curTrade.legs.length, 2);
  console.log(`   ✓ Trade ${tradeId} listed with 2 legs (${curTrade.legs[0].symbol} & ${curTrade.legs[1].symbol})`);

  // 5. Verify PATCH /api/strategy-trades/:id/exit-settings and audit log
  console.log('5. Testing PATCH /api/strategy-trades/:id/exit-settings...');
  const patchRes = await makeReq('PATCH', `/api/strategy-trades/${tradeId}/exit-settings`, {
    take_profit: { mode: 'NET_RUPEES', value: 1250 },
    stop_loss: { mode: 'NET_RUPEES', value: 500 },
  });
  assert.strictEqual(patchRes.status, 200);
  assert.strictEqual(patchRes.data.trade.exit_settings.take_profit.value, 1250);
  assert.strictEqual(patchRes.data.trade.exit_settings.stop_loss.value, 500);
  console.log('   ✓ Trade snapshot exit settings updated to TP: ₹1250, SL: ₹500');

  // Verify audit log endpoint
  const auditRes = await makeReq('GET', `/api/strategy-trades/${tradeId}/audit`);
  assert.strictEqual(auditRes.status, 200);
  assert(auditRes.data.length >= 2, 'Must have at least 2 audit entries');
  console.log(`   ✓ Audit log verified: ${auditRes.data.length} change records logged for trade ${tradeId}`);

  // 6. Verify POST /api/strategy-trades/:id/close
  console.log('6. Testing POST /api/strategy-trades/:id/close...');
  const closeRes = await makeReq('POST', `/api/strategy-trades/${tradeId}/close`, { reason: 'MANUAL' });
  assert.strictEqual(closeRes.status, 200);
  assert.strictEqual(closeRes.data.trade.status, 'CLOSED');
  assert.strictEqual(closeRes.data.trade.exit_reason, 'MANUAL');
  console.log('   ✓ Strategy trade successfully closed and squared off');

  server.close();
  console.log('\n=== ALL PHASE 2 ENDPOINT & UI TESTS PASSED! ===');
  process.exit(0);
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});

