const assert = require('assert');
const app = require('../src/server');
const db = require('../src/db');
const creditService = require('../src/services/credit');

const PORT = 4324;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let server;

async function testProgrammaticAdmin() {
  console.log('🧪 Testing Programmatic Superadmin Promotion for joronimo@safespaceshub.com...\n');
  server = app.listen(PORT);

  try {
    const targetEmail = 'joronimo@safespaceshub.com';

    // 1. Clean up any existing records for test reproducibility
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(targetEmail);
    if (existing) {
      db.prepare('DELETE FROM accounts WHERE user_id = ?').run(existing.id);
      db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(existing.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(existing.id);
    }

    // 2. Register user with joronimo@safespaceshub.com
    console.log('[Test 1] Registration of joronimo@safespaceshub.com');
    const regRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: targetEmail,
        password: 'JoronimoSecurePassword2026!',
        companyName: 'Safe Spaces Core Leadership'
      })
    }).then(r => r.json());

    assert(regRes.success, 'Registration should succeed');
    assert.strictEqual(regRes.user.role, 'superadmin', 'Role must automatically be superadmin');
    assert.strictEqual(regRes.user.isSuperAdmin, true);
    assert(regRes.token, 'Should issue JWT token');
    const joronimoToken = regRes.token;
    const joronimoUserId = regRes.user.id;
    console.log('  ✓ Automatically assigned role: superadmin upon registration');

    // 3. Verify Account Status & Auto-Allow bypass
    console.log('[Test 2] Verify auto_allowed = 1 and enterprise credits');
    const usage = creditService.getAccountUsage(joronimoUserId);
    assert.strictEqual(usage.autoAllowed, true, 'Must have autoAllowed = true (bypass)');
    assert.strictEqual(usage.role, 'superadmin');
    assert(usage.creditsAllocated >= 1000.0, 'Must have >= 1000 GB allocation');
    assert.strictEqual(usage.isServiceAllowed, true);
    console.log(`  ✓ Account status: auto_allowed = ${usage.autoAllowed}, credits = ${usage.creditsAllocated} GB`);

    // 4. Test Superadmin access to Admin moderation endpoints
    console.log('[Test 3] Superadmin access to /api/v1/admin/overview');
    const adminOverviewRes = await fetch(`${BASE_URL}/api/v1/admin/overview`, {
      headers: { 'Authorization': `Bearer ${joronimoToken}` }
    });
    assert.strictEqual(adminOverviewRes.status, 200, 'Superadmin should access admin overview');
    const overviewData = await adminOverviewRes.json();
    assert(overviewData.metrics);
    console.log('  ✓ Successfully accessed admin control hub with superadmin privileges');

    // 5. Test login promotion for case-insensitive matches
    console.log('[Test 4] Login verification for uppercase email JORONIMO@safespaceshub.com');
    const loginRes = await fetch(`${BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'JORONIMO@SAFESPACESHUB.COM',
        password: 'JoronimoSecurePassword2026!'
      })
    }).then(r => r.json());

    assert.strictEqual(loginRes.user.role, 'superadmin');
    console.log('  ✓ Case-insensitive email handling confirmed superadmin');

    console.log('\n🎉 ALL PROGRAMMATIC SUPERADMIN TESTS PASSED FLAWLESSLY!\n');
  } catch (err) {
    console.error('❌ Test failed:', err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}

testProgrammaticAdmin();
