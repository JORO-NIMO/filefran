const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const config = require('./config');

const dataDir = path.dirname(config.dbPath);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initSchema() {
  db.exec(`
    -- Users table
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'developer' CHECK(role IN ('admin', 'superadmin', 'developer')),
      company_name TEXT,
      is_confirmed INTEGER DEFAULT 0 CHECK(is_confirmed IN (0, 1)),
      confirmation_token TEXT,
      confirmation_code TEXT,
      confirmation_code_expires DATETIME,
      is_banned INTEGER DEFAULT 0 CHECK(is_banned IN (0, 1)),
      ban_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Accounts / Subscriptions & Capped Credit Status
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'active' CHECK(status IN ('active', 'past_due', 'suspended', 'cancelled')),
      
      -- Auto allow flag (set by admin to bypass subscription requirements)
      auto_allowed INTEGER DEFAULT 0 CHECK(auto_allowed IN (0, 1)),
      
      -- Renewal dates & Whop integration
      subscription_plan TEXT DEFAULT 'free',
      renewal_date DATETIME,
      whop_membership_id TEXT,
      whop_payment_id TEXT,
      
      -- Credit Allocation & Consumption Algorithm tracking (1 Credit = 1 GB = 1,073,741,824 bytes)
      credits_allocated REAL DEFAULT 1.0, -- Total credits available
      bytes_stored INTEGER DEFAULT 0,    -- Currently active storage bytes
      bytes_egress INTEGER DEFAULT 0,    -- Bandwidth downloaded bytes
      bytes_consumed_total INTEGER DEFAULT 0, -- Storage + Egress consumption
      
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- API Keys for Developers
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      activation_token TEXT,
      is_activated INTEGER DEFAULT 0 CHECK(is_activated IN (0, 1)),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_used_at DATETIME,
      is_active INTEGER DEFAULT 1 CHECK(is_active IN (0, 1)),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Stored Files (Images, PDF, Docs, Audio, Video)
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      sanitized_filename TEXT NOT NULL,
      file_category TEXT NOT NULL CHECK(file_category IN ('image', 'pdf', 'doc', 'audio', 'video')),
      mime_type TEXT NOT NULL,
      extension TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      storage_key TEXT NOT NULL, -- S3 object key or path
      public_url TEXT NOT NULL,
      etag TEXT,
      width INTEGER,
      height INTEGER,
      pages_count INTEGER,
      duration_seconds REAL, -- Media duration in seconds
      source_integration TEXT DEFAULT 'direct', -- 'direct', 'google_drive', 'google_photos', 'google_takeout'
      ai_metadata_json TEXT, -- Extracted AI features, palette, text extraction, visual analysis
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Media Chunks for Audio / Video Streaming and AI Ingestion
    CREATE TABLE IF NOT EXISTS media_chunks (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      start_seconds REAL NOT NULL,
      end_seconds REAL NOT NULL,
      duration_seconds REAL NOT NULL,
      storage_key TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      ai_features_json TEXT, -- Transcript, keyframe vectors, speech analysis
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE
    );

    -- File Transformations (Optimized formats, thumbnails, resized images)
    CREATE TABLE IF NOT EXISTS transformed_files (
      id TEXT PRIMARY KEY,
      original_file_id TEXT NOT NULL,
      transform_hash TEXT NOT NULL,
      params_json TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(original_file_id) REFERENCES files(id) ON DELETE CASCADE
    );

    -- Usage audit logs for every GB fraction consumed
    CREATE TABLE IF NOT EXISTS usage_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event_type TEXT NOT NULL, -- 'upload', 'download', 'transform', 'delete'
      file_id TEXT,
      bytes_delta INTEGER NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Webhook events (Idempotency and audit log for Whop.com)
    CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      source TEXT DEFAULT 'whop',
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      processed INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Ensure AI, duration, and migration columns exist on files table
  try {
    db.prepare("ALTER TABLE files ADD COLUMN duration_seconds REAL").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE files ADD COLUMN source_integration TEXT DEFAULT 'direct'").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE files ADD COLUMN ai_metadata_json TEXT").run();
  } catch (e) {}

  // Migrations for email confirmation codes & API key activation & security hardening
  try {
    db.prepare("ALTER TABLE users ADD COLUMN confirmation_code TEXT").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN confirmation_code_expires DATETIME").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN reset_token_hash TEXT").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN reset_token_expires DATETIME").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN failed_login_count INTEGER DEFAULT 0").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN locked_until DATETIME").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN last_login_at DATETIME").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN last_login_ip TEXT").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN confirmation_attempts INTEGER DEFAULT 0").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE users ADD COLUMN reset_attempts INTEGER DEFAULT 0").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE api_keys ADD COLUMN activation_token TEXT").run();
  } catch (e) {}
  try {
    db.prepare("ALTER TABLE api_keys ADD COLUMN is_activated INTEGER DEFAULT 0").run();
  } catch (e) {}

  // Ensure security_events and email_broadcasts tables exist
  db.exec(`
    CREATE TABLE IF NOT EXISTS security_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      severity TEXT DEFAULT 'info',
      user_id TEXT,
      email TEXT,
      ip_address TEXT,
      user_agent TEXT,
      details_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS email_broadcasts (
      id TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      recipient_mode TEXT NOT NULL, -- 'all', 'custom'
      recipients_count INTEGER NOT NULL,
      subject TEXT NOT NULL,
      body_preview TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Ensure media_chunks table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_chunks (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      start_seconds REAL NOT NULL,
      end_seconds REAL NOT NULL,
      duration_seconds REAL NOT NULL,
      storage_key TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      ai_features_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE
    );

    -- Albums & Collections table
    CREATE TABLE IF NOT EXISTS albums (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      cover_file_id TEXT,
      is_public INTEGER DEFAULT 0 CHECK(is_public IN (0, 1)),
      share_token TEXT UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(cover_file_id) REFERENCES files(id) ON DELETE SET NULL
    );

    -- Pivot table associating files with albums
    CREATE TABLE IF NOT EXISTS album_files (
      id TEXT PRIMARY KEY,
      album_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      position INTEGER DEFAULT 0,
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(album_id, file_id),
      FOREIGN KEY(album_id) REFERENCES albums(id) ON DELETE CASCADE,
      FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE
    );

    -- Multi-tenant Row-Level Security (RLS) performance indexes
    CREATE INDEX IF NOT EXISTS idx_files_user ON files(user_id);
    CREATE INDEX IF NOT EXISTS idx_files_user_created ON files(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_files_user_category ON files(user_id, file_category);
    CREATE INDEX IF NOT EXISTS idx_files_user_etag ON files(user_id, etag);
    CREATE INDEX IF NOT EXISTS idx_files_user_name_size ON files(user_id, original_filename, size_bytes);
    CREATE INDEX IF NOT EXISTS idx_transformed_files_hash ON transformed_files(transform_hash);
    CREATE INDEX IF NOT EXISTS idx_media_chunks_file_idx ON media_chunks(file_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_albums_user ON albums(user_id);
    CREATE INDEX IF NOT EXISTS idx_album_files_album ON album_files(album_id);
    CREATE INDEX IF NOT EXISTS idx_album_files_file ON album_files(file_id);
    CREATE INDEX IF NOT EXISTS idx_albums_share_token ON albums(share_token);
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
    CREATE INDEX IF NOT EXISTS idx_usage_logs_user ON usage_logs(user_id);

    -- AI Dataset Marketplace: Album purchases by AI companies
    CREATE TABLE IF NOT EXISTS album_ai_purchases (
      id TEXT PRIMARY KEY,
      album_id TEXT NOT NULL,
      buyer_id TEXT NOT NULL,
      seller_id TEXT NOT NULL,
      amount_paid REAL NOT NULL,
      payment_reference TEXT NOT NULL,
      license_token TEXT UNIQUE NOT NULL,
      purchased_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(album_id) REFERENCES albums(id) ON DELETE CASCADE,
      FOREIGN KEY(buyer_id) REFERENCES users(id),
      FOREIGN KEY(seller_id) REFERENCES users(id)
    );

    -- Creator earnings balance from AI model dataset training sales
    CREATE TABLE IF NOT EXISTS user_earnings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount REAL NOT NULL,
      source TEXT DEFAULT 'ai_dataset_sale',
      album_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_album_purchases_buyer ON album_ai_purchases(buyer_id);
    CREATE INDEX IF NOT EXISTS idx_album_purchases_album ON album_ai_purchases(album_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_album_purchases_payment_ref ON album_ai_purchases(payment_reference);
    CREATE INDEX IF NOT EXISTS idx_user_earnings_user ON user_earnings(user_id);
  `);

  // Migrations for AI dataset monetization columns on albums
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_monetization_enabled INTEGER DEFAULT 0").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_price_usd REAL DEFAULT 0.0").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_sample_preview_count INTEGER DEFAULT 3").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_license_terms TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_dataset_tags TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_evaluation_score REAL DEFAULT 0.0").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE albums ADD COLUMN ai_evaluation_json TEXT").run(); } catch (e) {}

  // Ensure default admin account exists
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@safespaceshub.com').toLowerCase().trim();
  const adminCheck = db.prepare("SELECT id FROM users WHERE LOWER(email) = ?").get(adminEmail);
  if (!adminCheck) {
    const adminId = 'usr_admin_safespaces';
    const adminPassword = process.env.ADMIN_PASSWORD || 'SafeSpacesAdmin2026!';
    const passwordHash = bcrypt.hashSync(adminPassword, 10);
    const initialRole = config.superAdmins.map(e => e.toLowerCase()).includes(adminEmail) ? 'superadmin' : 'admin';

    const insertAdmin = db.transaction(() => {
      db.prepare(`
        INSERT OR IGNORE INTO users (id, email, password_hash, role, company_name, is_confirmed)
        VALUES (?, ?, ?, ?, 'Safe Spaces AI Hub', 1)
      `).run(adminId, adminEmail, passwordHash, initialRole);

      const oneYearLater = new Date();
      oneYearLater.setFullYear(oneYearLater.getFullYear() + 10);

      db.prepare(`
        INSERT OR IGNORE INTO accounts (
          id, user_id, status, auto_allowed, subscription_plan, renewal_date, credits_allocated
        ) VALUES (?, ?, 'active', 1, 'enterprise_admin', ?, 1000.0)
      `).run('acc_admin_safespaces', adminId, oneYearLater.toISOString());
    });

    insertAdmin();
    console.log(`[Init] Ensured admin account: ${adminEmail}`);
  } else {
    // If user already exists, ensure admin or superadmin role
    const targetRole = config.superAdmins.map(e => e.toLowerCase()).includes(adminEmail) ? 'superadmin' : 'admin';
    db.prepare("UPDATE users SET role = ?, is_confirmed = 1 WHERE LOWER(email) = ?").run(targetRole, adminEmail);
  }
}

initSchema();

module.exports = db;
