# Frontmatter Reference

Complete reference for YAML frontmatter fields in agent definitions and skill files. Project and plugin skills, commands, and agents do not load if their frontmatter exceeds 64 KB; `/status` names any skipped file.

---

## Agent Frontmatter

**Location:** `~/.claude/agents/*.md`

Agent files define reusable personas that Claude Code can delegate work to via `Agent(agentName, "...")`.

### Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Agent identifier, used in `Agent(name, "...")` invocations |
| `model` | string | No | Model to use: `fable`, `opus`, `sonnet`, `haiku`, a full model ID, or `inherit` (the session's model). Left out, the agent runs on the default subagent model |
| `memory` | string | No | Persistence scope: `user`, `project`, or `local`. Agents with memory retain learnings across sessions — see Memory Scopes below for the actual storage path |
| `description` | string | Yes | Multi-line description shown in agent selection. Controls auto-invocation behavior (see below) |
| `tools` / `allowedTools` | list | No | Tools the agent can access. Both field names are accepted. Format: `[Read, Write, Edit, Bash, Grep, Glob, Agent, ...]` |
| `color` | string | No | Display color in the UI: `purple`, `green`, `red`, `yellow`, `blue`, `cyan`, `magenta`, `gold` |
| `skills` | list | No | Skills to preload into the subagent context at startup. Claude Code preloads at most 32, each once (v2.1.295); a subagent with the Skill tool can still invoke the rest |
| `mcpServers` | list | No | MCP servers scoped to this agent: a server name references a configured server; a one-key map defines one inline, which connects when the subagent starts and disconnects when it finishes (used by `tester` and `browser` for chrome-devtools; `browser` and `tester` also reference the user's `browsee` server as their fallback on a Mac without Chrome; tab ownership keeps `browser` off the user's open tabs, but a tab either agent opens has every browsee sign-in, and only the Chrome path has a separate agent profile and the sign-in profile lock. unlike its isolated Chrome, the tester's browsee tabs carry the user's browsee sign-ins. `tester` also has Bash, so for it the whole browsee guard catches mistakes and does not stop deliberate misuse: Bash can forge tab records, start browsee's stdio helper directly, or edit the installed hook). Plugin agents ignore it |
| `hooks` | object | No | Lifecycle hooks scoped to this specific subagent, in the settings.json `hooks` shape (`PreToolUse: [{ matcher, hooks: [{ type, command }] }]`; used by `browser` for its tool guard and its browsee tab records, and by `tester` for the same hooks on its browsee tools only). Plugin agents ignore it |
| `maxTurns` | number | No | Maximum agentic turns before the subagent stops |
| `disallowedTools` | list | No | Tools to deny (removed from inherited tool list) |
| `background` | boolean | No | When `true`, always run this subagent as a background task |
| `omitClaudeMd` | boolean | No | When `true`, the subagent runs without user, project, and local CLAUDE.md files; managed policy files still load (v2.1.271). No cc-settings agent sets it, because AGENTS.md standards reach subagents through the CLAUDE.md hierarchy |
| `isolation` | string | No | `worktree` runs the agent in a temporary git worktree for isolated repo access; `remote` runs it in a remote/sandboxed environment |
| `effort` | string | No | Effort level for this agent: `low`, `medium`, `high`, `xhigh`, `max`. Honored on Fable 5 and Opus 4.7/4.8 since v2.1.267; earlier versions ignored it on models with a pinned default effort. The Agent tool's `effort` parameter overrides it for a single spawn (v2.1.292) |
| `permissionMode` | string | No | Permission mode for this agent's subagent session (used by `explore`, `reviewer`, `security-reviewer`) |
| `initialPrompt` | string | No | Text prepended to the agent's first turn, before the delegated task (used by `explore`) |
| `experimental.cacheTtl` | string | No | Per-agent prompt cache TTL, `5m` or `1h`, used when no `subagentPromptCacheTtl` setting is configured (v2.1.248). cc-settings sets `subagentPromptCacheTtl: "5m"` globally, so this only matters for an agent run under a config that drops that setting |
| `autoCompactWindow` | — | No | Lets a subagent auto-compact earlier than the main conversation's window; also accepted in `--agents` definitions (v2.1.296). Since v2.1.312 it also lowers a window set by `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; it never raises one. Upstream does not document the value format yet, so the install-time check accepts it without validating it. No cc-settings agent sets it |

### Auto-Invocation via `description`

The `description` field serves double duty. Beyond appearing in agent selection, certain keywords in the description trigger automatic delegation:

- Including `PROACTIVELY` or `Use this agent` causes Claude Code to auto-invoke the agent when it detects matching context in user prompts.
- Keep it to one or two sentences: what the agent does and when to delegate. Descriptions load into every session, and the routing table in `CLAUDE.md` already maps work to agents.
- Including `RETURNS:` documents what the agent produces, helping the orchestrator set expectations.

### Memory Scopes

`memory: user` stores the agent's notes in `~/.claude/agent-memory/<agent-name>/MEMORY.md`;
`memory: project` stores them in `<project-root>/.claude/agent-memory/<agent-name>/`. Claude Code
manages reading and writing; the first 200 lines auto-load on the agent's next invocation. An agent
without `memory:` frontmatter never loads such a file.

Agents with `memory` enabled: `explore`, `reviewer`, `planner`.

### Example: Minimal Agent

```yaml
---
name: implementer
model: inherit
description: |
  Code execution agent. Writes, edits, and tests code based on approved plans.
tools: [Read, Write, Edit, Bash, Grep, Glob]
color: green
---
```

### Example: Agent with Memory

```yaml
---
name: explore
model: sonnet
memory: project
description: |
  Fast codebase exploration, navigation, and documentation fetching.

  RETURNS: File locations, architecture maps, code summaries
tools: [Read, Grep, Glob, Bash, WebFetch]
color: purple
---
```

### All Agents in cc-settings

| Agent | Model | Memory | Tools | Color |
|-------|-------|--------|-------|-------|
| `explore` | claude-sonnet-5-5 | project | Read, Grep, Glob, Bash, WebFetch | purple |
| `implementer` | claude-sonnet-5-5 | -- | Read, Write, Edit, Bash, Grep, Glob | green |
| `linear` | claude-sonnet-5-5 | -- | Inherited tools except Edit, Write, NotebookEdit, and Agent | blue |
| `maestro` | claude-opus-5-5 | -- | Read, Write, Edit, Bash, Grep, Glob, Agent, SendMessage | red |
| `reviewer` | claude-sonnet-5-5 | project | Read, Grep, Glob, Bash, 3 read-only `linear-darkroom` tools | yellow |
| `planner` | claude-fable-5-2 | project | Read, Grep, Glob | blue |
| `tester` | inherit | -- | Read, Write, Edit, Bash, Grep, Glob, 2 tldr tools, 6 chrome-devtools tools, 18 browsee tools | cyan |
| `browser` | inherit | -- | Read, Write, 13 chrome-devtools tools, 18 browsee tools | magenta |
| `deslopper` | inherit | -- | Read, Edit, Grep, Glob, Bash, Agent, AskUserQuestion, SendMessage | cyan |
| `security-reviewer` | claude-opus-5-5 | -- | Read, Grep, Glob, Bash | red |
| `codex-verifier` | claude-sonnet-5-5 | -- | Bash, Read | cyan |
| `claude-verifier` (Codex-only, `codex/agents/`) | sonnet | -- | Bash, Read | cyan |

---

## Skill Frontmatter

**Location:** `~/.claude/skills/<skill-name>/SKILL.md`

Skills define slash commands (e.g., `/handoff`, `/dr-review`) that users invoke directly or that the system activates automatically based on prompt patterns.

### Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | (required) | Skill identifier, used as the slash command name (e.g., `docs` for `/docs`) |
| `description` | string | (required) | Purpose description. Also used for auto-invocation pattern matching |
| `context` | string | omitted = inline | Context behavior: `fork` (isolated, backgrounded context) or `main` (runs inline in the main session — omitting the field resolves the same way) |
| `agent` | string | -- | Route execution to a specific agent (e.g., `explore`, `reviewer`, `maestro`) |
| `background` | boolean | Unset | Set to `false` to keep the running skill in the conversation. The Run in background action is available in Desktop, cloud, and Remote Control sessions with first-party providers. |
| `model` | string | session model | Model the skill runs on. Since v2.1.330 it applies to the skill only: subagents and forks it starts, compaction and `/recap` stay on the session's model. A `context: fork` skill runs entirely on it |
| `allowed-tools` | list | -- | Tools available when the skill is active. Overrides default tool set |
| `disable-model-invocation` | boolean | `false` | When `true`, prevents the model from auto-invoking this skill |
| `user-invocable` | boolean | `true` | When `false`, hides from `/` command menu |
| `argument-hint` | string | -- | Hint text shown after the command name (e.g., `[project-name]`) |

### Invocation Control Matrix

| `disable-model-invocation` | `user-invocable` | Model can invoke? | User can /invoke? |
|---|---|---|---|
| `false` (default) | `true` (default) | Yes | Yes |
| `true` | `true` | No | Yes |
| `false` | `false` | Yes | No |
| `true` | `false` | No | No |

### Context Modes

| Mode | Behavior | Use When |
|------|----------|----------|
| `fork` | Creates an isolated sub-context and runs in the background by default (v2.1.218). Output is summarized and returned to the parent as a task notification, not streamed inline. Does not bloat main context. | Exploration, docs fetching, analysis tasks |
| `main` (or omitted — same behavior) | Shares context with the parent conversation, runs inline. | Skills that need to modify the current session state, or that are single-turn and lightweight |

There's no third `inherit` value — `context: inherit` is never written anywhere in the repo, and `src/schemas/skill.ts` defines the field as `z.enum(["fork", "main"])`.

Skills using `fork` (11): `autoresearch`, `build`, `dr-review`, `fix`, `handoff`, `harvest`, `land`, `orchestrate`, `poke-holes`, `retro`, `triage`. All 11 run in the background by default as of v2.1.218 — invoking one hands the result back as a task notification instead of holding up the conversation.

Skills declaring `context: main` explicitly (4): `audit`, `codex`, `freeze`, `stories`.

Skills that omit `context` (9, same behavior as `main`): `case-study`, `cc`, `component`, `context-doc`, `dr-init`, `proof-of-work`, `research-sources`, `review-batch`, `share-learning`.

### Agent Delegation

When `agent` is specified, the skill routes execution to that agent instead of running inline:

| Skill | Delegates to Agent |
|-------|--------------------|
| `orchestrate` | `maestro` |
| `dr-review` | `reviewer` |

### Example: Skill with Fork and Agent Delegation

```yaml
---
name: dr-review
description: Review the local diff against Darkroom's checklist, or address feedback on the active PR.
context: fork
agent: reviewer
---
```

### Example: Skill with Allowed Tools

```yaml
---
name: freeze
description: Block Edit and Write outside one directory for the session.
context: main
allowed-tools:
  - Bash
  - AskUserQuestion
argument-hint: "[set|off|status] [dir]"
---
```

### Example: Skill with MCP Tools

```yaml
---
name: autoresearch
description: |
  Optimize or improve a skill prompt via automated research.
  CRITICAL - AUTO-INVOKE when user says "autoresearch", "optimize skill", "improve skill prompt".
context: fork
allowed-tools: [Read, Grep, Glob, Bash]
argument-hint: "<skill-name>"
---
```

### Installed skills

The executable frontmatter in each `skills/*/SKILL.md` file is the authority for context, tools,
arguments, and prerequisites. Use the [human skill guide](./skills.md) for value, effects, output,
host support, and nearby alternatives. The guide links every active executable source instead of
copying another frontmatter inventory here.

---

## Profile Frontmatter

**Location:** `~/.claude/profiles/*.md`

Profile files hold stack-specific conventions for Next.js, React Router, React Native, Tauri, WebGL,
[Swift](../profiles/swift.md), and [Android](../profiles/android.md). They are never loaded
automatically and are not activated through a settings key or `@profile-name` command.
Read the one that matches the project; an explicit `/orchestrate` in Claude or `$orchestrate` in Codex
requests the broad coordinator.

All frontmatter fields in profiles are **advisory** — validated at install time for well-formedness and readable as documented intent. They are not enforced at runtime: cc-settings does not switch the active model, gate skills, or restrict tools based on a profile.

### Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Profile identifier (kebab-case, must match the filename stem) |
| `description` | string | Yes | Short description of the profile's purpose |
| `model` | string | No | Advisory: intended model alias (`fable`, `opus`, `sonnet`, `haiku`, or a pinned variant like `claude-opus-5-5`) |
| `skills` | list | No | Advisory: skill names expected to be active in this context |
| `tools` | list | No | Advisory: tool subset relevant to this workflow |
| `permissionMode` | string | No | Advisory: intended permission mode (`default`, `manual`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`) |
| `effort` | string | No | Advisory: default effort level (`low`, `medium`, `high`, `xhigh`, `max`) |

### Example

```yaml
---
name: nextjs
description: Next.js web apps
---
```

The shipped profiles carry only `name` and `description`.

---

## Rules Frontmatter

**Location:** `~/.claude/rules/*.md`

Rules are path-conditioned instructions loaded automatically based on which files are being discussed or edited.

### Fields

| Field | Type | Description |
|-------|------|-------------|
| `paths` | list | Glob patterns that trigger rule loading (e.g., `["**/*.tsx", "components/**/*"]`) |

### Example

```yaml
---
paths:
  - "**/*.tsx"
  - "**/*.jsx"
  - "components/**/*"
---

# React Component Rules
...
```

### Configured Rules

See `docs/rules.md` for the current list of all available rules and their trigger paths.
