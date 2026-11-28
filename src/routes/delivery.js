const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const storage = require('../services/storage');
const creditService = require('../services/credit');
const transformService = require('../services/transform');
const security = require('../services/security');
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

function isPublicAlbumFile(fileId) {
  return Boolean(db.prepare(`
    SELECT 1 FROM album_files af
    JOIN albums a ON a.id = af.album_id
    WHERE af.file_id = ? AND a.is_public = 1
    LIMIT 1
  `).get(fileId));
}

function setDeliveryCachePolicy(res, isPublic) {
  // Public album visibility can be revoked, so keep edge/browser caching bounded.
  // Private or signed delivery must never be stored by shared caches.
  res.setHeader('Cache-Control', isPublic
    ? 'public, max-age=300, s-maxage=300'
    : 'private, no-store, max-age=0');
}

/**
 * Dynamic delivery. Access is granted only to the owner/admin, an explicitly
 * public album member, or a caller holding a valid short-lived signed URL.
 * A file ID is an identifier, never an access credential.
 */
router.get(['/:fileId', '/:fileId/:transformation'], authenticateOptional, async (req, res) => {
  try {
    const { fileId, transformation } = req.params;
    const { expires, sig } = req.query;
    const hasSignature = expires !== undefined || sig !== undefined;
    const signedAccess = hasSignature && security.verifySignedDelivery(fileId, expires, sig);

    if (hasSignature && !signedAccess) {
      return res.status(403).send('Invalid or expired signed delivery URL');
    }

    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) return res.status(404).send('File not found');

    const isOwner = Boolean(req.user && req.user.id === file.user_id);
    const isAdmin = Boolean(req.user && ['admin', 'superadmin'].includes(req.user.role));
    const isPublic = isPublicAlbumFile(fileId);

    if (!isOwner && !isAdmin && !isPublic && !signedAccess) {
      return res.status(403).send('Authentication or a valid signed delivery URL is required');
    }

    setDeliveryCachePolicy(res, isPublic && !signedAccess);
    const capCheck = creditService.checkCreditCap(file.user_id, 0);
    if (!capCheck.allowed) return res.status(402).send('Account quota exceeded or subscription inactive.');

    if (transformation && transformation.startsWith('chunk_')) {
      const chunkIndex = Number.parseInt(transformation.slice('chunk_'.length), 10);
      if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
        return res.status(400).send('Invalid media chunk index');
      }
      const chunk = db.prepare('SELECT * FROM media_chunks WHERE file_id = ? AND chunk_index = ?')
        .get(file.id, chunkIndex);
      if (!chunk) return res.status(404).send('Chunk not found');

      const chunkData = await storage.get({ key: chunk.storage_key });
      creditService.recordConsumption({
        userId: file.user_id, eventType: 'download', fileId: file.id,
        bytesDelta: chunkData.contentLength, ipAddress: req.ip, userAgent: req.headers['user-agent']
      });
      res.setHeader('Content-Type', file.mime_type);
      applySafeDeliveryHeaders(res, file.mime_type, file.sanitized_filename);
      return res.send(chunkData.buffer);
    }

    if (!transformation || transformation === 'original') {
      const fileEtag = file.etag
        ? (file.etag.startsWith('"') ? file.etag : `"${file.etag}"`)
        : `"${file.id}"`;
      res.setHeader('ETag', fileEtag);
      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && (ifNoneMatch === fileEtag || ifNoneMatch === '*' || ifNoneMatch.includes(file.id))) {
        return res.status(304).end();
      }

      const original = await storage.get({ key: file.storage_key });
      creditService.recordConsumption({
        userId: file.user_id, eventType: 'download', fileId: file.id,
        bytesDelta: original.contentLength, ipAddress: req.ip, userAgent: req.headers['user-agent']
      });
      res.setHeader('Content-Type', file.mime_type);
      applySafeDeliveryHeaders(res, file.mime_type, file.sanitized_filename);
      return res.send(original.buffer);
    }

    const transformParams = transformService.parseTransformationString(transformation);
    const transformHash = crypto.createHash('sha256')
      .update(JSON.stringify(transformParams) + file.id).digest('hex');
    const variantEtag = `"${transformHash}"`;
    res.setHeader('ETag', variantEtag);
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && (ifNoneMatch === variantEtag || ifNoneMatch === '*')) {
      return res.status(304).end();
    }

    const cachedVariant = db.prepare(
      'SELECT * FROM transformed_files WHERE original_file_id = ? AND transform_hash = ?'
    ).get(file.id, transformHash);

    if (cachedVariant) {
      const cached = await storage.get({ key: cachedVariant.storage_key });
      creditService.recordConsumption({
        userId: file.user_id, eventType: 'transform', fileId: file.id,
        bytesDelta: cachedVariant.size_bytes, ipAddress: req.ip, userAgent: req.headers['user-agent']
      });
      res.setHeader('Content-Type', cachedVariant.mime_type);
      applySafeDeliveryHeaders(res, cachedVariant.mime_type, file.sanitized_filename);
      res.setHeader('X-Cache', 'HIT');
      return res.send(cached.buffer);
    }

    const variantCountRow = db.prepare(
      'SELECT COUNT(*) as c FROM transformed_files WHERE original_file_id = ?'
    ).get(file.id);
    if (variantCountRow && variantCountRow.c >= MAX_VARIANTS_PER_FILE) {
      return res.status(429).send('Maximum unique transformation variants reached for this asset.');
    }

    const original = await storage.get({ key: file.storage_key });
    let result;
    if (file.file_category === 'image') {
      result = await transformService.transformImage(original.buffer, transformParams);
    } else if (file.file_category === 'pdf') {
      result = await transformService.processPdf(original.buffer, transformParams);
    } else {
      result = { buffer: original.buffer, mimeType: file.mime_type, size: original.contentLength };
    }

    const variantStorageKey = `variants/${file.user_id}/${file.id}_${transformHash}`;
    await storage.upload({
      key: variantStorageKey,
      buffer: result.buffer,
      mimeType: result.mimeType,
      metadata: { originalFileId: file.id, transformHash }
    });

    const variantId = `var_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO transformed_files (
        id, original_file_id, transform_hash, params_json, storage_key, mime_type, size_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      variantId, file.id, transformHash, JSON.stringify(transformParams),
      variantStorageKey, result.mimeType, result.size
    );

    creditService.recordConsumption({
      userId: file.user_id, eventType: 'transform', fileId: file.id,
      bytesDelta: result.size, ipAddress: req.ip, userAgent: req.headers['user-agent']
    });
    res.setHeader('Content-Type', result.mimeType);
    applySafeDeliveryHeaders(res, result.mimeType, file.sanitized_filename);
    res.setHeader('X-Cache', 'MISS');
    return res.send(result.buffer);
  } catch (err) {
    console.error('[Delivery Error]', err);
    return res.status(500).send('Delivery failed');
  }
});

module.exports = router;
