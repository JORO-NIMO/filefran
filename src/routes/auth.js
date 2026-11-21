const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const creditService = require('../services/credit');
const { authenticateJwt } = require('../middleware/auth');
const { validateActiveEmail } = require('../services/emailValidator');
const mailer = require('../services/mailer');
const security = require('../services/security');

/**
 * GET /api/v1/auth/public-config
 * Public settings for frontend integrations (Google Client ID, branding, etc.)
 */
router.get('/public-config', (req, res) => {
  res.json({
    googleClientId: (config.google?.clientId || process.env.GOOGLE_CLIENT_ID || '').trim(),
    googleApiKey: (config.google?.apiKey || process.env.GOOGLE_API_KEY || '').trim(),
    appUrl: config.appUrl,
    environment: config.nodeEnv
  });
});

/**
 * POST /api/v1/auth/register
 * Developer registration
 */
router.post('/register', async (req, res) => {
  const { email, password, companyName } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Email and password are required.' });
  }

  const pwCheck = security.validatePassword(password, email);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwCheck.reason });
  }

  // Active email verification (syntax, disposable blocklist, and live DNS MX record checks)
  const emailCheck = await validateActiveEmail(email);
  if (!emailCheck.valid) {
    return res.status(400).json({
      error: 'INVALID_EMAIL',
      message: `Registration rejected: ${emailCheck.reason}`
    });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existing) {
    return res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email already exists.' });
  }

  const userId = `usr_${crypto.randomBytes(10).toString('hex')}`;
  const accountId = `acc_${crypto.randomBytes(10).toString('hex')}`;
  const passwordHash = bcrypt.hashSync(password, 10);

  // Check programmatic Superadmin promotion rule (e.g. joronimo@safespaceshub.com)
  const isSuperAdminEmail = config.superAdmins.map(e => e.toLowerCase()).includes(normalizedEmail);
  const initialRole = isSuperAdminEmail ? 'superadmin' : 'developer';
  const isConfirmed = isSuperAdminEmail ? 1 : 1; // Programmatically confirmed
  const initialPlan = isSuperAdminEmail ? 'enterprise_superadmin' : 'starter';
  const initialCredits = isSuperAdminEmail ? 1000.0 : 1.0;
  const autoAllowed = isSuperAdminEmail ? 1 : 0;

  // Set default renewal date (10 years for superadmins, 14 days trial for devs)
  const renewalDate = new Date();
  if (isSuperAdminEmail) {
    renewalDate.setFullYear(renewalDate.getFullYear() + 10);
  } else {
    renewalDate.setDate(renewalDate.getDate() + 14);
  }

  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO users (id, email, password_hash, role, company_name, is_confirmed)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(userId, normalizedEmail, passwordHash, initialRole, companyName || (isSuperAdminEmail ? 'Safe Spaces Executive' : 'Developer'), isConfirmed);

    db.prepare(`
      INSERT INTO accounts (id, user_id, status, auto_allowed, subscription_plan, renewal_date, credits_allocated)
      VALUES (?, ?, 'active', ?, ?, ?, ?)
    `).run(accountId, userId, autoAllowed, initialPlan, renewalDate.toISOString(), initialCredits);

    // Generate initial live API Key for immediate developer use
    const rawApiKey = `ffran_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawApiKey).digest('hex');
    const keyPrefix = rawApiKey.substring(0, 15);

    db.prepare(`
      INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, is_activated)
      VALUES (?, ?, 'Default Live Key', ?, ?, 1)
    `).run(`key_${crypto.randomBytes(8).toString('hex')}`, userId, keyHash, keyPrefix);

    return rawApiKey;
  });

  const generatedKey = tx();

  const token = jwt.sign({ userId, email: normalizedEmail, role: initialRole, tokenVersion: 0 }, config.jwtSecret, { expiresIn: config.security.jwtExpiresIn || '7d' });

  return res.status(201).json({
    success: true,
    token,
    user: { id: userId, email: normalizedEmail, role: initialRole, companyName, isSuperAdmin: isSuperAdminEmail },
    apiKey: generatedKey,
    quota: {
      creditsAllocated: initialCredits,
      description: isSuperAdminEmail
        ? 'Super Admin activated: Auto-allowed unrestricted enterprise credits.'
        : '1 GB initial consumption allowance included.'
    }
  });
});

/**
 * POST /api/v1/auth/login
 * User & Admin login
 */
router.post('/login', (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Email and password required.' });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizedEmail);

  if (user && security.isLocked(user)) {
    security.logSecurityEvent({
      eventType: 'login_blocked_lockout',
      severity: 'warning',
      userId: user.id,
      email: normalizedEmail,
      req
    });
    return res.status(429).json({
      error: 'ACCOUNT_LOCKED',
      message: 'Account temporarily locked due to multiple failed sign-in attempts. Please try again in 15 minutes or reset your password.'
    });
  }

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    if (user) {
      security.registerFailedLogin(user, req);
    }
    security.logSecurityEvent({
      eventType: 'login_failed',
      severity: 'warning',
      email: normalizedEmail,
      req
    });
    return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Incorrect email or password.' });
  }

  if (user.is_banned === 1) {
    security.logSecurityEvent({
      eventType: 'login_blocked_banned',
      severity: 'critical',
      userId: user.id,
      email: normalizedEmail,
      req
    });
    return res.status(403).json({
      error: 'USER_BANNED',
      message: `Account suspended: ${user.ban_reason || 'Contact support'}`
    });
  }

  security.registerSuccessfulLogin(user, req);
  security.logSecurityEvent({
    eventType: 'login_success',
    severity: 'info',
    userId: user.id,
    email: normalizedEmail,
    req
  });

  // Programmatic Super Admin Promotion on Login / Confirmation
  const isSuperAdminEmail = config.superAdmins.map(e => e.toLowerCase()).includes(normalizedEmail);
  if (isSuperAdminEmail && user.role !== 'superadmin') {
    db.prepare("UPDATE users SET role = 'superadmin', is_confirmed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(user.id);
    db.prepare("UPDATE accounts SET auto_allowed = 1, subscription_plan = 'enterprise_superadmin', credits_allocated = MAX(credits_allocated, 1000.0) WHERE user_id = ?").run(user.id);
    user.role = 'superadmin';
    console.log(`[Auth] Auto-promoted ${normalizedEmail} to superadmin!`);
  }

  const token = jwt.sign({ userId: user.id, email: user.email, role: user.role, tokenVersion: user.token_version || 0 }, config.jwtSecret, { expiresIn: config.security.jwtExpiresIn || '7d' });

  const usage = creditService.getAccountUsage(user.id);

  return res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      companyName: user.company_name
    },
    usage
  });
});

/**
 * GET /api/v1/auth/me
 * Current user status & credits
 */
router.get('/me', authenticateJwt, (req, res) => {
  const usage = creditService.getAccountUsage(req.user.id);
  const keys = db.prepare('SELECT id, name, key_prefix, created_at, last_used_at, is_active FROM api_keys WHERE user_id = ?').all(req.user.id);

  return res.json({
    user: req.user,
    usage,
    apiKeys: keys,
    whopCheckoutUrl: config.whop.checkoutUrl
  });
});

/**
 * POST /api/v1/auth/api-keys
 * Create a new developer API Key
 * Requires activation email verification link
 */
router.post('/api-keys', authenticateJwt, async (req, res) => {
  const { name = 'API Key' } = req.body;
  const rawApiKey = `ffran_live_${crypto.randomBytes(24).toString('hex')}`;
  const keyHash = crypto.createHash('sha256').update(rawApiKey).digest('hex');
  const keyPrefix = rawApiKey.substring(0, 15);
  const keyId = `key_${crypto.randomBytes(8).toString('hex')}`;
  const activationToken = crypto.randomBytes(32).toString('hex');

  // Superadmins auto-activate; regular users must activate via email link
  const isSuperAdminEmail = config.superAdmins.map(e => e.toLowerCase()).includes(req.user.email.toLowerCase());
  const isActivated = isSuperAdminEmail ? 1 : 0;

  db.prepare(`
    INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, activation_token, is_activated)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(keyId, req.user.id, name, keyHash, keyPrefix, activationToken, isActivated);

  let activationNotice = 'API Key activated.';
  if (!isSuperAdminEmail) {
    await mailer.sendApiKeyActivationEmail(req.user.email, activationToken, keyPrefix);
    activationNotice = `An activation link has been sent to ${req.user.email}. You must click the activation link before this API key can perform operations.`;
  }

  return res.status(201).json({
    id: keyId,
    name,
    apiKey: rawApiKey,
    keyPrefix,
    isActivated: isActivated === 1,
    activationNotice,
    message: isSuperAdminEmail 
      ? 'API Key generated and active.'
      : 'API key created in PENDING state. Please verify via the activation link sent to your registered email.'
  });
});

/**
 * GET /api/v1/auth/activate-key
 * Activates an API key via verification link clicked by the user
 */
router.get('/activate-key', (req, res) => {
  const { token } = req.query;
  if (!token) {
    return res.status(400).send(`
      <html><body style="font-family:sans-serif; text-align:center; padding:50px;">
        <h2>Invalid Activation Request</h2>
        <p>No token provided.</p>
      </body></html>
    `);
  }

  const apiKey = db.prepare('SELECT id, key_prefix, is_activated FROM api_keys WHERE activation_token = ?').get(token);
  if (!apiKey) {
    return res.status(404).send(`
      <html><body style="font-family:sans-serif; text-align:center; padding:50px;">
        <h2>Activation Link Expired or Invalid</h2>
        <p>This API key activation token could not be found or has already been used.</p>
        <p><a href="/" style="color:#09090b; font-weight:bold;">Return to FileFran Dashboard &rarr;</a></p>
      </body></html>
    `);
  }

  db.prepare("UPDATE api_keys SET is_activated = 1, activation_token = NULL WHERE id = ?").run(apiKey.id);

  return res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>API Key Activated | FileFran</title>
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #fafafa; }
        .box { background: white; border: 1px solid #e4e4e7; border-radius: 12px; padding: 40px; max-width: 480px; width: 90%; text-align: center; box-shadow: 0 4px 12px rgba(0,0,0,0.05); }
        .icon { width: 48px; height: 48px; border-radius: 50%; background: #dcfce7; color: #166534; display: inline-flex; align-items: center; justify-content: center; font-size: 24px; margin-bottom: 20px; }
        h2 { margin: 0 0 10px 0; color: #09090b; }
        p { color: #52525b; font-size: 14px; line-height: 1.6; }
        .btn { display: inline-block; background: #09090b; color: white; padding: 10px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; margin-top: 20px; }
      </style>
    </head>
    <body>
      <div class="box">
        <div class="icon">&#10003;</div>
        <h2>API Key Activated!</h2>
        <p>Your API key (<code>${security.escapeHtml(apiKey.key_prefix)}...</code>) has been verified and is now fully active for all cloud storage, compression, and AI operations.</p>
        <a href="/" class="btn">Go to Dashboard</a>
      </div>
    </body>
    </html>
  `);
});

/**
 * POST /api/v1/auth/send-upload-code
 * Dispatches a 6-digit confirmation code to confirm the user's email address
 */
router.post('/send-upload-code', authenticateJwt, async (req, res) => {
  const code = security.generateNumericCode(6);
  const codeHash = security.hashSecret(`${req.user.id}:${code}`);
  const expires = new Date(Date.now() + config.security.verificationCodeTtlMinutes * 60 * 1000).toISOString();

  db.prepare(`
    UPDATE users 
    SET confirmation_code = ?, confirmation_code_expires = ?, confirmation_attempts = 0
    WHERE id = ?
  `).run(codeHash, expires, req.user.id);

  await mailer.sendUploadConfirmationCode(req.user.email, code);

  return res.json({
    success: true,
    message: `A 6-digit confirmation code has been sent to ${req.user.email}. Enter it to authorize operations.`
  });
});

/**
 * POST /api/v1/auth/confirm-code
 * Confirms the 6-digit code to permanently verify the email address
 */
router.post('/confirm-code', authenticateJwt, (req, res) => {
  const { code } = req.body;
  if (!code) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Verification code is required.' });
  }

  const user = db.prepare('SELECT confirmation_code, confirmation_code_expires, confirmation_attempts FROM users WHERE id = ?').get(req.user.id);
  if (!user || !user.confirmation_code) {
    return res.status(400).json({ error: 'INVALID_CODE', message: 'No active confirmation code. Request a new one.' });
  }

  if (new Date(user.confirmation_code_expires) < new Date()) {
    db.prepare('UPDATE users SET confirmation_code = NULL, confirmation_code_expires = NULL, confirmation_attempts = 0 WHERE id = ?').run(req.user.id);
    return res.status(400).json({ error: 'CODE_EXPIRED', message: 'Verification code has expired. Request a new one.' });
  }

  const candidateHash = security.hashSecret(`${req.user.id}:${String(code).trim()}`);
  if (!security.safeEqual(user.confirmation_code, candidateHash)) {
    const attempts = (user.confirmation_attempts || 0) + 1;
    if (attempts >= config.security.verificationMaxAttempts) {
      db.prepare('UPDATE users SET confirmation_code = NULL, confirmation_code_expires = NULL, confirmation_attempts = 0 WHERE id = ?').run(req.user.id);
      return res.status(429).json({ error: 'CODE_INVALIDATED', message: 'Too many invalid attempts. Please request a new confirmation code.' });
    }
    db.prepare('UPDATE users SET confirmation_attempts = ? WHERE id = ?').run(attempts, req.user.id);
    return res.status(400).json({ error: 'INVALID_CODE', message: 'Invalid confirmation code.' });
  }

  db.prepare(`
    UPDATE users 
    SET is_confirmed = 1, confirmation_code = NULL, confirmation_code_expires = NULL, confirmation_attempts = 0, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(req.user.id);

  return res.json({
    success: true,
    message: 'Email successfully confirmed! You are now authorized to perform all upload and media operations.'
  });
});

/**
 * POST /api/v1/auth/forgot-password
 * Automated password recovery: generates reset token and 6-digit code, dispatches email
 */
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Email address is required.' });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const user = db.prepare('SELECT id, email, is_banned FROM users WHERE email = ?').get(normalizedEmail);

  // Always return a generic 200 to prevent account enumeration attacks
  if (!user || user.is_banned === 1) {
    security.logSecurityEvent({
      eventType: 'password_reset_requested_unknown_or_banned',
      severity: 'info',
      email: normalizedEmail,
      req
    });
    return res.json({
      success: true,
      message: 'If an active account exists for this email, a password recovery code and link have been dispatched.'
    });
  }

  const resetToken = security.randomToken(24);
  const resetCode = security.generateNumericCode(6);
  const combinedHash = security.hashSecret(`${normalizedEmail}:${resetCode}`);
  const tokenHash = security.hashSecret(resetToken);
  const expires = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 mins

  // Store both code hash and token hash separated by pipe so either works
  db.prepare(`
    UPDATE users
    SET reset_token_hash = ?, reset_token_expires = ?, reset_attempts = 0, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(`${combinedHash}|${tokenHash}`, expires, user.id);

  await mailer.sendPasswordResetEmail(user.email, resetToken, resetCode);

  security.logSecurityEvent({
    eventType: 'password_reset_dispatched',
    severity: 'info',
    userId: user.id,
    email: user.email,
    req
  });

  return res.json({
    success: true,
    message: 'If an active account exists for this email, a password recovery code and link have been dispatched.'
  });
});

/**
 * POST /api/v1/auth/reset-password
 * Completes automated password reset via 6-digit recovery code OR reset link token
 */
router.post('/reset-password', (req, res) => {
  const { email, code, token, newPassword } = req.body;

  if (!email || !newPassword || (!code && !token)) {
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: 'Email, recovery code (or reset token), and a new password are required.'
    });
  }

  const pwCheck = security.validatePassword(newPassword, email);
  if (!pwCheck.valid) {
    return res.status(400).json({
      error: 'WEAK_PASSWORD',
      message: pwCheck.reason
    });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const user = db.prepare('SELECT id, email, reset_token_hash, reset_token_expires, reset_attempts FROM users WHERE email = ?').get(normalizedEmail);

  if (!user || !user.reset_token_hash || !user.reset_token_expires) {
    return res.status(400).json({ error: 'INVALID_RESET', message: 'Invalid or expired password recovery request.' });
  }

  if (new Date(user.reset_token_expires) < new Date()) {
    db.prepare('UPDATE users SET reset_token_hash = NULL, reset_token_expires = NULL, reset_attempts = 0 WHERE id = ?').run(user.id);
    return res.status(400).json({ error: 'RESET_EXPIRED', message: 'Your password recovery code has expired. Please request a new one.' });
  }

  const [storedCodeHash, storedTokenHash] = user.reset_token_hash.split('|');
  let valid = false;

  if (code) {
    const candidateCodeHash = security.hashSecret(`${normalizedEmail}:${String(code).trim()}`);
    valid = security.safeEqual(storedCodeHash, candidateCodeHash);
  } else if (token) {
    const candidateTokenHash = security.hashSecret(String(token).trim());
    valid = security.safeEqual(storedTokenHash || '', candidateTokenHash);
  }

  if (!valid) {
    const attempts = (user.reset_attempts || 0) + 1;
    if (attempts >= config.security.verificationMaxAttempts) {
      db.prepare('UPDATE users SET reset_token_hash = NULL, reset_token_expires = NULL, reset_attempts = 0 WHERE id = ?').run(user.id);
      security.logSecurityEvent({
        eventType: 'password_reset_burned_max_attempts',
        severity: 'critical',
        userId: user.id,
        email: normalizedEmail,
        req
      });
      return res.status(429).json({ error: 'RESET_INVALIDATED', message: 'Too many invalid recovery attempts. Please request a new reset code.' });
    }
    db.prepare('UPDATE users SET reset_attempts = ? WHERE id = ?').run(attempts, user.id);
    security.logSecurityEvent({
      eventType: 'password_reset_failed_invalid_code',
      severity: 'warning',
      userId: user.id,
      email: normalizedEmail,
      req
    });
    return res.status(400).json({ error: 'INVALID_RESET_CODE', message: 'Invalid recovery code or token.' });
  }

  const passwordHash = bcrypt.hashSync(newPassword, 10);
  db.prepare(`
    UPDATE users
    SET password_hash = ?, reset_token_hash = NULL, reset_token_expires = NULL, reset_attempts = 0,
        failed_login_count = 0, locked_until = NULL, is_confirmed = 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(passwordHash, user.id);

  security.revokeAllSessions(user.id);
  security.logSecurityEvent({
    eventType: 'password_reset_completed',
    severity: 'info',
    userId: user.id,
    email: normalizedEmail,
    req
  });

  return res.json({
    success: true,
    message: 'Your password has been successfully reset! You can now sign in with your new password.'
  });
});

/**
 * DELETE /api/v1/auth/api-keys/:id
 * Revoke developer API key
 */
router.delete('/api-keys/:id', authenticateJwt, (req, res) => {
  db.prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  return res.json({ success: true, message: 'API key revoked.' });
});

module.exports = router;
