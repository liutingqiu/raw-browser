#!/usr/bin/env node
/** Validate the exact distribution files before they can be promoted. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, inflateRawSync } from "node:zlib";

export const RELEASE_RIDS = Object.freeze(["win-x64", "win-arm64", "linux-x64", "linux-arm64", "osx-x64", "osx-arm64"]);
const MAX_BYTES = 512 * 1024 * 1024;
export const hostAssetName = (rid) => "raw-bridge-host-" + rid + (rid.startsWith("win-") ? ".zip" : ".tar.gz");
const fail = (message) => { throw new Error("release validation: " + message); };
const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const text = (bytes) => bytes.toString("utf8").replace(/\0.*$/s, "");

function safeName(name) {
  if (!name || name.startsWith("/") || name.includes("\\") || name.split("/").some((part) => part === ".." || part === ".")) fail("unsafe archive member");
  return name;
}

export function readTarGz(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: MAX_BYTES });
  const files = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (tar.subarray(offset).some((byte) => byte !== 0)) fail("unexpected trailing tar data");
      break;
    }
    const checksum = text(header.subarray(148, 156)).trim();
    const actualSum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (!/^[0-7]+$/.test(checksum) || Number.parseInt(checksum, 8) !== actualSum) fail("invalid tar header checksum");
    const prefix = text(header.subarray(345, 500));
    const name = safeName((prefix ? prefix + "/" : "") + text(header.subarray(0, 100)));
    const rawSize = text(header.subarray(124, 136)).trim();
    if (!/^[0-7]+$/.test(rawSize)) fail("invalid tar size");
    const size = Number.parseInt(rawSize, 8);
    const kind = header[156];
    if (files.has(name)) fail("duplicate archive member: " + name);
    if (offset + 512 + size > tar.length) fail("truncated tar member: " + name);
    if (kind !== 0 && kind !== 48 && kind !== 53) fail("unsupported archive member: " + name);
    if (kind !== 53) files.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export function readZip(bytes) {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) fail("invalid or multi-disk ZIP");
  const count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) fail("invalid ZIP directory");
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const packed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameSize = bytes.readUInt16LE(offset + 28);
    const extraSize = bytes.readUInt16LE(offset + 30);
    const commentSize = bytes.readUInt16LE(offset + 32);
    const mode = bytes.readUInt32LE(offset + 38) >>> 16;
    const local = bytes.readUInt32LE(offset + 42);
    const name = safeName(bytes.subarray(offset + 46, offset + 46 + nameSize).toString("utf8"));
    if (flags & 1 || size > MAX_BYTES || ![0, 8].includes(method) || (mode & 0xf000) === 0xa000) fail("unsupported ZIP member: " + name);
    if (files.has(name)) fail("duplicate archive member: " + name);
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) fail("invalid ZIP local header");
    const localNameSize = bytes.readUInt16LE(local + 26);
    const localExtraSize = bytes.readUInt16LE(local + 28);
    const start = local + 30 + localNameSize + localExtraSize;
    if (start + packed > bytes.length || bytes.subarray(local + 30, local + 30 + localNameSize).toString("utf8") !== name) fail("ZIP header mismatch");
    const data = method === 0 ? bytes.subarray(start, start + packed) : inflateRawSync(bytes.subarray(start, start + packed), { maxOutputLength: MAX_BYTES });
    if (data.length !== size) fail("ZIP size mismatch");
    files.set(name, data);
    offset += 46 + nameSize + extraSize + commentSize;
  }
  return files;
}

export function verifyHostBinary(bytes, rid) {
  if (bytes.length < 64) fail("empty or truncated host for " + rid);
  const arm = rid.endsWith("arm64");
  if (rid.startsWith("linux-")) {
    if (bytes.subarray(0, 4).toString("hex") !== "7f454c46" || bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== (arm ? 183 : 62)) fail("ELF architecture mismatch for " + rid);
  } else if (rid.startsWith("win-")) {
    const pe = bytes.readUInt32LE(60);
    if (bytes.toString("ascii", 0, 2) !== "MZ" || pe + 26 > bytes.length || bytes.readUInt32LE(pe) !== 0x00004550 || bytes.readUInt16LE(pe + 4) !== (arm ? 0xaa64 : 0x8664) || bytes.readUInt16LE(pe + 24) !== 0x20b) fail("PE architecture mismatch for " + rid);
  } else if (rid.startsWith("osx-")) {
    if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== (arm ? 0x0100000c : 0x01000007)) fail("Mach-O architecture mismatch for " + rid);
  } else fail("unknown RID " + rid);
}

export function verifyHostArchive(file, rid) {
  const files = rid.startsWith("win-") ? readZip(fs.readFileSync(file)) : readTarGz(fs.readFileSync(file));
  const name = rid.startsWith("win-") ? "raw-edge-bridge.exe" : "raw-edge-bridge";
  if (files.size !== 1 || !files.has(name)) fail("host archive must contain only " + name);
  const bytes = files.get(name);
  verifyHostBinary(bytes, rid);
  return bytes;
}

export function verifyPackageArchive(file, version) {
  const files = readTarGz(fs.readFileSync(file));
  for (const name of files.keys()) {
    if (!name.startsWith("package/") || /^package\/(?:src|research|test|test-support)\//.test(name) || name.split("/").includes(".local")) {
      fail("unexpected npm archive member: " + name);
    }
  }
  for (const name of ["package.json", "dist/browser.js", "dist/browser-cli.js", "dist/page-helpers.js", "scripts/raw-bridge.mjs", "scripts/tab-owners.mjs", "scripts/permissions.mjs", "scripts/install-edge-bridge.mjs", "scripts/install-edge-bridge.ps1", "scripts/verify-release-assets.mjs", "mcp/raw-browser-mcp.mjs", "mcp/page-script.mjs", "mcp/page-script-worker.mjs", "mcp/subprocess.mjs", "mcp/subprocess-windows.ps1", "mcp/subprocess-windows.cs", "mcp/quarantine.mjs", "mcp/trace.mjs", "edge-bridge/extension/manifest.json"]) {
    if (!files.get("package/" + name)?.length) fail("missing npm runtime file: " + name);
  }
  const workerModules = ["service-worker", "bridge-core", "draft-contract", "draft-page", "draft-proof", "draft-pending", "draft-control"];
  for (const name of ["scripts/install-readiness.mjs", "dist/managed-draft.js", "dist/scene-state.js", "dist/evidence-ledger.js", "dist/observation-journal.js", "dist/complex-scene.js", "dist/page-operations.js",
    "edge-bridge/host/Program.cs", "edge-bridge/host/RawEdgeBridge.csproj",
    ...workerModules.map(module => "edge-bridge/extension/" + module + ".js")]) {
    if (!files.get("package/" + name)?.length) fail("missing npm runtime file: " + name);
  }
  const manifest = JSON.parse(files.get("package/package.json").toString("utf8"));
  if (manifest.name !== "raw-browser" || manifest.version !== version) fail("npm archive version/name mismatch");
  const extension = JSON.parse(files.get("package/edge-bridge/extension/manifest.json").toString("utf8"));
  if (extension.version !== version) fail("packed extension version mismatch");
  return { version, files: files.size };
}

export function verifyReleaseAssets(directory, { version, writeChecksums = false } = {}) {
  const assets = [...RELEASE_RIDS.map(hostAssetName), "raw-browser.tgz"];
  const actual = fs.readdirSync(directory).filter((name) => name !== "SHA256SUMS.txt").sort();
  if (JSON.stringify(actual) !== JSON.stringify([...assets].sort())) fail("asset set is incomplete or contains unexpected files");
  for (const rid of RELEASE_RIDS) verifyHostArchive(path.join(directory, hostAssetName(rid)), rid);
  const npm = verifyPackageArchive(path.join(directory, "raw-browser.tgz"), version);
  const expected = assets.sort().map((name) => digest(fs.readFileSync(path.join(directory, name))) + "  " + name).join("\n") + "\n";
  const sums = path.join(directory, "SHA256SUMS.txt");
  if (writeChecksums) fs.writeFileSync(sums, expected);
  if (fs.readFileSync(sums, "utf8").replace(/\r\n/g, "\n") !== expected) fail("checksums do not match the exact artifact set");
  return { version, hosts: RELEASE_RIDS.length, packageFiles: npm.files };
}

const directlyInvoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (directlyInvoked) {
  const args = process.argv.slice(2);
  const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const version = String(value("--version") || JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version).replace(/^v/, "");
  if (args.includes("--host")) {
    verifyHostArchive(path.resolve(value("--host")), value("--rid"));
    console.log("host archive verified");
  } else console.log(JSON.stringify(verifyReleaseAssets(path.resolve(value("--dir") || "release-assets"), { version, writeChecksums: args.includes("--write-checksums") })));
}
