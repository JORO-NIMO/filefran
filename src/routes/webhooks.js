const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const creditService = require('../services/credit');
const config = require('../config');
const security = require('../services/security');

/**
 * POST /api/v1/webhooks/whop
 * Handles real-time events from whop.com:
 * - membership.went_valid / payment.succeeded: activates plan, sets renewal date, credits 50GB
 * - membership.went_invalid / payment.failed: flags past_due or suspends non-auto-allowed accounts
 */
router.post('/whop', (req, res) => {
  const event = req.body;
  const signature = String(req.headers['x-whop-signature'] || req.headers['whop-signature'] || req.headers['webhook-signature'] || '').trim();

  if (!config.whop.webhookSecret) {
    if (config.nodeEnv === 'production') {
      console.error('[Whop Webhook] WHOP_WEBHOOK_SECRET is not configured in production.');
      return res.status(503).json({ error: 'WEBHOOK_NOT_CONFIGURED', message: 'Webhook verification secret is not configured.' });
    }
  } else {
    if (!signature) {
      security.logSecurityEvent({ eventType: 'webhook_missing_signature', severity: 'warning', req });
      return res.status(401).json({ error: 'MISSING_SIGNATURE', message: 'Webhook signature header required.' });
    }
    const payloadBuffer = req.rawBody && Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(JSON.stringify(event));
    const computedHex = crypto.createHmac('sha256', config.whop.webhookSecret)
      .update(payloadBuffer)
      .digest('hex');
    const normalizedSig = signature.replace(/^sha256=/i, '');
    if (!security.safeEqual(computedHex, normalizedSig)) {
      security.logSecurityEvent({ eventType: 'webhook_invalid_signature', severity: 'critical', req });
      return res.status(401).json({ error: 'INVALID_SIGNATURE' });
    }
  }

  const eventType = event.action || event.type || event.event;
  const data = event.data || event;

  console.log(`[Whop Webhook] Received event: ${eventType}`);

  // Idempotency: log webhook event
  const eventId = event.id || `whop_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const existing = db.prepare('SELECT id FROM webhook_events WHERE id = ?').get(eventId);
  if (existing) {
    return res.status(200).json({ received: true, note: 'Duplicate event skipped' });
  }

  db.prepare(`
    INSERT INTO webhook_events (id, source, event_type, payload_json, processed)
    VALUES (?, 'whop', ?, ?, 1)
  `).run(eventId, eventType || 'unknown', JSON.stringify(event));

  // Extract user email or metadata passed during Whop checkout
  const userEmail = data.email || (data.user && data.user.email) || (data.metadata && data.metadata.email);
  const membershipId = data.membership_id || data.id;
  const paymentId = data.payment_id;

  if (!userEmail) {
    console.log('[Whop Webhook] No user email found in webhook body. Event stored.');
    return res.status(200).json({ received: true, note: 'No user email attached' });
  }

  const user = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(userEmail);
  if (!user) {
    console.log(`[Whop Webhook] User with email ${userEmail} not yet registered in FileFran.`);
    return res.status(200).json({ received: true, note: 'User not registered yet' });
  }

  // Calculate 30-day renewal date
  const renewal = new Date();
  renewal.setDate(renewal.getDate() + config.credits.defaultPaidRenewalDays);

  if (
    eventType === 'membership.went_valid' ||
    eventType === 'payment.succeeded' ||
    eventType === 'subscription.created' ||
    eventType === 'subscription.renewed'
  ) {
    // Automatically credit 50GB (50 credits) and set renewal date
    creditService.setRenewal({
      userId: user.id,
      renewalDate: renewal.toISOString(),
      plan: 'pro_monthly',
      creditsAllocated: 50.0,
      whopMembershipId: membershipId,
      whopPaymentId: paymentId
    });
    console.log(`[Whop Webhook] Successfully renewed user ${userEmail} (50 GB allocated until ${renewal.toISOString()})`);
  } else if (
    eventType === 'membership.went_invalid' ||
    eventType === 'membership.cancelled' ||
    eventType === 'payment.failed'
  ) {
    // Check if account is auto-allowed by admin
    const account = db.prepare('SELECT auto_allowed FROM accounts WHERE user_id = ?').get(user.id);
    if (account && account.auto_allowed === 1) {
      console.log(`[Whop Webhook] User ${userEmail} payment failed/cancelled, but account is AUTO-ALLOWED by Admin. Keeping active.`);
    } else {
      db.prepare(`
        UPDATE accounts
        SET status = 'past_due', updated_at = CURRENT_TIMESTAMP
        WHERE user_id = ?
      `).run(user.id);
      console.log(`[Whop Webhook] User ${userEmail} marked past_due.`);
    }
  }

  return res.status(200).json({ received: true, processed: true });
});

module.exports = router;
