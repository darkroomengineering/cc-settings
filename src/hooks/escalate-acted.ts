#!/usr/bin/env bun
// PostToolUse hook, matched on Agent only — the "acted" half of the
// fired-vs-acted telemetry pair for BOTH advisories that currently emit one:
// the model-escalation advisory (escalate-model.ts) and the delegation
// advisory (delegation-detector.ts). "Fired" measures that an advisory
// spoke; this measures whether it was ever followed by a subagent spawn. The
// Slack-thread thesis this whole feature responds to is "advisories get
// ignored" — the resulting act-rate decides whether a harder escalation is
// ever built.
//
// Wired in config/40-hooks.json with a
// `matcher: "Agent"` PostToolUse entry — never unmatched, since an unmatched
// PostToolUse hook runs on every tool call.
//
// The two advisories' pending markers are independent: one Agent call can
// legitimately satisfy BOTH at once (e.g. the call is both a delegation and
// the escalation response), so each is checked and recorded on its own,
// never short-circuiting the other.
//
// Cheap-common path: no pending marker → return immediately. The
// overwhelming majority of Agent calls have no fired advisory to correlate
// against, so that path does no IO beyond the state reads.

import { recordAdvisoryActed } from "../lib/escalate-telemetry.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";
import { isSafeSessionId } from "../lib/session-ledger.ts";

type Payload = {
  tool_name: string;
  tool_input?: { model?: string };
  session_id: string;
};

export async function main(io: HookIO = processIO): Promise<void> {
  const input = await io.hookInput<Payload>({
    tool_name: "TOOL_NAME",
    session_id: "CLAUDE_SESSION_ID",
  });
  if (input.tool_name !== "Agent") return;

  const sessionId = isSafeSessionId(input.session_id) ? input.session_id : "unknown";
  // Extract the model override from the Agent tool's own input, if the
  // payload carries one — never guessed when absent. Only the escalate event
  // records a model; the delegation event has no such field.
  const model = typeof input.tool_input?.model === "string" ? input.tool_input.model : null;
  const now = Date.now();

  await recordAdvisoryActed("escalate", sessionId, model, now);
  await recordAdvisoryActed("delegation", sessionId, model, now);
}

if (import.meta.main) await runHook(main);
