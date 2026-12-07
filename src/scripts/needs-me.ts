#!/usr/bin/env bun
// `bun run needs-me` — one view of what needs the user: running Claude Code
// sessions, the user's open PRs in this repo with their check state, and a
// question the current session is waiting on. The three sources run
// concurrently and each degrades to "unavailable: <reason>" on its own.
//
// `--refresh-prs <cwd> <generation>` is the statusline's background refresher:
// it fetches the open-PR count for <cwd> into the cache the statusline reads,
// releases the claim generation it was started under, then exits.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type LiveSession,
  type PendingQuestion,
  PR_LIST_FIELDS,
  PR_LIST_LIMIT,
  type PrState,
  type PrSummary,
  pendingQuestion,
  prunePrCache,
  readLiveSessions,
  readTranscriptTail,
  releasePrRefresh,
  summarizePrs,
  writePrCount,
} from "../lib/needs-me.ts";
import { CLAUDE_DIR, hasCommand } from "../lib/platform.ts";
import { runningSubagentModels } from "../lib/session-model.ts";
import { projectSlug } from "../lib/token-usage.ts";

const USAGE = `Usage: needs-me [--json]
  --json  machine-readable report`;

export const GH_TIMEOUT_MS = 4_000;

export type Section<T> = { status: "ok"; value: T } | { status: "unavailable"; reason: string };

export interface AgentsView {
  sessions: LiveSession[];
  currentSessionId: string | null;
  /** Running subagents of the current session by model, e.g. "2 opus · 1 sonnet". */
  currentSubagents: string;
}

export interface NeedsMeReport {
  agents: Section<AgentsView>;
  prs: Section<PrSummary[]>;
  questions: Section<PendingQuestion | null>;
}

export interface Sources {
  agents: () => Promise<AgentsView>;
  prs: () => Promise<PrSummary[]>;
  questions: () => Promise<PendingQuestion | null>;
}

function settle<T>(work: () => Promise<T>): Promise<Section<T>> {
  return work().then(
    (value): Section<T> => ({ status: "ok", value }),
    (error: unknown): Section<T> => ({
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    }),
  );
}

export async function gatherReport(sources: Sources): Promise<NeedsMeReport> {
  const [agents, prs, questions] = await Promise.all([
    settle(sources.agents),
    settle(sources.prs),
    settle(sources.questions),
  ]);
  return { agents, prs, questions };
}

// ── Real sources ─────────────────────────────────────────────────────────────

/** Open PRs the user authored in the repo at `cwd`. Throws a one-line reason
 *  when gh is missing, unauthenticated, outside a GitHub repo, or slow. */
export async function fetchPrs(cwd: string, timeoutMs = GH_TIMEOUT_MS): Promise<PrSummary[]> {
  if (!hasCommand("gh")) throw new Error("gh is not installed");
  const proc = Bun.spawn(
    [
      "gh",
      "pr",
      "list",
      "--author",
      "@me",
      "--limit",
      String(PR_LIST_LIMIT),
      "--json",
      PR_LIST_FIELDS,
    ],
    {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  // Read while it runs (a long PR list can fill the pipe), but decide on the
  // exit: a child gh left behind can hold the pipes open past the kill.
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exit = await proc.exited;
  if (proc.signalCode) {
    output.catch(() => {});
    throw new Error(`gh timed out after ${timeoutMs / 1000} s`);
  }
  const [stdout, stderr] = await output;
  if (exit !== 0) {
    const line = stderr.split("\n").find((l) => l.trim()) ?? `gh exited ${exit}`;
    throw new Error(line.trim());
  }
  return summarizePrs(JSON.parse(stdout));
}

function currentSessionId(): string | null {
  return process.env.CLAUDE_CODE_SESSION_ID || null;
}

/** The current session's transcript: under the project directory of the cwd
 *  the session started in (from its session file), else of this process's cwd. */
function transcriptFor(sessionId: string, sessions: LiveSession[]): string | null {
  const started = sessions.find((s) => s.sessionId === sessionId)?.cwd;
  for (const cwd of [started, process.cwd()]) {
    if (!cwd) continue;
    const path = join(CLAUDE_DIR, "projects", projectSlug(cwd), `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

export function realSources(cwd: string = process.cwd()): Sources {
  const sessions = readLiveSessions();
  return {
    agents: async () => {
      const live = await sessions;
      const id = currentSessionId();
      const transcript = id ? transcriptFor(id, live) : null;
      return {
        sessions: live,
        currentSessionId: id,
        currentSubagents: transcript ? await runningSubagentModels(transcript) : "",
      };
    },
    prs: () => fetchPrs(cwd),
    questions: async () => {
      const id = currentSessionId();
      if (!id) {
        throw new Error("not run from a Claude Code session (CLAUDE_CODE_SESSION_ID is unset)");
      }
      const transcript = transcriptFor(id, await sessions.catch(() => []));
      if (!transcript) throw new Error(`no transcript found for session ${id.slice(0, 8)}`);
      return pendingQuestion(await readTranscriptTail(transcript));
    },
  };
}

// ── Formatting ───────────────────────────────────────────────────────────────

const PR_LABEL: Record<PrState, string> = {
  ready: "green and approved, ready to merge",
  "needs-review": "green, waiting for review",
  "changes-requested": "green, changes requested",
  "merge-unknown": "green and approved, GitHub has not computed mergeability yet",
  conflicts: "merge conflicts",
  failing: "checks failing",
  pending: "checks pending",
  "no-checks": "no checks",
  draft: "draft",
};

const PR_ORDER: PrState[] = [
  "ready",
  "needs-review",
  "changes-requested",
  "merge-unknown",
  "conflicts",
  "failing",
  "pending",
  "no-checks",
  "draft",
];

/** Every dynamic string (PR titles, transcript text, session fields, error
 *  messages) goes through this before it reaches the terminal: escape
 *  sequences are removed, whitespace runs become one space, and any control
 *  character left is printed as `\xNN` instead of being interpreted. */
export function oneLine(text: string, max = 160): string {
  const flat = stripVTControlCharacters(text)
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function tildify(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function section<T>(title: string, s: Section<T>, body: (value: T) => string[]): string[] {
  if (s.status === "unavailable") return [`${title}: unavailable: ${oneLine(s.reason)}`];
  return [title, ...body(s.value)];
}

export function formatReport(report: NeedsMeReport): string {
  const agents = section("Running agents", report.agents, (view) => {
    if (view.sessions.length === 0) return ["  none"];
    const lines = view.sessions.map((s) => {
      const status = s.waitingFor ? `${s.status}: ${s.waitingFor}` : s.status;
      const tags = [
        s.kind === "interactive" ? "" : s.kind === "bg" ? "background" : s.kind,
        s.sessionId === view.currentSessionId ? "this session" : "",
        s.sessionId === view.currentSessionId && view.currentSubagents
          ? `subagents: ${view.currentSubagents}`
          : "",
      ]
        .map((tag) => oneLine(tag, 80))
        .filter(Boolean);
      const suffix = tags.length > 0 ? ` (${tags.join("; ")})` : "";
      return `  ${oneLine(s.name, 80)}: ${oneLine(status, 80)}, ${oneLine(tildify(s.cwd))}${suffix}`;
    });
    return [...lines, "  Subagents are listed for this session only."];
  });

  const prs = section("PRs waiting", report.prs, (list) => {
    if (list.length === 0) return ["  none open"];
    const lines = [...list]
      .sort((a, b) => PR_ORDER.indexOf(a.state) - PR_ORDER.indexOf(b.state) || a.number - b.number)
      .map((pr) => `  #${pr.number} ${oneLine(pr.title, 80)}: ${PR_LABEL[pr.state]}`);
    if (list.length >= PR_LIST_LIMIT) {
      lines.push(`  Showing the first ${PR_LIST_LIMIT}; more may be open.`);
    }
    return lines;
  });

  const questions = section("Questions waiting on you", report.questions, (q) => {
    if (!q) return ["  none"];
    return [q.kind === "ask" ? `  AskUserQuestion: ${oneLine(q.text)}` : `  ${oneLine(q.text)}`];
  });

  return [...agents, "", ...prs, "", ...questions].join("\n");
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "--refresh-prs" && argv[1] && argv.length === 3 && /^\d+$/.test(argv[2] ?? "")) {
    const cwd = argv[1];
    const generation = Number(argv[2]);
    try {
      const open = await fetchPrs(cwd).then(
        (prs) => prs.length,
        () => null,
      );
      await writePrCount(cwd, open, Date.now(), generation).catch(() => {});
      await prunePrCache();
    } finally {
      await releasePrRefresh(cwd, generation);
    }
    return 0;
  }
  const json = argv.length === 1 && argv[0] === "--json";
  if (argv.length > 0 && !json) {
    console.error(USAGE);
    return 1;
  }
  const report = await gatherReport(realSources());
  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
