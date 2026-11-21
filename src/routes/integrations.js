const express = require('express');
const router = express.Router();
const multer = require('multer');
const axios = require('axios');
const db = require('../db');
const importEngine = require('../services/importEngine');
const rls = require('../services/rls');
const { authenticateAny } = require('../middleware/auth');

// Multipart upload for migration archives (up to 300MB buffer for ZIP/TAR migrations)
const uploadArchive = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 300 * 1024 * 1024 }
});

/**
 * POST /api/v1/integrations/import/url
 * Import a single file from any vendor platform:
 * Google Drive, Google Photos, Dropbox, OneDrive, Box, Cloudinary, AWS S3, or any public web URL.
 */
router.post('/import/url', authenticateAny, async (req, res) => {
  try {
    const { url, filename, albumId, authToken } = req.body;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'The "url" field is required.' });
    }

    if (albumId) {
      rls.assertAlbumOwner(albumId, req.user);
    }

    const result = await importEngine.importFromUrl({
      userId: req.user.id,
      url,
      customFilename: filename,
      albumId,
      authToken,
      ip: req.ip,
      userAgent: req.headers['user-agent']
    });

    if (!result.success) {
      return res.status(422).json({
        error: 'IMPORT_FAILED',
        reason: result.reason || 'Could not process media.',
        filename: result.filename
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Asset successfully imported and optimized from remote vendor.',
      file: result
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: 'IMPORT_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/integrations/import/batch-urls
 * Import multiple files from an array of remote URLs
 */
router.post('/import/batch-urls', authenticateAny, async (req, res) => {
  try {
    const { items = [], albumId } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Provide an array of items with { url, filename }.' });
    }

    if (albumId) {
      rls.assertAlbumOwner(albumId, req.user);
    }

    const results = {
      imported: [],
      skipped: []
    };

    for (const item of items) {
      try {
        const itemUrl = typeof item === 'string' ? item : item.url;
        const itemFilename = typeof item === 'object' ? item.filename : null;
        const itemAlbumId = typeof item === 'object' ? (item.albumId || albumId) : albumId;

        const resItem = await importEngine.importFromUrl({
          userId: req.user.id,
          url: itemUrl,
          customFilename: itemFilename,
          albumId: itemAlbumId,
          ip: req.ip,
          userAgent: req.headers['user-agent']
        });

        if (resItem.success) {
          results.imported.push(resItem);
        } else {
          results.skipped.push({ url: itemUrl, reason: resItem.reason });
        }
      } catch (err) {
        results.skipped.push({ url: typeof item === 'string' ? item : item.url, reason: err.message });
      }
    }

    return res.json({
      success: true,
      summary: {
        total: items.length,
        importedCount: results.imported.length,
        skippedCount: results.skipped.length
      },
      results
    });
  } catch (err) {
    return res.status(500).json({ error: 'BATCH_IMPORT_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/integrations/import/drive
 * Direct Google Drive file importer (accepts fileId or shared URL)
 */
router.post('/import/drive', authenticateAny, async (req, res) => {
  try {
    const { fileId, url, filename, albumId, googleAccessToken } = req.body;
    let targetUrl = url;

    if (!targetUrl && fileId) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(fileId))) {
        return res.status(400).json({ error: 'BAD_REQUEST', message: 'Invalid Google Drive fileId format.' });
      }
      targetUrl = `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`;
    }

    if (!targetUrl) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Either "fileId" or "url" must be provided.' });
    }

    if (albumId) {
      rls.assertAlbumOwner(albumId, req.user);
    }

    const result = await importEngine.importFromUrl({
      userId: req.user.id,
      url: targetUrl,
      customFilename: filename,
      albumId,
      authToken: googleAccessToken,
      ip: req.ip,
      userAgent: req.headers['user-agent']
    });

    if (!result.success) {
      return res.status(422).json({ error: 'DRIVE_IMPORT_FAILED', reason: result.reason });
    }

    return res.status(201).json({
      success: true,
      message: 'Google Drive asset successfully imported and optimized.',
      file: result
    });
  } catch (err) {
    return res.status(500).json({ error: 'DRIVE_IMPORT_ERROR', message: err.message });
  }
});

/**
 * POST /api/v1/integrations/google/list-files
 * List files from user's Google Drive directly using their OAuth access token.
 * Completely immune to Google Picker Developer Key restrictions and iframe issues.
 */
router.post('/google/list-files', authenticateAny, async (req, res) => {
  try {
    const { accessToken, type = 'drive', pageToken } = req.body;
    if (!accessToken) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Missing Google OAuth accessToken.' });
    }

    let query = 'trashed = false';
    if (type === 'photos') {
      query += " and (mimeType contains 'image/' or mimeType contains 'video/')";
    }

    const driveUrl = new URL('https://www.googleapis.com/drive/v3/files');
    driveUrl.searchParams.set('q', query);
    driveUrl.searchParams.set('pageSize', '60');
    driveUrl.searchParams.set('fields', 'nextPageToken, files(id, name, mimeType, thumbnailLink, iconLink, size, modifiedTime)');
    driveUrl.searchParams.set('orderBy', 'modifiedTime desc');
    if (pageToken) {
      driveUrl.searchParams.set('pageToken', pageToken);
    }

    const response = await axios.get(driveUrl.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      timeout: 15000
    });

    return res.json({
      success: true,
      files: response.data.files || [],
      nextPageToken: response.data.nextPageToken || null
    });
  } catch (err) {
    console.error('Error in /google/list-files:', err.message, err.response && err.response.data);
    const errMsg = err.response && err.response.data && err.response.data.error
      ? (err.response.data.error.message || JSON.stringify(err.response.data.error))
      : err.message;
    return res.status(500).json({ error: 'GOOGLE_DRIVE_LIST_FAILED', message: errMsg });
  }
});

/**
 * POST /api/v1/integrations/google/picker-import
 * Import items selected directly from Google Picker (Drive files and Google Photos)
 */
router.post('/google/picker-import', authenticateAny, async (req, res) => {
  try {
    const { items = [], accessToken, albumId } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'No items selected from Google.' });
    }

    if (albumId) {
      rls.assertAlbumOwner(albumId, req.user);
    }

    const results = {
      imported: [],
      failed: []
    };

    const queue = [...items];
    const concurrency = Math.min(3, queue.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        try {
          let fetchUrl = item.url || item.downloadUrl;
          if (!fetchUrl && item.id) {
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(item.id))) {
              results.failed.push({ item, reason: 'Invalid Google Drive file ID.' });
              continue;
            }
            fetchUrl = `https://www.googleapis.com/drive/v3/files/${item.id}?alt=media`;
          }

          if (!fetchUrl) {
            results.failed.push({ item, reason: 'Missing file download target.' });
            continue;
          }

          const resItem = await importEngine.importFromUrl({
            userId: req.user.id,
            url: fetchUrl,
            customFilename: item.name || item.filename,
            albumId,
            authToken: accessToken,
            ip: req.ip,
            userAgent: req.headers['user-agent']
          });

          if (resItem.success) {
            results.imported.push(resItem);
          } else {
            results.failed.push({ item, reason: resItem.reason });
          }
        } catch (e) {
          results.failed.push({ item, reason: e.message });
        }
      }
    });

    await Promise.all(workers);

    return res.json({
      success: true,
      message: `Successfully imported ${results.imported.length} asset(s) directly from Google!`,
      summary: {
        total: items.length,
        importedCount: results.imported.length,
        failedCount: results.failed.length
      },
      results
    });
  } catch (err) {
    return res.status(500).json({ error: 'GOOGLE_PICKER_IMPORT_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/integrations/import/archive
 * Universal multi-vendor archive unpacker & migration engine:
 * Supports Google Takeout, Dropbox exports, Apple iCloud Photos exports, WordPress media exports, Nextcloud, etc.
 */
router.post('/import/archive', authenticateAny, uploadArchive.single('archive'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'No ZIP archive uploaded in "archive" field.' });
    }

    const albumId = req.body.albumId;
    if (albumId) {
      rls.assertAlbumOwner(albumId, req.user);
    }

    const results = await importEngine.importFromArchive({
      userId: req.user.id,
      zipBuffer: req.file.buffer,
      albumId,
      ip: req.ip,
      userAgent: req.headers['user-agent']
    });

    return res.status(201).json({
      success: true,
      summary: {
        totalArchivedEntries: results.totalEntries,
        importedCount: results.imported.length,
        skippedCount: results.skipped.length
      },
      results
    });
  } catch (err) {
    console.error('[Archive Migration Error]', err);
    return res.status(500).json({ error: 'ARCHIVE_MIGRATION_FAILED', message: err.message });
  }
});

// Ensure migration_jobs table exists in SQLite for fault-tolerant persistence
db.exec(`
  CREATE TABLE IF NOT EXISTS migration_jobs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    total_found INTEGER DEFAULT 0,
    processed_count INTEGER DEFAULT 0,
    imported_count INTEGER DEFAULT 0,
    skipped_count INTEGER DEFAULT 0,
    failed_count INTEGER DEFAULT 0,
    bytes_ingested INTEGER DEFAULT 0,
    current_file TEXT,
    error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_migration_jobs_user ON migration_jobs(user_id, status);
`);

// In-memory cache of active and recent migration jobs
const migrationJobs = new Map();

function saveMigrationJob(job) {
  try {
    db.prepare(`
      INSERT INTO migration_jobs (
        id, user_id, source, status, total_found, processed_count,
        imported_count, skipped_count, failed_count, bytes_ingested,
        current_file, error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        total_found = excluded.total_found,
        processed_count = excluded.processed_count,
        imported_count = excluded.imported_count,
        skipped_count = excluded.skipped_count,
        failed_count = excluded.failed_count,
        bytes_ingested = excluded.bytes_ingested,
        current_file = excluded.current_file,
        error = excluded.error,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      job.id, job.userId, job.source, job.status, job.totalFound || 0, job.processedCount || 0,
      job.importedCount || 0, job.skippedCount || 0, job.failedCount || 0, job.bytesIngested || 0,
      (job.currentFile || '').substring(0, 200), job.error || null
    );
  } catch (e) {
    console.warn('[Migration Job Save Warning]', e.message);
  }
}

/**
 * Background worker to discover all files with pagination and stream them directly into FileFran
 * Uses sequential processing and memory ceiling guards to ensure rock-solid stability on 2GB RAM instances.
 */
async function runGoogleMigration({ job, accessToken, userId, albumId, ip, userAgent }) {
  try {
    let query = 'trashed = false';
    if (job.source === 'photos') {
      query += " and (mimeType contains 'image/' or mimeType contains 'video/')";
    } else {
      query += " and mimeType != 'application/vnd.google-apps.folder'";
    }

    job.status = 'discovering';
    job.currentFile = 'Discovering assets from Google with pagination...';
    saveMigrationJob(job);

    const discoveredFiles = [];
    let pageToken = null;
    let pageCount = 0;

    do {
      if (job.status === 'cancelled') return;

      const driveUrl = new URL('https://www.googleapis.com/drive/v3/files');
      driveUrl.searchParams.set('q', query);
      driveUrl.searchParams.set('pageSize', '100');
      driveUrl.searchParams.set('fields', 'nextPageToken, files(id, name, mimeType, size, modifiedTime)');
      if (pageToken) driveUrl.searchParams.set('pageToken', pageToken);

      const resp = await axios.get(driveUrl.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 25000
      });

      const pageFiles = resp.data.files || [];
      discoveredFiles.push(...pageFiles);
      job.totalFound = discoveredFiles.length;
      pageCount++;
      job.currentFile = `Discovered ${discoveredFiles.length} files across ${pageCount} page(s)...`;
      saveMigrationJob(job);
      pageToken = resp.data.nextPageToken || null;
    } while (pageToken);

    if (job.status === 'cancelled') return;

    if (discoveredFiles.length === 0) {
      job.status = 'completed';
      job.currentFile = 'No files found matching the criteria in Google account.';
      job.endTime = Date.now();
      saveMigrationJob(job);
      return;
    }

    job.status = 'running';
    job.totalFound = discoveredFiles.length;
    saveMigrationJob(job);

    // Sequential processing to guarantee zero RAM spikes on 2GB RAM instances
    for (const file of discoveredFiles) {
      if (job.status === 'cancelled') break;

      job.currentFile = file.name;
      const fileSize = parseInt(file.size || '0', 10);

      try {
        // Guard 1: Skip files exceeding 40MB in cloud streaming to protect RAM
        if (fileSize > 40 * 1024 * 1024) {
          console.log(`[Google Migration] Skipping ${file.name} (${(fileSize / (1024 * 1024)).toFixed(1)} MB) - exceeds 40MB cloud stream ceiling.`);
          job.skippedCount++;
          job.processedCount++;
          saveMigrationJob(job);
          continue;
        }

        // Guard 2: Skip non-exportable Google Apps (shortcuts, forms, sites, maps, jam)
        if (file.mimeType && (
          file.mimeType.includes('shortcut') ||
          file.mimeType.includes('form') ||
          file.mimeType.includes('site') ||
          file.mimeType.includes('map') ||
          file.mimeType.includes('folder') ||
          file.mimeType.includes('jam')
        )) {
          job.skippedCount++;
          job.processedCount++;
          saveMigrationJob(job);
          continue;
        }

        // Deduplication: skip if user already has an identical filename & size
        if (fileSize > 0) {
          const existing = db.prepare('SELECT id FROM files WHERE user_id = ? AND original_filename = ? AND size_bytes = ?').get(userId, file.name, fileSize);
          if (existing) {
            job.skippedCount++;
            job.processedCount++;
            saveMigrationJob(job);
            continue;
          }
        }

        let fetchUrl;
        let customFilename = file.name;

        // Convert native Google Docs / Sheets / Presentations to standard PDF
        if (file.mimeType === 'application/vnd.google-apps.document' || 
            file.mimeType === 'application/vnd.google-apps.spreadsheet' ||
            file.mimeType === 'application/vnd.google-apps.presentation') {
          fetchUrl = `https://www.googleapis.com/drive/v3/files/${file.id}/export?mimeType=application/pdf`;
          if (!customFilename.toLowerCase().endsWith('.pdf')) customFilename += '.pdf';
        } else {
          fetchUrl = `https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`;
        }

        const resItem = await importEngine.importFromUrl({
          userId,
          url: fetchUrl,
          customFilename,
          albumId,
          authToken: accessToken,
          ip,
          userAgent
        });

        if (resItem.success) {
          job.importedCount++;
          job.bytesIngested += (resItem.finalSize || 0);
        } else {
          job.failedCount++;
        }
      } catch (fileErr) {
        console.warn(`[Google Migration Error] Failed to import ${file.name}:`, fileErr.message);
        if (fileErr.response?.status === 401 || (fileErr.message && fileErr.message.includes('401'))) {
          job.status = 'failed';
          job.error = 'Google authorization token expired. Please click "Start Full Cloud Migration" to grant fresh access and continue.';
          job.currentFile = 'Google authorization session expired.';
          saveMigrationJob(job);
          break;
        }
        job.failedCount++;
      } finally {
        job.processedCount++;
        saveMigrationJob(job);
      }

      // Small pause to yield event loop and allow garbage collection
      await new Promise(r => setTimeout(r, 60));
    }

    if (job.status !== 'cancelled') {
      job.status = 'completed';
      job.currentFile = `Migration completed! Imported ${job.importedCount} assets, skipped ${job.skippedCount} duplicates.`;
      job.endTime = Date.now();
      saveMigrationJob(job);
    }
  } catch (err) {
    console.error('[Google Migration Fatal]', err);
    job.status = 'failed';
    job.error = err.message;
    job.endTime = Date.now();
    saveMigrationJob(job);
  }
}

/**
 * POST /api/v1/integrations/google/migrate-all
 * Initiate a full recursive background migration of user's Google Drive or Google Photos
 */
router.post('/google/migrate-all', authenticateAny, async (req, res) => {
  try {
    const { accessToken, source = 'drive', albumId } = req.body;
    if (!accessToken) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Missing Google OAuth accessToken.' });
    }

    if (albumId) {
      rls.assertAlbumOwner(albumId, req.user);
    }

    // Check if user already has an active migration job in SQLite or memory
    const existingDbJob = db.prepare(`
      SELECT * FROM migration_jobs 
      WHERE user_id = ? AND status IN ('discovering', 'running') 
      ORDER BY created_at DESC LIMIT 1
    `).get(req.user.id);

    if (existingDbJob) {
      return res.json({
        success: true,
        jobId: existingDbJob.id,
        alreadyRunning: true,
        message: 'A Google migration is already actively in progress for your account.',
        job: existingDbJob
      });
    }

    const jobId = `mig_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const job = {
      id: jobId,
      userId: req.user.id,
      source: source === 'photos' ? 'photos' : 'drive',
      status: 'discovering',
      totalFound: 0,
      processedCount: 0,
      importedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      bytesIngested: 0,
      currentFile: 'Starting Google discovery...',
      startTime: Date.now(),
      endTime: null,
      error: null
    };

    migrationJobs.set(jobId, job);
    saveMigrationJob(job);

    // Launch worker asynchronously in the background
    setImmediate(() => {
      runGoogleMigration({
        job,
        accessToken,
        userId: req.user.id,
        albumId,
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });
    });

    return res.json({
      success: true,
      jobId,
      message: `Full ${source === 'photos' ? 'Google Photos' : 'Google Drive'} migration started!`,
      job
    });
  } catch (err) {
    return res.status(500).json({ error: 'MIGRATION_START_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/integrations/google/migration-status/:jobId
 * Poll the live progress of an ongoing or completed migration
 */
router.get('/google/migration-status/:jobId', authenticateAny, (req, res) => {
  const { jobId } = req.params;
  let job = migrationJobs.get(jobId);

  // Fallback to SQLite persistent database
  if (!job) {
    const dbJob = db.prepare('SELECT * FROM migration_jobs WHERE id = ? AND user_id = ?').get(jobId, req.user.id);
    if (dbJob) {
      job = {
        id: dbJob.id,
        userId: dbJob.user_id,
        source: dbJob.source,
        status: dbJob.status,
        totalFound: dbJob.total_found,
        processedCount: dbJob.processed_count,
        importedCount: dbJob.imported_count,
        skippedCount: dbJob.skipped_count,
        failedCount: dbJob.failed_count,
        bytesIngested: dbJob.bytes_ingested,
        currentFile: dbJob.current_file,
        error: dbJob.error
      };
      migrationJobs.set(jobId, job);
    }
  }

  if (!job || job.userId !== req.user.id) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Migration job not found.' });
  }

  const percent = job.totalFound > 0 ? Math.min(100, Math.round((job.processedCount / job.totalFound) * 100)) : 0;
  const mbIngested = (job.bytesIngested / (1024 * 1024)).toFixed(2);

  return res.json({
    success: true,
    job: {
      ...job,
      percent,
      mbIngested
    }
  });
});

/**
 * GET /api/v1/integrations/google/active-migration
 * Retrieve any currently running migration for the signed-in user
 */
router.get('/google/active-migration', authenticateAny, (req, res) => {
  // Check memory first
  for (const [, job] of migrationJobs.entries()) {
    if (job.userId === req.user.id && (job.status === 'discovering' || job.status === 'running')) {
      const percent = job.totalFound > 0 ? Math.min(100, Math.round((job.processedCount / job.totalFound) * 100)) : 0;
      return res.json({
        hasActive: true,
        job: {
          ...job,
          percent,
          mbIngested: (job.bytesIngested / (1024 * 1024)).toFixed(2)
        }
      });
    }
  }

  // Check SQLite database
  const dbJob = db.prepare(`
    SELECT * FROM migration_jobs 
    WHERE user_id = ? AND status IN ('discovering', 'running') 
    ORDER BY created_at DESC LIMIT 1
  `).get(req.user.id);

  if (dbJob) {
    const percent = dbJob.total_found > 0 ? Math.min(100, Math.round((dbJob.processed_count / dbJob.total_found) * 100)) : 0;
    return res.json({
      hasActive: true,
      job: {
        id: dbJob.id,
        userId: dbJob.user_id,
        source: dbJob.source,
        status: dbJob.status,
        totalFound: dbJob.total_found,
        processedCount: dbJob.processed_count,
        importedCount: dbJob.imported_count,
        skippedCount: dbJob.skipped_count,
        failedCount: dbJob.failed_count,
        bytesIngested: dbJob.bytes_ingested,
        currentFile: dbJob.current_file,
        error: dbJob.error,
        percent,
        mbIngested: (dbJob.bytes_ingested / (1024 * 1024)).toFixed(2)
      }
    });
  }

  return res.json({ hasActive: false });
});

/**
 * POST /api/v1/integrations/google/migration-cancel/:jobId
 * Gracefully halt an ongoing migration
 */
router.post('/google/migration-cancel/:jobId', authenticateAny, (req, res) => {
  const { jobId } = req.params;
  let job = migrationJobs.get(jobId);

  if (!job) {
    const dbJob = db.prepare('SELECT * FROM migration_jobs WHERE id = ? AND user_id = ?').get(jobId, req.user.id);
    if (dbJob) {
      job = {
        id: dbJob.id,
        userId: dbJob.user_id,
        source: dbJob.source,
        status: dbJob.status,
        totalFound: dbJob.total_found,
        processedCount: dbJob.processed_count,
        importedCount: dbJob.imported_count,
        skippedCount: dbJob.skipped_count,
        failedCount: dbJob.failed_count,
        bytesIngested: dbJob.bytes_ingested,
        currentFile: dbJob.current_file
      };
    }
  }

  if (!job || job.userId !== req.user.id) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Migration job not found.' });
  }

  job.status = 'cancelled';
  job.currentFile = 'Migration cancelled by user.';
  job.endTime = Date.now();
  saveMigrationJob(job);

  return res.json({
    success: true,
    message: 'Migration has been successfully cancelled.',
    job
  });
});

/* ---------------- Backwards compatibility aliases ---------------- */

router.post('/google/takeout-zip', authenticateAny, uploadArchive.single('archive'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'BAD_REQUEST', message: 'No archive provided.' });
  const results = await importEngine.importFromArchive({
    userId: req.user.id,
    zipBuffer: req.file.buffer,
    ip: req.ip,
    userAgent: req.headers['user-agent']
  });
  return res.status(201).json({
    success: true,
    summary: {
      totalProcessed: results.totalEntries,
      importedCount: results.imported.length,
      skippedCount: results.skipped.length
    },
    results
  });
});

router.post('/google/sync-urls', authenticateAny, async (req, res) => {
  const { items = [] } = req.body;
  const results = { imported: [], skipped: [] };
  for (const item of items) {
    try {
      const resItem = await importEngine.importFromUrl({
        userId: req.user.id,
        url: item.url,
        customFilename: item.filename,
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });
      if (resItem.success) results.imported.push(resItem);
      else results.skipped.push({ filename: item.filename, reason: resItem.reason });
    } catch (e) {
      results.skipped.push({ filename: item.filename, reason: e.message });
    }
  }
  return res.json({
    success: true,
    summary: {
      total: items.length,
      importedCount: results.imported.length,
      skippedCount: results.skipped.length
    },
    results
  });
});

module.exports = router;