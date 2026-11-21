# Changelog

All notable changes, security enhancements, and platform capabilities shipped to **FileFran** (`filefran.safespaceshub.com`) are documented in this file.

---

## [v2.5.0] - 2026-11-18 (Latest Production)

### Security & DDoS Protection
- **Multi-Layer DDoS & Amplification Defense:** Added tiered rate limiters across authentication (`60 req / 15 min`), developer API routes (`180 req / min`), heavy media ingestion/upload endpoints (`30 req / min`), and CDN delivery (`600 req / min`), alongside Nginx `limit_req_zone` / `limit_conn_zone` rules and anti-Slowloris HTTP server timeouts (`headersTimeout`, `requestTimeout`, `keepAliveTimeout`).
- **Transformation Cache-Busting & Pixel-Bomb Guard:** Capped unique generated transformation variants at 25 per source asset, enforced a 67 MP input pixel limit (`limitInputPixels`), and bounded output width/height at `4096px`.
- **Cryptographic Session Revocation & Auth Hardening:** Embedded `tokenVersion` claims into JWTs to invalidate all active sessions on password reset; upgraded verification codes to CSPRNG + SHA-256 hashing with a 5-attempt burn limit; removed `?api_key=` query-string support so API keys are never leaked in access logs or browser history.
- **Multi-Hop SSRF & Zip-Bomb Prevention:** Disabled automatic HTTP redirects on remote URL imports to re-validate DNS resolution (including IPv6-mapped IPv4 ranges) on every redirect hop, stripped cross-origin `Authorization` headers, capped remote downloads at 45 MB, and enforced `maxZipUncompressedBytes` on archive imports.
- **SVG Sandboxing & Strict CSP/CORS:** Served `image/svg+xml` assets with `Content-Security-Policy: sandbox`, `Content-Disposition: attachment`, and `X-Content-Type-Options: nosniff`; enabled baseline Helmet CSP, HSTS, and origin-allowlisted CORS on `/api/v1`.
- **Verified Billing & Marketplace Integrity:** Enforced raw-body HMAC-SHA256 verification on `/api/v1/webhooks/whop` and server-side Whop payment verification with unique single-use `payment_reference` enforcement on AI Dataset Marketplace purchases.

### MCP Server (`filefran-mcp`)
- **Workspace Containment (`FILEFRAN_ALLOWED_DIRS`):** Resolved real paths via `fs.realpathSync`, restricted uploads to allowed directories (defaulting to current working directory), and blocked sensitive credential/database files (`.env`, `.git`, `.ssh`, `*.pem`, `*.key`, `*.sqlite`).
- **Tool Call Validation & Concurrency Throttling:** Enforced strict `/^file_[a-zA-Z0-9_-]{4,48}$/` asset ID checks, bounded transformation parameters, capped concurrent tool calls at 4, added safe JSON/text response parsing, and required `https://` for remote `FILEFRAN_URL` endpoints.

### Infrastructure & CI/CD
- **Zero-Secret GitHub OIDC + ECR + SSM Deployment:** Automated immutable commit-SHA Docker image builds pushed to private Amazon ECR and deployed via AWS Systems Manager (SSM) with automatic health-checked rollback and EC2 IAM Instance Profile authentication for S3 and ECR.

---

## [v2.4.0] - 2026-11
- **HTTP 304 Conditional GET Validation:** `ETag` and `Cache-Control: immutable` support on `/view` delivery.
- **99% Asset Listing Payload Reduction:** Lightweight default `/api/v1/files` response with optional `?include_ai=true`.
- **Automated Duplicate Asset Scanner:** Hash and filename/size duplicate detection and one-click storage reclamation.
- **Resilient Cloud Ingestion Pipeline:** Sequential background Google Drive & Google Photos migration worker with progress polling and cancellation.
- **Developer Announcement Dispatch:** Authenticated SMTP broadcast system in the Admin Hub.

---

## [v2.3.0] - 2026-10
- **Commercial AI Training Dataset Marketplace:** Dataset licensing framework governed under *The Copyright and Neighbouring Rights Act, 2006 (Republic of Uganda)* with 90% creator royalty allocation.
- **Automated Dataset Quality Scoring:** 0–100 benchmark evaluator across resolution, OCR density, and multimodal distribution.
- **One-Click AI Dataset Packaging:** Instant ZIP export with `manifest.json` and `LICENSE.txt`.

---

## [v2.2.0] - 2026-10
- **Multi-Vendor Cloud Ingestion:** Direct URL and archive connectors for Google Drive, Google Photos, Dropbox, Microsoft OneDrive, Box, Cloudinary, and S3.
- **Google Picker Client Ingestion:** Browser-native Google Drive and Google Photos picker integration.

---

## [v2.1.0] - 2026-10
- **Adaptive Media Processing Pipeline:** 32kbps mono Opus audio transcoding with 15s chunks and 720p H.264 CRF 28 video compression with 6s chunks and keyframes.
- **Real-Time Dynamic URL Transformations & PDF Page Extraction:** Cloudinary-style `/view/:fileId/w_...,h_...,c_...,q_...,f_...` and `/view/:fileId/p_1`.

---

## [v2.0.0] - 2026-10
- **Multi-Tenant Developer Workspace, Row-Level Security (RLS), 1GB Credit Metering, and Whop Billing Webhook Automation.**
