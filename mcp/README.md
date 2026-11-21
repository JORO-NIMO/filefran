# FileFran Model Context Protocol (MCP) Server

Official Model Context Protocol (MCP) server for **FileFran** (`filefran.safespaceshub.com`). Connects LLMs and AI Agents (Claude Desktop, Cursor, Antigravity, AutoGen, CrewAI) directly to FileFran's multimodal storage, auto-compression, and AI extraction engine.

---

## 🛡️ Security Architecture & Protections

* **Strict Authentication & HTTPS Enforcement**: All tool executions require a valid `FILEFRAN_API_KEY` (`ffran_live_...`) and enforce `https://` for remote hosts. Invalid formats or empty credentials are rejected before any network traffic is dispatched.
* **Workspace Boundary & Secret Exfiltration Guard**: Local file uploads (`validateSafeFilePath`) resolve symlinks via `fs.realpathSync`, restrict access strictly to `FILEFRAN_ALLOWED_DIRS` (defaulting to the current working directory), and block sensitive files (`.env`, `.git`, `.ssh`, `*.pem`, `*.key`, `*.sqlite`).
* **Strict Asset ID & Parameter Validation**: All `fileId` inputs must match `/^file_[a-zA-Z0-9_-]{4,48}$/` and transformation dimensions are bounded (`<= 4096px`).
* **Pre-Flight Payload & Concurrency Caps**: Local file sizes are verified against the 25MB buffer ceiling before reading into memory, and concurrent tool calls are capped (`MAX_CONCURRENT_TOOL_CALLS = 4`) to protect against runaway agent loops.
* **Request Timeouts & Safe Error Parsing**: Network requests feature hard 45-second abort timeouts and safe JSON/text response parsing.

---

## 🛠️ Registered MCP Tools

| Tool Name | Description | Key Arguments |
| :--- | :--- | :--- |
| `filefran_upload_media` | Uploads local images, PDFs, docs, audio, or video. Compresses images to KB range and transcodes audio/video. | `filePath` (required), `filename` |
| `filefran_get_ai_features` | Retrieves dominant colors, 8x8 perceptual vector, OCR/text tokens, and prompt context strings. | `fileId` (required) |
| `filefran_get_media_chunks`| Retrieves timestamped 15s audio or 6s video slices with direct streaming links for speech/vision models. | `fileId` (required) |
| `filefran_transform_url` | Generates on-the-fly dynamic image transformation links (width, height, crop, webp, blur). | `fileId` (required), `width`, `height`, `crop`, `format`, `blur` |
| `filefran_list_workspace_manifest` | Queries workspace files formatted for multimodal dataset training or RAG ingestion. | `category` (optional) |

---

## 🔌 Setup Guide for Claude Desktop / Cursor / Antigravity

Add this to your MCP configuration file:

### On Claude Desktop (`claude_desktop_config.json`):
* **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
* **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "filefran": {
      "command": "node",
      "args": ["/absolute/path/to/filefran/mcp/index.js"],
      "env": {
        "FILEFRAN_API_KEY": "ffran_live_<YOUR_API_KEY>",
        "FILEFRAN_URL": "https://filefran.safespaceshub.com",
        "FILEFRAN_ALLOWED_DIRS": "/absolute/path/to/allowed/media/folder"
      }
    }
  }
}
```

---

## 🧪 Running Unit & Security Tests

```bash
cd mcp
npm test
```
Verifies JSON-RPC 2.0 handshake, path traversal guard, and transformation generation.
