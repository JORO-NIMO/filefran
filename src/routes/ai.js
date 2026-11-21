const express = require('express');
const router = express.Router();
const db = require('../db');
const config = require('../config');
const { authenticateAny } = require('../middleware/auth');

/**
 * GET /api/v1/ai/extract/:id
 * Retrieve structured AI features, perceptual vector, color profile, and extracted text
 */
router.get('/extract/:id', authenticateAny, (req, res) => {
  const file = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!file) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Asset not found.' });
  }

  let aiFeatures = null;
  if (file.ai_metadata_json) {
    try {
      aiFeatures = JSON.parse(file.ai_metadata_json);
    } catch (e) {}
  }

  return res.json({
    id: file.id,
    filename: file.sanitized_filename,
    category: file.file_category,
    mimeType: file.mime_type,
    sizeBytes: file.size_bytes,
    dimensions: {
      width: file.width,
      height: file.height,
      pagesCount: file.pages_count
    },
    publicUrl: file.public_url,
    aiFeatures: aiFeatures || { status: 'pending_or_unavailable' }
  });
});

/**
 * GET /api/v1/ai/media-manifest/:id
 * Retrieve chunked temporal manifest for Audio / Video with timestamps and chunk streaming URLs
 */
router.get('/media-manifest/:id', authenticateAny, (req, res) => {
  const file = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!file) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Asset not found.' });
  }

  const chunks = db.prepare('SELECT * FROM media_chunks WHERE file_id = ? ORDER BY chunk_index ASC').all(file.id);

  let aiFeatures = null;
  if (file.ai_metadata_json) {
    try {
      aiFeatures = JSON.parse(file.ai_metadata_json);
    } catch (e) {}
  }

  const structuredChunks = chunks.map(c => {
    let chunkAi = {};
    try {
      chunkAi = JSON.parse(c.ai_features_json || '{}');
    } catch (e) {}

    return {
      chunkId: c.id,
      index: c.chunk_index,
      timeframe: {
        startSeconds: c.start_seconds,
        endSeconds: c.end_seconds,
        durationSeconds: c.duration_seconds,
        label: `${c.start_seconds.toFixed(1)}s - ${c.end_seconds.toFixed(1)}s`
      },
      sizeBytes: c.size_bytes,
      sizeFormatted: `${(c.size_bytes / 1024).toFixed(1)} KB`,
      streamUrl: `${config.appUrl}/view/${file.id}/chunk_${c.chunk_index}`,
      aiVisionSpeechContext: chunkAi.aiContext || null
    };
  });

  return res.json({
    id: file.id,
    filename: file.sanitized_filename,
    category: file.file_category,
    mimeType: file.mime_type,
    durationSeconds: file.duration_seconds,
    totalChunks: structuredChunks.length,
    overallAiFeatures: aiFeatures,
    chunks: structuredChunks
  });
});

/**
 * GET /api/v1/ai/manifest
 * Export an entire workspace's structured multimodal assets for LLM / Vision RAG or fine-tuning datasets
 * Formats: JSON (default) or JSONL (when query ?format=jsonl)
 */
router.get('/manifest', authenticateAny, (req, res) => {
  const userId = req.user.id;
  const category = req.query.category;
  const format = (req.query.format || 'json').toLowerCase();

  let query = 'SELECT * FROM files WHERE user_id = ?';
  const params = [userId];

  if (category && ['image', 'pdf', 'doc'].includes(category)) {
    query += ' AND file_category = ?';
    params.push(category);
  }

  query += ' ORDER BY created_at DESC';
  const files = db.prepare(query).all(...params);

  const structuredAssets = files.map(f => {
    let aiMeta = null;
    if (f.ai_metadata_json) {
      try {
        aiMeta = JSON.parse(f.ai_metadata_json);
      } catch (e) {}
    }

    return {
      id: f.id,
      filename: f.sanitized_filename,
      category: f.file_category,
      mimeType: f.mime_type,
      sizeBytes: f.size_bytes,
      source: f.source_integration,
      publicUrl: f.public_url,
      cdnTransformedUrl: f.file_category === 'image' ? `${f.public_url}/w_800,q_80,f_webp` : f.public_url,
      createdAt: f.created_at,
      aiVisionContext: aiMeta?.aiPromptContext || null,
      aiFeatures: aiMeta
    };
  });

  if (format === 'jsonl') {
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Content-Disposition', 'attachment; filename="filefran_ai_manifest.jsonl"');
    const jsonlData = structuredAssets.map(item => JSON.stringify(item)).join('\n');
    return res.send(jsonlData);
  }

  return res.json({
    totalAssets: structuredAssets.length,
    dataset: structuredAssets
  });
});

module.exports = router;
