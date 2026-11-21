const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const storage = require('../services/storage');
const creditService = require('../services/credit');
const config = require('../config');
const mailer = require('../services/mailer');
const security = require('../services/security');
const { authenticateJwt, requireAdmin } = require('../middleware/auth');

/**
 * All routes here require Admin JWT authentication
 */
router.use(authenticateJwt, requireAdmin);

/**
 * GET /api/v1/admin/overview
 * System-wide statistics
 */
router.get('/overview', (req, res) => {
  const usersCount = db.prepare('SELECT COUNT(*) as c FROM users WHERE role = ?').get('developer').c;
  const autoAllowedCount = db.prepare('SELECT COUNT(*) as c FROM accounts WHERE auto_allowed = 1').get().c;
  const filesCount = db.prepare('SELECT COUNT(*) as c FROM files').get().c;
  const totalStorage = db.prepare('SELECT COALESCE(SUM(bytes_stored), 0) as s FROM accounts').get().s;
  const totalEgress = db.prepare('SELECT COALESCE(SUM(bytes_egress), 0) as e FROM accounts').get().e;
  const totalCreditsAllocated = db.prepare('SELECT COALESCE(SUM(credits_allocated), 0) as ca FROM accounts').get().ca;

  return res.json({
    metrics: {
      developersCount: usersCount,
      autoAllowedAccounts: autoAllowedCount,
      totalFiles: filesCount,
      totalStorageBytes: totalStorage,
      totalStorageFormatted: `${(totalStorage / (1024*1024*1024)).toFixed(3)} GB`,
      totalEgressBytes: totalEgress,
      totalEgressFormatted: `${(totalEgress / (1024*1024*1024)).toFixed(3)} GB`,
      totalCreditsAllocated
    }
  });
});

/**
 * GET /api/v1/admin/accounts
 * List all developer accounts with subscription, renewal date, and 1GB credit capped status
 */
router.get('/accounts', (req, res) => {
  const accounts = db.prepare(`
    SELECT
      u.id as user_id,
      u.email,
      u.role,
      u.company_name,
      u.is_banned,
      u.ban_reason,
      u.failed_login_count,
      u.locked_until,
      u.created_at,
      a.id as account_id,
      a.status,
      a.auto_allowed,
      a.subscription_plan,
      a.renewal_date,
      a.credits_allocated,
      a.bytes_stored,
      a.bytes_egress,
      a.bytes_consumed_total,
      (SELECT COUNT(*) FROM files f WHERE f.user_id = u.id) as files_count
    FROM users u
    JOIN accounts a ON a.user_id = u.id
    WHERE u.role NOT IN ('admin', 'superadmin')
    ORDER BY u.created_at DESC
  `).all();

  const formatted = accounts.map(acc => {
    const usage = creditService.computeUsageFromRow(acc);
    return {
      ...acc,
      auto_allowed: Boolean(acc.auto_allowed),
      is_banned: Boolean(acc.is_banned),
      usage
    };
  });

  return res.json({ accounts: formatted });
});

/**
 * POST /api/v1/admin/accounts/:userId/auto-allow
 * Toggle or set auto allow status for accounts without subscription
 */
router.post('/accounts/:userId/auto-allow', (req, res) => {
  try {
    const { userId } = req.params;
    const { autoAllowed = true, bonusCredits = 50.0 } = req.body;

    const updatedUsage = creditService.setAutoAllow(userId, autoAllowed, parseFloat(bonusCredits));

    return res.json({
      success: true,
      message: autoAllowed
        ? 'Account has been auto-allowed without requiring subscription!'
        : 'Auto-allow status removed. Standard subscription rules apply.',
      usage: updatedUsage
    });
  } catch (err) {
    return res.status(400).json({ error: 'AUTO_ALLOW_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/admin/accounts/:userId/set-renewal
 * Set or adjust custom renewal date and plan
 */
router.post('/accounts/:userId/set-renewal', (req, res) => {
  try {
    const { userId } = req.params;
    const { renewalDate, plan = 'pro', creditsAllocated = 50.0 } = req.body;

    if (!renewalDate) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'renewalDate (ISO string or timestamp) is required.' });
    }

    const updatedUsage = creditService.setRenewal({
      userId,
      renewalDate: new Date(renewalDate).toISOString(),
      plan,
      creditsAllocated: parseFloat(creditsAllocated)
    });

    return res.json({
      success: true,
      message: `Renewal date set to ${renewalDate}`,
      usage: updatedUsage
    });
  } catch (err) {
    return res.status(400).json({ error: 'SET_RENEWAL_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/admin/accounts/:userId/adjust-credits
 * Directly adjust credit allocation (in GBs)
 */
router.post('/accounts/:userId/adjust-credits', (req, res) => {
  try {
    const { userId } = req.params;
    const { credits } = req.body;

    const parsedCredits = parseFloat(credits);
    if (!Number.isFinite(parsedCredits) || parsedCredits < 0 || parsedCredits > 1000000) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Valid positive credits number required.' });
    }

    db.prepare('UPDATE accounts SET credits_allocated = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?')
      .run(parsedCredits, userId);

    const updatedUsage = creditService.getAccountUsage(userId);
    return res.json({
      success: true,
      message: `Credits updated to ${credits} GB`,
      usage: updatedUsage
    });
  } catch (err) {
    return res.status(400).json({ error: 'UPDATE_CREDITS_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/admin/users/:userId/ban
 * Ban or unban a user who violates system rules
 */
router.post('/users/:userId/ban', (req, res) => {
  try {
    const { userId } = req.params;
    const { ban = true, reason = 'Violation of platform usage policy' } = req.body;

    const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'USER_NOT_FOUND', message: 'Target user not found.' });
    }
    if (targetUser.role === 'admin' || targetUser.role === 'superadmin') {
      return res.status(400).json({ error: 'FORBIDDEN', message: 'Cannot ban an administrator or superadmin account.' });
    }

    db.prepare(`
      UPDATE users
      SET is_banned = ?, ban_reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(ban ? 1 : 0, ban ? reason : null, userId);

    // If banning, revoke all active API keys immediately
    if (ban) {
      db.prepare('UPDATE api_keys SET is_active = 0 WHERE user_id = ?').run(userId);
    } else {
      db.prepare('UPDATE api_keys SET is_active = 1 WHERE user_id = ?').run(userId);
    }

    return res.json({
      success: true,
      message: ban ? `User banned: ${reason}` : 'User unbanned and restored.',
      is_banned: Boolean(ban)
    });
  } catch (err) {
    return res.status(500).json({ error: 'BAN_ACTION_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/admin/users/:userId/issue-token
 * Issue out a dedicated developer API token/key directly from admin panel
 */
router.post('/users/:userId/issue-token', (req, res) => {
  try {
    const { userId } = req.params;
    const { name = 'Admin Issued Key' } = req.body;

    const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(userId);
    if (!user) {
      return res.status(404).json({ error: 'USER_NOT_FOUND', message: 'Target user not found.' });
    }

    const rawApiKey = `ffran_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawApiKey).digest('hex');
    const keyPrefix = rawApiKey.substring(0, 15);
    const keyId = `key_${crypto.randomBytes(8).toString('hex')}`;

    db.prepare(`
      INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, is_activated)
      VALUES (?, ?, ?, ?, ?, 1)
    `).run(keyId, userId, name, keyHash, keyPrefix);

    security.logSecurityEvent({
      eventType: 'admin_issued_api_key',
      severity: 'info',
      userId: req.user.id,
      email: user.email,
      req,
      details: { targetUserId: userId, keyId }
    });

    return res.status(201).json({
      success: true,
      id: keyId,
      name,
      apiKey: rawApiKey,
      keyPrefix,
      message: `Token generated and issued to ${user.email}.`
    });
  } catch (err) {
    return res.status(500).json({ error: 'ISSUE_TOKEN_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/admin/email-developers
 * Send broadcast email to all signed-up developers OR targeted custom developers
 */
router.post('/email-developers', async (req, res) => {
  try {
    const { mode = 'all', customEmails, recipients: bodyRecipients, subject, message } = req.body;

    if (!subject || !message) {
      return res.status(400).json({
        error: 'BAD_REQUEST',
        message: 'Email subject and message body are required.'
      });
    }

    let recipients = [];

    if (mode === 'all') {
      // First try developers, fallback to all non-banned users so admins can test broadcasts
      let rows = db.prepare(`
        SELECT email FROM users
        WHERE is_banned = 0 AND role NOT IN ('admin', 'superadmin')
      `).all();

      if (rows.length === 0) {
        rows = db.prepare('SELECT email FROM users WHERE is_banned = 0').all();
      }
      recipients = rows.map(r => r.email);
    } else if (mode === 'custom') {
      const raw = customEmails || bodyRecipients || [];
      const list = Array.isArray(raw)
        ? raw
        : String(raw).split(',').map(s => s.trim()).filter(Boolean);

      if (list.length === 0) {
        return res.status(400).json({
          error: 'BAD_REQUEST',
          message: 'Please specify at least one recipient email address.'
        });
      }
      recipients = list;
    } else {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Invalid recipient mode.' });
    }

    if (recipients.length === 0) {
      return res.status(400).json({
        error: 'NO_RECIPIENTS',
        message: 'No registered accounts found matching the recipient criteria.'
      });
    }

    const maxRecipients = config.mail.maxBroadcastRecipients || 5000;
    if (recipients.length > maxRecipients) {
      return res.status(400).json({
        error: 'TOO_MANY_RECIPIENTS',
        message: `Broadcast exceeds maximum allowed recipients (${maxRecipients}).`
      });
    }

    const dispatchResult = await mailer.sendAdminDeveloperEmail({
      recipients,
      subject: subject.trim(),
      message: message.trim()
    });

    const broadcastId = `bcast_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO email_broadcasts (id, admin_id, recipient_mode, recipients_count, subject, body_preview)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      broadcastId,
      req.user.id,
      mode,
      dispatchResult.deliveredCount,
      subject.trim(),
      message.trim().substring(0, 200)
    );

    security.logSecurityEvent({
      eventType: 'admin_email_broadcast',
      severity: 'info',
      userId: req.user.id,
      email: req.user.email,
      req,
      details: { mode, count: dispatchResult.deliveredCount, subject: subject.trim() }
    });

    return res.json({
      success: true,
      deliveredCount: dispatchResult.deliveredCount,
      recipients,
      message: `Successfully dispatched email "${subject.trim()}" to ${dispatchResult.deliveredCount} developer(s).`
    });
  } catch (err) {
    return res.status(500).json({ error: 'EMAIL_DISPATCH_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/admin/security-events
 * Cyber defense & security event log for Admin Hub
 */
router.get('/security-events', (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
  const events = db.prepare(`
    SELECT id, event_type, severity, user_id, email, ip_address, user_agent, details_json, created_at
    FROM security_events
    ORDER BY created_at DESC
    LIMIT ?
  `).all(limit);

  const broadcasts = db.prepare(`
    SELECT id, recipient_mode, recipients_count, subject, body_preview, created_at
    FROM email_broadcasts
    ORDER BY created_at DESC
    LIMIT 20
  `).all();

  return res.json({ events, broadcasts });
});

/**
 * POST /api/v1/admin/users/:userId/unlock
 * Clear brute-force lockout on a user account
 */
router.post('/users/:userId/unlock', (req, res) => {
  const { userId } = req.params;
  db.prepare('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?').run(userId);
  security.logSecurityEvent({
    eventType: 'admin_unlocked_user',
    severity: 'info',
    userId: req.user.id,
    req,
    details: { unlockedUserId: userId }
  });
  return res.json({ success: true, message: 'User account lockout cleared.' });
});

/**
 * GET /api/v1/admin/activity-logs
 * Real-time moderation feed of all uploads, downloads, and transforms
 */
router.get('/activity-logs', (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
  const logs = db.prepare(`
    SELECT
      l.id,
      l.event_type,
      l.bytes_delta,
      l.ip_address,
      l.user_agent,
      l.created_at,
      u.email,
      f.original_filename,
      f.file_category
    FROM usage_logs l
    JOIN users u ON u.id = l.user_id
    LEFT JOIN files f ON f.id = l.file_id
    ORDER BY l.created_at DESC
    LIMIT ?
  `).all(limit);

  return res.json({ logs });
});

/**
 * GET /api/v1/admin/system/status
 * Remote server diagnostics, resource consumption, and health
 */
router.get('/system/status', (req, res) => {
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const loadAvg = os.loadavg();
  const uptimeSeconds = os.uptime();
  const processUptimeSeconds = process.uptime();

  // SQLite DB stats
  let dbSizeBytes = 0;
  try {
    const stats = fs.statSync(config.dbPath);
    dbSizeBytes = stats.size;
  } catch (e) {}

  const counts = {
    users: db.prepare('SELECT COUNT(*) as c FROM users WHERE role = ?').get('developer').c,
    admins: db.prepare("SELECT COUNT(*) as c FROM users WHERE role IN ('admin', 'superadmin')").get().c,
    files: db.prepare('SELECT COUNT(*) as c FROM files').get().c,
    albums: db.prepare('SELECT COUNT(*) as c FROM albums').get().c,
    transformedFiles: db.prepare('SELECT COUNT(*) as c FROM transformed_files').get().c,
    securityEvents: db.prepare('SELECT COUNT(*) as c FROM security_events').get().c
  };

  return res.json({
    status: 'healthy',
    system: {
      platform: os.platform(),
      arch: os.arch(),
      hostname: os.hostname(),
      nodeVersion: process.version,
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model || 'Generic CPU',
      loadAvg: [loadAvg[0].toFixed(2), loadAvg[1].toFixed(2), loadAvg[2].toFixed(2)],
      systemUptimeFormatted: `${Math.floor(uptimeSeconds / 86400)}d ${Math.floor((uptimeSeconds % 86400) / 3600)}h ${Math.floor((uptimeSeconds % 3600) / 60)}m`,
      processUptimeFormatted: `${Math.floor(processUptimeSeconds / 3600)}h ${Math.floor((processUptimeSeconds % 3600) / 60)}m ${Math.floor(processUptimeSeconds % 60)}s`
    },
    memory: {
      totalBytes: totalMem,
      usedBytes: usedMem,
      freeBytes: freeMem,
      totalFormatted: `${(totalMem / (1024 * 1024 * 1024)).toFixed(2)} GB`,
      usedFormatted: `${(usedMem / (1024 * 1024 * 1024)).toFixed(2)} GB`,
      freeFormatted: `${(freeMem / (1024 * 1024 * 1024)).toFixed(2)} GB`,
      processRss: `${(process.memoryUsage().rss / (1024 * 1024)).toFixed(1)} MB`
    },
    database: {
      path: config.dbPath,
      sizeFormatted: `${(dbSizeBytes / (1024 * 1024)).toFixed(2)} MB`,
      counts
    }
  });
});

/**
 * GET /api/v1/admin/system/logs
 * Retrieve recent application and security logs for remote inspection
 */
router.get('/system/logs', (req, res) => {
  const lines = Math.min(500, Math.max(10, parseInt(req.query.lines || '100', 10)));
  const secEvents = db.prepare(`
    SELECT event_type, severity, email, ip_address, details_json, created_at
    FROM security_events
    ORDER BY created_at DESC
    LIMIT ?
  `).all(lines);

  const actLogs = db.prepare(`
    SELECT l.event_type, l.bytes_delta, l.ip_address, l.created_at, u.email
    FROM usage_logs l
    JOIN users u ON u.id = l.user_id
    ORDER BY l.created_at DESC
    LIMIT ?
  `).all(lines);

  return res.json({
    timestamp: new Date().toISOString(),
    securityEvents: secEvents,
    activityLogs: actLogs
  });
});

/**
 * GET /api/v1/admin/system/backup
 * Download full live SQLite database snapshot
 */
router.get('/system/backup', (req, res) => {
  try {
    const backupDir = path.join(path.dirname(config.dbPath), 'backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFilename = `filefran_db_backup_${timestamp}.sqlite`;
    const backupFilePath = path.join(backupDir, backupFilename);

    // Use better-sqlite3 native safe vacuum backup
    db.backup(backupFilePath)
      .then(() => {
        security.logSecurityEvent({
          eventType: 'admin_downloaded_db_backup',
          severity: 'info',
          userId: req.user.id,
          req
        });

        res.setHeader('Content-Type', 'application/x-sqlite3');
        res.setHeader('Content-Disposition', `attachment; filename="${backupFilename}"`);
        const fileStream = fs.createReadStream(backupFilePath);
        fileStream.pipe(res);
        fileStream.on('close', () => {
          // Cleanup temporary backup file after download
          try { fs.unlinkSync(backupFilePath); } catch (e) {}
        });
      })
      .catch((err) => {
        console.error('[Backup Error]', err);
        return res.status(500).json({ error: 'BACKUP_FAILED', message: err.message });
      });
  } catch (err) {
    return res.status(500).json({ error: 'BACKUP_ERROR', message: err.message });
  }
});

/**
 * POST /api/v1/admin/system/clear-cache
 * Flush all generated transformed file variants to free space
 */
router.post('/system/clear-cache', async (req, res) => {
  try {
    const transforms = db.prepare('SELECT storage_key FROM transformed_files').all();
    for (const t of transforms) {
      try {
        await storage.delete({ key: t.storage_key });
      } catch (e) {}
    }
    const result = db.prepare('DELETE FROM transformed_files').run();

    security.logSecurityEvent({
      eventType: 'admin_cleared_transform_cache',
      severity: 'info',
      userId: req.user.id,
      req,
      details: { deletedTransformsCount: result.changes }
    });

    return res.json({
      success: true,
      message: `Cleared ${result.changes} cached transformation variants.`
    });
  } catch (err) {
    return res.status(500).json({ error: 'CLEAR_CACHE_FAILED', message: err.message });
  }
});

/**
 * POST /api/v1/admin/system/restart
 * Remote restart trigger (Docker / systemd automatically restarts container on exit)
 */
router.post('/system/restart', (req, res) => {
  security.logSecurityEvent({
    eventType: 'admin_triggered_server_restart',
    severity: 'warn',
    userId: req.user.id,
    req
  });

  res.json({
    success: true,
    message: 'FileFran server is gracefully restarting in 1 second. Please wait ~3 seconds before reconnecting.'
  });

  setTimeout(() => {
    console.log('[Remote Admin] Service restart triggered by administrator.');
    process.exit(0);
  }, 1000);
});

module.exports = router;
