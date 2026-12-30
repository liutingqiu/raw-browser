import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const windowsScript = fileURLToPath(new URL("./subprocess-windows.ps1", import.meta.url));

function windowsStatus(stderr, nonce) {
  const expression = new RegExp("\\r?\\nRAW_SUBPROCESS_STATUS_" + nonce + ":(-?\\d+):([01]):([01]):(-?\\d+)\\r?\\n?$");
  const match = expression.exec(stderr);
  return match ? { stderr: stderr.slice(0, match.index), code: Number(match[1]), cleanup: match[2] === "1", started: match[3] === "1", error: Number(match[4]) } : null;
}

/** Factory permits deterministic lifecycle tests without creating real orphans. */
export function createSubprocessRunner({ platform = process.platform, spawnProcess = spawn, signalProcess = process.kill.bind(process) } = {}) {
  return function runSubprocess(file, args, { env, timeoutMs = 30_000, signal, graceMs = 150, cleanupTimeoutMs = 3_000 } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) { resolve({ reason: "cancelled", started: false }); return; }
      const grouped = platform !== "win32";
      const nonce = grouped ? null : crypto.randomBytes(16).toString("hex");
      const shell = path.win32.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      let child;
      try {
        child = spawnProcess(grouped ? file : shell, grouped ? args : ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsScript],
          { env, windowsHide: true, detached: grouped, stdio: [grouped ? "ignore" : "pipe", "pipe", "pipe"] });
      } catch (error) { resolve({ error, started: false }); return; }
      let stdout = "", stderr = "", reason, error, closed = false, settled = false, cleanupFailed = false, killTimer, cleanupTimer;
      const onOut = (chunk) => { stdout += chunk; }, onErr = (chunk) => { stderr += chunk; };
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      child.stdout.on("data", onOut); child.stderr.on("data", onErr);
      const kill = (sig) => {
        if (!child.pid) return;
        try { if (grouped) signalProcess(-child.pid, sig); else child.kill(sig); }
        catch (failure) { if (failure.code !== "ESRCH") { error ??= failure; cleanupFailed = true; } }
      };
      const finish = (code, exitSignal, forcedUnknown = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(killTimer); clearTimeout(cleanupTimer);
        signal?.removeEventListener("abort", onAbort);
        const status = nonce ? windowsStatus(stderr, nonce) : null;
        const cleanupUnknown = forcedUnknown || cleanupFailed || Boolean(nonce && child.pid && (!status || !status.cleanup));
        if (status) {
          stderr = status.stderr;
          code = status.code;
          if (status.error) {
            error ??= new Error("Windows process supervisor failed (code " + status.error + ")");
            error.code = status.error === 2 || status.error === 3 ? "ENOENT" : "PROCESS_SUPERVISOR_FAILED";
          }
        }
        if (cleanupUnknown) {
          error ??= new Error("process cleanup deadline exceeded or cleanup was not confirmed");
          error.code = "PROCESS_CLEANUP_UNKNOWN";
          // Release the transport, but callers must quarantine its target.
          // Destroying pipes is not evidence that a remaining process exited.
          child.stdout.removeListener("data", onOut); child.stderr.removeListener("data", onErr);
          child.stdout.destroy(); child.stderr.destroy(); child.stdin?.destroy(); child.unref?.();
        } else child.stdin?.end();
        resolve({ code, exitSignal, reason, error, stdout, stderr, started: status?.started ?? Boolean(child.pid), cleanupUnknown });
      };
      const stop = (why) => {
        if (reason || closed || settled) return;
        reason = why;
        cleanupTimer = setTimeout(() => { kill("SIGKILL"); finish(undefined, undefined, true); }, Math.max(1, cleanupTimeoutMs));
        if (grouped) { kill("SIGTERM"); killTimer = setTimeout(() => kill("SIGKILL"), graceMs); }
        else {
          // The supervisor first terminates and drains its Job cooperatively.
          // If stuck, killing only the supervisor closes its private Job handle.
          try { child.stdin.end("cancel\n"); } catch (failure) { error ??= failure; }
          killTimer = setTimeout(() => kill("SIGKILL"), Math.min(2_000, Math.max(1, cleanupTimeoutMs - 100)));
        }
      };
      const onAbort = () => stop("cancelled");
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      child.stdin?.on("error", () => {}); // A target may exit before stdin closes.
      if (!grouped) {
        try { child.stdin.write(JSON.stringify({ version: 1, nonce, file, args }) + "\n"); }
        catch (failure) { error ??= failure; stop("cancelled"); }
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.on("error", (failure) => { error ??= failure; });
      child.on("close", (code, exitSignal) => {
        closed = true;
        if (reason && grouped) kill("SIGKILL");
        finish(code, exitSignal);
      });
    });
  };
}

/** Trusted CLI execution. Cleanup uncertainty is explicit and time bounded. */
export const runSubprocess = createSubprocessRunner();
