// Integration test for Phase 1 Universe & Search API Endpoints

const assert = require('assert');
const http = require('http');
const express = require('express');
const universe = require('../src/universe');
const { loadScripMaster } = require('../src/scripMaster');

console.log('=== Phase 1: Universe & Search API Endpoints Tests ===\n');

async function run() {
  const master = await loadScripMaster();
  universe.buildUniverseFromScripMaster(master);

  const app = express();
  app.use(express.json());

  // Mount Universe APIs exactly as in server.js
  app.get('/api/underlyings', (req, res) => {
    try {
      const q = req.query.q || '';
      const limit = parseInt(req.query.limit, 10) || 20;
      const searchRes = universe.searchUnderlyings(q, limit);
      res.json(searchRes);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/underlyings/:key', (req, res) => {
    const item = universe.getUnderlying(req.params.key);
    if (!item) return res.status(404).json({ error: `Underlying ${req.params.key} not found` });
    res.json({ success: true, underlying: item });
  });

  app.get('/api/favourites', (_req, res) => {
    res.json({ success: true, favourites: universe.getFavourites() });
  });

  app.post('/api/favourites', (req, res) => {
    if (!req.body.key) return res.status(400).json({ error: 'Key is required' });
    const favs = universe.addFavourite(req.body.key);
    res.json({ success: true, favourites: favs });
  });

  app.delete('/api/favourites/:key', (req, res) => {
    const favs = universe.removeFavourite(req.params.key);
    res.json({ success: true, favourites: favs });
  });

  app.get('/api/recents', (_req, res) => {
    res.json({ success: true, recents: universe.getRecentSearches() });
  });

  app.post('/api/recents', (req, res) => {
    if (!req.body.key) return res.status(400).json({ error: 'Key is required' });
    const recents = universe.recordRecentSearch(req.body.key);
    res.json({ success: true, recents });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  console.log(`Test API server running on port ${port}`);

  function makeReq(method, path, body = null) {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: 'localhost',
        port,
        path,
        method,
        headers: { 'Content-Type': 'application/json' },
      };
      const req = http.request(options, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(raw) });
          } catch (_) {
            resolve({ status: res.statusCode, raw });
          }
        });
      });
      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  // 1. Test GET /api/underlyings?q=kot
  console.log('\n1. Testing GET /api/underlyings?q=kot...');
  // Warm up connection
  await makeReq('GET', '/api/favourites');

  const t0 = Date.now();
  const res1 = await makeReq('GET', '/api/underlyings?q=kot');
  const elapsed = Date.now() - t0;
  assert.strictEqual(res1.status, 200);
  assert(res1.data.results.length > 0, 'Must return results for "kot"');
  assert.strictEqual(res1.data.results[0].key, 'KOTAKBANK', 'KOTAKBANK must be ranked #1');
  assert(res1.data.durationMs < 50, `In-memory search must be under 50ms (got ${res1.data.durationMs}ms)`);
  assert(elapsed < 50, `HTTP roundtrip must be under 50ms (got ${elapsed}ms)`);
  console.log(`   ✓ Ranked search returned KOTAKBANK #1 (In-memory search: ${res1.data.durationMs}ms, HTTP total: ${elapsed}ms)`);

  // 2. Test GET /api/underlyings/RELIANCE
  console.log('\n2. Testing GET /api/underlyings/RELIANCE...');
  const res2 = await makeReq('GET', '/api/underlyings/RELIANCE');
  assert.strictEqual(res2.status, 200);
  assert.strictEqual(res2.data.underlying.key, 'RELIANCE');
  assert.strictEqual(res2.data.underlying.type, 'STOCK');
  assert.strictEqual(res2.data.underlying.spotToken, '2885');
  assert.strictEqual(res2.data.underlying.currentLotSize, 500);
  console.log(`   ✓ RELIANCE verified: spotToken=${res2.data.underlying.spotToken}, lotSize=${res2.data.underlying.currentLotSize}`);

  // 3. Test Favourites API
  console.log('\n3. Testing Favourites Endpoints (GET, POST, DELETE)...');
  const favGet = await makeReq('GET', '/api/favourites');
  assert.strictEqual(favGet.status, 200);
  assert(Array.isArray(favGet.data.favourites));

  const favPost = await makeReq('POST', '/api/favourites', { key: 'TCS' });
  assert.strictEqual(favPost.status, 200);
  assert(favPost.data.favourites.some(f => f.key === 'TCS'));
  console.log('   ✓ Added TCS to favourites via POST /api/favourites');

  const favDel = await makeReq('DELETE', '/api/favourites/TCS');
  assert.strictEqual(favDel.status, 200);
  assert(!favDel.data.favourites.some(f => f.key === 'TCS'));
  console.log('   ✓ Deleted TCS from favourites via DELETE /api/favourites/TCS');

  // 4. Test Recents API
  console.log('\n4. Testing Recent Searches API (POST & GET)...');
  await makeReq('POST', '/api/recents', { key: 'INFY' });
  const recGet = await makeReq('GET', '/api/recents');
  assert.strictEqual(recGet.status, 200);
  assert(recGet.data.recents.length > 0);
  assert.strictEqual(recGet.data.recents[0].key, 'INFY');
  console.log('   ✓ Recent searches verified via /api/recents');

  server.close();
  console.log('\n=== ALL PHASE 1 API ENDPOINT TESTS PASSED! ===\n');
  process.exit(0);
}

run().catch((err) => {
  console.error('API Test Failed:', err);
  process.exit(1);
});
