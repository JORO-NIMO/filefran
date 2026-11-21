const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const app = require('../src/server');
const db = require('../src/db');
const mediaProcessor = require('../src/services/mediaProcessor');

const PORT = 4326;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let server;

// Helper to generate a valid synthetic WAV audio buffer using pure PCM bytes
function createSineWaveWav(durationSeconds = 2, sampleRate = 16000) {
  const numSamples = durationSeconds * sampleRate;
  const blockAlign = 2; // 1 channel * 16 bits / 8
  const byteRate = sampleRate * blockAlign;
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  // fmt chunk
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // Subchunk1Size (16 for PCM)
  buffer.writeUInt16LE(1, 20);  // AudioFormat (1 for PCM)
  buffer.writeUInt16LE(1, 22);  // NumChannels (1 mono)
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34); // BitsPerSample

  // data chunk
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  // 440Hz Sine wave audio samples
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sample = Math.sin(2 * Math.PI * 440 * t) * 32767;
    buffer.writeInt16LE(Math.floor(sample), 44 + (i * 2));
  }

  return buffer;
}

async function testAudioVideoPipeline() {
  console.log('🧪 Starting Audio & Video Compression, Chunking & AI Manifest Test Suite...\n');
  server = app.listen(PORT);

  try {
    // 1. Register test developer
    const devEmail = `av_dev_${Date.now()}@test.com`;
    const regRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: devEmail, password: 'Password123!' })
    }).then(r => r.json());
    const apiKey = regRes.apiKey;

    // 2. Generate and upload synthetic WAV Audio
    console.log('[Test 1] Upload synthetic audio file (WAV)');
    const syntheticWav = createSineWaveWav(3, 16000); // 3 seconds of audio
    console.log(`    Original raw WAV size: ${(syntheticWav.length / 1024).toFixed(1)} KB`);

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let audBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      syntheticWav,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const uploadRes = await fetch(`${BASE_URL}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      body: audBody
    }).then(r => r.json());

    assert(uploadRes.success, 'Audio upload should succeed');
    assert.strictEqual(uploadRes.file.category, 'audio');
    assert(uploadRes.file.chunksGenerated >= 1, 'Should have generated temporal chunks');
    console.log(`  ✓ Audio processed: compressed size ${uploadRes.file.sizeFormatted}, ${uploadRes.file.chunksGenerated} chunk(s) generated`);

    // 3. Test /api/v1/ai/media-manifest/:id
    console.log('[Test 2] Retrieve AI Media Manifest for Audio');
    const manifestRes = await fetch(`${BASE_URL}/api/v1/ai/media-manifest/${uploadRes.file.id}`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    }).then(r => r.json());

    assert(manifestRes.totalChunks >= 1);
    assert(manifestRes.chunks[0].streamUrl.includes(`/view/${uploadRes.file.id}/chunk_0`));
    assert(manifestRes.chunks[0].timeframe);
    console.log(`  ✓ AI Media Manifest verified: chunk 0 duration: ${manifestRes.chunks[0].timeframe.label}`);

    // 4. Test chunk streaming endpoint: /view/:fileId/chunk_0
    console.log('[Test 3] Stream media chunk via /view/:fileId/chunk_0');
    const chunkStreamRes = await fetch(`${BASE_URL}/view/${uploadRes.file.id}/chunk_0`);
    assert.strictEqual(chunkStreamRes.status, 200);
    const chunkBytes = await chunkStreamRes.arrayBuffer();
    assert(chunkBytes.byteLength > 0);
    console.log(`  ✓ Media chunk successfully streamed (${(chunkBytes.byteLength / 1024).toFixed(1)} KB)`);

    console.log('\n🎉 ALL AUDIO & VIDEO AI CHUNKING TESTS PASSED!\n');
  } catch (err) {
    console.error('❌ Test failed:', err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}

testAudioVideoPipeline();
