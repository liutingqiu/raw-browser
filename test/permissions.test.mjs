import "./_setup.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  accessFor,
  approveOrigin,
  assertPermissionsHealthy,
  originFor,
  PermissionsPolicyError,
  readPermissions,
} from "../scripts/permissions.mjs";

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raw-perms-")), "permissions.json");

test("Permissions: default is allow, so raw stays frictionless", () => {
  const file = tempFile();
  assert.deepEqual(accessFor("https://example.com/x", { file }), {
    origin: "https://example.com",
    decision: "allow",
    source: "default",
  });
});

test("Permissions: ask mode makes an unapproved origin need confirmation", () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ defaultAccess: "ask", origins: {} }));
  assert.equal(accessFor("https://new.example/", { file }).decision, "ask");
});

test("Permissions: an explicit origin entry wins over the default", () => {
  const file = tempFile();
  fs.writeFileSync(
    file,
    JSON.stringify({
      defaultAccess: "ask",
      origins: { "https://ok.example": { access: "allow" }, "https://no.example": { access: "deny" } },
    }),
  );
  assert.equal(accessFor("https://ok.example/a", { file }).decision, "allow");
  assert.equal(accessFor("https://no.example/a", { file }).decision, "deny");
});

test("Permissions: approve writes a persistent allow", () => {
  const file = tempFile();
  const origin = approveOrigin("https://example.com/path", { file });
  assert.equal(origin, "https://example.com");
  assert.equal(readPermissions(file).origins["https://example.com"].access, "allow");
  assert.equal(accessFor("https://example.com/other", { file }).decision, "allow");
});

test("Permissions: bare hosts and ports normalize, other schemes are outside the model", () => {
  assert.equal(originFor("example.com:8080/x"), "https://example.com:8080");
  assert.equal(originFor("http://a.example:80/x"), "http://a.example");
  assert.equal(originFor("file:///tmp/a.html"), null);
  assert.equal(originFor("about:blank"), null);
  assert.equal(accessFor("file:///tmp/a.html", { file: tempFile() }).decision, "allow");
});

test("Permissions: corrupt configured policy blocks reads, access and approval without rewriting it", () => {
  const file = tempFile();
  const damaged = "{ not json";
  fs.writeFileSync(file, damaged);
  for (const action of [() => readPermissions(file), () => accessFor("https://example.com", { file }), () => assertPermissionsHealthy(file), () => approveOrigin("https://example.com", { file })]) {
    assert.throws(action, (error) => {
      assert.ok(error instanceof PermissionsPolicyError);
      assert.equal(error.code, "RAW_PERMISSIONS_INVALID_JSON");
      assert.equal(error.path, file);
      assert.match(error.recovery, /Approval cannot replace/);
      assert.equal(error.toJSON().code, error.code);
      return true;
    });
  }
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
});

test("Permissions: invalid schema never normalizes into a broader policy", () => {
  const file = tempFile();
  for (const raw of [null, [], {}, { defaultAccess: "alow" }, { version: 2, defaultAccess: "allow" }, { defaultAccess: "allow", origin: {} }, { defaultAccess: "ask", origins: [] }, { defaultAccess: "ask", origins: { "https://x.example": { access: "alow" } } }, { defaultAccess: "ask", origins: { "https://x.example/path": { access: "allow" } } }, { defaultAccess: "ask", origins: { "https://x.example": { access: "deny", approvedAt: -1 } } }]) {
    fs.writeFileSync(file, JSON.stringify(raw));
    assert.throws(() => accessFor("https://x.example", { file }), { code: "RAW_PERMISSIONS_INVALID_SCHEMA" });
  }
});

test("Permissions: an unreadable configured path is not treated as a missing first-use file", () => {
  const file = tempFile();
  fs.mkdirSync(file);
  assert.throws(() => readPermissions(file), { code: "RAW_PERMISSIONS_UNREADABLE" });
  assert.throws(() => approveOrigin("https://x.example", { file }), { code: "RAW_PERMISSIONS_UNREADABLE" });
  assert.equal(fs.statSync(file).isDirectory(), true);
});

test("Permissions: policy damage invalidates a previously cached approval and can be repaired", () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ defaultAccess: "allow" }));
  assert.equal(accessFor("https://x.example", { file }).decision, "allow");
  fs.writeFileSync(file, "{broken");
  assert.throws(() => accessFor("https://x.example", { file }), { code: "RAW_PERMISSIONS_INVALID_JSON" });
  // Non-http actions must still validate configured policy before the caller acts.
  assert.throws(() => accessFor("about:blank", { file }), { code: "RAW_PERMISSIONS_INVALID_JSON" });
  fs.writeFileSync(file, JSON.stringify({ version: 1, defaultAccess: "deny", origins: {} }));
  assert.equal(accessFor("https://x.example", { file }).decision, "deny");
  fs.unlinkSync(file);
  assert.throws(() => accessFor("https://x.example", { file }), { code: "RAW_PERMISSIONS_UNREADABLE" });
  assert.throws(() => approveOrigin("https://x.example", { file }), { code: "RAW_PERMISSIONS_UNREADABLE" });
});
