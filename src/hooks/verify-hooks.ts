#!/usr/bin/env bun
// SessionStart hook: verify that the cc-settings install hasn't been tampered
// with since setup.sh last ran. Two independent checks:
//
//   1. Settings fingerprint — SHA256 of the hooks section and of the plugin
//      keys (enabledPlugins, extraKnownMarketplaces, pluginConfigs) of
//      ~/.claude/settings.json vs the fingerprint written by setup.ts.
//      Catches injected hook ENTRIES (the Shai-Hulud worm pattern, May 2026)
//      and dropped-in plugins.
//   2. Installed-runtime content manifest — SHA256 of managed source files and
//      every production dependency vs the manifest written by setup.ts.
//      A stdlib-only bootstrap runs this check before dependency-backed code.
//
// It also shows the user the safety-net checks personal overrides lift, every
// session, as a top-level `systemMessage`.
//
// Fail closed for runtime integrity: a missing, unreadable, or mismatched
// manifest prevents dependency-backed checks from loading. We still never
// block session start; the hook prints a warning and returns successfully.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const RULE = "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━";

interface TrustedModules {
  audit: typeof import("../lib/audit-hooks.ts");
  fingerprint: typeof import("../lib/hooks-fingerprint.ts");
  hooksBlock: typeof import("../lib/hooks-block.ts");
}

interface BootstrapDifferences {
  status: "checked";
  changed: string[];
  unmanifested: string[];
}

type BootstrapResult = { status: "unavailable"; diagnostic: string } | BootstrapDifferences;

const claudeDir = join(homedir(), ".claude");
const srcDir = join(claudeDir, "src");

// Plain SessionStart stdout is context for the model, not shown to the user.
const lines: string[] = [];
function say(line = ""): void {
  lines.push(line);
}

// Claude Code's hook output schema declares `systemMessage` as "Warning message
// shown to the user" (read from the schema bundled in the 2.1.333 binary; hook
// reference: https://code.claude.com/docs/en/hooks). Once stdout is that JSON object, the warning lines ride along as SessionStart
// additionalContext, which reaches the model as plain stdout did.
function flush(notice: string | null): void {
  const text = lines.join("\n");
  if (notice === null) {
    if (lines.length > 0) console.log(text);
    return;
  }
  const context =
    lines.length > 0
      ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }
      : {};
  console.log(JSON.stringify({ systemMessage: notice, ...context }));
}

function isSafeManifestPath(value: string): boolean {
  return value.length > 0 && !value.startsWith("/") && !value.split(/[/\\]/).includes("..");
}

async function hashRegularFile(path: string): Promise<string | null> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  } catch {
    return null;
  }
}

async function walkDependencyFiles(dir: string, prefix: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      files.push(rel);
    } else if (entry.isDirectory()) {
      files.push(...(await walkDependencyFiles(join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

/** Verify dependency bytes before importing any module that can load Zod. */
async function verifyRuntimeIntegrityBootstrap(): Promise<BootstrapResult> {
  const manifestPath = join(claudeDir, ".cc-settings-src-manifest");
  if (!existsSync(manifestPath)) {
    return { status: "unavailable", diagnostic: "integrity manifest (missing)" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }
  const files = (parsed as Record<string, unknown>).files;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }
  const entries = Object.entries(files);
  if (
    entries.some(
      ([rel, hash]) =>
        !isSafeManifestPath(rel) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash),
    )
  ) {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }

  const changed: string[] = [];
  const HASH_CONCURRENCY = 32;
  for (let i = 0; i < entries.length; i += HASH_CONCURRENCY) {
    const batch = entries.slice(i, i + HASH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async ([rel, expected]) =>
        (await hashRegularFile(join(srcDir, rel))) === expected ? null : rel,
      ),
    );
    for (const rel of results) {
      if (rel !== null) changed.push(rel);
    }
  }
  const dependencyDir = join(srcDir, "node_modules");
  const onDiskDependencies = existsSync(dependencyDir)
    ? await walkDependencyFiles(dependencyDir, "node_modules")
    : [];
  const manifested = new Set(entries.map(([rel]) => rel));
  const unmanifested = onDiskDependencies.filter((rel) => !manifested.has(rel));
  return { status: "checked", changed, unmanifested };
}

function printRuntimeMismatch(result: BootstrapResult): void {
  say("");
  say(RULE);
  say("⚠  cc-settings: installed runtime differs from install manifest");
  say(RULE);
  say("   Managed scripts or production dependencies changed since setup.sh.");
  if (result.status === "unavailable") {
    say(`   modified or removed: ${result.diagnostic}`);
  } else if (result.changed.length > 0) {
    say(`   modified or removed: ${fileList(result.changed)}`);
  }
  if (result.status === "checked" && result.unmanifested.length > 0) {
    say(`   unexpected dependency file(s): ${fileList(result.unmanifested)}`);
  }
  say("");
  say("   Dependency-backed checks were not loaded. Claude Code may continue,");
  say("   but inspect the install before trusting later hooks.");
  say("");
  say("   Inspect with:  bun ~/.claude/src/scripts/audit-hooks.ts");
  say("   If legitimate: re-run setup.sh to reinstall and refresh the manifest.");
  say("   If unknown:    see SECURITY.md in cc-settings repo.");
  say(RULE);
  say("");
}

// Setup refreshes the fingerprint when it applies personal overrides, so a
// lifted check never shows as a mismatch. Read from the wired hook commands,
// which are what the safety net receives, not from personal-overrides.json.
async function liftedChecksNotice(modules: TrustedModules): Promise<string | null> {
  const settings: unknown = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"));
  const lifted = modules.hooksBlock.liftedSafetyNetChecks(settings);
  if (lifted.length === 0) return null;
  return `ℹ cc-settings: safety-net checks lifted by personal overrides: ${lifted.join(", ")}`;
}

// A dropped rule leaves no trace in settings.json, so it is read from the
// applied set setup records in the baseline.
async function droppedRulesNotice(): Promise<string | null> {
  const baseline: unknown = JSON.parse(
    await readFile(join(claudeDir, ".cc-settings-baseline.json"), "utf8"),
  );
  const permissions = (
    baseline as { personal_overrides?: { permissions?: Record<string, unknown> } } | null
  )?.personal_overrides?.permissions;
  const rules = (key: string): string[] => {
    const list = permissions?.[key];
    return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string") : [];
  };
  const dropped = [
    ...rules("dropAsk").map((r) => `ask ${JSON.stringify(r)}`),
    ...rules("dropDeny").map((r) => `deny ${JSON.stringify(r)}`),
  ];
  if (dropped.length === 0) return null;
  return `ℹ cc-settings: permission rules dropped by personal overrides: ${dropped.join(", ")}`;
}

async function checkHooksFingerprint(modules: TrustedModules): Promise<void> {
  const verify = await modules.fingerprint.verifyAgainstSettings();
  if (verify.status === "missing-settings") return;
  if (verify.status === "match") {
    // Record written before plugin keys were fingerprinted: hooks are checked,
    // plugins are not until setup rewrites the record.
    if (verify.coverage === "legacy") {
      say("ℹ cc-settings: plugin keys are not fingerprinted yet — run setup.sh to cover them.");
    }
    return;
  }

  // No fingerprint = fresh install or pre-fingerprint cc-settings version.
  // Print a one-line nudge, no alarm.
  if (verify.status === "missing-fingerprint") {
    say(
      "ℹ cc-settings: no hooks fingerprint yet — run setup.sh to enable supply-chain integrity check.",
    );
    return;
  }

  const pluginsChanged = verify.status === "mismatch" && "pluginDiff" in verify;
  const audit = await modules.audit.auditSettingsFile();
  const suspicious = modules.audit.hasSuspicious(audit);

  say("");
  say(RULE);
  say(
    `⚠  cc-settings: settings fingerprint mismatch${suspicious ? " — SUSPICIOUS HOOKS DETECTED" : ""}`,
  );
  say(RULE);
  if (verify.status === "unreadable") {
    say("   settings.json could not be read or parsed.");
  } else if (verify.changed[0] === "hooks") {
    say("   settings.json hooks have changed since install.");
  }
  if (pluginsChanged) {
    say("   settings.json plugin keys (enabledPlugins, extraKnownMarketplaces, pluginConfigs)");
    say("   have changed since install.");
    if (verify.coverage === "stripped") {
      say("   The plugin fingerprint is missing from this install's record.");
    }
    for (const line of verify.pluginDiff) say(`     - ${line}`);
  }
  if (suspicious) {
    say("");
    say("   One or more hooks match supply-chain malware signatures.");
    say("   This is the Shai-Hulud (May 2026) attack pattern: npm/PyPI");
    say("   packages writing SessionStart hooks into settings.json.");
  }
  say("");
  say("   Inspect with:  bun ~/.claude/src/scripts/audit-hooks.ts");
  if (pluginsChanged) {
    say("   If legitimate: check that each listed entry is one you added, then");
    say("                  re-run setup.sh. Setup accepts the listed entries.");
  } else {
    say("   If legitimate: re-run setup.sh to refresh the fingerprint.");
  }
  say("   If unknown:    see SECURITY.md in cc-settings repo.");
  say(RULE);
  say("");
}

/** Bounded file list for the warning body. */
function fileList(files: string[]): string {
  const shown = files.slice(0, 8).join(", ");
  return files.length > 8 ? `${shown}, … +${files.length - 8} more` : shown;
}

async function checkSrcManifest(modules: TrustedModules): Promise<void> {
  const result = await modules.fingerprint.verifySrcManifest();
  // "missing" = pre-manifest install — the fingerprint check above already
  // nudges toward setup.sh on fresh installs, so stay silent here.
  if (
    result.status === "missing" ||
    (result.changed.length === 0 && result.unmanifested.length === 0)
  )
    return;

  say("");
  say(RULE);
  say("⚠  cc-settings: installed src/ content differs from install manifest");
  say(RULE);
  say("   Scripts under ~/.claude/src have changed since the last setup.sh run.");
  if (result.changed.length > 0) {
    say(`   modified or removed: ${fileList(result.changed)}`);
  }
  if (result.unmanifested.length > 0) {
    say(`   unexpected new file(s): ${fileList(result.unmanifested)}`);
  }
  say("");
  say("   This can be supply-chain malware dropping or patching a payload");
  say("   in the directories the hook auditor trusts (Shai-Hulud pattern).");
  say("");
  say("   Inspect with:  bun ~/.claude/src/scripts/audit-hooks.ts");
  say("   If legitimate (you edited the installed copies): re-run setup.sh");
  say("   to reinstall sources and refresh the manifest.");
  say("   If unknown:    see SECURITY.md in cc-settings repo.");
  say(RULE);
  say("");
}

async function main(): Promise<void> {
  const bootstrap = await verifyRuntimeIntegrityBootstrap().catch(
    (): BootstrapResult => ({ status: "unavailable", diagnostic: "integrity check" }),
  );
  if (
    bootstrap.status === "unavailable" ||
    bootstrap.changed.length > 0 ||
    bootstrap.unmanifested.length > 0
  ) {
    printRuntimeMismatch(bootstrap);
    return;
  }

  const [audit, fingerprint, hooksBlock] = await Promise.all([
    import("../lib/audit-hooks.ts"),
    import("../lib/hooks-fingerprint.ts"),
    import("../lib/hooks-block.ts"),
  ]);
  const modules: TrustedModules = { audit, fingerprint, hooksBlock };
  // Each check is independently fail-open: a crash in one must not silence
  // the others, and none may ever block session start.
  try {
    notice = await liftedChecksNotice(modules);
  } catch {
    // Fail open.
  }
  try {
    const dropped = await droppedRulesNotice();
    if (dropped) notice = notice ? `${notice}\n${dropped}` : dropped;
  } catch {
    // Fail open.
  }
  try {
    await checkHooksFingerprint(modules);
  } catch {
    // Fail open.
  }
  try {
    await checkSrcManifest(modules);
  } catch {
    // Fail open.
  }
}

let notice: string | null = null;
try {
  await main();
} finally {
  flush(notice);
}
