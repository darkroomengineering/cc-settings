---
name: codex
argument-hint: "[exec|review|ask] [task]"
description: Claude-to-Codex bridge to delegate bulk mechanical work, get an independent cross-model diff review, or ask a read-only question. Triggers only when the user names Codex, as in "use codex", "have codex review", "cross-check with codex", "ask codex".
context: main
---

# Codex Bridge

## Standalone Codex

Follow the [shared Codex bridge rules](../README.md#standalone-codex) and do the requested task with native tools.
In standalone Codex, skip every bridge command below and keep work in the current CLI session.
Do not recursively launch the Codex CLI from inside Codex.
When the user asks for independent advice or review, use the
[independent review route](../../AGENTS.md#code-review-rules).

Everything below is the Claude-only bridge workflow.

## Claude-only bridge

Invoke the OpenAI Codex CLI from inside a Claude session. Three subcommands map to three distinct use cases.

All subcommands are called via:

```bash
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" <subcommand> [args]
```

---

## Subcommands

### exec -- delegate mechanical or bulk work

```bash
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" exec "the full task description"
```

Runs Codex in a `workspace-write` sandbox. Use this when a task is:

- Mechanical (repetitive edits, file scaffolding, boilerplate generation)
- Bulk (touching many files at once where Claude's serial context would be slow)
- Parallelizable with Claude's own work (start Codex on one half while Claude handles the other)

**Quota routing**: Codex is metered by messages per ~5-hour window, not by tokens. Hand it one big complete task, not a sequence of small steps. A single `exec` call for a whole feature costs the same quota as one `exec` call for a single file.

**Write the task as an outcome, not a recipe.** The script wraps every `exec` task in a completion contract (run the repo's local checks, fix what the change broke, do not stop after a first implementation, leave changes uncommitted, report what was verified). Codex returns that report as JSON, and the script prints `ready: yes|no` after checking it against the working tree; read that line before reviewing the diff. Pass `--expected <minutes>` to have a silent worker killed and reported as stalled at 3x that. GPT-6 Astra stops early when done is undefined and over-follows step lists, so the task itself must say:

- the end state that means done (which behavior holds, which files or surfaces are covered);
- where to stop exploring, if the task is open-ended;
- any decision Codex must bring back instead of making (leave everything else to its judgment).

Do not add "ask before X" language for reversible in-scope work; the sandbox already bounds the blast radius, and Astra reads such language as a reason to stop.

After `exec` returns, ALWAYS review Codex's diff before trusting it:

```bash
git diff
```

Then run the proof gate:

```bash
bun run proof
```

### review -- independent cross-model diff review

```bash
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review
```

Runs in a `read-only` sandbox. The prompt names the diff under review and the review contract (behavior and risk only, findings by HIGH / MEDIUM / LOW with file, line range, and fix). Codex decides how to inspect the repository.

Use this for an explicitly requested Codex review when Codex did not author the patch. For automatic provider selection and fallback use the [independent review route](../../AGENTS.md#code-review-rules).

**Scope presets** — mirrors Codex's own `/review` presets (base-branch / uncommitted / commit / custom). Default with no flags is the uncommitted working-tree diff. Flags are mutually exclusive:

```bash
# Default: review the current uncommitted diff (git diff + git diff --cached)
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review

# Only the staged diff
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review --staged

# Diff against a base branch (merge-base...HEAD)
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review --base main

# A single commit
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review --commit abc1234
```

Codex's fourth preset ("custom instructions") is covered by `ask` above rather than a review flag.

**Model routing**: no model is pinned. Every subcommand runs on Codex's own configured default, so a newer Codex CLI brings newer models. Pin one per call with `--model <id>` before the task text, or per session with `CODEX_EXEC_MODEL`, `CODEX_REVIEW_MODEL`, `CODEX_ASK_MODEL`.

```bash
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review --model <id> --base main
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" exec --model <id> "..."
```

### ask -- read-only second opinion

```bash
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" ask "your question here"
```

Runs in a `read-only` sandbox. Use for quick factual questions, architecture opinions, or anything where you want a fast external perspective without making any changes.

---

## Quota and cost guidance

- Use `ask` for a decision that benefits from an outside opinion and `review` on a finished diff. The quota guidance above applies to `exec`.
- If Codex is unavailable for an explicit review or advice request, report it. When provider choice was delegated to you, use the shared route's fallback. For unavailable `exec`, continue the implementation on the current host.
- The `quota-steer` and `codex-verify` hooks provide availability and quota signals for bulk work. Choose a provider for advice and review by the model family that produced the decision or change.

---

## Availability states

The script handles all availability states gracefully. On failure it prints guidance to stderr and exits 1. Possible states:

- `not-installed` -- install Codex CLI and run `codex login`
- `unauthenticated` -- run `codex login`
- `no-access` -- plan entitlement issue; try `codex logout && codex login`
- `rate-limited` -- usage window exhausted; retry after the ~5-hour reset
- `unknown` -- one-off error; safe to retry
