require('dotenv').config();
const pgDb = require('../src/pgDb');

async function test() {
  console.log('Testing PostgreSQL connection and initialization...');
  const ok = await pgDb.initPgTables();
  if (!ok) {
    console.error('Failed to init PostgreSQL tables');
    process.exit(1);
  }
  console.log('✓ PostgreSQL tables initialized successfully.');

  const pool = pgDb.getPool();
  const res = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;");
  console.log('✓ Tables in database:', res.rows.map((r) => r.table_name));

  // Test user creation and authentication
  const testEmail = `test_${Date.now()}@example.com`;
  console.log(`Testing user signup with ${testEmail}...`);
  const user = await pgDb.createUser({
    name: 'Test Trader',
    email: testEmail,
    password: 'password123',
    phone: '9876543210',
  });
  console.log('✓ User created:', user.id, user.name, user.email);

  const found = await pgDb.findUserByEmail(testEmail);
  const passMatch = await pgDb.verifyPassword('password123', found.password_hash);
  console.log('✓ Password verification matched:', passMatch);

  const token = pgDb.generateToken(user);
  const decoded = pgDb.verifyToken(token);
  console.log('✓ JWT Token verified for user:', decoded.name, decoded.email);

  // Clean up test user
  await pool.query('DELETE FROM users WHERE email = $1', [testEmail]);
  console.log('✓ Cleaned up test user.');

  await pool.end();
  console.log('--- ALL POSTGRESQL TESTS PASSED! ---');
  process.exit(0);
}

test().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});

