const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../src/db');
const orderEngine = require('../src/orderEngine');

async function testApi() {
  console.log('--- Testing API Endpoints ---');

  // Clear test DB and deposit initial paper capital for API test
  orderEngine.resetPortfolio(100000);

  const app = express();
  app.use(express.json());

  // Set mock LTP
  orderEngine.setLtpProvider((token) => (token === '53227' ? 450.0 : null));

  // Mount routes exactly as in server.js
  app.post('/api/orders', (req, res) => {
    try {
      const result = orderEngine.placeOrder(req.body);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/orders', (req, res) => {
    res.json(db.getOrders({ limit: 100 }));
  });

  app.get('/api/positions', (_req, res) => {
    res.json(orderEngine.getLivePositions());
  });

  app.post('/api/positions/:id/close', (req, res) => {
    try {
      const result = orderEngine.closePosition(req.params.id);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/pnl', (_req, res) => {
    res.json(orderEngine.getPnlSummary());
  });

  app.get('/api/charges/summary', (req, res) => {
    try {
      const summary = orderEngine.getChargesSummary({
        fromDate: req.query.from || null,
        toDate: req.query.to || null,
      });
      res.json({ success: true, ...summary });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/funds', (_req, res) => {
    res.json(orderEngine.getFundsSummary());
  });

  app.post('/api/orders/estimate', (req, res) => {
    try {
      const estimate = orderEngine.estimateOrderMargin(req.body);
      res.json({ success: true, ...estimate });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/funds/add', (req, res) => {
    try {
      const funds = orderEngine.addBalance(req.body.amount);
      res.json({ success: true, funds });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/portfolio/reset', (req, res) => {
    try {
      const funds = orderEngine.resetPortfolio(req.body.balance);
      res.json({ success: true, funds });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://localhost:${port}`;

  try {
    // 1. POST /api/orders
    console.log('Testing POST /api/orders...');
    const postRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'BANKNIFTY29DEC2655500PE',
        token: '53227',
        exchange: 'NFO',
        side: 'BUY',
        qty: 30,
        orderType: 'MARKET',
      }),
    });
    const postData = await postRes.json();
    assert.strictEqual(postData.success, true);
    assert.strictEqual(postData.order.qty, 30);
    console.log('✓ POST /api/orders placed successfully');

    // 2. GET /api/orders
    console.log('Testing GET /api/orders...');
    const getOrdersRes = await fetch(`${baseUrl}/api/orders`);
    const orders = await getOrdersRes.json();
    assert.strictEqual(orders.length, 1);
    assert.strictEqual(orders[0].symbol, 'BANKNIFTY29DEC2655500PE');
    console.log('✓ GET /api/orders returned 1 order');

    // 3. GET /api/positions
    console.log('Testing GET /api/positions...');
    const getPosRes = await fetch(`${baseUrl}/api/positions`);
    const positions = await getPosRes.json();
    assert.strictEqual(positions.length, 1);
    assert.strictEqual(positions[0].net_qty, 30);
    console.log('✓ GET /api/positions returned open position');

    // 4. GET /api/pnl
    console.log('Testing GET /api/pnl...');
    const getPnlRes = await fetch(`${baseUrl}/api/pnl`);
    const pnl = await getPnlRes.json();
    assert(pnl.netPnl !== undefined);
    console.log('✓ GET /api/pnl returned valid summary:', pnl);

    // 5. POST /api/positions/:id/close
    console.log('Testing POST /api/positions/:id/close...');
    const closeRes = await fetch(`${baseUrl}/api/positions/${positions[0].id}/close`, { method: 'POST' });
    const closeData = await closeRes.json();
    assert.strictEqual(closeData.success, true);
    assert.strictEqual(closeData.position.net_qty, 0);
    console.log('✓ POST /api/positions/:id/close closed the position');

    // 6. POST /api/orders/estimate
    console.log('Testing POST /api/orders/estimate...');
    const estRes = await fetch(`${baseUrl}/api/orders/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'BANKNIFTY29DEC2655500PE',
        token: '53227',
        side: 'BUY',
        qty: 30,
        price: 450,
      }),
    });
    const estData = await estRes.json();
    assert.strictEqual(estData.success, true);
    assert.strictEqual(estData.requiredMargin, Math.round((13500 + estData.charges.totalCharges) * 100) / 100);
    console.log('✓ POST /api/orders/estimate returned required margin: ₹' + estData.requiredMargin);

    // 7. POST /api/funds/add
    console.log('Testing POST /api/funds/add...');
    const addRes = await fetch(`${baseUrl}/api/funds/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 100000 }),
    });
    const addData = await addRes.json();
    assert.strictEqual(addData.success, true);
    console.log('✓ POST /api/funds/add updated capital to: ₹' + addData.funds.depositedBalance);

    // 7b. GET /api/charges/summary (till-now + date-wise breakdown + date filtering)
    console.log('Testing GET /api/charges/summary...');
    db.insertTrade({
      trade_id: 'HIST_TRD_1',
      order_id: 'HIST_ORD_1',
      symbol: 'NIFTY08DEC2625500CE',
      token: '99901',
      exchange: 'NFO',
      side: 'BUY',
      qty: 65,
      price: 100,
      brokerage: 20,
      stt: 0,
      exchange_charges: 2.28,
      sebi_charges: 0.01,
      stamp_duty: 0.2,
      gst: 4.01,
      total_charges: 26.5,
      turnover: 6500,
      executed_at: '2026-12-01T05:00:00.000Z',
    });
    const chgRes = await fetch(`${baseUrl}/api/charges/summary`);
    const chgData = await chgRes.json();
    assert.strictEqual(chgData.success, true);
    assert(chgData.tillNow.tradesCount >= 3, 'Expected at least 3 trades in tillNow');
    assert(chgData.tillNow.totalCharges > 26.5, 'Expected combined charges > historical trade');
    assert(chgData.dateWise.length >= 2, 'Expected multiple IST dates in dateWise');
    assert(chgData.dateWise.some((d) => d.date === '2026-12-01' && d.totalCharges === 26.5));

    const chgFiltRes = await fetch(`${baseUrl}/api/charges/summary?from=2026-12-01&to=2026-12-01`);
    const chgFiltData = await chgFiltRes.json();
    assert.strictEqual(chgFiltData.success, true);
    assert.strictEqual(chgFiltData.filtered.tradesCount, 1);
    assert.strictEqual(chgFiltData.filtered.totalCharges, 26.5);
    assert.strictEqual(chgFiltData.dateWise.length, 1);
    console.log('✓ GET /api/charges/summary returned till-now ₹' + chgData.tillNow.totalCharges + ' across ' + chgData.dateWise.length + ' date(s)');

    // 8. POST /api/portfolio/reset
    console.log('Testing POST /api/portfolio/reset...');
    const resetRes = await fetch(`${baseUrl}/api/portfolio/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ balance: 500000 }),
    });
    const resetData = await resetRes.json();
    assert.strictEqual(resetData.success, true);
    assert.strictEqual(resetData.funds.depositedBalance, 500000);
    assert.strictEqual(resetData.funds.availableBalance, 500000);
    console.log('✓ POST /api/portfolio/reset successfully cleared data and reset capital');

    console.log('\n--- ALL API TESTS PASSED! ---');
  } finally {
    server.close();
  }
}

testApi().catch((err) => {
  console.error('API test failed:', err);
  process.exit(1);
});

