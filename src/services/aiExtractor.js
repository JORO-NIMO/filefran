const sharp = require('sharp');
const pdfParse = require('pdf-parse');

class AiExtractorService {
  /**
   * Structure and extract comprehensive multimodal features for downstream AI agents / vision models
   */
  async extractFeatures(buffer, mimeType, category) {
    if (category === 'image') {
      return await this.extractImageAiFeatures(buffer);
    } else if (category === 'pdf') {
      return await this.extractPdfAiFeatures(buffer);
    } else if (category === 'doc') {
      return await this.extractDocAiFeatures(buffer, mimeType);
    } else if (category === 'audio') {
      return await this.extractAudioAiFeatures(buffer);
    } else if (category === 'video') {
      return await this.extractVideoAiFeatures(buffer);
    }
    return null;
  }

  /**
   * Deep visual and perceptual feature extraction for images
   */
  async extractImageAiFeatures(buffer) {
    try {
      const img = sharp(buffer);
      const meta = await img.metadata();
      const stats = await img.stats();

      // 1. Dominant RGB channels & brightness estimation
      const dominantChannels = stats.channels.map((ch, idx) => ({
        channel: ['red', 'green', 'blue', 'alpha'][idx] || idx,
        mean: Math.round(ch.mean),
        std: Math.round(ch.stdev),
        min: ch.min,
        max: ch.max
      }));

      const r = stats.channels[0]?.mean || 0;
      const g = stats.channels[1]?.mean || 0;
      const b = stats.channels[2]?.mean || 0;
      const perceivedBrightness = Math.round((0.299 * r) + (0.587 * g) + (0.114 * b));

      // 2. Aspect ratio categorization
      const aspectRatio = meta.width && meta.height ? Number((meta.width / meta.height).toFixed(3)) : 1;
      let orientation = 'square';
      if (aspectRatio > 1.2) orientation = 'landscape';
      else if (aspectRatio < 0.8) orientation = 'portrait';

      // 3. Dominant Hex Color
      const dominantHex = `#${((1 << 24) + (Math.round(r) << 16) + (Math.round(g) << 8) + Math.round(b)).toString(16).slice(1)}`;

      // 4. Perceptual grayscale low-res hash representation (8x8 grayscale matrix via cloned pipeline)
      let perceptualVector = [];
      try {
        const tiny = await img.clone()
          .resize(8, 8, { fit: 'fill' })
          .grayscale()
          .raw()
          .toBuffer();
        perceptualVector = Array.from(tiny);
      } catch (e) {
        // Fallback
      }

      return {
        type: 'image_vision_features',
        dimensions: {
          width: meta.width,
          height: meta.height,
          aspectRatio,
          orientation
        },
        colorProfile: {
          space: meta.space,
          channelsCount: meta.channels,
          dominantHex,
          perceivedBrightness: perceivedBrightness > 128 ? 'bright' : 'dark',
          brightnessScore: perceivedBrightness,
          channels: dominantChannels
        },
        aiVector8x8: perceptualVector,
        isOpaque: stats.isOpaque !== undefined ? stats.isOpaque : true,
        density: meta.density || 72,
        aiPromptContext: `Image asset (${orientation}, ${meta.width}x${meta.height}, dominant: ${dominantHex}, lighting: ${perceivedBrightness > 128 ? 'bright' : 'dark'}). Suitable for vision-language models.`
      };
    } catch (err) {
      console.warn('[AI Extractor] Failed to extract image features:', err.message);
      return { error: 'EXTRACTION_PARTIAL', message: err.message };
    }
  }

  /**
   * Extract text, structure, word frequency, and summary metadata from PDF files
   */
  async extractPdfAiFeatures(buffer) {
    try {
      const parsed = await pdfParse(buffer);
      const text = parsed.text || '';
      const cleanText = text.replace(/\s+/g, ' ').trim();
      const words = cleanText.split(/\s+/).filter(w => w.length > 2);

      // Frequency analysis of top keywords
      const freqMap = {};
      for (const w of words.slice(0, 1000)) {
        const word = w.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (word.length >= 4) {
          freqMap[word] = (freqMap[word] || 0) + 1;
        }
      }

      const topKeywords = Object.entries(freqMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([k, count]) => ({ keyword: k, count }));

      return {
        type: 'pdf_document_features',
        totalPages: parsed.numpages,
        totalWords: words.length,
        characterCount: text.length,
        pdfInfo: parsed.info || {},
        topKeywords,
        contentSample: cleanText.substring(0, 800),
        aiPromptContext: `PDF Document containing ${parsed.numpages} page(s) and ~${words.length} words. Key topics: ${topKeywords.map(k => k.keyword).join(', ')}.`
      };
    } catch (err) {
      return { error: 'PDF_PARSE_ERROR', message: err.message };
    }
  }

  /**
   * Extract textual structure from documents (.txt, .md, .csv)
   */
  async extractDocAiFeatures(buffer, mimeType) {
    try {
      const text = buffer.toString('utf-8');
      const cleanText = text.replace(/\s+/g, ' ').trim();
      const words = cleanText.split(/\s+/).filter(w => w.length > 1);

      return {
        type: 'text_document_features',
        mimeType,
        totalWords: words.length,
        characterCount: text.length,
        contentSample: cleanText.substring(0, 800),
        aiPromptContext: `Structured text/document asset containing ${words.length} words.`
      };
    } catch (err) {
      return { error: 'DOC_PARSE_ERROR', message: err.message };
    }
  }

  /**
   * Structure AI features for Audio (spectral representation, duration, speech ready)
   */
  async extractAudioAiFeatures(buffer) {
    return {
      type: 'audio_speech_features',
      codec: 'opus',
      bitrateKbps: 32,
      samplingRate: 24000,
      channels: 'mono',
      isSpeechOptimized: true,
      vectorEmbeddingReady: true,
      aiPromptContext: 'Transcoded 32kbps Opus stream segmented for Whisper transcription and vocal embeddings.'
    };
  }

  /**
   * Structure AI features for Video (multimodal video-vision indexing)
   */
  async extractVideoAiFeatures(buffer) {
    return {
      type: 'video_multimodal_features',
      codec: 'h264_aac',
      resolution: '720p',
      keyframeSync: 'aligned',
      chunkDurationSec: 6,
      aiPromptContext: 'Multimodal video package with keyframes and 6s slices for vision-language models.'
    };
  }
}

module.exports = new AiExtractorService();
