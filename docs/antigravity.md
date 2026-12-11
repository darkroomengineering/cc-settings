# Antigravity support

> **Audience:** Google Antigravity desktop app, IDE, and CLI users
> **Purpose:** install, use, and manage the Darkroom configuration
> **Status:** supporting Antigravity reference

## Install

Install and authenticate the Antigravity product you use. The CLI executable is `agy`, with top-level `agy login` (`--no-browser`, `--status`) and `agy logout` subcommands for shell authentication.
[Antigravity CLI setup](https://antigravity.google/docs/cli/using/)

Run these commands from a cc-settings checkout:

```bash
bash setup.sh --target=antigravity --dry-run
bash setup.sh --target=antigravity
bash setup.sh --target=antigravity --status
```

On Windows, use `.\setup.ps1` in place of `bash setup.sh`.
The default `auto` target detects `agy` on `PATH`. Use `--target=all` to select
Claude Code, Codex, and Antigravity together. `--target=both` selects Claude Code and Codex.
Antigravity uses the full package whenever selected. With `--light`, the Claude Code and
Codex profiles still use their usual reduced installation.

With `agy` on `PATH`, setup builds the `darkroom` plugin locally, validates it with
`agy plugin validate`, and registers it via `agy plugin install`. It contains the shared
`AGENTS.md`, an Antigravity rule, shared skills and role agents, lifecycle hooks, and MCP
configuration. Restart Antigravity after installation. [Antigravity plugins](https://antigravity.google/docs/plugins/)

Without `agy`, setup installs portable files under `~/.gemini/config`, including shared skills
under `skills/`, subagents under `agents/`, and global rules under `rules/`. The global
`hooks.json` and `mcp_config.json` use Antigravity's shared configuration format. On POSIX,
setup writes shared MCP configuration with owner-only permissions (`0600`), matching
Antigravity CLI 1.5.29. The adapter and its dependencies live in
`~/.gemini/config/cc-settings-runtime`.

Setup skips a global skill folder, agent, rule, or JSON entry when its destination belongs to
the user. A user-owned `darkroom` plugin or fallback runtime directory stops installation.

### CLI permissions and status line

Setup merges supported command denies into `permissions.deny` and installs the shared status line
command under `statusLine` in `~/.gemini/antigravity-cli/settings.json`, recording the entries it
adds. Simple POSIX command prefixes have an Antigravity equivalent. The installer skips complex
globs, exact command rules, file rules, and Windows command rules because their matches can differ.
The status line renders model, directory/git status, context window bar, turn cache hit ratio,
needs-me counts, cc-settings staleness, and Codex bridge state; toggle it with `/statusline`.
The CLI also offers opt-in `usageIndicators` (`"context"`, `"quota"`, `"reset"`) in `/config`
(`settings.json`, off by default); setup leaves it unset. The desktop app and IDE manage settings
independently.
[Antigravity permissions](https://antigravity.google/docs/permissions/)

## Use the harness

Describe the task in ordinary language to let Antigravity select a skill. Type `/skill-name`
to select a specific workflow. For plugin installs, use the `darkroom:` prefix when Antigravity
lists the skill with that prefix. In the CLI, `/skills reload` refreshes available skills.
Use `/agents` to see roles the host can invoke as subagents. Tools and integrations described
in shared skills depend on the host and your account. [Antigravity skills](https://antigravity.google/docs/skills/)
[Antigravity subagents](https://antigravity.google/docs/subagents/)

The plugin registers Figma and Context7 over Streamable HTTP and tldr over stdio. It also includes
the local Browsee helper when installed. Plugin MCP names have a `darkroom_` prefix.
Authenticate with Figma when prompted.
[Antigravity MCP](https://antigravity.google/docs/mcp/)

## Hook coverage

| Antigravity event | Darkroom behavior |
|---|---|
| `PreToolUse` | Safety Net checks terminal commands. Test Guard checks terminal commands and native edits or writes. The edit guard validates single replacements. Config Guard checks shell writes to Antigravity configuration, Visual Proof checks GitHub submission commands, and Spawn Cap checks repeated subagent invocations. |

Antigravity exposes `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`,
`PostInvocation`, and `Stop`. The adapter reports a tool denial as a successful command
with a JSON `decision: "deny"` response. `PreToolUse` `ask` and `deny` decisions also apply to
tools without static permission resources, prompting for one-time approval in interactive sessions
and denying in headless (`-p`) or autonomous runs. Antigravity fails open when a hook times out,
cannot start, exits nonzero, or returns invalid JSON. Plugin hook support is documented for
the desktop app and CLI. Check your IDE's active hook discovery for your installation.
[Antigravity hooks](https://antigravity.google/docs/hooks/)

Claude Code's `UserPromptSubmit`, `PreCompact`, `PostCompact`, `Notification`,
`PreModelSwitch`, `PostToolUseFailure`, `PostToolBatch`, `SubagentStart`, `SubagentStop`,
`TaskCreated`, `TaskCompleted`, `WorktreeCreate`, `WorktreeRemove`, and `SessionEnd` have
no direct equivalent event. Prompt-time model routing, automatic compaction handoffs, and
worktree cleanup remain host-specific. Freeze, Linear Gate, and the agent-scoped Browser
Guard depend on Claude Code settings or agent tooling. Native multi-edit validation stays
with Antigravity. [cc-settings hook reference](./hooks-reference.md)

## Upgrade, rollback, and uninstall

Run the install command again from an updated checkout to upgrade. Preview first with
`--dry-run`, and check the installed version with `--status`.

```bash
bash setup.sh --target=antigravity --rollback
bash setup.sh --target=antigravity --rollback=TIMESTAMP
bash setup.sh --target=antigravity --uninstall
```

Setup records ownership and backups in `~/.gemini/cc-settings`. Rollback uses the newest backup by
default. An optional timestamp selects a specific backup. With `--target=all`, rollback uses a
shared backup across the three products. Uninstall removes the cc-settings-owned installation
and leaves backups available for rollback. If a managed path has been edited, setup stops on the
conflict and preserves the edit. Keep `agy` available for lifecycle operations that change a plugin
installation, including rollback and uninstall.

The Antigravity CLI version and app/IDE changelog date this repo was last triaged against live in
`upstream/antigravity-manifest.json`.
