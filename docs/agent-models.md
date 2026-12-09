# Agent Model Routing

> **Committed session model: Claude Opus 5.5 (`claude-opus-5-5`) at `medium` effort.** Opus 5.5
> costs $4/$20 per MTok with $0.20 cache reads and a 1M window at standard rates; medium is
> Claude Code's own default for it. Fable 5.2 leads it on agentic coding (FrontierSWE v2 69.9%
> vs 62.3%, FrontierCode 2.0 49.1% vs 45.5%) at twice the price ($8/$40) and counts toward the
> 50% Fable ceiling of the weekly pool on Max plans, so it is the step up for hard planning or
> stuck work (`/model claude-fable-5-2`), not the default. `/model claude-sonnet-5-5` covers
> routine turns when a week runs hot. `quota-steer` downshifts subagents at the
> 60%/65% bands. Installs with an unmodified `model` follow the default through the
> three-way merge.

Sonnet handles routine research and implementation. The main session, `maestro`, and `security-reviewer` run on `claude-opus-5-5`. The `planner` uses `claude-fable-5-2` at `xhigh`. Use `/model claude-fable-5-2` for hard planning or stuck work. `implementer` stays on `claude-sonnet-5-5` across session model changes and accepts a `model` override on the Agent call. `tester` and `deslopper` inherit the session model. All tiers get 1M context on Max plans. Independent advice and review follow the [shared routing policy](../AGENTS.md#independent-advice-and-review).

| Agent | Model | Rationale |
|-------|-------|-----------|
| `maestro` | **claude-opus-5-5** | Orchestration needs the strongest default reasoning |
| `planner` | **claude-fable-5-2** | Runs rarely and its plan steers the whole change, so the 2x price buys the most here |
| `reviewer` | **claude-sonnet-5-5** | Native Claude review. Use the shared routing policy for cross-model review. |
| `implementer` | **claude-sonnet-5-5** | Passed as often as Opus 5.5 on two delegated coding tasks at about 13% lower cost per run (OSS-302); pass `model:` on the Agent call for a task that needs more |
| `security-reviewer` | **claude-opus-5-5** | Analysis feeding the session's decision |
| `tester` | **inherit** | Writes and edits test files, so it follows the session model |
| `browser` | **inherit** | Reads untrusted page text; a stronger model resists injected instructions and misread figures |
| `explore` | **claude-sonnet-5-5** | The highest-volume agent — routine investigation is Sonnet-fine; bump per-invocation to Opus for genuinely hard blast-radius/architecture work |
| `deslopper` | **inherit** | Edits code; deletions are tool-grounded (tldr call graph) and guard-railed (no rm/commit/push, conservative auto-fix) |
| `codex-verifier` | **claude-sonnet-5-5** | Relays a Codex CLI review when Codex is explicitly selected. |
| `linear` | **claude-sonnet-5-5** | Ticket bookkeeping through the Linear MCP; mechanical, and it runs at every milestone of every unit of work |

The fan-out tier is Claude Sonnet 5.5 (`claude-sonnet-5-5`, $2/$10 per MTok, half Opus 5.5). It roughly matches Opus 5.5 on agentic coding (Terminal-Bench 4.0 70.6% vs 66.4%, CursorBench 4.0 55.5% vs 57.8%) but trails it on code review (FrontierCode 1.1 46.2% vs 54.4%), which is why the split holds: `explore`, `reviewer`, and `codex-verifier` stay on Sonnet for read-only fan-out and consult work at a fraction of Opus cost, `implementer` runs on Sonnet because it matched Opus on briefed edits (OSS-302), `tester` and `deslopper` follow the session model, and the judgment-bearing agents that gate a decision (`maestro`, `planner`, `security-reviewer`) stay on the top tier. The tier is pinned by full ID because Claude Code 2.1.284 still resolves the `sonnet` alias to Sonnet 5; return to the alias once it moves.

## Codex tiers

Standalone Codex needs no model table. The installer writes `$CODEX_HOME/agents/*.toml` without a `model` line, so every native agent inherits the session's model and a newer Codex model reaches them with a CLI upgrade. A user can still add a `model` line to a role's toml by hand.

The Claude-to-Codex bridge passes no model per call by default. Use `--model` or the `CODEX_EXEC_MODEL`, `CODEX_REVIEW_MODEL`, and `CODEX_ASK_MODEL` env vars to pin one. The Claude bridge (`claude-run.ts`, `claude-verifier`) defaults to `claude-opus-5-5`. The [bridge guide](./codex-bridge.md) documents direct provider commands and shared routing.

Override per-invocation when a specific task warrants it: bump a cheap agent up — `Agent(explore, "...", model: "opus")` for a hard investigation — or drop a decision agent down for a trivial pass. The table is the default, not a ceiling.

**On an Opus 5.5 session, raise effort first when work gets stuck.** Start with `/effort high` (or `ultrathink` for one turn), then `/model claude-fable-5-2` for hard planning or persistent struggle. `escalate-model.ts` (below) suggests a fresh-context `model: "fable"` subagent scoped to the failing slice once it observes real struggle. Fable 5.2 is 2x Opus 5.5 on fresh input and output ($8/$40 vs $4/$20 per MTok) with the same $0.20 cache reads, and a hook can't swap the session model mid-task, so its suggestion is a scoped override: `Agent(implementer, "<the specific failing slice>", model: "fable")`, only after two failed attempts on the same problem. `model-switch-guard.ts` (PreModelSwitch) asks before a `/model fable` switch when cached usage is ≥95% and annotates it at the critical band; it never blocks.

**`CLAUDE_CODE_SUBAGENT_MODEL` is the floor under the table above.** The env var (in `config/10-core.json`, upstream v2.1.147) sets the *default* model for every subagent: Agent-tool spawns, the built-in `Explore`/`Plan`/`general-purpose` agents, and Agent Teams teammates under `teammateMode: "auto"`. An agent definition's `model:` and an explicit per-spawn `model` take precedence (v2.1.251), keeping `maestro` and `security-reviewer` on `claude-opus-5-5` and `planner` on `claude-fable-5-2`, while everything unpinned, including built-in agents, runs on **`sonnet`**. `implementer` is pinned to `claude-sonnet-5-5`; the other code-editing agents set `model: inherit`, which resolves to the model of whoever spawns them: the session model when you call them, `maestro`'s Opus when it does. `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` (v2.1.257) forces the env model on every subagent; cc-settings leaves it unset. The session stays on Opus 5.5, `planner` stays Fable-pinned, and wide fan-out uses Sonnet for cost.

**Fan-out limits (upstream v2.1.217, depth raised v2.1.219)**: at most 20 subagents run concurrently by default (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` overrides; excess spawns queue). Subagent nesting depth defaulted to `1` (no nesting) through v2.1.218; v2.1.219 raised the default to `3`, so subagents can now spawn nested subagents two levels deep out of the box. cc-settings no longer pins `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` — the earlier `2` pin (meant to let `maestro` and `deslopper` fan out via the Agent tool even when invoked as subagents) was removed in v13.2.1 once upstream's own default rose to `3`, which made the pin a restriction instead of a loosener; existing installs have it auto-pruned via the `DEPRECATED_ENV_KEYS` retirement mechanism.

## Advisor: independent advice

For a consequential decision, use `independent-review.ts ask` with a focused question and evidence. The [Code Review Rules](../AGENTS.md#code-review-rules) pick the provider by the model that made the decision. [Bridge usage](codex-bridge.md) covers both advice and review.

Claude Code also offers an optional same-family advisor. It reads the entire transcript for each consultation, and subagents inherit the setting subject to model compatibility. Users can configure it with `/advisor <model>`, `advisorModel`, or `--advisor <model>`. See the [Claude Code advisor docs](https://code.claude.com/docs/en/advisor) for supported pairings and billing.

## Effort and context details

- Opus 5.5, Sonnet 5.5 and Fable 5.2 default to `medium` effort. Fable 5.2 offers `low`, `medium`, `high`, `xhigh` and `max`. `/effort` remembers a level per model, so a raise on Fable does not follow you to `/model opus`; the `s` option keeps a change session-only. An `/effort` change on Fable does not invalidate the prompt cache.
- A subagent or teammate on a different model from the main session runs at that model's saved effort level, not the session's. The Sonnet-pinned `explore` and `reviewer` follow Sonnet's level, and `implementer` follows Sonnet's model while pinning `effort: high` in its frontmatter. `tester` and `deslopper` inherit the session model but pin their own effort (`medium` and `high`), so `/effort` does not change them; an agent with no `effort` field keeps the session's level.
- On Fable, `low` is viable for routine turns, but at `low` it answers from memory instead of searching.
- `ultracode` is its own `/effort` toggle for automatic dynamic workflows at any effort level; pair it with `xhigh` when the run needs depth.
- Treat 200K tokens as a cost signal. Opus-tier input above 200K bills at the long-context premium. Fable 5, 5.1 and 5.2 default to a 1M window at standard rates, so attention and usage limits guide when to compact.
- With `TYPESAFE_API_KEY` set, the `compaction-trigger` plugin requests a verbatim Jev compaction near 150K tokens. Past 200K, native idle compaction summarizes a conversation left idle about 54 minutes, before its one-hour cache expires.
- Output is 64K tokens by default, 128K maximum.

## Automated quota steering

The statusline persists Claude's own rate-limit percentages to `~/.claude/tmp/rate-limits.json` on every refresh. A `quota-steer` `UserPromptSubmit` hook reads that cache and injects routing guidance into the session when usage crosses thresholds (5-hour ≥ 60% or weekly ≥ 65% is "elevated"; either ≥ 85% is "critical") — steering bulk work to the Codex bridge when it's available, or downshifting subagents to Sonnet when it isn't. Either ≥ 95% is "exhausted", which re-injects the routing directive on every prompt instead of once (see `docs/codex-bridge.md` for the full band behavior, including the bridge-down fallback).

## Automated model-escalation suggestion

`post-failure.ts` (`PostToolUseFailure`) tallies failures per session keyed by a signature of {tool, normalized error} — normalized so the same failure with a different line number or absolute path still collapses to one bucket. `escalate-model.ts` (`UserPromptSubmit`) reads that tally and, once a single signature has repeated `CC_ESCALATE_THRESHOLD` times (default 3), suggests spawning a `model: "fable"` subagent scoped to just the failing slice — once per signature (per session), debounced 10 minutes globally, and silent at both the elevated and critical quota bands so it never contradicts quota-steer's "keep subagents on sonnet" (elevated) or "avoid Opus/Fable" (critical) guidance. This fires on observed struggle only, never on prompt shape — a "this looks hard" heuristic would trigger on ordinary prompts, suggest 2x spend on false positives, and train the user to ignore it.
