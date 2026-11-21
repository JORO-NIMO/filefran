const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const config = require('../config');

// Configure cross-platform FFmpeg & FFprobe paths
try {
  const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
  const ffprobeInstaller = require('@ffprobe-installer/ffprobe');
  ffmpeg.setFfmpegPath(ffmpegInstaller.path);
  ffmpeg.setFfprobePath(ffprobeInstaller.path);
} catch (e) {
  // If installed system-wide in Docker or Linux
}

function parseFrameRate(rateStr) {
  if (!rateStr || typeof rateStr !== 'string') return 0;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 && Number.isFinite(num) ? num / den : 0;
  }
  const val = Number(rateStr);
  return Number.isFinite(val) ? val : 0;
}

class MediaProcessorService {
  /**
   * Probe media to extract duration, streams, codecs, bitrate, dimensions
   */
  async probeMedia(inputPath) {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(inputPath, (err, metadata) => {
        if (err) return reject(err);
        const format = metadata.format || {};
        const videoStream = (metadata.streams || []).find(s => s.codec_type === 'video');
        const audioStream = (metadata.streams || []).find(s => s.codec_type === 'audio');

        resolve({
          duration: parseFloat(format.duration || 0),
          sizeBytes: parseInt(format.size || 0, 10),
          bitrate: parseInt(format.bit_rate || 0, 10),
          video: videoStream ? {
            codec: videoStream.codec_name,
            width: videoStream.width,
            height: videoStream.height,
            fps: parseFrameRate(videoStream.r_frame_rate)
          } : null,
          audio: audioStream ? {
            codec: audioStream.codec_name,
            channels: audioStream.channels,
            sampleRate: audioStream.sample_rate
          } : null
        });
      });
    });
  }

  /**
   * Compress audio into ultra-low-footprint Opus (or AAC/WebM fallback) and generate temporal AI chunks
   */
  async processAudio(inputBuffer, originalFilename) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffran_aud_'));
    const safeName = path.basename(String(originalFilename || 'audio')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const tempInput = path.join(tempDir, `input_${safeName}`);
    const tempOutput = path.join(tempDir, 'compressed.opus');
    fs.writeFileSync(tempInput, inputBuffer);

    try {
      const probe = await this.probeMedia(tempInput);
      const duration = probe.duration;

      // 1. Compress main master audio to 32kbps mono Opus (speech & AI optimized)
      await new Promise((resolve, reject) => {
        ffmpeg(tempInput)
          .audioChannels(config.media.audio.channels || 1)
          .audioFrequency(config.media.audio.sampleRate || 24000)
          .audioBitrate(config.media.audio.targetBitrateKbps || 32)
          .audioCodec('libopus')
          .format('ogg')
          .on('end', resolve)
          .on('error', (err) => {
            // Fallback to aac if libopus is not bound in local binary
            ffmpeg(tempInput)
              .audioChannels(1)
              .audioBitrate('32k')
              .audioCodec('aac')
              .format('adts')
              .save(path.join(tempDir, 'compressed.aac'))
              .on('end', () => {
                fs.copyFileSync(path.join(tempDir, 'compressed.aac'), tempOutput);
                resolve();
              })
              .on('error', reject);
          })
          .save(tempOutput);
      });

      const masterCompressedBuffer = fs.readFileSync(tempOutput);

      // 2. Generate 15-second temporal chunks for granular AI analysis
      const chunkDuration = config.media.audio.chunkDurationSeconds || 15;
      const totalChunks = Math.max(1, Math.ceil(duration / chunkDuration));
      const chunks = [];

      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkDuration;
        const end = Math.min(duration, start + chunkDuration);
        const actualDuration = end - start;
        const chunkPath = path.join(tempDir, `chunk_${i}.opus`);

        await new Promise((resolve, reject) => {
          ffmpeg(tempInput)
            .setStartTime(start)
            .setDuration(actualDuration)
            .audioChannels(1)
            .audioBitrate(32)
            .audioCodec('libopus')
            .format('ogg')
            .on('end', resolve)
            .on('error', (err) => {
              // AAC fallback for chunk
              ffmpeg(tempInput)
                .setStartTime(start)
                .setDuration(actualDuration)
                .audioChannels(1)
                .audioBitrate('32k')
                .save(chunkPath)
                .on('end', resolve)
                .on('error', reject);
            })
            .save(chunkPath);
        });

        if (fs.existsSync(chunkPath)) {
          const chunkBuffer = fs.readFileSync(chunkPath);
          chunks.push({
            index: i,
            startSeconds: start,
            endSeconds: end,
            durationSeconds: actualDuration,
            buffer: chunkBuffer,
            mimeType: 'audio/opus',
            sizeBytes: chunkBuffer.length,
            aiContext: `Audio Segment [${start.toFixed(1)}s - ${end.toFixed(1)}s]. Ready for speech-to-text transcription and vocal embedding.`
          });
        }
      }

      return {
        compressedBuffer: masterCompressedBuffer,
        masterBuffer: masterCompressedBuffer,
        mimeType: 'audio/opus',
        extension: '.opus',
        durationSeconds: duration,
        probe,
        originalSizeBytes: inputBuffer.length,
        compressedSizeBytes: masterCompressedBuffer.length,
        reductionPercent: ((1 - (masterCompressedBuffer.length / inputBuffer.length)) * 100).toFixed(1),
        chunks
      };
    } finally {
      // Clean up temporary files
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {}
    }
  }

  /**
   * Compress video into 720p/480p H.264/H.265 (CRF 28), extract keyframes and 6-second streaming chunks
   */
  async processVideo(inputBuffer, originalFilename) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffran_vid_'));
    const safeName = path.basename(String(originalFilename || 'video')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const tempInput = path.join(tempDir, `input_${safeName}`);
    const tempOutput = path.join(tempDir, 'compressed.mp4');
    fs.writeFileSync(tempInput, inputBuffer);

    try {
      const probe = await this.probeMedia(tempInput);
      const duration = probe.duration;
      const origWidth = probe.video?.width || 1280;
      const origHeight = probe.video?.height || 720;

      // Scale down to max 720p width
      const targetWidth = origWidth > 1280 ? 1280 : (origWidth % 2 === 0 ? origWidth : origWidth - 1);

      // 1. Transcode master video with CRF 28 (heavy compression saving ~85-90% bytes)
      await new Promise((resolve, reject) => {
        ffmpeg(tempInput)
          .videoCodec('libx264')
          .audioCodec('aac')
          .audioBitrate('64k')
          .outputOptions([
            '-crf 28',
            '-preset fast',
            '-movflags +faststart',
            `-vf scale='min(${targetWidth},iw)':-2`
          ])
          .on('end', resolve)
          .on('error', reject)
          .save(tempOutput);
      });

      const masterCompressedBuffer = fs.readFileSync(tempOutput);

      // 2. Extract keyframes (1 scene representative frame every ~3-5 seconds)
      const keyframeIntervalSec = 3;
      const totalKeyframes = Math.max(1, Math.min(20, Math.ceil(duration / keyframeIntervalSec)));
      const keyframes = [];

      for (let k = 0; k < totalKeyframes; k++) {
        const timeOffset = k * keyframeIntervalSec;
        const framePath = path.join(tempDir, `frame_${k}.jpg`);

        await new Promise((resolve, reject) => {
          ffmpeg(tempInput)
            .seekInput(timeOffset)
            .frames(1)
            .outputOptions(['-q:v 3'])
            .on('end', resolve)
            .on('error', resolve) // non-fatal if a frame fails
            .save(framePath);
        });

        if (fs.existsSync(framePath)) {
          const frameBuffer = fs.readFileSync(framePath);
          keyframes.push({
            index: k,
            timestampSeconds: timeOffset,
            buffer: frameBuffer,
            mimeType: 'image/jpeg',
            sizeBytes: frameBuffer.length
          });
        }
      }

      // 3. Generate 6-second video chunks
      const chunkDuration = config.media.video.chunkDurationSeconds || 6;
      const totalChunks = Math.max(1, Math.ceil(duration / chunkDuration));
      const chunks = [];

      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkDuration;
        const end = Math.min(duration, start + chunkDuration);
        const actualDuration = end - start;
        const chunkPath = path.join(tempDir, `vchunk_${i}.mp4`);

        await new Promise((resolve, reject) => {
          ffmpeg(tempInput)
            .setStartTime(start)
            .setDuration(actualDuration)
            .videoCodec('libx264')
            .audioCodec('aac')
            .audioBitrate('48k')
            .outputOptions(['-crf 30', '-preset ultrafast', '-movflags +faststart'])
            .on('end', resolve)
            .on('error', reject)
            .save(chunkPath);
        });

        if (fs.existsSync(chunkPath)) {
          const chunkBuffer = fs.readFileSync(chunkPath);
          chunks.push({
            index: i,
            startSeconds: start,
            endSeconds: end,
            durationSeconds: actualDuration,
            buffer: chunkBuffer,
            mimeType: 'video/mp4',
            sizeBytes: chunkBuffer.length,
            aiContext: `Video Segment [${start.toFixed(1)}s - ${end.toFixed(1)}s]. Keyframe aligned for vision-language models.`
          });
        }
      }

      return {
        compressedBuffer: masterCompressedBuffer,
        masterBuffer: masterCompressedBuffer,
        mimeType: 'video/mp4',
        extension: '.mp4',
        durationSeconds: duration,
        width: targetWidth,
        height: origHeight,
        probe,
        originalSizeBytes: inputBuffer.length,
        compressedSizeBytes: masterCompressedBuffer.length,
        reductionPercent: ((1 - (masterCompressedBuffer.length / inputBuffer.length)) * 100).toFixed(1),
        keyframes,
        chunks
      };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {}
    }
  }

  async processMedia(buffer, mimeType, category, originalFilename = 'media') {
    if (category === 'video' || (mimeType && mimeType.startsWith('video/'))) {
      return this.processVideo(buffer, originalFilename);
    } else if (category === 'audio' || (mimeType && mimeType.startsWith('audio/'))) {
      return this.processAudio(buffer, originalFilename);
    }
    return {
      compressedBuffer: buffer,
      mimeType,
      extension: path.extname(originalFilename) || '',
      durationSeconds: 0,
      chunks: []
    };
  }
}

module.exports = new MediaProcessorService();
