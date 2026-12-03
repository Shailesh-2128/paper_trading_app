// Unit & Integration Tests for P&L Performance Calendar and Trading Journal

const assert = require('assert');
const http = require('http');
const express = require('express');
const path = require('path');
const calendarDb = require('../src/calendarDb');

console.log('=== P&L Calendar & Trading Journal Tests ===\n');

async function run() {
  const app = express();
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/calendar', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'calendar.html')));
  app.get('/api/calendar/month', (req, res) => {
    res.json(calendarDb.getMonthCalendar(req.query.month));
  });
  app.get('/api/calendar/day', (req, res) => {
    res.json(calendarDb.getDayDetails(req.query.date));
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  console.log(`Test calendar server running on port ${port}`);

  function makeReq(method, path) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: 'localhost',
          port,
          path,
          method,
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
      req.end();
    });
  }

  // 1. Verify GET /calendar HTML Page
  console.log('1. Testing GET /calendar HTML page route...');
  const pageRes = await makeReq('GET', '/calendar');
  assert.strictEqual(pageRes.status, 200, 'Must return 200 OK');
  assert(pageRes.raw.includes('P&amp;L Calendar &amp; Trading Journal') || pageRes.raw.includes('Trading Journal'), 'Page must contain title');
  assert(pageRes.raw.includes('calendar-grid'), 'Page must contain calendar grid element');
  assert(pageRes.raw.includes('metrics-strip'), 'Page must contain metrics strip');
  console.log('   ✓ GET /calendar serves valid HTML page with Calendar Grid & Journal components');

  // 2. Verify GET /api/calendar/month
  console.log('2. Testing GET /api/calendar/month?month=2026-11...');
  const monthRes = await makeReq('GET', '/api/calendar/month?month=2026-11');
  assert.strictEqual(monthRes.status, 200);
  const mData = monthRes.data;
  assert.strictEqual(mData.month, '2026-11');
  assert(mData.summary, 'Must have summary');
  assert(typeof mData.summary.totalNetPnl === 'number');
  assert(typeof mData.summary.tradingDays === 'number');
  assert(typeof mData.summary.greenDays === 'number');
  assert(typeof mData.summary.totalCharges === 'number');
  console.log(`   ✓ Month summary verified: Net P&L: ₹${mData.summary.totalNetPnl}, Win Rate: ${mData.summary.winRatePct}%, ${mData.summary.greenDays} Green · ${mData.summary.redDays} Red`);

  // Verify days map structure
  assert(typeof mData.days === 'object', 'Days must be an object');
  console.log(`   ✓ Month days object verified (Clean state ready for live trading)`);

  // 3. Verify GET /api/calendar/day
  console.log('3. Testing GET /api/calendar/day?date=2026-11-20...');
  const dayRes = await makeReq('GET', '/api/calendar/day?date=2026-11-20');
  assert.strictEqual(dayRes.status, 200);
  const dData = dayRes.data;
  assert.strictEqual(dData.date, '2026-11-20');
  assert(dData.summary, 'Must contain summary');
  assert(Array.isArray(dData.strategyTrades), 'Must contain strategy trades array');
  assert(Array.isArray(dData.regularTrades), 'Must contain regular trades array');
  console.log(`   ✓ Day details verified: Date ${dData.date}, Net P&L: ₹${dData.summary.net_pnl}`);

  server.close();
  console.log('\n=== ALL P&L CALENDAR & JOURNAL TESTS PASSED! ===');
  process.exit(0);
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});

