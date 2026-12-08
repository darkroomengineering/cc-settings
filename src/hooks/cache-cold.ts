#!/usr/bin/env bun
// Warns the user when the prompt cache has expired and the context is large,
// so the next message re-sends it uncached. Shown to the user only
// (systemMessage). Never blocks. Fail-open.
//
// UserPromptSubmit (via dispatch.ts): the payload has no cache state;
// src/lib/cache-cold.ts derives it from the transcript tail. Once per cold gap
// without state: the warned message writes the cache again, so the next prompt
// finds a fresh assistant entry and is silent.
//
// SessionStart on resume or fork (standalone): Claude Code sends its own
// staleness and cost estimate, so the user sees the cost before choosing to
// continue or /clear. A marker file then silences the first prompt's warning,
// which would repeat the same gap.

import { rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pruneStaleFiles } from "../lib/artifact-store.ts";
import {
  coldResend,
  coldResendMessage,
  readLastUsage,
  resumeColdMessage,
} from "../lib/cache-cold.ts";
import {
  type HookIO,
  isPlainObject,
  processIO,
  readState,
  runHook,
  withStateLock,
  writeState,
} from "../lib/hook-runtime.ts";
import { claudePath, sha256 } from "../lib/platform.ts";

const MARKER_PREFIX = "cache-cold-resume-";
// The prompt dispatcher has about 2.6s in total; bookkeeping must not eat it.
const BOOKKEEPING_LOCK_WAIT_MS = 500;
const NO_WARNING = { kind: "none" } as const;
type ResumeWarning = typeof NO_WARNING | { kind: "warned"; gap: string };
type WarningEvent = { kind: "resume" | "prompt"; gap: string | null };

function transitionResumeWarning(state: ResumeWarning, event: WarningEvent) {
  const next: ResumeWarning =
    event.kind === "resume" && event.gap ? { kind: "warned", gap: event.gap } : NO_WARNING;
  return {
    next,
    suppress: event.kind === "prompt" && state.kind === "warned" && state.gap === event.gap,
  };
}

async function updateWarning(sessionId: string, event: WarningEvent): Promise<boolean> {
  const dir = claudePath("tmp");
  const name = `${MARKER_PREFIX}${sha256(sessionId)}.flag`;
  const path = join(dir, name);
  if ((event.kind === "prompt" || !event.gap) && !(await Bun.file(path).exists())) return false;
  return withStateLock(
    "cache-cold-warnings",
    async () => {
      const raw = await readState<unknown>(name, null, dir);
      const current: ResumeWarning =
        isPlainObject(raw) && raw.kind === "warned" && typeof raw.gap === "string"
          ? { kind: "warned", gap: raw.gap }
          : NO_WARNING;
      const { next, suppress } = transitionResumeWarning(current, event);
      if (next.kind === "warned") {
        await writeState(name, next, dir);
        const stale = await pruneStaleFiles(dir, new RegExp(`^${MARKER_PREFIX}`), 7);
        await Promise.all(stale.map((file) => unlink(file).catch(() => {})));
      } else {
        await rm(path, { force: true });
      }
      return suppress;
    },
    dir,
    BOOKKEEPING_LOCK_WAIT_MS,
  );
}

export async function main(io: HookIO = processIO, now: number = Date.now()): Promise<void> {
  // Also drains stdin when run alone (see quota-steer.ts).
  const input = await io.hookInput<{
    hook_event_name: string;
    source: string;
    session_id: string;
    prompt: string;
    transcript_path: string;
    prompt_cache_likely_expired: unknown;
    context_tokens: unknown;
    seconds_since_last_response: unknown;
    estimated_cache_write_usd: unknown;
  }>({ prompt: "PROMPT" });
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  const { prompt, transcript_path: transcript } = input;

  const resume = input.hook_event_name === "SessionStart";
  if (resume && input.source !== "resume" && input.source !== "fork") return;
  // Hooks fire before a slash command expands: /clear and /handoff, the
  // commands the warning points at, must not trigger it.
  if (!resume && typeof prompt === "string" && prompt.trimStart().startsWith("/")) return;

  const message = resume ? resumeColdMessage(input) : null;
  const last =
    (!resume || (message && sessionId)) && typeof transcript === "string" && transcript
      ? await readLastUsage(transcript)
      : null;
  const gap = last && sha256(JSON.stringify([transcript, last.ts]));
  if (sessionId) {
    const event: WarningEvent = { kind: resume ? "resume" : "prompt", gap };
    if (await updateWarning(sessionId, event).catch(() => false)) return;
  }
  if (resume) {
    if (message) io.notice(message);
    return;
  }
  const cold = last && coldResend(last, now);
  if (cold) io.notice(coldResendMessage(cold));
}

if (import.meta.main) await runHook(main);
