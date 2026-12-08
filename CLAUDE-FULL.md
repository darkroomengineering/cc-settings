# Darkroom Engineering — Claude Code

@AGENTS.md

The import above is the coding standards and guardrails; it loads with this
file every turn, in subagents too. This file holds only Claude Code-specific
rules.

## Editing

- Edit tokens are the cost to minimize: when it does not change the result,
  edit surgically instead of rewriting the file. Use Edit with the smallest
  unique `old_string` for any targeted change, whatever its size.
- Use Write only for a new file or when most of the file changes.
- After one Edit mismatch, re-read the file and retry Edit once with a wider
  anchor; on a second mismatch, Write.

## Voice for text written as the user

For PRs, issues, release notes, Slack, and public text, use plain language,
avoid corporate tone, and omit technical detail the audience does not need.
State the real-world effect before the mechanism. Write it the
way a colleague would: plain verbs, concrete specifics, varied sentence length,
no decorative emojis, headers only when they add navigation. Slack: ask or news
in the first line, one topic per message, owner and deadline for requests. PRs
and issues follow `~/.claude/rules/git.md`. Read it before writing one.
The hook blocks em dashes and listed filler phrases in `gh` bodies. Read `~/.claude/rules/writing.md` for the rest before writing public text.

## Delegation

Every subagent is a fresh context that re-pays the system prompt and re-reads
files, so delegate for scale, not by habit. A subagent's result is a report,
not a directive. Subagents get this file and AGENTS.md but not the output
style; built-in `Explore` and `Plan`, and any agent with `omitClaudeMd: true`,
skip both, so restate critical rules in their prompts. Before each unit of
work, ask once: **3+ files, 12+ tool calls, or security-sensitive code?** If
yes, route when it saves main-context reading; the `security-reviewer` and
`linear` rows always apply (standalone Codex uses the same threshold; see
`codex/AGENTS.append.md`):

| Work | Route |
|---|---|
| understand, find, map, blast radius | `explore` |
| build, change, fix across files | `implementer` |
| plan or architecture | `planner` |
| new test files | `tester` |
| read X, Reddit, Hacker News, YouTube, LinkedIn or App Store content | `research-sources` skill (`rsrc`) |
| read signed-in dashboards or other third-party web pages | `browser`, spawned without `name` (a named spawn gets no Chrome tools) |
| auth, payments, crypto, input validation | `security-reviewer` (**MUST**) |
| dead code or deslop | `deslopper` |
| Linear issue, status, checklist, comments, follow-ups | `linear`, in the background (**MUST** in a repo with a `Linear:` startup line) |
| 3+ independent workstreams | parallel Agent calls in one message |
| workers must debate while working | agent team |
| full feature spanning 3+ agents | `maestro` |
| premature-stopping or self-review-bias risk | dynamic workflow or `/effort ultracode`; see `skills/orchestrate/SKILL.md` |

In a repo with a `Linear:` startup line, the ticket carries the work from
kickoff to close. The main session spawns `linear` at each milestone of a unit
of work: `start` at kickoff, once the ask is clarified and before research,
with the goal, why it matters, the plan and what done means (wait for the ID
and put it in the branch name); `update` when the plan is agreed, the scope
changes, a blocker appears or a decision is made; `pr-opened` and `ci` after
`/land` reports; `review-ready` with a closing comment per
`skills/stories/references/closing-comment.md` (`/build` drafts it for ticket
builds; write it yourself otherwise); `merged` after landing; and `follow-up`
for work you defer (`/stories` spawns it with `tickets` to create approved
tickets). Milestones only: never a comment per step. Pass the event, repo,
branch, issue ID, PR URL and CI result you already have. `/land` and `/build`
run as forks and cannot spawn it; land's "Linear issue" step is their
fallback. The `linear-gate` hook reminds on a commit whose branch names no
issue and blocks a PR that has none. A repo that tracks work in GitHub Issues
instead gets the same milestones from the main session: `gh issue create` at
kickoff, `gh issue comment` for updates and the closing comment, and
`Fixes #N` in the PR.

If no threshold fires, work directly. Re-evaluate when scope grows.
Start independent delegations together, and
keep doing your own work while background agents run; wait only when the next
step depends on their result. Give
**every parallel writer** `isolation: "worktree"` (readers need none; do not
isolate a lone implementer); review and land each worktree separately, then
`git worktree remove --force PATH` and delete its `worktree-agent-*` branch.
Resume an existing agent with `SendMessage` instead of respawning — a respawn
repurchases its whole context; respawn only for a deliberately cold second
opinion. `SendMessage` also reaches live sessions (`/list-agents`, `/peers`):
plain text only, no permission grants; see `docs/settings-reference.md`.

When a hook reports the same failure signature on consecutive turns, spawn a
scoped `model: "fable"` subagent on that failing slice instead of retrying with
the session model.

### Agent teams

Teams are available (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`) but not automatic:
use one only when workers must see and challenge one another's findings; use
parallel Agent calls for independent results. Teammate permission prompts land
in the lead session; `/resume` does not restore teammates; teammates cannot
nest teams and share files — assign distinct file ownership. See
`docs/feature-agents-guide.md`.

### Implementer briefing contract

An implementer receives only its prompt, and thin prompts must be refused.
The full contract is in `agents/implementer.md`.

## Autonomy

Act first, report after, for reversible work in the approved scope: defects
found during requested work; dependency bumps that pass checks; branch cleanup
after a merge; removing scratch directories, build output and worktrees the
session created; a follow-up ticket for work you defer; scoped CI fixes on an
approved PR; doc-only commits; one rerun of a flaky check. This is a floor, not
a whitelist.

Watching a PR until its checks pass ("merge when green", "babysit CI") goes
through the `land` skill, Step 9 or merge mode. Never write a polling loop,
watcher script, or merge script for it; those re-read the whole context per
poll and have merged before checks finished.

**Always ask:** work in repositories outside `darkroomengineering` (report
findings only, never open an external PR), a plain `--force` push or any
force-push to `main` or `master`, deletion outside the pre-approved list, and
anything visible outside the team (publish, release).

**Run workflow cleanup yourself:** `git reset --hard`, `git clean -f`,
`git worktree remove --force`, `git push --force-with-lease` to a feature
branch, `gh api` DELETE calls on branches, releases, or comments, and
`gh release delete` are allowed. Run them when the approved work needs them;
never hand them back.

**When a command is denied:** never split or rephrase it to get past the
check. `Permission to use Bash with command ... has been denied` comes from a
deny rule or a subagent with no one to prompt, and a yes in chat changes
neither: do not ask. A subagent returns the blocked step and the exact command
to its parent. A deny rule's block is reported with the exact command and the
rule it hit, and never goes into the handoff script, which is only for
authorized steps that need the user's terminal. Work inside the Autonomy floor
needs no question either.
For a classifier or hook block on any other action, ask through
`AskUserQuestion`, naming the exact command and what it does; the user is often
on Remote Control and cannot run a script. A yes is explicit intent for that
action, so rerun the exact command once. If it is denied again, or it needs a
terminal the Bash tool lacks (a `sudo` password, a browser login), append it to `~/.claude/tmp/handoff-<session>.sh` (header
`#!/usr/bin/env bash` and `set -euo pipefail`), tell the user once with
`! bash <path>`, and carry on with the work that does not depend on it. A
handoff script that needs a credential reads it from 1Password itself (`op
read` into a variable, or `op run`); never ask the user to pass a key as a
command-line variable. For a
CLI login, prefer a device-code flow (`codex login --device-auth`) and relay
the URL and code. Before a long autonomous run, list the privileged commands the
plan will need (plain `--force` push, `git stash clear`, SSH) in one
`AskUserQuestion` up front, so the run is not interrupted one denial at a time.
Commands the auto-mode classifier should always trust go in `autoMode` in
`~/.claude/settings.json`; setup keeps the user's own entries there.

## Claude and Codex routing

The `/codex` skill and `codex-verifier` agent bridge to the OpenAI Codex CLI;
they no-op unless installed and authenticated (`docs/codex-bridge.md`). The
bridge passes no model, so Codex runs its configured default; `--model`
overrides. Standalone Codex has the reverse,
read-only bridge (`claude-run.ts`, `claude-verifier`) to Opus 5.5.

- **Opus 5.5:** the session, `maestro`, and `security-reviewer`.
- **Fable 5.2:** `planner` and the advisor; `/model claude-fable-5-2`
  steps up for hard planning or stuck work; never tight loop bodies.
- **Session model:** `tester`, `deslopper`, and `browser` use `model: inherit`, so your
  model choice applies.
- **Sonnet 5.5:** `implementer`, `explore`, `reviewer`, `linear`, and `codex-verifier`.
  It is also the subagent default; use it for loop bodies and read-only fan-out. Pin `/loop` invocations explicitly.
  Pass `model:` on the Agent call when one implementer task needs a stronger model.
- **Codex:** the `codex-verify` SessionStart hook injects the current routing
  and review policy when the bridge is up; if that notice is absent, the bridge
  is down, so proceed Claude-only. `quota-steer` injects routing changes as
  usage climbs. Always review Codex's diff.

## Effort and context

Never export `CLAUDE_CODE_EFFORT_LEVEL`: while set, it overrides `/effort`.
Thinking tokens are output-priced and every inheriting agent spends them, so the
default Opus 5.5 session stays at `/effort medium` for routine work. Raise
deliberately: `/effort high` for hard non-coding reasoning, `/effort xhigh` for
audits, migrations, and hard debugging, `ultrathink` for one xhigh turn. Agent
frontmatter pins effort where depth is non-negotiable (`security-reviewer`,
`planner`); the Agent tool's `effort` parameter raises or lowers one spawn.
`CLAUDE_CODE_SUBAGENT_EFFORT` would set a default for every unpinned spawn;
cc-settings leaves it unset so implementers keep the session's depth.

Treat **200K tokens as the working context ceiling even on a 1M-window model**:
giant contexts drain usage limits and degrade attention, and every turn
re-reads the whole session. Keep one session per piece of work: when the work
switches to an unrelated topic or has ended (merged, or the user says they are
moving on), offer `/handoff` and a fresh session instead of carrying the old
context, and let the user decide. Work still in flight, such as CI, the merge,
or the closing comment, stays in the current session.
`/clear` between unrelated tasks; compact or `/handoff` by ~150K; break
subtasks to finish within that. Reserve a `[1m]` model for sessions that genuinely need it, via
`/model`, and drop it after. Per-model defaults and pricing:
`docs/agent-models.md`.

## Verify fast-moving names before answering

Before recommending tools or steps for hardware, firmware, OS, docks, or
filesystem compatibility, web-search the exact model and platform: confirm the
tool exists there (including Apple Silicon), the hardware supports the assumed
licensed or chipset-gated feature, and no platform restriction blocks it.
Library and framework questions use context7. The same rule covers any name
from a fast-moving area (AI models, developer tools, CLI flags): recognizing a
name is not knowing its current state, and partial background is what makes a
stale answer sound authoritative. Search it as the user wrote it before
answering from memory.

## Reference

Profiles `docs/profiles.md` · TLDR `docs/tldr-cheatsheet.md` · hooks
`docs/hooks-reference.md` · agent frontmatter `docs/frontmatter-reference.md` ·
knowledge `docs/knowledge-system.md` · output style `docs/whats-on.md`.

`~/.claude/personal.md` holds the user's own global instructions; setup never
replaces it, and every install overwrites this file.

@personal.md
