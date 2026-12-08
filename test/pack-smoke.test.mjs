import "./_setup.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import vm from "node:vm";

const repo = path.resolve(import.meta.dirname, "..");

function execAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** Encode a single unmasked RFC 6455 text frame (server -> client). */
function wsFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

/** Decode masked client -> server RFC 6455 frames from a stream buffer. */
function attachWsDecoder(socket, onMessage) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0x00]));
        return;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString("utf8"));
      }
    }
  });
}

function startMockBridge(token) {
  let helpersInjected = false;
  const helperSource = fs.readFileSync(path.join(repo, "dist", "page-helpers.js"), "utf8");
  const window = {};
  const context = vm.createContext({ window });
  const server = http.createServer((req, res) => {
    if (req.headers["x-raw-bridge-token"] !== token) {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        Browser: "RawChromeBridge/0.9.2",
        "Protocol-Version": "1.3",
        "Raw-Extension-Version": "0.9.2",
      }));
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([
        { id: "101", title: "Smoke", url: "https://example.com/", active: true, windowId: 3, groupId: 9 },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    attachWsDecoder(socket, (raw) => {
      const msg = JSON.parse(raw);
      let expr = String(msg.params?.expression ?? "");
      if (expr.includes(helperSource)) {
        helpersInjected = true;
        window.__mai = { find: () => ({ innerText: "smoke text from packed dist helpers" }) };
        expr = expr.replace(helperSource, "'ready'");
      }
      const value = vm.runInContext(expr, context);
      socket.write(wsFrame(JSON.stringify({ id: msg.id, result: { result: { value } } })));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        wasHelpersInjected: () => helpersInjected,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("npm pack smoke: unpacked tarball runs raw-bridge (with dist/page-helpers.js) and raw-mcp without src/", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "raw-pack-smoke-"));
  const packDir = path.join(work, "pack");
  const extractDir = path.join(work, "unpacked");
  const rawHome = path.join(work, "raw-home");
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  fs.mkdirSync(rawHome, { recursive: true });

  const token = "pack-smoke-token";
  const mock = await startMockBridge(token);

  try {
    const pack = spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["pack", "--pack-destination", packDir],
      { cwd: repo, encoding: "utf8", shell: process.platform === "win32" },
    );
    assert.equal(pack.status, 0, pack.stdout + pack.stderr);
    const tgzName = fs.readdirSync(packDir).find((name) => name.endsWith(".tgz"));
    assert.ok(tgzName, "npm pack should produce a .tgz archive");

    const untar = spawnSync("tar", ["-xzf", path.join(packDir, tgzName), "-C", extractDir], {
      encoding: "utf8",
    });
    assert.equal(untar.status, 0, untar.stdout + untar.stderr);

    const pkgRoot = path.join(extractDir, "package");
    // Must not contain src/ or bulky dev assets/scripts.
    assert.equal(fs.existsSync(path.join(pkgRoot, "src")), false, "tarball must not ship src/");
    assert.equal(fs.existsSync(path.join(pkgRoot, "dist", "page-helpers.js")), true);
    assert.equal(fs.existsSync(path.join(pkgRoot, "assets", "demo.gif")), false);
    assert.equal(fs.existsSync(path.join(pkgRoot, "assets", "demo.mp4")), false);
    assert.equal(fs.existsSync(path.join(pkgRoot, "scripts", "build.mjs")), false);

    // 1. CLI entrypoint boots from unpacked dist/
    const cliHelp = spawnSync(process.execPath, [path.join(pkgRoot, "dist", "browser-cli.js"), "--help"], {
      encoding: "utf8",
    });
    assert.equal(cliHelp.status, 0, cliHelp.stderr);
    assert.match(cliHelp.stdout, /raw - browser automation runtime/);

    // 2. raw-bridge loads dist/page-helpers.js without ENOENT when src/ is absent
    fs.writeFileSync(
      path.join(rawHome, "chrome-bridge.json"),
      JSON.stringify({ version: 1, token, port: mock.port }),
    );
    const env = { ...process.env, HOME: work, USERPROFILE: work, RAW_HOME: rawHome, RAW_BRIDGE_BROWSER: "chrome" };
    const bridgeScript = path.join(pkgRoot, "scripts", "raw-bridge.mjs");

    const tabsOut = await execAsync(process.execPath, [bridgeScript, "tabs"], { env });
    assert.equal(tabsOut.status, 0, tabsOut.stdout + tabsOut.stderr);
    const tabs = JSON.parse(tabsOut.stdout);
    assert.equal(tabs[0].windowId, 3);
    assert.equal(tabs[0].groupId, 9);

    const textOut = await execAsync(process.execPath, [bridgeScript, "text", "101", "#main"], { env });
    assert.equal(textOut.status, 0, textOut.stdout + textOut.stderr);
    assert.equal(mock.wasHelpersInjected(), true, "raw-bridge should load dist/page-helpers.js");
    assert.equal(JSON.parse(textOut.stdout), "smoke text from packed dist helpers");

    // 3. raw-mcp initializes and lists all 27 tools from the unpacked package
    const mcp = spawn(process.execPath, [path.join(pkgRoot, "mcp", "raw-browser-mcp.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    try {
      const rl = readline.createInterface({ input: mcp.stdout });
      const pending = new Map();
      let reqId = 1;
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      });
      const call = (method, params = {}) =>
        new Promise((resolve) => {
          const id = reqId++;
          pending.set(id, resolve);
          mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });

      const init = await call("initialize", { protocolVersion: "2024-11-05" });
      assert.equal(init.result.serverInfo.version, "0.9.2");
      assert.equal(typeof init.result.instructions, "string");

      const list = await call("tools/list");
      assert.equal(list.result.tools.length, 27);
    } finally {
      mcp.kill();
    }
  } finally {
    await mock.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
});
