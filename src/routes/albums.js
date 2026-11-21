const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const rls = require('../services/rls');
const config = require('../config');
const aiDatasetEvaluator = require('../services/aiDatasetEvaluator');
const { authenticateAny } = require('../middleware/auth');

/**
 * GET /api/v1/albums/public/:shareToken
 * Public album view (accessible without login if album is public or token is valid)
 */
router.get('/public/:shareToken', (req, res) => {
  const { shareToken } = req.params;
  const album = db.prepare(`
    SELECT id, title, description, is_public, share_token, created_at, updated_at
    FROM albums
    WHERE share_token = ? AND is_public = 1
  `).get(shareToken);

  if (!album) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Album not found.' });
  }

  const files = db.prepare(`
    SELECT f.id, f.original_filename, f.sanitized_filename, f.file_category,
           f.mime_type, f.size_bytes, f.public_url, f.width, f.height, af.position, af.added_at
    FROM album_files af
    JOIN files f ON f.id = af.file_id
    WHERE af.album_id = ?
    ORDER BY af.position ASC, af.added_at DESC
  `).all(album.id);

  return res.json({
    album: {
      ...album,
      is_public: Boolean(album.is_public),
      filesCount: files.length,
      files
    }
  });
});

/**
 * All remaining album endpoints require authentication (JWT or API Key)
 */
router.use(authenticateAny);

/**
 * GET /api/v1/albums
 * List all albums owned by the authenticated tenant
 */
router.get('/', (req, res) => {
  const userId = req.user.id;
  const albums = db.prepare(`
    SELECT
      a.id,
      a.title,
      a.description,
      a.cover_file_id,
      a.is_public,
      a.share_token,
      a.created_at,
      a.updated_at,
      COUNT(af.file_id) as files_count,
      COALESCE(SUM(f.size_bytes), 0) as total_bytes,
      f_cover.public_url as cover_url
    FROM albums a
    LEFT JOIN album_files af ON af.album_id = a.id
    LEFT JOIN files f ON f.id = af.file_id
    LEFT JOIN files f_cover ON f_cover.id = a.cover_file_id
    WHERE a.user_id = ?
    GROUP BY a.id
    ORDER BY a.updated_at DESC
  `).all(userId);

  const formatted = albums.map(alb => ({
    ...alb,
    is_public: Boolean(alb.is_public),
    shareUrl: `${config.appUrl}/album/${alb.share_token}`,
    totalFormatted: alb.total_bytes < 1024 * 1024
      ? `${(alb.total_bytes / 1024).toFixed(1)} KB`
      : `${(alb.total_bytes / (1024 * 1024)).toFixed(2)} MB`
  }));

  return res.json({ albums: formatted });
});

/**
 * POST /api/v1/albums
 * Create a new album
 */
router.post('/', (req, res) => {
  try {
    const { title, description = '', isPublic = false, coverFileId, fileIds = [] } = req.body;
    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Album title is required.' });
    }

    const userId = req.user.id;
    const albumId = `alb_${crypto.randomBytes(10).toString('hex')}`;
    const shareToken = crypto.randomBytes(12).toString('hex');

    // Strict RLS: Verify that fileIds and coverFileId belong strictly to this user
    if (fileIds.length > 0) {
      rls.assertAllFilesOwnedByUser(fileIds, userId);
    }
    if (coverFileId) {
      rls.assertFileOwner(coverFileId, req.user);
    }

    const finalCover = coverFileId || (fileIds.length > 0 ? fileIds[0] : null);

    const createTransaction = db.transaction(() => {
      db.prepare(`
        INSERT INTO albums (id, user_id, title, description, cover_file_id, is_public, share_token)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(albumId, userId, title.trim(), description.trim(), finalCover, isPublic ? 1 : 0, shareToken);

      if (fileIds.length > 0) {
        const insertStmt = db.prepare(`
          INSERT OR IGNORE INTO album_files (id, album_id, file_id, position)
          VALUES (?, ?, ?, ?)
        `);
        fileIds.forEach((fId, idx) => {
          const afId = `af_${crypto.randomBytes(8).toString('hex')}`;
          insertStmt.run(afId, albumId, fId, idx);
        });
      }
    });

    createTransaction();

    return res.status(201).json({
      success: true,
      message: 'Album created successfully.',
      album: {
        id: albumId,
        title: title.trim(),
        description: description.trim(),
        isPublic: Boolean(isPublic),
        shareToken,
        shareUrl: `${config.appUrl}/album/${shareToken}`,
        filesCount: fileIds.length
      }
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'CREATE_ALBUM_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/albums/:albumId
 * Retrieve album details and files
 */
router.get('/:albumId', (req, res) => {
  const album = rls.getAlbum(req.params.albumId, req.user, { allowPublic: true });
  if (!album) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Album not found or access denied.' });
  }

  const files = db.prepare(`
    SELECT
      f.id, f.original_filename, f.sanitized_filename, f.file_category,
      f.mime_type, f.size_bytes, f.public_url, f.width, f.height,
      af.position, af.added_at
    FROM album_files af
    JOIN files f ON f.id = af.file_id
    WHERE af.album_id = ?
    ORDER BY af.position ASC, af.added_at DESC
  `).all(album.id);

  return res.json({
    album: {
      ...album,
      is_public: Boolean(album.is_public),
      shareUrl: `${config.appUrl}/album/${album.share_token}`,
      filesCount: files.length,
      files
    }
  });
});

/**
 * PATCH /api/v1/albums/:albumId
 * Update album metadata, visibility, and cover
 */
router.patch('/:albumId', (req, res) => {
  try {
    const album = rls.assertAlbumOwner(req.params.albumId, req.user);
    const { title, description, isPublic, coverFileId } = req.body;

    const updates = [];
    const params = [];

    if (typeof title === 'string' && title.trim()) {
      updates.push('title = ?');
      params.push(title.trim());
    }
    if (typeof description === 'string') {
      updates.push('description = ?');
      params.push(description.trim());
    }
    if (typeof isPublic !== 'undefined') {
      updates.push('is_public = ?');
      params.push(isPublic ? 1 : 0);
    }
    if (coverFileId !== undefined) {
      if (coverFileId) {
        rls.assertFileOwner(coverFileId, req.user);
      }
      updates.push('cover_file_id = ?');
      params.push(coverFileId || null);
    }

    if (updates.length === 0) {
      return res.json({ success: true, message: 'No changes provided.', album });
    }

    updates.push('updated_at = CURRENT_TIMESTAMP');
    params.push(album.id);

    db.prepare(`UPDATE albums SET ${updates.join(', ')} WHERE id = ?`).run(...params);

    return res.json({
      success: true,
      message: 'Album updated successfully.'
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'UPDATE_ALBUM_FAILED', message: err.message });
  }
});

/**
 * DELETE /api/v1/albums/:albumId
 * Delete album container (leaves original files intact in storage)
 */
router.delete('/:albumId', (req, res) => {
  try {
    const album = rls.assertAlbumOwner(req.params.albumId, req.user);
    db.prepare('DELETE FROM albums WHERE id = ?').run(album.id);
    return res.json({
      success: true,
      message: 'Album deleted successfully. Your media files remain safely stored.'
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'DELETE_ALBUM_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/albums/:albumId/evaluation
 * Owner benchmark evaluation of an album for AI model training valuation
 */
router.get('/:albumId/evaluation', (req, res) => {
  try {
    const album = rls.assertAlbumOwner(req.params.albumId, req.user);
    const evaluation = aiDatasetEvaluator.evaluateAlbum(album.id);
    return res.json({ success: true, evaluation });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'EVALUATION_FAILED', message: err.message });
  }
});

/**
 * PATCH /api/v1/albums/:albumId/monetization
 * Creator controls: opt in/out of AI model training data licensing, set price and terms
 */
router.patch('/:albumId/monetization', (req, res) => {
  try {
    const album = rls.assertAlbumOwner(req.params.albumId, req.user);
    const { enabled, priceUsd, sampleCount, licenseTerms, tags } = req.body;

    const evaluation = aiDatasetEvaluator.evaluateAlbum(album.id);
    const isEnabled = enabled ? 1 : 0;
    const finalPrice = typeof priceUsd === 'number' && priceUsd >= 0
      ? priceUsd
      : evaluation.suggestedPriceUsd;

    db.prepare(`
      UPDATE albums
      SET ai_monetization_enabled = ?,
          ai_price_usd = ?,
          ai_sample_preview_count = ?,
          ai_license_terms = ?,
          ai_dataset_tags = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      isEnabled,
      finalPrice,
      typeof sampleCount === 'number' ? sampleCount : 3,
      licenseTerms || 'Commercial AI Training & Model Weights License (Governed under Ugandan Law)',
      Array.isArray(tags) ? tags.join(', ') : (tags || ''),
      album.id
    );

    return res.json({
      success: true,
      message: isEnabled
        ? 'Album successfully listed on the AI Training Dataset Marketplace! AI developers can now evaluate, purchase, and train on this dataset.'
        : 'Album withdrawn from AI marketplace. Dataset remains 100% private to your workspace.',
      albumId: album.id,
      aiMonetizationEnabled: isEnabled === 1,
      priceUsd: finalPrice,
      evaluation
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'MONETIZATION_UPDATE_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/albums/:albumId/files
 * Add file(s) to an album
 */
router.post('/:albumId/files', (req, res) => {
  try {
    const album = rls.assertAlbumOwner(req.params.albumId, req.user);
    const { fileIds = [] } = req.body;

    if (!Array.isArray(fileIds) || fileIds.length === 0) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Provide an array of fileIds to add.' });
    }

    // Strict RLS: Verify that all files belong to user
    rls.assertAllFilesOwnedByUser(fileIds, req.user.id);

    const maxPosRow = db.prepare('SELECT COALESCE(MAX(position), 0) as max_pos FROM album_files WHERE album_id = ?').get(album.id);
    let startPos = maxPosRow ? maxPosRow.max_pos + 1 : 0;

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO album_files (id, album_id, file_id, position)
      VALUES (?, ?, ?, ?)
    `);

    let addedCount = 0;
    const addTx = db.transaction(() => {
      fileIds.forEach((fId, idx) => {
        const afId = `af_${crypto.randomBytes(8).toString('hex')}`;
        const res = insertStmt.run(afId, album.id, fId, startPos + idx);
        if (res.changes > 0) addedCount++;
      });

      // If album had no cover, set the first added file as cover
      db.prepare(`
        UPDATE albums SET cover_file_id = ? WHERE id = ? AND cover_file_id IS NULL
      `).run(fileIds[0], album.id);

      db.prepare('UPDATE albums SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(album.id);
    });

    addTx();

    return res.status(201).json({
      success: true,
      message: `Added ${addedCount} file(s) to album.`,
      addedCount
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'ADD_FILES_FAILED', message: err.message });
  }
});

/**
 * DELETE /api/v1/albums/:albumId/files/:fileId
 * Remove a file from an album
 */
router.delete('/:albumId/files/:fileId', (req, res) => {
  try {
    const album = rls.assertAlbumOwner(req.params.albumId, req.user);
    const { fileId } = req.params;

    const resDelete = db.prepare('DELETE FROM album_files WHERE album_id = ? AND file_id = ?').run(album.id, fileId);

    // If removed file was the cover, reassign to next available file
    if (album.cover_file_id === fileId) {
      const nextFile = db.prepare('SELECT file_id FROM album_files WHERE album_id = ? LIMIT 1').get(album.id);
      db.prepare('UPDATE albums SET cover_file_id = ? WHERE id = ?').run(nextFile ? nextFile.file_id : null, album.id);
    }

    db.prepare('UPDATE albums SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(album.id);

    return res.json({
      success: true,
      message: 'File removed from album.',
      removed: resDelete.changes > 0
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'REMOVE_FILE_FAILED', message: err.message });
  }
});

module.exports = router;