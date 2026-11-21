const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const storage = require('../services/storage');
const creditService = require('../services/credit');
const transformService = require('../services/transform');
const aiExtractor = require('../services/aiExtractor');
const mediaProcessor = require('../services/mediaProcessor');
const rls = require('../services/rls');
const { authenticateApiKey, authenticateAny } = require('../middleware/auth');

// Multer memory storage supporting up to 25MB for audio/video media (compressed to KB/sub-MB) and 5MB for images/docs
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxMediaUploadSizeBytes || (25 * 1024 * 1024),
  },
  fileFilter: (req, file, cb) => {
    const mimeType = file.mimetype.toLowerCase();
    const isImage = config.allowedMimes.images.includes(mimeType);
    const isPdf = config.allowedMimes.pdf.includes(mimeType);
    const isDoc = config.allowedMimes.docs.includes(mimeType);
    const isAudio = config.allowedMimes.audio?.includes(mimeType);
    const isVideo = config.allowedMimes.video?.includes(mimeType);

    if (isImage || isPdf || isDoc || isAudio || isVideo) {
      return cb(null, true);
    }
    cb(new Error(`Invalid file type (${file.mimetype}). FileFran strictly accepts images, PDFs, documents, audio, and video.`));
  }
});

function detectCategory(mimeType) {
  if (config.allowedMimes.images.includes(mimeType)) return 'image';
  if (config.allowedMimes.pdf.includes(mimeType)) return 'pdf';
  if (config.allowedMimes.audio?.includes(mimeType)) return 'audio';
  if (config.allowedMimes.video?.includes(mimeType)) return 'video';
  return 'doc';
}

/**
 * POST /api/v1/files/upload
 * Primary upload endpoint for developers and applications
 */
router.post('/upload', authenticateAny, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({
            error: 'FILE_TOO_LARGE',
            message: 'File size exceeds maximum allowable upload limit (5MB for images/docs, 25MB for audio/video).'
          });
        }
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(400).json({ error: 'INVALID_FILE', message: err.message });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'No file provided in the "file" field.' });
    }

    // Require verified email address for upload operations
    const isSuperAdminEmail = config.superAdmins.map(e => e.toLowerCase()).includes((req.user.email || '').toLowerCase());
    if (!isSuperAdminEmail && req.user.isConfirmed !== true) {
      return res.status(403).json({
        error: 'EMAIL_NOT_CONFIRMED',
        message: 'Your email address must be confirmed before uploading media. Please enter the 6-digit verification code sent to your email or request a code via /api/v1/auth/send-upload-code.'
      });
    }

    const file = req.file;
    const userId = req.user.id;
    const fileCategory = detectCategory(file.mimetype);

    // Strict upload limit: images and docs must be < 5MB; media allows up to 25MB before heavy compression
    if (['image', 'pdf', 'doc'].includes(fileCategory) && file.size >= config.maxUploadSizeBytes) {
      return res.status(400).json({
        error: 'FILE_TOO_LARGE',
        message: `File size (${(file.size / (1024 * 1024)).toFixed(2)} MB) exceeds strict maximum allowance of 5 MB.`
      });
    }

    let finalBuffer = file.buffer;
    let finalMimeType = file.mimetype;
    let extension = path.extname(file.originalname).toLowerCase() || `.${file.mimetype.split('/')[1]}`;
    let width = null;
    let height = null;
    let pagesCount = null;
    let durationSeconds = null;
    let compressionDetails = null;
    let mediaChunksList = [];

    // 1. Process & Compress based on category
    if (fileCategory === 'image') {
      try {
        const compressRes = await transformService.compressToKilobytes(
          file.buffer,
          file.mimetype,
          config.maxTargetImageCompressedBytes
        );
        finalBuffer = compressRes.buffer;
        finalMimeType = compressRes.mimeType;
        extension = compressRes.extension;
        width = compressRes.width;
        height = compressRes.height;
        compressionDetails = {
          originalSizeBytes: file.size,
          compressedSizeBytes: finalBuffer.length,
          compressedSizeFormatted: `${(finalBuffer.length / 1024).toFixed(1)} KB`,
          reductionPercent: compressRes.compressionRatio ? `${compressRes.compressionRatio}%` : 'N/A'
        };
      } catch (compErr) {
        console.warn('Image auto-compression fallback to original:', compErr.message);
      }
    } else if (fileCategory === 'pdf') {
      try {
        const { PDFDocument } = require('pdf-lib');
        const pdfDoc = await PDFDocument.load(file.buffer);
        pagesCount = pdfDoc.getPageCount();
      } catch (e) {
        console.warn('Could not inspect PDF metadata:', e.message);
      }
    } else if (fileCategory === 'audio') {
      try {
        const audioRes = await mediaProcessor.processAudio(file.buffer, file.originalname);
        finalBuffer = audioRes.masterBuffer;
        finalMimeType = audioRes.mimeType;
        extension = audioRes.extension;
        durationSeconds = audioRes.durationSeconds;
        mediaChunksList = audioRes.chunks;
        compressionDetails = {
          originalSizeBytes: file.size,
          compressedSizeBytes: finalBuffer.length,
          compressedSizeFormatted: `${(finalBuffer.length / 1024).toFixed(1)} KB`,
          reductionPercent: `${audioRes.reductionPercent}%`
        };
      } catch (aErr) {
        console.warn('Audio processing fallback:', aErr.message);
      }
    } else if (fileCategory === 'video') {
      try {
        const videoRes = await mediaProcessor.processVideo(file.buffer, file.originalname);
        finalBuffer = videoRes.masterBuffer;
        finalMimeType = videoRes.mimeType;
        extension = videoRes.extension;
        durationSeconds = videoRes.durationSeconds;
        width = videoRes.width;
        height = videoRes.height;
        mediaChunksList = videoRes.chunks;
        compressionDetails = {
          originalSizeBytes: file.size,
          compressedSizeBytes: finalBuffer.length,
          compressedSizeFormatted: `${(finalBuffer.length / (1024 * 1024)).toFixed(2)} MB`,
          reductionPercent: `${videoRes.reductionPercent}%`
        };
      } catch (vErr) {
        console.warn('Video processing fallback:', vErr.message);
      }
    }

    const finalSize = finalBuffer.length;

    // 1. Check capped credit limit (1 GB = 1 Credit) & subscription validity against final compressed size
    const capCheck = creditService.checkCreditCap(userId, finalSize);
    if (!capCheck.allowed) {
      return res.status(402).json({
        error: capCheck.code,
        message: capCheck.message,
        whopCheckoutUrl: config.whop.checkoutUrl,
        currentUsage: capCheck.usage
      });
    }

    const sanitizedOriginal = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileId = `file_${crypto.randomBytes(12).toString('hex')}`;
    const storageKey = `uploads/${userId}/${fileCategory}/${fileId}${extension}`;

    // 2. Upload to AWS S3 / Storage Service
    const storageResult = await storage.upload({
      key: storageKey,
      buffer: finalBuffer,
      mimeType: finalMimeType,
      metadata: {
        userId,
        originalName: sanitizedOriginal,
        fileId
      }
    });

    const publicUrl = `${config.appUrl}/view/${fileId}`;

    // 3. Extract AI & vision structuring features
    let aiMetadata = null;
    try {
      aiMetadata = await aiExtractor.extractFeatures(finalBuffer, finalMimeType, fileCategory);
    } catch (aiErr) {
      console.warn('AI feature extraction non-fatal warning:', aiErr.message);
    }

    // 4. Save metadata to Database
    db.prepare(`
      INSERT INTO files (
        id, user_id, original_filename, sanitized_filename, file_category,
        mime_type, extension, size_bytes, storage_key, public_url,
        etag, width, height, pages_count, duration_seconds, source_integration, ai_metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'direct', ?)
    `).run(
      fileId,
      userId,
      file.originalname,
      sanitizedOriginal,
      fileCategory,
      finalMimeType,
      extension,
      finalSize,
      storageKey,
      publicUrl,
      storageResult.etag,
      width,
      height,
      pagesCount,
      durationSeconds,
      aiMetadata ? JSON.stringify(aiMetadata) : null
    );

    // 5. Store AI temporal media chunks if audio/video
    let uploadedChunksCount = 0;
    if (mediaChunksList && mediaChunksList.length > 0) {
      for (const chk of mediaChunksList) {
        const chunkStorageKey = `chunks/${userId}/${fileId}/chk_${chk.index}_${chk.startSeconds}-${chk.endSeconds}${extension}`;
        await storage.upload({
          key: chunkStorageKey,
          buffer: chk.buffer,
          mimeType: chk.mimeType,
          metadata: { fileId, chunkIndex: chk.index }
        });

        const chunkId = `chk_${crypto.randomBytes(8).toString('hex')}`;
        db.prepare(`
          INSERT INTO media_chunks (
            id, file_id, chunk_index, start_seconds, end_seconds, duration_seconds, storage_key, size_bytes, ai_features_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          chunkId,
          fileId,
          chk.index,
          chk.startSeconds,
          chk.endSeconds,
          chk.durationSeconds,
          chunkStorageKey,
          chk.sizeBytes,
          JSON.stringify({ aiContext: chk.aiContext })
        );
        uploadedChunksCount++;
      }
    }

    // 4. Atomically track consumption using final compressed size
    const updatedUsage = creditService.recordConsumption({
      userId,
      eventType: 'upload',
      fileId,
      bytesDelta: finalSize,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    return res.status(201).json({
      success: true,
      file: {
        id: fileId,
        filename: sanitizedOriginal,
        category: fileCategory,
        mimeType: finalMimeType,
        sizeBytes: finalSize,
        sizeFormatted: finalSize < 1024 * 1024 ? `${(finalSize / 1024).toFixed(1)} KB` : `${(finalSize / (1024 * 1024)).toFixed(2)} MB`,
        width,
        height,
        pagesCount,
        durationSeconds,
        chunksGenerated: uploadedChunksCount,
        compression: compressionDetails,
        aiFeatures: aiMetadata,
        url: publicUrl,
        downloadUrl: `${config.appUrl}/api/v1/files/${fileId}/download`,
        storageType: storageResult.storageType
      },
      quota: {
        creditsRemaining: updatedUsage.creditsRemaining,
        bytesRemaining: updatedUsage.bytesRemaining,
        usagePercent: updatedUsage.usagePercent
      }
    });

  } catch (err) {
    console.error('[Upload Error]', err);
    return res.status(500).json({ error: 'UPLOAD_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/files
 * List user files with pagination, search, category, and album filtering
 */
router.get('/', authenticateAny, (req, res) => {
  const userId = req.user.id;
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const isAll = req.query.limit === 'all';
  const limit = isAll ? 5000 : Math.min(500, Math.max(1, parseInt(req.query.limit || '50', 10)));
  const offset = isAll ? 0 : (page - 1) * limit;
  const category = req.query.category;
  const search = req.query.search ? req.query.search.trim() : null;
  const albumId = req.query.album_id;

  let whereClause = 'WHERE user_id = ?';
  const params = [userId];

  if (category && ['image', 'pdf', 'doc', 'audio', 'video'].includes(category)) {
    whereClause += ' AND file_category = ?';
    params.push(category);
  }

  if (search) {
    whereClause += ' AND (original_filename LIKE ? OR sanitized_filename LIKE ?)';
    params.push(`%${search}%`, `%${search}%`);
  }

  if (albumId) {
    whereClause += ' AND id IN (SELECT file_id FROM album_files WHERE album_id = ?)';
    params.push(albumId);
  }

  // Count total matches efficiently
  const countRow = db.prepare(`SELECT COUNT(*) as count FROM files ${whereClause}`).get(...params);
  const totalCount = countRow ? countRow.count : 0;

  // Optimize payload: exclude multi-kilobyte ai_metadata_json unless explicitly requested
  const selectColumns = (req.query.include_ai === 'true')
    ? '*'
    : 'id, user_id, original_filename, sanitized_filename, file_category, mime_type, extension, size_bytes, storage_key, public_url, etag, width, height, pages_count, duration_seconds, source_integration, created_at, updated_at';

  const files = db.prepare(`SELECT ${selectColumns} FROM files ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return res.json({
    files,
    pagination: {
      page: isAll ? 1 : page,
      limit: isAll ? totalCount : limit,
      totalCount,
      totalPages: isAll ? 1 : Math.ceil(totalCount / limit)
    }
  });
});

/**
 * GET /api/v1/files/duplicates
 * Automatically detect duplicate files by content hash (etag) and filename/size
 */
router.get('/duplicates', authenticateAny, (req, res) => {
  const userId = req.user.id;

  // Single O(N) batched query with album join instead of N+1 per-group queries
  const allFiles = db.prepare(`
    SELECT f.id, f.user_id, f.original_filename, f.sanitized_filename, f.file_category,
           f.mime_type, f.size_bytes, f.public_url, f.etag, f.created_at,
           GROUP_CONCAT(a.title, ', ') as album_names
    FROM files f
    LEFT JOIN album_files af ON af.file_id = f.id
    LEFT JOIN albums a ON a.id = af.album_id
    WHERE f.user_id = ?
    GROUP BY f.id
    ORDER BY f.created_at ASC
  `).all(userId);

  const etagMap = new Map();
  const nameSizeMap = new Map();

  for (const file of allFiles) {
    if (file.etag && file.etag !== '') {
      let arr = etagMap.get(file.etag);
      if (!arr) { arr = []; etagMap.set(file.etag, arr); }
      arr.push(file);
    } else {
      const key = `${file.original_filename}\0${file.size_bytes}`;
      let arr = nameSizeMap.get(key);
      if (!arr) { arr = []; nameSizeMap.set(key, arr); }
      arr.push(file);
    }
  }

  const duplicateGroups = [];
  let totalWastedBytes = 0;
  let totalDuplicateFiles = 0;

  for (const [etag, files] of etagMap.entries()) {
    if (files.length < 2) continue;
    const wastedBytes = (files.length - 1) * (files[0].size_bytes || 0);
    totalWastedBytes += wastedBytes;
    totalDuplicateFiles += (files.length - 1);
    duplicateGroups.push({
      type: 'exact_hash',
      matchKey: etag,
      fileCount: files.length,
      wastedBytes,
      wastedMb: (wastedBytes / (1024 * 1024)).toFixed(2),
      files
    });
  }

  for (const [, files] of nameSizeMap.entries()) {
    if (files.length < 2) continue;
    const wastedBytes = (files.length - 1) * (files[0].size_bytes || 0);
    totalWastedBytes += wastedBytes;
    totalDuplicateFiles += (files.length - 1);
    duplicateGroups.push({
      type: 'name_and_size',
      matchKey: `${files[0].original_filename} (${files[0].size_bytes} bytes)`,
      fileCount: files.length,
      wastedBytes,
      wastedMb: (wastedBytes / (1024 * 1024)).toFixed(2),
      files
    });
  }

  duplicateGroups.sort((a, b) => b.wastedBytes - a.wastedBytes);

  return res.json({
    success: true,
    summary: {
      groupCount: duplicateGroups.length,
      totalDuplicateFiles,
      totalWastedBytes,
      totalWastedMb: (totalWastedBytes / (1024 * 1024)).toFixed(2)
    },
    duplicateGroups
  });
});

/**
 * POST /api/v1/files/duplicates/cleanup
 * Batch delete identified duplicates, freeing up storage and cleaning albums
 */
router.post('/duplicates/cleanup', authenticateAny, async (req, res) => {
  try {
    const userId = req.user.id;
    const { fileIds = [] } = req.body;
    if (!Array.isArray(fileIds) || fileIds.length === 0) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'No file IDs provided for duplicate cleanup.' });
    }

    let deletedCount = 0;
    let freedBytes = 0;

    for (const id of fileIds) {
      const file = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, userId);
      if (!file) continue;

      try {
        await storage.delete({ key: file.storage_key });
      } catch (e) {
        console.warn(`[Cleanup] Storage delete error for ${file.storage_key}:`, e.message);
      }

      db.prepare('DELETE FROM media_chunks WHERE file_id = ?').run(id);
      db.prepare('DELETE FROM album_files WHERE file_id = ?').run(id);
      db.prepare('DELETE FROM files WHERE id = ?').run(id);
      creditService.recordConsumption({
        userId,
        eventType: 'delete',
        fileId: id,
        bytesDelta: file.size_bytes,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      });

      deletedCount++;
      freedBytes += file.size_bytes;
    }

    return res.json({
      success: true,
      message: `Successfully cleaned up ${deletedCount} duplicate file(s) and reclaimed ${(freedBytes / (1024 * 1024)).toFixed(2)} MB of storage!`,
      deletedCount,
      freedBytes
    });
  } catch (err) {
    return res.status(500).json({ error: 'DUPLICATE_CLEANUP_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/files/:id
 * Retrieve file metadata with strict Row-Level Security (RLS)
 */
router.get('/:id', authenticateAny, (req, res) => {
  const file = rls.getFile(req.params.id, req.user, { allowPublicAlbum: true });
  if (!file) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'File not found or access denied.' });
  }
  return res.json({ file });
});

/**
 * DELETE /api/v1/files/:id
 * Delete a file and free active storage capacity (Strict RLS: owner only)
 */
router.delete('/:id', authenticateAny, async (req, res) => {
  try {
    const file = rls.assertFileOwner(req.params.id, req.user);

    // 1. Delete from S3/Storage
    await storage.delete({ key: file.storage_key });

    // 2. Delete transformed variants and media chunks from storage
    const transforms = db.prepare('SELECT storage_key FROM transformed_files WHERE original_file_id = ?').all(file.id);
    for (const t of transforms) {
      await storage.delete({ key: t.storage_key });
    }
    db.prepare('DELETE FROM transformed_files WHERE original_file_id = ?').run(file.id);

    const chunks = db.prepare('SELECT storage_key FROM media_chunks WHERE file_id = ?').all(file.id);
    for (const c of chunks) {
      try {
        await storage.delete({ key: c.storage_key });
      } catch (e) {}
    }
    db.prepare('DELETE FROM media_chunks WHERE file_id = ?').run(file.id);

    // 3. Delete file record from DB (album_files cascades automatically)
    db.prepare('DELETE FROM files WHERE id = ?').run(file.id);

    // 4. Update consumption: Decrements stored bytes
    const updatedUsage = creditService.recordConsumption({
      userId: req.user.id,
      eventType: 'delete',
      fileId: file.id,
      bytesDelta: file.size_bytes
    });

    return res.json({
      success: true,
      message: 'File successfully deleted from S3 and database.',
      quota: {
        creditsRemaining: updatedUsage.creditsRemaining,
        bytesRemaining: updatedUsage.bytesRemaining,
        bytesStored: updatedUsage.bytesStored
      }
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'DELETE_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/files/:id/download
 * Download file binary with egress tracking and Row-Level Security (RLS) enforcement
 */
router.get('/:id/download', authenticateAny, async (req, res) => {
  try {
    const file = rls.getFile(req.params.id, req.user, { allowPublicAlbum: true });
    if (!file) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'File not found or access denied.' });
    }

    const capCheck = creditService.checkCreditCap(file.user_id, file.size_bytes);
    if (!capCheck.allowed) {
      return res.status(402).json({ error: capCheck.code, message: capCheck.message });
    }

    // Track egress consumption against owner account
    creditService.recordConsumption({
      userId: file.user_id,
      eventType: 'download',
      fileId: file.id,
      bytesDelta: file.size_bytes,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    const fileData = await storage.get({ key: file.storage_key });

    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${file.sanitized_filename}"`);
    res.setHeader('Content-Length', fileData.contentLength);
    return res.send(fileData.buffer);
  } catch (err) {
    return res.status(500).json({ error: 'DOWNLOAD_FAILED', message: err.message });
  }
});

module.exports = router;
