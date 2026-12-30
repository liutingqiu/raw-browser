import { spawn } from "node:child_process";
import readline from "node:readline";

/** Bounded test transport: a dead child or lost reply fails instead of hanging CI. */
export function mcpClient(script, env, { timeoutMs = 10_000 } = {}) {
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"], env });
  let nextId = 1;
  let terminal;
  let stderr = "";
  const pending = new Map();
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4_000); });
  const failAll = (error) => {
    terminal = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  child.on("error", failAll);
  child.on("exit", (code, signal) => failAll(new Error('MCP exited (' + (signal || code) + '): ' + stderr)));
  child.stdin.on("error", failAll);
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch { failAll(new Error("MCP emitted invalid JSON on stdout")); return; }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    entry.resolve(message);
  });
  const request = (method, params = {}, requestId = nextId++) => {
    const promise = new Promise((resolve, reject) => {
      if (terminal) { reject(terminal); return; }
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('MCP reply deadline exceeded for ' + method));
      }, timeoutMs);
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + '\n');
    });
    return { id: requestId, promise };
  };
  const call = (method, params) => request(method, params).promise;
  const tool = async (name, args = {}) => {
    const message = await call("tools/call", { name, arguments: args });
    if (message.error) throw new Error(JSON.stringify(message.error));
    const text = message.result?.content?.[0]?.text ?? "";
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { isError: message.result?.isError, text, data };
  };
  const cancel = (requestId) => child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId },
  }) + '\n');
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 1_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  };
  return { child, call, request, tool, cancel, close };
}
