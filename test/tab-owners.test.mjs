import "./_setup.mjs";

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  claimTab,
  ownerOf,
  ownerSessionOf,
  ownedTabIds,
  pruneRegistry,
  readRegistry,
  releaseTab,
  renameOwner,
  sanitizeLabel,
} from "../scripts/tab-owners.mjs";

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raw-owners-")), "tab-owners.json");

test("TabOwners: claim, persist and look up an owner", () => {
  const file = tempFile();
  claimTab("alpha", "1", { file });
  assert.equal(ownerOf("1", { file }), "alpha");
  assert.deepEqual(ownedTabIds("alpha", { file }), ["1"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).tabs, { 1: "alpha" });
});

test("TabOwners: another agent cannot take a tab unless it forces", () => {
  const file = tempFile();
  claimTab("alpha", "1", { file });
  assert.throws(() => claimTab("beta", "1", { file }), /controlled by "alpha"/);
  claimTab("beta", "1", { file, force: true });
  assert.equal(ownerOf("1", { file }), "beta");
  assert.deepEqual(ownedTabIds("alpha", { file }), []);
});

test("TabOwners: release keeps the tab open but gives up ownership", () => {
  const file = tempFile();
  claimTab("alpha", "1", { file });
  releaseTab("alpha", "1", { file });
  assert.equal(ownerOf("1", { file }), null);
  assert.deepEqual(ownedTabIds("alpha", { file }), []);
  assert.equal(readRegistry(file).owners.alpha, undefined);
  // Releasing an already-unowned tab is a no-op; another owner's tab is refused.
  releaseTab("alpha", "1", { file });
  claimTab("alpha", "2", { file });
  assert.throws(() => releaseTab("beta", "2", { file }), /controlled by "alpha"/);
  claimTab("beta", "2", { file, force: true });
});

test("TabOwners: renaming an agent carries its tabs over", () => {
  const file = tempFile();
  claimTab("alpha", "1", { file });
  claimTab("alpha", "2", { file });
  renameOwner("alpha", "alpha-2", { file });
  assert.deepEqual(ownedTabIds("alpha-2", { file }).sort(), ["1", "2"]);
  assert.deepEqual(ownedTabIds("alpha", { file }), []);
});

test("TabOwners: pruning forgets tabs that closed", () => {
  const file = tempFile();
  claimTab("alpha", "1", { file });
  claimTab("alpha", "2", { file });
  pruneRegistry(["2", "3"], { file });
  assert.deepEqual(ownedTabIds("alpha", { file }), ["2"]);
});

test("TabOwners: a corrupt registry reads as empty instead of blocking agents", () => {
  const file = tempFile();
  fs.writeFileSync(file, "{ not json");
  assert.deepEqual(readRegistry(file).tabs, {});
  claimTab("alpha", "7", { file });
  assert.equal(ownerOf("7", { file }), "alpha");
});

test("TabOwners: labels are trimmed and bounded", () => {
  assert.equal(sanitizeLabel("  dsh  "), "dsh");
  assert.equal(sanitizeLabel(""), "agent");
  assert.equal(sanitizeLabel("x".repeat(50)).length, 32);
  assert.equal(sanitizeLabel("a\u0000b"), "ab");
});

test("TabOwners: first run creates a missing RAW_HOME directory before locking", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "raw-owners-fresh-"));
  const missingRawHome = path.join(base, "nested", ".raw");
  const file = path.join(missingRawHome, "tab-owners-chrome.json");
  assert.equal(fs.existsSync(missingRawHome), false);
  claimTab("alpha", "42", { file });
  assert.equal(ownerOf("42", { file }), "alpha");
  pruneRegistry(["42"], { file });
  assert.deepEqual(ownedTabIds("alpha", { file }), ["42"]);
});

test("TabOwners: scoped renameOwner moves only the caller's tabs", () => {
  const file = tempFile();
  claimTab("shared", "1", { file });
  claimTab("shared", "2", { file });
  renameOwner("shared", "renamed", { file, tabIds: ["2"] });
  assert.equal(ownerOf("1", { file }), "shared");
  assert.equal(ownerOf("2", { file }), "renamed");
  assert.deepEqual(ownedTabIds("shared", { file }), ["1"]);
  assert.deepEqual(ownedTabIds("renamed", { file }), ["2"]);
});


test("TabOwners: identical display labels do not merge immutable sessions", () => {
  const file = tempFile();
  const a = { file, sessionId: "session-A" };
  const b = { file, sessionId: "session-B" };
  claimTab("shared", "1", a);
  claimTab("shared", "2", b);
  assert.deepEqual(ownedTabIds("shared", a), ["1"]);
  assert.deepEqual(ownedTabIds("shared", b), ["2"]);
  assert.equal(ownerOf("1", { file }), "shared");
  assert.equal(ownerSessionOf("1", { file }), "session-A");
  assert.throws(() => claimTab("shared", "1", b), /controlled by "shared"/);
  assert.throws(() => releaseTab("shared", "1", b), /controlled by "shared"/);

  const keyBeforeRename = readRegistry(file).tabs["2"];
  renameOwner("shared", "renamed", b);
  assert.equal(readRegistry(file).tabs["2"], keyBeforeRename);
  assert.equal(ownerOf("1", { file }), "shared");
  assert.equal(ownerOf("2", { file }), "renamed");
  assert.equal(ownerSessionOf("2", { file }), "session-B");
  assert.deepEqual(ownedTabIds("any display label", b), ["2"]);
});

test("TabOwners: version 1 ownership is preserved and never adopted by label", () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    owners: { shared: { label: "shared", tabs: ["1"], updatedAt: 12 } },
    tabs: { 1: "shared" }, groups: { 1: "original-task" },
  }));
  const options = { file, sessionId: "new-session" };
  assert.deepEqual(ownedTabIds("shared", options), []);
  assert.equal(ownerOf("1", { file }), "shared");
  assert.equal(ownerSessionOf("1", { file }), null);
  assert.throws(() => claimTab("shared", "1", options), /controlled by "shared"/);
  claimTab("shared", "2", options);
  assert.equal(readRegistry(file).groups["1"], "original-task");
  assert.equal(ownerSessionOf("1", { file }), null);
  assert.equal(ownerSessionOf("2", { file }), "new-session");
  claimTab("shared", "1", { ...options, force: true });
  assert.equal(ownerSessionOf("1", { file }), "new-session");
});
