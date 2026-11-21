const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const storage = require('../services/storage');
const creditService = require('../services/credit');
const transformService = require('../services/transform');
const security = require('../services/security');
const rls = require('../services/rls');
const { authenticateOptional } = require('../middleware/auth');

const MAX_VARIANTS_PER_FILE = 25;

function applySafeDeliveryHeaders(res, mimeType, filename = 'asset') {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (mimeType === 'image/svg+xml') {
    const safeName = String(filename || 'image.svg').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }
}

/**
 * Universal dynamic delivery endpoint
 * Supports Cloudinary-like transformation syntax:
 *
 * Direct:
 * GET /view/:fileId
 *
 * Transformed:
 * GET /view/:fileId/:transformation
 * e.g.:
 * GET /view/file_123/w_600,h_400,c_fill,q_85,f_webp
 * GET /view/file_123/w_300,blur_3,e_grayscale
 * GET /view/file_456/p_1 (PDF page 1 extract)
 */
router.get(['/:fileId', '/:fileId/:transformation'], authenticateOptional, async (req, res) => {
  try {
    const { fileId, transformation } = req.params;
    const { expires, sig } = req.query;

    if ((expires !== undefined || sig !== undefined) && !security.verifySignedDelivery(fileId, expires, sig)) {
      return res.status(403).send('Invalid or expired signed delivery URL');
    }

    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) {
      return res.status(404).send('File not found');
    }

    const capCheck = creditService.checkCreditCap(file.user_id, 0);
    if (!capCheck.allowed) {
      return res.status(402).send('Account quota exceeded or subscription inactive.');
    }

    // Handle chunk delivery e.g. /view/:fileId/chunk_0
    if (transformation && transformation.startsWith('chunk_')) {
      const chunkIndex = parseInt(transformation.replace('chunk_', ''), 10);
      const chunk = db.prepare('SELECT * FROM media_chunks WHERE file_id = ? AND chunk_index = ?').get(file.id, chunkIndex);
      if (!chunk) {
        return res.status(404).send('Chunk not found');
      }

      const chunkData = await storage.get({ key: chunk.storage_key });
      creditService.recordConsumption({
        userId: file.user_id,
        eventType: 'download',
        fileId: file.id,
        bytesDelta: chunkData.contentLength,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      });

      res.setHeader('Content-Type', file.mime_type);
      applySafeDeliveryHeaders(res, file.mime_type, file.sanitized_filename);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.send(chunkData.buffer);
    }

    // 1. If no transformation requested, stream original
    if (!transformation || transformation === 'original') {
      const fileEtag = file.etag ? (file.etag.startsWith('"') ? file.etag : `"${file.etag}"`) : `"${file.id}"`;
      res.setHeader('ETag', fileEtag);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

      // Conditional GET: return 304 Not Modified without storage read
      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && (ifNoneMatch === fileEtag || ifNoneMatch === '*' || ifNoneMatch.includes(file.id))) {
        return res.status(304).end();
      }

      const original = await storage.get({ key: file.storage_key });

      // Track egress bandwidth
      creditService.recordConsumption({
        userId: file.user_id,
        eventType: 'download',
        fileId: file.id,
        bytesDelta: original.contentLength,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      });

      res.setHeader('Content-Type', file.mime_type);
      applySafeDeliveryHeaders(res, file.mime_type, file.sanitized_filename);
      return res.send(original.buffer);
    }

    // 2. Transformed request
    const transformParams = transformService.parseTransformationString(transformation);
    const transformHash = crypto.createHash('md5').update(JSON.stringify(transformParams) + file.id).digest('hex');
    const variantEtag = `"${transformHash}"`;
    res.setHeader('ETag', variantEtag);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    // Conditional GET: return 304 Not Modified for cached transformed variants
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && (ifNoneMatch === variantEtag || ifNoneMatch === '*')) {
      return res.status(304).end();
    }

    // Check if transformed variant was already generated and cached in S3/storage
    const cachedVariant = db.prepare('SELECT * FROM transformed_files WHERE original_file_id = ? AND transform_hash = ?').get(file.id, transformHash);

    if (cachedVariant) {
      const cached = await storage.get({ key: cachedVariant.storage_key });

      creditService.recordConsumption({
        userId: file.user_id,
        eventType: 'transform',
        fileId: file.id,
        bytesDelta: cachedVariant.size_bytes,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      });

      res.setHeader('Content-Type', cachedVariant.mime_type);
      applySafeDeliveryHeaders(res, cachedVariant.mime_type, file.sanitized_filename);
      res.setHeader('X-Cache', 'HIT');
      return res.send(cached.buffer);
    }

    // 3. Anti-DDoS Cache-Busting Guard: cap maximum unique generated variants per original file
    const variantCountRow = db.prepare('SELECT COUNT(*) as c FROM transformed_files WHERE original_file_id = ?').get(file.id);
    if (variantCountRow && variantCountRow.c >= MAX_VARIANTS_PER_FILE) {
      return res.status(429).send('Maximum unique transformation variants reached for this asset.');
    }

    // 4. Generate transformation on-the-fly
    const original = await storage.get({ key: file.storage_key });
    let result;

    if (file.file_category === 'image') {
      result = await transformService.transformImage(original.buffer, transformParams);
    } else if (file.file_category === 'pdf') {
      result = await transformService.processPdf(original.buffer, transformParams);
    } else {
      // Document files (e.g. docx, xlsx, txt) don't undergo pixel transformations, return original
      result = {
        buffer: original.buffer,
        mimeType: file.mime_type,
        size: original.contentLength
      };
    }

    // 4. Cache variant to S3
    const variantStorageKey = `variants/${file.user_id}/${file.id}_${transformHash}`;
    await storage.upload({
      key: variantStorageKey,
      buffer: result.buffer,
      mimeType: result.mimeType,
      metadata: {
        originalFileId: file.id,
        transformHash
      }
    });

    // Save variant record in DB
    const variantId = `var_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO transformed_files (
        id, original_file_id, transform_hash, params_json, storage_key, mime_type, size_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      variantId,
      file.id,
      transformHash,
      JSON.stringify(transformParams),
      variantStorageKey,
      result.mimeType,
      result.size
    );

    // Egress bandwidth consumption
    creditService.recordConsumption({
      userId: file.user_id,
      eventType: 'transform',
      fileId: file.id,
      bytesDelta: result.size,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.setHeader('Content-Type', result.mimeType);
    applySafeDeliveryHeaders(res, result.mimeType, file.sanitized_filename);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('ETag', variantEtag);
    res.setHeader('X-Cache', 'MISS');
    return res.send(result.buffer);

  } catch (err) {
    console.error('[Delivery Error]', err);
    return res.status(500).send(`Delivery error: ${err.message}`);
  }
});

module.exports = router;
