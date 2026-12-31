/** Run the real extension acceptance against exact local distribution bytes. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readTarGz, verifyHostArchive, verifyPackageArchive } from "../scripts/verify-release-assets.mjs";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
if (process.platform !== "linux" || process.arch !== "x64") throw new Error("The real-extension artifact gate currently requires Linux x64.");
for (const name of ["--package", "--host-archive"]) if (!args.includes(name) || !option(name)) throw new Error("Required: " + name);
const archive = path.resolve(option("--package"));
const hostArchive = path.resolve(option("--host-archive"));
const version = args.includes("--version") ? option("--version").replace(/^v/, "")
  : JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
verifyPackageArchive(archive, version);
const hostBytes = verifyHostArchive(hostArchive, "linux-x64");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-artifact-e2e-"));
try {
  const host = path.join(root, "raw-edge-bridge");
  fs.writeFileSync(host, hostBytes, { mode: 0o700, flag: "wx" });
  for (const [name, bytes] of readTarGz(fs.readFileSync(archive))) {
    const destination = path.resolve(root, name);
    if (!destination.startsWith(root + path.sep)) throw new Error("Unsafe package member");
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.writeFileSync(destination, bytes, { mode: 0o600, flag: "wx" });
  }
  const run = (entry, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { stdio: "inherit", env: { ...process.env, ...env } });
    child.once("error", reject);
    child.once("close", (code, signal) => code === 0 ? resolve() : reject(new Error("Artifact gate failed: " + (signal || code))));
  });
  await run(fileURLToPath(new URL("../scripts/smoke-bridge.mjs", import.meta.url)), { RAW_BRIDGE_HOST: host, RAW_EXPECTED_VERSION: version });
  const env = { RAW_TEST_HOST: host, RAW_TEST_PACKAGE_ROOT: path.join(root, "package") };
  for (const smoke of ["smoke-browser.mjs", "smoke-page-contracts.mjs", "smoke-extension.mjs"]) {
    await run(fileURLToPath(new URL("../scripts/" + smoke, import.meta.url)),env);
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
