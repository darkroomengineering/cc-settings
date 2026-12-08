#!/usr/bin/env bun
// SessionStart hook: cheap Codex availability detection for the statusline badge.
// Runs `codex login status` (no model call), reconciles with the cached verdict,
// and persists to ~/.claude/tmp/codex-verdict.json. Silent on success and error —
// the badge is the surface. When the bridge is available, also tells the
// session that it can use Codex for execution, advice, or review.
// Fail-open: never blocks session start.

import { refreshCodexVerdict } from "../lib/codex.ts";
import { emitAdditionalContext, runHook } from "../lib/hook-runtime.ts";

await runHook(async () => {
  const verdict = await refreshCodexVerdict();
  if (verdict.state === "available") {
    emitAdditionalContext(
      "SessionStart",
      "[codex:batched] Codex bridge is available. Batch independent mechanical work in `codex-run.ts exec` when helpful. For advice and review, follow AGENTS.md's Code Review Rules and base provider selection on the model that authored the work.",
    );
  }
});
