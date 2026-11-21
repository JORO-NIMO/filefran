const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const config = require('./config');

// Route modules
const authRoutes = require('./routes/auth');
const filesRoutes = require('./routes/files');
const albumsRoutes = require('./routes/albums');
const deliveryRoutes = require('./routes/delivery');
const adminRoutes = require('./routes/admin');
const webhooksRoutes = require('./routes/webhooks');
const aiRoutes = require('./routes/ai');
const integrationsRoutes = require('./routes/integrations');
const marketplaceRoutes = require('./routes/marketplace');

const app = express();
app.set('trust proxy', 1);

// Security and CORS middleware
const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
if (config.appUrl && !allowedOrigins.includes(config.appUrl)) {
  allowedOrigins.push(config.appUrl);
}
if (config.nodeEnv !== 'production') {
  allowedOrigins.push('http://localhost:3000', 'http://127.0.0.1:3000');
}

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com", "https://apis.google.com", "https://www.gstatic.com", "https://cdn.jsdelivr.net"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      styleSrcAttr: ["'unsafe-inline'"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
      mediaSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: ["'self'", "https://accounts.google.com", "https://www.googleapis.com", "https://content.googleapis.com", "https://apis.google.com"],
      frameSrc: ["'self'", "https://accounts.google.com", "https://docs.google.com", "https://drive.google.com"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'self'"]
    }
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }, // Required for Google OAuth & Picker popups
  crossOriginEmbedderPolicy: false
}));

app.use('/api/v1', cors({
  origin: (origin, cb) => {
    // Allow same-origin / server-to-server / CLI requests with no Origin header
    if (!origin || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    return cb(new Error('CORS origin not allowed'), false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-KEY', 'X-FileFran-Admin-Key', 'X-License-Token']
}));

app.use('/view', cors({ origin: '*', methods: ['GET', 'HEAD', 'OPTIONS'] }));

// Cyber Defense: Rate Limiters against Brute Force, Credential Stuffing, and DDoS
const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60, // Limit each IP to 60 auth requests per 15 mins
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMIT_EXCEEDED',
    message: 'Too many authentication attempts from this IP. Please wait 15 minutes.'
  }
});

const apiRateLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMIT_EXCEEDED',
    message: 'API request rate limit exceeded. Please slow down.'
  }
});

const heavyOpsRateLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 30, // Limit CPU/bandwidth-intensive uploads, URL imports, and archive extractions
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMIT_EXCEEDED',
    message: 'Upload and media ingestion rate limit exceeded. Please wait a moment before retrying.'
  }
});

const deliveryRateLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 600, // High-throughput allowance for CDN media delivery while blocking volumetric floods
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMIT_EXCEEDED',
    message: 'Media delivery rate limit exceeded.'
  }
});

app.use('/api/v1/auth', authRateLimiter);
app.use('/api/v1/files/upload', heavyOpsRateLimiter);
app.use('/api/v1/integrations/import', heavyOpsRateLimiter);
app.use('/api/v1/integrations/google/migrate-all', heavyOpsRateLimiter);
app.use('/api/v1', apiRateLimiter);
app.use('/view', deliveryRateLimiter);

// Webhook payloads need raw buffer access for HMAC verification
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static frontend files (Branded for safespaceshub.com / filefran.safespaceshub.com)
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      // Ensure browser never executes stale HTML/JS
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// Health check endpoint (sanitized — no internal cloud backend leakage)
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'FileFran',
    domain: 'filefran.safespaceshub.com',
    timestamp: new Date().toISOString()
  });
});

// Developer API Endpoints
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/files', filesRoutes);
app.use('/api/v1/albums', albumsRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/webhooks', webhooksRoutes);
app.use('/api/v1/ai', aiRoutes);
app.use('/api/v1/integrations', integrationsRoutes);
app.use('/api/v1/integrations/google', integrationsRoutes); // Backwards compatibility alias
app.use('/api/v1/marketplace', marketplaceRoutes);

// Dedicated documentation route
app.get('/documentation', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'documentation.html'));
});

// Dedicated cookie policy route
app.get('/cookie-policy', (req, res) => {
  res.redirect(301, '/documentation#cookie-policy');
});

// Cloudinary-style delivery endpoint (Dynamic resizing, format conversion, PDF page slicing)
app.use('/view', deliveryRoutes);

// Catch-all route to serve the Single-Page Dashboard
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('[Unhandled Error]', err);
  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        error: 'FILE_TOO_LARGE',
        message: 'File size exceeds maximum allowable upload limit.'
      });
    }
    return res.status(400).json({
      error: err.code,
      message: err.message
    });
  }

  res.status(err.status || 500).json({
    error: err.code || 'INTERNAL_SERVER_ERROR',
    message: err.message || 'An unexpected error occurred.'
  });
});

if (require.main === module) {
  const server = app.listen(config.port, () => {
    console.log(`====================================================`);
    console.log(`🚀 FileFran Server running on port ${config.port}`);
    console.log(`🌐 Public Domain: ${config.appUrl}`);
    console.log(`📦 Allowed file categories: Images, PDF, Documents, Audio, Video`);
    console.log(`🛡️ 1GB Capped Consumption Engine & DDoS Shields: Activated`);
    console.log(`💳 Whop Billing & Webhook: /api/v1/webhooks/whop`);
    console.log(`====================================================`);
  });
  // Mitigate Slowloris / slow-body connection exhaustion attacks
  server.headersTimeout = 30000;
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 25000;
}

module.exports = app;
