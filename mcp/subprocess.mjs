import { spawn } from "node:child_process";

/** Trusted CLI execution. A terminal reply waits for the child to close.
 * POSIX process groups also stop ordinary descendants; this is not a sandbox.
 */
export function runSubprocess(file, args, { env, timeoutMs, signal, graceMs = 150 } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ reason: "cancelled", started: false }); return; }
    const grouped = process.platform !== "win32";
    const child = spawn(file, args, { env, windowsHide: true, detached: grouped, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", reason, error, closed = false, killTimer;
    let treeCleanup = Promise.resolve();
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const kill = (sig) => {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (e) { if (e.code !== "ESRCH") error ??= e; }
    };
    const stop = (why) => {
      if (reason || closed) return;
      reason = why;
      if (grouped) {
        kill("SIGTERM");
        killTimer = setTimeout(() => kill("SIGKILL"), graceMs);
      } else if (child.pid) {
        // Windows has no POSIX process groups. taskkill addresses the tree
        // while its parent PID still exists, rather than killing by image name.
        treeCleanup = new Promise((done) => {
          const treeKiller = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          treeKiller.on("error", (e) => { error ??= e; kill("SIGKILL"); done(); });
          treeKiller.on("close", (code) => {
            if (code !== 0) { error ??= new Error("process tree cleanup failed"); kill("SIGKILL"); }
            done();
          });
          killTimer = setTimeout(() => { error ??= new Error("process tree cleanup deadline exceeded"); treeKiller.kill(); kill("SIGKILL"); done(); }, 2_000);
        });
      }
    };
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on("error", (e) => { error ??= e; });
    child.on("close", async (code, exitSignal) => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // A cooperative parent may have exited while a descendant ignored TERM
      // and closed its inherited pipes. Stop the remaining group before reply.
      if (reason && grouped) kill("SIGKILL");
      await treeCleanup;
      clearTimeout(killTimer);
      resolve({ code, exitSignal, reason, error, stdout, stderr, started: Boolean(child.pid) });
    });
  });
}
