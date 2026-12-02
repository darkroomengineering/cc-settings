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

Routing principle: **explore and implement on the cheaper tier, decide with Opus and consult Fable.** The main session, `maestro`, and `security-reviewer` run on `claude-opus-5-5`. The `planner`, whose plan steers a whole change, is pinned to `claude-fable-5-2` at `xhigh`; Fable 5.2 is also the advisor. Use `/model claude-fable-5-2` for hard planning or stuck work. Sonnet handles loop bodies and read-only fan-out, feeding findings back to the session for the decision. `implementer` is pinned to `claude-sonnet-5-5`, so switching the session to Opus or Fable does not change it; pass `model` on the Agent call when a task needs a stronger model. `tester` and `deslopper` use `model: inherit` and run on whatever model the session uses. All tiers get 1M context on Max plans.

| Agent | Model | Rationale |
|-------|-------|-----------|
| `maestro` | **claude-opus-5-5** | Orchestration needs the strongest default reasoning |
| `planner` | **claude-fable-5-2** | Runs rarely and its plan steers the whole change, so the 2x price buys the most here |
| `reviewer` | **claude-sonnet-5-5** | Diff-reading is bulk work; cross-model `codex-verifier` provides the independent second gate |
| `implementer` | **claude-sonnet-5-5** | Passed as often as Opus 5.5 on two delegated coding tasks at about 13% lower cost per run (OSS-302); pass `model:` on the Agent call for a task that needs more |
| `security-reviewer` | **claude-opus-5-5** | Analysis feeding the session's decision |
| `tester` | **inherit** | Writes and edits test files, so it follows the session model |
| `browser` | **inherit** | Reads untrusted page text; a stronger model resists injected instructions and misread figures |
| `explore` | **claude-sonnet-5-5** | The highest-volume agent — routine investigation is Sonnet-fine; bump per-invocation to Opus for genuinely hard blast-radius/architecture work |
| `deslopper` | **inherit** | Edits code; deletions are tool-grounded (tldr call graph) and guard-railed (no rm/commit/push, conservative auto-fix) |
| `codex-verifier` | **claude-sonnet-5-5** | Independent cross-model check via the Codex CLI — the value is a different model family reviewing the diff, not raw reasoning depth on the Claude side |
| `linear` | **claude-sonnet-5-5** | Ticket bookkeeping through the Linear MCP; mechanical, and it runs at every milestone of every unit of work |

The fan-out tier is Claude Sonnet 5.5 (`claude-sonnet-5-5`, $2/$10 per MTok, half Opus 5.5). It roughly matches Opus 5.5 on agentic coding (Terminal-Bench 4.0 70.6% vs 66.4%, CursorBench 4.0 55.5% vs 57.8%) but trails it on code review (FrontierCode 1.1 46.2% vs 54.4%), which is why the split holds: `explore`, `reviewer`, and `codex-verifier` stay on Sonnet for read-only fan-out and consult work at a fraction of Opus cost, `implementer` runs on Sonnet because it matched Opus on briefed edits (OSS-302), `tester` and `deslopper` follow the session model, and the judgment-bearing agents that gate a decision (`maestro`, `planner`, `security-reviewer`) stay on the top tier. The tier is pinned by full ID because Claude Code 2.1.284 still resolves the `sonnet` alias to Sonnet 5; return to the alias once it moves.

## Codex tiers

Standalone Codex needs no model table. The installer writes `$CODEX_HOME/agents/*.toml` without a `model` line, so every native agent inherits the session's model and a newer Codex model reaches them with a CLI upgrade. A user can still add a `model` line to a role's toml by hand.

The Claude-to-Codex bridge passes no model per call either; `--model` and the `CODEX_EXEC_MODEL`, `CODEX_REVIEW_MODEL`, `CODEX_ASK_MODEL` env vars pin one. The Codex-to-Claude bridge (`claude-run.ts`, `claude-verifier`) defaults to `claude-opus-5-5`. See [codex-bridge.md](./codex-bridge.md).

Override per-invocation when a specific task warrants it: bump a cheap agent up — `Agent(explore, "...", model: "opus")` for a hard investigation — or drop a decision agent down for a trivial pass. The table is the default, not a ceiling.

**On an Opus 5.5 session, raise effort first when work gets stuck.** Start with `/effort high` (or `ultrathink` for one turn), then `/model claude-fable-5-2` for hard planning or persistent struggle. `escalate-model.ts` (below) suggests a fresh-context `model: "fable"` subagent scoped to the failing slice once it observes real struggle. Fable 5.2 is 2x Opus 5.5 on fresh input and output ($8/$40 vs $4/$20 per MTok) with the same $0.20 cache reads, and a hook can't swap the session model mid-task, so its suggestion is a scoped override: `Agent(implementer, "<the specific failing slice>", model: "fable")`, only after two failed attempts on the same problem. `model-switch-guard.ts` (PreModelSwitch) asks before a `/model fable` switch when cached usage is ≥95% and annotates it at the critical band; it never blocks.

**`CLAUDE_CODE_SUBAGENT_MODEL` is the floor under the table above.** The env var (in `config/10-core.json`, upstream v2.1.147) sets the *default* model for every subagent: Agent-tool spawns, the built-in `Explore`/`Plan`/`general-purpose` agents, and Agent Teams teammates under `teammateMode: "auto"`. An agent definition's `model:` and an explicit per-spawn `model` take precedence (v2.1.251), keeping `maestro` and `security-reviewer` on `claude-opus-5-5` and `planner` on `claude-fable-5-2`, while everything unpinned, including built-in agents, runs on **`sonnet`**. `implementer` is pinned to `claude-sonnet-5-5`; the other code-editing agents set `model: inherit`, which resolves to the model of whoever spawns them: the session model when you call them, `maestro`'s Opus when it does. `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` (v2.1.257) forces the env model on every subagent; cc-settings leaves it unset. The session stays on Opus 5.5, `planner` stays Fable-pinned, and wide fan-out uses Sonnet for cost.

**Fan-out limits (upstream v2.1.217, depth raised v2.1.219)**: at most 20 subagents run concurrently by default (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` overrides; excess spawns queue). Subagent nesting depth defaulted to `1` (no nesting) through v2.1.218; v2.1.219 raised the default to `3`, so subagents can now spawn nested subagents two levels deep out of the box. cc-settings no longer pins `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` — the earlier `2` pin (meant to let `maestro` and `deslopper` fan out via the Agent tool even when invoked as subagents) was removed in v13.2.1 once upstream's own default rose to `3`, which made the pin a restriction instead of a loosener; existing installs have it auto-pruned via the `DEPRECATED_ENV_KEYS` retirement mechanism.

## Advisor: strong-model consults from a cheap executor

Claude Code has a native **advisor** layered on the API's [advisor tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool) (experimental): the session ("executor") model calls an `advisor` server tool at decision points; Anthropic runs the advisor model over the **full transcript** server-side and returns short guidance mid-turn. No briefing prompt is needed. Unlike a subagent, the advisor sees everything the executor saw. It works on subscription billing (advisor tokens count toward plan limits, visible in `/usage`) and on API keys, but only against the Anthropic API: not on Bedrock, Vertex, or Foundry, and through a gateway only when the gateway forwards the tool intact. `DISABLE_TELEMETRY` and other flag-fetch kill switches turn it off. Docs: [code.claude.com/docs/en/advisor](https://code.claude.com/docs/en/advisor).

**cc-settings sets `"advisorModel": "claude-fable-5-2"`** in `config/10-core.json`. Fable 5.2 is the one advisor every model we run accepts: the Opus 5.5 session, `maestro`, and `security-reviewer`, the Fable 5.2 `planner`, and the Sonnet 5.5 subagents. A Fable 5.2 executor accepts only Fable 5.2 or Mythos 5.2 as advisor, so a Fable 5.1 advisor would be dropped from `planner`. The full ID is pinned instead of the `fable` alias because the alias follows Claude Code's built-in default and can resolve to an older Fable on gateway sessions; an incompatible executor would then drop the advisor with no error. Keep the advisor compatible with every executor.

| Session (executor) | Accepts `claude-fable-5-2`? | What it buys |
|---|---|---|
| `claude-opus-5-5` (composed default, `maestro`, `security-reviewer`) | yes (Fable, or Opus 5+) | Fable 5.2 advice on gate decisions at Opus session cost |
| `claude-fable-5-2` (`planner`, escalated sessions and subagents) | yes; only Fable 5.2 or Mythos 5.2 | A second Fable pass on hard calls |
| `claude-sonnet-5-5` (`explore`, `reviewer`, and the other `CLAUDE_CODE_SUBAGENT_MODEL` agents) | yes | The pairing the docs recommend first: Sonnet runs the routine turns, Fable steps in at decision points |
| `haiku` | yes | Cheapest executor with top-tier planning |

**Config surface:**

- `/advisor <model>` sets it and saves to user settings; `/advisor off` disables it. The text form works in `-p`, the Agent SDK, the desktop app, and Remote Control since v2.1.260.
- `--advisor <model>` overrides for one session; it exits at launch when the pairing is invalid.
- `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` ignores `advisorModel` entirely.
- A saved advisor the main model can't pair with is not attached, and the session shows a notification. When the API refuses one mid-conversation, the advisor stays off until `/clear` or `/compact`.

**When it is called:** the model decides, usually before committing to an approach, when an error recurs, and before declaring done. There is no setting to force or cap calls, so `implementer`, `tester`, and `maestro` name those checkpoints in their prompts, state what a call costs, and tell the agent to skip it for mechanical steps. Ask for one directly with "consult the advisor before you continue".

**Interactions:**

- **Subagents inherit** the advisor and re-check pairing against their own model. Wide fan-outs multiply advisor calls; set `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` for a run where that cost isn't worth it.
- **Cost:** each call rereads the full transcript uncached at the advisor's rates. Toggling `/advisor` mid-session does not invalidate the main model's prompt cache. Turn it off with `/advisor off` when quota is tight (`quota-steer` at 5h ≥60% or weekly ≥65%).
- **Codex routing is unaffected.** The advisor is Claude advising Claude, so `codex-verifier` remains the only independent cross-model check.
- **Fable advice is opaque.** Fable returns encrypted advisor results, so you can't audit what was advised; press `Ctrl+O` on the `Advising` line to see what is readable. Run `/advisor opus` from an Opus or Sonnet session when auditability matters; a Fable 5.2 session does not accept an Opus advisor.

## Effort and context details

- Opus 5.5, Sonnet 5.5 and Fable 5.2 default to `medium` effort. Fable 5.2 offers `low`, `medium`, `high`, `xhigh` and `max`. `/effort` remembers a level per model, so a raise on Fable does not follow you to `/model opus`; the `s` option keeps a change session-only. An `/effort` change on Fable does not invalidate the prompt cache.
- A subagent or teammate on a different model from the main session runs at that model's saved effort level, not the session's. The Sonnet-pinned `explore` and `reviewer` follow Sonnet's level, and `implementer` follows Sonnet's model while pinning `effort: high` in its frontmatter. `tester` and `deslopper` inherit the session model but pin their own effort (`medium` and `high`), so `/effort` does not change them; an agent with no `effort` field keeps the session's level.
- On Fable, `low` is viable for routine turns, but at `low` it answers from memory instead of searching.
- `ultracode` is its own `/effort` toggle for automatic dynamic workflows at any effort level; pair it with `xhigh` when the run needs depth.
- The 200K working ceiling exists because Opus-tier input above 200K bills at the long-context premium. Fable 5, 5.1 and 5.2 default to a 1M window at standard rates, so on Fable the ceiling is about usage limits and attention, and compaction can run later.
- With `TYPESAFE_API_KEY` set, the `compaction-trigger` plugin requests a verbatim Jev compaction near 150K tokens. Past 200K, native idle compaction summarizes a conversation left idle about 54 minutes, before its one-hour cache expires.
- Output is 64K tokens by default, 128K maximum.

## Automated quota steering

The statusline persists Claude's own rate-limit percentages to `~/.claude/tmp/rate-limits.json` on every refresh. A `quota-steer` `UserPromptSubmit` hook reads that cache and injects routing guidance into the session when usage crosses thresholds (5-hour ≥ 60% or weekly ≥ 65% is "elevated"; either ≥ 85% is "critical") — steering bulk work to the Codex bridge when it's available, or downshifting subagents to Sonnet when it isn't. Either ≥ 95% is "exhausted", which re-injects the routing directive on every prompt instead of once (see `docs/codex-bridge.md` for the full band behavior, including the bridge-down fallback).

## Automated model-escalation suggestion

`post-failure.ts` (`PostToolUseFailure`) tallies failures per session keyed by a signature of {tool, normalized error} — normalized so the same failure with a different line number or absolute path still collapses to one bucket. `escalate-model.ts` (`UserPromptSubmit`) reads that tally and, once a single signature has repeated `CC_ESCALATE_THRESHOLD` times (default 3), suggests spawning a `model: "fable"` subagent scoped to just the failing slice — once per signature (per session), debounced 10 minutes globally, and silent at both the elevated and critical quota bands so it never contradicts quota-steer's "keep subagents on sonnet" (elevated) or "avoid Opus/Fable" (critical) guidance. This fires on observed struggle only, never on prompt shape — a "this looks hard" heuristic would trigger on ordinary prompts, suggest 2x spend on false positives, and train the user to ignore it.
