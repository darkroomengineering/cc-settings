# Settings Reference

Complete reference for all settings in `settings.json` and related configuration files.

---

## Configuration File Locations

| File | Scope | Contains |
|------|-------|----------|
| `config/*.json` (project repo) | Team-shared, checked into git | Settings fragments (core, mcp, permissions, hooks) composed at install time. The `mcp` fragment is routed to `~/.claude.json`, not `settings.json` |
| `~/.claude.json` | Per-user, machine-local | **All user-scope MCP servers** — team-installed and personal alike — plus user-specific Claude Code state |
| `~/.claude/CLAUDE.md` | Per-user, global instructions | Behavioral instructions loaded into every session |
| `<project>/CLAUDE.md` | Per-project instructions | Project-specific behavioral instructions |

The installer (`setup.sh`) composes the repo's `config/*.json` fragments alphabetically into `~/.claude/settings.json`, making it the global default for all projects. Authoring happens in the individual fragments so PRs touching hooks don't churn permissions diffs. Preview the composed output with `bun run compose`.

### IDE IntelliSense

The composed `settings.json` declares the official Claude Code `$schema` (`https://json.schemastore.org/claude-code-settings.json`). Claude Code validates this URL strictly at startup and skips the entire file if anything else is set, so don't change it. VSCode, Cursor, JetBrains, and any editor with JSON Schema support pick up the canonical schema for autocomplete and validation.

If you author a `~/.claude/settings.json` by hand (without re-running the installer), use the same value:

```json
{
  "$schema": "https://json.schemastore.org/claude-code-settings.json",
  ...
}
```

cc-settings publishes its own extended schemas at `raw.githubusercontent.com/darkroomengineering/cc-settings/main/schemas/` for *non-settings* files: `agent.schema.json`, `skill.schema.json`, `claude-json.schema.json`. They're regenerated from `src/schemas/*.ts` via `bun run schemas:emit` (CI fails if you change a zod source without re-emitting — see `bun run schemas:check`).

---

## Top-Level Settings

### `env`

Since v2.1.251 a project-level `.claude/settings.json` `env` block can no longer set `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_TMPDIR`, or `TMPDIR`/`TMP`/`TEMP`; set those in your shell, user, or managed settings. cc-settings composes into user settings, so its `env` block is unaffected.

Environment variables injected into every Claude Code session.

```json
{
  "env": {
    "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB": "1"
  }
}
```

| Variable | Values | Description |
|----------|--------|-------------|
| `CLAUDE_CODE_EFFORT_LEVEL` | `low`, `medium`, `high`, `xhigh`, `max` | Adaptive thinking depth. While set it overrides `/effort`, `--effort` and saved per-model levels, so cc-settings does not set it; use `/effort` instead, which saves a default per model. See the [model configuration guide](https://code.claude.com/docs/en/model-config#choose-an-effort-level) |
| `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` | `"1"` or unset | Strips credentials from subprocess environments. Security hardening |
| `CLAUDE_AX_SCREEN_READER` | `"1"` or unset | Enable screen-reader mode with flat plain-text rendering; env counterpart of `axScreenReader` / `--ax-screen-reader`. In a settings `env` block it applies only from user, managed or `--settings` settings (v2.1.307) |
| `CLAUDE_AX_PREPARK_MS` | ms (string) or unset | Screen-reader mode: pause with the cursor at the start of a line before writing it. Off by default since v2.1.287; `50` restores the old pause |
| `CLAUDE_CODE_PROCESS_WRAPPER` | wrapper executable path | Corporate launcher: agent view and the background service run every Claude Code self-spawn through this wrapper |
| `CLAUDE_CODE_FORWARD_SUBAGENT_TEXT` | `"1"` or unset | Include subagent text and thinking in `stream-json` output; env counterpart of `--forward-subagent-text` |
| `CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION` | integer (string) | Session-wide cap on WebSearch tool calls (default 200), which stops runaway search loops. Interactive sessions use a refilling budget instead (see the next row) |
| `CLAUDE_CODE_WEB_SEARCH_REFILLS_PER_HOUR` | integer (string) | Refill rate of an interactive session's WebSearch budget (default 100 calls per hour); `0` turns the refill off |
| `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` | integer (string) | Optional per-session cap on subagent spawns; `/clear` resets the budget. Set it explicitly when a fan-out-heavy workflow needs a hard ceiling. |
| `CLAUDE_CODE_MESSAGING_SOCKET` | socket path (read-only) | Set *by* Claude Code, not by you: this session's [cross-session messaging](#cross-session-messaging) inbox socket. Exported before any hook runs, `SessionStart` included, and never inherited from a parent session |
| `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` | integer (string) | Cap on subagents running at the same time (default 20), so one message cannot fan out unbounded background agents |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` | `"1"` or unset | Turns off the progress summaries of running subagents (since v2.1.318, documented v2.1.323). Each summary re-sends the subagent's whole context about every 30 seconds and does not show in transcripts, so this cuts the token cost of long fan-outs; the live progress line goes away. Unset here |
| `CLAUDE_CODE_FULL_SIGN_IN_LINK` | `"1"` or unset | Prints the full sign-in link instead of the short one (v2.1.330), for when the short link shows an error or a script reads values from it. Unset here |
| `CLAUDE_CODE_RESUME_HINT_COMMAND` | command string | Set by a program that launches Claude Code, so the resume hint printed on exit names that program's command (v2.1.323). Unset here |
| `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` | integer (string) | Optional limit on nested subagent depth. cc-settings does not pin it; installs inherit Claude Code's current default. |
| `CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS` | integer ms (string) | Base delay for the backoff when retrying an overloaded (529) request; raise it to back off longer (v2.1.292). Unset here |
| `CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS` | integer ms (string) | Maximum delay for the backoff when retrying an overloaded (529) request; raise it with the base delay to wait out longer overloads (v2.1.296). Accepts up to 300000 (v2.1.323). Unset here |
| `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` | model shortname or full ID | Runs every workflow agent on one model while other subagents keep theirs (v2.1.296). Unset here: workflow agents already get `CLAUDE_CODE_SUBAGENT_MODEL` (Sonnet 5.5) |
| `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` | integer ms (string) | Bounds how long the first non-interactive (`-p`, SDK) turn waits for MCP servers still connecting; `0` = don't wait (v2.1.274). Unset here; set it in a script whose first turn must not block on a slow server |
| `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` | ms (string) or `"0"` | MCP tool calls running longer than this auto-background (default 2 min); set `0` to disable |
| `CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH` | bytes (string) | Truncation limit for OpenTelemetry content attributes (default 60 KB) |
| `CLAUDE_CODE_NO_FLICKER` | `"1"`, `"0"`, or unset | Forces fullscreen (`1`) or classic (`0`); unset honors `tui`. cc-settings leaves this unset so renderer preferences work. See [fullscreen rendering](https://code.claude.com/docs/en/fullscreen). |
| `CLAUDE_CODE_SCRIPT_CAPS` | integer (string) | Bounds per-session hook-script invocations. cc-settings sets `500` to guard against runaway hooks (v2.1.98+) |
| `ENABLE_PROMPT_CACHING_1H` | `"1"` or unset | Asks for the 1-hour prompt cache on EVERY request. Superseded by the typed `promptCacheTtl` / `subagentPromptCacheTtl` settings keys (v2.1.242), which cc-settings sets instead — main conversation `1h`, subagents `5m`. Precedence: `FORCE_PROMPT_CACHING_5M` > `CLAUDE_CODE_[SUBAGENT_]PROMPT_CACHE_TTL` env > the settings keys > this var |
| `SLASH_COMMAND_TOOL_CHAR_BUDGET` | number (string) | Override skill character budget (default: 2% of context window). Not set by default — let it auto-scale |
| `ENABLE_TOOL_SEARCH` | `auto:N` | MCP tool deferral threshold. Tools deferred when descriptions exceed N% of context. cc-settings sets `auto:2`: the threshold is a share of the context window, so on a 1M-window model anything from `auto:4` up (40K) never triggers against the ~34K of MCP schemas a typical install carries. At `auto:2` a fresh session measures 34.8K tokens instead of 85.8K (`/context`), because MCP and deferrable built-in tools load on demand. Per-server opt-out via `alwaysLoad: true` (v2.1.121) |
| `CLAUDE_CODE_DISABLE_1M_CONTEXT` | `"true"` or unset | As of v2.1.223, auto-compaction holds EVERY Claude model with a native 1M window down to 200K (not a fixed model list); set this to opt out. A startup warning appears when auto-compaction is not holding the session to 200K. Since v2.1.287 Opus 4.7+ and Fable get a 1M window by default on Bedrock, Vertex, Foundry and the Claude apps gateway with no `[1m]` suffix; `=1` keeps them at 200K |
| `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT` | `"1"` or unset | v2.1.223 made auto-compact keep sessions on unrecognized model IDs inside the assumed context window; set this to restore the previous unbounded behavior |
| `CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS` | `"1"` or unset | Since v2.1.288, turns off structured outputs. Set it on Mantle or behind a gateway that rejects them, where session titles, memory recall and prompt hooks otherwise fail. cc-settings does not set it |
| `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS` | `"true"` or unset | Suppress git status in system prompt (see also `includeGitInstructions` setting) |
| `CLAUDE_CODE_DISABLE_WEB_FETCH` | `"1"` or unset | Turn off the WebFetch tool (v2.1.285). Unset here |
| `CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK` | `"1"` or unset | `claude ultrareview` asks for workspace trust on a terminal and refuses elsewhere; this skips the check for scripts, as does `--trust-workspace` (v2.1.309). Unset here |
| `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` | `"1"` or unset | Turns off the automatic model switch after a flagged message, which since v2.1.312 also covers model names Claude Code doesn't recognize. Unset here |
| `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT` | `"0"` or unset | On Bedrock, Vertex, Foundry and Mantle, unrecognized model names (custom deployments, inference profile ARNs) get the shorter system prompt since v2.1.312; Since v2.1.330 that also covers unrecognized names containing "sonnet" or "haiku". `=0` gives every model the full one. Unset here |
| `CLAUDE_CODE_MODEL_CATALOG` | `"off"` or unset | On Bedrock, Mantle, Vertex and Foundry, model settings load from a signed file on downloads.claude.ai since v2.1.311; `off` turns that off. Unset here |
| `CLAUDE_CODE_SYNC_SKILLS` | `"1"` or unset | Syncs the claude.ai skills list; with feature-flag fetching off, a session reuses a list up to 10 minutes old that another session on the machine fetched (v2.1.311). Unset here |
| `DISABLE_COMPACT` | `"1"` or unset | Turns compaction off. Since v2.1.311 settings files and a mod's `$.env.set` can only turn it off, never back on, and teammates and `/rewind` respect it. Unset here |
| `CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES` | integer (string) | Cap how many times a timed-out non-streaming fallback request is re-sent (v2.1.285). Unset here |
| `CLAUDE_CODE_DISABLE_CRON` | `"true"` or unset | Disable scheduled cron jobs |
| `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` | milliseconds (string) | Timeout for SessionEnd hooks (default: 1500ms) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | token count (string), `k`/`M` suffixes accepted | Sets the auto-compact window, the size `/context` reports as `Auto-compact window`. Takes the same values as `--autocompact` and warns when a value is out of range or ignored; `k`/`M` suffixes work since v2.1.304, before which `200k` silently set 100K. Unset here |
| `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` | integer (string) | Minimum conversation size for idle compaction (default 200K tokens); see [`idleCompaction`](#idlecompaction) (v2.1.299). Unset here |
| `CLAUDE_CODE_DISABLE_FILE_MENTIONS` | `"1"` or unset | `@` file mentions hand Claude the paths to read with its file tools instead of inlining the files' contents (v2.1.299). Unset here |
| `CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT` | `"1"` or unset | Prompt on an `rm` built at run time inside a shell `-c` script Claude Code can't read; by default such scripts no longer prompt (v2.1.299). Unset here |
| `CLAUDE_CODE_HIDE_CWD` | `"1"` or unset | Hide the working directory in the startup logo (v2.1.119) |
| `DISABLE_UPDATES` | `"1"` or unset | Block all update paths including manual `claude update`. Stricter than `DISABLE_AUTOUPDATER` (v2.1.118) |
| `CLAUDE_CODE_FORK_SUBAGENT` | `"0"` or unset | Fork subagents (`subagent_type: "fork"`) are on by default in the terminal, `claude -p`, the Agent SDK, the desktop app and VS Code (v2.1.302); `"0"` turns them off. `claude mcp serve` never offers them |
| `CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES` | undocumented; only turns summaries on | Not the off switch: use `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` above. In interactive sessions Claude Code forks each running subagent's full context every 30 seconds (server-tuned, 30 to 240 s) and asks the model for a 3-5 word status line (`query_source` `agent_summary`); this variable and the SDK `agentProgressSummaries` option can only turn that on. Each call re-sends the whole subagent transcript, so the cost grows with the number of running subagents and how long they run; users on [anthropics/claude-code#86879](https://github.com/anthropics/claude-code/issues/86879) measured 18 to 26% of their tokens. These calls are not written to transcripts, so `bun run tokens` cannot see them; only an OpenTelemetry export shows them. `CLAUDE_CODE_FORK_SUBAGENT=0` did not stop them in a headless run on 2.1.312. cc-settings leaves both unset, so the progress line stays on |
| `AI_AGENT` | set automatically | Set by Claude Code for subprocesses so `gh` can attribute traffic correctly (v2.1.120) |
| `CLAUDE_EFFORT` | set automatically | Available inside skills as `${CLAUDE_EFFORT}` for effort-aware behavior (v2.1.120) |
| `OTEL_LOG_USER_PROMPTS` | `"1"` or unset | Adds `user_system_prompt` to LLM request spans (v2.1.121). Since v2.1.287 the `user_prompt` event also carries `prompt_text`, a copy of `prompt` for backends that nest dotted keys; mask or drop it wherever you mask `prompt` |
| `ANTHROPIC_BEDROCK_SERVICE_TIER` | `default`, `flex`, `priority` | Sent as `X-Amzn-Bedrock-Service-Tier` to select a Bedrock service tier (v2.1.122) |
| `ANTHROPIC_CUSTOM_MODEL_OPTION` | model ID string | Add a custom entry to the `/model` picker |
| `ANTHROPIC_DEFAULT_MODEL` | model ID string | The model new sessions start on; a `/model` pick still overrides it and persists across restarts, unlike `ANTHROPIC_MODEL` which pins every session (v2.1.236) |
| `CLAUDE_CODE_SESSION_ID` | set automatically | Mirrors the `session_id` passed to hooks; available inside Bash tool subprocesses (v2.1.132) |
| `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` | `"1"` or unset | Opt out of the fullscreen alternate-screen renderer and keep the conversation in the terminal's native scrollback (v2.1.132) |
| `CLAUDE_CODE_FORCE_SYNC_OUTPUT` | `"1"` or unset | Force-enable synchronized output on terminals that auto-detection misses (e.g. Emacs `eat`) (v2.1.129) |
| `FORCE_HYPERLINK` | `"0"` to opt out | Footer PR badges are clickable hyperlinks even when terminal support can't be detected (ssh/tmux); `0` restores plain text (v2.1.217); since v2.1.314 `false`, `no` and `off` also turn hyperlinks off |
| `CLAUDE_CODE_PACKAGE_MANAGER_AUTO_UPDATE` | `"1"` or unset | On Homebrew or WinGet installs, Claude Code runs the upgrade command in the background and prompts to restart (v2.1.129) |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `"1"` or unset | Opt in to `/v1/models` discovery for the `/model` picker on third-party gateways (was automatic 2.1.126–2.1.128) (v2.1.129) |
| `CLAUDE_CODE_ENABLE_FEEDBACK_SURVEY_FOR_OTEL` | `"1"` or unset | Re-enable the session quality survey for enterprises capturing responses through OpenTelemetry (v2.1.136) |
| `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` | integer (string) | Caps consecutive Stop-hook block cycles before the turn ends with a warning (default: 8) (v2.1.143). Also caps consecutive wakes from an `asyncRewake` hook that keeps exiting with code 2 (v2.1.333) |
| `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` | integer (string), ms | How long a `claude -p` run keeps waiting, idle, for background work after its turn ends before it stops it (default: 10 minutes); `"0"` waits with no limit. Separately, SDK sessions now end background commands, monitors and wakeups once the host is gone and no subagent runs (v2.1.333). Unset here |
| `CLAUDE_CODE_POWERSHELL_RESPECT_EXECUTION_POLICY` | `"1"` or unset | Opt out of the new PowerShell `-ExecutionPolicy Bypass` default. Windows only (v2.1.143) |
| `CLAUDE_CODE_PLUGIN_DIR_WATCH` | `"0"` or unset | Headless sessions reload mods in `.claude/skills` when their files change (v2.1.321); `"0"` turns the reload off. Unset here |
| `CLAUDE_CODE_PLUGIN_PREFER_HTTPS` | `"1"` or unset | Clone GitHub plugin sources over HTTPS instead of SSH. For environments without a GitHub SSH key (v2.1.141) |
| `ANTHROPIC_WORKSPACE_ID` | UUID string | Scopes the workload-identity-federation minted token to a specific workspace (v2.1.141) |
| `CLAUDE_CODE_USE_POWERSHELL_TOOL` | `"0"` to opt out, unset for default | Now defaults on for Windows Bedrock/Vertex/Foundry users (v2.1.143) |
| `CLAUDE_CODE_ENABLE_AWAY_SUMMARY` | `"0"` to opt out, unset for default | On by default; produces a session recap on re-entry after background work. Set `=0` to opt out (v2.1.110) |
| `CLAUDE_CODE_ENABLE_AUTO_MODE` | `"1"` or unset | Opt in to auto mode on Bedrock, Vertex, and Foundry for Opus 4.7/4.8 (native on the first-party API) (v2.1.158) |
| `CLAUDE_CODE_SHELL_PREFIX` | shell prefix string | Custom shell prefix for MCP stdio server launches; overrides the default shell used to spawn stdio MCP processes (v2.1.128) |
| `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` | duration (ms) | Idle timeout for remote MCP tool calls; calls that go idle abort with an error instead of hanging (previously stuck for ~5 min) (v2.1.187) |
| `CLAUDE_CODE_SUBAGENT_MODEL` | model shortname (e.g., `sonnet`) | Default model for every subagent — Agent-tool spawns, built-in `Explore`/`Plan`/`general-purpose`, and Agent Teams teammates. Since v2.1.251 it is a *default*, not an override: an agent definition's `model:` and an explicit per-spawn `model` take precedence (before 2.1.251 it overrode both). Main session model is unaffected. cc-settings sets `sonnet` (Claude Sonnet 5) |
| `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` | `"1"` or unset | Apply `CLAUDE_CODE_SUBAGENT_MODEL` (or the main model when unset) to **every** subagent, ignoring per-spawn and agent-definition overrides — the pre-2.1.251 behavior on demand. cc-settings leaves it unset so the per-agent pins in `agents/*.md` hold (v2.1.257) |
| `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` | `"1"` or unset | Enable agent teams — teammates that share a task list and message each other, as distinct from subagents that only report back. Experimental and **disabled by default upstream**; cc-settings sets `"1"`. Without it "no team is set up at session start, no team directories are written, and Claude does not spawn or propose teammates". Enabling it makes teams *available*, not automatic — see `CLAUDE-FULL.md` → "Agent teams" for when to pick one over plain fan-out |
| `CLAUDE_CODE_TMPDIR` | directory path | Overrides the temp directory used for Unix sockets and scratch files; set it shallow to avoid `EADDRINUSE` from over-long socket paths (v2.1.161) |
| `OTEL_LOG_TOOL_DETAILS` | `"1"` or unset | Include custom/MCP command names in OTEL tool spans, and `tool_parameters` in `tool_decision` events; values are redacted unless this is set (v2.1.117; `tool_decision` params added v2.1.157; since v2.1.273 also puts real agent, skill, plugin and MCP server names on cost and token metrics). Since v2.1.307 a `claude_code.safety_event` event also reports each tool call that a permission rule, auto mode, a safety check, a hook or the sandbox stopped, prompted or sent back |
| `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` | `"1"` or unset | Hide Anthropic's bundled skills, workflows, and built-in slash commands from the model. Env counterpart of the `disableBundledSkills` setting (v2.1.169) |
| `CLAUDE_CODE_SAFE_MODE` | `"1"` or unset | Start Claude Code with all customizations disabled (CLAUDE.md, plugins, skills, hooks, MCP servers) for troubleshooting. Env counterpart of the `--safe-mode` flag (v2.1.169) |
| `CLAUDE_CODE_RESTRICTED` | `"1"` or unset | Env counterpart of `--restricted`: removes the tools that run commands or code and `WebFetch` (unless named in `--tools`), keeps file tools inside the working directory, refuses `bypassPermissions`, and ignores user, project, and local settings files — so a restricted session never loads cc-settings (v2.1.248) |
| `SELF_HOSTED_RUNNER_CLIENT_LABEL` | label | Label `claude self-hosted-runner` registers with instead of the hostname; env counterpart of `--client-label` (v2.1.248) |
| `CLAUDE_CODE_DISABLE_NESTED_SESSION_ID` | `"1"` or unset | On a self-hosted runner, set to `1` so a `claude -p` started inside a runner session gets its own session ID instead of sharing the runner session's (v2.1.317) |
| `CLAUDE_CLIENT_PRESENCE_FILE` | file path | Path to a presence file Claude Code touches while active; suppresses mobile push notifications when the desktop client is present (v2.1.181) |
| `API_FORCE_IDLE_TIMEOUT` | `"0"` to opt out, unset for default | Restores a default 5-minute idle timeout on Vertex/Foundry so a stalled stream aborts instead of hanging; set `=0` to opt out (v2.1.169) |
| `CLAUDE_CODE_MAX_RETRIES` | integer (string) | Max API retry attempts on transient failures. Capped at `15` from v2.1.186; the cap is lifted when `CLAUDE_CODE_RETRY_WATCHDOG` is set (v2.1.199). From v2.1.286 one limit covers a whole model call, so with the defaults a failing call sends at most 14 requests |
| `CLAUDE_CODE_RETRY_WATCHDOG` | `"1"` or unset | Keeps retrying transient API failures for long unattended sessions (v2.1.186). As of v2.1.199 also raises the default retry count for non-capacity transient errors to 300 and lifts the `15` cap on `CLAUDE_CODE_MAX_RETRIES` |
| `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS` | integer (string) | Caps how long `CLAUDE_CODE_RETRY_WATCHDOG` waits out 429 and 529 errors (v2.1.295) |
| `CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS` | integer (string) | Ends `CLAUDE_CODE_RETRY_WATCHDOG` retry mode when a usage-limit reset is further away than this, instead of waiting for it (v2.1.301) |
| `CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS` | integer (string) | How often `CLAUDE_CODE_RETRY_WATCHDOG` rechecks a usage limit, so it notices one lifted before its reset (v2.1.305) |
| `CLAUDE_ENABLE_STREAM_WATCHDOG` | `"0"` to disable, unset for default | Streaming idle watchdog — aborts and retries a response stream that produces no events for 5 minutes. **On by default for all providers** as of v2.1.196; set `=0` to disable. Distinct from `CLAUDE_CODE_RETRY_WATCHDOG` (which governs the retry cap, not stream idleness) |
| `OTEL_LOG_ASSISTANT_RESPONSES` | `"1"` / `"0"` / unset | Adds the model's response text to the `claude_code.assistant_response` OTEL log event. **Redacted unless `=1`; when unset it inherits `OTEL_LOG_USER_PROMPTS`** — so deployments already logging prompt content start logging response content on upgrade. Set `=0` to keep prompts-only (v2.1.193) |
| `OTEL_LOG_MANAGED_SETTINGS` | `"1"` or unset | Adds redacted settings and digests to the `claude_code.managed_settings_resolved` OTel event, which otherwise carries only the managed-settings sources and policy helper state (v2.1.274) |
| `MCP_SDK_GENERATION` / `MCP_PROTOCOL_NEGOTIATION` | `"v1"` / `"legacy"` or unset | Opt out of the v2 MCP client and the MCP 2026-07-28 negotiation, the default on every install including Bedrock, Vertex, Foundry, and telemetry-disabled ones: for direct HTTP servers since v2.1.274, for local (stdio) servers since v2.1.292 |
| `CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP` | `"1"` or unset | Opt out of automatic memory-pressure reaping of idle background shell commands (v2.1.193) |
| `CLAUDE_CODE_DISABLE_MOUSE` | `"1"` or unset | Disable mouse capture entirely (including wheel scroll) in the fullscreen renderer; the full-disable companion to `CLAUDE_CODE_DISABLE_MOUSE_CLICKS`. Honored in attached background sessions as of v2.1.203 |
| `CLAUDE_CODE_DISABLE_MOUSE_CLICKS` | `"1"` or unset | Disable mouse click/drag/hover actions while keeping wheel scroll and mouse capture; this does not restore native terminal selection. Use `CLAUDE_CODE_DISABLE_MOUSE=1` to release capture, with wheel scrolling disabled (v2.1.195). |
| `CLAUDE_CODE_ATTRIBUTION_HEADER` | `"0"` to disable, unset for default | Disable the attribution header on direct Anthropic API connections; v2.1.229 fixed auto mode failing on every tool call when this is set |
| `CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION` | `"1"` or unset | Asks for uncompressed model responses, for a proxy or gateway that cuts compressed ones off (v2.1.331). Upstream does not advise it yet for self-hosted runners or Remote Control. Unset here |
| `CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME` | `"1"` or unset | Prevents `claude -p --resume` and `--continue` from executing a tool call deferred by a hook (v2.1.328). Unset here |
| `CLAUDE_CODE_WORKFLOW_PREFIX_STAGGER_MS` | milliseconds (string), `"0"` to disable | Dynamic-workflow fan-outs stagger same-prefix sibling agents so later agents read the cached prompt prefix instead of re-paying it (v2.1.229) |
| `CLAUDE_CODE_ENABLE_TODO_TOOLS` | `"1"` or unset | Restore TodoWrite and TaskCreate/Get/Update/List on Opus 4.8+, Sonnet 5, Fable 5, and Mythos 5, where v2.1.233 removed them. cc-settings strips these tools from its agents instead of setting this |
| `CLAUDE_CODE_TOOL_MEMORY_LIMIT` | bytes (string) | Linux only, opt-in: run Bash tool commands under a memory cgroup so a runaway build can't stall the session (v2.1.233) |
| `CLAUDE_CODE_WEBFETCH_CACHE_TTL_MS` | milliseconds (string) | WebFetch per-URL session cache TTL; default 15 minutes (v2.1.233) |
| `CLAUDE_CODE_PROJECT_DIR_NAME` | short name | For hosts that give each session its own config directory: names the per-project transcript directory (v2.1.234) |
| `CLAUDE_CODE_GOAL_CHECKIN_MINUTES` | minutes (string), `"0"` to opt out | When background tasks keep a `/goal` waiting 30+ minutes, Claude checks in on them instead of waiting indefinitely (v2.1.234) |
| `CLAUDE_CODE_WEBFETCH_DEADLINE_MS` | milliseconds (string), `"0"` to disable | WebFetch fails after 300 seconds on a server that never finishes the response; this overrides the deadline (v2.1.268) |
| `OTEL_METRICS_INCLUDE_REPOSITORY` | `"1"` or unset | Tag OpenTelemetry metrics and events with `vcs.*` repository attributes; commit events also get `vcs.ref.head.*` when `OTEL_LOG_TOOL_DETAILS` is set (v2.1.269) |
| `CLAUDE_CODE_GATEWAY_HINT_HEADERS` | `"1"` or unset | Adds `x-claude-code-request-class`, `x-claude-code-agent-type`, `x-claude-code-prev-tool-durations` and `x-claude-code-compaction` request headers for LLM gateways to route or budget on (v2.1.273), plus `x-claude-code-prompt-id` to group the requests that serve one user prompt (v2.1.283) |
| `CLAUDE_CODE_AUTO_MODE_SERVER` | `"0"` or unset | Auto mode runs its classifier server-side by default (v2.1.278; no classifier overhead billed, `/status` shows an `Auto mode server` row, warns on billed fallback); set `"0"` to run the local, billed classifier instead; since v2.1.281 this also applies on a direct Anthropic API connection, and `"1"` opts in. Since v2.1.319, with telemetry or feature flags off, or behind an LLM gateway, auto mode no longer falls back to the built-in classifier: a call the server can't check is asked about or denied unless this is `"0"`; `"1"` turns the server-side check on behind a gateway even with `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` set (Bedrock, Vertex and Foundry are unchanged) |
| `CLAUDE_CODE_AUTO_MODE_MODEL` | model ID string | The model the client-side auto mode classifier uses; it does not change the model for server-side auto mode (v2.1.302). Unset here |
| `CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT` | `"1"` or unset | In auto mode and `--dangerously-skip-permissions`, the dangerous-`rm` prompt denies the command with a rewrite hint after 2 minutes unanswered so unattended sessions keep going; `"1"` makes it wait indefinitely (v2.1.281). cc-settings' `safety-net.ts` hook blocks those commands before the prompt appears |
| `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` | characters (string) | Raises or lowers the 4,096-character cap on MCP tool descriptions and server instructions for every MCP server in the session (v2.1.280; default 4,096 since v2.1.296); cc-settings leaves it unset because a higher cap spends context on every session |
| `CLAUDE_CODE_SUBAGENT_EFFORT` | `low`, `medium`, `high`, `xhigh`, `max` | Effort for a subagent that nothing else names one for (no frontmatter `effort`, no Agent tool `effort`), instead of inheriting the session's (v2.1.316). Unlike `CLAUDE_CODE_EFFORT_LEVEL` it does not override `/effort`. Unset here, so an agent with no `effort` field keeps the session's depth; `implementer`, `tester` and `deslopper` pin their own |
| `CLAUDE_CODE_DISABLE_ULTRATHINK` | `"1"` or unset | Turns the `ultrathink` keyword off (v2.1.316). Unset here |
| `CLAUDE_CODE_DISABLE_LOOPED_CROSS_CERT_DROP` | `"1"` or unset | Keeps system cross-certificates that certify each other in a loop, for servers whose private CA needs one (v2.1.316). Unset here |
| `CLAUDE_CODE_DISABLE_MCP_TASKS` | `"1"` or unset | Turns MCP tasks off. When an MCP server runs a tool call as a task, Claude Code moves it to the background and reports the result when it finishes; since v2.1.319 this also works without feature-flag fetching (Bedrock, Vertex, Foundry, gateways, `DISABLE_TELEMETRY`). Unset here |
| `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND` | `"1"` or unset | Waits for an MCP task inside its tool call instead of moving it to the background (v2.1.319). Unset here |
| `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` | `"1"` or unset | Stops feature-flag fetching without turning telemetry off; every flag uses its built-in default (v2.1.319). Unset here |
| `CLAUDE_CODE_LOOP_KEEPALIVE` | `"1"` or unset | Since v2.1.319 a self-paced `/loop` ends when a turn finishes without rescheduling, instead of scheduling a fallback wakeup; `"1"` keeps the fallback wakeup. Unset here |
| `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK` | `"1"` or unset | Skips the organization fast-mode check at startup; since v2.1.271 an API rejection of fast mode then stands for the session and its reason is shown instead of re-sending fast requests every turn |
| `CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS` | milliseconds (string) | Extend the LLM gateway `/v1/models` discovery timeout; default 3 seconds (v2.1.269) |
| `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` | integer 1–256 (string) | Raise the Workflow tool's per-run concurrent agent limit (default 16) for inference-bound fan-outs (v2.1.269) |
| `CLAUDE_CODE_BG_TASKS_REPORT_RUNNING` | `"0"` to restore old behavior | Remote and headless sessions now report background agents as still running instead of "waiting for your input"; `0` restores the old report (v2.1.269) |
| `CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS` | milliseconds (string) | Oldest API-error turn `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` will re-run; default 6 hours (v2.1.269) |

> **Note on `ultracode` mode (v2.1.154+)**: Ultracode has Claude plan a [dynamic workflow](https://code.claude.com/docs/en/workflows) for each substantive task. Since v2.1.284 it is its own toggle (Tab in the `/effort` slider, or `/effort ultracode [on|off]`): it does not force `xhigh` and stays on at any effort level, so raise effort separately when the run needs depth. It is **not** a valid value for `CLAUDE_CODE_EFFORT_LEVEL`, the `effortLevel` setting, or the `--effort` flag — set it via `/effort ultracode` in-session, or pass `"ultracode": true` through `--settings` or an Agent SDK control request. Disable workflows entirely with `CLAUDE_CODE_DISABLE_WORKFLOWS=1` or `"disableWorkflows": true`.

### `model`

Default model for all sessions.

```json
{
  "model": "opus"
}
```

| Value | Model | Notes |
|-------|-------|-------|
| `fable` / `claude-fable-5-2` | Claude Fable 5.2 | The step up for hard planning or stuck work, also the composed `advisorModel` and the `planner` pin. Top tier, above Opus 5.5: long-horizon agentic coding, research, and document work. 1M context native at standard rates (no `[1m]` pin needed); cache reads $0.20. Included on Max: draws the shared weekly pool at about 2x the Opus 5.5 rate and is capped at 50% of the weekly limit, then bills extra-usage credits ($8/$40 per Mtok). Effort default `medium`. The `fable` alias resolves to Fable 5.2 from Claude Code v2.1.321; on gateway sessions pick `claude-fable-5-2` in `/model`. Requires Claude Code v2.1.321+. `claude-fable-5-1` ($10/$50) stays selectable by full ID, but a Fable 5.2 session accepts only a Fable 5.2 or Mythos 5.2 advisor. |
| `opus` / `claude-opus-5-5` | Claude Opus 5.5 | **cc-settings default: `claude-opus-5-5`**. `opus` resolves to Claude Opus 5.5 on Anthropic API / claude.ai Max (still Opus 4.6 on Microsoft Foundry; pin the full ID). One tier below Fable at half its per-token price ($4/$20 per Mtok, cache reads $0.20); the pin for `maestro` and `security-reviewer`. Installs with an unmodified `model` follow the default through the three-way merge. 1M context native, no `[1m]` pin. The API effort default is `medium`; cc-settings sets no effort level, so this default applies until you pick one with `/effort`. Requires Claude Code v2.1.280+. `claude-opus-5` ($5/$25) stays selectable by full ID. |
| `claude-sonnet-5-5` | Claude Sonnet 5.5 | The execution tier: `CLAUDE_CODE_SUBAGENT_MODEL` and the Sonnet agents pin this full ID. Same price as Sonnet 5 ($2/$10 per MTok), faster, fewer tokens per task. The pick for `/model` when the pool is tight. |
| `sonnet` | Claude Sonnet 5 | Still Sonnet 5 on Claude Code 2.1.284; pin `claude-sonnet-5-5` for 5.5. 1M context native (no `[1m]` pin needed) |
| `haiku` | Claude Haiku 5.5 | Fastest, lowest cost; 1M context (v2.1.293) |

> **Provider notes**: On Claude Platform on AWS, `opus` resolves to Opus 4.7. On Bedrock, Vertex, and Foundry, `opus` resolves to Opus 4.6 — pin `claude-opus-4-8` explicitly via `ANTHROPIC_DEFAULT_OPUS_MODEL` to get the latest model on those providers.

### `teammateMode`

Controls Agent Teams behavior when enabled.

```json
{
  "teammateMode": "auto"
}
```

| Value | Behavior |
|-------|----------|
| `auto` | Teammates self-coordinate via shared task list |
| `in-process` | Teammates run inside the main process |
| `tmux` | Each teammate gets a tmux pane |
| `iterm2` | Each teammate gets an iTerm2 split (2.1.186; warns if the `it2` CLI is missing) |
| `manual` | Teammates require explicit direction |
| `disabled` | Agent Teams off |

### Cross-session messaging

Added in v2.1.224. One of your Claude Code sessions can send a plain-text message to another — a finding, a status, a decision — using the same `SendMessage` tool that reaches subagents and teammates, with `ListAgents` (`/list-agents`, aliased `/peers`) for discovery. Only text crosses; never conversation history or files.

Available on macOS and Linux (including WSL 2), not native Windows, and not on Bedrock, Claude Platform on AWS, Google Cloud's Agent Platform, or Microsoft Foundry. It also depends on feature-flag evaluation, so `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, or `DISABLE_GROWTHBOOK` can each turn it off as a side effect.

Since v2.1.236, `SendMessage` also takes `notify_when_idle` for same-machine peers: the receiving session sends back one notice when it next goes idle or exits — opt-in, one-shot, and a replacement for polling `ListAgents` or sending "are you done?" messages. Sent without a message body it's a pure subscription that costs the other session nothing.

Since v2.1.271 a message the receiving session holds for approval under its permission-mode policy leaves a trace: headless senders get a delivery notice, and the `SendMessage` result no longer implies the message was read.

Same-machine messages travel over a per-session Unix socket and never touch Anthropic servers. Sessions on your other machines and on Claude Code on the web are **reply-only** — Claude here can answer a message from one, but can't start the exchange — and those messages do route through Anthropic servers. Sessions can only find each other when they see the same filesystem, so a container and its host can't message each other.

| Field | Type | Description |
|-------|------|-------------|
| `crossSessionInbound` | `"accept"` \| `"hold"` \| `"refuse"` | What to do with messages arriving from your other sessions |
| `isolatePeerMachines` | boolean | Require approval before any message leaves this machine |
| `dialogExpiry` | `"60s"` \| `"5m"` \| `"10m"` \| `"never"` | How long a held-message approval dialog waits before dropping it (default `"5m"`) |

**Unset is not `accept`.** With no value in scope, Claude Code decides per message by comparing the two sessions' permission modes: a session that prompts for permissions accepts messages but holds anything sent by a `bypassPermissions` session, and a session that bypasses holds everything except messages from another bypassing session. Held messages surface an approval dialog; `-p` sessions can't show one, so a message held there stays held — start a headless worker with `crossSessionInbound: "accept"` in its `--settings` if it needs to take messages unattended.

Precedence is unusual and worth knowing before you rely on it: a `"refuse"` in **project or local** settings outranks every other source, and `isolatePeerMachines: true` from any scope wins. A checked-in project file can therefore tighten both, but never loosen them.

To turn messaging off entirely, pair the inbound refusal with deny rules — both tools take the bare name, and denying `SendMessage` also removes messaging to subagents and teammates:

```json
{
  "permissions": { "deny": ["SendMessage", "ListAgents"] },
  "crossSessionInbound": "refuse"
}
```

An incoming message is never treated as your consent: it can't answer a permission prompt, can't authorize config or `CLAUDE.md` changes, and a slash command in its text arrives as inert plain text. Each session's inbox socket path is exported as `CLAUDE_CODE_MESSAGING_SOCKET` before any hook runs (`SessionStart` included) and shown in `/status` as `Peer address`. Whether a *sandboxed* Bash command can reach that socket is governed by `sandbox.network.allowUnixSockets` / `allowAllUnixSockets`.

### `attribution`

Controls AI attribution in git commits and PRs. Replaces the deprecated `coauthorship` setting.

```json
{
  "attribution": {
    "commit": "",
    "pr": "",
    "sessionUrl": false
  }
}
```

Empty strings suppress the `commit`/`pr` attribution text. `sessionUrl` (boolean, added 2.1.183) controls the claude.ai session link appended to commits and PRs — empty strings do **not** suppress it, so `false` is required to omit it. Darkroom policy: **no AI attribution** — all three off.

Since v2.1.281, `"attribution": false` hides all of it in one value. cc-settings keeps the object form because older CLI versions skip a settings file that holds the boolean.

### `attributionProject`

Names the session's billing group when a Claude apps gateway configures
`admin.billing_group_tag` (v2.1.327). cc-settings leaves this string unset.

### `statusLine`

Custom status bar displayed in the Claude Code terminal.

```json
{
  "statusLine": {
    "type": "command",
    "command": "bun \"$HOME/.claude/src/hooks/statusline.ts\""
  }
}
```

The `statusline.ts` script displays model name, git branch, context usage percentage, and running subagent counts by model (for example `2 fable · 1 sonnet`).

It also shows a count of what needs you, for example `2 agents · 1 PR · 1 question`, with zero parts left out and the whole segment hidden when all are zero. Agents are the other live Claude Code sessions on this machine (`~/.claude/sessions`). PRs are your open PRs in the current repo (a detached HEAD counts), read from a 60-second cache with one file per directory under `~/.claude/tmp/needs-me-prs/`: when the entry is stale, the one statusline that wins an exclusive claim file starts `needs-me.ts --refresh-prs` in the background, and every render shows the old count, so none waits on `gh`. The count reads `100+` when a full page of 100 PRs comes back. A question is an unanswered AskUserQuestion, or a turn that ended in a prose question, in this session's transcript. `bun run needs-me` prints the full list behind the counts.

♻NN% is the session's prompt-cache hit ratio from the `prompt_cache` payload (v2.1.251+): green ≥80%, yellow ≥50%, red below; `cold` means the cached prefix has expired. Hidden until three requests have been recorded. When cold, the chip appends the diagnosed cause of the last miss from `prompt_cache.last_miss_cause` (v2.1.260), e.g. `♻42% cold ttl_expired_1h`; causes are `system_prompt_changed`, `tools_changed`, `model_changed`, `messages_rewritten`, `ttl_expired_5m`, `ttl_expired_1h`, `likely_server_side`, `unknown`.
### `plansDirectory`

Directory where Claude Code writes plan files. cc-settings does not set it, so plans stay in Claude Code's default location outside the repo and never appear as untracked files in a project. Set it in a project's own `.claude/settings.json` to keep plans in that repo:

```json
{
  "plansDirectory": "./plans"
}
```

| Value | Behavior |
|-------|----------|
| `"./plans"` | Relative to project root. Plans saved to `<project>/plans/` |
| Any path string | Absolute or relative path for plan output |

Setup removes a `plansDirectory` of `./plans` left in `~/.claude/settings.json` by an older cc-settings; any other value is left alone.

### `includeGitInstructions`

Controls whether Claude Code injects its built-in git workflow instructions into the system prompt. Since AGENTS.md and rules/git.md already provide comprehensive git guidance, this is disabled to save ~2K tokens of context.

```json
{
  "includeGitInstructions": false
}
```

### `sandbox`

Sandbox configuration for secure command execution. cc-settings ships with `failIfUnavailable: false` — opt-in per machine once you've confirmed sandbox support (bubblewrap on Linux, native on macOS).

```json
{
  "sandbox": {
    "failIfUnavailable": false
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `failIfUnavailable` | boolean | Exit with error when sandbox is enabled but unavailable (default: false) |
| `enableWeakerNetworkIsolation` | boolean | macOS: weaker network isolation for MITM proxy verification |
| `allowNestedUserNamespaces` | boolean | Linux: let sandboxed commands create user namespaces, for Chromium or rootless podman. This lets them get around the sandbox's file protections; cc-settings leaves it unset (v2.1.305) |
| `filesystem.allowRead` / `allowWrite` | list | Re-allow paths inside `denyRead`/`denyWrite` regions (v2.1.77, v2.1.78) |
| `filesystem.disabled` | boolean | Skip filesystem isolation entirely while keeping network egress control (v2.1.216) |
| `network.allowedDomains` | list | Allowlist of domains sandboxed commands may reach (v2.1.113) |
| `network.deniedDomains` | list | Block specific domains despite broader `allowedDomains` wildcard (v2.1.113) |
| `network.allowManagedDomainsOnly` | boolean | Managed settings only: block non-allowed domains instead of prompting |
| `network.strictAllowlist` | boolean | Deny hosts that aren't on the allowlist outright instead of prompting, turning the allowlist from advisory into enforcing (v2.1.219) |
| `network.tlsTerminate` | object | Proxy terminates TLS itself so it can substitute masked credentials into request headers/bodies. Required by any `credentials` entry with `mode: "mask"`; empty object `{}` is the documented enabling form (v2.1.199) |
| `credentials.files` | list | Deny or mask sandboxed reads of credential files: `[{ "path": "~/.aws/credentials", "mode": "deny" }]` (v2.1.187); `mode: "mask"` added v2.1.221 |
| `credentials.envVars` | list | Unset or mask secret env vars before each sandboxed command: `[{ "name": "GITHUB_TOKEN", "mode": "deny" }]` (v2.1.187); `mode: "mask"` added v2.1.199 |
| `credentials.allowPlaintextInject` | boolean | Let the proxy inject real credential values into unencrypted (non-TLS) requests |
| `credentials.awsPairs` | list | Which env-var trio forms an AWS credential pair, so the proxy can re-sign SigV4 requests: `[{ "accessKeyIdVar": "...", "secretAccessKeyVar": "...", "sessionTokenVar": "..." }]` (v2.1.224) |
| `credentials.sigv4` | object | What to do with SigV4 request kinds that cannot be re-signed — `streaming`, `presigned`, `sigv4a`, each `"deny"` (default) or `"passthrough"` (v2.1.224) |
| `network.allowUnixSockets` | list | Unix socket paths a sandboxed command may connect to |
| `network.allowAllUnixSockets` | boolean | Allow every Unix socket (on Linux this skips the seccomp filter entirely) |
| `bwrapPath` | string | Linux/WSL: managed override for the bubblewrap binary location (v2.1.133) |
| `socatPath` | string | Linux/WSL: managed override for the socat binary location (v2.1.133) |

`credentials` is the dedicated block for keeping secrets out of sandboxed Bash commands — file paths are denied or masked for reads (same enforcement as `filesystem.denyRead`) and env vars are unset or masked per-command. There is no built-in deny list, so only listed entries are restricted, and entries merge across settings scopes (any scope can add restrictions, none can remove them); when the same name/path is listed `"deny"` in any scope, `"deny"` wins over `"mask"`.

`mode: "mask"` (env vars: v2.1.199; files: v2.1.221) shows sandboxed commands a per-session sentinel value instead of the real secret. The sandbox proxy substitutes the real value back in only on egress to the hosts in `injectHosts` (each of which must also be covered by `network.allowedDomains`; with no `injectHosts`, the value is substituted on every allowed domain). Masking has a hard requirement on `network.tlsTerminate` — without it the sentinel reaches the server unchanged and auth fails closed. `mask` entries, `network.tlsTerminate`, and `credentials.allowPlaintextInject` are honored only from user settings, managed settings, or `--settings`; they are ignored in a repo's `.claude/settings.json`. File masking is Linux/WSL only — on macOS a `mask` file entry behaves as `deny` while filesystem isolation is on.

For files, an optional `extract` regex (with a capture group) replaces only the matched group with the sentinel, so structured files (`.netrc`, JSON, YAML) stay parseable — without it the entire file body becomes one sentinel:

```json
{ "path": "~/.config/gh/hosts.yml", "mode": "mask", "extract": "oauth_token:\\s*(\\S+)", "injectHosts": ["api.github.com"] }
```

`decode: "jwt"` (v2.1.224, files and env vars) masks a JWT-shaped secret with a *synthetic* JWT instead of an opaque sentinel, so tools that parse the token structurally keep working. Add `maskClaims` to replace only named string claims inside the payload and leave the rest readable. On files, omitting `extract` alongside `decode: "jwt"` applies a built-in JWT pattern, masking every JWT in the file:

```json
{ "name": "SUPABASE_SERVICE_KEY", "mode": "mask", "decode": "jwt", "maskClaims": ["sub", "role"] }
```

**Both fail open.** If the value doesn't verify as a JWT, or none of `maskClaims` is present as a string claim, Claude Code skips the entry and leaves the real secret visible inside the sandbox with only a console warning. Set `onExtractNoMatch` to `"deny"` or `"error"` if a silent unprotected secret isn't acceptable.

AWS credentials get dedicated handling because SigV4 signs requests with the secret itself — a masked secret produces a signature the upstream service rejects. Declare the pair in `credentials.awsPairs` and the proxy re-signs on egress with the real key. The conventional `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN` trio is registered implicitly unless a configured pair already claims one of those names. A pair only registers when **both** the key-id and secret vars are whole-value `mode: "mask"` entries (no `extract`, no `decode`) — masking only the secret logs a warning and signs requests that fail upstream. Streaming, presigned, and SigV4a requests can't be re-signed at all; `credentials.sigv4` decides whether they're denied (default) or forwarded unmodified to fail upstream instead.

For a process-wide scrub of Anthropic/cloud credentials regardless of sandboxing, use `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` instead.

### `spinnerVerbs`

Customizes the animated spinner text shown while Claude is processing.

```json
{
  "spinnerVerbs": {
    "mode": "replace",
    "verbs": ["Analyzing", "Architecting", "Building", "Crafting", "Debugging", "..."]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `mode` | `"replace"` or `"append"` | `replace` overrides default verbs entirely; `append` adds to them |
| `verbs` | list of strings | Present-participle verbs shown in the spinner (e.g., "Analyzing", "Building") |

> **Known limitation:** `verbs` is an array default nested inside an already-present `spinnerVerbs` block — new verbs added here in a future release do NOT propagate to existing installs on re-install (the merger keeps the user's on-disk array wholesale). See [Known limitation: array-valued defaults](#known-limitation-array-valued-defaults-inside-an-already-present-block-dont-propagate) below.

### `spinnerTipsOverride`

Suppress the built-in spinner tips, or (v2.1.247) add your own to the rotation.

```json
{
  "spinnerTipsOverride": {
    "excludeDefault": true,
    "label": "Darkroom tip",
    "tips": [
      "Run /dr-review before opening a PR",
      { "id": "cache-hint", "text": "Long break? The 1h prompt cache keeps the main conversation warm", "cooldownSessions": 5, "priority": 2 }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `excludeDefault` | boolean | When `true`, skips Claude Code's built-in tip rotation. Useful for cleaner CI output or recordings |
| `tips` | array | v2.1.247 — up to 200 entries; each a plain string or `{id, text, cooldownSessions?, priority?}`. An `id` keys the tip's cooldown history so it survives reordering |
| `tipsFile` | string | v2.1.247 — absolute or `~/` path to a JSON file of the same entries (≤256 KB), read once per process |
| `label` | string | v2.1.247 — prefix shown before your tips (default `Tip`), ≤40 chars |

Object tips, `tipsFile`, and `label` are honored from user, `--settings`, and managed scopes only; project and local settings contribute plain string tips.

### `modelOverrides`

Maps model picker entries to custom provider model IDs (e.g., Bedrock ARNs, Vertex endpoints).

```json
{
  "modelOverrides": {
    "opus": "arn:aws:bedrock:us-west-2:...:foundation-model/anthropic.claude-opus-4-8",
    "sonnet": "arn:aws:bedrock:us-west-2:...:foundation-model/anthropic.claude-sonnet-5"
  }
}
```

### `autoMemoryDirectory`

Custom directory for auto-memory storage.

```json
{
  "autoMemoryDirectory": "./memory"
}
```

### `worktree`

Configuration for git worktree operations.

```json
{
  "worktree": {
    "baseRef": "fresh",
    "sparsePaths": ["src/", "packages/shared/"]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `baseRef` | `"fresh"` \| `"head"` | What `--worktree`, `EnterWorktree`, and agent-isolation worktrees branch from. `fresh` (default since v2.1.133) → `origin/<default-branch>`. `head` → local `HEAD` (the 2.1.128–2.1.132 default). Use `head` to keep unpushed commits in new worktrees |
| `bgIsolation` | `"none"` | Lets background sessions edit the working copy directly without `EnterWorktree`. For repos where worktrees are impractical (v2.1.143) |
| `sparsePaths` | list | Directories to check out in each worktree via git sparse-checkout. Useful for large monorepos |

### `skillOverrides`

Hide or trim individual skills from the model and the `/` slash-command picker (v2.1.129 — fully functional in 2.1.129+; earlier versions silently no-op'd).

```json
{
  "skillOverrides": {
    "noisy-skill": "off",
    "experimental-skill": "user-invocable-only",
    "verbose-skill": "name-only"
  }
}
```

| Value | Effect |
|-------|--------|
| `"off"` | Hide entirely — invisible to the model and to `/` |
| `"user-invocable-only"` | Hide from the model; user can still invoke via `/` |
| `"name-only"` | Visible to the model but with the description collapsed to just the name |

### `parentSettingsBehavior`

Admin-tier key (v2.1.133). Controls whether the SDK's `managedSettings` (the "parent" tier) participates in the standard policy merge.

```json
{
  "parentSettingsBehavior": "merge"
}
```

| Value | Effect |
|-------|--------|
| `"first-wins"` | Default — managed settings take precedence and shadow downstream tiers |
| `"merge"` | Opt managed settings into the standard merge logic alongside team/user tiers |

### `prUrlTemplate`

Point the footer PR badge at a custom code-review URL instead of github.com (v2.1.119).

```json
{
  "prUrlTemplate": "https://reviews.your-host.example/{owner}/{repo}/pull/{number}"
}
```

Substitutes `{host}`, `{owner}`, `{repo}`, `{number}`, and `{url}` from the `gh`-reported PR URL.

### `showThinkingSummaries`

Show inline thinking summaries (the model's pre-action reasoning) in the conversation. cc-settings ships `true`. Set `false` to hide.

```json
{ "showThinkingSummaries": true }
```

### `autoScrollEnabled`

Auto-scroll to the bottom of the conversation as new output streams in (v2.1.102). Disable to keep the viewport pinned to wherever the user scrolled.

```json
{ "autoScrollEnabled": false }
```

### `spellcheck`

Underline misspelled words in the prompt input as you type, using whichever of `aspell`, `hunspell`, or `ispell` is installed (v2.1.235). Off by default; cc-settings doesn't set it. The schema accepts `boolean | object` because upstream hasn't pinned the value shape yet.

```json
{ "spellcheck": true }
```

### `respondToBashCommands`

Whether `!`-prefixed bash command output automatically triggers a Claude response (v2.1.186). Defaults to `true` — Claude reacts to the output as if you'd asked about it. Set `false` to restore the prior behavior, where the output is inserted silently and Claude waits for your next prompt.

```json
{ "respondToBashCommands": false }
```

### `changelogUrl`

Override the URL `/release-notes` fetches the changelog from. Useful for enterprise mirrors or third-party gateway deployments.

```json
{ "changelogUrl": "https://internal.example.com/claude-code/CHANGELOG.md" }
```

### `disableAllHooks`

Master kill-switch for the entire hooks subsystem. When `true`, no hook of any event type fires. Useful for debugging or running Claude Code in a stripped-down environment.

```json
{ "disableAllHooks": true }
```

**Caveat:** Disabling hooks wholesale also silences `/goal` (which is implemented as a Stop hook) and the cc-settings `tool-cadence` / `delegation-detector` delegation guardrails. If `verify-hooks` warns you about suspicious hooks, remove the suspicious entries surgically rather than flipping this kill switch — see SECURITY.md "Don't disable hooks wholesale" for the full guidance.

### `disableAutoMode`

Disable auto-mode entirely (admin-tier). Once set, `/auto` and the auto-mode permission flow are unavailable in this profile.

```json
{ "disableAutoMode": "disable" }
```

### `disableBypassPermissionsMode`

Disable the `bypassPermissions` mode (admin-tier). With this set, `--permission-mode bypassPermissions` and the in-session shortcut are rejected — a hard guardrail for managed deployments.

```json
{ "disableBypassPermissionsMode": "disable" }
```

### `skipDangerousModePermissionPrompt`

Skip the confirmation prompt shown before entering bypass-permissions mode (via `--dangerously-skip-permissions` or `defaultMode: "bypassPermissions"`). **Ignored when set in project settings** (`.claude/settings.json`) so an untrusted repo can't auto-bypass the prompt.

```json
{ "skipDangerousModePermissionPrompt": true }
```

### `effortLevel`

Persist the effort level across sessions — the `settings.json` counterpart of the `CLAUDE_CODE_EFFORT_LEVEL` env var (cc-settings sets neither). Values: `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`. The official docs for this key list only the first four, but the env var and real live configs also persist `"max"` — our schema accepts it as a superset so a live `settings.json` validates.

```json
{ "effortLevel": "high" }
```

Since v2.1.251 `/effort` saves the chosen level **per model**, so each model keeps its own setting when you switch; `s` in the `/effort` picker changes effort for the current session only, matching `/model` (v2.1.257). `--effort` lifts a new model's default-effort hold for that session only rather than permanently (v2.1.257). cc-settings sets no effort level, so each model starts from its own default until you pick one.

### `disableSkillShellExecution`

Disable the Skill tool's ability to run inline shell commands (v2.1.98). Skills can still load text and prompt the model, but `bun ~/.claude/...` invocations from within a skill are blocked.

```json
{ "disableSkillShellExecution": true }
```

### `disableBundledSkills`

Hide Anthropic's *bundled* skills, workflows, and built-in slash commands from the model (v2.1.169). Affects only the upstream-shipped set — cc-settings' own skills, agents, and rules are unaffected. Useful when the bundled surface competes with project skills for the selector's attention. The env var `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1` is the per-session counterpart.

```json
{ "disableBundledSkills": true }
```

### `disableDeepLinkRegistration`

Disable Claude Code's deep-link URL handler registration on first launch (v2.1.103). Use in environments where the OS-level handler would conflict with another tool.

```json
{ "disableDeepLinkRegistration": true }
```

### `channelsEnabled` / `allowedChannelPlugins`

Channels are the team-distribution mechanism for plugins and managed configuration (v2.1.107 enterprise, expanded to console API key auth in v2.1.128). `channelsEnabled: true` opts an org into channel features. `allowedChannelPlugins` is the allowlist of plugin identifiers that channel admins can push.

```json
{
  "channelsEnabled": true,
  "allowedChannelPlugins": ["org/baseline-config", "org/reviewer-pack"]
}
```

### `allowedMcpServers` / `deniedMcpServers`

Managed MCP server policy lists (v2.1.112). Patterns are matched against MCP server URLs / identifiers. Use for enterprise allowlisting; supports scheme wildcards (e.g., `https://*.internal.example.com`).

Since v2.1.259 these lists govern only servers **users add**: user, project, and local config, `--mcp-config`, agent frontmatter, plugins, and claude.ai connectors. Servers the organization itself delivers through `managedMcpServers` or `managed-mcp.json` bypass them. Since v2.1.305 `allowedMcpServers` also stops filtering `managed-mcp.json` stdio servers that use `${VAR}` only in `env`, while `deniedMcpServers` still blocks them, so list one there to keep it off. Since v2.1.318 a `deniedMcpServers` URL entry also blocks Anthropic-provided servers whose upstream URL matches, and connectors in cloud sessions and on self-hosted runners, which receive the connector's own URL; anywhere else, deny a connector by name. Since v2.1.330 a name entry hides only the claude.ai connector with that name, not others that share its URL; to block every connector at a URL, deny the exact URL.

```json
{
  "allowedMcpServers": ["https://*.internal.example.com", "claudeai-proxy"],
  "deniedMcpServers": ["http://*"]
}
```

### `managedMcpServers`

Managed setting (v2.1.259) that delivers HTTP/SSE MCP servers from the organization. The value is an object keyed by server name in the `.mcp.json` `mcpServers` shape, using `type` (not Claude Desktop's `transport`, and not its array form). It is honored only from managed settings and ignored from every other scope. Servers listed here are not filtered by `allowedMcpServers` / `deniedMcpServers`.

```json
{
  "managedMcpServers": {
    "internal-docs": { "type": "http", "url": "https://mcp.internal.example.com/docs" }
  }
}
```

### `allowAllClaudeAiMcps`

Managed setting (v2.1.149) that loads the claude.ai cloud MCP connectors alongside the locally-configured `managed-mcp.json`. Set `true` when an org wants the full claude.ai-distributed MCP catalogue in addition to its own allow/deny lists.

```json
{ "allowAllClaudeAiMcps": true }
```

### `enabledMcpjsonServers` / `disabledMcpjsonServers`

Per-server policy lists for MCP servers declared in project-level `.mcp.json` files. Values are server names (not URL patterns — that's `allowedMcpServers` / `deniedMcpServers`). Use to approve or reject specific entries from a checked-in `.mcp.json` without editing it.

```json
{
  "enabledMcpjsonServers": ["memory", "github"],
  "disabledMcpjsonServers": ["filesystem"]
}
```

### `cleanupPeriodDays`

Retention window (days) for session transcripts and orphaned subagent worktrees. Default `30`, minimum `1`; upstream rejects `0` with a validation error. Increase if you rely on past-chat search or long-window analysis; decrease to reclaim disk. To disable transcript writes entirely, set the `CLAUDE_CODE_SKIP_PROMPT_HISTORY` env var instead.

```json
{ "cleanupPeriodDays": 180 }
```

### `desktopSessionCleanupPeriodDays`

Caps the retention exemption for sessions written by Claude Desktop or Cowork. Since v2.1.248 the transcript cleanup keeps desktop-written sessions while they are still in the app (unless an org policy manages retention); this key bounds that exemption in days. Minimum `1`.

```json
{ "desktopSessionCleanupPeriodDays": 90 }
```

### `timeFormat` / `timeZone`

Clock format and zone for the turn-end clock and transcript-view timestamps (v2.1.257). `timeFormat` is `"12h"`, `"24h"`, `"24h-utc"`, or a strftime pattern; `timeZone` is an IANA zone name. Both also live in `/config` as "Time format".

```json
{ "timeFormat": "24h", "timeZone": "America/Argentina/Buenos_Aires" }
```

### `feedbackSurveyRate`

Sampling rate (0.0–1.0) for the in-session feedback survey (v2.1.106, enterprise). Set `0` to disable the prompt entirely. The OTel equivalent is gated by `CLAUDE_CODE_ENABLE_FEEDBACK_SURVEY_FOR_OTEL` (v2.1.136).

```json
{ "feedbackSurveyRate": 0 }
```

### `feedbackDrafts`

Control Claude-drafted feedback via the `SendFeedback` tool (v2.1.247). `"notify"` (default) shows a card when Claude queues a draft, `"quiet"` drafts silently with a footer count, `"off"` removes the tool. User or managed scope; drafts are only ever sent from `/feedback` after your review.

```json
{ "feedbackDrafts": "quiet" }
```

### `promptCacheTtl` / `subagentPromptCacheTtl`

Prompt-cache lifetime per scope (v2.1.242): `"5m"` or `"1h"`. `promptCacheTtl` covers the main conversation and its inline helpers; `subagentPromptCacheTtl` covers subagents, workflows, compaction, and other background requests. cc-settings sets `1h` / `5m`: the main conversation stays warm across breaks while fan-outs skip the higher 1h cache-write rate. This replaced the blanket `ENABLE_PROMPT_CACHING_1H` env var in cc-settings v15.2.0.

```json
{ "promptCacheTtl": "1h", "subagentPromptCacheTtl": "5m" }
```

### `idleCompaction`

Idle compaction (v2.1.299, on by default): a terminal conversation of 200K+ tokens left idle for about 54 minutes is compacted before its one-hour prompt cache expires, so the next message does not reprocess the whole context. `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` changes the 200K minimum; `false`, or the `Idle compaction` row in `/config` (v2.1.302), turns it off. cc-settings leaves it on. It rarely fires alongside the compaction-trigger plugin, which requests a verbatim compaction near 150K; past 200K (a long Fable session) idle compaction writes a normal summary, not a verbatim one.

```json
{ "idleCompaction": false }
```

### `modelPicker`

Curate the `/model` picker (v2.1.242): an ordered `options` array of `{model, label?, description?}` rows, plus `replaceBuiltInOptions` to show only your rows. `model` accepts anything `--model` accepts, including Bedrock/Vertex/Foundry IDs. User, `--settings`, or managed scope only — the highest source supplies the whole lineup; project and local settings are ignored.

```json
{
  "modelPicker": {
    "options": [{ "model": "claude-opus-5-5", "label": "Opus (default)" }]
  }
}
```

### `keybindingFlavor`

Inert since v2.1.261: the prompt's word-editing keys now always match Bash (Ctrl+W deletes back to whitespace, Alt+F and Alt+D stop at word end, punctuation separates words). The key is still accepted so files written for v2.1.238–v2.1.260 keep parsing; remove it at leisure.

### `bashOutputMaxChars`

How many characters of Bash output the model receives inline before the remainder is saved to a file (v2.1.261). Maximum 128000. Raise it when a command's tail is what you need and the file round-trip costs a turn. Its sibling `taskOutputMaxChars` stopped doing anything in v2.1.277, when the TaskOutput tool was removed: Claude reads a background task's output file with Read, and `TASK_MAX_OUTPUT_LENGTH` is inert too.

```json
{ "bashOutputMaxChars": 64000 }
```

### `syncClaudeAiSkills` / `syncClaudeAiPlugins`

Since v2.1.275 a terminal session signed in with a claude.ai account receives the skills and plugins enabled on that account. Set either to `false` to keep a machine on its local set only. cc-settings does not set them; the installed skill library is local and the account sync adds to it.

```json
{ "syncClaudeAiSkills": false, "syncClaudeAiPlugins": false }
```

### `pluginConfigs["agents-md@builtin"]` — project instructions

Since v2.1.277 the built-in `agents-md` plugin reads a project's `AGENTS.md` (and `.claude/AGENTS.md`) as project instructions, framed exactly like a `CLAUDE.md`, whenever the working directory and the directories above it hold no `CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md`. `~/.claude/CLAUDE.md`, managed `CLAUDE.md`, and `.claude/rules/` do not count and keep loading alongside. A `Read` under a subdirectory attaches that directory's `AGENTS.md`, and `claudeMdExcludes` patterns apply to these files too. The `/config` row "Project instructions" sets the mode; the settings key (user or managed settings only) is:

```json
{ "pluginConfigs": { "agents-md@builtin": { "options": { "instructionFiles": "claude-md-or-agents-md" } } } }
```

| Value | Reads |
|---|---|
| `claude-md-or-agents-md` | `CLAUDE.md` files, or `AGENTS.md` files when the project has none (default) |
| `claude-md-and-agents-md` | Both, each directory's `CLAUDE.md` first; an `AGENTS.md` a `CLAUDE.md` already imports or symlinks is not read twice |
| `claude-md` | `CLAUDE.md` only, as before v2.1.277 |
| `managed-only` | Only the organization's managed `CLAUDE.md` and auto memory |

cc-settings leaves the default. An `AGENTS.md` read this way is not listed in `/memory` or `/context` and does not fire `InstructionsLoaded` hooks; the session prints `no CLAUDE.md found; AGENTS.md loaded: <path>` instead. Since v2.1.281 it also works on Bedrock, Vertex, Foundry, LLM gateways, and with telemetry disabled. Support is absent under `disableAllHooks` or `allowManagedHooksOnly`, and in the first session after the upgrade; there, keep a one-line `CLAUDE.md` holding `@AGENTS.md`. A project that still has a `CLAUDE.md` gets a hint from the SessionStart banner; `/cc migrate` renames it.

### `modelPricing`

Managed-only (v2.1.243): an organization's contracted per-model rates and discount multiplier, used by `/cost`, the status line, and telemetry cost figures instead of list price. No public shape is documented; the schema keeps it loose. Since v2.1.271 the `multiplier` may also exceed 1, up to 10, for marked-up internal chargeback rates.

## Complete settings.json key reference

Every top-level key typed by `src/schemas/settings.ts` — one row per key, no more and no fewer. `tests/docs-settings-keys.test.ts` fails the build if this table and the schema diverge in either direction, so "complete" is enforced rather than asserted. The Class and Description columns are hand-written on purpose: they carry judgment a schema can't emit, which is why this table is checked rather than generated.

Class column: **G** = General, **E** = Enterprise/Managed, **A** = Auth/Provider, **U** = UX.

| Key | Type | Class | Description |
|-----|------|-------|-------------|
| `$schema` | string | G | JSON Schema URL for editor IntelliSense |
| `additionalMarketplaces` | object | E | Friendlier alias for `extraKnownMarketplaces` (v2.1.232) |
| `advisorModel` | string | G | Stronger model the session consults mid-turn via the advisor server tool; `/advisor <model>` persists here (v2.1.98). Alias or full ID; advisor ≥ executor capability is validated at runtime. cc-settings sets `claude-fable-5-2`, the one advisor every model it runs accepts. See `docs/agent-models.md` "Advisor" |
| `agent` | string | G | Default agent name for subagent invocations; also honored by `claude agents` dispatched sessions (v2.1.157) |
| `allowAllClaudeAiMcps` | boolean | E | Load claude.ai cloud MCP connectors alongside managed-mcp.json (v2.1.149) |
| `allowClaudeInChromeWithManagedMcp` | boolean | E | Let `claude --chrome` run alongside an exclusive `managed-mcp.json` (v2.1.282) |
| `allowManagedHooksOnly` | boolean | E | Block user-defined hooks; only managed hooks run |
| `allowManagedMcpServersOnly` | boolean | E | Block user-defined MCP servers |
| `allowManagedPermissionRulesOnly` | boolean | E | Block user-defined permission rules |
| `allowedChannelPlugins` | string[] | E | Allowlist of plugin identifiers channel admins can push (v2.1.107) |
| `allowedHttpHookUrls` | string[] | E | Allowlist of HTTP endpoints hooks may call |
| `allowedMarketplaces` | string[] | E | Friendlier alias for `strictKnownMarketplaces` (v2.1.232) |
| `allowedMcpServers` | string[] | E | Managed allowlist for user-added MCP servers (v2.1.112; org-delivered servers bypass it since v2.1.259) |
| `allowedProviders` | string[] | E | Limit which API providers the machine may use: Anthropic API, a custom endpoint, Bedrock, Mantle, Vertex AI, Foundry, Claude Platform on AWS, or a Cloud gateway (v2.1.285) |
| `alwaysThinkingEnabled` | boolean | G | Always show extended thinking even on short turns |
| `apiKeyHelper` | string | A | Shell command that emits an Anthropic API key |
| `attribution` | object \| `false` | G | AI attribution in git commits/PRs (`commit`, `pr` string fields; `sessionUrl` boolean — `false` omits the claude.ai session link, v2.1.183); `false` hides all attribution (v2.1.281) |
| `attributionProject` | string | G | Session billing group for Claude apps gateways that configure `admin.billing_group_tag` (v2.1.327) |
| `autoMemoryDirectory` | string | G | Custom directory for auto-memory storage (v2.1.101) |
| `autoMemoryEnabled` | boolean | G | Enable/disable the auto-memory system |
| `autoMode` | object | G | Auto-mode classifier rules: `environment`, `allow`, `soft_deny`, `hard_deny` prose arrays (see [`autoMode`](#automode)) |
| `autoScrollEnabled` | boolean | U | Auto-scroll to bottom as output streams in (v2.1.102) |
| `autoUpdatesChannel` | `"stable"` \| `"latest"` | G | Release channel to track for automatic updates |
| `availableModels` | string[] | E | Restrict the model picker to this list |
| `availableModelsMatch` | string | E | `"exact"`: an `availableModels` entry allows only the model version it names, so new releases stay blocked until listed (v2.1.283) |
| `awaySummaryEnabled` | boolean | U | Show a session recap on re-entry after background work |
| `awsAuthRefresh` | string | A | Shell command called to refresh AWS credentials |
| `awsCredentialExport` | string | A | Shell command that exports AWS credential env vars |
| `axScreenReader` | boolean | U | Screen-reader mode: flat plain-text rendering without borders or animations; also `--ax-screen-reader` or `CLAUDE_AX_SCREEN_READER=1` (v2.1.208). Since v2.1.307 it applies only from user, managed or `--settings` settings, not project settings |
| `bashEditDiffEnabled` | boolean | G | Append a diff of the files a Bash command changed to the Bash tool result when Bash handles file edits (v2.1.269) |
| `bashOutputMaxChars` | integer ≤ 128000 | G | Characters of Bash output the model receives inline before the rest is saved to a file (v2.1.261) |
| `blockedMarketplaces` | string[] | E | Marketplace IDs users cannot install from |
| `changelogUrl` | string | G | Override the URL `/release-notes` fetches from |
| `channelsEnabled` | boolean | E | Opt into channel-based plugin distribution (v2.1.128) |
| `claudeMd` | string | E | Managed system-prompt override (replaces CLAUDE.md lookup) |
| `claudeMdExcludes` | string[] | G | Glob patterns for CLAUDE.md files to exclude |
| `cleanupPeriodDays` | integer ≥ 1 | G | Retention window for transcripts and orphaned worktrees (default 30) |
| `companyAnnouncements` | string[] | E | Banner messages shown at session start |
| `crossSessionInbound` | `"accept"` \| `"hold"` \| `"refuse"` | G | What this session does with messages arriving from your other sessions. Unset is **not** `accept` — see [cross-session messaging](#cross-session-messaging) (v2.1.224) |
| `defaultShell` | `"bash"` \| `"powershell"` | G | Shell used by the Bash tool |
| `deniedMcpServers` | string[] | E | Managed blocklist of MCP server URLs/identifiers (v2.1.112) |
| `deniedModels` | string[] | E | Block these models even when `availableModels` allows them (v2.1.283) |
| `desktopSessionCleanupPeriodDays` | integer ≥ 1 | G | Caps the retention exemption for Claude Desktop/Cowork-written sessions (v2.1.248) |
| `dialogExpiry` | `"60s"` \| `"5m"` \| `"10m"` \| `"never"` | U | How long an unanswered approval dialog stays open before Claude Code drops it (default `"5m"`) (v2.1.224) |
| `disableAgentView` | boolean | E | Hide the agent-activity panel in the TUI |
| `disableAllHooks` | boolean | G | Master kill-switch for the entire hooks subsystem |
| `disableAutoMode` | `"disable"` | E | Disable auto-mode entirely (admin-tier) |
| `disableBundledSkills` | boolean | G | Hide Anthropic's bundled skills, workflows, and built-in slash commands from the model (v2.1.169; env counterpart `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS`) |
| `disableBypassPermissionsMode` | `"disable"` | E | Disable bypassPermissions mode (admin-tier) |
| `disableDeepLinkRegistration` | boolean | G | Disable deep-link URL handler registration on first launch (v2.1.103) |
| `disableRemoteControl` | boolean | E | Prevent remote-control / programmatic session takeover |
| `disableSkillShellExecution` | boolean | G | Block Skill tool inline shell execution (v2.1.98) |
| `disabledMcpjsonServers` | string[] | G | Blocklist for project .mcp.json server names |
| `editorMode` | `"normal"` \| `"vim"` | U | Input editor keybindings |
| `effortLevel` | `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` | G | Persist effort level across sessions (counterpart of `CLAUDE_CODE_EFFORT_LEVEL`; `max` is a superset beyond the key's docs) |
| `emojiCompletionEnabled` | boolean | U | Emoji shortcode autocomplete in the prompt input (`:heart:` → ❤️); `false` disables (v2.1.217) |
| `enableAllProjectMcpServers` | boolean | G | Auto-enable every server listed in .mcp.json |
| `enabledMcpjsonServers` | string[] | G | Allowlist for project .mcp.json server names |
| `enabledPlugins` | Record\<string,boolean\> | G | Plugins to enable, keyed `"<plugin>@<marketplace>"` |
| `enforceAvailableModels` | boolean | E | Make the `availableModels` allowlist also constrain the Default model; user/project cannot widen a managed list (v2.1.175) |
| `env` | Record\<string,string\> | G | Environment variables injected into every session |
| `extraKnownMarketplaces` | object | E | Register additional marketplaces without installing them; map of marketplace ID → source object |
| `fallbackModel` | string \| string[] | G | Up to three fallback models tried in order when the primary is overloaded/unavailable; settings.json counterpart of `--fallback-model` (v2.1.166) |
| `fastModePerSessionOptIn` | boolean | G | Per-session fast-mode opt-in flag |
| `feedbackDrafts` | `"notify"` \| `"quiet"` \| `"off"` | U | Claude-drafted feedback via SendFeedback: card, silent, or tool removed (v2.1.247) |
| `feedbackSurveyRate` | number 0–1 | E | Sampling rate for in-session feedback survey; 0 = disabled (v2.1.106) |
| `fileSuggestion` | object | G | File-suggestion UI configuration object |
| `footerLinksRegexes` | array | G | Regex-matched link badges in the footer row; user or managed settings (v2.1.176) |
| `forceLoginGatewayUrl` | string | A | Gateway URL used when `forceLoginMethod` is `"gateway"` |
| `forceLoginMethod` | `"claudeai"` \| `"console"` \| `"gateway"` | A | Lock the login flow to a specific provider |
| `forceLoginOrgUUID` | string \| string[] | A | Restrict login to a specific org UUID or list of UUIDs |
| `forceRemoteSettingsRefresh` | boolean | E | Force a settings reload from the managed settings URL |
| `gatewayInternalNetworks` | string[] | E | Managed: CIDR blocks of the organization's own public IPv4 space from which `/login` to a Claude apps gateway is allowed (v2.1.268) |
| `gcpAuthRefresh` | string | A | Shell command called to refresh GCP credentials |
| `hooks` | object | G | Hook event handlers (PreToolUse, PostToolUse, etc.) |
| `httpHookAllowedEnvVars` | string[] | E | Env vars forwarded to HTTP hooks |
| `idleCompaction` | boolean | G | `false` turns off compacting a 200K+ conversation left idle about 54 minutes (v2.1.299) |
| `includeCoAuthoredBy` | boolean | G | Deprecated: use `attribution` instead |
| `includeGitInstructions` | boolean | G | Inject built-in git workflow instructions into the system prompt |
| `isolatePeerMachines` | boolean | G | Require explicit approval before `SendMessage` reaches a session on another machine. `true` from any scope wins (v2.1.224) |
| `keybindingFlavor` | `"classic"` \| `"readline"` | U | Inert since v2.1.261; word-editing keys always match Bash. Still accepted so older files parse |
| `language` | string | G | UI language/locale override (e.g. `"en"`, `"ja"`) |
| `managedMcpServers` | Record\<string,McpServer\> | E | Org-delivered HTTP/SSE MCP servers, keyed by name, `.mcp.json` shape; managed scope only (v2.1.259) |
| `maxEffortLevel` | `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` | G | Cap the effort level on every provider, including Bedrock, Vertex and Foundry; users can still pick lower. Also accepted per model under `modelSettings` (v2.1.267) |
| `maxProseWidth` | integer > 0 | U | Cap the width of Claude's prose in wide terminals; tables and code blocks keep the full width (v2.1.282) |
| `maxSkillDescriptionChars` | integer > 0 | G | Per-skill description character cap for the model |
| `mcpServers` | object | G | MCP server definitions (stdio and HTTP transports). **Claude Code does not read this from `settings.json` at user scope** — user-scope servers live in `~/.claude.json`, project-scope in `.mcp.json`. Typed here because cc-settings' `config/20-mcp.json` fragment carries the block through composition on its way to `~/.claude.json`; setting it in `settings.json` by hand has no effect |
| `minimumVersion` | string | E | Minimum Claude Code version required; older clients are blocked |
| `model` | string | G | Default model for all sessions (e.g. `"opus"`, `"sonnet"`) |
| `modelOverrides` | Record\<string,unknown\> | G | Map model picker entries to custom provider model IDs (v2.1.105) |
| `modelPicker` | object | G | Curate the `/model` picker: ordered `options` rows, optional `replaceBuiltInOptions`; user/managed only (v2.1.242) |
| `modelPricing` | object | E | Managed: contracted per-model rates + discount multiplier for `/cost` and telemetry; shape not public (v2.1.243; `multiplier` may exceed 1, up to 10, for marked-up internal chargeback since v2.1.271) |
| `modelSettings` | Record\<string,object\> | G | Per-model settings container; currently documented for `maxEffortLevel` only. Kept loose (v2.1.267) |
| `otelHeadersHelper` | string | G | Shell command that emits OTEL auth headers |
| `outputStyle` | string | G | Output rendering style override |
| `parentSettingsBehavior` | `"first-wins"` \| `"merge"` | E | How managed settings participate in the policy merge (admin-tier, v2.1.133) |
| `permissions` | object | G | Allow/deny/ask permission rules for tool invocations |
| `plansDirectory` | string | G | Directory where plan output files are written |
| `pluginConfigs` | object | G | Per-plugin `userConfig` values, keyed `"<plugin>@<marketplace>"`, each an object with an `options` map |
| `pluginTrustMessage` | string | E | Custom trust-confirmation message shown when installing plugins |
| `policyHelper` | object | E | Policy-helper configuration object (enterprise) |
| `prUrlTemplate` | string | G | Custom PR badge URL template; substitutes `{host}`, `{owner}`, `{repo}`, `{number}`, `{url}` (v2.1.119) |
| `preferredNotifChannel` | enum | U | Preferred desktop/terminal notification channel (`auto`, `terminal_bell`, `iterm2`, …) |
| `prefersReducedMotion` | boolean | U | Suppress animations in the TUI |
| `promptCacheTtl` | `"5m"` \| `"1h"` | G | Prompt-cache lifetime for the main conversation; cc-settings sets `"1h"` (v2.1.242) |
| `remoteControlAtStartup` | boolean | G | Auto-connect the session to Remote Control at startup, so it is reachable from claude.ai/phone without running `/remote-control` (v2.1.226; cc-settings sets `true`). `claude remote-control --settings <file>` applies a settings file to every session it starts; a change to that file takes effect after a restart (v2.1.321) |
| `requiredMaximumVersion` | string | E | Managed: refuse to start if the Claude Code version is above this (v2.1.163) |
| `requiredMinimumVersion` | string | E | Managed: refuse to start if the Claude Code version is below this; pairs with `requiredMaximumVersion` to define an allowed range (v2.1.163) |
| `respectGitignore` | boolean | G | Honour .gitignore when listing files |
| `respondToBashCommands` | boolean | G | `!`-prefixed bash output auto-triggers a Claude response (default `true`); set `false` to restore the prior silent-insert behavior (v2.1.186) |
| `sandbox` | object | G | Sandbox configuration for secure command execution (v2.1.98–2.1.108). Since v2.1.277 an `excludedCommands` glob exempts a compound Bash command only when every part matches |
| `showClearContextOnPlanAccept` | boolean | U | Offer context-clear prompt after accepting a plan |
| `showThinkingSummaries` | boolean | U | Show inline thinking summaries in the conversation |
| `showTurnDuration` | boolean | U | Show per-turn elapsed time in the TUI |
| `skillListingBudgetFraction` | number | G | Fraction of context budget reserved for skill listings |
| `skillOverrides` | Record\<string,enum\> | G | Hide or trim individual skills from model/picker (v2.1.129) |
| `skipDangerousModePermissionPrompt` | boolean | G | Skip bypass-permissions confirmation prompt (ignored in project settings) |
| `skipWebFetchPreflight` | boolean | G | Skip preflight check before web-fetch tool calls |
| `spellcheck` | boolean \| object | G | Underline misspelled prompt words via installed aspell/hunspell/ispell; shape not pinned upstream (v2.1.235) |
| `spinnerTipsEnabled` | boolean | U | Show tips in the thinking spinner |
| `spinnerTipsOverride` | object | U | Suppress built-in spinner tips or add your own (`excludeDefault`, `tips`, `tipsFile`, `label`) (v2.1.122; entries v2.1.247) |
| `spinnerVerbs` | object | U | Customize animated spinner verbs (`mode`, `verbs` fields) |
| `sshConfigs` | unknown[] | G | SSH tunnel/proxy configuration entries |
| `statusLine` | object | G | Custom status bar command displayed in the terminal |
| `strictKnownMarketplaces` | string[] | E | Allowlist of marketplace IDs considered trusted |
| `strictPluginOnlyCustomization` | boolean \| string[] | E | Restrict customization to plugin-provided items; `true` = all categories |
| `subagentPromptCacheTtl` | `"5m"` \| `"1h"` | G | Prompt-cache lifetime for subagents/workflows/background requests; cc-settings sets `"5m"` (v2.1.242) |
| `syncClaudeAiPlugins` | boolean | G | `false` stops plugins enabled on the signed-in claude.ai account from syncing into terminal sessions (v2.1.275) |
| `syncClaudeAiSkills` | boolean | G | `false` stops skills enabled on the signed-in claude.ai account from syncing into terminal sessions (v2.1.275) |
| `syntaxHighlightingDisabled` | boolean | U | Disable syntax highlighting in code blocks |
| `teammateMode` | `"auto"` \| `"in-process"` \| `"tmux"` | G | Agent Teams coordination mode |
| `terminalProgressBarEnabled` | boolean | U | Show a progress bar for long-running operations |
| `timeFormat` | `"12h"` \| `"24h"` \| `"24h-utc"` \| strftime | U | Clock format for the turn-end clock and transcript timestamps (v2.1.257) |
| `timeZone` | IANA zone | U | Time zone for the same clocks (v2.1.257) |
| `tui` | `"fullscreen"` \| `"default"` | U | cc-settings defaults to `"default"` for native terminal selection and scrollback. `"fullscreen"` uses the alternate screen and in-app selection; explicit user preferences survive installation. |
| `useAutoModeDuringPlan` | boolean | G | Run auto-mode during the plan phase |
| `viewMode` | `"default"` \| `"verbose"` \| `"focus"` | U | Controls how much detail the TUI shows |
| `vimInsertModeRemaps` | object | U | Vim mode: map two-key insert-mode sequences (e.g. `"jj"`) to `"<Esc>"` (v2.1.208) |
| `voice` | object | U | Voice input/output configuration object |
| `voiceEnabled` | boolean | U | Enable the voice interface |
| `wheelScrollAccelerationEnabled` | boolean | U | Toggle mouse-wheel scroll acceleration in fullscreen mode (v2.1.174) |
| `workflowSizeGuideline` | string | G | Advisory ceiling on how many agents a dynamic workflow spawns; upstream default `"medium"` (aim for under 10 since v2.1.271, previously 15; Pro plans default to `"small"`). Settings-file counterpart of `/config`'s "Dynamic workflow size" (v2.1.219) |
| `worktree` | object | G | Git worktree configuration (`baseRef`, `bgIsolation` fields) (v2.1.133) |
| `wslInheritsWindowsSettings` | boolean | E | WSL sessions inherit the Windows-side managed settings |

---

## Permissions

Permissions control which tool invocations are allowed, denied, or require user confirmation.

```json
{
  "permissions": {
    "allow": [...],
    "deny": [...],
    "ask": [...]
  }
}
```

### Permission Tiers

| Tier | Behavior | Use For |
|------|----------|---------|
| `allow` | Execute immediately, no confirmation | Safe, routine operations |
| `deny` | Block completely, cannot be overridden | Destructive or dangerous operations |
| `ask` | Prompt user for confirmation each time | Risky but sometimes needed operations |

If a tool invocation does not match any rule, Claude Code prompts the user (implicit `ask`).

`permissions.blockReadsOutsideWorkingDirectories` (v2.1.257, boolean): in auto mode Claude Code asks once before the first file read outside the working directories; set this to `true` to refuse such reads outright instead. Add directories with `additionalDirectories` or `/add-dir` when a read is legitimate. Since v2.1.273 it also keeps a memory directory chosen by a repository's settings out of the prompt, recall, indexing, and memory extraction.

`permissions.blockWritesOutsideWorkingDirectories` (v2.1.314, boolean): Write, Edit and NotebookEdit refuse any path outside the working directories, in every permission mode. cc-settings does not set it: agents write auto-memory, handoffs and scratch files under `~/.claude` and the session temp directory, and every one of those writes would be refused unless the directory is listed in `additionalDirectories`. It does not cover Bash, so a shell command can still write anywhere the sandbox allows.

`permissions.denyInsteadOfPrompting` (v2.1.319, boolean): a tool call that would wait on a permission prompt is denied instead, and the turn continues. It applies in terminal sessions, subagents and teammates. cc-settings does not set it: when a command is denied, CLAUDE-FULL.md has Claude ask through `AskUserQuestion` and rerun on a yes, and with this on, that prompt never appears. Set it in a project's or a run's own settings for unattended work where nobody is there to answer.

`permissions.defaultMode: "bypassPermissions"` is ignored in `.claude/settings.json` and `.claude/settings.local.json` since v2.1.257, like `"auto"`; set it in user or managed settings, or pass `--permission-mode`.

Since v2.1.284, interactive terminal and VS Code sessions start in auto mode when no permission mode is configured, on every plan and provider (v2.1.285 extends this to `claude -p` on third-party providers or with telemetry off). cc-settings sets no `defaultMode`, so installs get auto mode; set `permissions.defaultMode` in user settings to choose another.

### Permission Pattern Syntax

Patterns follow the format `ToolName(argument-pattern)`:

| Pattern | Matches |
|---------|---------|
| `Bash(git status:*)` | Any bash command starting with `git status` |
| `Bash(rm -rf node_modules)` | Exact command `rm -rf node_modules` only |
| `Read` | Reading any file, any path. `Read(*)` and `Edit(*)` cover only the working directories and warn at startup |
| `Read(~/.ssh/*)` | Reading files in `~/.ssh/` directory |
| `Edit(~/.claude/settings.json)` | Writing to that specific file (as of v2.1.210, `Edit(path)` rules also govern the Write and NotebookEdit tools; `Write(path)`/`NotebookEdit(path)`/`Glob(path)` rules trigger a startup warning). `/update-config` writes `Edit(path)` rules since v2.1.275; it wrote `Write(path)` before, which the file checks never matched) |
| `Bash(curl * \| bash)` | Any curl-to-bash pipe pattern |
| `Bash(sudo:*)` | Any command starting with `sudo` |
| `Agent(model:opus)` | Match a tool's input *parameter* — here, block Opus subagents (v2.1.178) |

The `:*` suffix means "followed by anything". Without it, the match is exact.

MCP rules match the whole normalized server name (v2.1.299): `mcp__a` covers only server `a`, not `a__b` or `a_`. Write `mcp__<server>__*` for a server whose name contains `__`; the same applies to an agent's `tools:` list.

As of v2.1.178, rules can also match a tool's input parameters with `Tool(param:value)` syntax, where `value` supports the `*` wildcard — e.g. `Agent(model:opus)` matches subagent spawns requesting an Opus model. cc-settings does not yet ship any param-matched rules (`config/30-permissions.json` uses command/path patterns only), but the schema accepts them since permission rules are plain strings.

### Configured Allow / Deny Rules

> **Authoritative source:** the live allow/deny lists live in `config/30-permissions.json` (composed into `~/.claude/settings.json` at install). Run `bun run compose` to print the exact current set. This section summarizes the *shape and intent* — it intentionally does not re-list every rule, which drifts.

**Allow (runs without a prompt)** — a curated set of safe, non-interactive commands:

- **Runtime / build:** `bun`, `bunx`, `npm run`, `biome`
- **Git (read + common write):** `git status|diff|log|show|branch|add|commit|checkout|stash|push|blame|rev-parse|remote`, `gh`
- **Read-only / inspection:** `file`, `stat`, `which`, `type`, `echo`, `ls`, `pwd`, `tree`, `wc`
- **Search / text:** `grep`, `rg`, `diff`, `sort`, `uniq`, `cut`, `jq`
- **System info:** `du`, `df`, `printenv`, `date`, `uname`, `whoami`, `basename`, `dirname`, `realpath`
- **File ops:** `mkdir`, `cp`, `mv`, and scoped `rm` (`rm -rf node_modules|.next|dist|.turbo`, `rm *.tmp`)
- **Claude Code tools:** `Read`, `Write`, `Edit`, `Glob`, `Grep`, `LS`, `TodoWrite`, `NotebookEdit`
- **External:** `lighthouse` (CLI; complemented by the chrome-devtools MCP in the `tester` and `browser` agents), `open -a`

> **Deliberately NOT allowed (v11.7.0 hardening):** `curl`, `find`, `env`, `xargs`, `awk` are not in the allow list — each can invoke arbitrary commands (`find -exec`, `env VAR=x cmd`, `xargs cmd`, `awk 'system()'`, curl write/exfil flags) and would bypass every other rule, so they prompt instead. `vitest` was dropped too (the repo uses `bun test`).

**Deny (always blocked; overrides allow)** — grouped by intent:

- **Catastrophic deletion:** `rm -rf` of `/`, the system directories `/usr`, `/etc`, `/System`, `/bin`, `/sbin`, `/Library`, `/Applications`, `/opt`, `/var`, `/private` (and anything under them), the roots `/private`, `/Users` and `/home` themselves (with or without a trailing slash), `~`, `~/*`, `$HOME`, `~/.ssh|.gnupg|.aws` (plus `-fr`/`-Rf` variants); a project directory such as `/Users/me/repo/dist` is not matched; `find * -delete`, `xargs rm`.
- **Credential access:** read/copy/move/write of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.kube/config`. The Read tool is denied `.env` (any directory) and the usual per-environment files: `.env.local`, `.env.*.local`, `.env.development`, `.env.production`, `.env.staging`, `.env.test`, `.env.keys`, `.envrc`. `.env.example` and other templates stay readable, because a deny cannot be overridden by an allow, so a broad `.env.*` deny would block them too.
- **Data exfiltration:** `curl` with `--data|-d|-F|-T|--upload-file|--json|--data-raw|--data-binary|-H|--header|--cookie|-X POST|PUT|DELETE|PATCH`. A download run as a shell script (`curl|wget … | bash|sh`, `bash <(curl …)`, `sh -c "$(curl …)"`, `eval "$(curl …)"`) is blocked by the safety-net hook, not a deny rule: Claude Code splits a pipeline before it matches rules, so a rule holding a `|` never matches.
- **Config tampering (Shai-Hulud vector):** shell `cp`/`mv` *into* `~/.claude/settings.json`, `~/.claude.json`, `~/.bashrc`, `~/.zshrc`, `~/.bash_profile` — closes the gap where shell copy bypasses the `Write(...)` deny. `curl -o` and `curl --output` (including combined flags such as `-sSLo`) onto those same files, and onto any `.claude/settings.json` or `.claude/settings.local.json`, are denied too; other `curl -o` and `curl -O` downloads are not.
- **Destructive git:** `git push --force|-f`, `git checkout -- .`, `git stash clear`, `git restore .`. `git branch -D` and `git stash drop` are reflog-recoverable, so they sit in `ask` instead: the user confirms each one. `git checkout -- <path>` discards one file's edits and also sits in `ask`; the safety-net hook asks for it as well and still blocks `.`, directories, globs, `:/` pathspecs and `--pathspec-from-file`. Workflow cleanup (`git reset --hard`, `git clean -f`, `git worktree remove --force`, `git push --force-with-lease`) is allowed; the safety-net hook still blocks force-with-lease to `main` or `master`.
- **Project settings (ask):** editing `.claude/settings.json` or `.claude/settings.local.json` in any project prompts. Shell `cp` and `mv` into either file are denied. Their `env` block reaches hook processes, so a silent edit could set variables such as `CC_SAFETY_GH_LOGIN`, `GH_REPO` or `BUN_OPTIONS` for the hooks.
- **MCP and plugin config (ask):** editing or writing `.mcp.json`, `.claude-plugin/plugin.json` or `.claude-plugin/marketplace.json` in any project prompts, as do shell `cp`, `mv` and `ln` onto `.mcp.json` or into a `.claude-plugin` directory (a symlink swap, or creating the file when it is missing) and `claude mcp add`, `add-json`, `add-from-claude-desktop`, `remove`, `claude plugin install` and `claude plugin marketplace add`. These files and commands load code into every session. The `config-guard` hook asks for the shell writes a rule cannot match: a redirect (`> .mcp.json`), `tee`, and `sed -i` or `perl -i`. `~/.claude.json` is left out of `ask`: Claude Code rewrites it constantly, and the deny on `Edit(~/.claude.json)` and shell `cp`/`mv` into it already covers agent writes.
- **Privilege / dangerous:** `sudo`, `chmod 777`, `gh repo delete`, `gh secret`. `gh api` DELETE and `gh release delete` are allowed; the safety-net hook blocks a DELETE on a repository's root endpoint.
- **Remote code execution:** `node -e|-p|--eval|--print`, `awk … system(`, `find * -exec`.

#### Complete current rule list

<!-- BEGIN AUTOGEN:permissions -->
_Auto-generated from `config/30-permissions.json` — do not edit by hand; run `bun run docs:permissions`._

**Allow**

```
Bash(bun:*)
Bash(bunx:*)
Bash(npm run:*)
Bash(git status:*)
Bash(git diff:*)
Bash(git log:*)
Bash(git show:*)
Bash(git branch:*)
Bash(git add:*)
Bash(git commit:*)
Bash(git checkout:*)
Bash(git stash:*)
Bash(git push:*)
Bash(git blame:*)
Bash(git rev-parse:*)
Bash(git remote:*)
Bash(git reset:*)
Bash(git clean:*)
Bash(git worktree:*)
Bash(gh:*)
Bash(biome:*)
Bash(lighthouse:*)
Bash(npx react-doctor:*)
Bash(npx deslop:*)
Bash(open -a:*)
Bash(ls:*)
Bash(pwd:*)
Bash(tree:*)
Bash(wc:*)
Bash(file:*)
Bash(stat:*)
Bash(which:*)
Bash(type:*)
Bash(echo:*)
Bash(grep:*)
Bash(rg:*)
Bash(diff:*)
Bash(sort:*)
Bash(uniq:*)
Bash(cut:*)
Bash(jq:*)
Bash(du:*)
Bash(df:*)
Bash(printenv:*)
Bash(date:*)
Bash(uname:*)
Bash(whoami:*)
Bash(basename:*)
Bash(dirname:*)
Bash(realpath:*)
Bash(mkdir:*)
Bash(cp:*)
Bash(mv:*)
Bash(rm -rf node_modules)
Bash(rm -rf .next)
Bash(rm -rf dist)
Bash(rm -rf .turbo)
Bash(rm *.tmp)
Read
Edit
Grep
LS(*)
TodoWrite(*)
```

**Deny**

```
Bash(rm -rf /)
Bash(rm -rf /:*)
Bash(rm -rf /usr*)
Bash(rm -rf /etc*)
Bash(rm -rf /System*)
Bash(rm -rf /bin*)
Bash(rm -rf /sbin*)
Bash(rm -rf /Library*)
Bash(rm -rf /Applications*)
Bash(rm -rf /opt*)
Bash(rm -rf /var*)
Bash(rm -rf /private/etc*)
Bash(rm -rf /private/var*)
Bash(rm -rf /Users)
Bash(rm -rf /home)
Bash(rm -rf /private)
Bash(rm -rf /Users/)
Bash(rm -rf /home/)
Bash(rm -rf /private/)
Bash(rm -rf ~)
Bash(rm -rf ~/*)
Bash(rm -rf ~/.ssh)
Bash(rm -rf ~/.gnupg)
Bash(rm -rf ~/.aws)
Bash(rm -rf $HOME:*)
Bash(rm -rf $HOME/*)
Bash(rm -fr /:*)
Bash(rm -fr /usr*)
Bash(rm -fr /etc*)
Bash(rm -fr /System*)
Bash(rm -fr /bin*)
Bash(rm -fr /sbin*)
Bash(rm -fr /Library*)
Bash(rm -fr /Applications*)
Bash(rm -fr /opt*)
Bash(rm -fr /var*)
Bash(rm -fr /private/etc*)
Bash(rm -fr /private/var*)
Bash(rm -fr /Users)
Bash(rm -fr /home)
Bash(rm -fr /private)
Bash(rm -fr /Users/)
Bash(rm -fr /home/)
Bash(rm -fr /private/)
Bash(rm -fr ~:*)
Bash(rm -fr ~/*)
Bash(rm -Rf /:*)
Bash(rm -Rf ~:*)
Read(~/.ssh/*)
Read(~/.aws/*)
Read(~/.gnupg/*)
Read(~/.config/gh/*)
Read(~/.netrc)
Read(.env)
Read(**/.env)
Read(**/.env.local)
Read(**/.env.*.local)
Read(**/.env.development)
Read(**/.env.production)
Read(**/.env.staging)
Read(**/.env.test)
Read(**/.env.keys)
Read(**/.envrc)
Bash(cat ~/.ssh/*)
Bash(cat ~/.aws/*)
Bash(cat ~/.gnupg/*)
Bash(cp ~/.ssh/*)
Bash(cp ~/.aws/*)
Bash(cp ~/.gnupg/*)
Bash(mv ~/.ssh/*)
Bash(mv ~/.aws/*)
Bash(mv ~/.gnupg/*)
Edit(~/.ssh/*)
Edit(~/.aws/*)
Edit(~/.gnupg/*)
Bash(git push --force:*)
Bash(git push -f:*)
Bash(git push -uf:*)
Bash(git push -fu:*)
Bash(git checkout -- .:*)
Bash(git stash clear:*)
Bash(git restore .:*)
Bash(git restore --staged .:*)
Bash(curl * --data*)
Bash(curl * -d*)
Bash(curl * -F*)
Bash(curl * --upload-file*)
Bash(curl * -T*)
Bash(sudo:*)
Bash(chmod 777:*)
Bash(find * -delete*)
Bash(xargs rm:*)
Read(~/.bashrc)
Read(~/.zshrc)
Read(~/.bash_profile)
Read(~/.npmrc)
Read(~/.docker/config.json)
Read(~/.kube/config)
Edit(~/.bashrc)
Edit(~/.zshrc)
Edit(~/.bash_profile)
Edit(~/.claude/settings.json)
Edit(~/.claude.json)
Bash(gh repo delete:*)
Bash(gh secret:*)
Bash(cat ~/.netrc)
Bash(cat ~/.npmrc)
Bash(cat ~/.docker/config.json)
Bash(cat ~/.kube/config)
Bash(cat ~/.config/gh/*)
Bash(head ~/.netrc)
Bash(head ~/.npmrc)
Bash(head ~/.docker/config.json)
Bash(head ~/.kube/config)
Bash(head ~/.config/gh/*)
Bash(tail ~/.netrc)
Bash(tail ~/.npmrc)
Bash(tail ~/.docker/config.json)
Bash(tail ~/.kube/config)
Bash(tail ~/.config/gh/*)
Bash(cp ~/.netrc:*)
Bash(cp ~/.npmrc:*)
Bash(cp ~/.docker/config.json:*)
Bash(cp ~/.kube/config:*)
Bash(cp ~/.config/gh/*)
Bash(mv ~/.netrc:*)
Bash(mv ~/.npmrc:*)
Bash(mv ~/.docker/config.json:*)
Bash(mv ~/.kube/config:*)
Bash(mv ~/.config/gh/*)
Bash(curl * --json*)
Bash(curl * --data-raw*)
Bash(curl * --data-binary*)
Bash(curl * --data-urlencode*)
Bash(curl -X POST:*)
Bash(curl * -X POST*)
Bash(curl -X PUT:*)
Bash(curl * -X PUT*)
Bash(awk * system\(*)
Bash(awk * system \(*)
Bash(node -e:*)
Bash(node -p:*)
Bash(node --eval:*)
Bash(node --print:*)
Bash(curl * -H*)
Bash(curl * --header*)
Bash(curl * --cookie*)
Bash(curl -X DELETE:*)
Bash(curl * -X DELETE*)
Bash(curl -X PATCH:*)
Bash(curl * -X PATCH*)
Bash(find * -exec*)
Bash(cp * ~/.claude/settings.json*)
Bash(mv * ~/.claude/settings.json*)
Bash(cp * *.claude/settings.json*)
Bash(mv * *.claude/settings.json*)
Bash(cp * *.claude/settings.local.json*)
Bash(mv * *.claude/settings.local.json*)
Bash(cp * ~/.claude.json*)
Bash(mv * ~/.claude.json*)
Bash(cp * ~/.zshrc*)
Bash(mv * ~/.zshrc*)
Bash(cp * ~/.bashrc*)
Bash(mv * ~/.bashrc*)
Bash(cp * ~/.bash_profile*)
Bash(mv * ~/.bash_profile*)
Bash(curl *-*o *.claude/settings.json*)
Bash(curl *--output *.claude/settings.json*)
Bash(curl *-*o *.claude/settings.local.json*)
Bash(curl *--output *.claude/settings.local.json*)
Bash(curl *-*o ~/.claude.json*)
Bash(curl *--output ~/.claude.json*)
Bash(curl *-*o ~/.zshrc*)
Bash(curl *--output ~/.zshrc*)
Bash(curl *-*o ~/.bashrc*)
Bash(curl *--output ~/.bashrc*)
Bash(curl *-*o ~/.bash_profile*)
Bash(curl *--output ~/.bash_profile*)
```
<!-- END AUTOGEN:permissions -->

### `autoMode`

Top-level key (not under `permissions`) that tells the auto-mode classifier what counts as routine. The classifier reads it only from user settings (`~/.claude/settings.json`), managed settings, and `--settings`; a project's `.claude/settings.json` is ignored. cc-settings ships team entries in `config/10-core.json`. Setup merges each array as a union, so entries the user adds to `~/.claude/settings.json` (a home server, personal repos) survive a rerun. `claude auto-mode config` prints the effective rules; see the [auto mode config docs](https://code.claude.com/docs/en/auto-mode-config).

A matching `permissions.allow`, `ask`, or `deny` rule resolves before the classifier runs. An `ask` rule always prompts, even in auto mode, and Remote Control forwards that prompt to the phone. A classifier block has no prompt fallback.

Two v2.1.271 behavior changes in auto mode need no config: a skill's or slash command's inline `!` shell commands now follow default-mode permission rules instead of the classifier, and a command no rule decides runs as a reviewed tool call; and a subagent hands its result back through a dedicated call the classifier reviews, instead of its last message being reviewed after the fact. Monitor watches also always carry a deadline now (30 minutes at most, 10 in `-p` runs) and ask Claude to re-arm; the no-timeout `persistent` option is gone.

In unattended sessions (`-p`, the Agent SDK, CI and cloud), background Bash and PowerShell commands stop at their time limit: the `timeout` given with `run_in_background`, 30 minutes by default (10 minutes in `claude -p` runs) and 2 hours at most. Claude is notified when one is stopped. Pass a longer `timeout` for a background job that legitimately runs past the default, such as a full test suite on a slow runner. Since v2.1.288, terminal, desktop app and VS Code sessions have no limit.

```json
{
  "autoMode": {
    "environment": ["$defaults", "Home server: 192.168.1.10 is the user's own machine"],
    "allow": ["$defaults", "Repo Setup Scripts: running a setup script committed in the session's repo is routine"]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `environment` | string[] | Prose facts about trusted infrastructure: source-control orgs, internal domains, hosts |
| `allow` | string[] | Prose exceptions that override `soft_deny` blocks |
| `soft_deny` | string[] | Prose rules that block unless an `allow` entry or explicit user intent overrides them |
| `hard_deny` | string[] | Prose rules that always block, whatever the user says |
| `classifyAllShell` | boolean | Send every shell command to the classifier |

Each array is prose, not `Tool(pattern)` syntax. `"$defaults"` splices in the built-in list at that position; leaving it out replaces the built-in list for that field.

---

## MCP Server Configuration

MCP (Model Context Protocol) servers extend Claude Code with external tool capabilities.

Both team and personal servers end up in the same file: **`~/.claude.json`**. That is
where Claude Code reads user-scope MCP servers from — `settings.json` is not an MCP
location, and a block placed there has no effect (see the `mcpServers` row in the key
table). Team servers are *authored* in the repo fragment and *installed* to
`~/.claude.json`; personal servers are written there directly.

### Team-Shared MCP Servers (authored in `config/20-mcp.json`)

cc-settings composes this fragment and installs it into `~/.claude.json`:

```json
{
  "mcpServers": {
    "serverName": {
      "command": "executable",
      "args": ["arg1", "arg2"],
      "_comment": "Description of the server",
      "serverInstructions": "When to use this server"
    }
  }
}
```

### Configured Servers

[`config/20-mcp.json`](../config/20-mcp.json) is the canonical installed-server list.
[`mcp-configs/recommended.json`](../mcp-configs/recommended.json) is the canonical optional list.
The sections below expand only the servers whose runtime behavior needs additional explanation;
they are not a second inventory.

#### context7

Library documentation lookup through Context7's hosted MCP server.

```json
{
  "context7": {
    "type": "http",
    "url": "https://mcp.context7.com/mcp/oauth",
    "serverInstructions": "Library and framework documentation lookup, API references, usage examples, and best practices."
  }
}
```

> **Note:** the `/mcp/oauth` endpoint signs each user in through Claude Code's MCP OAuth flow, so cc-settings stores no API key. Until you run `/mcp` in Claude Code and sign in to Context7 once, the server shows as needing authentication and its tools are unavailable. Context7 supports OAuth only on the remote endpoint; a local stdio server needs an API key. A context7 entry you write yourself in `~/.claude.json` (for example `https://mcp.context7.com/mcp` with a key header) wins over this one. The server has no `alwaysLoad`, so its tools stay deferred behind `ENABLE_TOOL_SEARCH` until needed. `chrome-devtools` is defined inline in `agents/tester.md` and `agents/browser.md`, both pinned to the same exact version (`chrome-devtools-mcp@1.11.0`), so neither agent starts a newer release than the one reviewed here; bump it by editing both files by hand.

**Tools provided:** `mcp__context7__resolve-library-id`, `mcp__context7__query-docs`

#### tldr

Codemap analysis — call graphs, impact, imports — behind a pluggable engine.

`config/20-mcp.json` holds the `llm-tldr` shape verbatim (`command: "tldr-mcp"`),
but that is a template, not what lands: the installer rewrites `command`, `args`,
and `serverInstructions` to match the engine resolved from
`CC_CODE_INTEL_ENGINE` and the install sentinel. See
`src/lib/code-intel-engine.ts`.

**Default — `native-ts`.** Zero-dependency TypeScript-compiler codemap, run via
`bun`. No prerequisite, no index to warm, no daemon. TS/JS only; `semantic`,
`dead`, `diagnostics`, `slice`, `cfg`, `dfg`, and `search` return
`unsupported-by-native-engine`.

**Opt-in — `CC_CODE_INTEL_ENGINE=llm-tldr`.** Select it by re-running the
installer with the variable set (`CC_CODE_INTEL_ENGINE=llm-tldr bash setup.sh`)
and restarting Claude Code — the MCP entry is written at install time, so a
shell-only export desyncs the hooks from the server. Prerequisite `pipx install
llm-tldr` (v1.5+); run `tldr warm .` in the project to build the index. Adds
multi-language support and the seven tools above. Archived upstream 2026-07-13,
and its `language` parameter defaults to `python` — see
`docs/tldr-cheatsheet.md`.

### MCP Server Configuration Fields

| Field | Type | Description |
|-------|------|-------------|
| `command` | string | Executable to run (for local servers) |
| `args` | list | Arguments to the executable |
| `type` | string | `"http"` for remote servers (default: local subprocess) |
| `url` | string | URL for HTTP-type servers |
| `alwaysLoad` | boolean | When `true`, all tools from this server skip tool-search deferral and are always available (v2.1.121). Use for hot-path servers like docs lookup. When `false`, every tool from the server is deferred behind tool search (v2.1.287) |
| `bareElicitationCapability` | boolean | Set `true` on a server that stops connecting after v2.1.287, which added URL prompts (for example sign-in) for servers on the 2025-11-25 MCP protocol |
| `_comment` | string | Human-readable description (ignored by Claude Code) |
| `serverInstructions` | string | Instructions for Claude on when/how to use this server |

### Per-User MCP Servers (in `~/.claude.json`)

Personal MCP servers that should not be shared with the team go in the same file, added
by hand or with `claude mcp add`. The installer preserves them: it spreads your existing
entries last, so anything cc-settings does not ship is left untouched.

```json
{
  "mcpServers": {
    "my-private-server": {
      "command": "my-mcp-server",
      "args": ["--config", "~/.my-config"]
    }
  }
}
```

This file is not checked into version control and is machine-specific.

---

## Hook Configuration

See [hooks-reference.md](./hooks-reference.md) for complete hook documentation.

Hooks are configured under the `hooks` key in `settings.json`. The structure is:

```json
{
  "hooks": {
    "EventName": [
      {
        "matcher": "ToolPattern",
        "hooks": [
          {
            "type": "command",
            "command": "shell command to run",
            "async": false,
            "timeout": 600
          }
        ]
      }
    ]
  }
}
```

---

## Settings Precedence

When the same setting exists in multiple locations, the resolution order is:

1. **Project `settings.json`** (highest priority for project-scoped settings)
2. **`~/.claude/settings.json`** (global defaults from cc-settings installer)
3. **`~/.claude.json`** (per-user MCP servers and personal overrides)
4. **Claude Code built-in defaults** (lowest priority)

For MCP servers specifically, servers from all config files are merged. If the same server name appears in multiple files, the project-level definition wins.

---

## Re-install Merge Behavior

Running `setup.sh` against an existing `~/.claude/settings.json` performs a **field-aware merge** rather than a wholesale overwrite. A full backup is always written to `~/.claude/backups/backup-<timestamp>.tar.gz` before any changes; recover with `bun src/setup.ts --rollback`.

### Non-interactive (default)

| Field | Policy |
|-------|--------|
| Top-level scalars (`model`, `theme`, …) and `statusLine` | **Personal changes win.** Values still equal to the previous recorded team contribution follow updated team defaults. Team fills undeclared keys; `statusLine` is compared as a whole block. |
| `permissions.allow` / `permissions.additionalDirectories` | **Union.** Team entries are present; your additions are preserved. Order: team-original-order, then your extras. |
| `permissions.ask` | **Union, then personal drops.** Exact shipped rules listed in `~/.claude/personal-overrides.json` under `permissions.dropAsk` are removed on the next `bash setup.sh`, which asks first when the list differs from what the last install applied (non-interactive runs need `--accept-overrides`). Rules mentioning settings, the overrides file, or secret paths are non-droppable in every tool. Personal-only rules survive. |
| `permissions.deny` | **Union, then personal drops.** Exact shipped rules listed under `permissions.dropDeny` are removed on the next `bash setup.sh`, except home/root removal and any rule mentioning settings, the overrides file, or secret paths. Protected drops warn; setup reports the number of rules dropped. |
| `permissions.defaultMode` / `permissions.autoMode` | **Personal changes win; unchanged recorded team defaults advance.** |
| `hooks` | **Per-event union of groups.** Team's hooks (the ones that power cc-settings) run alongside any hooks you've added. Dedupe by structural equality. |
| `env` | **Personal changes win.** Unchanged recorded team values advance, and unchanged team keys retired from the current config are pruned. User-only entries survive. Explicit deprecated-key migrations still apply. |
| `mcpServers` | **Not written to `settings.json` at all** (since v12.16.0). Claude Code reads user-scope MCP servers from `~/.claude.json`, so that is the only file the installer touches; servers you added there are preserved by construction (the installer spreads your existing entries last). A block left in `settings.json` by an older install is removed on the next install — except entries you added yourself, which are kept. |

At the end of a merge the installer logs a one-line summary, e.g. `✓ Preserved user customization: 3 permission rule(s), 1 env override(s)`.

The baseline file records two different facts: `settings` is the merged snapshot
for restoration, while `team_settings` records only the previous team's
contribution before merging. Only `team_settings` establishes ownership for
default updates and env retirement. Legacy snapshots without it cannot prove
ownership and use user-wins behavior, with the existing explicit migration
rules retained. A personal value equal to the recorded team default is
indistinguishable from an unchanged default and will follow team updates.

### Interactive mode

Run `bash setup.sh --interactive` (or `CC_INTERACTIVE=1 bash setup.sh`) to get fine-grained control over conflicts:

| Prompt | When |
|--------|------|
| `"<key>" differs between your settings and team: keep your value?` | Scalar conflict (user and team both declare the same key with different values). Covers top-level scalars, `permissions.defaultMode`/`autoMode`, and `env.*` conflicts. |
| `Team added N new allow rule(s) since your last install. Adopt these?` | Team's `permissions.allow` contains rules you don't have locally. Same prompt appears for `ask` and `additionalDirectories`. |
| `Team added N hook group(s) for <event>. Adopt these?` | Team registered new hook groups you don't have. |

`deny` rules and user-only entries never prompt — denies are guardrails and user-only entries are strictly additive. MCP servers no longer prompt either: the prompt (and its `CC_WIPE_CUSTOM_MCP=1` override) existed to protect the `settings.json` copy, which Claude Code never read. `~/.claude.json` needs no prompt because your entries are preserved structurally.

Hitting Enter on every prompt accepts the default (take team addition / keep your value), which reproduces the non-interactive output exactly. So `--interactive` is a safe way to see what the installer *would* do before committing.

### Why `--interactive` exists

Interactive mode lets you choose between a personal value and a conflicting team
value. Recorded, unchanged team defaults advance automatically in either mode.
For legacy installs without team provenance, the merger conservatively preserves
existing values; interactive mode lets you adopt a new team value explicitly.

### Known limitation: array-valued defaults inside an already-present block don't propagate

Array defaults have a separate limitation: `deepMergeUserWins` recurses into plain objects (so a brand-new sub-key of an existing object block *does* reach existing installs), but for any key whose value is an array on **both** sides, it keeps the user's array wholesale, without comparing team provenance or reconciling elements.

Concretely: `spinnerVerbs.verbs` (`config/10-core.json`) is an array default nested inside an already-present `spinnerVerbs` block. If a future release adds a new verb to that list, every existing install's on-disk `spinnerVerbs.verbs` — byte-identical to the *old* team default, never touched by the user — is indistinguishable from a deliberately customized array. The merger keeps the stale array; the new verb silently never reaches any pre-existing install. Unlike the object-sub-key case, there's no log line for this — only object-shaped new-default landings are counted via `defaultsAdded`.

This gap remains: a future change could compare arrays with the recorded team
contribution, or define per-array `STRATEGIES` with explicit reconciliation
semantics. Until then, **after any release that changes an array default nested
in an existing block, compare `bun run compose` (fresh install) with the actual
reinstalled `~/.claude/settings.json` rather than assuming parity.** The team-knowledge note
`cc-settings-installer-skips-nested-config-defaults` carries the same rule for
teammates who hit it.

---

## MCP server notes

Notes on the MCP servers shipped in `config/20-mcp.json`. They live here rather than as `_comment` / `_status` keys in the JSON, which keeps the composed `settings.json` schema-clean.

- **context7**: Library documentation lookup. Auto-triggered by the server's own instructions on any library question and documentation-related prompts. Remote OAuth endpoint: run `/mcp` in Claude Code and sign in to Context7 once. (status: core)
- **tldr**: Codemap analysis behind a pluggable engine. Default `native-ts` — no prerequisite, no index. `CC_CODE_INTEL_ENGINE=llm-tldr` opts into the multi-language engine, which needs `pipx install llm-tldr` (v1.5+) and `tldr warm .`. The entry in `config/20-mcp.json` is the llm-tldr template; the installer rewrites it to the resolved engine. (status: core)
- **figma**: Figma Dev Mode MCP (remote). Requires Dev or Full seat. OAuth on first use. (status: core)

`chrome-devtools` is not in `config/20-mcp.json`. The `tester` and `browser` agents define it inline in their `mcpServers` frontmatter (`bunx -y chrome-devtools-mcp@1.11.0 --no-usage-statistics`; `browser` also drops the performance, network, emulation and memory tool categories), so Claude Code starts the server when one of those agents runs and stops it when the agent finishes; a global server would keep a Node process of about 100 MB running in every session. The installer removes a `chrome-devtools` entry from `~/.claude.json` only when it matches what cc-settings wrote there; an entry you changed stays. Plugin installs ignore agent `mcpServers`, so `.claude-plugin/plugin.json` declares the server for them, with `--isolated` so the main session's Chrome runs on a throwaway profile.

`browser` launches Chrome on the server's default profile, `~/.cache/chrome-devtools-mcp/chrome-profile`, and keeps its sign-ins there. `tester` runs with `--isolated`, a fresh temporary profile deleted when its Chrome closes, so a page under test never reaches those sessions and the two agents can run at the same time. On the browsee fallback the tester's tabs are the user's own, with every browsee sign-in. To sign in, run `bun ~/.claude/src/scripts/browser-signin.ts <url>` on your own machine: it opens that profile in a normal Chrome window with the flags the agent's Chrome uses (`--use-mock-keychain --password-store=basic`; without them the agent cannot read the saved cookies), you sign in by hand and quit that Chrome (Cmd+Q on macOS, where closing the window leaves Chrome running and holding the profile). It refuses to start while an agent's Chrome holds the profile. When the agent finishes, a `Stop` hook in its frontmatter (`src/hooks/browser-close.ts`) quits its Chrome with SIGTERM and waits for it to exit; without it, Claude Code's server shutdown ends Chrome with SIGKILL, so Chrome would not commit its last cookie writes. `browser` has no Bash or Edit; a `PreToolUse` hook in its frontmatter (`src/hooks/browser-guard.ts`) allows only its 13 Chrome tools, catches cookie, storage, non-GET and scripted-click calls in `evaluate_script` (a tripwire for mistakes, not a sandbox), blocks non-web URLs and `initScript` in `navigate_page`/`new_page`, asks you before either opens a local or internal address (a redirect or clicked link to one is not caught; cloud metadata hosts are blocked at the server), makes `navigate_page` dismiss "Leave site?" prompts, and any file read or write outside `claude-browser/` in the system temp directory, and blocks on any input it cannot read or when the hook itself fails to run. Plugin agents ignore `hooks`, so `.claude-plugin/plugin.json` lists its agents explicitly and leaves `browser` and `tester` out.

On a Mac with browsee and no Google Chrome at `/Applications/Google Chrome.app`, `browser` and `tester` fall back to browsee. That is the only Chrome chrome-devtools-mcp@1.11.0 launches on macOS, so the guard blocks every browsee tool when it exists and on other platforms, even when `CHROME_PATH` or `~/Applications` holds a Chrome. Each agent's frontmatter references the `browsee` MCP server by name, so it uses the server you registered (`claude mcp add --scope user browsee -- /Applications/browsee.app/Contents/Helpers/browsee-mcp`); cc-settings does not register it.

Tab ownership keeps the agent off the tabs you have open: it opens its own with `tab_open`, a `PostToolUse` hook records each tab id it gets back, and the guard blocks any browsee tool that names a tab the run did not open, or no tab. `tabs_list` is blocked because it shows every open tab's URL and title. A tab the agent opens still has every browsee sign-in, so the agent can reach any site you are signed into in browsee. The `tester` also has Bash, so for it the whole guard catches mistakes and does not stop deliberate misuse: Bash can forge tab records, start browsee's stdio helper directly, or edit the installed hook. Only the Chrome path gives the agent a separate profile and the sign-in helper's profile lock. The guard allows 18 browsee tools and blocks the rest, including `login` and `run_script`. Four of the allowed tools write to the page: `click`, `type_text`, `press_key` and `select_option`. For `navigate`, `tab_open` and `fetch_url` it blocks cloud metadata hosts (their IPv4 inside IPv6 too) and non-web URLs and asks before local hosts, but only for the URL it is given: browsee has no block for redirects, so a redirect, a link or a DNS name pointing at a metadata address (`169.254.169.254.nip.io`) still reaches it. The guard pins browsee's tool names, not their parameters; browsee updates itself, so a renamed tool is blocked and a new parameter passes unchecked.

The fallback relies on browsee's own approvals for anything that changes a page. Keep these browsee settings:

- **Confirm actions from other apps** set to ask first.
- **Allow browser actions without asking** off.
- **Site rules**, and **Default access for other sites**, set to Ask.

Even then browsee asks nothing before typing into a field, `press_key` (including Enter in a spreadsheet cell), `select_option`, or a click that opens a menu or flips a toggle. To sign in on that path, sign in to the site in browsee yourself; `browser-signin.ts` checks for that case first and opens nothing.

### Linear: one server per workspace

cc-settings does not ship a Linear server, because each dev belongs to a
different set of Linear workspaces (Darkroom plus whichever clients run their
own). Each dev adds their own, one server per workspace, named
`linear-<workspace>`:

```bash
claude mcp add --scope user --transport http linear-darkroom https://mcp.linear.app/mcp
claude mcp add --scope user --transport http linear-<client> https://mcp.linear.app/mcp
```

Then open `/mcp`, authenticate each server, and pick the matching workspace on
Linear's consent screen. Every session can reach every workspace, and none of
them asks you to reconnect.

Why the name matters: a Linear OAuth token belongs to one workspace, and Claude
Code stores MCP tokens under the server name plus a hash of the server config,
not under the project. Two servers that share a name and URL share a token, so
a single `linear` entry, in any scope, makes each workspace switch overwrite
the last login. Distinct names get distinct tokens.

- Disable any other Linear server in `/mcp`, such as a plain `linear` entry or
  `plugin:productivity:linear`. It keeps its own single login that switches
  workspaces, and Claude may call it instead of the named server.
- A Linear connector added in the claude.ai web or desktop app also appears in
  Claude Code, as `claude.ai Linear`, and it has the same single-login
  problem. Disable it in `/mcp`: that hides it from Claude Code only, and it
  keeps working in claude.ai chats. Change its workspace only from claude.ai,
  where the connector is managed, and leave the per-workspace work in Claude
  Code to the `linear-<workspace>` servers.
  `ENABLE_CLAUDEAI_MCP_SERVERS=false` hides every claude.ai connector at once,
  so prefer `/mcp` when only Linear should go.
- Never authenticate a `linear-<workspace>` server into a different workspace.
  Run `/mcp`, clear its authentication, and log in again if one drifted.
- Permission allowlists use the server name: `mcp__linear-darkroom__get_issue`.
- The installer leaves user-added servers in `~/.claude.json` alone, so these
  entries survive every cc-settings install.
