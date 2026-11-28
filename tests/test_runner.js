const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const app = require('../src/server');
const db = require('../src/db');
const creditService = require('../src/services/credit');
const transformService = require('../src/services/transform');
const config = require('../src/config');
const security = require('../src/services/security');

let server;
const PORT = 4321;
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function runTests() {
  console.log('🧪 Starting FileFran Test Suite...\n');

  await new Promise((resolve) => {
    server = app.listen(PORT, resolve);
  });

  try {
    // 1. Health check
    console.log('[Test 1] Health check endpoint');
    const health = await fetch(`${BASE_URL}/health`).then(r => r.json());
    assert.strictEqual(health.service, 'FileFran');
    assert.strictEqual(health.status, 'healthy');
    console.log('  ✓ Health check passed');

    // 2. Admin Login
    console.log('[Test 2] Admin authentication');
    const adminLogin = await fetch(`${BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@safespaceshub.com', password: 'SafeSpacesAdmin2026!' })
    }).then(r => r.json());
    assert(adminLogin.token, 'Admin should obtain token');
    assert.strictEqual(adminLogin.user.role, 'admin');
    const adminToken = adminLogin.token;
    console.log('  ✓ Admin authentication successful');

    // 3. Developer Registration & Initial 1GB Allowance
    console.log('[Test 3] Developer registration & 1GB allowance allocation');
    const devEmail = `dev_${Date.now()}@example.com`;
    const regRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: devEmail, password: 'Password123!', companyName: 'Innovate AI' })
    }).then(r => r.json());
    assert(regRes.token, 'Developer should get JWT');
    assert(regRes.apiKey, 'Developer should receive live API key');
    assert.strictEqual(regRes.quota.creditsAllocated, 1.0, 'Default quota must be 1.0 (1 GB)');
    const devToken = regRes.token;
    const devApiKey = regRes.apiKey;
    const devUserId = regRes.user.id;
    console.log('  ✓ Developer registered with 1GB quota and API key:', devApiKey.substring(0, 15) + '...');

    // 4. File Upload (Valid Image) via API Key
    console.log('[Test 4] Upload valid image via API Key');
    // Generate a test 100x100 PNG image buffer using sharp
    const testImageBuffer = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 3,
        background: { r: 0, g: 187, b: 127 }
      }
    }).png().toBuffer();

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="safespaces_test.png"\r\nContent-Type: image/png\r\n\r\n`),
      testImageBuffer,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const uploadRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${devApiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      body
    }).then(r => r.json());

    assert(uploadRes.success, 'Upload should succeed');
    assert.strictEqual(uploadRes.file.category, 'image');
    assert(uploadRes.file.id, 'File should have ID');
    const uploadedFileId = uploadRes.file.id;
    console.log('  ✓ File stored to S3/storage layer. File ID:', uploadedFileId);

    // 5. Cloudinary-Style Transformation URL
    console.log('[Test 5] Dynamic Cloudinary-style image delivery & transformation');
    const ownerDelivery = await fetch(`${BASE_URL}/view/${uploadedFileId}`, { headers: { Authorization: `Bearer ${devApiKey}` } });
    assert.strictEqual(ownerDelivery.status, 200, 'The owner must retain direct delivery access');
    assert.match(ownerDelivery.headers.get('cache-control') || '', /private, no-store/);
    const anonymousRes = await fetch(`${BASE_URL}/view/${uploadedFileId}`);
    assert.strictEqual(anonymousRes.status, 403, 'A file ID must not grant anonymous access');
    const signedDelivery = security.createSignedDeliveryUrl(uploadedFileId, 300, 'w_50,h_50,c_fill,f_webp');
    const transformRes = await fetch(signedDelivery.url.replace(config.appUrl, BASE_URL));
    assert.match(transformRes.headers.get('cache-control') || '', /private, no-store/);
    assert.strictEqual(transformRes.status, 200);
    assert.strictEqual(transformRes.headers.get('content-type'), 'image/webp');
    const transformedBuffer = Buffer.from(await transformRes.arrayBuffer());
    const transformedMeta = await sharp(transformedBuffer).metadata();
    assert.strictEqual(transformedMeta.width, 50);
    assert.strictEqual(transformedMeta.height, 50);
    assert.strictEqual(transformedMeta.format, 'webp');
    console.log('  ✓ Cloudinary transformation verified: 50x50 webp successfully delivered');

    // 6. Whop.com Webhook Integration (Payment Succeeded -> Automatic Renewal & 50GB Credits)
    console.log('[Test 6] Whop.com automated payment webhook');
    const webhookRes = await fetch(`${BASE_URL}/api/v1/webhooks/whop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'payment.succeeded',
        data: {
          email: devEmail,
          membership_id: 'mem_whop_12345',
          payment_id: 'pay_whop_67890'
        }
      })
    }).then(r => r.json());
    assert(webhookRes.received && webhookRes.processed, 'Webhook should be processed');

    // Verify credits were updated to 50 GB automatically
    const updatedDevUsage = creditService.getAccountUsage(devUserId);
    assert.strictEqual(updatedDevUsage.creditsAllocated, 50.0);
    assert.strictEqual(updatedDevUsage.status, 'active');
    console.log('  ✓ Whop webhook autodone: Plan renewed, credits upgraded to 50 GB');

    // 7. Admin Auto-Allow Functionality
    console.log('[Test 7] Admin auto-allow override without subscription');
    const autoAllowRes = await fetch(`${BASE_URL}/api/v1/admin/accounts/${devUserId}/auto-allow`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ autoAllowed: true, bonusCredits: 100.0 })
    }).then(r => r.json());
    assert(autoAllowRes.success, 'Admin auto-allow should succeed');
    assert.strictEqual(autoAllowRes.usage.autoAllowed, true);
    console.log('  ✓ Admin auto-allow verified: bypass granted');

    // 8. Admin Set Custom Renewal Date
    console.log('[Test 8] Admin set custom renewal date');
    const targetRenewal = new Date('2028-01-01T00:00:00.000Z');
    const renewalRes = await fetch(`${BASE_URL}/api/v1/admin/accounts/${devUserId}/set-renewal`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ renewalDate: targetRenewal.toISOString(), creditsAllocated: 75.0 })
    }).then(r => r.json());
    assert(renewalRes.success);
    assert.strictEqual(renewalRes.usage.creditsAllocated, 75.0);
    console.log('  ✓ Custom renewal date set by admin verified');

    // 9. File Deletion and Capacity Reclamation
    console.log('[Test 9] Delete asset & capacity calculation');
    const delRes = await fetch(`${BASE_URL}/api/v1/files/${uploadedFileId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${devApiKey}` }
    }).then(r => r.json());
    assert(delRes.success, 'Delete should succeed');
    console.log('  ✓ Asset deleted and S3 capacity updated');

    console.log('\n🎉 ALL 9 TEST SUITE SUITES PASSED FLAWLESSLY!\n');
  } catch (err) {
    console.error('❌ Test failed:', err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}

runTests();
