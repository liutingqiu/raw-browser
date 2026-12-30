import test from "node:test";
import assert from "node:assert/strict";
import { mcpClient } from "../test-support/mcp-client.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = path.join(HERE, "..", "mcp", "raw-browser-mcp.mjs");

function createMcpClient(extraEnv = {}) {
  // Give the server its own home so a test never touches the developer's
  // ~/.raw (and so Windows, where os.homedir() ignores HOME, stays isolated).
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raw-mcp-facade-"));
  const client = mcpClient(MCP_SCRIPT, { ...process.env, HOME: home, USERPROFILE: home, RAW_HOME: home, ...extraEnv });
  return {
    call: async (method, params) => {
      const message = await client.call(method, params);
      if (message.error) throw new Error(message.error.message);
      return message.result;
    },
    close: client.close,
  };
}

test("MCP Facade: serves the browser tools over stdio JSON-RPC", async () => {
  const client = createMcpClient();
  try {
    // 1. tools/list works over stdio
    const list = await client.call("tools/list");
    assert.ok(Array.isArray(list.tools), "tools/list should return an array");
    const names = list.tools.map((tool) => tool.name);

    // 2. every tool is a browser tool, and the count matches the facade
    assert.equal(names.length, 27, `expected 27 browser tools, got ${names.length}`);
    for (const required of ["raw_use", "raw_status", "raw_tabs", "raw_claim", "raw_goto", "raw_run", "raw_group", "raw_call"]) {
      assert.ok(names.includes(required), `should expose ${required}`);
    }

    // 3. the multi-agent toolset is gone: this is a browser-only project
    assert.ok(!names.includes("raw_task"), "raw_task must not be exposed");
    assert.ok(!names.includes("raw_term"), "raw_term must not be exposed");
    for (const name of names) {
      assert.ok(name.startsWith("raw_"), `unexpected tool name ${name}`);
    }

    // 4. an unknown tool is an error, not a crash
    const bad = await client.call("tools/call", { name: "raw_task", arguments: { action: "list" } });
    assert.equal(bad.isError, true, "a removed tool should report an error");

    // 5. raw_use rejects invalid browser values with isError: true
    const badBrowser = await client.call("tools/call", { name: "raw_use", arguments: { browser: "safari" } });
    assert.equal(badBrowser.isError, true, "raw_use should report isError: true for invalid browser");
    assert.match(badBrowser.content?.[0]?.text ?? "", /browser must be edge or chrome/);
  } finally {
    client.close();
  }
});

test("MCP Facade: initialize includes instructions by default and honors RAW_MCP_INSTRUCTIONS=off", async () => {
  const withDefault = createMcpClient();
  const withOff = createMcpClient({ RAW_MCP_INSTRUCTIONS: "off" });
  const withZero = createMcpClient({ RAW_MCP_INSTRUCTIONS: "0" });
  const withFalse = createMcpClient({ RAW_MCP_INSTRUCTIONS: "false" });
  try {
    const defInit = await withDefault.call("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(typeof defInit.instructions, "string");
    assert.match(defInit.instructions, /raw_claim/);
    assert.match(defInit.instructions, /raw_group/);

    for (const disabledClient of [withOff, withZero, withFalse]) {
      const init = await disabledClient.call("initialize", { protocolVersion: "2024-11-05" });
      assert.equal("instructions" in init, false, "instructions should be omitted when disabled");
    }
  } finally {
    withDefault.close();
    withOff.close();
    withZero.close();
    withFalse.close();
  }
});
