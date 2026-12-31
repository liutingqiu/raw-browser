import "./_setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, deflateRawSync } from "node:zlib";
import { RELEASE_RIDS, hostAssetName, readTarGz, readZip, verifyHostBinary, verifyHostArchive, verifyPackageArchive, verifyReleaseAssets } from "../scripts/verify-release-assets.mjs";

function binary(rid) {
  const bytes = Buffer.alloc(256);
  const arm = rid.endsWith("arm64");
  if (rid.startsWith("linux")) {
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
    bytes.writeUInt16LE(arm ? 183 : 62, 18);
  } else if (rid.startsWith("win")) {
    bytes.write("MZ"); bytes.writeUInt32LE(64, 60);
    bytes.writeUInt32LE(0x4550, 64); bytes.writeUInt16LE(arm ? 0xaa64 : 0x8664, 68); bytes.writeUInt16LE(0x20b, 88);
  } else {
    bytes.writeUInt32LE(0xfeedfacf, 0); bytes.writeUInt32LE(arm ? 0x0100000c : 0x01000007, 4);
  }
  return bytes;
}

function tar(entries) {
  const chunks = [];
  for (const [name, content, kind = "0"] of entries) {
    const bytes = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name); header.write("0000755\0", 100);
    header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124);
    header.fill(32, 148, 156); header.write(kind, 156); header.write("ustar\0", 257);
    const sum = header.reduce((a, b) => a + b, 0); header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

function zip(entries) {
  const local = []; const central = []; let offset = 0;
  for (const [name, data] of entries) {
    const raw = Buffer.from(data); const packed = deflateRawSync(raw); const nameBytes = Buffer.from(name);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(8, 8);
    header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(raw.length, 22); header.writeUInt16LE(nameBytes.length, 26);
    const directory = Buffer.alloc(46); directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(packed.length, 20); directory.writeUInt32LE(raw.length, 24); directory.writeUInt16LE(nameBytes.length, 28); directory.writeUInt32LE(offset, 42);
    local.push(header, nameBytes, packed); central.push(directory, nameBytes); offset += 30 + nameBytes.length + packed.length;
  }
  const dir = Buffer.concat(central); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
}

function packageEntries() {
  const files = ["dist/browser.js", "dist/browser-cli.js", "dist/page-helpers.js", "scripts/raw-bridge.mjs", "scripts/tab-owners.mjs", "scripts/permissions.mjs", "scripts/install-edge-bridge.mjs", "scripts/install-edge-bridge.ps1", "scripts/verify-release-assets.mjs", "mcp/raw-browser-mcp.mjs", "mcp/page-script.mjs", "mcp/page-script-worker.mjs", "mcp/subprocess.mjs", "mcp/subprocess-windows.ps1", "mcp/subprocess-windows.cs", "mcp/quarantine.mjs", "mcp/trace.mjs"];
  files.push("scripts/install-readiness.mjs", "dist/managed-draft.js", "dist/scene-state.js", "dist/evidence-ledger.js", "dist/observation-journal.js", "dist/complex-scene.js", "dist/page-operations.js",
    "edge-bridge/host/Program.cs", "edge-bridge/host/RawEdgeBridge.csproj");
  for (const module of ["service-worker", "bridge-core", "draft-contract", "draft-control", "draft-page", "draft-pending", "draft-proof"]) {
    files.push("edge-bridge/extension/" + module + ".js");
  }
  return [...files.map((name) => ["package/" + name, "fixture"]),
    ["package/package.json", JSON.stringify({ name: "raw-browser", version: "0.9.2" })],
    ["package/edge-bridge/extension/manifest.json", JSON.stringify({ version: "0.9.2" })]];
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "raw-release-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const rid of RELEASE_RIDS) {
    const win = rid.startsWith("win-"); const name = win ? "raw-edge-bridge.exe" : "raw-edge-bridge";
    fs.writeFileSync(path.join(root, hostAssetName(rid)), (win ? zip : tar)([[name, binary(rid)]]));
  }
  fs.writeFileSync(path.join(root, "raw-browser.tgz"), tar(packageEntries()));
  return root;
}

test("release gate accepts all six exact architectures and records npm plus host checksums", (t) => {
  const root = fixture(t);
  const result = verifyReleaseAssets(root, { version: "0.9.2", writeChecksums: true });
  assert.equal(result.hosts, 6);
  assert.equal(fs.readFileSync(path.join(root, "SHA256SUMS.txt"), "utf8").trim().split("\n").length, 7);
  assert.deepEqual(verifyReleaseAssets(root, { version: "0.9.2" }), result);
  for (const rid of RELEASE_RIDS) {
    assert.doesNotThrow(() => verifyHostBinary(binary(rid), rid));
    const wrong = rid.replace(/(x64|arm64)$/, rid.endsWith("x64") ? "arm64" : "x64");
    assert.throws(() => verifyHostBinary(binary(wrong), rid), /architecture mismatch/);
  }
});

test("release gate rejects missing, unexpected, changed or mislabeled artifacts", (t) => {
  const root = fixture(t); verifyReleaseAssets(root, { version: "0.9.2", writeChecksums: true });
  const file = path.join(root, hostAssetName("linux-x64")); const original = fs.readFileSync(file);
  fs.rmSync(file); assert.throws(() => verifyReleaseAssets(root, { version: "0.9.2" }), /asset set/); fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(root, "unexpected.zip"), "x"); assert.throws(() => verifyReleaseAssets(root, { version: "0.9.2" }), /asset set/); fs.rmSync(path.join(root, "unexpected.zip"));
  const altered = Buffer.concat([original, Buffer.from("changed")]); fs.writeFileSync(file, altered);
  assert.throws(() => verifyReleaseAssets(root, { version: "0.9.2" }));
  fs.writeFileSync(file, tar([["raw-edge-bridge", binary("linux-arm64")]])); assert.throws(() => verifyHostArchive(file, "linux-x64"), /architecture mismatch/);
});

test("release archive readers reject duplicate, escaping and linked members", () => {
  assert.throws(() => readTarGz(tar([["../escaped", "x"]])), /unsafe/);
  assert.throws(() => readTarGz(tar([["raw-edge-bridge", "x", "2"]])), /unsupported/);
  assert.throws(() => readTarGz(tar([["a", "x"], ["a", "y"]])), /duplicate/);
  assert.throws(() => readZip(zip([["../escaped", "x"]])), /unsafe/);
  assert.throws(() => readZip(zip([["a", "x"], ["a", "y"]])), /duplicate/);
  assert.throws(() => readZip(Buffer.from("truncated zip")), /invalid/);
});

test("npm gate rejects source leakage, incomplete runtime and mismatched versions", (t) => {
  const root = fixture(t); const file = path.join(root, "raw-browser.tgz");
  assert.throws(() => verifyPackageArchive(file, "0.9.3"), /version/);
  fs.writeFileSync(file, tar([...packageEntries(), ["package/src/private.ts", "source"]])); assert.throws(() => verifyPackageArchive(file, "0.9.2"), /unexpected/);
  for (const missing of ["page-script.mjs", "page-script-worker.mjs", "subprocess.mjs", "subprocess-windows.ps1", "subprocess-windows.cs", "quarantine.mjs", "trace.mjs", "install-readiness.mjs",
    "page-operations.js", "managed-draft.js", "scene-state.js", "evidence-ledger.js", "observation-journal.js", "complex-scene.js", "service-worker.js", "bridge-core.js", "draft-contract.js", "draft-control.js",
    "draft-page.js", "draft-pending.js", "draft-proof.js", "Program.cs", "RawEdgeBridge.csproj"]) {
    fs.writeFileSync(file, tar(packageEntries().filter(([name]) => !name.endsWith(missing))));
    assert.throws(() => verifyPackageArchive(file, "0.9.2"), /missing npm runtime/);
  }
});

test("npm gate refuses private research and local journals", t=>{
  const file=path.join(fixture(t),"raw-browser.tgz");
  for (const extra of ["research/living-raw/PLAN.zh-CN.md", "research/human-lab/people/U01/memory.jsonl",
    "docs/.local/journal/part-1.jsonl", "test-support/draft-site.mjs"]) {
    fs.writeFileSync(file,tar([...packageEntries(), ["package/"+extra,"unexpected material"]]));
    assert.throws(()=>verifyPackageArchive(file,"0.9.2"),/unexpected/);
  }
});
