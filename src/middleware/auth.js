const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const security = require('../services/security');

/**
 * Developer API Key Authentication Middleware
 * Developers pass: Authorization: Bearer ffran_live_... OR X-API-KEY: ffran_live_...
 */
function authenticateApiKey(req, res, next) {
  let rawKey = null;

  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    rawKey = authHeader.split(' ')[1];
  } else if (req.headers['x-api-key']) {
    rawKey = req.headers['x-api-key'];
  }

  if (!rawKey) {
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Missing API key. Provide via Header "Authorization: Bearer <key>" or "X-API-KEY: <key>".'
    });
  }

  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

  const apiKeyRow = db.prepare(`
    SELECT k.*, u.email, u.role, u.company_name, u.is_confirmed, u.is_banned, u.ban_reason
    FROM api_keys k
    JOIN users u ON u.id = k.user_id
    WHERE k.key_hash = ?
  `).get(keyHash);

  if (!apiKeyRow) {
    return res.status(401).json({
      error: 'INVALID_API_KEY',
      message: 'Provided API key is invalid.'
    });
  }

  if (apiKeyRow.is_banned === 1) {
    return res.status(403).json({
      error: 'USER_BANNED',
      message: `Account has been suspended for rule violations: ${apiKeyRow.ban_reason || 'Contact support'}`
    });
  }

  if (apiKeyRow.is_active !== 1) {
    return res.status(401).json({
      error: 'KEY_REVOKED',
      message: 'Provided API key has been revoked or deactivated.'
    });
  }

  // Enforce API Key Activation check (superadmins and pre-activated keys bypass)
  const isSuperAdminEmail = config.superAdmins.map(e => e.toLowerCase()).includes(apiKeyRow.email.toLowerCase());
  if (!isSuperAdminEmail && apiKeyRow.is_activated === 0) {
    return res.status(403).json({
      error: 'KEY_NOT_ACTIVATED',
      message: 'This API key has not been activated yet. Please click the activation link sent to your registered email.'
    });
  }

  // Update last used timestamp asynchronously
  db.prepare('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').run(apiKeyRow.id);

  req.user = {
    id: apiKeyRow.user_id,
    email: apiKeyRow.email,
    role: apiKeyRow.role,
    companyName: apiKeyRow.company_name,
    isConfirmed: apiKeyRow.is_confirmed === 1,
    apiKeyId: apiKeyRow.id
  };

  next();
}

/**
 * JWT Authentication for Admin & Developer Web Dashboard (also supports Admin Master Key)
 */
function authenticateJwt(req, res, next) {
  // Check for Admin Master Key for remote CLI / automation from other computers
  const masterKeyHeader = req.headers['x-filefran-admin-key'];
  const authHeader = req.headers['authorization'];
  let bearerToken = null;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    bearerToken = authHeader.split(' ')[1];
  }

  const configuredMasterKey = config.security?.adminMasterKey;
  if (
    configuredMasterKey &&
    configuredMasterKey.length >= 24 &&
    typeof masterKeyHeader === 'string' &&
    security.safeEqual(masterKeyHeader, configuredMasterKey)
  ) {
    security.logSecurityEvent({
      eventType: 'admin_master_key_used',
      severity: 'warning',
      email: 'admin@safespaceshub.com',
      req,
      details: { path: req.originalUrl, method: req.method }
    });
    req.user = {
      id: 'usr_admin_safespaces',
      email: 'admin@safespaceshub.com',
      role: 'superadmin',
      companyName: 'Safe Spaces AI Hub',
      isConfirmed: true
    };
    return next();
  }

  let token = bearerToken;
  if (!token && req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }

  if (!token) {
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Authentication token required.'
    });
  }

  try {
    const decoded = jwt.verify(token, config.jwtSecret);
    const user = db.prepare('SELECT id, email, role, company_name, is_confirmed, is_banned, ban_reason, token_version FROM users WHERE id = ?').get(decoded.userId);
    if (!user) {
      return res.status(401).json({ error: 'USER_NOT_FOUND', message: 'User does not exist.' });
    }
    if ((decoded.tokenVersion ?? 0) !== (user.token_version ?? 0)) {
      return res.status(401).json({ error: 'SESSION_REVOKED', message: 'Session has been revoked. Please sign in again.' });
    }
    if (user.is_banned === 1) {
      return res.status(403).json({
        error: 'USER_BANNED',
        message: `Account has been suspended for rule violations: ${user.ban_reason || 'Contact support'}`
      });
    }
    req.user = user;
    req.user.isConfirmed = user.is_confirmed === 1;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'SESSION_EXPIRED', message: 'Invalid or expired session token. Please sign in again.' });
  }
}

/**
 * Role-Based Access Control: Admin or Superadmin
 */
function requireAdmin(req, res, next) {
  if (!req.user || !['admin', 'superadmin'].includes(req.user.role)) {
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Access restricted to administrators and superadmins only.'
    });
  }
  next();
}

/**
 * Flexible authenticator that accepts either JWT (Dashboard) or API Key (Developer requests)
 */
function authenticateAny(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ffran_')) {
    return authenticateApiKey(req, res, next);
  }
  if (req.headers['x-api-key']) {
    return authenticateApiKey(req, res, next);
  }
  return authenticateJwt(req, res, next);
}

/**
 * Optional authentication: Populates req.user if a valid token/key is provided,
 * otherwise proceeds as guest without throwing errors.
 */
function authenticateOptional(req, res, next) {
  const authHeader = req.headers['authorization'];
  const apiKeyHeader = req.headers['x-api-key'];
  const cookieToken = req.cookies && req.cookies.token;

  if (!authHeader && !apiKeyHeader && !cookieToken) {
    req.user = null;
    return next();
  }

  // Intercept res.status to allow guest fallback on invalid token
  const originalStatus = res.status;
  const originalJson = res.json;

  let responded = false;
  const mockRes = {
    status: function(code) {
      return {
        json: function() {
          req.user = null;
          if (!responded) {
            responded = true;
            next();
          }
        }
      };
    }
  };

  authenticateAny(req, mockRes, () => {
    if (!responded) {
      responded = true;
      next();
    }
  });
}

module.exports = {
  authenticateApiKey,
  authenticateJwt,
  requireAdmin,
  authenticateAny,
  authenticateOptional
};
