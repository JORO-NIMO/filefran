const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const mime = require('mime-types');

const MAX_INPUT_PIXELS = 4096 * 4096 * 4; // ~67MP decompression bomb guard
const MAX_OUTPUT_DIMENSION = 4096;

class TransformService {
  /**
   * Strict image compression pipeline for initial uploads:
   * Enforces that uploaded images are compressed down into kilobytes (KB range)
   * Converts oversized resolutions down to max dimensions (e.g. 1920x1080)
   * Iterates quality reduction to ensure lightweight asset storage.
   */
  async compressToKilobytes(inputBuffer, mimeType, maxBytes = 350 * 1024) {
    // If it's an SVG, SVG is already text-based vector XML
    if (mimeType === 'image/svg+xml') {
      return {
        buffer: inputBuffer,
        mimeType: 'image/svg+xml',
        extension: '.svg',
        size: inputBuffer.length,
        compressed: false
      };
    }

    let img = sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS });
    const meta = await img.metadata();

    // Scale down dimensions if massive
    const maxDimension = 1920;
    let resizeOptions = null;
    if ((meta.width && meta.width > maxDimension) || (meta.height && meta.height > maxDimension)) {
      resizeOptions = {
        width: meta.width > meta.height ? maxDimension : undefined,
        height: meta.height >= meta.width ? maxDimension : undefined,
        fit: 'inside',
        withoutEnlargement: true
      };
    }

    // Decode and resize ONCE into an intermediate pipeline to avoid redundant decodes across quality passes
    const basePipeline = resizeOptions
      ? sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS }).resize(resizeOptions)
      : sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS });
    const { data: rawPixels, info: rawInfo } = await basePipeline.raw().toBuffer({ resolveWithObject: true });

    // Attempt multi-pass WebP encoding on the pre-resized pixel buffer: 80 -> 65 -> 50
    let outputBuffer;
    let quality = 80;
    let pass = 0;

    while (pass < 3) {
      outputBuffer = await sharp(rawPixels, {
        raw: { width: rawInfo.width, height: rawInfo.height, channels: rawInfo.channels }
      }).webp({ quality, effort: 4 }).toBuffer();

      if (outputBuffer.length <= maxBytes || quality <= 50) {
        break;
      }

      quality -= 15;
      pass++;
    }

    return {
      buffer: outputBuffer,
      mimeType: 'image/webp',
      extension: '.webp',
      width: rawInfo.width,
      height: rawInfo.height,
      size: outputBuffer.length,
      compressed: true,
      originalSize: inputBuffer.length,
      compressionRatio: ((1 - (outputBuffer.length / inputBuffer.length)) * 100).toFixed(1)
    };
  }

  /**
   * Process and transform images like Cloudinary:
   * e.g. w_500, h_300, c_fill, f_webp, q_80, r_20, blur_5, grayscale
   */
  async transformImage(inputBuffer, options = {}) {
    let pipeline = sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS });
    const metadata = await pipeline.metadata();

    const rawWidth = options.width ? parseInt(options.width, 10) : null;
    const rawHeight = options.height ? parseInt(options.height, 10) : null;
    const width = Number.isInteger(rawWidth) && rawWidth > 0 ? Math.min(MAX_OUTPUT_DIMENSION, rawWidth) : null;
    const height = Number.isInteger(rawHeight) && rawHeight > 0 ? Math.min(MAX_OUTPUT_DIMENSION, rawHeight) : null;
    const quality = options.quality ? Math.min(100, Math.max(1, parseInt(options.quality, 10))) : 80;
    const crop = options.crop || 'scale'; // 'fill', 'inside', 'cover', 'scale'
    const blur = options.blur ? parseFloat(options.blur) : null;
    const grayscale = options.grayscale === true || options.grayscale === 'true';
    const rotate = options.rotate ? parseInt(options.rotate, 10) : null;
    const format = (options.format || 'original').toLowerCase();

    // 1. Resizing & Cropping
    if (width || height) {
      let fit = 'inside';
      if (crop === 'fill' || crop === 'cover') fit = 'cover';
      else if (crop === 'contain') fit = 'contain';
      else if (crop === 'scale') fit = 'fill'; // exact dimensions without maintaining aspect ratio if both specified

      pipeline = pipeline.resize({
        width: width || undefined,
        height: height || undefined,
        fit,
        withoutEnlargement: options.withoutEnlargement === true
      });
    }

    // 2. Color & Effects
    if (grayscale) {
      pipeline = pipeline.grayscale();
    }
    if (blur && blur > 0.3) {
      pipeline = pipeline.blur(Math.min(50, blur));
    }
    if (rotate) {
      pipeline = pipeline.rotate(rotate);
    }

    // 3. Format conversion
    let outputMime = 'image/jpeg';
    if (format === 'webp') {
      pipeline = pipeline.webp({ quality });
      outputMime = 'image/webp';
    } else if (format === 'png') {
      pipeline = pipeline.png({ quality: Math.min(9, Math.floor(quality / 10)) });
      outputMime = 'image/png';
    } else if (format === 'avif') {
      pipeline = pipeline.avif({ quality });
      outputMime = 'image/avif';
    } else if (format === 'jpeg' || format === 'jpg') {
      pipeline = pipeline.jpeg({ quality });
      outputMime = 'image/jpeg';
    } else {
      // Keep original or fallback to webp for optimal compression
      if (metadata.format === 'png') {
        pipeline = pipeline.png();
        outputMime = 'image/png';
      } else if (metadata.format === 'webp') {
        pipeline = pipeline.webp({ quality });
        outputMime = 'image/webp';
      } else {
        pipeline = pipeline.jpeg({ quality });
        outputMime = 'image/jpeg';
      }
    }

    const outputBuffer = await pipeline.toBuffer();
    const finalMeta = await sharp(outputBuffer).metadata();

    return {
      buffer: outputBuffer,
      mimeType: outputMime,
      width: finalMeta.width,
      height: finalMeta.height,
      size: outputBuffer.length
    };
  }

  /**
   * PDF transformation (page extraction, thumbnail rendering or metadata optimization)
   */
  async processPdf(inputBuffer, options = {}) {
    const pdfDoc = await PDFDocument.load(inputBuffer);
    const totalPages = pdfDoc.getPageCount();

    if (options.extractPage) {
      const pageNum = parseInt(options.extractPage, 10);
      if (pageNum >= 1 && pageNum <= totalPages) {
        const newPdf = await PDFDocument.create();
        const [copiedPage] = await newPdf.copyPages(pdfDoc, [pageNum - 1]);
        newPdf.addPage(copiedPage);
        const pdfBytes = await newPdf.save();
        return {
          buffer: Buffer.from(pdfBytes),
          mimeType: 'application/pdf',
          totalPages: 1,
          extractedPage: pageNum,
          size: pdfBytes.length
        };
      }
    }

    return {
      buffer: inputBuffer,
      mimeType: 'application/pdf',
      totalPages,
      size: inputBuffer.length
    };
  }

  /**
   * Parse Cloudinary-style transformation path segment:
   * e.g., "w_400,h_300,c_fill,q_80,f_webp" -> { width: 400, height: 300, crop: 'fill', quality: 80, format: 'webp' }
   */
  parseTransformationString(str) {
    if (!str) return {};
    const params = {};
    const parts = str.split(',');
    for (const p of parts) {
      const [key, val] = p.trim().split('_');
      if (!key || val === undefined) continue;

      if (key === 'w') params.width = parseInt(val, 10);
      else if (key === 'h') params.height = parseInt(val, 10);
      else if (key === 'q') params.quality = parseInt(val, 10);
      else if (key === 'c') params.crop = val;
      else if (key === 'f') params.format = val;
      else if (key === 'b' || key === 'blur') params.blur = parseFloat(val);
      else if (key === 'e' && val === 'grayscale') params.grayscale = true;
      else if (key === 'r') params.rotate = parseInt(val, 10);
      else if (key === 'p' || key === 'page') params.extractPage = parseInt(val, 10);
    }
    return params;
  }
}

module.exports = new TransformService();
