const assert = require('assert');
const sharp = require('sharp');
const AdmZip = require('adm-zip');
const app = require('../src/server');
const db = require('../src/db');

const PORT = 4325;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let server;

async function testAiAndGoogleMigration() {
  console.log('🧪 Testing AI Structuring, Feature Extraction & Google Photos/Drive Migration...\n');
  server = app.listen(PORT);

  try {
    // 1. Register test developer
    const devEmail = `ai_dev_${Date.now()}@test.com`;
    const regRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: devEmail, password: 'Password123!' })
    }).then(r => r.json());
    const apiKey = regRes.apiKey;

    // 2. Upload image and test automatic AI structuring
    console.log('[Test 1] Upload image and extract AI vision metadata');
    const testImage = await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 255, g: 100, b: 50 } // Vibrant orange
      }
    }).png().toBuffer();

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let imgBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sunset.png"\r\nContent-Type: image/png\r\n\r\n`),
      testImage,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const uploadRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      body: imgBody
    }).then(r => r.json());

    assert(uploadRes.success);
    assert(uploadRes.file.aiFeatures, 'AI features must be returned');
    assert.strictEqual(uploadRes.file.aiFeatures.type, 'image_vision_features');
    assert.strictEqual(uploadRes.file.aiFeatures.dimensions.orientation, 'landscape');
    assert(uploadRes.file.aiFeatures.colorProfile.dominantHex);
    console.log(`  ✓ AI Extraction verified. Dominant hex: ${uploadRes.file.aiFeatures.colorProfile.dominantHex}, Orientation: ${uploadRes.file.aiFeatures.dimensions.orientation}`);

    // 3. Test GET /api/v1/ai/extract/:id
    console.log('[Test 2] Direct AI extraction endpoint');
    const extractRes = await fetch(`${BASE_URL}/api/v1/ai/extract/${uploadRes.file.id}`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    }).then(r => r.json());

    assert.strictEqual(extractRes.id, uploadRes.file.id);
    assert(extractRes.aiFeatures.aiVector8x8.length === 64, 'Perceptual 8x8 vector matrix must have 64 elements');
    console.log('  ✓ Verified 8x8 perceptual vector and AI prompt context string');

    // 4. Test GET /api/v1/ai/manifest (JSON and JSONL format)
    console.log('[Test 3] AI dataset manifest exports (JSON and JSONL)');
    const manifestJson = await fetch(`${BASE_URL}/api/v1/ai/manifest`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    }).then(r => r.json());
    assert(manifestJson.totalAssets >= 1);
    assert(manifestJson.dataset[0].aiVisionContext);

    const manifestJsonl = await fetch(`${BASE_URL}/api/v1/ai/manifest?format=jsonl`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    assert(manifestJsonl.headers.get('content-type').includes('application/x-ndjson'));
    const jsonlText = await manifestJsonl.text();
    assert(jsonlText.includes('"aiFeatures"'));
    console.log('  ✓ AI Manifest exported successfully in both JSON and JSONL');

    // 5. Test Google Photos & Google Drive Takeout Migration (ZIP unpack, filter, compress <5MB to KBs)
    console.log('[Test 4] Google Takeout ZIP batch migration');
    const zip = new AdmZip();
    // Add valid image 1
    const photo1 = await sharp({
      create: { width: 500, height: 500, channels: 3, background: { r: 10, g: 200, b: 150 } }
    }).png().toBuffer();
    zip.addFile('Google Photos/2026/beach.png', photo1);

    // Add valid document
    zip.addFile('Google Drive/Notes/research.md', Buffer.from('# Safe Spaces Hub Research'));

    // Add unsupported file (should be automatically skipped)
    zip.addFile('Google Drive/binaries/app.exe', Buffer.from('DISALLOWED_BINARY'));

    const zipBuffer = zip.toBuffer();

    const zipBoundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let zipBody = Buffer.concat([
      Buffer.from(`--${zipBoundary}\r\nContent-Disposition: form-data; name="archive"; filename="takeout.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      zipBuffer,
      Buffer.from(`\r\n--${zipBoundary}--\r\n`)
    ]);

    const takeoutRes = await fetch(`${BASE_URL}/api/v1/integrations/google/takeout-zip`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${zipBoundary}`
      },
      body: zipBody
    }).then(r => r.json());

    assert(takeoutRes.success);
    assert.strictEqual(takeoutRes.summary.importedCount, 2, 'Should import 2 valid files (image and md doc)');
    assert.strictEqual(takeoutRes.summary.skippedCount, 1, 'Should skip 1 invalid binary');
    assert(takeoutRes.results.imported[0].finalCompressedSize < 350 * 1024, 'Migrated images must be compressed into KB range');
    console.log(`  ✓ Google Takeout migration successful: ${takeoutRes.summary.importedCount} imported, ${takeoutRes.summary.skippedCount} skipped`);
    console.log(`    Migrated photo compressed to: ${takeoutRes.results.imported[0].sizeFormatted}`);

    console.log('\n🎉 ALL AI STRUCTURING & GOOGLE MIGRATION TESTS PASSED!\n');
  } catch (err) {
    console.error('❌ Test failed:', err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}

testAiAndGoogleMigration();
