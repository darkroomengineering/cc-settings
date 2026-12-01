// What needs the user: live Claude Code sessions, the user's open PRs, and a
// question the session is waiting on. Shared by `bun run needs-me`
// (src/scripts/needs-me.ts) and the statusline's count segment, so this module
// holds only cheap local reads: the statusline imports it on every refresh and
// must never wait on `gh`.

import { spawn } from "node:child_process";
import { open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isPlainObject, readValidatedState, writeState } from "./hook-runtime.ts";
import { CLAUDE_DIR, hookBunArgv } from "./platform.ts";
import { endsWithProseQuestion } from "./prose-question.ts";

// Claude Code keeps one `<pid>.json` per running session here (interactive and
// background); `claude agents --json` reads the same files but takes ~2 s.
export const SESSIONS_DIR = join(CLAUDE_DIR, "sessions");

const SessionFileSchema = z.object({
  pid: z.number().int().positive(),
  sessionId: z.string(),
  cwd: z.string(),
  kind: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  waitingFor: z.string().optional(),
});

export interface LiveSession {
  pid: number;
  sessionId: string;
  cwd: string;
  kind: string;
  name: string;
  status: string;
  waitingFor?: string;
}

/** True when a process with this pid exists. EPERM means it exists but belongs
 *  to another user, which still counts as alive. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Every session file whose process is still running. Throws when the
 *  directory cannot be read, so callers can report the section unavailable;
 *  a single malformed file is skipped. */
export async function readLiveSessions(
  dir: string = SESSIONS_DIR,
  isAlive: (pid: number) => boolean = pidAlive,
): Promise<LiveSession[]> {
  const names = (await readdir(dir)).filter((name) => /^\d+\.json$/.test(name));
  const sessions = await Promise.all(
    names.map(async (name): Promise<LiveSession | null> => {
      try {
        const file = SessionFileSchema.parse(JSON.parse(await readFile(join(dir, name), "utf8")));
        // SHORTCUT: liveness is "the pid exists".
        // ceiling: a crashed session whose pid the OS reused still counts as live.
        // upgrade: compare the file's procStart with the process start time when a stale entry is reported.
        if (!isAlive(file.pid)) return null;
        return {
          pid: file.pid,
          sessionId: file.sessionId,
          cwd: file.cwd,
          kind: file.kind ?? "interactive",
          name: file.name ?? file.sessionId.slice(0, 8),
          status: file.status ?? "unknown",
          ...(file.waitingFor ? { waitingFor: file.waitingFor } : {}),
        };
      } catch {
        return null;
      }
    }),
  );
  return sessions
    .filter((s): s is LiveSession => s !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Pending question in a transcript ─────────────────────────────────────────

export const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

export async function readTranscriptTail(
  path: string,
  bytes: number = TRANSCRIPT_TAIL_BYTES,
): Promise<string> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    // A mid-file start lands inside a line; drop the partial first line.
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await handle.close();
  }
}

export type PendingQuestion = { kind: "ask"; text: string } | { kind: "prose"; text: string };

function firstAskQuestion(input: unknown): string {
  if (!isPlainObject(input) || !Array.isArray(input.questions)) return "AskUserQuestion";
  const first = input.questions[0];
  return isPlainObject(first) && typeof first.question === "string"
    ? first.question
    : "AskUserQuestion";
}

/** The question the transcript ends on, or null. An AskUserQuestion is pending
 *  until a tool_result carries its tool_use_id; prose is pending when the last
 *  thing the assistant did was write text ending in a question. Any later tool
 *  call or real user message clears it. Both rules look only at entries after
 *  the question, so a tail read that cut off older turns stays correct. */
export function pendingQuestion(jsonl: string): PendingQuestion | null {
  let pending: (PendingQuestion & { id?: string }) | null = null;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(entry) || !isPlainObject(entry.message)) continue;
    const content = entry.message.content;
    const blocks = Array.isArray(content) ? content : [{ type: "text", text: content }];
    if (entry.type === "user") {
      const results = blocks.filter((b) => isPlainObject(b) && b.type === "tool_result");
      if (results.length < blocks.length) {
        pending = null;
        continue;
      }
      if (pending?.id && results.some((b) => isPlainObject(b) && b.tool_use_id === pending?.id)) {
        pending = null;
      }
    } else if (entry.type === "assistant") {
      for (const b of blocks) {
        if (!isPlainObject(b)) continue;
        if (b.type === "tool_use" && b.name === "AskUserQuestion" && typeof b.id === "string") {
          pending = { kind: "ask", text: firstAskQuestion(b.input), id: b.id };
        } else if (b.type === "tool_use") {
          pending = null;
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          pending = endsWithProseQuestion(b.text) ? { kind: "prose", text: b.text.trim() } : null;
        }
      }
    }
  }
  if (!pending) return null;
  return { kind: pending.kind, text: pending.text };
}

// ── PR checks ────────────────────────────────────────────────────────────────

const RollupEntrySchema = z.object({
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
});

export const PrListSchema = z.array(
  z.object({
    number: z.number(),
    title: z.string(),
    reviewDecision: z.string().nullable().optional(),
    statusCheckRollup: z.array(RollupEntrySchema).nullable().optional(),
  }),
);

export type CheckState = "failing" | "pending" | "green" | "none";

const FAILED_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

/** Any failing check makes the PR failing; otherwise any unfinished check makes
 *  it pending; otherwise it is green. No checks at all is "none", never green.
 *  CheckRun entries carry status/conclusion, StatusContext entries carry state. */
export function classifyChecks(rollup: z.infer<typeof RollupEntrySchema>[]): CheckState {
  if (rollup.length === 0) return "none";
  let pending = false;
  for (const check of rollup) {
    if (check.state) {
      if (check.state === "FAILURE" || check.state === "ERROR") return "failing";
      if (check.state !== "SUCCESS") pending = true;
      continue;
    }
    if (check.status && check.status !== "COMPLETED") pending = true;
    else if (check.conclusion && FAILED_CONCLUSIONS.has(check.conclusion)) return "failing";
  }
  return pending ? "pending" : "green";
}

export type PrState =
  | "failing"
  | "pending"
  | "no-checks"
  | "ready"
  | "changes-requested"
  | "needs-review";

export interface PrSummary {
  number: number;
  title: string;
  state: PrState;
}

/** Mergeable means green checks AND an approving review: repos under the org
 *  ruleset require one, and an empty reviewDecision does not mean approved. */
export function summarizePrs(raw: unknown): PrSummary[] {
  return PrListSchema.parse(raw).map((pr) => {
    const checks = classifyChecks(pr.statusCheckRollup ?? []);
    const state: PrState =
      checks === "failing"
        ? "failing"
        : checks === "pending"
          ? "pending"
          : checks === "none"
            ? "no-checks"
            : pr.reviewDecision === "APPROVED"
              ? "ready"
              : pr.reviewDecision === "CHANGES_REQUESTED"
                ? "changes-requested"
                : "needs-review";
    return { number: pr.number, title: pr.title, state };
  });
}

// ── PR count cache (statusline) ──────────────────────────────────────────────

export const PR_CACHE_STATE = "needs-me-prs.json";
export const PR_CACHE_TTL_MS = 60_000;
const PR_CACHE_CAP = 50;

// Keyed by working directory: one statusline per workspace renders from its
// own entry, so concurrent workspaces never overwrite each other's count.
// `open` is null when the last refresh failed (no gh, no auth, not a GitHub
// repo); `at` still advances, so a failing source is retried once per TTL.
export const PrCacheSchema = z.record(
  z.string(),
  z.object({ at: z.number(), open: z.number().nullable() }),
);
export type PrCache = z.infer<typeof PrCacheSchema>;

export function setPrCacheEntry(
  cache: PrCache,
  cwd: string,
  open: number | null,
  now: number,
): PrCache {
  const next: PrCache = { ...cache, [cwd]: { at: now, open } };
  return Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, PR_CACHE_CAP),
  );
}

export async function readPrCache(tmpDir?: string): Promise<PrCache> {
  return readValidatedState(PR_CACHE_STATE, PrCacheSchema, {}, tmpDir);
}

export async function writePrCount(cwd: string, open: number | null, now = Date.now()) {
  await writeState(PR_CACHE_STATE, setPrCacheEntry(await readPrCache(), cwd, open, now));
}

const NEEDS_ME_SCRIPT = join(import.meta.dir, "..", "scripts", "needs-me.ts");

/** The cached open-PR count for `cwd`. When the entry is missing or older than
 *  the TTL, claim the refresh by stamping `at` first (so a burst of renders
 *  starts one `gh`, not one each), then start the refresher detached and
 *  return the old value without waiting for it. */
export async function cachedPrCount(cwd: string, now = Date.now()): Promise<number> {
  const cache = await readPrCache();
  const entry = cache[cwd];
  if (!entry || now - entry.at > PR_CACHE_TTL_MS) {
    try {
      await writeState(PR_CACHE_STATE, setPrCacheEntry(cache, cwd, entry?.open ?? null, now));
      const [bin = "bun", ...args] = hookBunArgv();
      const child = spawn(bin, [...args, NEEDS_ME_SCRIPT, "--refresh-prs", cwd], {
        cwd,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", () => {});
      child.unref();
    } catch {
      // A failed claim or spawn costs this refresh only; the old count renders.
    }
  }
  return entry?.open ?? 0;
}

// ── Statusline segment ───────────────────────────────────────────────────────

export interface NeedsMeCounts {
  agents: number;
  prs: number;
  questions: number;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Counts for the statusline. Agents are the other live sessions (this
 *  session's subagents already have their own segment); PRs come from the
 *  cache, and only inside a git repo; the question is this session's. Every
 *  source that fails counts as zero, so this never rejects. */
export async function needsMeCounts(opts: {
  sessionId?: string;
  cwd: string;
  inRepo: boolean;
  transcriptPath?: string;
}): Promise<NeedsMeCounts> {
  const [agents, prs, questions] = await Promise.all([
    readLiveSessions()
      .then((live) => live.filter((s) => s.sessionId !== opts.sessionId).length)
      .catch(() => 0),
    opts.inRepo && opts.cwd ? cachedPrCount(opts.cwd).catch(() => 0) : 0,
    opts.transcriptPath
      ? readTranscriptTail(opts.transcriptPath)
          .then((tail) => (pendingQuestion(tail) ? 1 : 0))
          .catch(() => 0)
      : 0,
  ]);
  return { agents, prs, questions };
}

/** `2 agents · 1 PR · 1 question`, zero parts omitted, "" when all are zero. */
export function formatNeedsMeSegment(counts: NeedsMeCounts): string {
  return [
    counts.agents > 0 ? plural(counts.agents, "agent") : "",
    counts.prs > 0 ? plural(counts.prs, "PR") : "",
    counts.questions > 0 ? plural(counts.questions, "question") : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
