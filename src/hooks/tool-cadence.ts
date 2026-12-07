#!/usr/bin/env bun
// PostToolUse hook — review-queue backpressure. Counts reviewable Agent
// spawns, nudges at CC_MAX_UNREVIEWED, drains on successful commit/push,
// reconciles when HEAD moves, and flags a deep queue committed too fast.
// runHook keeps failures silent so they never break a tool call.

import { runGit } from "../lib/git.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";
import {
  type BashResult,
  buildNudge,
  buildSurrenderNudge,
  commitSucceeded,
  isCognitiveSurrender,
  isGitCommit,
  isGitPush,
  isReviewableAgent,
  maxUnreviewed,
  minReviewSeconds,
  movesHead,
  pushSucceeded,
  updateReviewQueue,
} from "../lib/review-queue.ts";

type Payload = {
  tool_name: string;
  tool_input: {
    command?: string;
    subagent_type?: string;
  };
  tool_response: BashResult;
  cwd?: string;
};

/** Current HEAD SHA in `cwd`, or undefined if git can't be read (fail-soft). */
async function currentHead(cwd: string): Promise<string | undefined> {
  const out = (await runGit(["rev-parse", "HEAD"], { cwd })).trim();
  return out || undefined;
}

async function reviewQueueBranch(
  io: HookIO,
  payload: Partial<Payload>,
  toolName: string,
): Promise<void> {
  if (toolName === "Bash") {
    const command = payload.tool_input?.command ?? "";
    if (!command) return;
    const cwd = payload.cwd ?? process.cwd();

    // Drain: a SUCCESSFUL commit closes the loop. A failed commit (nothing to
    // commit, a rejecting pre-commit hook, a blocked merge) must not reset the
    // queue. The cognitive-surrender check uses the pre-reset state.
    if (isGitCommit(command) && commitSucceeded(payload.tool_response)) {
      const { before: state } = await updateReviewQueue(async () => ({
        kind: "drain",
        head: await currentHead(cwd),
      }));
      const now = Date.now();
      if (
        state.kind === "pending" &&
        isCognitiveSurrender(state, now, maxUnreviewed(), minReviewSeconds() * 1000)
      ) {
        const dwellSeconds = Math.round((now - state.firstSpawnAt) / 1000);
        io.context("PostToolUse", buildSurrenderNudge(state.awaiting, dwellSeconds));
      }
      return;
    }

    // Drain: a successful push sent the work off for review/CI — a clean
    // "I'm done with this batch" boundary.
    if (isGitPush(command) && pushSucceeded(payload.tool_response)) {
      await updateReviewQueue(async () => ({ kind: "drain", head: await currentHead(cwd) }));
      return;
    }

    // Reconcile: pull/merge/rebase/reset/checkout/switch can advance HEAD past
    // our baseline without a Claude commit (ff-pull, pulled-down PR merge).
    // Draining only happens when HEAD actually changed (see onHeadObserved).
    if (movesHead(command)) {
      await updateReviewQueue(async () => ({ kind: "observe-head", head: await currentHead(cwd) }));
      return;
    }

    return;
  }

  // Producer: every agent spawned is one more unit awaiting review — except
  // read-only agents (explore, Plan, …) that leave no diff to commit.
  if (toolName !== "Agent") return;
  if (!isReviewableAgent(payload.tool_input?.subagent_type)) return;

  const max = maxUnreviewed();
  const { before, after } = await updateReviewQueue(() => ({
    kind: "spawn",
    now: Date.now(),
    max,
  }));
  if (
    after.kind === "pending" &&
    after.firedAt !== undefined &&
    (before.kind === "empty" || after.firedAt !== before.firedAt)
  ) {
    io.context("PostToolUse", buildNudge(after.awaiting, max));
  }
}

export async function main(io: HookIO = processIO): Promise<void> {
  const payload = await io.hookInput<Payload>({ tool_name: "TOOL_NAME" });
  await reviewQueueBranch(io, payload, payload.tool_name ?? "");
}

if (import.meta.main) await runHook(main);
