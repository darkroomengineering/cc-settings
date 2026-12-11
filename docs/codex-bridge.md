# Codex Bridge

Use the OpenAI Codex CLI for batched implementation from Claude Code. For read-only advice and review, cc-settings routes to an available model family that did not author the work.

This doc covers the runtime pairing. To install the Darkroom standards and skills into Codex itself, see [codex.md](./codex.md).

---

## Architecture

```
src/lib/codex.ts              Core bridge logic (detection, execution, caching, model routing)
  └─ src/scripts/codex-run.ts CLI entry point — subcommands: exec / review / ask
                               Also exposed as the /codex skill
  └─ src/hooks/codex-verify.ts SessionStart hook that probes Codex availability
                               and feeds the statusline badge
  └─ agents/codex-verifier.md  Explicit Codex review from Claude

src/lib/claude-bridge.ts        The reverse direction: standalone Codex calling headless Claude
  └─ src/scripts/claude-run.ts  CLI entry point — subcommands: review / ask (no exec)
  └─ codex/agents/claude-verifier.md  Codex-only agent that relays a Claude review

src/scripts/independent-review.ts  Shared advice and review routing across Codex, Claude,
                                    and Gemini through Antigravity
```

---

## Detection Ladder

Availability is probed in three levels, cheapest first:

| Level | Check | Cost |
|-------|-------|------|
| L0 | `codex` on PATH | Free — OS lookup |
| L1 | `codex login status` | Free — local credential check, no model call |
| L2 | First real `codex exec` | One API call — entitlement and quota only knowable here |

There is no endpoint that tells you whether an account has Codex access. Entitlement and quota are only surfaced by attempting a call. L2 failures are classified and cached (see States below).

---

## States and Statusline Badge

| State | Badge | Behavior |
|-------|-------|----------|
| available | `codex ✓` | Bridge fully operational |
| unauthenticated | `codex auth?` | L1 failed — run `codex login` |
| no-access | `codex auth?` | L2 failed with entitlement error — sticky, re-checked daily |
| rate-limited | `codex ⏳` | L2 failed with quota error — transient, clears in ~5h |
| not-installed | *(hidden)* | L0 failed — badge suppressed entirely |
| unknown | *(hidden)* | One-off error — badge suppressed; safe to retry |

Note: `unauthenticated` and `no-access` share the `codex auth?` badge — both are resolved by re-authenticating, and the statusline keeps the surface minimal. The precise state (and remediation) is in the `/codex` preflight message and the verdict cache.

**Known gotcha**: Codex's "Quota exceeded / usage limit" error is sometimes actually an auth/workspace mismatch, not a real quota exhaustion. If the rate-limited badge appears unexpectedly, try:

```bash
codex logout && codex login
```

---

## Quota Routing

This is the core reason to use the bridge. Claude and Codex meter differently:

| Pool | Meter | Capacity |
|------|-------|----------|
| Opus | Wall-time / weekly | Scarce — ~22–52h/wk on Max 5x; auto-downshifts to Sonnet when exhausted |
| Sonnet | Per-turn subagent budget | Roomy — `CLAUDE_CODE_SUBAGENT_MODEL` is already `sonnet` |
| Codex (Pro-class) | Messages per 5h window | Roomy — resets every 5h |

**Routing convention** (not config — there is no `/loop` model key; routing is per-invocation):

- **Opus** — planning, synthesis, gates only. The single scarce pool does the thinking.
- **Sonnet** — `/loop` bodies and read-only fan-out subagents. The default subagent model, with near-Opus quality on coding/agentic work. `implementer` runs on Sonnet; `tester` and `deslopper` use `model: inherit` and follow the session model.
- **Codex** — bulk execution, batched into as few large calls as possible.

Two roomy pools (Sonnet + Codex) carry volume. The one scarce pool (Opus) directs traffic.

---

## Automated quota steering

The routing convention above is enforced automatically, not just documented:

- **Availability and quota.** The `codex-verify.ts` session hook reports the bridge when it is available. The statusline writes `~/.claude/tmp/rate-limits.json` on every refresh with an `updated_at` timestamp. The `quota-steer.ts` prompt hook ignores that cache once it is older than 10 minutes.
- **Bands.** `quota-steer.ts` computes normal / elevated / critical / exhausted from the cache — 60%/85%/95% for the five-hour window, 65%/85%/95% for the weekly window — reads the cached Codex verdict, and injects `additionalContext` escalating urgency toward Codex when it's available.
- **Critical** (≥85%) re-reminds every 30 minutes rather than every turn.
- **Exhausted** (≥95% of either window — the hard limit is imminent) re-injects on every prompt: bridge up → route ALL executable work to `codex exec`, keep Claude turns orchestration-only, tell the user work is being funneled to Codex until the window resets; bridge down → tell the user to pause until reset or drop to `/model claude-sonnet-5-5`.
- **Statusline** mirrors this with a red `→codex` badge on the ⚡ chip.
- **Advisory, fails open.** Hooks cannot switch the session model or rewrite tool calls, so the directive is text the model complies with — true 100% exhaustion still ends the session (Codex funneling only works while Claude can still orchestrate). Like all hooks here, both fail open: a missing or stale cache, or an unavailable bridge, is silently skipped rather than blocking the prompt.

---

## Usage

### Independent advice and review

Pick the author family according to the [Code Review Rules](../AGENTS.md#code-review-rules). Add `--exclude <family>` for each other model family that materially contributed. The shared route tries the eligible providers in order and reports the actual provider. An explicit `--provider` names the only provider to try.

```bash
# Claude-authored patch. Codex is preferred.
DR_REVIEW_RUNTIME="$HOME/.claude/src"
bun --no-env-file --config="$DR_REVIEW_RUNTIME/bunfig.toml" \
  "$DR_REVIEW_RUNTIME/scripts/independent-review.ts" review --author claude --staged

# Codex-authored branch. Gemini is preferred.
DR_REVIEW_RUNTIME="${CODEX_HOME:-$HOME/.codex}/darkroom/source/src"
bun --no-env-file --config="$DR_REVIEW_RUNTIME/bunfig.toml" \
  "$DR_REVIEW_RUNTIME/scripts/independent-review.ts" review --author codex --base main

# Codex decision. Claude is preferred.
bun --no-env-file --config="$DR_REVIEW_RUNTIME/bunfig.toml" \
  "$DR_REVIEW_RUNTIME/scripts/independent-review.ts" ask --author codex -- 'Which failure modes does this retry policy miss?'
```

Use headless providers you have installed and authenticated. The Gemini route pins a Gemini model in `agy` and supplies the selected tracked diff or question to a tool-free agent. `AGY_REVIEW_MODEL` selects another Gemini model slug. Follow the repository's provider access rules.

Run one independent pass on the complete patch being landed. For a direct push, review the commits going out against the destination ref when risk, a user request, or repository rules warrant it. Reuse a review that covers the same patch and refresh it after material changes. If no eligible provider succeeds, report the gap and continue with the applicable repository gates.

### `/codex` skill subcommands

```bash
# Execute a task via Codex
/codex exec "refactor all API handlers to use the new response format"

# Cross-model review of the current diff (default: uncommitted working-tree diff)
/codex review

# Review scope presets (mutually exclusive) — mirrors Codex's own /review presets
/codex review --staged           # only the staged diff (git diff --cached)
/codex review --base main        # diff against a base branch (merge-base...HEAD)
/codex review --commit abc1234   # a single commit

# Ask Codex a question without executing
/codex ask "what are the edge cases in this auth flow?"
```

### Model routing on the Codex side

The bridge passes no model to `codex` by default, so each call runs on the model Codex itself is configured to use (`config.toml`, or the installed CLI's default). A newer model arrives with a Codex CLI upgrade and needs no change here. Pin a model only when a call needs one. Resolution order is flag, then env, then Codex's default:

| Subcommand | Env override | Flag |
|---|---|---|
| `exec` | `CODEX_EXEC_MODEL` | `--model <id>` |
| `review` | `CODEX_REVIEW_MODEL` | `--model <id>` |
| `ask` | `CODEX_ASK_MODEL` | `--model <id>` |

```bash
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" exec --model <id> "..."
bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/codex-run.ts" review --model <id> --base main
```

`/codex` is a Claude Code skill, not a shell command, so it cannot take an inline env-var prefix; export the variable before launching Claude Code, or pass `--model` in the skill arguments.

The native Codex agents the installer writes carry no `model` line either, so they run on the session's model. See [agent-models.md](./agent-models.md#codex-tiers).

### What the script adds to a task

`exec` wraps the task text in a completion contract before it reaches Codex. The contract defines done as "the stated outcome holds and the repository's local checks pass for the touched files", tells Codex to run those checks, inspect, and fix without pausing for approval, forbids stopping after a first implementation to ask for review, keeps the work inside the task's scope, and asks for an uncommitted diff plus a verification report. Codex returns that report as JSON (status, branch, commit, files_changed, verify_cmd, verify_result, blockers), enforced with `--output-schema`, and `exec` prints `ready: yes|no` after checking the claim against the working tree: ready means completed, verification passed, and the listed files are the ones actually changed. `--expected <minutes>` sets the timeout to 3x that and reports a silent kill as stalled; the 15-minute ceiling still applies, so it takes effect up to `--expected 5`. `review` states the diff under review and the review contract and leaves the inspection method to the model. `ask` sends the question verbatim.

In Codex 0.174.0, fresh `codex exec` chats honor your configured approval policy and reviewer. Codex warns when the policy requires a human reviewer and declines requests that need interactive approval. The bridge starts a fresh call with an explicit sandbox, including read-only access for `review` and `ask`. Direct CLI users who resume or fork a chat inherit its saved policy and reviewer.

Starting with Codex 0.176.0, approval requests go directly to the user by default.
Set `approvals_reviewer` to opt into automatic review. In the Codex app, when repeated
automatic denials end a turn, the app shows the last blocked action and reason when available.

In a directory Codex does not trust, `exec` and `review` run without that project's `.codex/config.toml` and MCP servers, even under `workspace-write` (Codex 0.169.0). `--trust` would save the directory as trusted for good, so the bridge never passes it; trust a repo once from an interactive `codex` session instead.

The contract exists because current Codex models, GPT-6 Astra among them, are thorough but stop early when completion is undefined, and treat numbered step lists and "ask first" language more literally than earlier models did. OpenAI's guidance is in [Rethinking skills and prompts for GPT-6 Astra](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra). The task text still has to name the end state and any decision Codex must bring back; see the `/codex` skill.

### `codex-verifier` agent

For an explicitly requested Codex review of a diff authored by a different family:

```
> have codex verify the changes
> cross-check with codex
```

The `codex-verifier` agent runs the Codex bridge and returns findings grouped by severity. Use the shared route when provider choice is open.

---

## The reverse bridge: Codex calling Claude

Standalone Codex (GPT-6 Astra) can get an independent opinion from a Claude model, Opus 5.5 by default, through `src/scripts/claude-run.ts`. It is review and ask only; there is no `exec`, so Claude never edits from a Codex session.

```bash
DR_REVIEW_RUNTIME="${CODEX_HOME:-$HOME/.codex}/darkroom/source/src"
bun --no-env-file --config="$DR_REVIEW_RUNTIME/bunfig.toml" \
  "$DR_REVIEW_RUNTIME/scripts/claude-run.ts" review --base main
bun --no-env-file --config="$DR_REVIEW_RUNTIME/bunfig.toml" \
  "$DR_REVIEW_RUNTIME/scripts/claude-run.ts" ask "question"
```

The script runs `claude -p` with `--permission-mode dontAsk`, a tool set of Read, Grep, Glob, and Bash, and an allowlist of `git diff`, `git show`, `git status`, and `git log`; anything else is denied silently. The prompt goes over stdin, so it can never be read as a flag. Model resolution is `--model`, then `CLAUDE_BRIDGE_MODEL`, then `claude-opus-5-5`.

The installer writes a Codex-only `claude-verifier` native agent (source: `codex/agents/claude-verifier.md`) that wraps the review subcommand, mirroring `codex-verifier` on the Claude side.

Three constraints, all enforced by the script:

- **No chaining.** It refuses when `CLAUDECODE` is set (inside a Claude session), and `codex-run.ts` refuses when `CODEX_THREAD_ID` or `CODEX_SANDBOX` is set (inside a Codex session). Neither bridge can call the other.
- **Network.** Codex sandboxes, including read-only, set `CODEX_SANDBOX_NETWORK_DISABLED=1`, and `claude -p` needs the API. The script reports this and stops. Either rerun the command with escalated permissions when Codex prompts, or set `[sandbox_workspace_write] network_access = true` in `config.toml`; cc-settings never edits that file.
- **Quota.** The call spends your Claude Max pool from a Codex session. Opus 5.5 draws from the same weekly pool as Fable, at a lower rate.

## Setup Caveat

The `codex-verify.ts` hook runs on `SessionStart`. Adding it changes the fingerprinted hooks block in `~/.claude/settings.json`. After installing the bridge, re-run the installer to refresh the fingerprint:

```bash
bash setup.sh
```

Without this step, `verify-hooks.ts` will warn about a fingerprint mismatch at the start of every session. See `SECURITY.md` for the full threat model.

---

## Related: native config import (the other direction)

This bridge is *runtime* interop — Claude calls Codex per-task. Codex also offers *config* interop in the opposite direction: **Settings → General → Import other agent setup** ([docs](https://learn.chatgpt.com/docs/import)) ingests an existing agent's `AGENTS.md`, `settings.json`, MCP servers, hooks, slash commands, and subagents, converting them to Codex-native equivalents.

Because cc-settings already treats `AGENTS.md` as the portable source of truth (installed to `~/.claude/AGENTS.md`), a teammate working standalone in Codex can import it and inherit the Darkroom standards without this bridge at all. The two are complementary:

- **Bridge** (this doc) — drive Codex *from* a Claude session for cross-model exec/review/ask.
- **Import** — mirror the cc-settings config *into* Codex so a standalone Codex session behaves like a Darkroom setup.

After importing, review tool restrictions and any MCP servers using custom auth — Codex flags these for re-authentication.
