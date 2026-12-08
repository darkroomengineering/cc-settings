#!/usr/bin/env bun
// Hook dispatcher: one process runs every synchronous handler of an event.
// config/40-hooks.json wires `dispatch.ts <Event>` once per event instead of one
// `bun` process per handler, so a Bash call starts one PreToolUse process, not
// one per hook.
//
// Each handler exports `main(io: HookIO)` (lib/hook-runtime.ts) and still runs
// as its own script (`if (import.meta.main)`) for tests, hook-bench and Codex.
// Here a handler gets a captureIO over the payload read once from stdin, so
// nothing is printed or exited from inside a handler; the dispatcher combines
// what they collected into the single response the event expects:
//
//   block      first handler to block wins; stdout `{"decision":"block","reason":…}`
//              and exit 2, byte for byte what that handler prints when run alone
//   ask        no block, some handler asked: one hookSpecificOutput envelope with
//              permissionDecision "ask", the reasons joined by newlines, and the
//              joined additionalContext when there is any; exit 0
//   context    every handler's additionalContext joined by newlines, in one
//              hookSpecificOutput envelope on stdout, exit 0
//   notice     no block: every handler's user notice joined by newlines as the
//              top-level systemMessage, beside any envelope; exit 0
//
// Failure policy:
//   - A handler marked failClosed (safety-net) that throws, times out or fails
//     to load blocks, as a crashed safety-net process does when run alone.
//   - Any other handler that fails is skipped; the error goes to stderr and the
//     rest still run.
//   - A failClosed handler is first in its list, gets no inner timeout, and
//     ends the run when it blocks, so advisory handlers never delay or lose its
//     verdict; the entry timeout (with `onFailure: "block"` on the Bash
//     PreToolUse entry) covers it exactly as it did alone.
//   - Every other handler gets the timeout it had as its own entry, capped by
//     what is left of the event's entry timeout (the max of its members').
//
// Handlers marked `async: true` in the config (post-edit-tsc, log-bash,
// codex-verify) and the ones gated by an `if` filter (check-docs-before-install)
// stay separate entries, as do SessionStart's verify-hooks (the integrity check
// must run before dependency-backed code loads) and session-start (plain-stdout
// script with top-level side effects).

import { writeSync } from "node:fs";
import { captureIO, HookBlocked, type HookIO, parseHookInput } from "../lib/hook-runtime.ts";
import {
  type DispatchEvent,
  HANDLER_META,
  type HandlerMeta,
  type HandlerName,
} from "./dispatch-handlers.ts";

/** Claude Code matchers are regexes tested against the whole tool name. */
function matchesTool(matcher: string | null, tool: string): boolean {
  if (matcher === null || matcher === "" || matcher === "*") return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}

export type { DispatchEvent } from "./dispatch-handlers.ts";

export interface Handler extends HandlerMeta {
  load(safetyNetAllow?: string): Promise<{ main(io: HookIO): Promise<void> }>;
}

// Keyed by every name in HANDLER_META: a handler missing here, or a loader
// with no metadata, fails the typecheck.
const LOADERS: Record<HandlerName, Handler["load"]> = {
  "cache-cold": () => import("./cache-cold.ts"),
  "delegation-detector": () => import("./delegation-detector.ts"),
  "quota-steer": () => import("./quota-steer.ts"),
  "escalate-model": () => import("./escalate-model.ts"),
  "safety-net": async (allow) => {
    const { main } = await import("./safety-net.ts");
    return { main: (io) => main(io, allow) };
  },
  "freeze-guard": () => import("./freeze-guard.ts"),
  "test-protect": () => import("./test-protect.ts"),
  "spawn-cap": () => import("./spawn-cap.ts"),
  "visual-proof": () => import("./visual-proof.ts"),
  "config-guard": () => import("./config-guard.ts"),
  "linear-gate": () => import("./linear-gate.ts"),
  "sync-reminder": () => import("./sync-reminder.ts"),
  "pre-edit-validate": () => import("./pre-edit-validate.ts"),
  "knowledge-hint": () => import("./knowledge-hint.ts"),
  "session-worktrees": () => import("./session-worktrees.ts"),
  "post-edit": () => import("../scripts/post-edit.ts"),
  "tool-cadence": () => import("./tool-cadence.ts"),
  "promote-memory": () => import("./promote-memory.ts"),
  "escalate-acted": () => import("./escalate-acted.ts"),
};

const withLoaders = (metas: readonly (HandlerMeta & { name: HandlerName })[]): Handler[] =>
  metas.map((meta) => ({ ...meta, load: LOADERS[meta.name] }));

/** Handlers per event in the order the config ran them (see HANDLER_META). */
export const HANDLERS: Record<DispatchEvent, Handler[]> = {
  UserPromptSubmit: withLoaders(HANDLER_META.UserPromptSubmit),
  PreToolUse: withLoaders(HANDLER_META.PreToolUse),
  PostToolUse: withLoaders(HANDLER_META.PostToolUse),
};

/** Timeout of the event's config entry: the max of its handlers', undefined
 *  when any handler has none (the entry then takes Claude Code's default). */
export function entryTimeoutS(handlers: readonly Handler[]): number | undefined {
  if (handlers.some((h) => h.timeoutS === undefined)) return undefined;
  return Math.max(...handlers.map((h) => h.timeoutS ?? 0));
}

// Left of the entry timeout for Bun startup, output and exit.
const ENTRY_MARGIN_MS = 400;

export interface DispatchResult {
  block?: { handler: string; reason: string };
  context: string[];
  asks: string[];
  /** Shown to the user as systemMessage; the model never sees them. */
  notices: string[];
  /** One stderr line per skipped or failed handler. */
  errors: string[];
}

function detail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function within(work: Promise<void>, ms: number): Promise<void> {
  // The handler cannot be cancelled; once it loses the race its late rejection
  // must not surface as an unhandled one.
  work.catch(() => {});
  if (!Number.isFinite(ms)) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run the handlers that match the payload's tool, in order, and combine them. */
export async function runHandlers(
  raw: string,
  handlers: readonly Handler[],
  entryTimeout: number | undefined = entryTimeoutS(handlers),
  safetyNetAllow?: string,
): Promise<DispatchResult> {
  const startedAt = Date.now();
  const deadlineAt =
    entryTimeout === undefined ? Infinity : startedAt + entryTimeout * 1000 - ENTRY_MARGIN_MS;
  const { tool_name: toolName = "" } = parseHookInput<{ tool_name: string }>(raw, {
    tool_name: "TOOL_NAME",
  });
  const result: DispatchResult = { context: [], asks: [], notices: [], errors: [] };

  for (const handler of handlers) {
    if (!matchesTool(handler.matcher ?? null, toolName)) continue;
    const io = captureIO(raw);
    try {
      const limitMs = handler.failClosed
        ? Infinity
        : Math.min((handler.timeoutS ?? Infinity) * 1000, deadlineAt - Date.now());
      if (limitMs <= 0) {
        result.errors.push(`[dispatch] ${handler.name}: skipped, no time left`);
        continue;
      }
      const { main } = await handler.load(
        handler.name === "safety-net" ? safetyNetAllow : undefined,
      );
      await within(main(io), limitMs);
      result.context.push(...io.contexts);
      result.asks.push(...io.asks);
      result.notices.push(...io.notices);
    } catch (err) {
      // Keep guidance emitted before the failure (quota-steer and
      // escalate-model emit before writing state); drop anything emitted later.
      io.close();
      result.context.push(...io.contexts);
      result.asks.push(...io.asks);
      result.notices.push(...io.notices);
      if (err instanceof HookBlocked) {
        result.block ??= { handler: handler.name, reason: err.reason };
      } else if (handler.failClosed) {
        const message = `[${handler.failClosed}] internal error, failing closed: ${detail(err)}`;
        result.errors.push(message);
        result.block ??= { handler: handler.name, reason: message };
      } else {
        result.errors.push(`[dispatch] ${handler.name}: skipped, ${detail(err)}`);
      }
      // A failClosed handler only gets here by blocking. Answer at once: the
      // handlers after it are advisory and must not delay the verdict.
      if (handler.failClosed) break;
    }
  }
  return result;
}

function isDispatchEvent(value: string | undefined): value is DispatchEvent {
  return value !== undefined && Object.hasOwn(HANDLERS, value);
}

/** The single response for the event: stdout (empty for a silent allow) and exit code. */
export function respond(
  event: DispatchEvent,
  result: DispatchResult,
): { stdout: string; exit: 0 | 2 } {
  if (result.block) {
    return {
      stdout: `${JSON.stringify({ decision: "block", reason: result.block.reason })}\n`,
      exit: 2,
    };
  }
  const out: Record<string, unknown> = {};
  if (result.notices.length > 0) out.systemMessage = result.notices.join("\n");
  if (result.asks.length > 0 || result.context.length > 0) {
    out.hookSpecificOutput = {
      hookEventName: event,
      ...(result.asks.length > 0 && {
        permissionDecision: "ask",
        permissionDecisionReason: result.asks.join("\n"),
      }),
      ...(result.context.length > 0 && { additionalContext: result.context.join("\n") }),
    };
  }
  if (Object.keys(out).length === 0) return { stdout: "", exit: 0 };
  return { stdout: `${JSON.stringify(out)}\n`, exit: 0 };
}

async function main(): Promise<void> {
  const event = process.argv[2];
  if (!isDispatchEvent(event)) {
    throw new Error(`usage: dispatch.ts ${Object.keys(HANDLERS).join("|")}`);
  }
  const allow = process.argv[3]?.startsWith("--safety-net-allow=")
    ? process.argv[3].slice("--safety-net-allow=".length)
    : undefined;
  const result = await runHandlers(await Bun.stdin.text(), HANDLERS[event], undefined, allow);
  for (const line of result.errors) writeSync(2, `${line}\n`);
  const { stdout, exit } = respond(event, result);
  if (stdout) writeSync(1, stdout);
  // Exit explicitly: a handler that timed out may still be running.
  process.exit(exit);
}

if (import.meta.main) {
  await main().catch((err) => {
    writeSync(2, `[dispatch] ${detail(err)}\n`);
    process.exit(1);
  });
}
