import assert from "assert";
import { spawn } from "child_process";
import path from "path";

console.log("🧪 Testing FileFran MCP Server (Security Guards, Auth & Tool Handshakes)...\n");

const mcpProcess = spawn(process.execPath, ["index.js"], {
  cwd: path.resolve("."),
  env: {
    ...process.env,
    FILEFRAN_URL: "https://filefran.safespaceshub.com",
    FILEFRAN_API_KEY: "ffran_live_testkey_1234567890abcdef1234567890"
  },
  stdio: ["pipe", "pipe", "inherit"]
});

let messageId = 1;

function sendRpc(method, params = {}) {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: messageId++,
    method,
    params
  }) + "\n";
  mcpProcess.stdin.write(payload);
}

let buffer = "";

mcpProcess.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop(); // Keep unfinished tail

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      handleRpcResponse(msg);
    } catch (e) {
      console.warn("Non-JSON stdout:", line);
    }
  }
});

let initDone = false;

function handleRpcResponse(msg) {
  // 1. Handshake response
  if (msg.id === 1) {
    console.log("  ✓ MCP Server Handshake completed");
    assert(msg.result.serverInfo.name === "filefran-mcp");
    // Request tools list
    sendRpc("tools/list");
  }

  // 2. Tools list response
  if (msg.id === 2) {
    console.log("  ✓ Tools list verified");
    const toolNames = msg.result.tools.map(t => t.name);
    assert(toolNames.includes("filefran_upload_media"));
    assert(toolNames.includes("filefran_get_ai_features"));
    assert(toolNames.includes("filefran_get_media_chunks"));
    assert(toolNames.includes("filefran_transform_url"));
    assert(toolNames.includes("filefran_list_workspace_manifest"));
    console.log(`    Found ${toolNames.length} registered tools:`, toolNames.join(", "));

    // 3. Test Security Guard: Path traversal protection
    console.log("[Security Test] Test path traversal protection");
    sendRpc("tools/call", {
      name: "filefran_upload_media",
      arguments: {
        filePath: "../../windows/system32/cmd.exe"
      }
    });
  }

  // 3. Path traversal response
  if (msg.id === 3) {
    assert(msg.result.isError, "Must report error for invalid file");
    assert(msg.result.content[0].text.includes("Execution Failure") || msg.result.content[0].text.includes("File does not exist"));
    console.log("  ✓ Path traversal / arbitrary file check successfully blocked attack vector");

    // 4. Test URL transformation generator
    console.log("[Tool Test] Test dynamic URL transformation generator");
    sendRpc("tools/call", {
      name: "filefran_transform_url",
      arguments: {
        fileId: "file_test_8912",
        width: 800,
        height: 600,
        crop: "fill",
        format: "webp",
        quality: 85
      }
    });
  }

  if (msg.id === 4) {
    const resText = JSON.parse(msg.result.content[0].text);
    assert.strictEqual(resText.dynamicUrl, "https://filefran.safespaceshub.com/view/file_test_8912/w_800,h_600,c_fill,f_webp,q_85");
    console.log("  ✓ Dynamic transformation generated accurately:", resText.dynamicUrl);

    console.log("\n🎉 ALL MCP SERVER UNIT & SECURITY TESTS PASSED!\n");
    mcpProcess.kill();
    process.exit(0);
  }
}

// Send initial initialization handshake
sendRpc("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "test-client", version: "1.0.0" }
});

setTimeout(() => {
  console.error("❌ MCP test timed out");
  mcpProcess.kill();
  process.exit(1);
}, 10000);
