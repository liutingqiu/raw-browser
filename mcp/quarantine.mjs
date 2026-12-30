import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_BYTES = 64 * 1024;
const digest = (namespace) => crypto.createHash("sha256").update(namespace).digest("hex");
const defaultHome = () => process.env.RAW_HOME || path.join(os.homedir(), ".raw");

function privateFile(fd) {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) {
    throw new Error("unsafe quarantine record");
  }
  return stat;
}

/** Safety state: an unsafe, torn or unreadable existing record fails closed. */
export function createCleanupQuarantine(rawHome = defaultHome()) {
  const file = path.join(rawHome, "mcp-process-quarantine.jsonl");
  const local = new Set();
  let fault = false;
  const read = () => {
    let fd;
    try {
      try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error("unsafe quarantine record"); }
      catch (error) { if (error.code === "ENOENT") return new Set(); throw error; }
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      if (privateFile(fd).size > MAX_BYTES) throw new Error("oversized quarantine record");
      const buffer = Buffer.alloc(MAX_BYTES + 1); let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
        if (!count) break;
        bytes += count;
      }
      const text = buffer.subarray(0, bytes).toString("utf8");
      if (bytes > MAX_BYTES || !text || !text.endsWith("\n")) throw new Error("incomplete quarantine record");
      const entries = new Set();
      for (const line of text ? text.slice(0, -1).split("\n") : []) {
        const record = JSON.parse(line);
        if (!record || record.version !== 1 || !/^[a-f0-9]{64}$/.test(record.namespace) || Object.keys(record).sort().join(",") !== "namespace,version") {
          throw new Error("invalid quarantine record");
        }
        entries.add(record.namespace);
      }
      return entries;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  };
  const snapshot = () => {
    let entries = new Set();
    try { entries = read(); } catch { fault = true; }
    return { file, fault, entries };
  };
  return {
    file,
    check(namespace) {
      const state = snapshot();
      const key = digest(namespace);
      if (state.entries.has(key)) local.add(key);
      return { blocked: state.fault || local.has(key), fault: state.fault };
    },
    status() { const state = snapshot(); return { file, fault: state.fault, entries: state.entries.size, localEntries: local.size }; },
    mark(namespace) {
      const key = digest(namespace); local.add(key);
      let fd;
      try {
        const state = snapshot();
        if (!state.fault && state.entries.has(key)) return { persisted: true };
        fs.mkdirSync(rawHome, { recursive: true, mode: 0o700 });
        fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), 0o600);
        if (privateFile(fd).size > MAX_BYTES) throw new Error("oversized quarantine record");
        // Preserve a previously torn/empty record as globally invalid even if
        // another writer just completed it. Never silently heal unknown state.
        const record = Buffer.from((state.fault ? "!\n" : "") + JSON.stringify({ version: 1, namespace: key }) + "\n");
        // One O_APPEND write per record. A short/torn concurrent write is not
        // repaired or ignored: the next bounded read quarantines all targets.
        if (fs.writeSync(fd, record) !== record.length) throw new Error("incomplete quarantine write");
        fs.fsyncSync(fd);
        return { persisted: true };
      } catch { fault = true; return { persisted: false }; }
      finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { fault = true; } } }
    },
    clear({ acknowledgeProcessesStopped = false } = {}) {
      if (!acknowledgeProcessesStopped) throw new Error("clear requires --acknowledge-processes-stopped after inspecting and stopping remaining adapter processes");
      let fd;
      try {
        try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error("unsafe quarantine record"); }
        catch (error) { if (error.code === "ENOENT") return; throw error; }
        fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        privateFile(fd);
        fs.unlinkSync(file);
        // Existing MCP instances keep their local quarantine until restarted.
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.some((arg) => !["--list", "--clear", "--acknowledge-processes-stopped"].includes(arg)) || (args.includes("--list") && args.includes("--clear"))) throw new Error("use --list or --clear --acknowledge-processes-stopped");
    const quarantine = createCleanupQuarantine();
    if (args.includes("--clear")) {
      quarantine.clear({ acknowledgeProcessesStopped: args.includes("--acknowledge-processes-stopped") });
      process.stdout.write("Quarantine record cleared. Restart affected MCP instances only after remaining adapter processes have been stopped.\n");
    } else process.stdout.write(JSON.stringify(quarantine.status(), null, 2) + "\n");
  } catch (error) { process.stderr.write(String(error.message) + "\n"); process.exitCode = 1; }
}
