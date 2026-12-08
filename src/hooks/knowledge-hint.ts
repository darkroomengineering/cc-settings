#!/usr/bin/env bun
// PreToolUse hook (matcher: Bash|Edit|Write) — surfaces up to 3 team-knowledge
// notes whose slug/tags match the tool's command or edited file, once per
// note per session. Reads the TTL-cached index written by
// refresh-knowledge-index.ts; never does network I/O itself.
//
// Fail-open contract: any error (missing cache, unparseable payload, state
// write failure) → exit silently, never block the tool call. Ranking is pure
// and lives in ../lib/knowledge-hint.ts so it's testable without spawning.
//
// Delivery: plain stdout on PreToolUse never reaches the model — the hint is
// emitted via hookSpecificOutput.additionalContext (see hook-runtime.ts).

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { type HookIO, processIO, readState, runHook, writeState } from "../lib/hook-runtime.ts";
import { followsNullaFrom, rankNotes, repoNamesFrom } from "../lib/knowledge-hint.ts";
import { type KnowledgeNote, readKnowledgeIndex } from "../lib/knowledge-index.ts";
import { isSafeSessionId } from "../lib/session-ledger.ts";

const HINT_STATE_FILE = "knowledge-hints.json";
const MAX_TRACKED_SESSIONS = 30;

interface HintState {
  sessions: Record<string, string[]>;
}

type ToolInput = {
  command?: string;
  file_path?: string;
  new_string?: string;
  content?: string;
};

type Payload = {
  session_id: string;
  cwd?: string;
  tool_name: string;
  tool_input: ToolInput;
};

/** Trimmed stdout of `git -C <cwd> <args>`, or "" on any failure. Sync
 *  because it runs inside a filter. Bounded tightly: the dispatcher cannot
 *  interrupt a sync spawn, and an overrun on the Bash entry blocks the call. */
function gitOut(cwd: string, args: string[]): string {
  try {
    const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 500,
    });
    return proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
  } catch {
    return "";
  }
}

/** Lazily resolve and memoize the current repo's names. Outside a git repo
 *  the set is empty, so every scoped note stays hidden: a missed hint is the
 *  hook's accepted failure mode, a hint from another project is not. */
function repoNamesResolver(cwd: string): () => ReadonlySet<string> {
  let names: Set<string> | undefined;
  return () => {
    names ??= repoNamesFrom(
      gitOut(cwd, ["remote", "get-url", "origin"]),
      gitOut(cwd, ["rev-parse", "--show-toplevel"]),
    );
    return names;
  };
}

// The Nulla declaration sits in the first lines of AGENTS.md.
const AGENTS_MD_READ_BYTES = 16_384;

/** The first bytes of a regular file, or "" for anything else. Opened
 *  nonblocking so a FIFO named AGENTS.md cannot stall the hook. */
function readHead(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "";
    const buf = Buffer.alloc(AGENTS_MD_READ_BYTES);
    const read = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Lazily check whether the checkout's root AGENTS.md says it follows Nulla.
 *  Outside a git repo, cwd stands in for the root. A missing or unreadable
 *  file means no, so stack-bound notes keep surfacing as before. */
function followsNullaResolver(cwd: string): () => boolean {
  let result: boolean | undefined;
  return () => {
    if (result === undefined) {
      const root = gitOut(cwd, ["rev-parse", "--show-toplevel"]) || cwd;
      result = followsNullaFrom(readHead(join(root, "AGENTS.md")));
    }
    return result;
  };
}

/** Build the lowercase haystack for a tool call — the fields the hint should
 *  search, concatenated. Unknown tool names produce an empty haystack. */
function buildHaystack(toolName: string, input: ToolInput): string {
  let parts: string[];
  switch (toolName) {
    case "Bash":
      parts = [input.command ?? ""];
      break;
    case "Edit":
      parts = [input.file_path ?? "", input.new_string ?? ""];
      break;
    case "Write":
      parts = [input.file_path ?? "", input.content ?? ""];
      break;
    default:
      parts = [];
  }
  return parts.join(" ").toLowerCase();
}

/** Append `notes` to the session's shown-list and prune the map to the
 *  MAX_TRACKED_SESSIONS most recently written sessions (insertion order —
 *  delete then reinsert the current key so it's always last/newest). */
function updateHintState(state: HintState, sessionId: string, notes: KnowledgeNote[]): HintState {
  const sessions = { ...state.sessions };
  const prior = sessions[sessionId] ?? [];
  delete sessions[sessionId];
  const keys = Object.keys(sessions);
  while (keys.length >= MAX_TRACKED_SESSIONS) {
    const oldest = keys.shift();
    if (oldest === undefined) break;
    delete sessions[oldest];
  }
  sessions[sessionId] = [...prior, ...notes.map((n) => n.name)];
  return { sessions };
}

function parseHintState(raw: unknown): HintState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { sessions: {} };
  const rawSessions = (raw as Record<string, unknown>).sessions;
  if (!rawSessions || typeof rawSessions !== "object" || Array.isArray(rawSessions)) {
    return { sessions: {} };
  }
  const sessions: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(rawSessions)) {
    if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
      return { sessions: {} };
    }
    sessions[k] = v;
  }
  return { sessions };
}

function formatMessage(notes: KnowledgeNote[]): string {
  const lines = [
    "[team-knowledge] Notes that may apply to this step:",
    ...notes.map((n) => `  - ${n.kind}: ${n.name} — ${n.hook}`),
  ];
  return lines.join("\n");
}

export async function main(io: HookIO = processIO): Promise<void> {
  const input = await io.hookInput<Payload>({
    session_id: "CLAUDE_SESSION_ID",
    tool_name: "TOOL_NAME",
  });

  const toolName = input.tool_name ?? "";
  if (toolName !== "Bash" && toolName !== "Edit" && toolName !== "Write") return;

  const index = await readKnowledgeIndex();
  if (!index || index.notes.length === 0) return;

  const haystack = buildHaystack(toolName, input.tool_input ?? {});
  if (!haystack.trim()) return;

  const sessionId = isSafeSessionId(input.session_id) ? input.session_id : "unknown";

  const state = await readState<unknown>(HINT_STATE_FILE, { sessions: {} });
  const safeState: HintState = parseHintState(state);
  const shown = new Set(safeState.sessions[sessionId] ?? []);

  const cwd = input.cwd ?? process.cwd();
  const matched = rankNotes(
    index.notes,
    haystack,
    shown,
    repoNamesResolver(cwd),
    followsNullaResolver(cwd),
  );
  if (matched.length === 0) return;

  io.context("PreToolUse", formatMessage(matched));

  // Read-modify-write without a lock: two hooks racing on the same session can
  // both miss the other's write, and a note then surfaces twice. Accepted: the
  // cost is one duplicate advisory line, and a lock would add a blocking wait
  // to every Bash/Edit call.
  const next = updateHintState(safeState, sessionId, matched);
  await writeState(HINT_STATE_FILE, next).catch(() => {});
}

if (import.meta.main) await runHook(main);
