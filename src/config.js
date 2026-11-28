const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';
const envJwtSecret = process.env.JWT_SECRET;
if (nodeEnv === 'production' && (!envJwtSecret || envJwtSecret.length < 32)) {
  throw new Error('FATAL: JWT_SECRET environment variable must be set (at least 32 characters) in production.');
}
if (nodeEnv === 'production' && (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD)) {
  throw new Error('FATAL: ADMIN_EMAIL and ADMIN_PASSWORD must be explicitly configured in production; default admin credentials are disabled.');
}
const useLocalFallback = process.env.USE_S3_LOCAL_FALLBACK === undefined
  ? nodeEnv !== 'production'
  : process.env.USE_S3_LOCAL_FALLBACK === 'true';
if (nodeEnv === 'production' && useLocalFallback) {
  throw new Error('FATAL: local storage fallback is disabled in production. Configure S3-compatible object storage.');
}
if (nodeEnv === 'production' && process.env.AWS_USE_INSTANCE_ROLE !== 'true' &&
    (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY)) {
  throw new Error('FATAL: configure S3 credentials or AWS_USE_INSTANCE_ROLE=true in production.');
}
const resolvedJwtSecret = envJwtSecret || crypto.randomBytes(32).toString('hex');

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv,
  jwtSecret: resolvedJwtSecret,
  appUrl: process.env.APP_URL || 'https://filefran.safespaceshub.com',
  dbPath: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'filefran.sqlite'),
  localStoragePath: process.env.LOCAL_STORAGE_PATH || path.join(__dirname, '..', 'data', 'storage'),

  // Super-admin identities are provisioned only through deployment configuration.
  superAdmins: (process.env.SUPER_ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean),

  // AWS S3 Configuration
  aws: {
    region: process.env.AWS_REGION || 'us-east-1',
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    bucketName: process.env.AWS_S3_BUCKET || 'filefran-safespaceshub-storage',
    endpoint: process.env.AWS_S3_ENDPOINT || undefined, // For MinIO/LocalStack if needed
    forcePathStyle: process.env.AWS_S3_FORCE_PATH_STYLE === 'true',
    useLocalFallback,
  },

  // Whop Billing Configuration
  whop: {
    apiKey: process.env.WHOP_API_KEY || '',
    webhookSecret: process.env.WHOP_WEBHOOK_SECRET || '',
    checkoutUrl: process.env.WHOP_CHECKOUT_URL || 'https://whop.com/safespaceshub/filefran',
    companyId: process.env.WHOP_COMPANY_ID || 'biz_safespaceshub',
    productId: process.env.WHOP_PRODUCT_ID || 'prod_safespaces_filefran',
  },

  // Google API, Picker & Workspace Integration (Google Photos & Drive)
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    apiKey: process.env.GOOGLE_API_KEY || '',
    redirectUri: process.env.GOOGLE_REDIRECT_URI || 'https://filefran.safespaceshub.com/api/v1/integrations/google/callback'
  },

  // Maximum upload size limit: strictly less than 5MB for images/docs, up to 25MB for raw audio/video to be compressed to KB/sub-MB range
  maxUploadSizeBytes: 5 * 1024 * 1024,
  maxMediaUploadSizeBytes: 25 * 1024 * 1024, // 25MB pre-compression buffer for video & audio
  maxTargetImageCompressedBytes: 350 * 1024, // Compress images down to KB range (target <= 350KB)

  // Audio & Video Compression and AI Structuring Targets
  media: {
    audio: {
      targetBitrateKbps: 32, // 32kbps Opus yields ~240KB per minute
      channels: 1, // Mono for speech
      sampleRate: 24000,
      chunkDurationSeconds: 15 // 15-second AI temporal chunks
    },
    video: {
      targetResolution: '720x?', // Scale down to 720p or 480p
      crf: 28, // Constant Rate Factor for 85-90% byte savings
      preset: 'fast',
      keyframeInterval: 60, // Keyframe every 2-3 seconds for visual extraction
      chunkDurationSeconds: 6 // 6-second HLS/fMP4 chunks
    }
  },

  // Credit & Capping Configurations
  // 1 GB = 1024 * 1024 * 1024 = 1,073,741,824 bytes
  // 1 Credit = 1 GB total consumption allowance
  credits: {
    bytesPerCredit: 1073741824, // 1 GB in bytes
    freeTierCredits: 1, // Default 1 GB free allocation
    defaultPaidTierCredits: 50, // 50 GB standard allocation upon subscription
    defaultPaidRenewalDays: 30, // 30-day renewal cycle
  },

  // Allowed MIME types strictly images, pdf, and docs
  allowedMimes: {
    images: [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/svg+xml',
      'image/avif',
      'image/tiff'
    ],
    pdf: [
      'application/pdf'
    ],
    docs: [
      'application/msword', // .doc
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
      'application/vnd.ms-excel', // .xls
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
      'application/vnd.ms-powerpoint', // .ppt
      'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
      'text/plain', // .txt
      'text/csv', // .csv
      'text/markdown', // .md
      'application/rtf' // .rtf
    ],
    audio: [
      'audio/mpeg', // mp3
      'audio/mp3',
      'audio/wav',
      'audio/x-wav',
      'audio/ogg',
      'audio/opus',
      'audio/aac',
      'audio/m4a',
      'audio/x-m4a',
      'audio/flac',
      'audio/webm'
    ],
    video: [
      'video/mp4',
      'video/quicktime', // .mov
      'video/x-msvideo', // .avi
      'video/webm',
      'video/x-matroska', // .mkv
      'video/mpeg'
    ]
  },

  // Outbound Email (SMTP). safespaceshub.com mail is hosted on Zoho, so Zoho SMTP is the default.
  // SMTP_USER / SMTP_PASS (a Zoho app-specific password) must be provided for delivery to work.
  mail: {
    host: process.env.SMTP_HOST || 'smtp.zoho.com',
    port: parseInt(process.env.SMTP_PORT || '465', 10),
    secure: (process.env.SMTP_SECURE || 'true') === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.EMAIL_FROM || (process.env.SMTP_USER
      ? `"FileFran by Safe Spaces" <${process.env.SMTP_USER}>`
      : '"FileFran by Safe Spaces" <info@safespaceshub.com>'),
    replyTo: process.env.EMAIL_REPLY_TO || 'info@safespaceshub.com',
    // Delay between individual sends during admin broadcasts (protects SMTP sender reputation / rate limits)
    broadcastDelayMs: parseInt(process.env.EMAIL_BROADCAST_DELAY_MS || '400', 10),
    maxBroadcastRecipients: parseInt(process.env.EMAIL_MAX_BROADCAST || '5000', 10)
  },

  // Security policy
  security: {
    passwordMinLength: 8,
    maxFailedLogins: 5,             // failed attempts before temporary lockout
    lockoutMinutes: 15,
    passwordResetTtlMinutes: 30,
    verificationCodeTtlMinutes: 15,
    verificationMaxAttempts: 5,     // wrong code guesses before the code is burned
    keyActivationTtlHours: 48,
    maxActiveApiKeysPerUser: 10,
    jwtExpiresIn: '7d',
    signedUrlMaxTtlSeconds: 7 * 24 * 3600,
    adminMasterKey: process.env.ADMIN_MASTER_KEY || '',
    // Hosts allowed for server-side URL imports (SSRF protection) - supports Google, Dropbox, OneDrive, Box, Cloudinary, S3, R2, and public web
    allowAnyPublicHost: process.env.ALLOW_ANY_PUBLIC_HOST === 'true',
    allowedImportHosts: [
      'drive.google.com',
      'docs.google.com',
      'drive.usercontent.google.com',
      'photos.google.com',
      'lh3.googleusercontent.com',
      'lh4.googleusercontent.com',
      'lh5.googleusercontent.com',
      'lh6.googleusercontent.com',
      'video.googleusercontent.com',
      'doc-0s-docs.googleusercontent.com',
      'dropbox.com',
      'www.dropbox.com',
      'dl.dropboxusercontent.com',
      'onedrive.live.com',
      '1drv.ms',
      'sharepoint.com',
      'app.box.com',
      'boxcloud.com',
      'res.cloudinary.com'
    ],
    allowedImportHostSuffixes: [
      '.googleusercontent.com',
      '.dropboxusercontent.com',
      '.sharepoint.com',
      '.boxcloud.com',
      '.cloudinary.com',
      '.amazonaws.com',
      '.digitaloceanspaces.com',
      '.cloudflarestorage.com',
      '.wasabisys.com',
      '.backblazeb2.com'
    ],
    maxZipEntries: 1000,
    maxZipUncompressedBytes: 1024 * 1024 * 1024 // 1 GB uncompressed archive extraction buffer
  }
};
