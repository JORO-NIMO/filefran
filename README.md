# FileFran

**Cursor Kampala Hackathon — Dev Tools track.**

FileFran is a hackathon project: a media delivery and asset hosting API for images, PDFs, and documents. Agents and developers upload a file, then fetch transformed, cached delivery URLs. The live service stays at [https://filefran.safespaceshub.com](https://filefran.safespaceshub.com).

It is built for the **Safe Spaces AI Innovation Hub** (`safespaceshub.com`), with Amazon S3 storage, Whop.com payment webhooks, and a tiered **1 GB consumption cap**.

---

## 🎨 Visual Identity & Typography
Extracted directly from `safespaceshub.com`:
* **Font Sans**: `"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`
* **Font Mono**: `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`
* **Color Palette**:
  - Background: `#ffffff` / `#fafafa`
  - Text Primary: `#09090b`
  - Body Text: `#52525b`
  - Muted Borders: `#e4e4e7`
  - Accents: `#10b981` (active), `#f59e0b` (capped), `#ef4444` (expired)

---

## 🌟 Key Features

1. **Strict File Restriction**:
   * Accepts **Images** (`.jpg`, `.png`, `.webp`, `.svg`, `.avif`, `.gif`, `.tiff`), **PDFs**, and **Documents** (`.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.txt`, `.csv`, `.md`, `.rtf`).
   * Explicitly blocks all other media types (e.g., video, executables, audio).

2. **Amazon Web Services (AWS S3) Backed**:
   * Direct streaming to configured AWS S3 buckets with custom object keys.
   * Built-in zero-downtime local storage fallback if running without live AWS S3 credentials.

3. **Capped 1 GB Credit Algorithm**:
   * $1\text{ Credit} = 1\text{ GB} = 1,073,741,824\text{ bytes}$.
   * Tracks active storage bytes plus egress bandwidth.
   * If a developer exceeds their capped credit allowance without renewing, requests are blocked with HTTP `402 Payment Required` with direct Whop checkout links.

4. **Whop.com Automated Billing & Renewal**:
   * Listen to real-time webhooks at `/api/v1/webhooks/whop`.
   * When payments or memberships succeed on Whop, the user's renewal date is automatically extended and 50 GB credits are provisioned with zero manual steps.

5. **Admin Hub & Auto-Allow Override**:
   * Pre-configured administrator account (`admin@safespaceshub.com`).
   * Ability to **Auto-Allow** accounts to bypass payment or subscription checks completely (useful for partners, research staff, internal hub tools).
   * Manual renewal date scheduling and custom credit adjustments.

6. **Cloudinary-Style Dynamic URLs**:
   * Real-time transformations on-the-fly with persistent S3 caching:
     - `https://filefran.safespaceshub.com/view/{fileId}/w_500,h_300,c_fill,q_80,f_webp`
     - `https://filefran.safespaceshub.com/view/{fileId}/w_400,blur_4,e_grayscale`
     - `https://filefran.safespaceshub.com/view/{pdfFileId}/p_1` (PDF page extraction)

---

## 🚀 Quick Start

### 1. Installation
```bash
npm install
```

### 2. Configure Environment (`.env`)
```env
PORT=3000
NODE_ENV=production
APP_URL=https://filefran.safespaceshub.com
JWT_SECRET=<replace_with_32_plus_byte_random_hex_secret>

ADMIN_EMAIL=admin@safespaceshub.com
ADMIN_PASSWORD=<replace_with_strong_admin_password>
ADMIN_MASTER_KEY=<optional_24_plus_char_remote_cli_key>

# AWS S3 Configuration (Prefer IAM Instance Profile on EC2)
AWS_REGION=us-east-1
AWS_USE_INSTANCE_ROLE=true
AWS_S3_BUCKET=filefran-safespaceshub-storage
USE_S3_LOCAL_FALLBACK=false

# Whop.com Billing
WHOP_API_KEY=<your_whop_api_key>
WHOP_WEBHOOK_SECRET=<your_whop_webhook_secret>
WHOP_CHECKOUT_URL=https://whop.com/safespaceshub/filefran
```

### 3. Run the Service
```bash
npm start
# or for development:
npm run dev
```

### 4. Run Test Suite
```bash
npm test
node tests/test_edge_cases.js
```

---

## 🐳 Docker & AWS Deployment

### Running with Docker Compose:
```bash
docker compose up -d --build
```

### Nginx Reverse Proxy with SSL:
See `nginx.conf` included in the root directory for standard SSL termination and caching headers. 
