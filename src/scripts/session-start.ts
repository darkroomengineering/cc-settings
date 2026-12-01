#!/usr/bin/env bun
// SessionStart hook — rotate logs, clean handoffs, auto-warm TLDR, pointer to auto-memory.
// Port of scripts/session-start.sh.
//
// Hook contract: no stdin shape required, no arguments. Output goes to stdout
// for Claude Code to show; side effects touch ~/.claude/{sessions.log,
// handoffs,tldr-cache,tmp}.

import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { pruneArtifacts, pruneStaleFiles } from "../lib/artifact-store.ts";
import { type EngineDescriptor, resolveEngine } from "../lib/code-intel-engine.ts";
import { runGit } from "../lib/git.ts";
import { gitTransportAwareness } from "../lib/git-transport.ts";
import { getClaudeMdMonitor } from "../lib/hook-config.ts";
import { readHookInput, readState, writeState } from "../lib/hook-runtime.ts";
import { readJsonOrNull } from "../lib/json-io.ts";
import { CLAUDE_DIR, hasCommand, hookBunArgv, localDatetime } from "../lib/platform.ts";
import { projectAwareness } from "../lib/project-awareness.ts";
import {
  onHeadObserved,
  parseReviewQueueState,
  serializeReviewQueueState,
} from "../lib/review-queue.ts";
import { LEDGER_DIR, readDigest, toProjectRelative } from "../lib/session-ledger.ts";
import { linearMapAwareness, teamKnowledgeAwareness } from "../lib/team-knowledge.ts";
import { consumeUpdateResume } from "../lib/update-resume.ts";
import {
  computeDrift,
  readDefaultBranchVersion,
  readSentinelInfo,
  refreshSessionInstallMap,
  SESSION_INSTALL_STATE,
  type SessionInstallMap,
  SessionInstallMapSchema,
} from "../lib/version-delta.ts";

const PROJECT_DIR = process.cwd();
const PROJECT_NAME = basename(PROJECT_DIR);

// Resolve the active code-intel engine once (env > explicit sentinel >
// default). Drives the daemon/warm helpers and the status line below. See
// resolveEngine's precedence doc in code-intel-engine.ts.
const { engine } = await resolveEngine(CLAUDE_DIR);

// --- Helpers --------------------------------------------------------------

async function rotateLog(logPath: string, maxSize = 1_048_576): Promise<void> {
  try {
    const st = await stat(logPath);
    if (st.size > maxSize) await rename(logPath, `${logPath}.old`);
  } catch {
    // missing or stat fails — no rotation.
  }
}

// Handoffs are project-scoped subdirectories since the H11 fix, with legacy
// flat files still possible in the root — clean both layouts.
async function cleanupAllHandoffs(root: string, keep = 20): Promise<void> {
  await cleanupHandoffs(root, keep);
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries.filter((e) => e.isDirectory()).map((e) => cleanupHandoffs(join(root, e.name), keep)),
  );
}

async function cleanupHandoffs(dir: string, keep = 20): Promise<void> {
  const [jsonDrop, mdDrop] = await Promise.all([
    pruneArtifacts(dir, /^handoff_.*\.json$/, keep),
    pruneArtifacts(dir, /^handoff_.*\.md$/, keep),
  ]);
  await Promise.all([...jsonDrop, ...mdDrop].map((f) => unlink(f).catch(() => {})));
}

async function startEngineDaemon(eng: EngineDescriptor): Promise<void> {
  // Daemon keeps indexes in memory: ~100ms queries instead of ~30s CLI spawns.
  // Auto-rebuilds embeddings once the dirty threshold (default 20 files) is hit;
  // post-edit.ts notifies it on writes. Only engines that declare a daemon verb
  // reach here (gated by the caller); guard the verb for the type checker.
  const daemonVerb = eng.cli.verbMap.daemon;
  if (!daemonVerb) return;
  const proc = Bun.spawn([eng.cli.command, daemonVerb, "start", "--project", "."], {
    cwd: PROJECT_DIR,
    stdout: "ignore",
    stderr: "ignore",
  });
  proc.unref?.();
  void proc.exited.catch(() => {});
}

async function autoWarmEngine(eng: EngineDescriptor): Promise<void> {
  // Native (and any non-daemon) engine has no index to warm or daemon to start.
  if (!eng.cli.supportsDaemon || !hasCommand(eng.cli.command)) return;
  const markers = [
    "package.json",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "setup.py",
    "Makefile",
    ".git",
  ];
  if (!markers.some((m) => existsSync(join(PROJECT_DIR, m)))) return;

  const tldrIndex = join(PROJECT_DIR, ".tldr");
  // Index already exists — skip warming, but still ensure the daemon is up.
  if (existsSync(tldrIndex)) {
    await startEngineDaemon(eng);
    return;
  }

  const tldrCache = join(CLAUDE_DIR, "tldr-cache", `${PROJECT_NAME}.warmed`);
  try {
    const st = await stat(tldrCache);
    const ageSec = (Date.now() - st.mtimeMs) / 1000;
    if (ageSec < 3600) {
      await startEngineDaemon(eng);
      return;
    }
  } catch {
    // no cache yet — proceed
  }

  await mkdir(join(CLAUDE_DIR, "tldr-cache"), { recursive: true }).catch(() => {});
  await writeFile(tldrCache, "").catch(() => {});

  // No warm verb declared — start the daemon directly without a warm pass.
  const warmVerb = eng.cli.verbMap.warm;
  if (!warmVerb) {
    await startEngineDaemon(eng);
    return;
  }

  // Fire and forget — equivalent of `( cd "$PROJECT_DIR" && tldr warm . ) & disown`.
  // Bun.spawn default is detached enough for our purposes; we do not await.
  const proc = Bun.spawn([eng.cli.command, warmVerb, "."], {
    cwd: PROJECT_DIR,
    stdout: "ignore",
    stderr: "ignore",
  });
  proc.unref?.();
  // After warming completes, start the daemon and log; both non-blocking.
  void (async () => {
    try {
      await proc.exited;
      const ts = localDatetime();
      await appendFile(
        join(CLAUDE_DIR, "sessions.log"),
        `${ts} - ${eng.id} warmed: ${PROJECT_NAME}\n`,
      ).catch(() => {});
      await startEngineDaemon(eng);
    } catch {
      // ignore
    }
  })();
}

// --- Hook payload ---------------------------------------------------------
// Read ONCE, up front, and reused by every consumer below (the compact-recovery
// block in phase 5 and the restart-banner refresh at the end). Stdin for a hook
// is a pipe the runtime has already written and closed, so this does not block;
// reading it twice, on the other hand, would return "" the second time.
const hookInput = await readHookInput<{
  session_id?: string;
  source?: string;
  transcript_path?: string;
}>();
const sessionId = hookInput.session_id;
const startSource = hookInput.source ?? "";

/** Recovery block for a session restarted by compaction.
 *
 *  PostCompact cannot do this — its stdout goes to a userDisplayMessage, not to
 *  the model (verified against the 2.1.220 binary). SessionStart with
 *  source:"compact" is the supported injection point, and its stdout does reach
 *  the model.
 *
 *  Deliberately NOT included: the compaction summary itself. Claude Code has
 *  already placed it in the new context — repeating it would spend the budget
 *  this block exists to protect. What the summary cannot carry is the exact
 *  artifact trail, so that is what goes here, hard-capped at COMPACT_MAX_LINES.
 */
const COMPACT_MAX_LINES = 19;
const COMPACT_MAX_FILES = 8;
const COMPACT_MAX_PROMPTS = 3;
const PROMPT_HEAD_CHARS = 600;
const PROMPT_TAIL_CHARS = 400;
const TRANSCRIPT_CHUNK_BYTES = 4 * 1024 * 1024;
// SHORTCUT: the backward scan stops after this many bytes of transcript.
// ceiling: a session whose last three user messages sit more than 64 MiB back shows fewer
// upgrade: index user-message offsets in the session ledger if notices start coming up short
const TRANSCRIPT_SCAN_MAX_BYTES = 64 * 1024 * 1024;

/** The text of a slash command or `!` shell input, when the record is one. */
function commandText(text: string): string | null {
  const trimmed = text.trimStart();
  if (/^<command-(name|message)>/.test(trimmed)) {
    const name = /<command-name>([^<]*)<\/command-name>/.exec(trimmed)?.[1];
    if (!name) return null;
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(trimmed)?.[1] ?? "";
    return `${name} ${args}`;
  }
  if (trimmed.startsWith("<bash-input>")) {
    const cmd = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(trimmed)?.[1];
    return cmd === undefined ? null : `! ${cmd}`;
  }
  return null;
}

/** The user's own text from one transcript record, or null for anything else.
 *  `origin.kind === "human"` marks a typed prompt, both a normal one (a `user`
 *  record) and one typed mid-turn (a `queued_command` attachment, which the
 *  compaction summary can drop). Slash commands and `!` shell input are typed
 *  too but carry no origin, so they are recognized by their envelope. Task
 *  notifications, teammate messages, tool results, command output and the
 *  compaction summary are none of these. */
function humanText(rec: Record<string, unknown>): { id: string; text: string } | null {
  let text: unknown;
  let origin: unknown;
  let id: unknown = rec.uuid;
  if (rec.type === "user" && !rec.isMeta && !rec.isCompactSummary) {
    origin = rec.origin;
    const content = (rec.message as { content?: unknown } | undefined)?.content;
    text = Array.isArray(content)
      ? content
          .filter((b) => (b as { type?: unknown })?.type === "text")
          .map((b) => (b as { text?: unknown }).text)
          .join(" ")
      : content;
  } else if (rec.type === "attachment") {
    const att = rec.attachment as Record<string, unknown> | undefined;
    if (att?.type !== "queued_command") return null;
    origin = att.origin;
    text = att.prompt;
    id = att.source_uuid ?? rec.uuid;
  } else {
    return null;
  }
  if (typeof text !== "string" || typeof id !== "string") return null;
  const human = (origin as { kind?: unknown } | undefined)?.kind === "human";
  const command = origin === undefined || human ? commandText(text) : null;
  if (!human && command === null) return null;
  const flat = (command ?? text).replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return {
    id,
    text:
      flat.length > PROMPT_HEAD_CHARS + PROMPT_TAIL_CHARS
        ? `${flat.slice(0, PROMPT_HEAD_CHARS)} … ${flat.slice(-PROMPT_TAIL_CHARS)}`
        : flat,
  };
}

/** The user's last few messages, oldest first. Reads the transcript backwards
 *  in chunks until it has COMPACT_MAX_PROMPTS distinct messages. */
async function lastHumanMessages(path: string): Promise<string[]> {
  const handle = await open(path, "r");
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  try {
    const { size } = await handle.stat();
    const floor = Math.max(0, size - TRANSCRIPT_SCAN_MAX_BYTES);
    let end = size;
    let carry = Buffer.alloc(0);
    while (end > floor && newestFirst.length < COMPACT_MAX_PROMPTS) {
      const start = Math.max(floor, end - TRANSCRIPT_CHUNK_BYTES);
      const buf = Buffer.alloc(end - start);
      await handle.read(buf, 0, buf.length, start);
      const joined = Buffer.concat([buf, carry]);
      // Split on bytes so a multi-byte character cut at the chunk edge stays whole.
      let cut = start > floor ? joined.indexOf(10) : -1;
      if (start > floor && cut < 0) cut = joined.length;
      carry = start > floor ? joined.subarray(0, cut) : Buffer.alloc(0);
      const lines = joined
        .subarray(cut + 1)
        .toString("utf8")
        .split("\n");
      for (let i = lines.length - 1; i >= 0 && newestFirst.length < COMPACT_MAX_PROMPTS; i--) {
        const line = lines[i] ?? "";
        if (
          !line.includes('"human"') &&
          !line.includes("<command-name>") &&
          !line.includes("<bash-input>")
        )
          continue;
        let rec: unknown;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof rec !== "object" || rec === null) continue;
        const msg = humanText(rec as Record<string, unknown>);
        // Resumed sessions replay records, so the same message can appear twice.
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        newestFirst.push(msg.text);
      }
      end = start;
    }
  } finally {
    await handle.close();
  }
  return newestFirst.reverse();
}

async function compactRecoveryLines(): Promise<string[]> {
  const digest = await readDigest(sessionId);
  const repoRoot = (await runGit(["rev-parse", "--show-toplevel"], { cwd: PROJECT_DIR })) || "";
  const changed = toProjectRelative(digest.changes, repoRoot);

  const out: string[] = [
    "",
    "[compact] Context was compacted. Earlier turns are gone; the summary above is the only record.",
  ];

  const handoffDir = join(CLAUDE_DIR, "handoffs", repoRoot ? basename(repoRoot) : PROJECT_NAME);
  const latestMd = join(handoffDir, "latest.md");
  if (existsSync(latestMd)) out.push(`[compact] Full handoff: ${latestMd}`);

  const transcript = hookInput.transcript_path;
  const prompts = transcript ? await lastHumanMessages(transcript).catch(() => []) : [];
  if (prompts.length > 0) {
    out.push("[compact] The user's last messages, word for word (newest last):");
    for (const p of prompts) out.push(`  > ${p}`);
  }

  if (changed.length > 0) {
    const shown = changed.slice(-COMPACT_MAX_FILES);
    const suffix = changed.length > shown.length ? ` (${shown.length} of ${changed.length})` : "";
    out.push(`[compact] Files this session changed${suffix}:`);
    for (const f of shown) out.push(`  - ${f}`);
  }

  const lastFailure = digest.failures.at(-1);
  if (lastFailure)
    out.push(`[compact] Last tool failure — ${lastFailure.tool}: ${lastFailure.error}`);

  out.push("[compact] Re-read your task plan and the files above; remembered contents are stale.");
  return out.slice(0, COMPACT_MAX_LINES);
}

// --- Phase 1: background tasks --------------------------------------------

// Remove retired per-session counters and markers left by older installs.
// Keep the seven-day sweep so upgrades do not strand existing files.
const tmpDir = join(CLAUDE_DIR, "tmp");
const staleSessionFiles = (
  await Promise.all(
    [/^tool-failure-counts-/, /^heavy-skill-active-/].map((p) => pruneStaleFiles(tmpDir, p, 7)),
  )
).flat();
await Promise.all([
  // Older skills also wrote this marker without a session suffix.
  unlink(join(tmpDir, "heavy-skill-active")).catch(() => {}),
  ...staleSessionFiles.map((f) => unlink(f).catch(() => {})),
]);

// Prune stale entries from the MCP needs-auth cache so OAuth servers whose
// tokens have since refreshed can reconnect. See prune-mcp-auth-cache.ts.
const mcpPrune = Bun.spawn(
  [...hookBunArgv(), join(CLAUDE_DIR, "src", "scripts", "prune-mcp-auth-cache.ts")],
  {
    stdout: "ignore",
    stderr: "ignore",
  },
);
mcpPrune.unref?.();

const diskFloor = Bun.spawn(
  [...hookBunArgv(), join(CLAUDE_DIR, "src", "scripts", "disk-floor.ts")],
  { stdout: "ignore", stderr: "ignore" },
);
diskFloor.unref?.();

// Warm the team-knowledge TTL cache in the background. The TTL gate inside
// refreshKnowledgeIndex means this only calls `gh api` when the cache is stale
// (>6h), so spawning it every session is cheap.
const knowledgeRefresh = Bun.spawn(
  [...hookBunArgv(), join(CLAUDE_DIR, "src", "scripts", "refresh-knowledge-index.ts")],
  {
    stdout: "ignore",
    stderr: "ignore",
  },
);
knowledgeRefresh.unref?.();

const logRotations = [
  rotateLog(join(CLAUDE_DIR, "sessions.log")),
  rotateLog(join(CLAUDE_DIR, "hooks.log")),
  rotateLog(join(CLAUDE_DIR, "safety-net.log")),
  rotateLog(join(CLAUDE_DIR, "logs", "tool-failures.log")),
  rotateLog(join(CLAUDE_DIR, "swarm.log")),
];
const handoffCleanup = cleanupAllHandoffs(join(CLAUDE_DIR, "handoffs"), 20);
// One ledger file per session accumulates forever otherwise. Same mtime-based
// prune as handoffs, and deliberately more generous than the 20 handoffs kept:
// a ledger is only useful while its session's handoff still exists.
const ledgerPrune = (async () => {
  const drop = await pruneArtifacts(LEDGER_DIR, /\.jsonl$/, 30);
  await Promise.all(drop.map((f) => unlink(f).catch(() => {})));
})().catch(() => {});

// --- Phase 2: wait for sessions.log rotation, then log session start ------

await logRotations[0];
await appendFile(
  join(CLAUDE_DIR, "sessions.log"),
  `${localDatetime()} - Session started in ${PROJECT_DIR}\n`,
).catch(() => {});

// --- Phase 3: fire-and-forget code-intel engine warming ------------------

await autoWarmEngine(engine);

// --- Phase 4: wait for remaining background tasks ------------------------

await Promise.all([...logRotations.slice(1), handoffCleanup, ledgerPrune]);

// --- Phase 5: display output ----------------------------------------------

// Compaction recovery goes first: on a compact start it is the highest-value
// thing in this output, and everything below it is the same project context a
// normal start prints. Fail-soft — a broken ledger must not cost the session
// its normal startup banner.
if (startSource === "compact") {
  try {
    for (const l of await compactRecoveryLines()) console.log(l);
  } catch {
    // Recovery digest unavailable — continue with the normal banner.
  }
}

// `/restart` after `/cc update` comes back as a resume; the marker /cc update
// left says what to carry on with.
if (startSource === "resume") {
  for (const l of await consumeUpdateResume(tmpDir, PROJECT_DIR).catch(() => [])) console.log(l);
}

// Shared team-knowledge corpus awareness (read counterpart to /share-learning).
// Silent unless $KNOWLEDGE_REPO_PATH points at a non-empty local clone.
for (const l of await teamKnowledgeAwareness()) console.log(l);

// Linear team and project for this repo, from the cached team-knowledge map.
// Reads the cache only; silent without a cache or outside a mapped repo.
for (const l of await linearMapAwareness()) console.log(l);

// How an agent can push to this repo's GitHub origin (loaded SSH key or gh login).
// Probes exit codes only, never a credential; silent outside a GitHub repo.
try {
  for (const l of await gitTransportAwareness()) console.log(l);
} catch {
  // Probe failed — skip the line.
}

// Compaction-plugin awareness — prints only the non-default state.
// fast-jev-compaction + compaction-trigger are always enabled (see config/10-core.json's enabledPlugins), but
// fast-jev-compaction falls back to Claude Code's native summary compaction
// without a TypeSafe key. Check the process env first, then the installed
// settings.json's own env block (where a user may have set it instead of
// their shell). Fail-soft — a broken settings.json must not cost the banner.
try {
  let hasTypesafeKey = Boolean(process.env.TYPESAFE_API_KEY);
  if (!hasTypesafeKey) {
    const settings = await readJsonOrNull(join(CLAUDE_DIR, "settings.json"));
    const env = (settings as { env?: Record<string, unknown> } | null)?.env;
    hasTypesafeKey = typeof env?.TYPESAFE_API_KEY === "string" && env.TYPESAFE_API_KEY.length > 0;
  }
  if (!hasTypesafeKey) {
    console.log("Compaction: native; set TYPESAFE_API_KEY for verbatim Jev compaction");
  }
} catch {
  // Settings unreadable — skip the line rather than fail the session start.
}

// Code-intel engine status — engine-aware. The native engine has no index to
// warm; a daemon-backed engine reports index/warming state as before.
if (engine.id !== "native-ts" && engine.cli.supportsDaemon && hasCommand(engine.cli.command)) {
  console.log("");
  if (existsSync(join(PROJECT_DIR, ".tldr"))) {
    console.log("TLDR index available for semantic search");
  } else {
    console.log("TLDR warming in background (semantic search coming soon)");
  }
}

// Project context — git branch, local standards (AGENTS.md / CLAUDE.md / rules/ / .claude/),
// and recent commits. Surfaces local coding standards at session open.
for (const l of await projectAwareness(PROJECT_DIR)) console.log(l);

// CLAUDE.md size monitoring (thresholds read via hook-config lib).
const claudeMd = join(CLAUDE_DIR, "CLAUDE.md");
if (existsSync(claudeMd)) {
  const monitor = await getClaudeMdMonitor();
  if (monitor.enabled) {
    try {
      const text = await readFile(claudeMd, "utf8");
      const lineCount = text.split("\n").length - 1; // bash `wc -l` counts newlines
      if (lineCount > monitor.criticalLines) {
        console.log("");
        console.log(
          `WARNING: CLAUDE.md is ${lineCount} lines (critical threshold). Adherence may degrade. Run: wc -l ~/.claude/CLAUDE.md`,
        );
      } else if (lineCount > monitor.warnLines) {
        console.log("");
        console.log(
          `WARNING: CLAUDE.md is ${lineCount} lines (recommended: <${monitor.warnLines}). Consider moving sections to rules/ or profiles/.`,
        );
      }
    } catch {
      // unreadable CLAUDE.md — skip
    }
  }
}

// cc-settings install-staleness check, cached for the statusline (which can't
// compute it on the hot path from an arbitrary cwd). Compares the installed
// sentinel version against the repo's packaged VERSION and writes a flag the
// statusline reads. Fail-soft: any problem ⇒ not stale, so this never disrupts
// session start.
try {
  const { version: installed, repoPath } = await readSentinelInfo(CLAUDE_DIR);
  const packaged = await readDefaultBranchVersion(repoPath);
  await writeState("version-drift.json", computeDrift(installed, packaged));

  // Restart-pending banner reset: record that THIS process started on the
  // currently installed version. SessionStart fires on fresh launches AND on
  // resumes, and Claude Code keeps the same session_id across a resume — so
  // without this refresh, a resumed session keeps the version recorded at its
  // very first render (possibly days old) and the statusline's "restart Claude
  // to apply" banner can never clear, no matter how many times you restart.
  // sessionId comes from the single stdin read at the top of this file.
  if (sessionId && installed) {
    // Same shared schema as the statusline's read — a corrupted map degrades
    // to {} instead of being spread into the next write.
    const rawMap = await readState<unknown>(SESSION_INSTALL_STATE, {});
    const parsed = SessionInstallMapSchema.safeParse(rawMap);
    const map: SessionInstallMap = parsed.success ? parsed.data : {};
    await writeState(
      SESSION_INSTALL_STATE,
      refreshSessionInstallMap(map, sessionId, installed, Date.now()),
    );
  }
} catch {
  // never let the drift check disrupt session start
}

// Review-queue HEAD reconcile: if committed work advanced since the queue was
// last touched (a commit in another terminal, a fast-forward pull, a pulled-down
// PR merge), drain it — the commit-based drain in tool-cadence.ts can't
// see commits Claude didn't run. Only runs git when there's a non-empty queue to
// avoid a rev-parse on every session start. Fail-soft: any problem ⇒ untouched.
try {
  const rqRaw = await readState<unknown>("review-queue.json", null);
  const rq = parseReviewQueueState(rqRaw);
  if (rq.kind === "pending") {
    const head = (await runGit(["rev-parse", "HEAD"], { cwd: PROJECT_DIR })).trim() || undefined;
    await writeState("review-queue.json", serializeReviewQueueState(onHeadObserved(rq, head)));
  }
} catch {
  // never let the reconcile disrupt session start
}
