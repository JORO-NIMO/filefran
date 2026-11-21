const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const fs = require('fs');
const path = require('path');
const config = require('../config');

function resolveSafeLocalPath(key) {
  const base = path.resolve(config.localStoragePath);
  const target = path.resolve(base, String(key || ''));
  if (!target.startsWith(base + path.sep)) {
    throw new Error('Invalid storage key path.');
  }
  return target;
}

class StorageService {
  constructor() {
    this.s3Client = null;
    this.bucketName = config.aws.bucketName;
    // On EC2, prefer the instance profile (AWS SDK default credential chain).
    // Static credentials remain supported for local development when explicitly supplied.
    this.useInstanceRole = process.env.AWS_USE_INSTANCE_ROLE === 'true';
    if (this.useInstanceRole) {
      // Prevent dotenv-loaded long-lived keys from taking precedence over EC2 instance-role credentials.
      delete process.env.AWS_ACCESS_KEY_ID;
      delete process.env.AWS_SECRET_ACCESS_KEY;
    }
    const hasStaticCredentials = Boolean(
      config.aws.accessKeyId &&
      config.aws.secretAccessKey &&
      config.aws.accessKeyId.length > 5 &&
      config.aws.secretAccessKey.length > 5
    );
    this.isS3Configured = this.useInstanceRole || hasStaticCredentials || !config.aws.useLocalFallback;

    if (this.isS3Configured) {
      const clientConfig = {
        region: config.aws.region,
      };
      if (!this.useInstanceRole && hasStaticCredentials) {
        clientConfig.credentials = {
          accessKeyId: config.aws.accessKeyId,
          secretAccessKey: config.aws.secretAccessKey,
        };
      }

      if (config.aws.endpoint) {
        clientConfig.endpoint = config.aws.endpoint;
        clientConfig.forcePathStyle = config.aws.forcePathStyle;
      }

      this.s3Client = new S3Client(clientConfig);
      console.log(`[Storage] Initialized AWS S3 Client for bucket: ${this.bucketName} (${config.aws.region})`);
    } else {
      console.log(`[Storage] AWS S3 credentials not fully supplied in environment. Running with local S3 fallback folder: ${config.localStoragePath}`);
      if (!fs.existsSync(config.localStoragePath)) {
        fs.mkdirSync(config.localStoragePath, { recursive: true });
      }
    }
  }

  /**
   * Upload a buffer to S3 or local fallback
   */
  async upload({ key, buffer, mimeType, metadata = {} }) {
    if (this.isS3Configured && this.s3Client) {
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: buffer,
        ContentType: mimeType,
        Metadata: metadata
      });
      const response = await this.s3Client.send(command);
      return {
        key,
        etag: response.ETag,
        storageType: 's3',
        size: buffer.length
      };
    } else {
      // Local fallback simulation storing like S3
      const filePath = resolveSafeLocalPath(key);
      const fileDir = path.dirname(filePath);
      if (!fs.existsSync(fileDir)) {
        fs.mkdirSync(fileDir, { recursive: true });
      }
      fs.writeFileSync(filePath, buffer);
      return {
        key,
        etag: `"local-${Date.now()}"`,
        storageType: 'local_fallback',
        size: buffer.length
      };
    }
  }

  /**
   * Download a buffer from S3 or local fallback
   */
  async get({ key }) {
    if (this.isS3Configured && this.s3Client) {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key
      });
      const response = await this.s3Client.send(command);
      const streamToBuffer = async (stream) => {
        return new Promise((resolve, reject) => {
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => resolve(Buffer.concat(chunks)));
        });
      };
      const buffer = await streamToBuffer(response.Body);
      return {
        buffer,
        contentType: response.ContentType,
        contentLength: response.ContentLength || buffer.length
      };
    } else {
      const filePath = resolveSafeLocalPath(key);
      if (!fs.existsSync(filePath)) {
        throw new Error(`File not found: ${key}`);
      }
      const buffer = fs.readFileSync(filePath);
      return {
        buffer,
        contentLength: buffer.length
      };
    }
  }

  /**
   * Delete an object from S3 or local fallback
   */
  async delete({ key }) {
    if (this.isS3Configured && this.s3Client) {
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key
      });
      await this.s3Client.send(command);
    } else {
      const filePath = resolveSafeLocalPath(key);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    return { success: true };
  }

  /**
   * Generate a presigned direct download URL
   */
  async getPresignedDownloadUrl({ key, expiresIn = 3600 }) {
    if (this.isS3Configured && this.s3Client) {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key
      });
      return await getSignedUrl(this.s3Client, command, { expiresIn });
    }
    return `${config.appUrl}/api/v1/files/download/${encodeURIComponent(key)}`;
  }
}

module.exports = new StorageService();
