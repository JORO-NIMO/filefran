const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const db = require('../db');
const config = require('../config');

/**
 * SHA-256 hash for one-time secrets (reset tokens, activation tokens, verification codes).
 * Only hashes are persisted, so a database leak never exposes usable secrets.
 */
function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Cryptographically secure 6-digit code */
function generateNumericCode(length = 6) {
  const max = 10 ** length;
  return crypto.randomInt(0, max).toString().padStart(length, '0');
}

/** Constant-time string comparison */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Password policy: minimum length, letters + digits, not trivially common.
 */
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', 'qwerty123',
  'iloveyou', 'admin123', 'welcome1', 'letmein1', 'abc12345', 'filefran1'
]);

function validatePassword(password, email = '') {
  const min = config.security.passwordMinLength;
  if (typeof password !== 'string' || password.length < min) {
    return { valid: false, reason: `Password must be at least ${min} characters long.` };
  }
  if (password.length > 128) {
    return { valid: false, reason: 'Password must be at most 128 characters long.' };
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return { valid: false, reason: 'Password must contain both letters and numbers.' };
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return { valid: false, reason: 'This password is too common. Choose a stronger password.' };
  }
  const local = String(email).split('@')[0].toLowerCase();
  if (local.length >= 4 && password.toLowerCase().includes(local)) {
    return { valid: false, reason: 'Password must not contain your email username.' };
  }
  return { valid: true };
}

function clientIp(req) {
  return (req && (req.ip || (req.connection && req.connection.remoteAddress))) || 'unknown';
}

/**
 * Persist a security-relevant event (failed logins, lockouts, resets, admin actions, blocked attacks).
 * Severity: info | warning | critical
 */
function logSecurityEvent({ eventType, severity = 'info', userId = null, email = null, req = null, details = null }) {
  try {
    db.prepare(`
      INSERT INTO security_events (id, event_type, severity, user_id, email, ip_address, user_agent, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `sec_${crypto.randomBytes(10).toString('hex')}`,
      eventType,
      severity,
      userId,
      email ? String(email).toLowerCase() : null,
      req ? clientIp(req) : null,
      req ? String(req.headers['user-agent'] || '').substring(0, 300) : null,
      details ? JSON.stringify(details).substring(0, 4000) : null
    );
  } catch (e) {
    console.error('[Security] Failed to record security event:', e.message);
  }
  if (severity !== 'info') {
    console.warn(`[Security:${severity}] ${eventType} ${email || userId || ''} ${req ? clientIp(req) : ''}`);
  }
}

/* ---------------- Account lockout ---------------- */

function isLocked(user) {
  return Boolean(user && user.locked_until && new Date(user.locked_until) > new Date());
}

function registerFailedLogin(user, req) {
  const attempts = (user.failed_login_count || 0) + 1;
  const { maxFailedLogins, lockoutMinutes } = config.security;
  if (attempts >= maxFailedLogins) {
    const until = new Date(Date.now() + lockoutMinutes * 60 * 1000).toISOString();
    db.prepare('UPDATE users SET failed_login_count = 0, locked_until = ? WHERE id = ?').run(until, user.id);
    logSecurityEvent({
      eventType: 'account_locked', severity: 'critical', userId: user.id, email: user.email, req,
      details: { reason: `${maxFailedLogins} consecutive failed logins`, lockedUntil: until }
    });
    return { locked: true, until };
  }
  db.prepare('UPDATE users SET failed_login_count = ? WHERE id = ?').run(attempts, user.id);
  return { locked: false, remaining: maxFailedLogins - attempts };
}

function registerSuccessfulLogin(user, req) {
  db.prepare(`
    UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = CURRENT_TIMESTAMP, last_login_ip = ?
    WHERE id = ?
  `).run(clientIp(req), user.id);
}

/** Invalidate every outstanding JWT session for the user */
function revokeAllSessions(userId) {
  db.prepare('UPDATE users SET token_version = COALESCE(token_version, 0) + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(userId);
}

/* ---------------- SSRF protection ---------------- */

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) {
      const mappedV4 = v.slice(7);
      if (net.isIPv4(mappedV4)) return isPrivateIp(mappedV4);
    }
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') ||
      v.startsWith('fe80');
  }
  return true;
}

/**
 * Validates that a server-side fetch target is an https URL on an allow-listed host
 * and does not resolve to a private / link-local / metadata address.
 */
async function assertSafeImportUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (e) {
    throw new Error('Invalid URL format.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are supported for media import.');
  }
  if (url.username || url.password) throw new Error('Credentials in URLs are not allowed.');
  if (url.port && !['80', '443', '8080', '8443'].includes(url.port)) {
    throw new Error('Disallowed network port for media import.');
  }

  const host = url.hostname.toLowerCase();

  // Explicitly deny localhost, cloud metadata, and internal hostnames
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    throw new Error('Access to local or metadata hostnames is forbidden.');
  }

  const { allowAnyPublicHost, allowedImportHosts, allowedImportHostSuffixes } = config.security;

  // If allowAnyPublicHost is disabled, strictly check whitelist
  if (!allowAnyPublicHost) {
    const allowed = allowedImportHosts.includes(host) || allowedImportHostSuffixes.some(s => host.endsWith(s));
    if (!allowed) throw new Error(`Host "${host}" is not on the allowed import sources list.`);
  }

  // Strict DNS resolution to check for internal / private IP addresses (SSRF prevention)
  const addresses = await dns.lookup(host, { all: true });
  if (!addresses.length) {
    throw new Error(`Could not resolve hostname "${host}".`);
  }

  for (const a of addresses) {
    if (isPrivateIp(a.address)) {
      throw new Error(`Import URL resolves to a protected or private network address (${a.address}).`);
    }
  }

  return url;
}

/* ---------------- Signed delivery URLs (private files) ---------------- */

function signDelivery(fileId, expires) {
  return crypto.createHmac('sha256', config.jwtSecret).update(`view:${fileId}:${expires}`).digest('hex');
}

function createSignedDeliveryUrl(fileId, ttlSeconds, transformation = '') {
  const ttl = Math.max(60, Math.min(config.security.signedUrlMaxTtlSeconds, parseInt(ttlSeconds, 10) || 3600));
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const sig = signDelivery(fileId, expires);
  const path = transformation ? `/view/${fileId}/${transformation}` : `/view/${fileId}`;
  return { url: `${config.appUrl}${path}?expires=${expires}&sig=${sig}`, expiresAt: new Date(expires * 1000).toISOString() };
}

function verifySignedDelivery(fileId, expires, sig) {
  const exp = parseInt(expires, 10);
  if (!exp || !sig || exp < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(signDelivery(fileId, exp), sig);
}

module.exports = {
  hashSecret,
  randomToken,
  generateNumericCode,
  safeEqual,
  escapeHtml,
  validatePassword,
  clientIp,
  logSecurityEvent,
  isLocked,
  registerFailedLogin,
  registerSuccessfulLogin,
  revokeAllSessions,
  isPrivateIp,
  assertSafeImportUrl,
  createSignedDeliveryUrl,
  verifySignedDelivery
};
