const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const mime = require('mime-types');
const AdmZip = require('adm-zip');

const config = require('../config');
const db = require('../db');
const storage = require('./storage');
const creditService = require('./credit');
const transformService = require('./transform');
const aiExtractor = require('./aiExtractor');
const mediaProcessor = require('./mediaProcessor');
const security = require('./security');

function detectCategory(mimeType) {
  if (config.allowedMimes.images.includes(mimeType)) return 'image';
  if (config.allowedMimes.pdf.includes(mimeType)) return 'pdf';
  if (config.allowedMimes.audio?.includes(mimeType)) return 'audio';
  if (config.allowedMimes.video?.includes(mimeType)) return 'video';
  if (config.allowedMimes.docs.includes(mimeType)) return 'doc';
  return null;
}

/**
 * Smart URL normalizer: transforms vendor sharing links into direct stream URLs
 */
function normalizeVendorUrl(rawUrl) {
  let urlStr = rawUrl.trim();
  let provider = 'generic';

  // Google Drive shared file link
  // e.g. https://drive.google.com/file/d/1A2B3C4D/view?usp=sharing
  // or https://drive.google.com/open?id=1A2B3C4D
  const gdriveMatch1 = urlStr.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
  const gdriveMatch2 = urlStr.match(/drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/);
  const gdriveMatch3 = urlStr.match(/drive\.google\.com\/uc\?.*id=([a-zA-Z0-9_-]+)/);
  const gdriveId = gdriveMatch1 ? gdriveMatch1[1] : (gdriveMatch2 ? gdriveMatch2[1] : (gdriveMatch3 ? gdriveMatch3[1] : null));

  if (gdriveId) {
    return {
      provider: 'google_drive',
      fileId: gdriveId,
      url: `https://drive.google.com/uc?export=download&id=${gdriveId}&confirm=t`
    };
  }

  // Google Photos direct / lh3 or sharing shortlink
  if (urlStr.includes('googleusercontent.com') || urlStr.includes('photos.google.com') || urlStr.includes('photos.app.goo.gl')) {
    provider = 'google_photos';
    return { provider, url: urlStr };
  }

  // Dropbox shared link
  // e.g. https://www.dropbox.com/s/xyz/photo.jpg?dl=0
  if (urlStr.includes('dropbox.com')) {
    provider = 'dropbox';
    let directUrl = urlStr
      .replace('www.dropbox.com', 'dl.dropboxusercontent.com')
      .replace(/[?&]dl=[01]/, '');
    directUrl += (directUrl.includes('?') ? '&' : '?') + 'raw=1';
    return { provider, url: directUrl };
  }

  // Microsoft OneDrive shared link
  if (urlStr.includes('onedrive.live.com') || urlStr.includes('1drv.ms') || urlStr.includes('sharepoint.com')) {
    provider = 'onedrive';
    let directUrl = urlStr;
    if (!directUrl.includes('download=1')) {
      directUrl += (directUrl.includes('?') ? '&' : '?') + 'download=1';
    }
    return { provider, url: directUrl };
  }

  // Box shared link
  if (urlStr.includes('box.com/s/')) {
    provider = 'box';
    let directUrl = urlStr.replace('/s/', '/shared/static/') + (urlStr.includes('?') ? '&' : '?') + 'download=1';
    return { provider, url: directUrl };
  }

  // Cloudinary direct asset CDN
  if (urlStr.includes('cloudinary.com')) {
    provider = 'cloudinary';
    return { provider, url: urlStr };
  }

  // AWS S3 / Compatible Object Storage
  if (urlStr.includes('.amazonaws.com') || urlStr.includes('.digitaloceanspaces.com') || urlStr.includes('.cloudflarestorage.com') || urlStr.includes('.wasabisys.com')) {
    provider = 's3_compatible';
    return { provider, url: urlStr };
  }

  return { provider, url: urlStr };
}

const MAX_IMPORT_BYTES = 45 * 1024 * 1024;

async function safeHttpGet(rawUrl, { headers = {}, timeout = 45000, maxRedirects = 5 } = {}) {
  let currentUrl = rawUrl;
  let currentHeaders = { ...headers };
  const initialOrigin = new URL(rawUrl).origin;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = await security.assertSafeImportUrl(currentUrl);
    // Never leak auth tokens across origins on redirect
    if (parsed.origin !== initialOrigin) {
      delete currentHeaders['Authorization'];
      delete currentHeaders['authorization'];
    }

    const res = await axios.get(currentUrl, {
      responseType: 'arraybuffer',
      timeout,
      maxRedirects: 0,
      maxContentLength: MAX_IMPORT_BYTES,
      maxBodyLength: MAX_IMPORT_BYTES,
      headers: currentHeaders,
      validateStatus: status => status >= 200 && status < 400
    });

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      currentUrl = new URL(res.headers.location, currentUrl).toString();
      continue;
    }
    return res;
  }

  throw new Error('Too many redirects while fetching remote media.');
}

/**
 * Downloads a remote file stream with SSRF-safe redirect handling and Google large-file scan bypass
 */
async function fetchRemoteBuffer(targetUrl, options = {}) {
  const { headers = {}, timeout = 45000, maxRedirects = 5 } = options;

  const response = await safeHttpGet(targetUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FileFran-Migration-Engine/2.0',
      ...headers
    },
    timeout,
    maxRedirects
  });

  let buffer = Buffer.from(response.data);
  let contentType = response.headers['content-type'] || 'application/octet-stream';

  // Check if Google Drive returned an HTML "Large file warning" confirmation page
  if (contentType.includes('text/html') && targetUrl.includes('drive.google.com')) {
    const htmlText = buffer.toString('utf-8');
    const confirmMatch = htmlText.match(/confirm=([a-zA-Z0-9_-]+)/) || htmlText.match(/id="uc-download-link"[^>]*href="([^"]+)"/);
    if (confirmMatch) {
      let retryUrl = confirmMatch[1].startsWith('http')
        ? confirmMatch[1].replace(/&amp;/g, '&')
        : `${targetUrl}&confirm=${confirmMatch[1]}`;

      const retryRes = await safeHttpGet(retryUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 FileFran-Migration-Engine/2.0',
          Cookie: response.headers['set-cookie'] ? response.headers['set-cookie'].join('; ') : ''
        },
        timeout,
        maxRedirects
      });
      buffer = Buffer.from(retryRes.data);
      contentType = retryRes.headers['content-type'] || contentType;
    }
  }

  // Check if Google Photos returned an HTML sharing page
  if (contentType.includes('text/html') && (targetUrl.includes('photos.google.com') || targetUrl.includes('photos.app.goo.gl') || targetUrl.includes('googleusercontent.com'))) {
    const htmlText = buffer.toString('utf-8');
    const ogImageMatch = htmlText.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i) 
      || htmlText.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:image["']/i);
    if (ogImageMatch) {
      let photoUrl = ogImageMatch[1].replace(/&amp;/g, '&');
      if (photoUrl.includes('googleusercontent.com')) {
        photoUrl = photoUrl.split('=')[0] + '=d';
      }
      const photoRes = await safeHttpGet(photoUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 FileFran-Migration-Engine/2.0' },
        timeout,
        maxRedirects
      });
      buffer = Buffer.from(photoRes.data);
      contentType = photoRes.headers['content-type'] || 'image/jpeg';
    }
  }

  // Extract filename from Content-Disposition header if available
  let headerFilename = null;
  const disposition = response.headers['content-disposition'];
  if (disposition) {
    const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
    if (match) headerFilename = decodeURIComponent(match[1]);
  }

  return { buffer, contentType, headerFilename, status: response.status };
}

/**
 * Process and store an imported file into FileFran storage and DB with full optimization
 */
async function processAndStoreFile({
  userId,
  originalFilename,
  buffer,
  mimeType,
  sourceIntegration = 'direct',
  albumId = null,
  ip = '127.0.0.1',
  userAgent = 'ImportEngine'
}) {
  const category = detectCategory(mimeType);
  if (!category) {
    return {
      success: false,
      skipped: true,
      filename: originalFilename,
      reason: `Disallowed media format (${mimeType}). FileFran accepts images, PDFs, documents, audio, and video.`
    };
  }

  // Upload limits: images/docs strictly < 5MB; media allows up to 25MB before heavy compression
  const maxLimit = ['audio', 'video'].includes(category)
    ? (config.maxMediaUploadSizeBytes || 25 * 1024 * 1024)
    : config.maxUploadSizeBytes;

  if (buffer.length > maxLimit) {
    return {
      success: false,
      skipped: true,
      filename: originalFilename,
      reason: `File size (${(buffer.length / (1024*1024)).toFixed(2)} MB) exceeds allowed limit of ${(maxLimit / (1024*1024)).toFixed(0)} MB.`
    };
  }

  let finalBuffer = buffer;
  let finalMimeType = mimeType;
  let extension = path.extname(originalFilename).toLowerCase() || `.${mimeType.split('/')[1] || 'bin'}`;
  let width = null;
  let height = null;
  let pagesCount = null;
  let durationSeconds = null;
  let compressionRatio = null;
  let mediaChunksList = [];

  // 1. Optimize images down to KB range
  if (category === 'image') {
    try {
      const comp = await transformService.compressToKilobytes(buffer, mimeType, config.maxTargetImageCompressedBytes);
      finalBuffer = comp.buffer;
      finalMimeType = comp.mimeType;
      extension = comp.extension;
      width = comp.width;
      height = comp.height;
      compressionRatio = comp.compressionRatio;
    } catch (e) {
      console.warn('[Import Engine] Image auto-compression fallback:', e.message);
    }
  }

  // 2. Transcode & chunk Audio / Video
  if (['audio', 'video'].includes(category)) {
    try {
      const processedMedia = await mediaProcessor.processMedia(buffer, mimeType, category, originalFilename);
      const mb = processedMedia && (processedMedia.compressedBuffer || processedMedia.masterBuffer);
      if (mb) {
        finalBuffer = mb;
        finalMimeType = processedMedia.mimeType || finalMimeType;
        extension = processedMedia.extension || extension;
        durationSeconds = processedMedia.durationSeconds || null;
        mediaChunksList = processedMedia.chunks || [];
      }
    } catch (e) {
      console.warn('[Import Engine] Media compression fallback:', e.message);
    }
  }

  if (!finalBuffer) {
    finalBuffer = buffer;
  }

  const finalSize = finalBuffer.length;

  // 3. Check user credit capping allowance
  const capCheck = creditService.checkCreditCap(userId, finalSize);
  if (!capCheck.allowed) {
    return {
      success: false,
      skipped: true,
      filename: originalFilename,
      reason: 'Credit allowance exceeded or subscription expired.'
    };
  }

  const sanitizedOriginal = (originalFilename || `imported_${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const fileId = `file_${crypto.randomBytes(12).toString('hex')}`;
  const storageKey = `uploads/${userId}/${category}/${fileId}${extension}`;

  // 4. Upload primary asset to S3 / local storage fallback
  const storageResult = await storage.upload({
    key: storageKey,
    buffer: finalBuffer,
    mimeType: finalMimeType,
    metadata: { userId, originalName: sanitizedOriginal, fileId, sourceIntegration }
  });

  // 5. Extract AI features
  let aiMetadata = null;
  try {
    aiMetadata = await aiExtractor.extractFeatures(finalBuffer, finalMimeType, category);
  } catch (e) {}

  const publicUrl = `${config.appUrl}/view/${fileId}`;

  // 6. Insert into files table
  db.prepare(`
    INSERT INTO files (
      id, user_id, original_filename, sanitized_filename, file_category,
      mime_type, extension, size_bytes, storage_key, public_url,
      etag, width, height, pages_count, duration_seconds, source_integration, ai_metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    fileId,
    userId,
    originalFilename,
    sanitizedOriginal,
    category,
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
    sourceIntegration,
    aiMetadata ? JSON.stringify(aiMetadata) : null
  );

  // 7. Store media chunks if applicable
  if (mediaChunksList.length > 0) {
    for (const chk of mediaChunksList) {
      const chunkStorageKey = `chunks/${userId}/${fileId}/chunk_${chk.index}${chk.extension || extension}`;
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
    }
  }

  // 8. If an albumId was provided, associate with the album
  if (albumId) {
    try {
      const album = db.prepare('SELECT id FROM albums WHERE id = ? AND user_id = ?').get(albumId, userId);
      if (album) {
        const afId = `af_${crypto.randomBytes(8).toString('hex')}`;
        db.prepare(`
          INSERT OR IGNORE INTO album_files (id, album_id, file_id) VALUES (?, ?, ?)
        `).run(afId, albumId, fileId);

        // If album has no cover, set this file as cover
        db.prepare(`
          UPDATE albums SET cover_file_id = ? WHERE id = ? AND cover_file_id IS NULL
        `).run(fileId, albumId);
      }
    } catch (e) {
      console.warn('[Import Engine] Album association warning:', e.message);
    }
  }

  // 9. Record consumption against 1GB quota
  creditService.recordConsumption({
    userId,
    eventType: 'upload',
    fileId,
    bytesDelta: finalSize,
    ipAddress: ip,
    userAgent
  });

  return {
    success: true,
    fileId,
    filename: sanitizedOriginal,
    category,
    originalSize: buffer.length,
    finalSize,
    sizeFormatted: finalSize < 1024 * 1024 ? `${(finalSize / 1024).toFixed(1)} KB` : `${(finalSize / (1024 * 1024)).toFixed(2)} MB`,
    reduction: compressionRatio ? `${compressionRatio}%` : 'N/A',
    publicUrl,
    albumId: albumId || null
  };
}

/**
 * Import a single remote URL from any vendor or public server
 */
async function importFromUrl({ userId, url, customFilename, albumId, ip, userAgent, authToken }) {
  const normalized = normalizeVendorUrl(url);
  const headers = {};
  if (authToken) {
    headers['Authorization'] = authToken.startsWith('Bearer ') ? authToken : `Bearer ${authToken}`;
  }

  let fetchUrl = normalized.url;
  // If user provided a Google OAuth token and it's a Drive file, use official API endpoint
  if (normalized.provider === 'google_drive' && normalized.fileId && authToken) {
    fetchUrl = `https://www.googleapis.com/drive/v3/files/${normalized.fileId}?alt=media`;
  }

  const { buffer, contentType, headerFilename } = await fetchRemoteBuffer(fetchUrl, { headers });

  const resolvedFilename = customFilename || headerFilename || path.basename(new URL(url).pathname) || `import_${Date.now()}`;

  // Check if remote host returned an HTML webpage (e.g. Google Drive login/permission denied page)
  const isHtml = contentType.includes('text/html') ||
    (buffer.length > 10 && (buffer.slice(0, 100).toString().toLowerCase().includes('<!doctype') || buffer.slice(0, 100).toString().toLowerCase().includes('<html')));

  if (isHtml) {
    if (normalized.provider === 'google_drive' || normalized.provider === 'google_photos') {
      return {
        success: false,
        skipped: true,
        filename: resolvedFilename,
        reason: 'This Google Drive / Google Photos file is restricted or private. Please set link sharing to "Anyone with the link can view", or use "Browse Google Account" to select it directly.'
      };
    }
    return {
      success: false,
      skipped: true,
      filename: resolvedFilename,
      reason: 'The provided URL returned an HTML webpage instead of a media asset. Please provide a direct media link or shareable link.'
    };
  }

  const resolvedMime = contentType !== 'application/octet-stream' ? contentType : (mime.lookup(resolvedFilename) || 'image/jpeg');

  return await processAndStoreFile({
    userId,
    originalFilename: resolvedFilename,
    buffer,
    mimeType: resolvedMime,
    sourceIntegration: normalized.provider,
    albumId,
    ip,
    userAgent
  });
}

/**
 * Import from a batch ZIP migration archive (Google Takeout, Dropbox, iCloud, WordPress, etc.)
 */
async function importFromArchive({ userId, zipBuffer, albumId, ip, userAgent }) {
  const zip = new AdmZip(zipBuffer);
  const zipEntries = zip.getEntries();

  const results = {
    imported: [],
    skipped: [],
    totalEntries: zipEntries.length
  };

  const maxEntries = config.security.maxZipEntries || 1000;
  const maxUncompressedBytes = config.security.maxZipUncompressedBytes || (1024 * 1024 * 1024);
  const maxEntryBytes = config.maxMediaUploadSizeBytes || (25 * 1024 * 1024);
  let totalUncompressed = 0;
  const count = Math.min(zipEntries.length, maxEntries);

  for (let i = 0; i < count; i++) {
    const entry = zipEntries[i];
    if (entry.isDirectory) continue;

    const declaredSize = entry.header?.size || 0;
    if (declaredSize > maxEntryBytes) {
      results.skipped.push({ filename: path.basename(entry.entryName), reason: 'Archive entry exceeds maximum file size limit.' });
      continue;
    }
    totalUncompressed += declaredSize;
    if (totalUncompressed > maxUncompressedBytes) {
      throw new Error('Archive exceeds maximum allowed uncompressed extraction size.');
    }

    const entryName = entry.entryName;
    const filename = path.basename(entryName);

    // Skip OS junk, hidden files, and thumbnails
    if (
      filename.startsWith('.') ||
      filename.startsWith('__MACOSX') ||
      filename.toLowerCase() === 'thumbs.db' ||
      filename.toLowerCase() === 'desktop.ini'
    ) {
      continue;
    }

    const detectedMime = mime.lookup(filename) || 'application/octet-stream';
    const category = detectCategory(detectedMime);
    if (!category) {
      results.skipped.push({ filename, reason: `Unsupported file format (${detectedMime})` });
      continue;
    }

    const fileBuffer = entry.getData();
    const proc = await processAndStoreFile({
      userId,
      originalFilename: filename,
      buffer: fileBuffer,
      mimeType: detectedMime,
      sourceIntegration: 'archive_migration',
      albumId,
      ip,
      userAgent
    });

    if (proc.success) {
      results.imported.push(proc);
    } else {
      results.skipped.push({ filename, reason: proc.reason });
    }
  }

  return results;
}

module.exports = {
  detectCategory,
  normalizeVendorUrl,
  fetchRemoteBuffer,
  processAndStoreFile,
  importFromUrl,
  importFromArchive
};