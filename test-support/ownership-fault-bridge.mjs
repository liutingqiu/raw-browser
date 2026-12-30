#!/usr/bin/env node
// Faults exercise the MCP transport contract without opening a browser.
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [, , command, ...args] = process.argv;
const stateFile = process.env.STUB_TABS;
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (process.env.STUB_TRACE) fs.appendFileSync(process.env.STUB_TRACE, `${JSON.stringify({ command, args })}\n`);

function fail(error) {
  process.stdout.write(`${JSON.stringify({ error })}\n`);
  process.exit(1);
}

if (command === "eval" && args[1] === "__test_block__") {
  fs.writeFileSync(process.env.STUB_STARTED, "started");
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(process.env.STUB_RELEASE)) {
    if (Date.now() >= deadline) fail("test release timed out");
    await sleep(10);
  }
  process.stdout.write("true\n");
  process.exit(0);
}

if (command === "tabs" && state.failListing) fail("debugger socket unavailable");
if (command === "close") {
  const outcome = state.closeOutcomes?.[String(args[0])];
  if (outcome === "reject") fail("browser refused to close this tab");
  if (outcome === "disconnect") fail("debugger socket disconnected");
  if (outcome === "lostReplyClosed") {
    state.tabs = state.tabs.filter((tab) => String(tab.id) !== String(args[0]));
    fs.writeFileSync(stateFile, JSON.stringify(state));
    fail("debugger socket disconnected after sending close");
  }
}
await import("./stub-bridge.mjs");
