const nodemailer = require('nodemailer');
const config = require('../config');
const { escapeHtml } = require('./security');

// Safe Spaces official mailer transport configuration
const mailHost = config.mail.host || 'smtp.zoho.com';
const mailPort = config.mail.port || 465;
const mailUser = config.mail.user || '';
const mailPass = config.mail.pass || '';
const isSecure = process.env.SMTP_SECURE !== undefined
  ? process.env.SMTP_SECURE === 'true'
  : mailPort === 465;

let transporter = null;

if (mailUser && mailPass) {
  transporter = nodemailer.createTransport({
    host: mailHost,
    port: mailPort,
    secure: isSecure,
    auth: {
      user: mailUser,
      pass: mailPass
    }
  });

  transporter.verify((err) => {
    if (err) {
      console.warn(`[EmailService] SMTP verification failed for ${mailHost}:${mailPort} (${mailUser}):`, err.message);
    } else {
      console.log(`[EmailService] SMTP transport verified successfully via ${mailHost}:${mailPort} (${mailUser})`);
    }
  });
} else {
  console.log('[EmailService] SMTP_USER or SMTP_PASS not set in environment. Operating in local log dispatch mode.');
}

const EMAIL_FROM = config.mail.from || '"Safe Spaces AI Hub - FileFran" <info@safespaceshub.com>';

/**
 * Sends an API key activation link to verify the owner before enabling API keys
 */
async function sendApiKeyActivationEmail(email, activationToken, apiKeyPrefix) {
  const activationUrl = `${config.appUrl}/api/v1/auth/activate-key?token=${activationToken}`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e4e4e7; border-radius: 8px; background-color: #ffffff;">
      <div style="display: flex; align-items: center; margin-bottom: 20px;">
        <h2 style="color: #09090b; margin: 0;">FileFran Cloud Infrastructure</h2>
      </div>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6;">
        Hello developer,<br><br>
        A request was made to activate a new FileFran API Key (<code>${escapeHtml(apiKeyPrefix)}...</code>). To ensure security and prevent unverified key generation, please click the link below to activate your API key:
      </p>
      <div style="margin: 25px 0;">
        <a href="${activationUrl}" style="background-color: #09090b; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 6px; font-weight: 600; font-size: 14px; display: inline-block;">
          Activate API Key Now &rarr;
        </a>
      </div>
      <p style="color: #71717a; font-size: 13px; line-height: 1.5;">
        Or copy and paste this verification URL into your browser:<br>
        <a href="${activationUrl}" style="color: #09090b;">${activationUrl}</a>
      </p>
      <hr style="border: none; border-top: 1px solid #e4e4e7; margin: 24px 0;">
      <p style="color: #a1a1aa; font-size: 12px; line-height: 1.5;">
        Governed under the Laws of the Republic of Uganda. Safe Spaces AI Innovation Hub - SMC Limited, Mbarara HQ.<br>
        <a href="https://safespaceshub.com/privacy" style="color: #71717a;">Privacy Policy</a> &bull; 
        <a href="https://safespaceshub.com/terms" style="color: #71717a;">Terms of Service</a>
      </p>
    </div>
  `;

  console.log(`[EmailService] API Key activation email dispatched to ${email} (prefix: ${apiKeyPrefix}...)`);

  if (transporter) {
    try {
      await transporter.sendMail({
        from: EMAIL_FROM,
        to: email,
        subject: 'Action Required: Activate your FileFran Developer API Key',
        html
      });
    } catch (e) {
      console.error('[EmailService] SMTP send error:', e.message);
    }
  }

  return { success: true, activationUrl };
}

/**
 * Sends a 6-digit verification code to confirm an email address prior to image/media operations
 */
async function sendUploadConfirmationCode(email, code) {
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e4e4e7; border-radius: 8px; background-color: #ffffff;">
      <h2 style="color: #09090b; margin: 0 0 16px 0;">FileFran Media Verification Code</h2>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6;">
        To verify your email address and authorize upload and transformation operations on FileFran, enter the following 6-digit confirmation code:
      </p>
      <div style="background-color: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 8px; padding: 18px; text-align: center; margin: 24px 0;">
        <span style="font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #09090b; font-family: monospace;">${escapeHtml(code)}</span>
      </div>
      <p style="color: #71717a; font-size: 13px;">
        This code is valid for 15 minutes. Once confirmed, your email will remain verified for continuous cloud operations.
      </p>
      <hr style="border: none; border-top: 1px solid #e4e4e7; margin: 24px 0;">
      <p style="color: #a1a1aa; font-size: 12px; line-height: 1.5;">
        Governed under the Laws of the Republic of Uganda. Safe Spaces AI Innovation Hub - SMC Limited, Mbarara HQ.<br>
        <a href="https://safespaceshub.com/privacy" style="color: #71717a;">Privacy Policy</a> &bull; 
        <a href="https://safespaceshub.com/terms" style="color: #71717a;">Terms of Service</a>
      </p>
    </div>
  `;

  console.log(`[EmailService] Upload confirmation code dispatched to ${email}.`);

  if (transporter) {
    try {
      await transporter.sendMail({
        from: EMAIL_FROM,
        to: email,
        subject: `Your FileFran Media Verification Code: ${code}`,
        html
      });
    } catch (e) {
      console.error('[EmailService] SMTP send error:', e.message);
    }
  }

  return { success: true, code };
}

/**
 * Sends a password recovery link or 6-digit reset token to a user
 */
async function sendPasswordResetEmail(email, resetToken, resetCode) {
  const resetUrl = `${config.appUrl}/?reset_token=${resetToken}&email=${encodeURIComponent(email)}`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e4e4e7; border-radius: 8px; background-color: #ffffff;">
      <h2 style="color: #09090b; margin: 0 0 16px 0;">Password Recovery Request</h2>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6;">
        We received a request to reset the password for your FileFran developer account (<strong>${escapeHtml(email)}</strong>).
      </p>
      <div style="background-color: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 8px; padding: 16px; text-align: center; margin: 20px 0;">
        <div style="font-size: 12px; text-transform: uppercase; color: #71717a; margin-bottom: 6px;">Recovery Code</div>
        <span style="font-size: 28px; font-weight: 700; letter-spacing: 5px; color: #09090b; font-family: monospace;">${escapeHtml(resetCode)}</span>
      </div>
      <div style="margin: 24px 0; text-align: center;">
        <a href="${resetUrl}" style="background-color: #09090b; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 6px; font-weight: 600; font-size: 14px; display: inline-block;">
          Reset Password Directly &rarr;
        </a>
      </div>
      <p style="color: #71717a; font-size: 13px;">
        This recovery code and link will expire in 30 minutes. If you did not request a password reset, you can safely ignore this email.
      </p>
      <hr style="border: none; border-top: 1px solid #e4e4e7; margin: 24px 0;">
      <p style="color: #a1a1aa; font-size: 12px; line-height: 1.5;">
        Governed under the Laws of the Republic of Uganda. Safe Spaces AI Innovation Hub - SMC Limited, Mbarara HQ.<br>
        <a href="https://safespaceshub.com/privacy" style="color: #71717a;">Privacy Policy</a> &bull; 
        <a href="https://safespaceshub.com/terms" style="color: #71717a;">Terms of Service</a>
      </p>
    </div>
  `;

  console.log(`[EmailService] Password recovery dispatched to ${email}.`);

  if (transporter) {
    try {
      await transporter.sendMail({
        from: EMAIL_FROM,
        to: email,
        subject: 'FileFran Password Recovery Code & Reset Link',
        html
      });
    } catch (e) {
      console.error('[EmailService] SMTP send error:', e.message);
    }
  }

  return { success: true };
}

/**
 * Sends custom or broadcast emails from Admin Hub to signed-up developers
 */
async function sendAdminDeveloperEmail({ recipients, subject, message }) {
  const formattedBody = escapeHtml(message).replace(/\n/g, '<br>');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e4e4e7; border-radius: 8px; background-color: #ffffff;">
      <div style="border-bottom: 1px solid #e4e4e7; padding-bottom: 14px; margin-bottom: 20px;">
        <strong style="color: #09090b; font-size: 16px;">Safe Spaces AI Hub &bull; FileFran Developer Dispatch</strong>
      </div>
      <h3 style="color: #09090b; margin: 0 0 14px 0;">${escapeHtml(subject)}</h3>
      <div style="color: #3f3f46; font-size: 15px; line-height: 1.65;">
        ${formattedBody}
      </div>
      <hr style="border: none; border-top: 1px solid #e4e4e7; margin: 26px 0;">
      <p style="color: #a1a1aa; font-size: 12px; line-height: 1.5;">
        Official Developer Communication from FileFran Cloud Infrastructure.<br>
        Governed under the Laws of the Republic of Uganda &bull; Safe Spaces AI Innovation Hub - SMC Limited, Mbarara HQ.<br>
        <a href="https://safespaceshub.com/privacy" style="color: #71717a;">Privacy Policy</a> &bull; 
        <a href="https://safespaceshub.com/terms" style="color: #71717a;">Terms of Service</a>
      </p>
    </div>
  `;

  let deliveredCount = 0;
  for (const email of recipients) {
    console.log(`[EmailService] Admin Dispatch to ${email} | Subject: "${subject}"`);
    if (transporter) {
      try {
        await transporter.sendMail({
          from: EMAIL_FROM,
          to: email,
          subject: `[FileFran] ${subject}`,
          html
        });
      } catch (e) {
        console.error(`[EmailService] Failed sending to ${email}:`, e.message);
      }
    }
    deliveredCount++;
  }

  return { success: true, deliveredCount };
}

module.exports = {
  sendApiKeyActivationEmail,
  sendUploadConfirmationCode,
  sendPasswordResetEmail,
  sendAdminDeveloperEmail
};
