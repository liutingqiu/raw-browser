#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BROWSER_PROFILE as DEFAULT_BROWSER_PROFILE, DOWNLOAD_DIR as DEFAULT_DOWNLOAD_DIR } from "./paths.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE_INSTALLER = path.join(PACKAGE_ROOT, "scripts", "install-edge-bridge.mjs");

const HELP = `raw - browser automation runtime

Usage:
  raw doctor [--json]
  raw profiles list [--json]
  raw profiles select --browser chrome|edge --profile-id ID [--dry-run] [--json]
  raw setup [--mode extension --browser chrome|edge | --mode direct] [--dry-run] [--json]
  raw mcp-config --browser chrome|edge --profile-id ID --agent NAME [--format json|toml]
                 [--client-config PATH ...] [--json]
  raw status
  raw run [options] < script.js
  raw run -e "console.log(await page.title())"

Options:
  -e, --eval CODE       Run CODE instead of reading stdin
  --timeout-ms N        Script timeout in milliseconds (default: 180000)
  --space NAME          Use an ephemeral isolated browser context
  --headless            Launch the browser headless when it is not already running
  --profile PATH        Override the persistent browser profile directory
  --port N              Override the CDP port (default 9222 direct, 9333/9334 bridge)
  --browser PATH        Use a specific Chrome or Edge executable
  --downloads PATH      Override the browser download directory
  --output-dir PATH     Directory for inline images returned by the runtime
  -h, --help            Show this help

The profile config at ~/.raw/browser-profiles/current.json selects direct CDP
mode or an extension bridge (mode "edge-extension" / "chrome-extension").
When several profiles are connected, list them and select the intended profile
ID. Selection verifies its live bridge before updating current.json. Setup
prepares an installation plan and never installs or replaces policy files.
With no setup options, choose an existing signed-in extension profile or a
dedicated direct test profile. mcp-config prints one server fragment per logical
agent; it only inspects explicitly named JSON/simple TOML client files, never
edits them or counts/kills processes. Unknown syntax is reported as inconclusive.
`;

function takeValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

function onboardingOptions(input: string[], selecting: boolean) {
  let browser = "";
  let profileId = "";
  let mode = "";
  let dryRun = false;
  const seen = new Set<string>();
  for (let index = 0; index < input.length; index++) {
    const option = input[index];
    if (seen.has(option)) throw new Error("duplicate onboarding option");
    seen.add(option);
    if (option === "--json") continue;
    if (option === "--dry-run") dryRun = true;
    else if (option === "--browser") { browser = takeValue(input, index, option); index++; }
    else if (option === "--mode" && !selecting) { mode = takeValue(input, index, option); index++; }
    else if (option === "--profile-id" && selecting) { profileId = takeValue(input, index, option); index++; }
    else throw new Error("unknown onboarding option; use --help");
  }
  if (selecting && (!browser || !profileId)) throw new Error(selecting
    ? "usage: raw profiles select --browser chrome|edge --profile-id ID [--dry-run] [--json]"
    : "usage: raw setup --browser chrome|edge [--dry-run] [--json]");
  return { browser, profileId, mode, dryRun };
}

function mcpOptions(input: string[]) {
  const values: Record<string, string> = {};
  const clientConfigs: string[] = [];
  for (let index = 0; index < input.length; index++) {
    const option = input[index];
    if (option === "--json") continue;
    if (!["--browser", "--profile-id", "--agent", "--format", "--client-config"].includes(option)) throw new Error("unknown mcp-config option; use --help");
    const value = takeValue(input, index, option); index++;
    if (option === "--client-config") clientConfigs.push(value);
    else { if (values[option] !== undefined) throw new Error("duplicate mcp-config option"); values[option] = value; }
  }
  if (!values["--browser"] || !values["--profile-id"] || !values["--agent"]) throw new Error("usage: raw mcp-config --browser chrome|edge --profile-id ID --agent NAME [--format json|toml] [--client-config PATH ...] [--json]");
  return { browser: values["--browser"], profileId: values["--profile-id"], agent: values["--agent"], format: values["--format"], clientConfigs };
}

function displayCommand(command: string[]) {
  const text = command.map((part) => process.platform === "win32"
    ? "'" + part.replaceAll("'", "''") + "'"
    : "'" + part.replaceAll("'", "'\"'\"'") + "'").join(" ");
  return process.platform === "win32" ? "& " + text : text;
}

const args = process.argv.slice(2);
let command = "run";
if (args[0] && !args[0].startsWith("-")) command = args.shift()!;

const rawHome = process.env.RAW_HOME || path.join(os.homedir(), ".raw");

function configureBrowser() {
  const browserProfileConfig = path.join(rawHome, "browser-profiles", "current.json");
  let defaultBrowserProfile = DEFAULT_BROWSER_PROFILE;
  let defaultBrowserPath: string | undefined;
  let bridgeBrowser: "edge" | "chrome" | undefined;

  try {
    const current = JSON.parse(fs.readFileSync(browserProfileConfig, "utf8").replace(/^﻿/, ""));
    if (typeof current.profile === "string" && path.isAbsolute(current.profile)) defaultBrowserProfile = current.profile;
    if (typeof current.browser === "string" && path.isAbsolute(current.browser)) defaultBrowserPath = current.browser;
    if (current.mode === "edge-extension") bridgeBrowser = "edge";
    else if (current.mode === "chrome-extension") bridgeBrowser = "chrome";
    else if (current.mode === "extension") bridgeBrowser = current.browser === "chrome" ? "chrome" : "edge";
    if (typeof current.account === "string" && current.account.trim()) {
      process.env.RAW_BROWSER_ACCOUNT ??= current.account.trim();
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      process.stderr.write(`raw: invalid browser profile config ${browserProfileConfig}: ${error.message}\n`);
      process.exit(2);
    }
  }

  process.env.RAW_BROWSER_PROFILE ??= defaultBrowserProfile;
  if (defaultBrowserPath) process.env.RAW_BROWSER_PATH ??= defaultBrowserPath;
  if (bridgeBrowser) {
    const bridgeConfigPath = path.join(rawHome, `${bridgeBrowser}-bridge.json`);
    try {
      const bridgeConfig = JSON.parse(fs.readFileSync(bridgeConfigPath, "utf8").replace(/^﻿/, ""));
      if (typeof bridgeConfig.token !== "string" || !bridgeConfig.token) {
        throw new Error("missing token");
      }
      process.env.RAW_BROWSER_EXTERNAL_BRIDGE ??= "1";
      process.env.RAW_BROWSER_BRIDGE_BROWSER ??= bridgeBrowser;
      process.env.RAW_BROWSER_BRIDGE_TOKEN ??= bridgeConfig.token;
      process.env.RAW_BRIDGE_CONFIG ??= bridgeConfigPath;
    } catch (error: any) {
      process.stderr.write(
        `raw: cannot use the ${bridgeBrowser} extension bridge (${bridgeConfigPath}): ${error.message}. Run the bridge installer first: node "${BRIDGE_INSTALLER}" --browser ${bridgeBrowser}.\n`,
      );
      process.exit(2);
    }
  }
  process.env.RAW_DOWNLOAD_DIR ??= DEFAULT_DOWNLOAD_DIR;
}

if (command === "help" || args.includes("-h") || args.includes("--help")) {
  process.stdout.write(HELP);
} else if (command === "mcp-config") {
  const json = args.includes("--json");
  try {
    const diagnostics = await import("./cli-diagnostics.ts");
    const result = diagnostics.mcpConfigPlan(rawHome, mcpOptions(args));
    if (json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else {
      process.stdout.write(result.configurationText + "\n" + result.identity + "\n");
      for (const inspection of result.inspections) {
        process.stdout.write(inspection.path + ": " + inspection.status + "\n");
        for (const group of inspection.equivalentDefinitions) process.stdout.write("Equivalent Raw definitions: " + group.join(", ") + "\n");
        if (inspection.proposedNameExists) process.stdout.write("The proposed server name already exists; review it before adding another entry.\n");
        if (inspection.equivalentToProposed.length) process.stdout.write("Existing equivalent to this fragment: " + inspection.equivalentToProposed.join(", ") + "\n");
        process.stdout.write(inspection.nextAction + "\n");
      }
      process.stdout.write(result.nextAction + "\n");
    }
  } catch (error: any) {
    const message = error instanceof Error ? error.message : "MCP configuration planning failed.";
    if (json) process.stdout.write(JSON.stringify({ version: 1, ok: false, applied: false, error: { code: error?.code || "RAW_MCP_CONFIG_FAILED", message } }, null, 2) + "\n");
    else process.stderr.write("raw: " + message + "\n");
    process.exitCode = 2;
  }
} else if (command === "setup" || (command === "profiles" && args[0] === "select")) {
  const json = args.includes("--json");
  try {
    const selecting = command === "profiles";
    const options = onboardingOptions(selecting ? args.slice(1) : args, selecting);
    const diagnostics = await import("./cli-diagnostics.ts");
    if (selecting) {
      const result = await diagnostics.selectProfile(rawHome, options);
      if (json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      else {
        process.stdout.write("Raw profile selection: " + (result.applied ? "applied" : "verified preview") + "\n");
        process.stdout.write(result.browser + " " + result.profileId + " on local port " + result.port + "\n");
        process.stdout.write("configuration: " + result.configFile + "\n");
        if (result.backup) process.stdout.write("backup: " + result.backup + "\n");
        if (result.environmentOverrides.account || result.environmentOverrides.port) process.stdout.write("Environment overrides are set; clear them to use the saved profile selection.\n");
        process.stdout.write(result.nextAction + "\n");
      }
    } else {
      const result = await diagnostics.setupPlan(rawHome, options);
      if (json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      else {
        process.stdout.write("Raw setup plan (no changes): " + result.mode + (result.browser ? " · " + result.browser : "") + "\n");
        if ("choices" in result) for (const choice of result.choices || []) process.stdout.write(choice.title + ": " + displayCommand(choice.command) + "\n");
        if ("configurationProposal" in result && result.configurationProposal) process.stdout.write("Configuration proposal (apply manually after review):\n" + JSON.stringify(result.configurationProposal, null, 2) + "\n");
        for (const step of result.steps) process.stdout.write(step.id + ": " + step.status + ("path" in step ? " · " + step.path : "") + "\n  " + step.action + "\n");
        for (const issue of result.issues) process.stdout.write(issue.code + ": " + issue.message + (issue.recovery ? " " + issue.recovery : "") + "\n");
        if (result.installerPreviewCommand && result.installerCommand) {
          process.stdout.write("Preview installer: " + displayCommand(result.installerPreviewCommand) + "\n");
          process.stdout.write("Install explicitly: " + displayCommand(result.installerCommand) + "\n");
        }
        process.stdout.write(result.nextAction + "\n");
      }
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error: any) {
    const code = typeof error?.code === "string" ? error.code : "RAW_ONBOARDING_FAILED";
    const detail = error instanceof Error ? error.message : "Onboarding could not complete.";
    const message = error?.applied === true ? "Profile selection was applied, but cleanup failed: " + detail : detail;
    if (json) process.stdout.write(JSON.stringify({ version: 1, ok: false, applied: error?.applied === true, error: { code, message, recovery: typeof error?.recovery === "string" ? error.recovery : "Use --help or raw doctor to inspect the issue." } }, null, 2) + "\n");
    else process.stderr.write("raw: " + message + "\n");
    process.exitCode = typeof error?.code === "string" ? 1 : 2;
  }
} else if (command === "doctor" || command === "profiles") {
  try {
    const json = args.includes("--json");
    const options = args.filter((arg) => arg !== "--json");
    if (command === "doctor" && options.length) throw new Error(`unknown doctor option "${options[0]}"`);
    if (command === "profiles" && (options.length !== 1 || options[0] !== "list")) throw new Error("usage: raw profiles list [--json]");
    const diagnostics = await import("./cli-diagnostics.ts");
    const result = command === "doctor" ? await diagnostics.doctor(rawHome) : diagnostics.listProfiles(rawHome);
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      process.stdout.write(`Raw ${command === "doctor" ? "diagnostics (read-only)" : "profiles"}: ${result.ok ? "ok" : "needs attention"}\n`);
      process.stdout.write(`mode: ${result.current.mode}\n`);
      for (const profile of result.profiles) process.stdout.write(`${profile.selected ? "*" : "-"} ${profile.browser} ${profile.profileId || "identity pending"}  pid=${profile.pid} port=${profile.port} ${profile.alive ? "running" : "stale"}\n`);
      if (!result.profiles.length) process.stdout.write("No extension profiles are registered.\n");
      const probes = "probes" in result && Array.isArray(result.probes) ? result.probes : [];
      for (const probe of probes) process.stdout.write(`${probe.browser} local port ${probe.port}: ${probe.status}${probe.readiness ? ` (${probe.readiness})` : ""}\n`);
      for (const issue of result.issues) process.stdout.write(`${issue.code}: ${issue.message}${issue.recovery ? ` ${issue.recovery}` : ""}\n`);
    }
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`raw: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
} else if (command !== "run" && command !== "status") {
  process.stderr.write(`raw: unknown command "${command}"\n\n${HELP}`);
  process.exitCode = 2;
} else {
  try {
    configureBrowser();
    let code: string | undefined;
    let timeoutMs = 180_000;
    let space: string | undefined;
    let outputDir: string | undefined;

    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "-e" || arg === "--eval") { code = takeValue(args, index, arg); index++; }
      else if (arg === "--timeout-ms") { timeoutMs = Number(takeValue(args, index, arg)); index++; }
      else if (arg === "--space") { space = takeValue(args, index, arg); index++; }
      else if (arg === "--headless") process.env.RAW_BROWSER_HEADLESS = "1";
      else if (arg === "--profile") { process.env.RAW_BROWSER_PROFILE = path.resolve(takeValue(args, index, arg)); index++; }
      else if (arg === "--port") { process.env.RAW_BROWSER_PORT = takeValue(args, index, arg); index++; }
      else if (arg === "--browser") { process.env.RAW_BROWSER_PATH = path.resolve(takeValue(args, index, arg)); index++; }
      else if (arg === "--downloads") { process.env.RAW_DOWNLOAD_DIR = path.resolve(takeValue(args, index, arg)); index++; }
      else if (arg === "--output-dir") { outputDir = path.resolve(takeValue(args, index, arg)); index++; }
      else throw new Error(`unknown option "${arg}"`);
    }

    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) throw new Error("--timeout-ms must be an integer between 1 and 3600000");

    const bridgeMode = process.env.RAW_BROWSER_EXTERNAL_BRIDGE === "1";
    if (space && bridgeMode) {
      throw new Error("--space needs Target.createBrowserContext, which the extension bridge cannot provide. Use direct CDP mode or drop --space.");
    }
    if (process.env.RAW_BROWSER_HEADLESS === "1" && bridgeMode) {
      process.stderr.write("raw: --headless is ignored in extension bridge mode; that browser is already running.\n");
    }

    if (command === "status") process.env.RAW_BROWSER_STATUS = "1";
    const runtime = await import("./browser.ts");
    if (command === "status") {
      process.stdout.write(`${await runtime.browserStatus()}\n`);
    } else {
      if (code === undefined) {
        if (process.stdin.isTTY) throw new Error("provide JavaScript with stdin or --eval");
        code = fs.readFileSync(0, "utf8");
      }
      if (!code.trim()) throw new Error("browser script is empty");
      const result = await runtime.runBrowserScript(code, { timeoutMs, space });
      process.stdout.write(`${result.text}\n`);
      if (result.images?.length) {
        const dir = outputDir ?? process.env.RAW_DOWNLOAD_DIR!;
        fs.mkdirSync(dir, { recursive: true });
        for (let index = 0; index < result.images.length; index++) {
          const image = result.images[index];
          const extension = image.mime === "image/jpeg" ? "jpg" : "png";
          const file = path.join(dir, `raw-browser-${Date.now()}-${index + 1}.${extension}`);
          fs.writeFileSync(file, Buffer.from(image.data, "base64"));
          process.stdout.write(`[raw-browser image] ${file}\n`);
        }
      }
      if (result.failed) process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`raw: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
