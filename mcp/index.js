#!/usr/bin/env node

/**
 * FileFran Official Model Context Protocol (MCP) Server
 * Hardened, Secure, Authenticated Multimodal Media Delivery & AI Toolset
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "fs";
import path from "path";
import mime from "mime-types";

// Configuration & Security Guards
const FILEFRAN_URL = (process.env.FILEFRAN_URL || "https://filefran.safespaceshub.com").replace(/\/+$/, "");
const parsedBaseUrl = new URL(FILEFRAN_URL);
if (
  parsedBaseUrl.protocol !== "https:" &&
  parsedBaseUrl.hostname !== "localhost" &&
  parsedBaseUrl.hostname !== "127.0.0.1"
) {
  throw new Error("FILEFRAN_URL must use https:// for remote hosts.");
}
const API_KEY = process.env.FILEFRAN_API_KEY;
const ALLOWED_UPLOAD_DIRS = (process.env.FILEFRAN_ALLOWED_DIRS || process.cwd())
  .split(path.delimiter)
  .map(d => d.trim())
  .filter(Boolean)
  .map(d => path.resolve(d));
const SENSITIVE_BASENAMES = new Set([".env", ".env.local", ".env.production", "id_rsa", "id_ed25519"]);
const SENSITIVE_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".sqlite", ".db"]);

// Security verification for API key format
function sanitizeApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  // Valid key must start with ffran_live_ or jwt structure
  if (/^ffran_live_[a-zA-Z0-9_-]{20,}$/.test(trimmed) || /^[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.?[A-Za-z0-9-_.+/=]*$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

// Path Traversal & Secret Exfiltration Guard
function validateSafeFilePath(inputPath) {
  if (!inputPath || typeof inputPath !== "string") {
    throw new Error("Invalid file path provided.");
  }
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File does not exist: ${resolved}`);
  }
  const realPath = fs.realpathSync(resolved);
  const inAllowedDir = ALLOWED_UPLOAD_DIRS.some(
    dir => realPath === dir || realPath.startsWith(dir + path.sep)
  );
  if (!inAllowedDir) {
    throw new Error("Access denied: file path is outside FILEFRAN_ALLOWED_DIRS.");
  }

  const base = path.basename(realPath).toLowerCase();
  const ext = path.extname(realPath).toLowerCase();
  if (
    SENSITIVE_BASENAMES.has(base) ||
    base.startsWith(".env.") ||
    SENSITIVE_EXTS.has(ext) ||
    realPath.split(path.sep).includes(".git") ||
    realPath.split(path.sep).includes(".ssh")
  ) {
    throw new Error("Access denied: uploading sensitive credential or database files is blocked.");
  }

  const stats = fs.statSync(realPath);
  if (!stats.isFile()) {
    throw new Error("Specified path is not a valid file.");
  }
  // Enforce max upload check before reading into memory (25MB limit)
  if (stats.size > 25 * 1024 * 1024) {
    throw new Error(`File exceeds maximum allowed upload size (25MB). File size: ${(stats.size / (1024*1024)).toFixed(2)} MB`);
  }
  return realPath;
}

// Sanitize string parameters to prevent header/parameter injections
function sanitizeParam(str, maxLen = 64) {
  if (!str || typeof str !== "string") return "";
  return str.replace(/[^a-zA-Z0-9._-]/g, "").substring(0, maxLen);
}

// Strict Asset ID validator to prevent path or endpoint manipulation in tool calls
function validateAssetId(rawId) {
  const clean = sanitizeParam(rawId, 64);
  if (!/^file_[a-zA-Z0-9_-]{4,48}$/.test(clean)) {
    throw new Error("Invalid fileId format. Expected 'file_<id>'.");
  }
  return clean;
}

// Safely parse JSON or fallback to text on upstream proxy/rate-limit errors
async function safeParseJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: `HTTP_${res.status}`, message: text.substring(0, 300) || res.statusText };
  }
}

const MAX_CONCURRENT_TOOL_CALLS = 4;
let activeToolCalls = 0;

// Authenticated fetch wrapper with strict timeout and SSL verification
async function authorizedFetch(endpoint, options = {}) {
  const cleanKey = sanitizeApiKey(API_KEY);
  if (!cleanKey) {
    throw new Error("FILEFRAN_API_KEY environment variable is missing or invalid. Provide a valid ffran_live_... key.");
  }

  const url = `${FILEFRAN_URL}${endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 45000);

  const headers = {
    ...options.headers,
    "Authorization": `Bearer ${cleanKey}`,
    "User-Agent": "FileFran-MCP/1.0"
  };

  try {
    const res = await fetch(url, {
      ...options,
      headers,
      signal: controller.signal
    });
    clearTimeout(timeout);
    return res;
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === "AbortError") {
      throw new Error(`Request timed out while connecting to FileFran at ${FILEFRAN_URL}`);
    }
    throw new Error(`Failed to communicate with FileFran: ${err.message}`);
  }
}

// Initialize MCP Server
const server = new Server(
  {
    name: "filefran-mcp",
    version: "1.0.0"
  },
  {
    capabilities: {
      tools: {}
    }
  }
);

// Register Available Tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "filefran_upload_media",
        description: "Upload an image, PDF, document, audio, or video file to FileFran. Automatically applies multi-pass compression into kilobytes/sub-MB, stores in AWS S3, and extracts perceptual AI features.",
        inputSchema: {
          type: "object",
          properties: {
            filePath: {
              type: "string",
              description: "Absolute or relative local path to the file to upload."
            },
            filename: {
              type: "string",
              description: "Optional custom filename override."
            }
          },
          required: ["filePath"]
        }
      },
      {
        name: "filefran_get_ai_features",
        description: "Extract deep AI vision and document features for an asset (dominant colors, 8x8 perceptual vector, OCR/text tokens, brightness score, and AI prompt context).",
        inputSchema: {
          type: "object",
          properties: {
            fileId: {
              type: "string",
              description: "The FileFran file ID (e.g., file_816bb216b080)."
            }
          },
          required: ["fileId"]
        }
      },
      {
        name: "filefran_get_media_chunks",
        description: "Retrieve timestamped audio/video slices (15s audio Opus, 6s video MP4) and streaming chunk links for speech-to-text (Whisper) or video scene RAG.",
        inputSchema: {
          type: "object",
          properties: {
            fileId: {
              type: "string",
              description: "The FileFran media file ID."
            }
          },
          required: ["fileId"]
        }
      },
      {
        name: "filefran_transform_url",
        description: "Generate a dynamic on-the-fly transformation URL for an image (resize, crop, convert to WebP/AVIF, blur, or grayscale) without re-uploading.",
        inputSchema: {
          type: "object",
          properties: {
            fileId: {
              type: "string",
              description: "The FileFran asset ID."
            },
            width: { type: "number", description: "Target width in pixels." },
            height: { type: "number", description: "Target height in pixels." },
            crop: { type: "string", enum: ["fill", "inside", "scale"], description: "Crop or fit mode." },
            format: { type: "string", enum: ["webp", "png", "jpeg", "avif"], description: "Output image format." },
            quality: { type: "number", description: "Quality from 1 to 100 (default: 80)." },
            grayscale: { type: "boolean", description: "Convert to monochrome grayscale." },
            blur: { type: "number", description: "Gaussian blur intensity radius (0.3 - 50)." },
            page: { type: "number", description: "Extract individual PDF page index (1-based)." }
          },
          required: ["fileId"]
        }
      },
      {
        name: "filefran_list_workspace_manifest",
        description: "Query and export the entire workspace multimodal AI dataset manifest (with vision prompt contexts and CDN links).",
        inputSchema: {
          type: "object",
          properties: {
            category: {
              type: "string",
              enum: ["image", "pdf", "doc", "audio", "video"],
              description: "Optional filter by category."
            }
          }
        }
      }
    ]
  };
});

// Tool Call Execution Handler
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (activeToolCalls >= MAX_CONCURRENT_TOOL_CALLS) {
    return {
      isError: true,
      content: [{ type: "text", text: "Execution Failure: Too many concurrent MCP tool calls. Please wait for in-flight operations to complete." }]
    };
  }

  activeToolCalls++;
  try {
    // 1. Tool: filefran_upload_media
    if (name === "filefran_upload_media") {
      const safePath = validateSafeFilePath(args.filePath);
      const filename = sanitizeParam(args.filename) || path.basename(safePath);
      const fileBytes = fs.readFileSync(safePath);
      const mimeType = mime.lookup(safePath) || "application/octet-stream";

      const formData = new FormData();
      formData.append("file", new Blob([fileBytes], { type: mimeType }), filename);

      const res = await authorizedFetch("/api/v1/files/upload", {
        method: "POST",
        body: formData
      });

      const json = await safeParseJson(res);
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Upload Error (${res.status}): ${json.message || json.error}` }]
        };
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            message: "File successfully uploaded and compressed to FileFran.",
            file: json.file,
            quota: json.quota
          }, null, 2)
        }]
      };
    }

    // 2. Tool: filefran_get_ai_features
    if (name === "filefran_get_ai_features") {
      const fileId = validateAssetId(args.fileId);

      const res = await authorizedFetch(`/api/v1/ai/extract/${fileId}`);
      const json = await safeParseJson(res);

      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `AI Feature Extraction Error: ${json.message || json.error}` }]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(json, null, 2) }]
      };
    }

    // 3. Tool: filefran_get_media_chunks
    if (name === "filefran_get_media_chunks") {
      const fileId = validateAssetId(args.fileId);

      const res = await authorizedFetch(`/api/v1/ai/media-manifest/${fileId}`);
      const json = await safeParseJson(res);

      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Media Chunks Error: ${json.message || json.error}` }]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(json, null, 2) }]
      };
    }

    // 4. Tool: filefran_transform_url
    if (name === "filefran_transform_url") {
      const fileId = validateAssetId(args.fileId);

      const parts = [];
      const w = Number(args.width);
      const h = Number(args.height);
      const q = Number(args.quality);
      const b = Number(args.blur);
      const p = Number(args.page);
      if (Number.isInteger(w) && w > 0) parts.push(`w_${Math.min(4096, w)}`);
      if (Number.isInteger(h) && h > 0) parts.push(`h_${Math.min(4096, h)}`);
      if (args.crop) parts.push(`c_${sanitizeParam(args.crop)}`);
      if (args.format) parts.push(`f_${sanitizeParam(args.format)}`);
      if (Number.isFinite(q) && q >= 1) parts.push(`q_${Math.min(100, Math.max(1, Math.round(q)))}`);
      if (Number.isFinite(b) && b > 0) parts.push(`blur_${Math.min(50, b)}`);
      if (args.grayscale) parts.push(`e_grayscale`);
      if (Number.isInteger(p) && p >= 1) parts.push(`p_${p}`);

      const transformSlug = parts.length > 0 ? `/${parts.join(",")}` : "";
      const dynamicUrl = `${FILEFRAN_URL}/view/${fileId}${transformSlug}`;

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            fileId,
            dynamicUrl,
            transformations: parts
          }, null, 2)
        }]
      };
    }

    // 5. Tool: filefran_list_workspace_manifest
    if (name === "filefran_list_workspace_manifest") {
      const category = args.category ? `?category=${sanitizeParam(args.category)}` : "";
      const res = await authorizedFetch(`/api/v1/ai/manifest${category}`);
      const json = await safeParseJson(res);
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Workspace Manifest Error (${res.status}): ${json.message || json.error}` }]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(json, null, 2) }]
      };
    }

    throw new Error(`Unrecognized MCP tool: ${name}`);
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: `Execution Failure: ${error.message}` }]
    };
  } finally {
    activeToolCalls = Math.max(0, activeToolCalls - 1);
  }
});

// Start Stdio Transport
async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((err) => {
  console.error("Fatal MCP Server Error:", err);
  process.exit(1);
});
