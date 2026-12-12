import { existsSync, realpathSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { McpStdioServer } from "../schemas/mcp.ts";
import type { PersonalOverrides } from "../schemas/personal-overrides.ts";
import { Settings } from "../schemas/settings.ts";
import { type EngineDescriptor, ensureEngineInstalled } from "./code-intel-engine.ts";
import { debug, info, progressArrow, progressOk, warn, withProgress } from "./colors.ts";
import { composeSettings } from "./compose-settings.ts";
import { runGit } from "./git.ts";
import { writeFingerprint as writeHooksFingerprint } from "./hooks-fingerprint.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { applyLightProfile, type Profile, stripManagedSettings } from "./light-profile.ts";
import {
  CLAUDE_JSON_PATH,
  installMcpToClaudeJson,
  type McpServers,
  pruneSettingsMcpServers,
  removeManagedMcpServers,
} from "./mcp.ts";
import { ensureSystemPackage, getInstallHint } from "./packages.ts";
import { appliedByMerge, appliedOverrides, readPersonalOverrides } from "./personal-overrides.ts";
import { ensurePinnedTool, TLDR_CODE_TOOL } from "./pinned-tools.ts";
import { CLAUDE_DIR, hasCommand, isWindows } from "./platform.ts";
import {
  collectText,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  settlesWithin,
} from "./process-tree.ts";
import { isInteractive, promptSecret } from "./prompts.ts";
import { type SettingsBaseline, writeSettingsBaseline } from "./settings-baseline.ts";
import { mergeSettings, printMergeAccounting } from "./settings-merge.ts";

const WORKTREE_EVENTS = ["WorktreeCreate", "WorktreeRemove"] as const;

export function withWorktreeHooks<T extends { hooks?: Record<string, unknown> }>(
  settings: T,
  wire: boolean,
): T {
  if (wire || !settings.hooks) return settings;
  const hooks = { ...settings.hooks };
  for (const event of WORKTREE_EVENTS) delete hooks[event];
  return { ...settings, hooks };
}

// --- Settings + MCP install ---------------------------------------------

export async function installSettings(
  source: string,
  version: string,
  interactive: boolean,
  profile: Profile,
  engine: EngineDescriptor,
  // Prior sentinel's exact echo of what a previous install wrote for
  // engine-managed MCP servers (SentinelInfo.mcpWritten) — threaded through to
  // installMcpToClaudeJson so it can recognize its own stale output even after
  // the live ENGINES registry's serverInstructions text has since changed.
  // Undefined/null on a first install or a pre-fix sentinel.
  priorMcpWritten?: Record<string, unknown> | null,
  // The PREVIOUS install's settings baseline, read by the caller BEFORE
  // runFullInstall — removeClaudeFilesWithHashes deletes the managed
  // footprint (baseline included) ahead of this function, so a read here
  // would always come back null. Settings-only migrations can store the prior
  // team contribution in the sentinel when the installed profile owns no baseline.
  priorSettingsBaseline?: SettingsBaseline | null,
  // The overrides setup confirmed; read here only when the caller passes none.
  confirmedOverrides?: PersonalOverrides,
  // The team settings those overrides were checked against. Composing again
  // could merge a rule the source started shipping after the check.
  checkedTeamSettings?: Record<string, unknown>,
  baseline: "file" | "sentinel" = "file",
): Promise<{
  overridden: string[];
  mcpWritten: McpServers | null;
  settingsProvenance?: SettingsBaseline;
}> {
  const userSettingsPath = join(CLAUDE_DIR, "settings.json");
  // Compose team settings from config/ fragments (always the full baseline).
  // composeSettings schema-validates the composed object and throws on a bad
  // fragment, so everything below can trust the in-memory object.
  const fullComposed = checkedTeamSettings ?? (await composeSettings(source));

  if (profile === "light") {
    // Light = raw Claude Code. Build the target settings:
    //   - Start from the light baseline ($schema + statusLine only).
    //   - If an existing settings.json is present, strip cc-settings' managed
    //     footprint from it first (so a prior full install doesn't survive the
    //     switch), then overlay $schema + statusLine.
    const lightBaseline = applyLightProfile(fullComposed);
    const teamMcp = structuredClone(fullComposed.mcpServers ?? {}) as McpServers;
    await pruneSettingsMcpServers(userSettingsPath, teamMcp, priorMcpWritten);
    const existingRaw = await readJsonOrNull(userSettingsPath);
    let result: Record<string, unknown>;
    if (existingRaw === null || typeof existingRaw !== "object") {
      // Fresh install — write the light baseline directly.
      result = lightBaseline;
    } else {
      // Existing settings.json: strip cc-settings footprint, then overlay the
      // light baseline. applyLightProfile emits ONLY $schema + statusLine, and
      // only when present in the composed settings, so a plain spread is exact.
      const { mcpServers: _managedMcp, ...settingsWithoutMcp } = fullComposed;
      const cleaned = stripManagedSettings(
        existingRaw as Record<string, unknown>,
        settingsWithoutMcp,
        priorSettingsBaseline?.team_settings,
      );
      result = { ...cleaned, ...lightBaseline };
    }
    await atomicWriteJson(userSettingsPath, result);

    // Light has no team MCP servers. Remove any cc-settings-managed servers
    // that may have been written to ~/.claude.json by a prior full install.
    await removeManagedMcpServers(fullComposed, CLAUDE_JSON_PATH, priorMcpWritten);

    // Fingerprint the (empty/light) hooks block for the integrity check —
    // straight from the in-memory object, no disk re-read.
    await fingerprintSettingsHooks(result);
    // Light ships no MCP servers: nothing can be overridden, and nothing is
    // ours to remember having written.
    return { overridden: [], mcpWritten: null };
  }

  // Full profile path. MCP servers are installed to ~/.claude.json ONLY.
  //
  // Claude Code does not read `mcpServers` from settings.json at user scope —
  // measured three ways against the real binary (a server present only in
  // settings.json never appears in `claude mcp list`; with ~/.claude.json
  // present but lacking the key, `claude mcp list` reports "No MCP servers
  // configured", so it isn't even a fallback), and corroborated by the official
  // docs' configuration-locations table, which lists MCP storage as
  // `~/.claude.json` / `.mcp.json` and never settings.json.
  //
  // cc-settings used to write the block to BOTH files, which bought nothing and
  // cost a second ownership algorithm, a preservation prompt guarding config
  // nothing reads, and the H9 bug class — a defect whose entire content was the
  // inert copy disagreeing with the real one. See nuclear-review-2026-07-29 F6.
  //
  // Clone before mutating so the composed fragment is not aliased.
  const teamMcp = structuredClone(fullComposed.mcpServers ?? {}) as McpServers;
  const tldrEntry = teamMcp.tldr as McpStdioServer | undefined;
  if (tldrEntry) {
    tldrEntry.command = engine.mcp.command;
    tldrEntry.args = engine.mcp.args;
    tldrEntry.serverInstructions = engine.serverInstructions;
  }
  // One-time migration: drop the inert block a prior install wrote into
  // settings.json. Scoped to entries cc-settings itself wrote (per the
  // mcp_written sentinel) or that still match what we ship — anything the user
  // added by hand stays, even though it is equally inert there.
  const prunedInertMcp = await pruneSettingsMcpServers(userSettingsPath, teamMcp, priorMcpWritten);
  // mcpServers is deliberately absent from what the merger sees, so it is
  // neither written nor re-added on top of the prune above.
  const { mcpServers: _composedMcp, ...composedForMerge } = fullComposed;
  // --migrate-only merges settings without copying src/, so wire the hooks only
  // when their script is already installed.
  const settingsForMerge = withWorktreeHooks(
    composedForMerge,
    !isWindows() &&
      existsSync(join(CLAUDE_DIR, "src", "hooks", "worktree-cow.ts")) &&
      existsSync(join(CLAUDE_DIR, "src", "lib", "cow-worktree.ts")),
  );
  // The previous team's contribution lets the merge decide three-way: prune
  // env keys cc-settings retired, and move values still equal to what that
  // team supplied onto changed defaults, while user edits keep winning.
  // A legacy merged snapshot cannot establish ownership. Missing/corrupt
  // provenance degrades to registry-only prune and plain user-wins.
  const baselineSettings = priorSettingsBaseline?.team_settings;
  const personalOverrides = confirmedOverrides ?? readPersonalOverrides(CLAUDE_DIR);
  const accounting = await mergeSettings(
    userSettingsPath,
    settingsForMerge as Record<string, unknown>,
    userSettingsPath,
    { interactive, sourceDir: source, baselineSettings, personalOverrides },
  );
  if (accounting) printMergeAccounting(accounting, { interactive, personalOverrides });
  if (prunedInertMcp.length > 0) {
    progressArrow(
      `Removed ${prunedInertMcp.length} inert mcpServers entr${prunedInertMcp.length === 1 ? "y" : "ies"} from settings.json (Claude Code reads ~/.claude.json)`,
    );
  }
  const mcpOverridden = await installMcpToClaudeJson(teamMcp, CLAUDE_JSON_PATH, priorMcpWritten);

  // Record a SHA256 of the merged hooks block so verify-hooks.ts (the
  // SessionStart integrity check) can detect post-install tampering — the
  // Shai-Hulud worm attack pattern (May 2026). Re-running setup.sh refreshes
  // the fingerprint, which is the intended workflow when users intentionally
  // add custom hooks. See SECURITY.md. Read back the merged file the merger
  // just wrote; best-effort, so a read failure only skips the fingerprint.
  const mergedReadBack = await readJsonOrNull(userSettingsPath);
  if (mergedReadBack === null) {
    throw new Error("Merged Claude settings disappeared before ownership metadata was written");
  }
  await fingerprintSettingsHooks(mergedReadBack);
  const applied = appliedByMerge(
    appliedOverrides(personalOverrides, settingsForMerge),
    mergedReadBack,
  );
  // Named on every install so a planted personal-overrides.json cannot take effect unseen.
  const lifted = applied.safetyNet.allow;
  if (lifted.length > 0) {
    warn(`personal-overrides.json lifts these safety-net checks: ${lifted.join(", ")}`);
  }
  // Keep the merged restoration snapshot separate from the team's contribution
  // used by the next merge. A failed ownership write must fail the install.
  if (baseline === "file") {
    await writeSettingsBaseline(
      CLAUDE_DIR,
      version,
      mergedReadBack as Record<string, unknown>,
      settingsForMerge,
      applied,
    );
  }
  // teamMcp is post-engine-rewrite, so the tldr entry recorded here is the
  // resolved engine's — same value the old tldr-only branch reconstructed.
  return {
    overridden: mcpOverridden,
    mcpWritten: teamMcp,
    ...(baseline === "sentinel" ? { settingsProvenance: { team_settings: settingsForMerge } } : {}),
  };
}

/**
 * Hash + persist the hooks block and plugin keys of a settings object for the SessionStart
 * integrity check. Always fingerprints the RAW settings object — verify-hooks
 * (verifyAgainstSettings) hashes the raw on-disk JSON too, so the two sides
 * must agree on what "raw" means. Settings.safeParse is used only to
 * debug-log validation issues; a zod-stripped object here (dropping keys the
 * local schema doesn't model) would fingerprint a value verify-hooks can
 * never reproduce, producing a permanent false "hooks tampered" alarm.
 * A failed write aborts installation because the sentinel claims this file by
 * hash; stamping success without it would create incomplete ownership state.
 */
async function fingerprintSettingsHooks(settings: unknown): Promise<void> {
  const validated = Settings.safeParse(settings);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    debug(`settings.json failed schema validation after merge (fingerprinting raw): ${issues}`);
  }
  await writeHooksFingerprint(settings, CLAUDE_DIR);
}

/**
 * Re-fingerprint the on-disk settings.json. `claude plugin install` rewrites
 * enabledPlugins/pluginConfigs after installSettings has fingerprinted, so the
 * installer calls this once its own plugin step is done; otherwise the first
 * session after setup would report cc-settings' own write as tampering.
 */
export async function refreshSettingsFingerprint(): Promise<void> {
  const path = join(CLAUDE_DIR, "settings.json");
  let onDisk: unknown;
  try {
    onDisk = await readJsonOrNull(path);
  } catch (err) {
    throw new Error(`Cannot re-fingerprint ${path}: ${(err as Error).message}`);
  }
  if (onDisk === null) throw new Error(`Cannot re-fingerprint: ${path} is missing after install`);
  await fingerprintSettingsHooks(onDisk);
}

// --- Dependencies --------------------------------------------------------

export async function installDependencies(
  profile: Profile,
  engine: EngineDescriptor,
): Promise<void> {
  // CC_SKIP_DEPS=1 — used by E2E tests to avoid touching system-wide install
  // locations (npm global, pipx, etc.) when running setup.sh against a tmp
  // HOME. Setting HOME to tmpdir doesn't isolate `npm i -g` writes.
  if (process.env.CC_SKIP_DEPS === "1") return;

  // Light is raw Claude Code + statusLine (pure Bun) + share-learning skill.
  // No hooks require jq, pipx, or a code-intel engine — skip all system deps.
  if (profile === "light") return;

  if (!hasCommand("jq")) {
    const ok = await ensureSystemPackage("jq");
    if (!ok) warn(`Install jq manually: ${getInstallHint("jq")}`);
  }

  // pipx is a prerequisite only for a python-method engine (the llm-tldr shape).
  // A native-ts engine needs no Python toolchain.
  if (engine.install.method === "python" && !hasCommand("pipx")) {
    await ensureSystemPackage("pipx").catch(() => false);
  }

  // Provision the resolved engine: python package, pinned binary, or nothing.
  // Fail-soft — a provisioning error (e.g. an offline pinned-binary fetch) must
  // not abort the install; the engine simply stays unprovisioned.
  try {
    await ensureEngineInstalled(engine);
  } catch (e) {
    warn(`code-intel engine '${engine.id}' not provisioned: ${(e as Error).message}`);
  }
}

// --- Pinned CLI tools (opt-in, separate from the code-intel engine) -------

/**
 * Install opt-in pinned CLI tools requested via CC_PINNED_TOOLS (comma/space
 * separated tool ids, e.g. `CC_PINNED_TOOLS=tldr-code bash setup.sh`).
 * Deliberately NOT part of installDependencies / the engine registry above —
 * these are standalone binaries consumers shell out to directly, never
 * registered as an MCP engine. Absent the env var, nothing is downloaded.
 * Fail-soft throughout: a failed tool install must never abort the settings
 * install.
 */
export async function installPinnedTools(profile: Profile): Promise<void> {
  if (process.env.CC_SKIP_DEPS === "1") return;
  if (profile === "light") return;

  const requested = (process.env.CC_PINNED_TOOLS ?? "").split(/[\s,]+/).filter(Boolean);
  if (requested.length === 0) return;

  for (const id of requested) {
    if (id !== TLDR_CODE_TOOL.id) {
      warn(`Unknown pinned tool '${id}' requested via CC_PINNED_TOOLS — skipping`);
      continue;
    }
    try {
      const path = await ensurePinnedTool(TLDR_CODE_TOOL, CLAUDE_DIR);
      if (path) progressOk(`${id} installed at ${path}`);
    } catch (e) {
      warn(`pinned tool '${id}' not installed: ${(e as Error).message}`);
    }
  }
}

// --- Function-hook compaction plugins -------------------------------------

const PLUGIN_INSTALL_TIMEOUT_MS = 90_000;
// The fast-jev-compaction commit setup compares the marketplace clone's HEAD
// against. It does not belong in config/10-core.json's extraKnownMarketplaces:
// Claude Code drops `sha` from a marketplace source when it rewrites
// settings.json, which changes the fingerprinted plugin keys.
export const UPSTREAM_PINNED_SHA = "e3f262a7f4d42bd8dd32ced30d26176f7cb545b0";

// Exported so the --dry-run reporter (install-display.ts) prints exactly what
// installPlugins would run, instead of a second hand-maintained copy.
export const PLUGIN_INSTALL_COMMANDS: readonly (readonly string[])[] = [
  ["plugin", "marketplace", "add", "darkroomengineering/engine"],
  ["plugin", "marketplace", "add", "tamaratran/fast-jev-compaction"],
  // `add` is a no-op for a marketplace already registered; `update` refreshes
  // the clone so a plugin added in this release is visible to `install`.
  ["plugin", "marketplace", "update", "cc-settings"],
  [
    "plugin",
    "install",
    "fast-jev-compaction@fast-jev-compaction",
    "--config",
    "compactAtPercent=100",
  ],
  ["plugin", "install", "compaction-trigger@cc-settings"],
  ["plugin", "install", "context-report@cc-settings"],
  ["plugin", "install", "drift-fuse@cc-settings"],
];

/** The plugin step talks to the real Claude plugin store and the network, so
 *  it runs only for a real install. Every test sandbox points HOME at a
 *  directory under the OS temp dir (mkdtemp(tmpdir())), so a HOME inside
 *  tmpdir is skipped without each spawn site having to know. (Bun's
 *  userInfo().homedir follows $HOME too, so the account's passwd home is not
 *  a usable reference.) `CC_SETTINGS_SKIP_PLUGIN_INSTALL=1` skips explicitly;
 *  `CC_SETTINGS_FORCE_PLUGIN_INSTALL=1` overrides the check for a test that
 *  exercises the step on purpose. */
export function pluginInstallAllowed(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  temp: string = tmpdir(),
): boolean {
  if (env.CC_SETTINGS_SKIP_PLUGIN_INSTALL === "1") return false;
  if (env.CC_SETTINGS_FORCE_PLUGIN_INSTALL === "1") return true;
  const h = canonical(home);
  const t = canonical(temp);
  return h !== t && !h.startsWith(t + sep);
}

/** Absolute, symlink-resolved (macOS /var → /private/var), no trailing slash.
 *  A path that does not exist yet resolves through its longest existing
 *  ancestor, so "/tmp/new-sandbox" and "/private/tmp" still compare. */
function canonical(path: string): string {
  const abs = resolve(path);
  let existing = abs;
  let rest = "";
  while (existing.length > 0) {
    try {
      const real = realpathSync(existing);
      return join(real, rest).replace(/[\\/]+$/, "");
    } catch {
      const parent = dirname(existing);
      if (parent === existing) break;
      rest = join(basename(existing), rest);
      existing = parent;
    }
  }
  return abs.replace(/[\\/]+$/, "");
}

export const FAST_JEV_PLUGIN_ID = "fast-jev-compaction@fast-jev-compaction";
const LATER_KEY_COMMAND = `claude plugin install ${FAST_JEV_PLUGIN_ID} --config apiKey=<key>`;

/** Replace every occurrence of a secret in text with a redaction marker, so
 *  warnings and dry-run lines can never leak it. */
export function redactKey(text: string, key: string | null | undefined): string {
  if (!key) return text;
  return text.split(key).join("<redacted>");
}

type KeySource = "flag" | "prompt" | "env" | "settings";
export type ResolvedTypesafeKey = { key: string; source: KeySource } | null;

/** What a TypeSafe key sends and to whom, shown before the key prompt and again
 *  when a key is supplied by flag. Keep in step with docs/hooks-reference.md. */
export const TYPESAFE_DISCLOSURE: readonly string[] = [
  "TypeSafe sends session content to api.typesafe.ai, a third party. With a key:",
  "  - drift-fuse sends the task prompt, edited file paths, Bash command heads and the start of the answer, each scored turn",
  "  - fast-jev-compaction sends the conversation (messages, tool calls and results) when a session compacts",
  "That can be client material. Drift scoring stays off in a project until it sets",
  '  "env": { "CC_TYPESAFE_PROJECT": "1" } in that project\'s .claude/settings.json or settings.local.json.',
  "fast-jev-compaction is upstream code that variable cannot gate: it sends in every project where it is enabled.",
  '  Keep a client project off it with "enabledPlugins": { "fast-jev-compaction@fast-jev-compaction": false } in that project\'s .claude/settings.json.',
];

/** Find a TypeSafe key: the flag, the environment, the installed settings'
 *  env block, else an interactive prompt (TTY only). Returns null when none. */
async function resolveTypesafeKey(
  flagKey: string | null | undefined,
  dryRun: boolean,
  ignoreSettings = false,
): Promise<ResolvedTypesafeKey> {
  if (flagKey) return { key: flagKey, source: "flag" };
  const fromEnv = process.env.TYPESAFE_API_KEY;
  if (fromEnv) return { key: fromEnv, source: "env" };
  // --fresh deletes settings.json after this runs, so a key read from it would
  // be reported as configured but never written back.
  const installed = ignoreSettings ? null : await readJsonOrNull(join(CLAUDE_DIR, "settings.json"));
  const env = (installed as { env?: Record<string, unknown> } | null)?.env;
  const fromSettings = env?.TYPESAFE_API_KEY;
  if (typeof fromSettings === "string" && fromSettings)
    return { key: fromSettings, source: "settings" };
  if (dryRun || !isInteractive()) return null;
  for (const line of TYPESAFE_DISCLOSURE) info(line);
  const typed = await promptSecret(
    "TypeSafe API key for verbatim Jev compaction (Enter to skip; keys at https://typesafe.ai): ",
  );
  return typed ? { key: typed, source: "prompt" } : null;
}

/** Resolve the TypeSafe key before the install starts, asking for it only when
 *  the plugin step will actually run. Pass the result to installPlugins as
 *  `resolvedKey` so the question is never asked mid-install. */
export async function askTypesafeKeyUpfront(
  profile: Profile,
  flagKey: string | null | undefined,
  fresh = false,
): Promise<ResolvedTypesafeKey> {
  if (profile === "light" || !pluginInstallAllowed() || !hasCommand("claude")) return null;
  return resolveTypesafeKey(flagKey, false, fresh);
}

/** Hold ~/.claude/settings.json to owner-only (600) whenever its env block
 *  carries TYPESAFE_API_KEY, whatever source the key resolved from. Setup runs
 *  it after the plugin step, since `claude plugin` commands rewrite the file.
 *  Fail-open: a missing or unreadable file is left alone. */
export async function restrictKeyedSettings(
  settingsPath: string = join(CLAUDE_DIR, "settings.json"),
): Promise<void> {
  try {
    const current = (await readJsonOrNull(settingsPath)) as {
      env?: Record<string, unknown>;
    } | null;
    const key = current?.env?.TYPESAFE_API_KEY;
    if (typeof key === "string" && key.length > 0) await chmod(settingsPath, 0o600);
  } catch (e) {
    warn(`Could not restrict settings.json to owner-only: ${(e as Error).message}`);
  }
}

/** Write TYPESAFE_API_KEY into ~/.claude/settings.json's env block. The env
 *  merge is user-wins and cc-settings never ships this key, so later installs
 *  keep it; the hooks fingerprint covers only the hooks block. Fail-open. */
export async function persistTypesafeKeyToSettingsEnv(
  key: string,
  settingsPath: string = join(CLAUDE_DIR, "settings.json"),
): Promise<boolean> {
  try {
    const current = (await readJsonOrNull(settingsPath)) as Record<string, unknown> | null;
    if (!current || typeof current !== "object") return false;
    const env = (current.env ?? {}) as Record<string, unknown>;
    if (env.TYPESAFE_API_KEY === key) {
      // The key is already stored; still hold the file to owner-only.
      await chmod(settingsPath, 0o600);
      return true;
    }
    await atomicWriteJson(
      settingsPath,
      { ...current, env: { ...env, TYPESAFE_API_KEY: key } },
      0o600,
    );
    return true;
  } catch (e) {
    warn(
      `Could not write TYPESAFE_API_KEY to settings env: ${redactKey((e as Error).message, key)}`,
    );
    return false;
  }
}

interface CommandOutput {
  stdout: string;
  stderr: string;
}

type PluginChild = Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
const isolatePluginCommands = process.platform !== "win32";
type ActivePluginCommand =
  | { kind: "running"; child: PluginChild }
  | { kind: "draining"; child: PluginChild; cause: "exit" | "deadline" };
type ClaudeCommandResult =
  | ({ kind: "exited"; exitCode: number } & CommandOutput)
  | ({ kind: "timed-out" } & CommandOutput);
type PluginCommand = ActivePluginCommand | ClaudeCommandResult;
type ProcessEvent =
  | { type: "exit" }
  | { type: "deadline" }
  | { type: "finished"; exitCode: number; output: CommandOutput }
  | { type: "drain-ended"; output: CommandOutput };

function transitionPluginCommand(state: PluginCommand, event: ProcessEvent): PluginCommand {
  if (state.kind === "exited" || state.kind === "timed-out") return state;
  if (state.kind === "draining" && state.cause === "deadline") {
    return event.type === "drain-ended" ? { kind: "timed-out", ...event.output } : state;
  }
  switch (event.type) {
    case "exit":
      return { kind: "draining", child: state.child, cause: "exit" };
    case "deadline":
      if (isolatePluginCommands) {
        // A helper can keep the group and pipes alive after the launcher exits.
        try {
          process.kill(-state.child.pid, "SIGKILL");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
        }
      } else {
        killProcessTree(state.child);
      }
      return { kind: "draining", child: state.child, cause: "deadline" };
    case "finished":
      return { kind: "exited", exitCode: event.exitCode, ...event.output };
    case "drain-ended":
      return state;
  }
}

// --- No-op skip detection --------------------------------------------------
//
// A subset of the entries `claude plugin list --json` / `claude plugin
// marketplace list --json` print — only the fields the skip decision reads.

export interface ParsedPluginEntry {
  id: string;
  version?: string;
  enabled?: boolean;
}

export interface ParsedMarketplaceEntry {
  name: string;
  repo?: string;
  installLocation?: string;
}

export async function engineMarketplaceVerified(entries: ParsedMarketplaceEntry[] | null) {
  const matches = entries?.filter((entry) => entry.name === "cc-settings");
  const entry = matches?.[0];
  if (
    matches?.length !== 1 ||
    !entry?.installLocation ||
    entry.repo !== "darkroomengineering/engine"
  )
    return false;
  const cwd = entry.installLocation;
  try {
    // Git for Windows can spell a worktree differently from the native filesystem.
    const location = await runGit(["rev-parse", "--is-inside-work-tree", "--show-prefix"], {
      cwd,
      throwOnFailure: true,
    });
    if (location !== "true") return false;
    const origin = await runGit(["remote", "get-url", "--all", "origin"], {
      cwd,
      throwOnFailure: true,
    });
    return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)darkroomengineering\/engine(?:\.git)?\/?$/.test(
      origin,
    );
  } catch {
    return false;
  }
}

export interface PluginCommandDecision {
  /** Commands to actually run, same shape/order as the input list (a subset). */
  toRun: (readonly string[])[];
  /** Human-readable "already current" labels for commands skipped, in list order. */
  skipped: string[];
}

/**
 * Decides which of a PLUGIN_INSTALL_COMMANDS-shaped command list are no-ops
 * given already-fetched real state. Pure — no I/O, no spawning.
 *
 * Fails open (runs everything, skips nothing) whenever installedPlugins or
 * registeredMarketplaces is null — the caller's signal that a `claude plugin
 * ... list --json` call failed, timed out, or didn't parse.
 */
export function decidePluginCommands(
  commands: readonly (readonly string[])[],
  installedPlugins: readonly ParsedPluginEntry[] | null,
  registeredMarketplaces: readonly ParsedMarketplaceEntry[] | null,
  offeredVersions: Readonly<Record<string, string | null | undefined>>,
  pinnedShaMatch: boolean,
  storeKey: boolean,
): PluginCommandDecision {
  if (!installedPlugins || !registeredMarketplaces) {
    return { toRun: commands.map((args) => args), skipped: [] };
  }

  const installedById = new Map(installedPlugins.map((p) => [p.id, p]));
  const registeredRepos = new Set(
    registeredMarketplaces.map((m) => (m.repo ?? "").toLowerCase()).filter(Boolean),
  );

  const toRun: (readonly string[])[] = [];
  const skipped: string[] = [];

  for (const args of commands) {
    if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
      const repo = args[3] ?? "";
      if (registeredRepos.has(repo.toLowerCase())) {
        skipped.push(`marketplace ${repo} already registered`);
        continue;
      }
      toRun.push(args);
      continue;
    }

    if (args[0] === "plugin" && args[1] === "install") {
      const pluginId = args[2] ?? "";
      if (pluginId === FAST_JEV_PLUGIN_ID) {
        // A key-bearing command must always run — it's the only way a freshly
        // supplied key reaches the plugin's sensitive config option.
        const entry = installedById.get(pluginId);
        if (!storeKey && entry?.enabled && pinnedShaMatch) {
          skipped.push(`${pluginId} already at declared sha ${UPSTREAM_PINNED_SHA.slice(0, 7)}`);
          continue;
        }
        toRun.push(args);
        continue;
      }
      const entry = installedById.get(pluginId);
      const offered = offeredVersions[pluginId];
      if (entry?.enabled && offered != null && entry.version === offered) {
        skipped.push(`${pluginId} already at ${offered}`);
        continue;
      }
      // `plugin install` reports success on an installed plugin without
      // upgrading it, so a stale enabled install needs `plugin update`.
      if (entry?.enabled && offered != null) {
        toRun.push(["plugin", "update", pluginId]);
        continue;
      }
      toRun.push(args);
      continue;
    }

    // marketplace update (always runs) or any other shape — never skip.
    toRun.push(args);
  }

  return { toRun, skipped };
}

function parsePluginListJson(result: ClaudeCommandResult): ParsedPluginEntry[] | null {
  if (result.kind === "timed-out" || result.exitCode !== 0) return null;
  try {
    const data = JSON.parse(result.stdout);
    if (!Array.isArray(data)) return null;
    return (
      data
        .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        // The installer installs user-wide. A project or local install of the same
        // plugin must not make it skip the user install other projects rely on.
        .filter((e) => e.scope === undefined || e.scope === "user")
        .map((e) => ({
          id: typeof e.id === "string" ? e.id : "",
          version: typeof e.version === "string" ? e.version : undefined,
          enabled: typeof e.enabled === "boolean" ? e.enabled : undefined,
        }))
        .filter((e) => e.id.length > 0)
    );
  } catch {
    return null;
  }
}

function parseMarketplaceListJson(result: ClaudeCommandResult): ParsedMarketplaceEntry[] | null {
  if (result.kind === "timed-out" || result.exitCode !== 0) return null;
  try {
    const data = JSON.parse(result.stdout);
    if (!Array.isArray(data)) return null;
    return data
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
      .map((e) => ({
        name: typeof e.name === "string" ? e.name : "",
        repo: typeof e.repo === "string" ? e.repo : undefined,
        installLocation: typeof e.installLocation === "string" ? e.installLocation : undefined,
      }))
      .filter((e) => e.name.length > 0);
  } catch {
    return null;
  }
}

/** Reads the "version" field cc-settings' own plugin.json for `pluginDir`
 *  (a marketplace clone's `plugins/<name>` directory). Null on any failure —
 *  callers treat an unreadable offered version the same as "unknown", never
 *  skipping the matching install. */
async function readPluginJsonVersion(pluginDir: string): Promise<string | null> {
  try {
    const raw = await Bun.file(join(pluginDir, ".claude-plugin", "plugin.json")).text();
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/** HEAD of a marketplace clone's git checkout, or null if the directory isn't
 *  a git repo (or git isn't on PATH) — fails open to "not pinned". */
async function readGitHead(repoDir: string): Promise<string | null> {
  try {
    const child = Bun.spawn(["git", "-C", repoDir, "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (exitCode !== 0) return null;
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

const CC_SETTINGS_PLUGINS = ["compaction-trigger", "context-report", "drift-fuse"] as const;

/** True when the cc-settings marketplace clone offers, for every cc-settings
 *  plugin, the same version the source checkout ships. Any unreadable version
 *  on either side returns false, so the refresh runs. */
export async function marketplaceCloneMatchesSource(
  sourceDir: string,
  offered: Readonly<Record<string, string | null>>,
  cloneDir?: string,
): Promise<boolean> {
  const shipped = await Promise.all(
    CC_SETTINGS_PLUGINS.map((name) => readPluginJsonVersion(join(sourceDir, "plugins", name))),
  );
  const versionsMatch = CC_SETTINGS_PLUGINS.every((name, i) => {
    const version = shipped[i];
    return version != null && offered[name] === version;
  });
  // Claude Code also loads the clone's root skills, which change without a
  // plugin version bump, so a clone older than the checkout still needs the
  // refresh even when every plugin version matches.
  return (
    versionsMatch && cloneDir !== undefined && (await cloneContainsSource(sourceDir, cloneDir))
  );
}

async function cloneContainsSource(sourceDir: string, cloneDir: string): Promise<boolean> {
  const sourceHead = await readGitHead(sourceDir);
  if (!sourceHead) return false;
  try {
    const child = Bun.spawn(
      ["git", "-C", cloneDir, "merge-base", "--is-ancestor", sourceHead, "HEAD"],
      { stdout: "ignore", stderr: "ignore" },
    );
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

function commandLabel(args: readonly string[]): string {
  if (args[1] === "marketplace" && args[2] === "add") return `adding the ${args[3]} marketplace`;
  if (args[1] === "marketplace" && args[2] === "update")
    return `refreshing the ${args[3]} marketplace`;
  if (args[1] === "update") return `updating ${(args[2] ?? "").split("@")[0]}`;
  if (args[1] === "install") {
    const plugin = args[2] ?? "";
    return plugin === FAST_JEV_PLUGIN_ID
      ? "installing fast-jev-compaction (declared sha)"
      : `installing ${plugin.split("@")[0] ?? plugin}`;
  }
  return args.join(" ");
}

// The list probes only read local state, so they skip Claude Code's update
// check and telemetry, about a second of startup on every probe.
const OFFLINE_PROBE_ENV = {
  ...process.env,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
};

async function runClaudeCommand(
  args: readonly string[],
  stdin?: string,
  env?: Record<string, string | undefined>,
): Promise<ClaudeCommandResult> {
  const child = Bun.spawn(["claude", ...args], {
    ...(env ? { env } : {}),
    detached: isolatePluginCommands,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let state: PluginCommand = { kind: "running", child };
  const stdout = collectText(child.stdout);
  const stderr = collectText(child.stderr);
  const output = () => ({ stdout: stdout.text(), stderr: stderr.text() });
  const exited = child.exited.then((exitCode) => {
    state = transitionPluginCommand(state, { type: "exit" });
    return exitCode;
  });
  const finished = Promise.all([exited, stdout.done, stderr.done]);
  try {
    if (await settlesWithin(finished, PLUGIN_INSTALL_TIMEOUT_MS)) {
      const [exitCode] = await finished;
      state = transitionPluginCommand(state, { type: "finished", exitCode, output: output() });
    } else {
      state = transitionPluginCommand(state, { type: "deadline" });
      await settlesWithin(finished, KILL_DRAIN_GRACE_MS);
      state = transitionPluginCommand(state, { type: "drain-ended", output: output() });
    }
    if (state.kind === "exited" || state.kind === "timed-out") return state;
    throw new Error("Plugin command settled without a result");
  } finally {
    stdout.cancel();
    stderr.cancel();
  }
}

// A marketplace/plugin already registered from a prior install exits non-zero
// with an "already exists"/"already installed" message — that's success, not
// a failure to warn about.
function claudeCommandSucceeded(result: ClaudeCommandResult): boolean {
  if (result.kind === "timed-out") return false;
  if (result.exitCode === 0) return true;
  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return combined.includes("already exists") || combined.includes("already installed");
}

const PLUGIN_CONFIGURE_ARGS = [
  "plugin",
  "configure",
  FAST_JEV_PLUGIN_ID,
  "--values-stdin",
] as const;

/** Stores the key in the plugin's sensitive option. The key goes on stdin so
 *  it never appears in process arguments, which other users can read (`ps`,
 *  /proc/<pid>/cmdline). `plugin configure --values-stdin` needs Claude Code
 *  2.1.285+; on an older CLI the call fails and the key falls back to
 *  `plugin install --config apiKey=<key>`. */
async function storePluginKey(key: string): Promise<void> {
  const configured = await runClaudeCommand(PLUGIN_CONFIGURE_ARGS, JSON.stringify({ apiKey: key }));
  if (claudeCommandSucceeded(configured)) return;
  warn(
    "claude plugin configure --values-stdin failed (Claude Code before 2.1.285?); passing the key as an argument instead",
  );
  const legacy = await runClaudeCommand([
    "plugin",
    "install",
    FAST_JEV_PLUGIN_ID,
    "--config",
    `apiKey=${key}`,
  ]);
  if (!claudeCommandSucceeded(legacy)) {
    const detail = (legacy.kind === "timed-out" ? "timed out" : legacy.stderr || legacy.stdout)
      .trim()
      .slice(0, 300);
    warn(`Storing the TypeSafe key in the plugin failed: ${redactKey(detail, key)}`);
  }
}

/**
 * Registers the two marketplaces and installs the two compaction plugins
 * (upstream fast-jev-compaction, reinstalled when its marketplace clone is not
 * at UPSTREAM_PINNED_SHA, and cc-settings' own compaction-trigger) via the `claude` CLI, mirroring what settings.json's
 * enabledPlugins/pluginConfigs already declare.
 *
 * Fail-open throughout: any `claude plugin ...` command failing must never
 * fail the cc-settings install, only warn. Skipped entirely for the light
 * profile, when `claude` is not on PATH, or when
 * CC_SETTINGS_SKIP_PLUGIN_INSTALL=1 (set unconditionally by the install E2E
 * test harness so tests never touch the real plugin store or the network).
 *
 * `dryRun` prints the commands and runs nothing, matching --dry-run's
 * contract; in practice setup.ts's --dry-run branch returns before this is
 * ever called (see install-display.ts's cmdDryRun, which prints the same
 * PLUGIN_INSTALL_COMMANDS list for that path) — this guard just means a
 * future direct caller with dryRun:true still gets the documented behavior.
 */
export async function installPlugins(
  profile: Profile,
  dryRun: boolean,
  opts: {
    typesafeKey?: string | null;
    /** From askTypesafeKeyUpfront; when set, the key is not resolved again. */
    resolvedKey?: ResolvedTypesafeKey;
    /** The cc-settings checkout being installed, whose plugins/ decides
     *  whether the marketplace clone needs a refresh. */
    sourceDir?: string;
  } = {},
): Promise<void> {
  if (profile === "light") return;
  if (!pluginInstallAllowed()) {
    debug("plugin step skipped: HOME is not the account home (test sandbox) or skip flag set");
    return;
  }
  if (!hasCommand("claude")) {
    progressArrow("claude CLI not on PATH; plugins skipped (re-run setup once it is installed)");
    return;
  }

  const resolved =
    opts.resolvedKey !== undefined
      ? opts.resolvedKey
      : await resolveTypesafeKey(opts.typesafeKey, dryRun);
  // A key that already lives in the environment or the settings env block is
  // read by the plugin directly; only a freshly supplied one (flag or prompt)
  // is stored through the plugin's sensitive option AND written to the
  // settings env block, so the session banner, hooks, and scripts can read
  // it too (the plugin store is opaque to everything but the plugin).
  const storeKey = resolved && (resolved.source === "flag" || resolved.source === "prompt");
  // The prompt shows the disclosure itself; a flag skips the prompt.
  if (resolved?.source === "flag" && !dryRun) for (const line of TYPESAFE_DISCLOSURE) info(line);
  if (storeKey && !dryRun) await persistTypesafeKeyToSettingsEnv(resolved.key);
  const commands = PLUGIN_INSTALL_COMMANDS;
  const shown = (args: readonly string[]) => redactKey(`claude ${args.join(" ")}`, resolved?.key);

  if (dryRun) {
    for (const args of commands) progressArrow(`Would run: ${shown(args)}`);
    if (storeKey)
      progressArrow(`Would run: claude ${PLUGIN_CONFIGURE_ARGS.join(" ")} (key on stdin)`);
    return;
  }

  const installed: string[] = [];
  const marketplaceSkipped: string[] = [];

  const execute = async (args: readonly string[]): Promise<void> => {
    const plugin =
      args[0] === "plugin" && (args[1] === "install" || args[1] === "update") ? args[2] : null;
    const label = commandLabel(args);
    try {
      const result = await withProgress(label.charAt(0).toUpperCase() + label.slice(1), () =>
        runClaudeCommand(args),
      );
      if (!claudeCommandSucceeded(result)) {
        const detail = (result.kind === "timed-out" ? "timed out" : result.stderr || result.stdout)
          .trim()
          .slice(0, 300);
        warn(`${shown(args)} failed: ${redactKey(detail, resolved?.key)}`);
      } else if (plugin) {
        installed.push(
          plugin === FAST_JEV_PLUGIN_ID
            ? `fast-jev-compaction (declared sha ${UPSTREAM_PINNED_SHA.slice(0, 7)})`
            : (plugin.split("@")[0] ?? plugin),
        );
      }
    } catch (e) {
      warn(`${shown(args)} failed: ${redactKey((e as Error).message, resolved?.key)}`);
    }
  };

  // Probe real state once so a re-run doesn't repeat no-op marketplace adds
  // or plugin installs that are already current. A failure here (a `claude
  // plugin ... list` call erroring, timing out, or printing unparseable
  // JSON) fails open: decidePluginCommands below then runs every command,
  // matching the pre-skip-logic behavior.
  const [pluginListResult, marketplaceListResult] = await withProgress(
    "Checking installed plugins",
    () =>
      Promise.all([
        runClaudeCommand(["plugin", "list", "--json"], undefined, OFFLINE_PROBE_ENV),
        runClaudeCommand(["plugin", "marketplace", "list", "--json"], undefined, OFFLINE_PROBE_ENV),
      ]),
  );
  const installedPlugins = parsePluginListJson(pluginListResult);
  const registeredMarketplaces = parseMarketplaceListJson(marketplaceListResult);

  const ccSettingsMarketplace = registeredMarketplaces?.find((m) => m.name === "cc-settings");
  const readOfferedVersions = async (): Promise<Record<string, string | null>> => {
    const versions = await Promise.all(
      CC_SETTINGS_PLUGINS.map((name) =>
        ccSettingsMarketplace?.installLocation
          ? readPluginJsonVersion(join(ccSettingsMarketplace.installLocation, "plugins", name))
          : Promise.resolve(null),
      ),
    );
    return Object.fromEntries(CC_SETTINGS_PLUGINS.map((name, i) => [name, versions[i] ?? null]));
  };
  // The marketplace refresh is a network fetch (about 5s) that only matters
  // when this checkout ships a plugin version the local clone lacks. When the
  // clone already offers every version the checkout has, skip it.
  const cloneMatchesSource =
    opts.sourceDir !== undefined &&
    (await marketplaceCloneMatchesSource(
      opts.sourceDir,
      await readOfferedVersions(),
      ccSettingsMarketplace?.installLocation,
    ));

  const marketplaceCommands = commands.filter(
    (args) =>
      args[1] === "marketplace" &&
      !(cloneMatchesSource && args[2] === "update" && args[3] === "cc-settings"),
  );
  if (cloneMatchesSource) {
    marketplaceSkipped.push(
      "cc-settings marketplace refresh (clone already matches this checkout)",
    );
  }
  const installCommands = commands.filter((args) => args[1] !== "marketplace");

  // Marketplace-add skip only needs what's already registered; it doesn't
  // depend on the offered plugin versions (those live behind the marketplace
  // update this phase always runs).
  const marketplaceDecision = decidePluginCommands(
    marketplaceCommands,
    installedPlugins,
    registeredMarketplaces,
    {},
    false,
    !!storeKey,
  );
  for (const args of marketplaceDecision.toRun) {
    if (args[2] === "add") await execute(args);
  }
  // Adding a marketplace by URL can leave a pre-existing clone under the same name.
  const verified = await engineMarketplaceVerified(
    parseMarketplaceListJson(
      await runClaudeCommand(
        ["plugin", "marketplace", "list", "--json"],
        undefined,
        OFFLINE_PROBE_ENV,
      ),
    ),
  );
  if (verified) {
    for (const args of marketplaceDecision.toRun) {
      if (args[2] === "update") await execute(args);
    }
  } else {
    warn(
      "Skipped Engine plugins. Verify the cc-settings marketplace points to darkroomengineering/engine and rerun setup.",
    );
  }

  // Offered versions/pinned SHA can only be read now that "marketplace
  // update cc-settings" (just run above, unconditionally) has refreshed the
  // clones on disk.
  const offeredVersions: Record<string, string | null> = {};
  let pinnedShaMatch = false;
  if (installedPlugins && registeredMarketplaces) {
    const fastJevMarketplace = registeredMarketplaces.find((m) => m.name === "fast-jev-compaction");
    const [versions, head] = await Promise.all([
      readOfferedVersions(),
      fastJevMarketplace?.installLocation
        ? readGitHead(fastJevMarketplace.installLocation)
        : Promise.resolve(null),
    ]);
    for (const name of CC_SETTINGS_PLUGINS) {
      offeredVersions[`${name}@cc-settings`] = versions[name] ?? null;
    }
    pinnedShaMatch = head === UPSTREAM_PINNED_SHA;
  }

  const installDecision = decidePluginCommands(
    installCommands.filter((args) => verified || !args[2]?.endsWith("@cc-settings")),
    installedPlugins,
    registeredMarketplaces,
    offeredVersions,
    pinnedShaMatch,
    !!storeKey,
  );
  for (const args of installDecision.toRun) await execute(args);
  if (storeKey) await storePluginKey(resolved.key);

  const allSkipped = [
    ...marketplaceDecision.skipped,
    ...marketplaceSkipped,
    ...installDecision.skipped,
  ];
  if (allSkipped.length > 0) progressArrow(`Already current, skipped: ${allSkipped.join("; ")}`);

  if (installed.length > 0) progressOk(`Plugins: ${installed.join(", ")}`);
  if (resolved) {
    progressOk(
      `Compaction: verbatim (Jev), key from ${resolved.source}${storeKey ? "; TYPESAFE_API_KEY written to settings env" : ""}. Prompt and drift scoring send only in projects that set CC_TYPESAFE_PROJECT=1`,
    );
  } else {
    progressArrow(`Compaction stays native. Later: ${LATER_KEY_COMMAND}`);
  }
}
