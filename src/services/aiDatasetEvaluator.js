const db = require('../db');
const config = require('../config');

/**
 * AI Dataset Evaluator Service
 * Evaluates album assets for AI training fitness, generates benchmark valuation,
 * and formats training manifests for AI engineering teams.
 */
class AiDatasetEvaluator {
  /**
   * Evaluate an album for AI training readiness and generate valuation
   */
  evaluateAlbum(albumId) {
    const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
    if (!album) {
      throw new Error('Album not found');
    }

    const files = db.prepare(`
      SELECT f.id, f.original_filename, f.file_category, f.mime_type, f.extension,
             f.size_bytes, f.width, f.height, f.duration_seconds, f.pages_count,
             f.public_url, f.ai_metadata_json, af.position
      FROM album_files af
      JOIN files f ON af.file_id = f.id
      WHERE af.album_id = ?
      ORDER BY af.position ASC
    `).all(albumId);

    const totalFiles = files.length;
    let totalBytes = 0;
    let imageCount = 0;
    let videoCount = 0;
    let audioCount = 0;
    let docCount = 0;
    let highResCount = 0; // > 1080p
    let ultraResCount = 0; // > 4K
    let totalDurationSeconds = 0;
    let totalPixels = 0;
    const detectedTagsSet = new Set();
    let ocrCharacterCount = 0;

    const samplePreviews = [];
    const sampleLimit = album.ai_sample_preview_count || 3;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      totalBytes += f.size_bytes || 0;

      if (f.file_category === 'image') {
        imageCount++;
        const pixels = (f.width || 0) * (f.height || 0);
        totalPixels += pixels;
        if (f.width >= 3840 || f.height >= 2160) ultraResCount++;
        else if (f.width >= 1920 || f.height >= 1080) highResCount++;
      } else if (f.file_category === 'video') {
        videoCount++;
        totalDurationSeconds += f.duration_seconds || 0;
      } else if (f.file_category === 'audio') {
        audioCount++;
        totalDurationSeconds += f.duration_seconds || 0;
      } else if (f.file_category === 'doc' || f.file_category === 'pdf') {
        docCount++;
      }

      // Parse AI metadata
      if (f.ai_metadata_json) {
        try {
          const meta = JSON.parse(f.ai_metadata_json);
          if (Array.isArray(meta.tags)) {
            meta.tags.forEach(t => detectedTagsSet.add(t));
          }
          if (meta.ocrText) {
            ocrCharacterCount += meta.ocrText.length;
          }
        } catch (e) {}
      }

      // Collect sample previews for evaluation preview
      if (i < sampleLimit) {
        samplePreviews.push({
          fileId: f.id,
          filename: f.original_filename,
          category: f.file_category,
          mimeType: f.mime_type,
          thumbnailUrl: `${config.appUrl}/view/${f.id}/w_400,h_400,fit_cover,q_80`,
          dimensions: f.width && f.height ? `${f.width}x${f.height}` : null
        });
      }
    }

    // Determine AI Training Target Domains
    const targetDomains = [];
    if (imageCount > 0) targetDomains.push('Computer Vision & Classification', 'Multimodal Diffusion Models');
    if (highResCount + ultraResCount > 5) targetDomains.push('Super-Resolution & Visual Upscaling');
    if (ocrCharacterCount > 200 || docCount > 0) targetDomains.push('OCR, Document Understanding & LayoutLM');
    if (videoCount > 0) targetDomains.push('Video Action Recognition & Temporal AI');
    if (audioCount > 0) targetDomains.push('Automatic Speech Recognition (ASR) & Audio Embeddings');

    // Valuation Model:
    // Base fee + per-asset value + high-res multiplier + OCR text density
    let evaluatedUsd = 0.0;
    if (totalFiles > 0) {
      evaluatedUsd += 5.00; // Dataset ingestion & packaging base fee
      evaluatedUsd += imageCount * 0.15;
      evaluatedUsd += highResCount * 0.10;
      evaluatedUsd += ultraResCount * 0.35;
      evaluatedUsd += (totalDurationSeconds / 60) * 0.50; // $0.50 per audio/video minute
      evaluatedUsd += docCount * 0.25;
      if (ocrCharacterCount > 1000) evaluatedUsd += 5.00;
      if (detectedTagsSet.size > 15) evaluatedUsd += 4.00;
    }
    evaluatedUsd = Math.max(5.00, Math.round(evaluatedUsd * 100) / 100);

    // Quality Score Calculation (0-100)
    let qualityScore = 50;
    if (totalFiles >= 10) qualityScore += 15;
    else if (totalFiles >= 3) qualityScore += 8;
    if (highResCount + ultraResCount > 0) qualityScore += 15;
    if (detectedTagsSet.size >= 10) qualityScore += 10;
    if (totalBytes > 10 * 1024 * 1024) qualityScore += 10;
    qualityScore = Math.min(100, Math.max(20, qualityScore));

    const evaluationResult = {
      evaluatedAt: new Date().toISOString(),
      albumId,
      albumTitle: album.title,
      totalFiles,
      totalBytes,
      totalSizeFormatted: totalBytes < 1024 * 1024
        ? `${(totalBytes / 1024).toFixed(1)} KB`
        : `${(totalBytes / (1024 * 1024)).toFixed(2)} MB`,
      breakdown: {
        images: imageCount,
        videos: videoCount,
        audio: audioCount,
        documents: docCount,
        highResolutionCount: highResCount + ultraResCount,
        totalDurationSeconds: Math.round(totalDurationSeconds),
        ocrCharacterCount
      },
      tags: Array.from(detectedTagsSet).slice(0, 20),
      qualityScore,
      suggestedPriceUsd: evaluatedUsd,
      currentPriceUsd: album.ai_price_usd > 0 ? album.ai_price_usd : evaluatedUsd,
      targetDomains,
      samplePreviews,
      governingJurisdiction: 'Republic of Uganda (The Copyright and Neighbouring Rights Act, 2006)',
      termsUrl: 'https://safespaceshub.com/terms'
    };

    // Cache evaluation on album record
    db.prepare(`
      UPDATE albums
      SET ai_evaluation_score = ?, ai_evaluation_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(qualityScore, JSON.stringify(evaluationResult), albumId);

    return evaluationResult;
  }
}

module.exports = new AiDatasetEvaluator();
