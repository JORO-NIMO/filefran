const assert = require('assert');
const app = require('../src/server');
const db = require('../src/db');
const creditService = require('../src/services/credit');
const { PDFDocument } = require('pdf-lib');

const PORT = 4322;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let server;

async function runEdgeCases() {
  console.log('🧪 Starting Edge Case & File Restrictions Tests...\n');
  server = app.listen(PORT);

  try {
    // 1. Create developer
    const devRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `edge_${Date.now()}@test.com`, password: 'Password123!' })
    }).then(r => r.json());
    const apiKey = devRes.apiKey;

    // 2. Reject disallowed file type (e.g. video / audio / executable)
    console.log('[Edge Test 1] Reject disallowed file types (e.g. video/mp4)');
    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    const fakeMp4 = Buffer.from('FAKE_VIDEO_STREAM');
    let mp4Body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
      fakeMp4,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const mp4UploadRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      body: mp4Body
    });
    assert.strictEqual(mp4UploadRes.status, 500); // Multer rejected with error
    console.log('  ✓ Correctly rejected non-supported media type');

    // 3. Upload Document (e.g. markdown / text / docx)
    console.log('[Edge Test 2] Upload valid Document (.md / text/markdown)');
    const docBuffer = Buffer.from('# Safe Spaces AI Hub Research Document\nDetailed analysis.');
    const docBoundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let docBody = Buffer.concat([
      Buffer.from(`--${docBoundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.md"\r\nContent-Type: text/markdown\r\n\r\n`),
      docBuffer,
      Buffer.from(`\r\n--${docBoundary}--\r\n`)
    ]);

    const docUploadRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${docBoundary}`
      },
      body: docBody
    }).then(r => r.json());
    assert(docUploadRes.success);
    assert.strictEqual(docUploadRes.file.category, 'doc');
    console.log('  ✓ Document correctly classified and uploaded');

    // 4. Upload PDF and test page extraction
    console.log('[Edge Test 3] Upload valid multi-page PDF & extract page');
    const pdfDoc = await PDFDocument.create();
    pdfDoc.addPage([200, 200]);
    pdfDoc.addPage([200, 200]);
    const pdfBytes = await pdfDoc.save();
    const pdfBuffer = Buffer.from(pdfBytes);

    const pdfBoundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let pdfBody = Buffer.concat([
      Buffer.from(`--${pdfBoundary}\r\nContent-Disposition: form-data; name="file"; filename="doc.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      pdfBuffer,
      Buffer.from(`\r\n--${pdfBoundary}--\r\n`)
    ]);

    const pdfUploadRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${pdfBoundary}`
      },
      body: pdfBody
    }).then(r => r.json());
    assert(pdfUploadRes.success);
    assert.strictEqual(pdfUploadRes.file.category, 'pdf');
    assert.strictEqual(pdfUploadRes.file.pagesCount, 2);

    // Test PDF page extraction delivery
    const page1Res = await fetch(`${BASE_URL}/view/${pdfUploadRes.file.id}/p_1`);
    assert.strictEqual(page1Res.status, 200);
    assert.strictEqual(page1Res.headers.get('content-type'), 'application/pdf');
    console.log('  ✓ PDF upload & page extraction verified');

    // 5. Capping Enforcement (Set usage to over limit and verify rejection)
    console.log('[Edge Test 4] Capping algorithm enforcement when limit is exceeded');
    db.prepare(`
      UPDATE accounts
      SET bytes_consumed_total = 2000000000, -- 2 GB
          credits_allocated = 1.0, -- only 1 GB
          auto_allowed = 0
      WHERE user_id = ?
    `).run(devRes.user.id);

    const overLimitRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${docBoundary}`
      },
      body: docBody
    });
    assert.strictEqual(overLimitRes.status, 402, 'Should reject with 402 Payment Required');
    const overLimitData = await overLimitRes.json();
    assert.strictEqual(overLimitData.error, 'CREDIT_LIMIT_EXCEEDED');
    assert(overLimitData.whopCheckoutUrl, 'Should provide Whop checkout link');
    console.log('  ✓ Capped 1GB quota algorithm strictly blocked upload and linked to Whop');

    console.log('\n🎉 ALL EDGE CASES & RESTRICTION TESTS PASSED!\n');
  } catch (err) {
    console.error('❌ Edge test error:', err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}

runEdgeCases();
