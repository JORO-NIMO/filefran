const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const path = require('path');
const axios = require('axios');
const AdmZip = require('adm-zip');
const db = require('../db');
const config = require('../config');
const storage = require('../services/storage');
const aiDatasetEvaluator = require('../services/aiDatasetEvaluator');
const { authenticateAny, authenticateOptional } = require('../middleware/auth');

/**
 * GET /api/v1/marketplace/datasets
 * Catalog of public AI training datasets available for evaluation and licensing.
 * Strictly filters out private non-monetized albums (RLS enforced).
 */
router.get('/datasets', authenticateOptional, (req, res) => {
  try {
    const albums = db.prepare(`
      SELECT a.id, a.title, a.description, a.ai_price_usd, a.ai_evaluation_score,
             a.ai_evaluation_json, a.ai_dataset_tags, a.ai_sample_preview_count,
             a.created_at, u.company_name, u.email as creator_email,
             COUNT(af.file_id) as files_count,
             COALESCE(SUM(f.size_bytes), 0) as total_size_bytes
      FROM albums a
      JOIN users u ON a.user_id = u.id
      LEFT JOIN album_files af ON a.id = af.album_id
      LEFT JOIN files f ON af.file_id = f.id
      WHERE a.ai_monetization_enabled = 1
      GROUP BY a.id
      ORDER BY a.ai_evaluation_score DESC, a.created_at DESC
    `).all();

    const datasets = albums.map(a => {
      let evalData = null;
      if (a.ai_evaluation_json) {
        try { evalData = JSON.parse(a.ai_evaluation_json); } catch (e) { }
      }
      if (!evalData) {
        try { evalData = aiDatasetEvaluator.evaluateAlbum(a.id); } catch (e) { }
      }

      // Check if current user has already purchased this dataset
      let isPurchased = false;
      if (req.user) {
        const purchase = db.prepare(`
          SELECT id FROM album_ai_purchases WHERE album_id = ? AND buyer_id = ?
        `).get(a.id, req.user.id);
        isPurchased = !!purchase || a.creator_email === req.user.email;
      }

      return {
        id: a.id,
        title: a.title,
        description: a.description || 'Curated high-quality dataset evaluated for AI model training.',
        priceUsd: a.ai_price_usd || (evalData ? evalData.suggestedPriceUsd : 10.0),
        qualityScore: a.ai_evaluation_score || (evalData ? evalData.qualityScore : 75),
        filesCount: a.files_count,
        totalSizeBytes: a.total_size_bytes,
        totalSizeFormatted: a.total_size_bytes < 1024 * 1024
          ? `${(a.total_size_bytes / 1024).toFixed(1)} KB`
          : `${(a.total_size_bytes / (1024 * 1024)).toFixed(2)} MB`,
        tags: a.ai_dataset_tags ? a.ai_dataset_tags.split(',').map(s => s.trim()) : (evalData ? evalData.tags : []),
        creator: a.company_name || 'Verified Creator',
        samplePreviews: evalData ? evalData.samplePreviews : [],
        targetDomains: evalData ? evalData.targetDomains : [],
        isPurchased,
        createdAt: a.created_at
      };
    });

    return res.json({ datasets });
  } catch (err) {
    return res.status(500).json({ error: 'MARKETPLACE_ERROR', message: err.message });
  }
});

/**
 * GET /api/v1/marketplace/datasets/:albumId
 * Detailed dataset evaluation report, metrics, and preview samples
 */
router.get('/datasets/:albumId', authenticateOptional, (req, res) => {
  try {
    const { albumId } = req.params;
    const album = db.prepare(`
      SELECT a.*, u.company_name, u.email as creator_email
      FROM albums a
      JOIN users u ON a.user_id = u.id
      WHERE a.id = ? AND a.ai_monetization_enabled = 1
    `).get(albumId);

    if (!album) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Dataset not found or not open for AI licensing.' });
    }

    const evaluation = aiDatasetEvaluator.evaluateAlbum(albumId);

    let isPurchased = false;
    let licenseToken = null;
    if (req.user) {
      if (req.user.id === album.user_id) {
        isPurchased = true;
      } else {
        const purchase = db.prepare(`
          SELECT license_token FROM album_ai_purchases WHERE album_id = ? AND buyer_id = ?
        `).get(albumId, req.user.id);
        if (purchase) {
          isPurchased = true;
          licenseToken = purchase.license_token;
        }
      }
    }

    return res.json({
      album: {
        id: album.id,
        title: album.title,
        description: album.description,
        creator: album.company_name,
        priceUsd: album.ai_price_usd || evaluation.suggestedPriceUsd,
        licenseTerms: album.ai_license_terms || 'Commercial AI Training & Model Weights License',
        isPurchased,
        licenseToken
      },
      evaluation
    });
  } catch (err) {
    return res.status(500).json({ error: 'EVALUATION_ERROR', message: err.message });
  }
});

/**
 * POST /api/v1/marketplace/datasets/:albumId/purchase
 * Purchase an album dataset for commercial AI model training.
 * Transfers funds/credits to seller, records purchase, and returns license token.
 */
router.post('/datasets/:albumId/purchase', authenticateAny, async (req, res) => {
  try {
    const { albumId } = req.params;
    const { paymentReference } = req.body;

    const album = db.prepare('SELECT * FROM albums WHERE id = ? AND ai_monetization_enabled = 1').get(albumId);
    if (!album) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Dataset not available for AI purchase.' });
    }

    if (album.user_id === req.user.id) {
      return res.status(400).json({ error: 'OWNER_PURCHASE', message: 'You are the creator of this dataset.' });
    }

    // Check if already purchased
    const existing = db.prepare('SELECT id, license_token FROM album_ai_purchases WHERE album_id = ? AND buyer_id = ?').get(albumId, req.user.id);
    if (existing) {
      return res.json({
        success: true,
        message: 'Dataset already licensed to your account.',
        licenseToken: existing.license_token,
        downloadUrl: `/api/v1/marketplace/datasets/${albumId}/export?token=${existing.license_token}`
      });
    }

    const price = album.ai_price_usd > 0 ? album.ai_price_usd : 10.0;

    // Require verified payment via Whop API before issuing license or crediting earnings
    if (!paymentReference || typeof paymentReference !== 'string') {
      return res.status(402).json({
        error: 'PAYMENT_REQUIRED',
        message: 'A verified paymentReference from checkout is required to license this dataset.'
      });
    }

    if (!config.whop.apiKey) {
      return res.status(503).json({
        error: 'BILLING_NOT_CONFIGURED',
        message: 'Payment verification gateway is not configured.'
      });
    }

    const trimmedRef = paymentReference.trim();
    const reusedRef = db.prepare('SELECT id FROM album_ai_purchases WHERE payment_reference = ?').get(trimmedRef);
    if (reusedRef) {
      return res.status(409).json({
        error: 'PAYMENT_REFERENCE_USED',
        message: 'This payment reference has already been redeemed.'
      });
    }

    // Verify payment status and amount with Whop API
    const verifyRes = await axios.get(`https://api.whop.com/api/v5/company/payments/${encodeURIComponent(trimmedRef)}`, {
      headers: { Authorization: `Bearer ${config.whop.apiKey}` },
      timeout: 15000
    });
    const payment = verifyRes.data;
    const paidAmount = Number(payment?.final_amount ?? payment?.subtotal ?? payment?.amount ?? 0);
    if (!payment || payment.status !== 'paid' || paidAmount < price) {
      return res.status(402).json({
        error: 'PAYMENT_NOT_VERIFIED',
        message: 'Payment reference could not be verified as paid for the required amount.'
      });
    }

    const licenseToken = `lic_ai_${crypto.randomBytes(16).toString('hex')}`;
    const purchaseId = `pur_${crypto.randomBytes(8).toString('hex')}`;
    const earningId = `earn_${crypto.randomBytes(8).toString('hex')}`;
    const ref = trimmedRef;

    // Execute transaction: record purchase and credit seller earnings
    const purchaseTx = db.transaction(() => {
      db.prepare(`
        INSERT INTO album_ai_purchases (id, album_id, buyer_id, seller_id, amount_paid, payment_reference, license_token)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(purchaseId, albumId, req.user.id, album.user_id, price, ref, licenseToken);

      // 90% revenue to creator, 10% platform fee
      const creatorEarnings = Math.round(price * 0.90 * 100) / 100;
      db.prepare(`
        INSERT INTO user_earnings (id, user_id, amount, source, album_id)
        VALUES (?, ?, ?, 'ai_dataset_sale', ?)
      `).run(earningId, album.user_id, creatorEarnings, albumId);
    });

    purchaseTx();

    return res.status(201).json({
      success: true,
      message: 'Dataset successfully purchased and licensed for AI model training!',
      purchaseId,
      licenseToken,
      amountPaid: price,
      exportUrl: `/api/v1/marketplace/datasets/${albumId}/export?token=${licenseToken}`
    });
  } catch (err) {
    return res.status(500).json({ error: 'PURCHASE_FAILED', message: err.message });
  }
});

/**
 * GET /api/v1/marketplace/datasets/:albumId/export
 * One-click high-speed bulk export of all dataset assets, AI training manifest, and legal license.
 * Requires caller to be the album creator OR have a valid licenseToken / active purchase.
 */
router.get('/datasets/:albumId/export', authenticateOptional, async (req, res) => {
  try {
    const { albumId } = req.params;
    const token = req.query.token || req.headers['x-license-token'];

    const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
    if (!album) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Album not found.' });
    }

    // Verify Authorization: caller is owner OR caller purchased with valid token
    let isAuthorized = false;
    if (req.user && req.user.id === album.user_id) {
      isAuthorized = true;
    } else if (token) {
      const purchase = db.prepare('SELECT * FROM album_ai_purchases WHERE album_id = ? AND license_token = ?').get(albumId, token);
      if (purchase) isAuthorized = true;
    } else if (req.user) {
      const purchase = db.prepare('SELECT * FROM album_ai_purchases WHERE album_id = ? AND buyer_id = ?').get(albumId, req.user.id);
      if (purchase) isAuthorized = true;
    }

    if (!isAuthorized) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'You have not licensed this AI training dataset. Please complete purchase to export full-resolution assets.'
      });
    }

    const files = db.prepare(`
      SELECT f.*, af.position
      FROM album_files af
      JOIN files f ON af.file_id = f.id
      WHERE af.album_id = ?
      ORDER BY af.position ASC
    `).all(albumId);

    if (files.length === 0) {
      return res.status(400).json({ error: 'EMPTY_DATASET', message: 'This album contains no assets to export.' });
    }

    // Prepare ZIP archive via AdmZip
    const zipFilename = `FileFran_AIDataset_${album.title.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}.zip`;
    const zip = new AdmZip();

    // 1. Add AI Training Manifest JSON
    const trainingManifest = {
      datasetId: album.id,
      datasetTitle: album.title,
      description: album.description,
      licenseToken: token || 'OWNER_EXPORT',
      governingLaw: 'The Copyright and Neighbouring Rights Act, 2006 (Republic of Uganda)',
      exportTimestamp: new Date().toISOString(),
      totalAssets: files.length,
      items: files.map(f => {
        let aiMeta = null;
        if (f.ai_metadata_json) {
          try { aiMeta = JSON.parse(f.ai_metadata_json); } catch (e) { }
        }
        return {
          id: f.id,
          filename: f.original_filename,
          category: f.file_category,
          mimeType: f.mime_type,
          sizeBytes: f.size_bytes,
          width: f.width,
          height: f.height,
          durationSeconds: f.duration_seconds,
          tags: aiMeta?.tags || [],
          ocrExtractedText: aiMeta?.ocrText || null,
          features: aiMeta || null
        };
      })
    };
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(trainingManifest, null, 2), 'utf8'));

    // 2. Add Commercial Legal License
    const licenseText = `================================================================================
COMMERCIAL AI MODEL TRAINING & WEIGHTS LICENSE
================================================================================
Dataset Title: ${album.title}
Dataset ID: ${album.id}
License Token: ${token || 'OWNER_EXPORT'}
Governing Law: Laws of the Republic of Uganda (The Copyright and Neighbouring Rights Act, 2006)
Platform: FileFran Cloud Infrastructure (SafeSpacesHub.com)

TERMS OF GRANT:
1. Grant of License: The Licensor grants the Licensee a non-exclusive, worldwide,
   perpetual license to ingest, tokenize, train, fine-tune, and embed the media assets
   contained in this package into artificial intelligence models and neural network weights.
2. Model Weights Ownership: The Licensee retains full intellectual property ownership
   over any resulting trained neural network model weights, checkpoints, embeddings,
   and derived algorithmic inferences.
3. Non-Redistribution: The Licensee shall not redistribute the raw, unmanipulated media
   files to third parties as a standalone media stock repository without authorization.
4. Privacy & Governance: The Licensor warrants that the creator consented to AI model
   training under the SafeSpacesHub Data Monetization Framework.
================================================================================`;
    zip.addFile('LICENSE.txt', Buffer.from(licenseText, 'utf8'));

    // 3. Add each asset binary to the zip package
    for (const f of files) {
      try {
        const fileData = await storage.get({ key: f.storage_key });
        const safeEntryName = path.basename(String(f.sanitized_filename || f.original_filename || f.id)).replace(/[^a-zA-Z0-9._-]/g, '_');
        zip.addFile(`data/${safeEntryName}`, fileData.buffer);
      } catch (err) {
        console.warn(`[Export] Skipping missing file ${f.id}:`, err.message);
      }
    }

    const zipBuffer = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
    res.setHeader('Content-Length', zipBuffer.length);
    return res.end(zipBuffer);
  } catch (err) {
    if (!res.headersSent) {
      return res.status(500).json({ error: 'EXPORT_FAILED', message: err.message });
    }
  }
});

/**
 * GET /api/v1/marketplace/my-earnings
 * Creator earnings from AI dataset purchases
 */
router.get('/my-earnings', authenticateAny, (req, res) => {
  try {
    const earnings = db.prepare(`
      SELECT ue.id, ue.amount, ue.source, ue.created_at, a.title as album_title
      FROM user_earnings ue
      LEFT JOIN albums a ON ue.album_id = a.id
      WHERE ue.user_id = ?
      ORDER BY ue.created_at DESC
    `).all(req.user.id);

    const totalEarned = earnings.reduce((acc, curr) => acc + curr.amount, 0);

    return res.json({
      totalEarnedUsd: Math.round(totalEarned * 100) / 100,
      salesCount: earnings.length,
      history: earnings
    });
  } catch (err) {
    return res.status(500).json({ error: 'EARNINGS_ERROR', message: err.message });
  }
});

module.exports = router;
