# Hooks Reference

Engine installs command hooks from [`config/40-hooks.json`](../config/40-hooks.json). Claude Code runs these TypeScript scripts through Bun. See the [Claude Code hook reference](https://code.claude.com/docs/en/hooks) for the event catalog, input fields, and supported action types.

Claude Code can also load hooks from an Enterprise Admin Console organization after sign-in. Managed hooks run without the `ANTHROPIC_BASE_URL` value supplied by the console. See [managed settings behavior](./settings-reference.md#statusline).

On tool-hook inputs for MCP tools, `mcp_server.built_in` is an optional literal `true` that identifies Claude Desktop's own MCP servers. Some of these servers run commands or control the computer.

## Function hooks (early access)

Function hooks run in process and require `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`. Engine sets it in `config/10-core.json`.

- [`fast-jev-compaction`](https://github.com/tamaratran/fast-jev-compaction) prunes tool history on `session.compact`. Claude Code cannot pin the marketplace to a commit, so setup checks the marketplace checkout against the version it expects. See [Verbatim compaction with Jev](#verbatim-compaction-with-jev).
- [`compaction-trigger`](../plugins/compaction-trigger/) requests compaction at a fixed token count. Setting the upstream plugin's `compactAtPercent` to 100 disables its own percentage trigger, which requests compaction more often than intended on large context windows. The trigger copies the TypeSafe key from settings to the process environment before requesting compaction so key rotation works in a running session. It redirects the upstream per-item decisions to the debug log through `ui.log`, leaving the summary in the transcript.
- [`context-report`](../plugins/context-report/) shows which instructions Claude Code actually loads. It reads `instructionFiles` after `next()` because the built-in `agents-md` mod adds project instructions inside that call. In headless sessions the report goes to the debug log.
- [`drift-fuse`](../plugins/drift-fuse/) scores whether unattended turns serve the user's task. A user's prompt always passes and resets the fuse. See the data sent below before opting in.

Regenerate the shared plugin types with `/plugin-types` after a Claude Code upgrade that changes the function-hook surface. Run `bun run typecheck:plugins` and `claude plugin validate plugins/<name>`. The [built-in mods](https://github.com/anthropics/claude-code/tree/main/mods) show hook order and testing-kit usage.

### TypeSafe: what is sent, and the per-project opt-in

A TypeSafe key enables sending session content to `api.typesafe.ai`, a third party. Check the project's confidentiality terms before enabling it.

| Sender | What leaves the machine | Gated by `CC_TYPESAFE_PROJECT` |
|---|---|---|
| `drift-fuse@cc-settings` | The task prompt, edited file paths, Bash command heads and the head of the answer, for each scored turn | Yes |
| `fast-jev-compaction@fast-jev-compaction` | Conversation data, including messages and tool history, when a session compacts | No |

Opt a project in through its `.claude/settings.json` or `.claude/settings.local.json`:

```json
{ "env": { "CC_TYPESAFE_PROJECT": "1" } }
```

Claude Code exposes the merged settings to plugins and passes these variables to hook processes. The value must be exactly `1`. Setting it in the shell or `~/.claude/settings.json` opts every project in. Drift scoring stays off without project opt-in.

The upstream compaction plugin reads the key independently. To keep its requests out of a project, disable it in that project's `.claude/settings.json`:

```json
{ "enabledPlugins": { "fast-jev-compaction@fast-jev-compaction": false } }
```

Claude Code uses native summary compaction there.

### Verbatim compaction with Jev

The plugin sends user and assistant messages and an abbreviated tool history to Jev. It asks which calls to keep and which results need their full text. It can prune calls or shorten their results while preserving the user's and assistant's exact wording. This helps retain constraints and decisions that a native summary may omit. Scoring is probabilistic. Claude Code uses native compaction on scoring failure, without a key, or when there is too little to prune.

## Tool Input

Claude Code passes tool parameters under `tool_input` in the JSON payload on stdin. Use `readToolInput()` from `src/lib/hook-runtime.ts` for `tool_input.command` on Bash and `tool_input.file_path` on Edit or Write. The Codex shim and Antigravity hook adapter also supply `TOOL_INPUT` and `TOOL_INPUT_<key>` as fallbacks for hooks without a valid stdin payload.

To use effort in a hook, read `effort.level` from the payload. Shell subprocesses also receive `CLAUDE_EFFORT`.

Bash-matched hooks also receive commands started by Monitor. A Claude Code 2.1.314 probe shows `tool_name: "Bash"` and the command under `tool_input.command`. A hook can block or ask on these commands. Approval and input rewrites have no effect.

## Hook Configuration Format

Set `matcher` on the group to select an event's matcher values, such as tool names. Set `if` on the action next to `command` to match permission rule patterns such as `Bash(bun add*) Bash(npm install*)`. Space-separated rules match any listed pattern. Claude Code ignores a group-level `if`, and CLI plugin commands can strip it when rewriting settings.

With `onFailure: "block"`, Claude Code blocks when a hook cannot start, times out, or exits unexpectedly. In Code Mode, an unexpected PreToolUse error lets the action through by default. The dispatcher needs the explicit setting for Bash so its safety checks fail closed.

A `PreModelSwitch` timeout blocks the switch, even if the guard itself would allow it. `PostModelSwitch` is display-only and ignores decisions.

Use `PreSkillShellCommand` only on Claude Code 2.1.332 or later. Older versions open a dialog for settings that name the event. Prompt and agent actions block every command on this event. Use a supported command, HTTP, or MCP tool action. `deny`, `ask`, and `defer` prevent the inline shell command from running, and input rewrites have no effect.

When HTTP hooks run behind a corporate proxy with the Bash sandbox enabled, list each hook's host in `sandbox.network.allowedDomains`.

## Sync vs Async Behavior

Synchronous hooks run before Claude Code proceeds. Asynchronous hooks run in the background and cannot block an action.

Marker probes on Claude Code 2.1.220 show how to deliver context:

| Event | Mode | Plain stdout | `hookSpecificOutput.additionalContext` |
|---|---|---|---|
| `PreToolUse` | Sync | Silent | Reaches the model |
| `PostToolUse` | Sync | Silent | Reaches the model |
| `PostToolUse` | Async | Silent | Reaches the model |

Use `emitAdditionalContext` from `src/lib/hook-runtime.ts` for tool-event advice. Delivery on `PostToolUseFailure` needs its own probe before relying on it. Plain stdout from `SessionStart` reaches the model. `PostCompact` stdout becomes a user-only `userDisplayMessage`. To deliver context after compaction, use `SessionStart` with `source: "compact"`. Use a top-level `systemMessage` when the user alone should see a notice. Claude Code escapes `<system-reminder>` tags in hook output.

Claude Code validates `updatedInput` against the tool's schema. A replacement via `PostToolUse.hookSpecificOutput.updatedToolOutput` only changes what Claude sees after the tool runs. Built-in tools require their output shape. MCP output passes through without that check. Cowork cloud ignores output replacement on some tools, including `AskUserQuestion` and `ExitPlanMode`. See [PostToolUse decision control](https://code.claude.com/docs/en/hooks#posttooluse-decision-control).

## Configured Hooks

Command rows come from `config/40-hooks.json`. “Default” means the entry omits the timeout. Handler rows show the dispatcher’s internal matchers from `HANDLER_META` in `src/hooks/dispatch-handlers.ts`. Edit the purpose in `HOOK_DESCRIPTIONS` in `src/lib/hooks-doc.ts`, then run `bun run docs:hooks`.

### Dispatcher

The dispatcher reads stdin once and groups synchronous hooks into one process per event firing. Each handler can still run directly for tests, benchmarks, and the Codex plugin.

<!-- BEGIN AUTOGEN:hooks dispatcher -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `UserPromptSubmit` | None | None | No | 3 s | `src/hooks/dispatch.ts` `UserPromptSubmit` | None | Runs the prompt handlers in one process. |
| `PreToolUse` | `Bash` | None | No | 5 s | `src/hooks/dispatch.ts` `PreToolUse` | `block` | Runs the matching tool guards and advisory handlers. |
| `PreToolUse` | `Edit\|Write` | None | No | 5 s | `src/hooks/dispatch.ts` `PreToolUse` | None | Runs the matching tool guards and advisory handlers. |
| `PreToolUse` | `Agent\|Task` | None | No | 5 s | `src/hooks/dispatch.ts` `PreToolUse` | None | Runs the matching tool guards and advisory handlers. |
| `PostToolUse` | `Write\|Edit\|Agent\|Task\|EnterWorktree` | None | No | Default | `src/hooks/dispatch.ts` `PostToolUse` | None | Runs the matching handlers after a successful tool call. |
| `PostToolUse` | `Bash` | `Bash(git *)` | No | Default | `src/hooks/dispatch.ts` `PostToolUse` | None | Runs the matching handlers after a successful tool call. |

| Event | Handlers, in order |
|---|---|
| `UserPromptSubmit` | `cache-cold`, `quota-steer`, `escalate-model` |
| `PreToolUse` | `safety-net`, `freeze-guard`, `test-protect`, `spawn-cap`, `visual-proof`, `config-guard`, `linear-gate`, `sync-reminder`, `pre-edit-validate`, `knowledge-hint` |
| `PostToolUse` | `session-worktrees`, `post-edit`, `tool-cadence`, `promote-memory`, `escalate-acted` |

<!-- END AUTOGEN:hooks dispatcher -->

- A block takes precedence over a permission prompt or context. The first blocker supplies the reason. A `safety-net` block returns immediately so a later advisory handler cannot delay it.
- If `safety-net` fails to load or run, the dispatcher blocks. Other handler errors go to stderr and the remaining handlers can run. Unparseable stdin matches no tool.
- Handler deadlines share the dispatcher's time budget, with 400 ms reserved for the response. Synchronous subprocesses can hold up later handlers. `cache-cold` runs before the potentially slow Jev request, and `freeze-guard` runs before edit validation so validation cannot exhaust its budget.
- Asynchronous commands and commands gated by `if` run separately. Claude Code evaluates the filter. The fingerprint check also runs separately so it can load without dependencies.

### Session start and prompts

<!-- BEGIN AUTOGEN:hooks SessionStart SessionStart:resume|fork UserPromptSubmit PreModelSwitch:.*fable.*|.*mythos.* -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PreModelSwitch` | `.*fable.*\|.*mythos.*` | None | No | 5 s | `src/hooks/model-switch-guard.ts` | None | Asks for confirmation on Fable or Mythos switches near the quota limit. |
| `SessionStart` | None | None | No | 3 s | `src/hooks/verify-hooks.ts` | None | Checks the installed hook fingerprint and reports safety-net overrides. |
| `SessionStart` | None | None | No | Default | `src/scripts/session-start.ts` | None | Reports memory and Git push setup and warms the TLDR index. |
| `SessionStart` | None | None | No | 2 s | `src/scripts/worktrees-stale.ts` `--session-start` | None | Hints when stale worktrees exceed 5 GiB apparent size. |
| `SessionStart` | None | None | No | 3 s | `src/hooks/agent-priority.ts` `priority` | None | Sets the Claude Code process nice value to at least 10. |
| `SessionStart` | None | None | Yes | 3 s | `src/hooks/codex-verify.ts` | None | Checks Codex CLI login for the statusline badge. |
| `SessionStart` | `resume\|fork` | None | No | 3 s | `src/hooks/cache-cold.ts` | None | Warns of a large cache write when a session resumes or forks. |

| Event | Handler matcher | Handler source | Purpose |
|---|---|---|---|
| `UserPromptSubmit` | None | `src/hooks/cache-cold.ts` | Warns before a prompt resends a large, uncached context. |
| `UserPromptSubmit` | None | `src/hooks/quota-steer.ts` | Suggests model routing based on rate-limit usage. |
| `UserPromptSubmit` | None | `src/hooks/escalate-model.ts` | Suggests switching to a Fable subagent after repeated failures. |

<!-- END AUTOGEN:hooks SessionStart SessionStart:resume|fork UserPromptSubmit PreModelSwitch:.*fable.*|.*mythos.* -->

SessionStart shows a hint when its cached scan for the current repository found more than 5 GiB of apparent size. A background scan refreshes missing or expired results for a later session. The cache lasts 15 minutes and the background scan has a 30-second budget. From this checkout, run `bun run worktrees:stale` for a full report, or pass `--root ~/Developer` to discover repositories up to four directories deep. The installed script can also run directly with `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/worktrees-stale.ts"` from another repo.

The check uses local Git refs. It looks for merged branches, missing same-name remote tracking branches, detached or prunable worktrees, and commits older than 14 days (override with `--days N`). The scan requires `lsof` to check process working directories. It protects dirty, busy, locked, and git-cow spare worktrees, along with worktrees that contain another checkout. Build output sizes are included in the apparent total. APFS clones can share blocks, so actual space recovered can be smaller. Add `--json` for byte counts or `--remove` to remove the listed worktrees with Git and delete their merged branches.

On resume, Claude Code supplies `prompt_cache_likely_expired`, `context_tokens`, `seconds_since_last_response`, and `estimated_cache_write_usd`. The resume hook uses that estimate and leaves a marker to deduplicate the first prompt warning. The prompt hook estimates from the newest main-thread assistant entry in a bounded transcript tail. Slash commands skip that warning so `/clear` and `/handoff` can run without a redundant notice.

The delegation detector falls back to a local regex if Jev is unavailable or times out. On a sample of 1,102 prompts, the regex flagged 21 prompts with 10 correct detections. Jev at a 0.7 threshold flagged 83 with 53 correct detections. See the [per-project opt-in](#typesafe-what-is-sent-and-the-per-project-opt-in) before enabling scoring.

The session banner checks command exit codes to report Git transport without reading credentials. The fingerprint hook shows the user which checks an override lifts. Fingerprint warnings go to model context.

Claude Code runs `UserPromptSubmit` before it expands a slash command, so a block also stops the command's embedded shell lines. A skill's own frontmatter hook first runs on the prompt after the one that invokes the skill.

### Before tool execution

On macOS and Linux, the SessionStart priority hook walks up from the hook process to Claude Code and raises its nice value to 10 if it is lower. New subprocesses inherit that value, giving the user's apps more CPU time when they compete. On darky-body, export `CC_AGENT_PRIORITY=normal` before launching Claude Code to disable both hooks.

The Bash hook recognizes `next build`, `vite build`, `bun run build`, `bun test`, `bun run test`, `bun run typecheck`, `bun check`, `vitest`, `jest`, `tsc`, `cargo build`, `cargo test`, `xcodebuild`, `swift build`, `gradle` / `gradlew`, and `playwright test`. It counts live matching process trees owned by the current OS user across sessions and checks again every two seconds while the count is at or above `CC_AGENT_BUILD_CAP` (default 2). Simultaneous commands can see the same free slot. A process-list error or the configured deadline releases the command. The hook passes the original Bash input through to the existing permission checks. See the [agent hook environment overrides](settings-reference.md#agent-hook-environment-overrides).

<!-- BEGIN AUTOGEN:hooks PreToolUse:Bash PreToolUse:Edit PreToolUse:Edit|Write PreToolUse:Bash|Edit|Write PreToolUse:Agent|Task -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PreToolUse` | `Bash` | None | No | 3630 s | `src/hooks/agent-priority.ts` `cap` | None | Waits for a build slot before a matching Bash command. |
| `PreToolUse` | None | `Bash(bun add*) Bash(bun install*) Bash(npm install*)` | No | Default | `src/scripts/check-docs-before-install.ts` | None | Reminds the agent to fetch docs before installing packages. |

| Event | Handler matcher | Handler source | Purpose |
|---|---|---|---|
| `PreToolUse` | `Bash` | `src/hooks/safety-net.ts` | Guards destructive commands, secret reads, and GitHub writes. |
| `PreToolUse` | `Edit\|Write` | `src/hooks/freeze-guard.ts` | Blocks edits outside the session's active freeze boundary. |
| `PreToolUse` | `Bash\|Edit\|Write` | `src/hooks/test-protect.ts` | Asks before recognized ways of disabling or deleting tests. |
| `PreToolUse` | `Agent\|Task` | `src/hooks/spawn-cap.ts` | Asks for confirmation when a session makes many Agent tool calls. |
| `PreToolUse` | `Bash` | `src/hooks/visual-proof.ts` | Requires visual proof in PR bodies when the branch changes design files. |
| `PreToolUse` | `Bash` | `src/hooks/config-guard.ts` | Asks before shell writes to MCP and plugin configuration. |
| `PreToolUse` | `Bash` | `src/hooks/linear-gate.ts` | Requires a Linear issue ID for PRs in mapped repositories. |
| `PreToolUse` | `Bash` | `src/hooks/sync-reminder.ts` | Reminds the agent about mapped targets missing from a commit. |
| `PreToolUse` | `Edit` | `src/hooks/pre-edit-validate.ts` | Checks that a file was read and the edit is appropriately sized. |
| `PreToolUse` | `Bash\|Edit\|Write` | `src/hooks/knowledge-hint.ts` | Shows cached team-knowledge notes relevant to the tool call. |

<!-- END AUTOGEN:hooks PreToolUse:Bash PreToolUse:Edit PreToolUse:Edit|Write PreToolUse:Bash|Edit|Write PreToolUse:Agent|Task -->

The permissions deny list is the security boundary. The safety net adds defense in depth. It asks when it cannot determine a push destination. GitHub organization rulesets also protect the default branch. See [Security](../SECURITY.md#enforcement-boundary-the-permissions-deny-list-not-safety-net) for limits.

Setup bakes approved personal safety-net overrides into the Bash dispatcher command. This makes the installed hook fingerprint cover the overrides and keeps environment variables or edits to the personal file from changing an active session's policy. Adding overrides requires terminal confirmation or `--accept-overrides`; `--migrate-only` refuses additions.

- `config-guard` and `test-protect` ask for approval because legitimate setup and code removal can trigger them. Computed paths and indirect writes limit command inspection, and removing individual assertions may evade the test guard.
- `visual-proof` uses the local branch diff. Editing a PR by explicit number, URL, or branch gives it no reliable diff. It checks readable inline or file-based bodies. A screenshot hosted on the PR branch at `raw.githubusercontent.com` may return 404 until merge.
- `linear-gate` checks the local override first. It fetches the shared map at most once per command with the current GitHub account and accepts issue IDs from other known teams. If GitHub cannot provide the map within 1.5 seconds, only local entries apply. If Linear is unreachable, use `CC_SKIP_LINEAR=1` on the affected command.
- `sync-reminder` checks staged paths before a Bash `git commit`. It also checks paths named after `--` and tracked working-tree changes with `--all`. [Sync targets reference](./settings-reference.md#sync-targets)
- `spawn-cap` counts Agent tool calls individually, including parallel calls. Workflow script spawns bypass the tool. The hook asks because large workflows legitimately spawn many agents.

### Browser agent hooks

The [browser](../agents/browser.md) and [tester](../agents/tester.md) agents declare hooks in their frontmatter. They live outside `config/40-hooks.json` and `audit:hooks`. Plugin agents ignore frontmatter hooks, so the plugin agent list omits both agents.

The browser guard fails closed. With Chrome it checks the tools and URL parameters and confines file access to a private findings directory in the system temp directory. It asks before explicit local navigation and rejects URLs with credentials so the prompt displays the real host. The Chrome server also blocks requests to cloud metadata hosts.

Browsee is a fallback on macOS when Chrome is absent from `/Applications/Google Chrome.app`, the location the pinned Chrome server checks. Browsee uses the user's signed-in profile. A per-run ownership record, stored outside the agent's file access, restricts access to tabs the hook sees the agent open. Tabs opened by a page lack that ownership record. The URL check sees only the initial URL. Redirects, links, subresources, and DNS resolution can reach destinations outside that check. Browsee can also add tool parameters independently of the guard. Treat these checks as a tripwire. The tester's guard covers only its Browsee calls: its Chrome, `Read`, `Write` and Bash calls get none of these checks, and Browsee also asks before public hosts.

Claude Code runs the agent's `Stop` hook as `SubagentStop` before stopping its MCP servers. The browser hook requests a normal Chrome exit so the browser can commit profile writes before Puppeteer forcibly stops it. The hook skips signaling if it cannot identify a unique Chrome server for the session. On Windows Claude Code closes the server's stdin and the server closes Chrome over CDP. The tester's `--tabs-only` mode only cleans up tab records.

### After tool execution

<!-- BEGIN AUTOGEN:hooks PostToolUse:Write|Edit PostToolUse:Agent PostToolUse:Bash PostToolUse:Bash|Agent PostToolUse:Agent|Task|EnterWorktree PostToolBatch PostToolUseFailure -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PostToolUse` | `Write\|Edit` | None | Yes | Default | `src/scripts/post-edit-tsc.ts` | None | Runs TypeScript checks after edits. |
| `PostToolUse` | `Bash` | None | Yes | 10 s | `src/scripts/log-bash.ts` | None | Writes a daily log of Bash commands with best-effort credential redaction. |
| `PostToolUseFailure` | None | None | No | 10 s | `src/scripts/post-failure.ts` | None | Logs tool failures and updates the escalation tallies. |
| `PostToolBatch` | None | None | Yes | 5 s | `src/scripts/ledger-record.ts` | None | Records file paths read or changed by the batch in the session ledger. |

| Event | Handler matcher | Handler source | Purpose |
|---|---|---|---|
| `PostToolUse` | `Agent\|Task\|EnterWorktree` | `src/hooks/session-worktrees.ts` | Tracks worktrees created by the session for cleanup. |
| `PostToolUse` | `Write\|Edit` | `src/scripts/post-edit.ts` | Formats edited files with Biome and reports SwiftLint violations in edited Swift files. |
| `PostToolUse` | `Bash\|Agent` | `src/hooks/tool-cadence.ts` | Reminds the agent to review queued subagent results. |
| `PostToolUse` | `Write\|Edit` | `src/hooks/promote-memory.ts` | Suggests sharing team-relevant project or feedback memory. |
| `PostToolUse` | `Agent` | `src/hooks/escalate-acted.ts` | Records when an agent acts on a model-escalation suggestion. |

<!-- END AUTOGEN:hooks PostToolUse:Write|Edit PostToolUse:Agent PostToolUse:Bash PostToolUse:Bash|Agent PostToolUse:Agent|Task|EnterWorktree PostToolBatch PostToolUseFailure -->

Treat Bash logs as sensitive. Redaction recognizes common credential forms and cannot guarantee arbitrary command text contains no secrets. Set `CLAUDE_LOG_RETENTION_DAYS` to change how long those logs stay on disk.

The ledger writes once per `PostToolBatch` so parallel calls do not race to append to the same file. The payload array is `tool_calls`, and its `tool_response` can include full file bodies. The ledger uses file paths only. In Claude Code 2.1.220, `PostToolUseFailure` carries its error as a top-level string in `error`.

### Compaction and stop

<!-- BEGIN AUTOGEN:hooks PreCompact PostCompact -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PostCompact` | None | None | No | Default | `src/scripts/post-compact.ts` | None | Attaches the native compaction summary to the session's handoff. |
| `PreCompact` | None | None | No | Default | `src/scripts/handoff.ts` `create --from-hook` | None | Saves task state before compaction. |

<!-- END AUTOGEN:hooks PreCompact PostCompact -->

`PreCompact` output is capped at 10,000 characters. The handoff stays on disk and the hook prints its path. The `PostCompact` payload carries `compact_summary` in Claude Code 2.1.220. The hook attaches that summary to the handoff from the same session.

<!-- BEGIN AUTOGEN:hooks Stop -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `Stop` | None | None | No | 5 s | `src/hooks/ask-gate.ts` | None | Blocks a turn ending in a prose question that should use AskUserQuestion. |

<!-- END AUTOGEN:hooks Stop -->

`Stop` and `SubagentStop` accept `hookSpecificOutput.additionalContext` to feed context back to the model and keep the turn going.

### Lifecycle events

<!-- BEGIN AUTOGEN:hooks SubagentStart SubagentStop TaskCreated TaskCompleted -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `SubagentStart` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `start` | None | Logs the subagent spawn. |
| `SubagentStop` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `stop` | None | Logs the subagent stop. |
| `TaskCreated` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `task` | None | Logs the task creation. |
| `TaskCompleted` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `complete` | None | Logs the task completion. |

<!-- END AUTOGEN:hooks SubagentStart SubagentStop TaskCreated TaskCompleted -->

<!-- BEGIN AUTOGEN:hooks Notification -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `Notification` | None | None | Yes | 10 s | `src/scripts/notify.ts` | None | Sends desktop notifications. |

<!-- END AUTOGEN:hooks Notification -->

Claude Code 2.1.295+ reports status via OSC 7501 in supporting terminals, including Programa.

<!-- BEGIN AUTOGEN:hooks SessionEnd -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `SessionEnd` | None | None | Yes | 70 s | `src/hooks/session-worktrees.ts` | None | Asks Programa to remove eligible worktrees created in this session. |
| `SessionEnd` | None | None | Yes | 30 s | `src/scripts/handoff.ts` `create --from-hook` | None | Saves task state at session end. |

<!-- END AUTOGEN:hooks SessionEnd -->

Cleanup considers worktrees the session creates through `EnterWorktree` or Agent isolation. It uses structured tool results to avoid guessing paths from text or from the session's starting directory. It delegates eligibility to Programa, which protects dirty worktrees, worktrees with ignored `.env` files, open workspaces, and running processes. Missing or incompatible Programa leaves the worktrees in place. Set `CC_SESSION_WORKTREE_CLEANUP_ENABLED=false` in settings `env` to disable tracking and cleanup.

### WorktreeCreate / WorktreeRemove

<!-- BEGIN AUTOGEN:hooks WorktreeCreate WorktreeRemove -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `WorktreeCreate` | None | None | No | 180 s | `src/hooks/worktree-cow.ts` `create` | None | Creates a copy-on-write worktree. |
| `WorktreeRemove` | None | None | No | 60 s | `src/hooks/worktree-cow.ts` `remove` | None | Removes a discarded worktree. |

<!-- END AUTOGEN:hooks WorktreeCreate WorktreeRemove -->

Full setup enables the worktree hooks on macOS and Linux. Windows uses native worktrees.

The create hook honors `worktree.baseRef` and clones clean files that match the target commit on filesystems that support copy-on-write. Git verifies the cloned files and checks out the rest. The hook clones `node_modules` at the root and in workspace directories when the corresponding lockfiles match byte for byte. If cloning fails, it falls back to `git worktree add`.

The hook reserves stdout for the final path, refuses symlinked worktree parents, and copies `.worktreeinclude` files only within the worktree. The remove hook operates on registered, unlocked worktrees in the managed directory. Claude Code does not fire `WorktreeRemove` when an isolated subagent finishes, so session cleanup uses the recorded worktree paths.

## Adding New Hooks

Use `src/lib/hook-runtime.ts` to read stdin, emit context, and keep hook state. For a synchronous handler on `UserPromptSubmit`, `PreToolUse`, or `PostToolUse`, export `main(io: HookIO)`, add its metadata and loader to the dispatcher, and check that the entry's matcher and timeout cover it. For an async or filtered command, add an entry to `config/40-hooks.json`. Quote the installed script path. A dispatched handler blocks with `io.block(reason)` and asks for approval with `io.ask(reason)`; calling `process.exit` would end the shared dispatcher before it answers. Only a standalone command uses exit 2 to block a PreToolUse call.

Run the hook with a representative JSON payload on stdin, then trigger it in Claude Code to check the actual result. Run `bun run docs:hooks` to update the tables.

## Debugging Hooks

`claude --debug` reports the command, plugin, outcome, and duration for completed command hooks. Use `bun run hooks:bench` for offline synchronous-hook timings. The following files help trace events:

| File | Contents |
|---|---|
| `~/.claude/hooks.log` | General hook output |
| `~/.claude/swarm.log` | Agent and task activity |
| `~/.claude/sessions.log` | Session events |
| `~/.claude/logs/tool-failures.log` | Tool failures |
| `~/.claude/safety-net.log` | Safety-net blocks |
| `~/.claude/logs/bash-*.log` | Daily Bash command logs |
