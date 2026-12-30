import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function runBuild(checkout) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", path.join(checkout, "scripts/build.mjs")], {
      cwd: checkout,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}

test("parallel builds publish one complete dist directory", async () => {
  // A build swaps dist/; do not race independent tests importing the root build.
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "raw-build-fixture-"));
  try {
    fs.mkdirSync(path.join(fixture, "scripts"));
    for (const file of ["build.mjs", "raw-bridge.mjs"]) {
      fs.copyFileSync(path.join(root, "scripts", file), path.join(fixture, "scripts", file));
    }
    fs.cpSync(path.join(root, "src"), path.join(fixture, "src"), { recursive: true });
    const results = await Promise.all(Array.from({ length: 4 }, () => runBuild(fixture)));
    for (const result of results) assert.equal(result.code, 0, result.output);
    for (const required of ["browser-cli.js", "browser.js", "paths.js", "util.js", "page-helpers.js", "page-operations.js"]) {
      assert.equal(fs.existsSync(path.join(fixture, "dist", required)), true, required);
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
