// What needs the user: live Claude Code sessions, the user's open PRs, and a
// question the session is waiting on. Shared by `bun run needs-me`
// (src/scripts/needs-me.ts) and the statusline's count segment, so this module
// holds only cheap local reads: the statusline imports it on every refresh and
// must never wait on `gh`.

import { spawn } from "node:child_process";
import { open, readdir, readFile, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isPlainObject, readState, withStateLock, writeState } from "./hook-runtime.ts";
import { CLAUDE_DIR, claudePath, hookBunArgv } from "./platform.ts";
import { proseQuestionLine } from "./prose-question.ts";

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

/** A user entry typed by the person: `origin.kind` "human", or (older
 *  transcripts) no origin, not `isMeta`, and no tool_result. Task
 *  notifications, peer messages, skill bodies and hook reminders are user
 *  entries too, and none of them answers a question. */
function isHumanTurn(entry: Record<string, unknown>, blocks: unknown[]): boolean {
  if (isPlainObject(entry.origin)) return entry.origin.kind === "human";
  if (entry.isMeta === true) return false;
  return !blocks.some((b) => isPlainObject(b) && b.type === "tool_result");
}

/** The question the transcript ends on, or null.
 *  - An AskUserQuestion stays pending until a tool_result carries its
 *    tool_use_id or the person types a new message; later assistant blocks,
 *    sibling tool calls and synthetic user entries leave it pending.
 *  - Prose is pending when the assistant's last action was text whose
 *    question line (proseQuestionLine) ends in `?`; any later assistant block
 *    or a human turn clears it.
 *  Both rules look only at entries after the question, so a tail read that
 *  cut off older turns stays correct. */
export function pendingQuestion(jsonl: string): PendingQuestion | null {
  const asks = new Map<string, string>();
  let prose: string | null = null;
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
    const blocks: unknown[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
    if (entry.type === "user") {
      if (isHumanTurn(entry, blocks)) {
        asks.clear();
        prose = null;
        continue;
      }
      for (const b of blocks) {
        if (isPlainObject(b) && b.type === "tool_result" && typeof b.tool_use_id === "string") {
          asks.delete(b.tool_use_id);
        }
      }
    } else if (entry.type === "assistant") {
      for (const b of blocks) {
        if (!isPlainObject(b)) continue;
        if (b.type === "tool_use") {
          prose = null;
          if (b.name === "AskUserQuestion" && typeof b.id === "string") {
            asks.set(b.id, firstAskQuestion(b.input));
          }
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          prose = proseQuestionLine(b.text);
        }
      }
    }
  }
  const ask = [...asks.values()].at(-1);
  if (ask !== undefined) return { kind: "ask", text: ask };
  return prose === null ? null : { kind: "prose", text: prose };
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
    isDraft: z.boolean().optional(),
    mergeable: z.string().nullable().optional(),
  }),
);

/** `gh pr list` returns 30 by default; ask for this many and report a full
 *  page as "N+" rather than as an exact count. */
export const PR_LIST_LIMIT = 100;
export const PR_LIST_FIELDS = "number,title,statusCheckRollup,reviewDecision,isDraft,mergeable";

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
  | "draft"
  | "conflicts"
  | "failing"
  | "pending"
  | "no-checks"
  | "ready"
  | "merge-unknown"
  | "changes-requested"
  | "needs-review";

export interface PrSummary {
  number: number;
  title: string;
  state: PrState;
}

function prState(pr: z.infer<typeof PrListSchema>[number]): PrState {
  if (pr.isDraft === true) return "draft";
  if (pr.mergeable === "CONFLICTING") return "conflicts";
  const checks = classifyChecks(pr.statusCheckRollup ?? []);
  if (checks === "failing") return "failing";
  if (checks === "pending") return "pending";
  if (checks === "none") return "no-checks";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "changes-requested";
  if (pr.reviewDecision !== "APPROVED") return "needs-review";
  // GitHub computes mergeability lazily and answers UNKNOWN until it has.
  return pr.mergeable === "MERGEABLE" ? "ready" : "merge-unknown";
}

/** Ready to merge means not a draft, no conflicts (`mergeable` MERGEABLE),
 *  green checks AND an approving review: repos under the org ruleset require
 *  one, and an empty reviewDecision does not mean approved. */
export function summarizePrs(raw: unknown): PrSummary[] {
  return PrListSchema.parse(raw).map((pr) => ({
    number: pr.number,
    title: pr.title,
    state: prState(pr),
  }));
}

// ── PR count cache (statusline) ──────────────────────────────────────────────

// One file per working directory under ~/.claude/tmp/needs-me-prs/, so
// concurrent statuslines never read-modify-write a shared file. A refresh is
// claimed by creating the next `<key>.claim[.N]` generation exclusively; only
// the process that creates it starts `gh`, and the refresher backdates it when
// done so the next claimant takes the following generation.
// `open` is null when the last refresh failed (no gh, no auth, not a GitHub
// repo); `at` still advances, so a failing source is retried once per TTL.
export const PR_CACHE_DIR = "needs-me-prs";
export const PR_CACHE_TTL_MS = 60_000;
/** A claim older than this belongs to a refresher that died; take it over. */
export const PR_CLAIM_STALE_MS = 30_000;
/** The refresher deletes entries and claims untouched for this long. */
const PR_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const PrCacheEntrySchema = z.object({
  cwd: z.string(),
  at: z.number(),
  open: z.number().nullable(),
});
export type PrCacheEntry = z.infer<typeof PrCacheEntrySchema>;

function prCacheKey(cwd: string): string {
  return Bun.hash(cwd).toString(36);
}

/** State-file name (relative to ~/.claude/tmp) of the entry for `cwd`. */
export function prCacheName(cwd: string): string {
  return `${PR_CACHE_DIR}/${prCacheKey(cwd)}.json`;
}

function prClaimDir(): string {
  return join(claudePath("tmp"), PR_CACHE_DIR);
}

function prClaimPath(dir: string, key: string, generation: number): string {
  return join(dir, generation === 0 ? `${key}.claim` : `${key}.claim.${generation}`);
}

export async function readPrCacheEntry(cwd: string): Promise<PrCacheEntry | null> {
  const parsed = PrCacheEntrySchema.safeParse(await readState<unknown>(prCacheName(cwd), null));
  // The key is a hash; a colliding directory's entry is not this one's.
  return parsed.success && parsed.data.cwd === cwd ? parsed.data : null;
}

type PrRefresh =
  | { kind: "idle"; value: PrCacheEntry | null }
  | { kind: "claimed"; generation: number; prior: PrCacheEntry | null }
  | { kind: "complete"; generation: number; value: PrCacheEntry };

type RefreshEvent =
  | { kind: "claim"; generation: number }
  | { kind: "publish"; generation: number; value: PrCacheEntry };

function transitionPrRefresh(state: PrRefresh, event: RefreshEvent): PrRefresh {
  if (event.kind === "claim" && state.kind === "idle") {
    return { kind: "claimed", generation: event.generation, prior: state.value };
  }
  if (
    event.kind === "publish" &&
    state.kind === "claimed" &&
    state.generation === event.generation
  ) {
    return { kind: "complete", generation: event.generation, value: event.value };
  }
  return state;
}

export async function writePrCount(
  cwd: string,
  open: number | null,
  now: number,
  generation: number,
): Promise<void> {
  const name = prCacheName(cwd);
  await withStateLock(name, async () => {
    const dir = prClaimDir();
    const key = prCacheKey(cwd);
    const newest = (await claimGenerations(dir, key)).at(-1);
    const held = newest === undefined ? null : await stat(prClaimPath(dir, key, newest));
    const prior = await readPrCacheEntry(cwd);
    const state: PrRefresh =
      newest === undefined || held?.mtimeMs === 0
        ? { kind: "idle", value: prior }
        : { kind: "claimed", generation: newest, prior };
    const next = transitionPrRefresh(state, {
      kind: "publish",
      generation,
      value: { cwd, at: now, open },
    });
    if (next.kind === "complete") await writeState(name, next.value);
  });
}

/** Generations of this key's claim files in `dir`, ascending. */
async function claimGenerations(dir: string, key: string): Promise<number[]> {
  const prefix = `${key}.claim`;
  const names = await readdir(dir);
  const gens: number[] = [];
  for (const name of names) {
    const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : null;
    if (suffix === "") gens.push(0);
    else if (suffix !== null && /^\.\d+$/.test(suffix)) gens.push(Number(suffix.slice(1)));
  }
  return gens.sort((a, b) => a - b);
}

export async function claimPrRefresh(cwd: string, now = Date.now()): Promise<number | null> {
  const dir = prClaimDir();
  const key = prCacheKey(cwd);
  try {
    return await withStateLock(
      prCacheName(cwd),
      async () => {
        const newest = (await claimGenerations(dir, key)).at(-1);
        if (newest !== undefined) {
          const held = await stat(prClaimPath(dir, key, newest));
          if (held.mtimeMs !== 0 && now - held.mtimeMs <= PR_CLAIM_STALE_MS) return null;
        }
        const next = transitionPrRefresh(
          { kind: "idle", value: await readPrCacheEntry(cwd) },
          { kind: "claim", generation: (newest ?? -1) + 1 },
        );
        if (next.kind !== "claimed") return null;
        await (await open(prClaimPath(dir, key, next.generation), "wx")).close();
        return next.generation;
      },
      undefined,
      0,
    );
  } catch {
    return null;
  }
}

export async function releasePrRefresh(cwd: string, generation: number): Promise<void> {
  const dir = prClaimDir();
  const key = prCacheKey(cwd);
  const released = new Date(0);
  await withStateLock(prCacheName(cwd), async () => {
    await utimes(prClaimPath(dir, key, generation), released, released).catch(() => {});
    const older = (await claimGenerations(dir, key)).filter((gen) => gen < generation);
    await Promise.all(older.map((gen) => unlink(prClaimPath(dir, key, gen)).catch(() => {})));
  }).catch(() => {});
}

/** The newest claim file reserves its generation even after the count is pruned. */
export async function prunePrCache(now = Date.now()): Promise<void> {
  const dir = prClaimDir();
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        await withStateLock(`${PR_CACHE_DIR}/${name}`, async () => {
          const path = join(dir, name);
          const info = await stat(path).catch(() => null);
          if (info && now - info.mtimeMs > PR_CACHE_MAX_AGE_MS) await unlink(path).catch(() => {});
        }).catch(() => {});
      }),
  );
}

const NEEDS_ME_SCRIPT = join(import.meta.dir, "..", "scripts", "needs-me.ts");

function startRefresher(cwd: string, generation: number): void {
  const [bin = "bun", ...args] = hookBunArgv();
  const argv = [...args, NEEDS_ME_SCRIPT, "--refresh-prs", cwd, String(generation)];
  const child = spawn(bin, argv, {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => void releasePrRefresh(cwd, generation));
  child.unref();
}

/** The cached open-PR count for `cwd`. When the entry is missing or older than
 *  the TTL and this process wins the claim, start the refresher detached and
 *  return the old value without waiting for it. */
export async function cachedPrCount(cwd: string, now = Date.now()): Promise<number> {
  const entry = await readPrCacheEntry(cwd);
  if (!entry || now - entry.at > PR_CACHE_TTL_MS) {
    try {
      const generation = await claimPrRefresh(cwd, now);
      if (generation !== null) {
        try {
          startRefresher(cwd, generation);
        } catch {
          await releasePrRefresh(cwd, generation);
        }
      }
    } catch {
      // A failed claim costs this refresh only; the old count renders.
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
    counts.prs >= PR_LIST_LIMIT
      ? `${PR_LIST_LIMIT}+ PRs`
      : counts.prs > 0
        ? plural(counts.prs, "PR")
        : "",
    counts.questions > 0 ? plural(counts.questions, "question") : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
