const db = require('../db');
const config = require('../config');

class CreditService {
  computeUsageFromRow(account) {
    const bytesPerCredit = config.credits.bytesPerCredit;
    const totalBytesAllowed = Math.floor(account.credits_allocated * bytesPerCredit);
    const totalBytesUsed = account.bytes_consumed_total;
    const bytesRemaining = Math.max(0, totalBytesAllowed - totalBytesUsed);

    const creditsConsumed = (totalBytesUsed / bytesPerCredit);
    const creditsRemaining = Math.max(0, account.credits_allocated - creditsConsumed);

    const isRenewalExpired = account.renewal_date ? (new Date(account.renewal_date).getTime() < Date.now()) : false;
    const isOverCap = totalBytesUsed >= totalBytesAllowed;

    const isServiceAllowed = account.auto_allowed === 1 || (!isRenewalExpired && !isOverCap && account.status === 'active');

    return {
      userId: account.user_id,
      email: account.email,
      role: account.role,
      status: account.status,
      autoAllowed: Boolean(account.auto_allowed),
      subscriptionPlan: account.subscription_plan,
      renewalDate: account.renewal_date,
      isRenewalExpired,
      isOverCap,
      isServiceAllowed,
      creditsAllocated: Number(account.credits_allocated.toFixed(4)),
      creditsConsumed: Number(creditsConsumed.toFixed(4)),
      creditsRemaining: Number(creditsRemaining.toFixed(4)),
      bytesAllowed: totalBytesAllowed,
      bytesStored: account.bytes_stored,
      bytesEgress: account.bytes_egress,
      bytesConsumedTotal: totalBytesUsed,
      bytesRemaining,
      usagePercent: totalBytesAllowed > 0 ? Number(((totalBytesUsed / totalBytesAllowed) * 100).toFixed(2)) : 100
    };
  }

  /**
   * Get account status and calculate remaining credit allowance.
   * 1 Credit = 1 GB = 1,073,741,824 bytes.
   */
  getAccountUsage(userId) {
    const account = db.prepare(`
      SELECT a.*, u.email, u.company_name, u.role
      FROM accounts a
      JOIN users u ON u.id = a.user_id
      WHERE a.user_id = ?
    `).get(userId);

    if (!account) {
      throw new Error('Account not found');
    }

    return this.computeUsageFromRow(account);
  }

  /**
   * Verify if user has sufficient credit for an incoming operation of size deltaBytes
   */
  checkCreditCap(userId, incomingBytes = 0) {
    const usage = this.getAccountUsage(userId);

    if (!usage.isServiceAllowed) {
      if (usage.isRenewalExpired) {
        return {
          allowed: false,
          code: 'SUBSCRIPTION_EXPIRED',
          message: 'Account subscription has expired. Please renew on Whop.com or request admin auto-allow.'
        };
      }
      if (usage.isOverCap) {
        return {
          allowed: false,
          code: 'CREDIT_LIMIT_EXCEEDED',
          message: `Storage and bandwidth capped quota reached. Available: ${(usage.bytesRemaining / (1024*1024)).toFixed(2)} MB, required: ${(incomingBytes / (1024*1024)).toFixed(2)} MB.`
        };
      }
      return {
        allowed: false,
        code: 'ACCOUNT_INACTIVE',
        message: 'Account is not in an active operational state.'
      };
    }

    if (usage.autoAllowed) {
      // Auto allowed accounts have unrestricted operational capacity bypass
      return { allowed: true, usage };
    }

    if (usage.bytesRemaining < incomingBytes) {
      return {
        allowed: false,
        code: 'CREDIT_LIMIT_EXCEEDED',
        message: `Incoming file/operation of ${(incomingBytes / (1024*1024)).toFixed(2)} MB exceeds remaining credit limit of ${(usage.bytesRemaining / (1024*1024)).toFixed(2)} MB.`
      };
    }

    return { allowed: true, usage };
  }

  /**
   * Record consumption atomically (Storage or Egress)
   */
  recordConsumption({ userId, eventType, fileId, bytesDelta, ipAddress = null, userAgent = null }) {
    const isStorageChange = eventType === 'upload' || eventType === 'delete';
    const isEgress = eventType === 'download' || eventType === 'transform';

    const tx = db.transaction(() => {
      // 1. Insert audit log
      db.prepare(`
        INSERT INTO usage_logs (id, user_id, event_type, file_id, bytes_delta, ip_address, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        `log_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
        userId,
        eventType,
        fileId,
        bytesDelta,
        ipAddress,
        userAgent
      );

      // 2. Update account aggregates
      let storageDelta = 0;
      let egressDelta = 0;
      let totalDelta = 0;

      if (eventType === 'upload') {
        storageDelta = bytesDelta;
        totalDelta = bytesDelta;
      } else if (eventType === 'delete') {
        storageDelta = -bytesDelta; // Decrement stored bytes
        totalDelta = 0; // Total lifetime consumption doesn't decrease to prevent gaming, or can decrease stored cap
      } else if (isEgress) {
        egressDelta = bytesDelta;
        totalDelta = bytesDelta;
      }

      db.prepare(`
        UPDATE accounts
        SET
          bytes_stored = MAX(0, bytes_stored + ?),
          bytes_egress = bytes_egress + ?,
          bytes_consumed_total = bytes_consumed_total + ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE user_id = ?
      `).run(storageDelta, egressDelta, totalDelta, userId);
    });

    tx();
    return this.getAccountUsage(userId);
  }

  /**
   * Admin operation: Auto-allow an account without requiring active subscription payment
   */
  setAutoAllow(userId, autoAllowed = true, bonusCredits = 50.0) {
    const account = db.prepare('SELECT id, credits_allocated FROM accounts WHERE user_id = ?').get(userId);
    if (!account) {
      throw new Error('Target account not found');
    }

    const newCredits = Math.max(account.credits_allocated, bonusCredits);

    db.prepare(`
      UPDATE accounts
      SET auto_allowed = ?,
          status = 'active',
          credits_allocated = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE user_id = ?
    `).run(autoAllowed ? 1 : 0, newCredits, userId);

    return this.getAccountUsage(userId);
  }

  /**
   * Set subscription renewal date & plan (Admin or Whop webhook)
   */
  setRenewal({ userId, renewalDate, plan = 'pro', creditsAllocated = 50.0, whopMembershipId = null, whopPaymentId = null }) {
    db.prepare(`
      UPDATE accounts
      SET
        subscription_plan = ?,
        renewal_date = ?,
        credits_allocated = ?,
        whop_membership_id = COALESCE(?, whop_membership_id),
        whop_payment_id = COALESCE(?, whop_payment_id),
        status = 'active',
        updated_at = CURRENT_TIMESTAMP
      WHERE user_id = ?
    `).run(plan, renewalDate, creditsAllocated, whopMembershipId, whopPaymentId, userId);

    return this.getAccountUsage(userId);
  }
}

module.exports = new CreditService();
