#!/usr/bin/env bun
// TTL prune for ~/.claude/mcp-needs-auth-cache.json.
//
// Works around a Claude Code CLI behavior: when an MCP server returns a
// 401/needs-auth, the CLI records it in this file and every subsequent
// session logs `Skipping connection (cached needs-auth)` without ever
// retrying — even if the underlying token has since refreshed. The cache
// has no TTL and is only cleared by explicit re-auth via `/mcp`, which
// manifests as "figma / Sanity always needs authentication again".
//
// This pruner balances two failure modes:
//   1. A server whose token genuinely recovered stays latched "needs auth"
//      forever if we never retry it — the original bug this hook fixes.
//   2. A connector the user never authenticates at all (e.g. an optional
//      "claude.ai Granola" integration) gets retried every TTL window
//      forever, and each failed retry re-surfaces a visible "needs
//      authentication" prompt — a new nuisance this hook must not cause.
//
// The fix for (1) is unconditional: drop cache entries older than
// MCP_NEEDS_AUTH_TTL_MS so a recovered token gets picked back up. The fix
// for (2) has two parts: a keep-list of server names this hook never
// touches (for connectors the user deliberately leaves unauthenticated),
// and a per-server exponential backoff sidecar so repeat failures decay
// the retry cadence toward MCP_NEEDS_AUTH_MAX_TTL_MS instead of retrying
// (and re-prompting) every hour forever.
//
// Recovery detection: after we prune an entry (prunedAt > 0), the server
// being absent from the cache is ambiguous for one run — the CLI's connect
// attempt may not have happened yet, depending on hook-vs-connect ordering
// within the session. Two consecutive runs absent (absentRuns >= 2) proves
// recovery, because a failed retry would have re-latched the cache entry by
// the second run under either ordering. Recovery drops the sidecar entry,
// resetting the server to the base TTL.
//
// If a connection genuinely still needs auth, the CLI will repopulate the
// cache entry immediately on retry, so this is safe: worst case you get one
// extra connection attempt per effective-TTL window per previously-failed
// server (until backoff or the keep-list settle it down).
//
// Hook contract: no stdin, no args. Silent on success, prints to stderr
// on malformed cache input so it surfaces in hooks.log. The backoff sidecar
// is best-effort bookkeeping — malformed/missing sidecar content is treated
// as empty, silently, since it is not user-authored state. A missing cache
// file is treated as an empty cache (not an early exit) so sidecar cleanup
// still runs after the pruner itself unlinked the cache.
//
// Env overrides:
//   MCP_NEEDS_AUTH_TTL_MS       base prune TTL (default 3_600_000 / 1h)
//   MCP_NEEDS_AUTH_MAX_TTL_MS   backoff ceiling (default 604_800_000 / 7d)
//   MCP_NEEDS_AUTH_CACHE        cache file path (default ~/.claude/mcp-needs-auth-cache.json)
//   MCP_NEEDS_AUTH_BACKOFF      backoff sidecar path (default ~/.claude/mcp-needs-auth-backoff.json)
//   MCP_NEEDS_AUTH_PRUNE_KEEP   comma-separated server names this hook never prunes

import { readFile, unlink } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { intEnv } from "../lib/hook-config.ts";
import { isPlainObject, withStateLock } from "../lib/hook-runtime.ts";
import { atomicWriteJson } from "../lib/json-io.ts";
import { claudePath } from "../lib/platform.ts";

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_PATH = process.env.MCP_NEEDS_AUTH_CACHE ?? claudePath("mcp-needs-auth-cache.json");
const BACKOFF_PATH =
  process.env.MCP_NEEDS_AUTH_BACKOFF ?? claudePath("mcp-needs-auth-backoff.json");
// An explicit MCP_NEEDS_AUTH_TTL_MS=0 must prune everything immediately, not
// silently revive the 1h default.
const TTL_MS = intEnv("MCP_NEEDS_AUTH_TTL_MS", DEFAULT_TTL_MS);
const MAX_TTL_MS = intEnv("MCP_NEEDS_AUTH_MAX_TTL_MS", DEFAULT_MAX_TTL_MS);

type CacheEntry = { timestamp?: number };
type CacheShape = Record<string, CacheEntry>;

type AuthBackoff =
  | { kind: "cached"; strikes: number }
  | { kind: "pruning"; strikes: number; observedAt: number; requestedAt: number }
  | { kind: "awaiting-retry"; strikes: number; prunedAt: number; absentRuns: number };

type CacheEvent =
  | { kind: "observed"; entry: CacheEntry | undefined; now: number }
  | { kind: "committed" };

function parseKeepList(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}

function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** Malformed/missing sidecar content is not user-authored state — unlike the
 *  cache, there is nothing here worth surfacing to stderr. Treat as empty and
 *  let the normal write path re-create it. */
async function readBackoff(): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(BACKOFF_PATH, "utf8"));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function decodeBackoff(entry: unknown): AuthBackoff | null {
  if (!isPlainObject(entry)) return null;
  const strikes = num(entry.strikes);
  if (entry.kind === "pruning") {
    return {
      kind: "pruning",
      strikes,
      observedAt: num(entry.observedAt),
      requestedAt: num(entry.requestedAt),
    };
  }
  const prunedAt = num(entry.prunedAt);
  return prunedAt > 0
    ? { kind: "awaiting-retry", strikes, prunedAt, absentRuns: num(entry.absentRuns) }
    : { kind: "cached", strikes };
}

function encodeBackoff(state: AuthBackoff): object {
  if (state.kind === "pruning") return state;
  if (state.kind === "cached") return { strikes: state.strikes, prunedAt: 0 };
  const { strikes, prunedAt, absentRuns } = state;
  return absentRuns ? { strikes, prunedAt, absentRuns } : { strikes, prunedAt };
}

/** strikes=0 (no sidecar entry) reduces to the base TTL. TTL_MS === 0 stays
 *  0 regardless of strikes (0 * 2^n === 0) — an explicit zero-TTL override
 *  must still mean "prune immediately". */
function effectiveTtl(strikes: number): number {
  return Math.min(TTL_MS * 2 ** Math.min(strikes, 30), MAX_TTL_MS);
}

function transitionBackoff(state: AuthBackoff | null, event: CacheEvent): AuthBackoff | null {
  if (state?.kind === "pruning") {
    const { strikes, requestedAt, observedAt } = state;
    const timestamp = event.kind === "observed" ? num(event.entry?.timestamp) : 0;
    const oldFailureRemains =
      event.kind === "observed" &&
      event.entry !== undefined &&
      (timestamp === observedAt || timestamp <= requestedAt);
    state = oldFailureRemains
      ? { kind: "cached", strikes }
      : { kind: "awaiting-retry", strikes, prunedAt: requestedAt, absentRuns: 0 };
  }
  if (event.kind === "committed") return state;

  const { entry, now } = event;
  const timestamp = num(entry?.timestamp);
  if (entry === undefined) {
    if (state?.kind !== "awaiting-retry") return null;
    const absentRuns = state.absentRuns + 1;
    return absentRuns >= 2 || now - state.prunedAt > MAX_TTL_MS ? null : { ...state, absentRuns };
  }

  let strikes = state?.strikes ?? 0;
  if (state?.kind === "awaiting-retry" && timestamp > state.prunedAt) {
    strikes += 1;
    state = { kind: "cached", strikes };
  }
  if (timestamp <= 0 || now - timestamp >= effectiveTtl(strikes)) {
    return { kind: "pruning", strikes, observedAt: timestamp, requestedAt: now };
  }
  if (state?.kind === "awaiting-retry") return { ...state, absentRuns: 0 };
  return strikes > 0 ? { kind: "cached", strikes } : null;
}

async function main(): Promise<number> {
  // A missing cache file is NOT an early exit: after this pruner unlinks the
  // last entry, later runs must still walk the sidecar so recovered servers
  // shed their strikes instead of latching them forever.
  let parsedCache: CacheShape = {};
  let raw: string | null = null;
  try {
    raw = await readFile(CACHE_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (raw !== null) {
    try {
      parsedCache = JSON.parse(raw) as CacheShape;
    } catch {
      // Malformed cache — Claude Code will rewrite it on next flag. Remove so
      // we don't leave a poisoned file lying around.
      process.stderr.write(`[prune-mcp-auth-cache] malformed cache, removing: ${CACHE_PATH}\n`);
      await unlink(CACHE_PATH).catch(() => {});
      return 0;
    }
    if (!parsedCache || typeof parsedCache !== "object" || Array.isArray(parsedCache)) return 0;
  }

  const parsedSidecar = await readBackoff();
  const keepSet = parseKeepList(process.env.MCP_NEEDS_AUTH_PRUNE_KEEP);

  const now = Date.now();
  const allNames = new Set([...Object.keys(parsedCache), ...Object.keys(parsedSidecar)]);
  const cacheOut = { ...parsedCache };
  const sidecarOut = new Map<string, AuthBackoff>();

  for (const name of allNames) {
    if (keepSet.has(name)) continue;
    const state = transitionBackoff(decodeBackoff(parsedSidecar[name]), {
      kind: "observed",
      entry: Object.hasOwn(parsedCache, name) ? parsedCache[name] : undefined,
      now,
    });
    if (state) sidecarOut.set(name, state);
    if (state?.kind === "pruning") delete cacheOut[name];
  }

  const cacheOutCount = Object.keys(cacheOut).length;
  const pruning = cacheOutCount < Object.keys(parsedCache).length;
  const encodeSidecar = () =>
    Object.fromEntries([...sidecarOut].map(([name, state]) => [name, encodeBackoff(state)]));
  if (pruning) {
    await atomicWriteJson(BACKOFF_PATH, encodeSidecar());
    if (cacheOutCount === 0) {
      await unlink(CACHE_PATH).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    } else {
      // Atomic write: Claude Code itself reads/writes this file concurrently,
      // so a plain writeFile risked a reader observing a truncated/partial JSON.
      await atomicWriteJson(CACHE_PATH, cacheOut);
    }
    for (const [name, state] of sidecarOut) {
      const confirmed = transitionBackoff(state, { kind: "committed" });
      if (confirmed) sidecarOut.set(name, confirmed);
    }
  }

  const encoded = encodeSidecar();
  if (pruning || JSON.stringify(parsedSidecar) !== JSON.stringify(encoded)) {
    if (sidecarOut.size === 0) {
      await unlink(BACKOFF_PATH).catch(() => {});
    } else {
      await atomicWriteJson(BACKOFF_PATH, encoded);
    }
  }

  return 0;
}

const result = await withStateLock(
  basename(BACKOFF_PATH),
  () => main().catch((error: unknown) => ({ error })),
  dirname(BACKOFF_PATH),
).catch((error: unknown) => {
  const detail = String(error).split(/\r?\n/, 1)[0];
  process.stderr.write(`[prune-mcp-auth-cache] could not lock backoff state: ${detail}\n`);
  return 0;
});
if (typeof result !== "number") throw result.error;
process.exit(result);
