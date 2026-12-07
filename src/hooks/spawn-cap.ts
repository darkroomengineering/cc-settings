#!/usr/bin/env bun
// Spawn Cap — PreToolUse hook. Counts requested agents in each session and
// asks the user at the 30th, then every 15th after it (45, 60, …), so a
// fan-out stuck in a loop stops for a human instead of spawning without end.
// It never blocks: Workflows and ultracode legitimately start dozens of agents.
//
// Agents started by a Workflow script do not go through the Agent tool, so
// they never reach this hook and are not counted.
//
// Agent calls sent in one message run this hook in parallel, so the count is
// not a read-modify-write: each call appends its token and batch size to the
// session log in one small O_APPEND write. Each batch owns a distinct count range.
// Fail-open: any error allows the call (the dispatcher skips a throwing handler).

import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pruneStaleFiles } from "../lib/artifact-store.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";
import { claudePath } from "../lib/platform.ts";

const FIRST_ASK = 30;
const ASK_EVERY = 15;
const STATE_PREFIX = "spawn-count-";
const STATE_MAX_AGE_DAYS = 7;
const TOKEN_RE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?: ([1-9]\d*)!)?$/;

export function shouldAsk(count: number, start = count): boolean {
  return count >= FIRST_ASK && count - ((count - FIRST_ASK) % ASK_EVERY) >= start;
}

/** Count of requested agents through this token's batch, or 0 if absent. */
export function tokenPosition(log: string, token: string): number {
  let position = 0;
  for (const line of log.split("\n")) {
    const match = TOKEN_RE.exec(line);
    if (!match) continue;
    const [, id, size = "1"] = match;
    const count = Number(size);
    if (!Number.isSafeInteger(position + count)) continue;
    position += count;
    if (id === token) return position;
  }
  return 0;
}

async function pruneStale(dir: string): Promise<void> {
  const stale = await pruneStaleFiles(dir, new RegExp(`^${STATE_PREFIX}`), STATE_MAX_AGE_DAYS);
  await Promise.all(stale.map((file) => unlink(file).catch(() => {})));
}

export async function main(io: HookIO = processIO): Promise<void> {
  const { tool_name: tool, session_id: sessionId } = await io.hookInput<{
    tool_name: string;
    session_id: string;
  }>({ tool_name: "TOOL_NAME", session_id: "CLAUDE_CODE_SESSION_ID" });
  if (tool !== "Agent" && tool !== "Task") return;
  if (typeof sessionId !== "string" || !sessionId) return;

  const dir = claudePath("tmp");
  const file = join(
    dir,
    `${STATE_PREFIX}${createHash("sha256").update(sessionId).digest("hex")}.log`,
  );
  const { count: requested } = await io.toolInput<{ count?: number }>();
  const count =
    typeof requested === "number" && Number.isSafeInteger(requested) && requested > 0
      ? requested
      : 1;
  const token = randomUUID();
  await mkdir(dir, { recursive: true });
  // The newline isolates a prior torn write, and the terminator guards the batch size.
  await appendFile(file, count === 1 ? `\n${token}` : `\n${token} ${count}!`);
  const end = tokenPosition(await readFile(file, "utf8"), token);
  if (end === count) await pruneStale(dir);

  if (shouldAsk(end, end - count + 1)) {
    io.ask(
      `[Spawn Cap] this session has started ${end} subagents. ` +
        "Approve to continue; deny if a fan-out is looping.",
    );
  }
}

if (import.meta.main) await runHook(main);
