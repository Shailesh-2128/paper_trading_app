require('dotenv').config();
const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const pgDb = require('../src/pgDb');
const db = require('../src/db');
const orderEngine = require('../src/orderEngine');

console.log('--- Testing PostgreSQL Authentication & Data Persistence ---');

async function runTests() {
  const pool = pgDb.getPool();
  if (!pool) {
    console.error('DATABASE_URL is not set!');
    process.exit(1);
  }

  // 1. Initialize schema
  await pgDb.initPgTables();

  const testEmail = `trader_${Date.now()}@example.com`;
  const testPassword = 'StrongPassword123';
  const testName = 'Arjun Verma';

  const app = express();
  app.use(express.json());
  app.use(cookieParser());

  app.use((req, _res, next) => {
    const authHdr = req.headers.authorization;
    const token = req.cookies?.token || (authHdr && authHdr.startsWith('Bearer ') ? authHdr.slice(7) : null);
    if (token) {
      const user = pgDb.verifyToken(token);
      if (user) req.user = user;
    }
    next();
  });

  app.post('/api/auth/signup', async (req, res) => {
    try {
      const { name, email, password, phone } = req.body;
      const user = await pgDb.createUser({ name, email, password, phone });
      const token = pgDb.generateToken(user);
      res.cookie('token', token, { httpOnly: true });
      res.json({ success: true, user, token });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const { email, password } = req.body;
      const user = await pgDb.findUserByEmail(email);
      if (!user || !(await pgDb.verifyPassword(password, user.password_hash))) {
        return res.status(401).json({ success: false, error: 'Invalid credentials' });
      }
      const safeUser = { id: user.id, name: user.name, email: user.email, role: user.role };
      const token = pgDb.generateToken(safeUser);
      res.cookie('token', token, { httpOnly: true });
      res.json({ success: true, user: safeUser, token });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/auth/me', (req, res) => {
    if (!req.user) return res.status(401).json({ success: false, error: 'Not authenticated' });
    res.json({ success: true, user: req.user });
  });

  app.post('/api/orders', (req, res) => {
    try {
      const result = orderEngine.placeOrder({ ...req.body, userId: req.user?.id || null });
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  console.log(`Test auth server running on port ${port}`);

  function makeRequest(method, path, body, cookie = null) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: 'localhost',
          port,
          path,
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(cookie ? { Cookie: cookie } : {}),
          },
        },
        (res) => {
          let data = '';
          const setCookie = res.headers['set-cookie'];
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode, data: JSON.parse(data), setCookie });
            } catch (e) {
              resolve({ status: res.statusCode, raw: data, setCookie });
            }
          });
        }
      );
      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  // Test 1: Sign up
  console.log('1. Testing User Signup...');
  const signupRes = await makeRequest('POST', '/api/auth/signup', {
    name: testName,
    email: testEmail,
    password: testPassword,
    phone: '9988776655',
  });
  assert.strictEqual(signupRes.status, 200);
  assert.strictEqual(signupRes.data.success, true);
  assert.strictEqual(signupRes.data.user.email, testEmail);
  const authCookie = signupRes.setCookie ? signupRes.setCookie[0].split(';')[0] : null;
  assert(authCookie, 'Should receive auth cookie');
  console.log('   ✓ User signed up and received auth cookie:', signupRes.data.user.id, signupRes.data.user.name);

  // Test 2: Check /api/auth/me
  console.log('2. Testing /api/auth/me session verification...');
  const meRes = await makeRequest('GET', '/api/auth/me', null, authCookie);
  assert.strictEqual(meRes.status, 200);
  assert.strictEqual(meRes.data.user.email, testEmail);
  console.log('   ✓ Authenticated user profile resolved:', meRes.data.user.name);

  // Test 3: Place order while authenticated and verify PostgreSQL storage
  console.log('3. Testing order placement and PostgreSQL sync...');
  orderEngine.addBalance(5000000);
  const testSymbol = `TEST_BN_${Date.now()}`;
  orderEngine.setLtpProvider(() => 420.50);
  const orderRes = await makeRequest(
    'POST',
    '/api/orders',
    {
      symbol: testSymbol,
      token: '999999',
      exchange: 'NFO',
      side: 'BUY',
      qty: 30,
      orderType: 'MARKET',
      product: 'INTRADAY',
    },
    authCookie
  );
  if (orderRes.status !== 200) {
    console.log('Order placement error details:', orderRes.data);
  }
  assert.strictEqual(orderRes.status, 200);
  assert.strictEqual(orderRes.data.success, true);
  const createdOrderId = orderRes.data.order.order_id;
  console.log('   ✓ Order placed in engine:', createdOrderId);

  // Wait for PostgreSQL async replication to settle
  let pgOrderRows = [];
  for (let i = 0; i < 20; i++) {
    const res = await pool.query('SELECT * FROM orders WHERE order_id = $1', [createdOrderId]);
    if (res.rows.length > 0) {
      pgOrderRows = res.rows;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.strictEqual(pgOrderRows.length, 1, 'Order must be saved in PostgreSQL');
  assert.strictEqual(pgOrderRows[0].symbol, testSymbol);
  assert.strictEqual(Number(pgOrderRows[0].qty), 30);
  console.log('   ✓ Verified order physically stored in PostgreSQL cloud table:', pgOrderRows[0].order_id);

  // Query PostgreSQL positions table with retry polling
  let pgPosRows = [];
  for (let i = 0; i < 20; i++) {
    const res = await pool.query('SELECT * FROM positions WHERE symbol = $1', [testSymbol]);
    if (res.rows.length > 0) {
      pgPosRows = res.rows;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.strictEqual(pgPosRows.length, 1, 'Position must be saved in PostgreSQL');
  assert.strictEqual(Number(pgPosRows[0].net_qty), 30);
  console.log('   ✓ Verified position physically stored in PostgreSQL cloud table:', pgPosRows[0].symbol, 'Net Qty:', pgPosRows[0].net_qty);

  // Test 4: Login with bad credentials
  console.log('4. Testing login validation...');
  const badLogin = await makeRequest('POST', '/api/auth/login', { email: testEmail, password: 'WrongPassword' });
  assert.strictEqual(badLogin.status, 401);
  console.log('   ✓ Rejected invalid password as expected');

  // Test 5: Login with good credentials
  const goodLogin = await makeRequest('POST', '/api/auth/login', { email: testEmail, password: testPassword });
  assert.strictEqual(goodLogin.status, 200);
  assert.strictEqual(goodLogin.data.success, true);
  console.log('   ✓ Successfully logged in with correct credentials');

  // Clean up test data in PostgreSQL
  await pool.query('DELETE FROM orders WHERE user_id = $1', [signupRes.data.user.id]);
  await pool.query('DELETE FROM trades WHERE user_id = $1', [signupRes.data.user.id]);
  await pool.query('DELETE FROM positions WHERE user_id = $1 OR symbol = $2', [signupRes.data.user.id, testSymbol]);
  await pool.query('DELETE FROM users WHERE id = $1', [signupRes.data.user.id]);
  console.log('   ✓ Cleaned up test records from PostgreSQL');

  server.close();
  await pool.end();
  console.log('--- ALL AUTH & POSTGRESQL PERSISTENCE TESTS PASSED! ---');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Test failure:', err);
  process.exit(1);
});
