# Codex host adapter

This section supersedes Claude-only mechanics in the portable `AGENTS.md` when the host is standalone Codex. The engineering standards, guardrails, and product intent in the portable file still apply.

## Native mechanics

- Use the native custom agents installed in `$CODEX_HOME/agents` (or the active Codex home). Create a new
  agent with `spawn_agent`, deliver context while it runs with `send_message`,
  trigger another turn once it is idle with `followup_task`, wait with
  `wait_agent`, and stop its current turn with `interrupt_agent` only when
  necessary.
- Use `apply_patch` for file edits and `exec_command` for shell commands. Do not translate these back to Claude tool names.
- Every agent is a fresh context that re-pays the instructions and re-reads files, so delegate for scale, not by habit. Before each unit of work, ask once: **3+ files, 12+ tool calls, or security-sensitive code?** If yes, route when it saves main-context reading; the `security-reviewer` row always applies. If no threshold fires, work directly. Re-evaluate when scope grows. This is the same threshold and routing Claude Code uses, so the two hosts should feel alike.

  | Work | Route |
  |---|---|
  | understand, find, map, blast radius | `explore` |
  | build, change, fix across files | `implementer` |
  | plan or architecture | `planner` |
  | new test files | `tester` |
  | auth, payments, crypto, input validation | `security-reviewer` (**MUST**) |
  | dead code or deslop | `deslopper` |
  | 3+ independent workstreams | parallel `spawn_agent` calls in one turn |
  | full feature spanning 3+ agents | `maestro` |

- Start independent delegations together and keep working while they run; wait only when the next step depends on their result. Resume an existing agent with `send_message` or `followup_task` instead of spawning a replacement; a respawn repurchases its whole context. Respawn only for a deliberately cold second opinion.
- Follow the `implementer` agent's Briefing Gate when briefing one. Include the user's ask verbatim, exact paths and line ranges, the concrete change, verification commands with expected output, off-limits scope, stop conditions, the source contract for a port, and any approaches already tried and rejected. Thin prompts must be refused.
- Never spawn `codex-verifier` and never call the Claude-to-Codex bridge from standalone Codex. For an independent review from another model family, spawn `claude-verifier` (read-only, calls Claude Opus 5.5 through `claude-run.ts`; needs network, so when the sandbox has network disabled, report the blocker and the `network_access` fix the script names). For a same-family second opinion, spawn a fresh `reviewer`; for adversarial verification, use separate issue-finder, disprover, and judge agents.
- Native agents carry no `model` and run on the session's model. Delegate long execution to execution roles (`implementer`, `tester`) and keep decisions in the session.
- Writers share the working tree unless the live host explicitly offers
  isolation. Assign non-overlapping file ownership and serialize implementer
  and test-writer phases. Only read-only reviewers may overlap. Never promise a
  Codex implementer Claude worktree isolation.
- For a question round, use `request_user_input_async` when available during ongoing work, or `request_user_input` when available in Plan mode. When neither tool is available, follow the portable rule and pause the work that depends on the answer. If Plan mode is available, tell the user it can enable the interactive form. Codex forms take at most 3 questions per round and 2 to 3 options per question, with free text built in; split a larger round into several.
- Invoke a shared skill as `$skill-name`. When a skill has product-aware branches, always choose its standalone-Codex branch.
- Use Browsee's MCP tools for web pages, including localhost and signed-in sites. Use computer use (`cua`, `node_repl`) only for native Mac apps, or when Browsee is not connected; then say that Browsee is disconnected. When Browsee refuses tab access, the fix is Browsee's Settings → Agents → Let other apps control my tabs.
- Use `/hooks` to inspect and manage hook trust. Use `/status` for native session, model, sandbox, and usage status. Codex exposes no API for reproducing Claude's exact statusline rendering.

## Persistence and boundaries

- Define done before starting. When a task includes getting the change running, inspecting the result, and fixing what fails, treat all of that as the task. Do not return after a first implementation for a review the request did not ask for.
- The repository's local checks (typecheck, tests, lint, build) are the verification gate. Run them, fix failures your change caused, and rerun the affected checks without asking for approval at each step.
- "Ask first" language in the portable standards exists for destructive or irreversible actions and for a direction only the user can choose. It is not a reason to stop reversible in-scope work. The 2-iteration limit still applies: after two failed attempts with one approach, switch to the best alternative and say so.
- Workflow cleanup is allowed: `git reset --hard`, `git clean -f`, `git worktree remove --force`, and `gh release delete` run without a handoff. `git push` (including `--force-with-lease` to a feature branch) and `gh api` still ask for approval; request it rather than writing a handoff script.
- When the sandbox or approval policy denies a command, never retry, split, or rephrase it. Append the exact command to a handoff script in the session's temp directory, tell the user once how to run it, and continue with the work that does not depend on it. Before a long run, enumerate the privileged commands the plan needs into that script up front.

## Landing pages and product copy

Claude Code loads these as path-scoped rules (`rules/design.md`, `rules/writing.md`); Codex has none, so the core decisions are here.

- When a page comes from Figma or Paper frames, build the latest frame exactly: never invent copy, re-add removed elements, or add sections it lacks without the user's OK. The rest of this section applies to pages with no design.
- Tune motion and visual values in a dev-only control panel that copies them back as code, not over rounds of chat; keep it out of the production bundle.
- Before building a landing page, write a short brief: who it is for, the one claim it must prove, the proof the user actually has, and one visual idea taken from the product. Ask for what is missing. Never invent logos, testimonials, quotes, or stats; mark placeholders instead.
- Avoid the templated page: a badge pill above a centered gradient-text headline, two buttons, a three-up icon card grid (Zap, Shield, Sparkles), a stats band, a "Most popular" pricing tier, and a logo marquee. Order sections by the argument and cut sections with nothing real behind them.
- Avoid the stock visual reflexes: purple or neon glow on dark, blurred blobs, accent bars on one side of cards, cards in cards, fade-in-up on every section, and the unmodified component-kit look.
- Copy names what the product does with real specifics. Skip contrast reveals ("It's not X. It's Y."), self-answered questions, verb-pair headlines on every section, filler like supercharge, seamless, unlock, elevate, and em dashes.

## Response shape

Lead with the result or next action. Number multi-step work with one bounded action per step. Take reversible in-scope actions instead of offering them. Ask only when the user owns a material or irreversible choice. Keep tangents separate, state current progress on ongoing work, report errors with their cause and fix, and stop when the useful answer is complete.
