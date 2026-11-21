#!/usr/bin/env node

/**
 * FileFran Remote Server Management CLI
 * Allows administrators to manage FileFran from ANY computer (Windows, macOS, Linux).
 *
 * Usage:
 *   node bin/filefran-admin.js status
 *   node bin/filefran-admin.js users
 *   node bin/filefran-admin.js set-tier user@company.com pro 50
 *   node bin/filefran-admin.js unlock user@company.com
 *   node bin/filefran-admin.js ban user@company.com "Reason"
 *   node bin/filefran-admin.js unban user@company.com
 *   node bin/filefran-admin.js email "Title" "Body message"
 *   node bin/filefran-admin.js backup [output_filename.sqlite]
 *   node bin/filefran-admin.js logs 100
 *   node bin/filefran-admin.js clear-cache
 *   node bin/filefran-admin.js restart
 *
 * Environment variables:
 *   FILEFRAN_HOST: e.g. https://filefran.safespaceshub.com (default)
 *   FILEFRAN_KEY: Admin master key or admin JWT token
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const host = process.env.FILEFRAN_HOST || 'https://filefran.safespaceshub.com';
const adminKey = process.env.FILEFRAN_KEY || process.env.ADMIN_MASTER_KEY;

if (!adminKey) {
  console.error('Error: FILEFRAN_KEY or ADMIN_MASTER_KEY environment variable is required.');
  process.exit(1);
}

function request(method, endpoint, data = null, isBinary = false) {
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(endpoint, host);
    const isHttps = fullUrl.protocol === 'https:';
    const client = isHttps ? https : http;

    const headers = {
      'User-Agent': 'FileFran-Remote-Admin-CLI/2.0',
      'X-FileFran-Admin-Key': adminKey
    };

    let postBody = null;
    if (data) {
      postBody = JSON.stringify(data);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(postBody);
    }

    const req = client.request({
      hostname: fullUrl.hostname,
      port: fullUrl.port || (isHttps ? 443 : 80),
      path: fullUrl.pathname + fullUrl.search,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        if (isBinary) {
          return resolve({ status: res.statusCode, headers: res.headers, buffer });
        }
        const text = buffer.toString('utf-8');
        try {
          const json = JSON.parse(text);
          resolve({ status: res.statusCode, data: json });
        } catch (e) {
          resolve({ status: res.statusCode, text });
        }
      });
    });

    req.on('error', reject);
    if (postBody) req.write(postBody);
    req.end();
  });
}

function printHelp() {
  console.log(`
========================================================================
FileFran Remote Administration CLI
Host: ${host}
========================================================================
Commands:
  status                                 Show system health, CPU, RAM, storage
  users                                  List all developer accounts & tiers
  set-tier <email> <plan> [gb]           Update plan (starter, growth, pro, business, enterprise)
  unlock <email>                         Clear brute-force login lockout
  ban <email> [reason]                   Suspend developer account
  unban <email>                          Lift suspension on developer account
  email "Subject" "Body" [recipients]    Broadcast email to developers
  backup [save_path]                     Download full SQLite database backup
  logs [lines]                           Show recent security & activity logs
  clear-cache                            Flush cached transformation variants
  restart                                Gracefully restart FileFran service
========================================================================
Set FILEFRAN_HOST and FILEFRAN_KEY environment variables to target another server.
`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = (args[0] || '').toLowerCase();

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    process.exit(0);
  }

  try {
    switch (command) {
      case 'status': {
        const res = await request('GET', '/api/v1/admin/system/status');
        if (res.status !== 200) {
          console.error(`[Error ${res.status}]`, res.data || res.text);
          process.exit(1);
        }
        const s = res.data;
        console.log(`\n--- System Diagnostics ---`);
        console.log(`Status:         ${s.status.toUpperCase()}`);
        console.log(`Hostname:       ${s.system.hostname} (${s.system.platform} ${s.system.arch})`);
        console.log(`Node.js:        ${s.system.nodeVersion}`);
        console.log(`CPU:            ${s.system.cpuModel} (${s.system.cpuCount} cores) - Load: ${s.system.loadAvg.join(', ')}`);
        console.log(`RAM:            ${s.memory.usedFormatted} used / ${s.memory.totalFormatted} total (${s.memory.freeFormatted} free)`);
        console.log(`Process RSS:    ${s.memory.processRss}`);
        console.log(`System Uptime:  ${s.system.systemUptimeFormatted}`);
        console.log(`Process Uptime: ${s.system.processUptimeFormatted}`);
        console.log(`Database:       ${s.database.sizeFormatted}`);
        console.log(`Total Users:    ${s.database.counts.users} developers, ${s.database.counts.admins} admins`);
        console.log(`Total Files:    ${s.database.counts.files} files, ${s.database.counts.albums} albums\n`);
        break;
      }

      case 'users': {
        const res = await request('GET', '/api/v1/admin/accounts');
        if (res.status !== 200) {
          console.error(`[Error ${res.status}]`, res.data || res.text);
          process.exit(1);
        }
        console.log(`\nTotal Developer Accounts: ${res.data.accounts.length}`);
        console.log(`---------------------------------------------------------------------------------------------------`);
        console.log(`ID | Email | Plan | Quota | Used | Locked | Banned`);
        console.log(`---------------------------------------------------------------------------------------------------`);
        for (const acc of res.data.accounts) {
          const usedGb = (acc.bytes_consumed_total / (1024 * 1024 * 1024)).toFixed(3);
          const isLocked = acc.locked_until && new Date(acc.locked_until) > new Date() ? 'YES' : 'NO';
          const isBanned = acc.is_banned ? 'BANNED' : 'ACTIVE';
          console.log(`${acc.user_id} | ${acc.email} | ${(acc.subscription_plan || 'starter').toUpperCase()} | ${acc.credits_allocated}GB | ${usedGb}GB | Locked:${isLocked} | ${isBanned}`);
        }
        console.log(`---------------------------------------------------------------------------------------------------\n`);
        break;
      }

      case 'set-tier': {
        const email = args[1];
        const plan = args[2] || 'pro';
        const gb = args[3] || (plan === 'starter' ? 1 : (plan === 'growth' ? 10 : (plan === 'pro' ? 50 : 100)));
        if (!email) {
          console.error('Usage: filefran-admin set-tier <email> <starter|growth|pro|business|enterprise> [gb]');
          process.exit(1);
        }

        // Find user by email
        const accRes = await request('GET', '/api/v1/admin/accounts');
        const user = accRes.data.accounts.find(a => a.email.toLowerCase() === email.toLowerCase());
        if (!user) {
          console.error(`User with email "${email}" not found.`);
          process.exit(1);
        }

        const d = new Date();
        d.setDate(d.getDate() + 30);
        const res = await request('POST', `/api/v1/admin/accounts/${user.user_id}/set-renewal`, {
          plan,
          creditsAllocated: gb,
          renewalDate: d.toISOString().split('T')[0]
        });
        console.log(res.data.message || 'Tier updated successfully.');
        break;
      }

      case 'unlock': {
        const email = args[1];
        if (!email) {
          console.error('Usage: filefran-admin unlock <email>');
          process.exit(1);
        }
        const accRes = await request('GET', '/api/v1/admin/accounts');
        const user = accRes.data.accounts.find(a => a.email.toLowerCase() === email.toLowerCase());
        if (!user) {
          console.error(`User with email "${email}" not found.`);
          process.exit(1);
        }
        const res = await request('POST', `/api/v1/admin/users/${user.user_id}/unlock`);
        console.log(res.data.message || 'Account unlocked.');
        break;
      }

      case 'ban': {
        const email = args[1];
        const reason = args.slice(2).join(' ') || 'Violation of platform usage policy';
        if (!email) {
          console.error('Usage: filefran-admin ban <email> [reason]');
          process.exit(1);
        }
        const accRes = await request('GET', '/api/v1/admin/accounts');
        const user = accRes.data.accounts.find(a => a.email.toLowerCase() === email.toLowerCase());
        if (!user) {
          console.error(`User with email "${email}" not found.`);
          process.exit(1);
        }
        const res = await request('POST', `/api/v1/admin/users/${user.user_id}/ban`, { ban: true, reason });
        console.log(res.data.message || 'Account banned.');
        break;
      }

      case 'unban': {
        const email = args[1];
        if (!email) {
          console.error('Usage: filefran-admin unban <email>');
          process.exit(1);
        }
        const accRes = await request('GET', '/api/v1/admin/accounts');
        const user = accRes.data.accounts.find(a => a.email.toLowerCase() === email.toLowerCase());
        if (!user) {
          console.error(`User with email "${email}" not found.`);
          process.exit(1);
        }
        const res = await request('POST', `/api/v1/admin/users/${user.user_id}/ban`, { ban: false });
        console.log(res.data.message || 'Account unbanned.');
        break;
      }

      case 'email': {
        const subject = args[1];
        const message = args[2];
        const recipientsRaw = args[3];
        if (!subject || !message) {
          console.error('Usage: filefran-admin email "Subject" "Message" [recipient1@company.com,recipient2@org.ug]');
          process.exit(1);
        }
        const mode = recipientsRaw ? 'custom' : 'all';
        const recipients = recipientsRaw ? recipientsRaw.split(',').map(s => s.trim()) : [];
        const res = await request('POST', '/api/v1/admin/email-developers', { mode, recipients, subject, message });
        console.log(res.data.message || 'Email dispatch completed.');
        break;
      }

      case 'backup': {
        const outputPath = args[1] || `filefran_backup_${Date.now()}.sqlite`;
        console.log(`Downloading database snapshot to ${outputPath}...`);
        const res = await request('GET', '/api/v1/admin/system/backup', null, true);
        if (res.status === 200) {
          fs.writeFileSync(outputPath, res.buffer);
          console.log(`Backup saved successfully! Size: ${(res.buffer.length / (1024 * 1024)).toFixed(2)} MB (${outputPath})`);
        } else {
          console.error('Backup download failed:', res.buffer.toString());
        }
        break;
      }

      case 'logs': {
        const lines = parseInt(args[1] || '50', 10);
        const res = await request('GET', `/api/v1/admin/system/logs?lines=${lines}`);
        if (res.status !== 200) {
          console.error('Failed to load logs:', res.data);
          process.exit(1);
        }
        console.log(`\n--- Security Events (Last ${lines}) ---`);
        for (const ev of res.data.securityEvents || []) {
          console.log(`[${ev.created_at}] [${ev.severity.toUpperCase()}] ${ev.event_type} - User: ${ev.email || 'anon'} (${ev.ip_address})`);
        }
        console.log(`\n--- Activity Logs (Last ${lines}) ---`);
        for (const l of res.data.activityLogs || []) {
          console.log(`[${l.created_at}] ${l.event_type} - User: ${l.email} (${(Math.abs(l.bytes_delta)/1024).toFixed(1)} KB)`);
        }
        console.log('');
        break;
      }

      case 'clear-cache': {
        const res = await request('POST', '/api/v1/admin/system/clear-cache');
        console.log(res.data.message || 'Cache cleared.');
        break;
      }

      case 'restart': {
        console.log('Triggering remote server restart...');
        const res = await request('POST', '/api/v1/admin/system/restart');
        console.log(res.data.message || 'Server restarting.');
        break;
      }

      default:
        console.error(`Unknown command: "${command}". Run "filefran-admin help" for usage.`);
        process.exit(1);
    }
  } catch (err) {
    console.error('Command failed:', err.message);
    process.exit(1);
  }
}

main();