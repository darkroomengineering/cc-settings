#!/usr/bin/env bun
// Statusline hook — port of scripts/statusline.sh.
// Reads statusline payload JSON from stdin, writes a single status line to
// stdout. Budget p95 < 100ms (bash baseline ~104ms → TS target ~20ms).
//
// Hardened: the whole build runs inside main() under a try/catch — any
// unexpected error (git binary missing → Bun.spawn throws synchronously,
// payload weirdness, state-file corruption) still prints a degraded
// statusline (model/cwd only) and exits 0, never a blank line.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { antigravityPaths } from "../lib/antigravity-state.ts";
import { readCodexVerdict } from "../lib/codex.ts";
import { RAW_SEQUENCES } from "../lib/colors.ts";

// NOT lib/colors.ts's `palette`: that one gates every code on
// `process.stdout.isTTY`, and Claude Code captures the statusline via a pipe
// (isTTY false) — so the gated palette renders the whole statusline gray.
// Claude Code DOES interpret ANSI in statusline output, so gate only on
// NO_COLOR here. The VALUES stay single-sourced in colors.ts (RAW_SEQUENCES).
const NO = process.env.NO_COLOR === "1";
const c = (code: string): string => (NO ? "" : code);
const palette = {
  red: c(RAW_SEQUENCES.red),
  green: c(RAW_SEQUENCES.green),
  yellow: c(RAW_SEQUENCES.yellow),
  cyan: c(RAW_SEQUENCES.cyan),
  dim: c(RAW_SEQUENCES.dim),
  reset: c(RAW_SEQUENCES.reset),
} as const;

import { runGit as runGitLib, runProcessFull } from "../lib/git.ts";
import { readHookInput, readState, readValidatedState, writeState } from "../lib/hook-runtime.ts";
import { formatNeedsMeSegment, needsMeCounts } from "../lib/needs-me.ts";
import { claudePath } from "../lib/platform.ts";
import {
  computeBand,
  formatTimeToReset,
  mergeSessionRateLimits,
  type RateLimitsCache,
  readRateLimitsCache,
  resolveRateLimits,
  type SessionRateLimits,
  writeRateLimitsCache,
} from "../lib/quota.ts";
import { ageMs, formatAge, maxUnreviewed, parseReviewQueueState } from "../lib/review-queue.ts";
import {
  refreshSessionModelMap,
  runningSubagentModels,
  SESSION_MODEL_STATE,
  SessionModelMapSchema,
} from "../lib/session-model.ts";
import {
  computeDrift,
  readInstalledVersion,
  readPackagedVersion,
  refreshSessionInstallMap,
  SESSION_INSTALL_STATE,
  SessionInstallMapSchema,
  VersionDriftSchema,
} from "../lib/version-delta.ts";

// session_id → version map (SessionInstallMapSchema, imported): the PRIMARY
// writer is session-start.ts, which refreshes the entry on every launch and
// resume; the write in this file is a first-render FALLBACK for sessions that
// never got a SessionStart refresh.

const IS_ANTIGRAVITY = process.argv.includes("--host=antigravity");

type Payload = {
  session_id?: string;
  conversation_id?: string;
  transcript_path?: string;
  cwd?: string;
  model?: { id?: string; display_name?: string };
  workspace?: { current_dir?: string; project_dir?: string };
  context_window?: {
    used_percentage?: number;
    remaining_percentage?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    current_usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    } | null;
  };
  rate_limits?: {
    five_hour?: {
      used_percentage?: number;
      // Unix epoch seconds (per Claude Code statusline docs). Tolerate ISO
      // strings too — older Claude Code builds emitted them and our tests
      // used to mock with ISO.
      resets_at?: number | string;
    };
    seven_day?: {
      used_percentage?: number;
      resets_at?: number | string;
    };
    // 2.1.251, gateway-only — used_percentage can exceed 100; 2.1.284 adds the
    // dollar amounts and period. Type-only: no visual segment reads this yet.
    spend_limit?: {
      used_percentage?: number;
      resets_at?: number | string;
      used_usd?: number;
      limit_usd?: number;
      period?: string;
    };
  };
  // 2.1.119 — effort level + thinking flag are now in statusline stdin.
  effort?: { level?: string };
  thinking?: { enabled?: boolean };
  // 2.1.251 — prompt-cache diagnostics. Absent until the main conversation's
  // first API response; subagent requests are not counted.
  prompt_cache?: {
    warm?: boolean;
    caching_observed?: boolean;
    ttl?: "5m" | "1h" | string;
    expires_at?: number | null;
    requests?: number;
    misses?: number;
    expected_rebuilds?: number;
    hit_ratio?: number | null;
    cache_write_tokens?: number;
    miss_recache_tokens?: number;
    last_miss_at?: number | null;
    // 2.1.260 — client-side diagnosis of the most recent miss. `causes` is a
    // closed set: system_prompt_changed, tools_changed, model_changed,
    // messages_rewritten, ttl_expired_5m, ttl_expired_1h, likely_server_side,
    // unknown. Null when nothing was diagnosed.
    last_miss_cause?: {
      causes?: string[];
      tools_added?: number;
      tools_removed?: number;
      system_char_delta?: number;
    } | null;
    // 2.1.260 — misses per diagnosed cause this session (same cause names).
    miss_causes?: Record<string, number>;
    recache_tokens_if_cold?: number | null;
  };
};

function formatTokens(n: number): string {
  if (n > 500_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}k`;
}

// Programa renders the same 5h/7d quota numbers in its own sidebar, so the ⚡
// chip below is suppressed there — same fact twice, and the statusline is the
// more crowded of the two surfaces. Every other terminal has no second quota
// surface, so the chip is the only signal and it renders.
const IN_PROGRAMA = Boolean(process.env.PROGRAMA_SURFACE_ID);

// Statusline git reads are hot-path and read-only: --no-optional-locks avoids
// contending with a concurrent git process holding the index lock. The spawn
// itself lives in lib/git.ts; this adapter just binds the flag + working tree.
async function runGit(args: string[], cwd: string): Promise<string> {
  return runGitLib(["--no-optional-locks", ...args], { cwd });
}

/** `segment` is null outside a repo and on a detached HEAD; `inRepo` still
 *  tells those two apart. */
async function buildGitStatus(cwd: string): Promise<{ segment: string | null; inRepo: boolean }> {
  if (!existsSync(cwd)) return { segment: null, inRepo: false };

  // No `rev-parse --git-dir` probe: `symbolic-ref -q HEAD` exits 0 with the
  // branch (an unborn one too), 1 on a detached HEAD, and 128 outside a repo.
  // All four lookups are independent — one parallel wave instead of three
  // sequential rounds.
  //
  // The two `diff --quiet` dirty checks go through runProcessFull (same
  // GIT_TIMEOUT_MS + SIGKILL bound as every other git spawn in the codebase)
  // instead of a raw Bun.spawn — a hung diff filter/textconv or a
  // network-mounted working tree must not block the whole statusline forever.
  const [head, dirtyUnstaged, dirtyStaged, counts] = await Promise.all([
    runProcessFull("git", [
      "-C",
      cwd,
      "--no-optional-locks",
      "symbolic-ref",
      "--short",
      "-q",
      "HEAD",
    ]),
    runProcessFull("git", ["-C", cwd, "--no-optional-locks", "diff", "--quiet"]),
    runProcessFull("git", ["-C", cwd, "--no-optional-locks", "diff", "--cached", "--quiet"]),
    // Ahead/behind in ONE spawn: `--left-right --count @{upstream}...HEAD`
    // prints "<behind>\t<ahead>" (left = upstream-only commits, right =
    // HEAD-only). No upstream → git errors → "" (same fallback as the old
    // two-spawn version).
    runGit(["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], cwd),
  ]);
  const inRepo = head.exit === 0 || head.exit === 1;
  const branch = head.exit === 0 ? head.stdout.trim() : "";
  if (!branch) return { segment: null, inRepo };

  const dirty =
    dirtyUnstaged.exit !== 0 || dirtyStaged.exit !== 0 ? `${palette.yellow}✱${palette.reset}` : "";

  let upstream = "";
  if (counts) {
    const [behind = "", ahead = ""] = counts.split(/\s+/);
    if (Number(ahead) > 0) upstream += "↑";
    if (Number(behind) > 0) upstream += "↓";
  }

  return { segment: `${palette.cyan}${branch}${palette.reset}${dirty}${upstream}`, inRepo };
}

const dimSep = `${palette.dim} | ${palette.reset}`;

function cacheResetValue(value: number | string | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

// Degraded-path capture: filled as soon as the payload parses, so the catch
// block at the bottom can still print the model/cwd segment.
let model = "";
let dirName = "";

async function readAntigravitySentinel(): Promise<{
  version: string;
  repoPath: string | null;
} | null> {
  try {
    const raw = JSON.parse(await readFile(antigravityPaths().sentinel, "utf8")) as {
      version?: unknown;
      repo_path?: unknown;
    };
    if (typeof raw?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(raw.version)) return null;
    return {
      version: raw.version,
      repoPath:
        typeof raw.repo_path === "string" && raw.repo_path.length > 0 ? raw.repo_path : null,
    };
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const input = await readHookInput<Payload>();

  model = input.model?.display_name ?? input.model?.id ?? "";
  const currentDir = input.workspace?.current_dir ?? input.cwd ?? "";
  dirName = currentDir ? basename(currentDir) : "";
  const sessionId = input.session_id ?? input.conversation_id;

  const git = currentDir ? await buildGitStatus(currentDir) : { segment: null, inRepo: false };
  const gitStatus = git.segment;

  // What needs the user (same sources as `bun run needs-me`), started here so
  // its file reads overlap the segments below. PRs come from a 60 s cache
  // refreshed in the background, so this never waits on `gh`.
  const needsMeCountsPending = needsMeCounts({
    sessionId,
    cwd: currentDir,
    inRepo: git.inRepo,
    transcriptPath: input.transcript_path,
  });

  // Per-session write: this hot path renders from EVERY concurrent workspace,
  // and each one only ever sees its OWN rate_limits reading in the payload.
  // A flat single-object overwrite here is a last-writer-wins clobber across
  // N workspaces — the bug this per-session map fixes. Each session's own
  // reading is stored under its session_id in `sessions`; the top-level
  // five_hour/seven_day/updated_at are then DERIVED (max-of-fresh via
  // resolveRateLimits) rather than "whoever wrote last", for Programa's
  // ClaudeQuotaSnapshotParser (programa repo, Sources/ClaudeQuotaMonitor.swift)
  // which only reads those three top-level keys and ignores `sessions`.
  // Gated on sessionId, same as the SESSION_MODEL_STATE/SESSION_INSTALL_STATE
  // writes below — a payload without one can't be keyed per-session.
  if (!IS_ANTIGRAVITY && input.rate_limits && sessionId) {
    try {
      const sessionEntry: SessionRateLimits = {
        five_hour: input.rate_limits.five_hour
          ? {
              used_percentage: input.rate_limits.five_hour.used_percentage,
              resets_at: cacheResetValue(input.rate_limits.five_hour.resets_at),
            }
          : undefined,
        // Parsed and cached here only to feed quota-steer.ts's routing
        // guidance — no visual segment in this file consumes it.
        seven_day: input.rate_limits.seven_day
          ? {
              used_percentage: input.rate_limits.seven_day.used_percentage,
              resets_at: cacheResetValue(input.rate_limits.seven_day.resets_at),
            }
          : undefined,
        updated_at: Date.now(),
      };
      const existing = await readRateLimitsCache();
      const sessions = mergeSessionRateLimits(existing?.sessions ?? {}, sessionId, sessionEntry);
      const now = Date.now();
      const derived = resolveRateLimits(sessions, now) ?? { updated_at: now };
      const cache: RateLimitsCache = {
        five_hour: derived.five_hour,
        seven_day: derived.seven_day,
        updated_at: derived.updated_at,
        sessions,
      };
      await writeRateLimitsCache(cache);
    } catch {
      // Statusline rendering must stay fail-open; quota steering can miss a sample.
    }
  }

  const effortLevel = input.effort?.level;
  const thinkingEnabled = input.thinking?.enabled === true;

  const parts: string[] = [];
  if (model) {
    // Suffix model with effort marker — e.g. "Opus 4.8 ⚙xhigh" or "Opus 4.8 ⚙xhigh+".
    // `+` = thinking enabled. Used `+` instead of `†` (dagger) because the dagger
    // glyph reads as a "t" in many monospace terminal fonts, making "xhigh†" look
    // like "xhight".
    const marker = effortLevel
      ? `${palette.dim} ⚙${effortLevel}${thinkingEnabled ? "+" : ""}${palette.reset}`
      : "";
    parts.push(`${model}${marker}`);
  }
  if (dirName) parts.push(dirName);
  if (gitStatus) parts.push(gitStatus);
  const subagentModels = await runningSubagentModels(input.transcript_path);
  if (subagentModels) parts.push(`${palette.dim}${subagentModels}${palette.reset}`);

  const {
    used_percentage: used,
    total_input_tokens,
    context_window_size,
    current_usage,
  } = input.context_window ?? {};
  if (typeof used === "number") {
    const usedInt = Math.round(used);
    const filled = Math.max(0, Math.min(10, Math.floor(usedInt / 10)));
    const empty = 10 - filled;
    const bar = "█".repeat(filled) + "░".repeat(empty);
    const tokenRatio =
      typeof total_input_tokens === "number" &&
      typeof context_window_size === "number" &&
      context_window_size > 0
        ? ` (${formatTokens(total_input_tokens)}/${formatTokens(context_window_size)})`
        : "";
    parts.push(`${bar} ${usedInt}%${tokenRatio}`);
  }

  // Rate-limit headroom — rendered everywhere EXCEPT Programa (see IN_PROGRAMA).
  //
  // IMPORTANT: the gate drops only the *display*. This ⚡ chip renders straight
  // from `input.rate_limits` — THIS session's own live payload from Claude
  // Code, never the shared cache — so it can't be clobbered by another
  // workspace. The read of `input.rate_limits` and the per-session
  // `writeRateLimitsCache` call above stay unconditional regardless of
  // IN_PROGRAMA — that cache file is what Programa's sidebar and
  // quota-steer.ts both read, and statusline is what keeps it fresh between
  // sessions (session-start.ts only refreshes it on launch and resume).
  // Gating the write would leave the sidebar showing stale numbers from
  // whenever the last session started.
  // Codex bridge availability — read here (rather than at its original spot
  // near the bottom) so the ⚡ chip below can append a "→codex" routing badge
  // when quota is exhausted and Codex is available to absorb the work.
  const codexVerdict = await readCodexVerdict();

  if (!IS_ANTIGRAVITY && !IN_PROGRAMA) {
    const rateUsed = input.rate_limits?.five_hour?.used_percentage;
    if (rateUsed !== undefined) {
      const rInt = Math.round(rateUsed);
      const color = rInt >= 80 ? palette.red : rInt >= 50 ? palette.yellow : palette.green;
      const ttr = formatTimeToReset(input.rate_limits?.five_hour?.resets_at);
      const band = computeBand(
        input.rate_limits?.five_hour?.used_percentage,
        input.rate_limits?.seven_day?.used_percentage,
      );
      const routing =
        band === "exhausted" && codexVerdict.state === "available"
          ? ` ${palette.red}→codex${palette.reset}`
          : "";
      const suffix = ttr ? `${palette.dim} ↻${ttr}${palette.reset}` : "";
      parts.push(`${color}⚡${rInt}%${palette.reset}${routing}${suffix}`);
    }
  }

  // Prompt-cache hit ratio (2.1.251) — cheapest cache diagnostic we can give
  // users, since the default model prices cache reads far below base. Shown
  // on every terminal, including Programa: it's cache stats, not quota, so
  // the IN_PROGRAMA suppression above (which is quota-specific) doesn't apply.
  // Suppressed until 3 requests have landed — too early to be meaningful.
  const cache = input.prompt_cache;
  if (
    cache &&
    cache.caching_observed === true &&
    cache.hit_ratio !== null &&
    cache.hit_ratio !== undefined &&
    (cache.requests ?? 0) >= 3
  ) {
    const pct = Math.round(cache.hit_ratio * 100);
    const color =
      cache.hit_ratio >= 0.8
        ? palette.green
        : cache.hit_ratio >= 0.5
          ? palette.yellow
          : palette.red;
    // When the prefix is cold, name the diagnosed cause (2.1.260) so the user
    // can tell a TTL expiry from a tools/system-prompt change they triggered.
    const cause = cache.warm === false ? cache.last_miss_cause?.causes?.[0] : undefined;
    const coldSuffix =
      cache.warm === false ? `${palette.dim} cold${cause ? ` ${cause}` : ""}${palette.reset}` : "";
    parts.push(`${color}♻${pct}%${palette.reset}${coldSuffix}`);
  } else if (
    current_usage &&
    typeof current_usage.cache_read_input_tokens === "number" &&
    current_usage.cache_read_input_tokens > 0
  ) {
    const uncached =
      typeof current_usage.input_tokens === "number" ? current_usage.input_tokens : 0;
    const created =
      typeof current_usage.cache_creation_input_tokens === "number"
        ? current_usage.cache_creation_input_tokens
        : 0;
    const totalTurnInput = uncached + current_usage.cache_read_input_tokens + created;
    if (totalTurnInput > 0) {
      const ratio = Math.min(1, current_usage.cache_read_input_tokens / totalTurnInput);
      const pct = Math.round(ratio * 100);
      const color = ratio >= 0.8 ? palette.green : ratio >= 0.5 ? palette.yellow : palette.red;
      parts.push(`${color}♻${pct}%${palette.reset}`);
    }
  }

  // Review-queue backpressure: agents spawned since the last commit, awaiting
  // your review (written by tool-cadence.ts). Suppressed at 0 — yellow
  // under the threshold, red at/over CC_MAX_UNREVIEWED.
  if (!IS_ANTIGRAVITY) {
    const reviewQueue = parseReviewQueueState(await readState<unknown>("review-queue.json", null));
    if (reviewQueue.kind === "pending") {
      const color = reviewQueue.awaiting >= maxUnreviewed() ? palette.red : palette.yellow;
      const age = ageMs(reviewQueue, Date.now());
      const ageLabel = age > 0 ? ` (${formatAge(age)})` : "";
      parts.push(`${color}⚠ ${reviewQueue.awaiting} review${ageLabel}${palette.reset}`);
    }
  }

  const needsMe = formatNeedsMeSegment(await needsMeCountsPending);
  if (needsMe) parts.push(`${palette.dim}${needsMe}${palette.reset}`);

  if (IS_ANTIGRAVITY) {
    const release = await readAntigravitySentinel();
    if (release) {
      const packaged = await readPackagedVersion(release.repoPath);
      if (computeDrift(release.version, packaged)) {
        parts.push(`${palette.yellow}⬆ cc v${release.version}${palette.dim} stale${palette.reset}`);
      }
      if (sessionId) {
        const stateDir = antigravityPaths().state;
        const sessionVersions = await readValidatedState(
          SESSION_INSTALL_STATE,
          SessionInstallMapSchema,
          {},
          stateDir,
        );
        const seen = sessionVersions[sessionId];
        if (!seen) {
          await writeState(
            SESSION_INSTALL_STATE,
            refreshSessionInstallMap(sessionVersions, sessionId, release.version, Date.now()),
            stateDir,
          ).catch(() => {});
        } else if (seen.v !== release.version) {
          parts.push(
            `${palette.green}⟳ v${release.version} installed — restart Antigravity to apply${palette.reset}`,
          );
        }
      }
    }
  } else {
    // cc-settings install staleness — surfaced only when the cached SessionStart
    // drift check found the repo's packaged version ahead of what's installed.
    // Suppressed otherwise (like the review queue), so it costs nothing when current.
    // The cache is only rewritten at SessionStart, so an install mid-session would
    // leave it flagging the old version; drop it once the sentinel has moved on.
    const installedNow = await readInstalledVersion(claudePath());
    const { installed, packaged } = await readValidatedState(
      "version-drift.json",
      VersionDriftSchema,
      {},
    );
    if (
      installed &&
      (!installedNow || installedNow === installed) &&
      computeDrift(installed, packaged ?? null)
    ) {
      parts.push(`${palette.yellow}⬆ cc v${installed}${palette.dim} stale${palette.reset}`);
    }

    // Restart-pending: the installer wrote a newer version sentinel AFTER this
    // session started. Settings/hooks/MCP/CLAUDE.md are snapshotted at launch,
    // so the running session is still on the old config — surface it here
    // (`claude -c` resumes the conversation on the new install). Inverse of the
    // ⬆ stale check above, which flags an install BEHIND the repo.
    // sessionId was hoisted near the top of main() — reused here.
    if (sessionId && installedNow) {
      const sessionVersions = await readValidatedState(
        SESSION_INSTALL_STATE,
        SessionInstallMapSchema,
        {},
      );
      const seen = sessionVersions[sessionId];
      if (!seen) {
        // Fallback recorder only — session-start.ts refreshes this entry on
        // every launch AND resume (same session_id survives a resume), which is
        // what lets the banner clear after a restart.
        // A failed state write (unwritable/full tmp) must cost this segment only,
        // never the whole render — without the catch it would bubble to main()'s
        // outer catch and degrade the statusline to model/cwd on every render.
        await writeState(
          SESSION_INSTALL_STATE,
          refreshSessionInstallMap(sessionVersions, sessionId, installedNow, Date.now()),
        ).catch(() => {});
      } else if (seen.v !== installedNow) {
        parts.push(
          `${palette.green}⟳ v${installedNow} installed — restart Claude to apply${palette.reset}`,
        );
      }
    }

    // Session model map — lets escalate-model.ts (UserPromptSubmit) know whether
    // the session is already on Fable 5 before recommending it as the
    // escalation target. Write-on-change only: a no-op read + comparison on
    // every render, a write only when this session's entry is missing or the
    // model actually changed (a mid-session model switch), never on every
    // render of an unchanged model.
    if (sessionId && model) {
      const sessionModels = await readValidatedState(
        SESSION_MODEL_STATE,
        SessionModelMapSchema,
        {},
      );
      const seenModel = sessionModels[sessionId];
      if (!seenModel || seenModel.m !== model) {
        // Same rationale as the SESSION_INSTALL_STATE catch above.
        await writeState(
          SESSION_MODEL_STATE,
          refreshSessionModelMap(sessionModels, sessionId, model, Date.now()),
        ).catch(() => {});
      }
    }
  }

  // Codex bridge availability badge — codexVerdict was read earlier (before
  // the ⚡ chip block) so this segment reuses it. "not-installed" and
  // "unknown" → silent (no clutter for teammates without Codex).
  if (codexVerdict.state === "available") {
    parts.push(`${palette.green}codex ✓${palette.reset}`);
  } else if (codexVerdict.state === "unauthenticated" || codexVerdict.state === "no-access") {
    parts.push(`${palette.yellow}codex auth?${palette.reset}`);
  } else if (codexVerdict.state === "rate-limited") {
    parts.push(`${palette.yellow}codex ⏳${palette.reset}`);
  }
  // "not-installed" | "unknown" → push nothing

  process.stdout.write(`${parts.join(dimSep)}\n`);
}

try {
  await main();
} catch {
  // Degraded statusline — never blank, never a non-zero exit. If the error
  // struck before model/dirName were populated (e.g. Bun.stdin.text() itself
  // threw), fall back to a static label instead of an empty line.
  const parts = [model, dirName].filter((p) => p.length > 0);
  const line = parts.length > 0 ? parts.join(dimSep) : IS_ANTIGRAVITY ? "antigravity" : "claude";
  process.stdout.write(`${line}\n`);
  process.exit(0);
}
