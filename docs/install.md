# Installation reference

> **Audience:** new users, administrators, and maintainers
> **Purpose:** document requirements, choices, flags, side effects, ownership, rollback, and uninstall
> **Status:** canonical installer reference

One installer configures Claude Code, Codex, and Antigravity. Preview from a checkout when you
want to see every planned action before the installer changes product state.

```mermaid
flowchart LR
    A[Choose hosts] --> C{Full or light for Claude and Codex?}
    C --> D[Preview with dry-run]
    D --> E[Install managed files]
    E --> F[Restart host]
    F --> G{Codex plugin installed?}
    G -- yes --> H[Review hooks]
    G -- no --> I[Run health check]
    H --> I
    I --> J[Run read-only first task]
```

## Requirements

Install and authenticate at least one supported product first:

- [Claude Code setup](https://docs.anthropic.com/en/docs/claude-code/getting-started)
- [Codex CLI](https://developers.openai.com/codex/cli/)
- [Antigravity setup](./antigravity.md)

cc-settings also needs Git and Bun 1.2.21 or newer. The shell and PowerShell bootstraps install Bun
when it is missing. That may create `~/.bun`; cc-settings uninstall does not remove Bun. The
`npx darkroom-settings` form additionally needs Node 18+ (for `npx` itself); it runs the same
bootstrap, so every other requirement is identical.

The full Claude profile uses `jq` in several skill shell snippets. The installer can use the
available system package manager to install it. That operation may prompt for administrator access,
and uninstall does not remove the system package. Runtime hooks themselves are TypeScript and do
not shell out to `jq`.

Full Codex installation and lifecycle operations that change plugin enrollment require the `codex`
executable. A fresh `--target=codex --light` install does not. The full Codex profile includes the
fixed HTTPS Figma MCP server, which may ask you to authenticate.

MCP means Model Context Protocol, the interface used to connect external tool providers. A
lifecycle hook is a small program that runs around a product event such as a tool call, push, or
session end. A sentinel is the installer-owned version and ownership record used for safe updates
and undo.

## One-line install

**Any platform (Node 18+):**

```bash
npx darkroom-settings
```

Every installer flag is forwarded (`npx darkroom-settings --target=claude --light`); `bunx darkroom-settings`
works the same way. The npm package (`npm-installer/` in this repository) is a downloader only: it
fetches the official bootstrap over HTTPS and runs it, and the bootstrap installs from its pinned
GitHub origin exactly as the curl form below does. npm never distributes the configuration itself.

**macOS or Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/darkroomengineering/cc-settings/main/setup.sh | bash
```

Every `setup.sh` flag works remotely. Put flags after `-s --` in the piped form, or after the
process-substitution form — both reach the installer unchanged:

```bash
curl -fsSL https://raw.githubusercontent.com/darkroomengineering/cc-settings/main/setup.sh | bash -s -- --target=claude --light
bash <(curl -fsSL https://raw.githubusercontent.com/darkroomengineering/cc-settings/main/setup.sh) --dry-run
```

A lone downloaded `setup.sh` behaves the same way: run `bash setup.sh [flags]` from anywhere and
it clones the official repository first. Running it with `sh` instead of `bash` re-executes under
bash automatically.

**Windows PowerShell:**

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/darkroomengineering/cc-settings/main/setup.ps1 | iex"
```

The `iex` form runs the default `auto` target. To pass flags remotely, invoke the downloaded
script as a script block — its arguments reach `setup.ps1` unchanged:

```powershell
powershell -ExecutionPolicy Bypass -c "& ([scriptblock]::Create((irm https://raw.githubusercontent.com/darkroomengineering/cc-settings/main/setup.ps1))) --target=claude --light"
```

On macOS and Linux, the remote bootstrap maintains a durable source checkout at:

```text
${XDG_DATA_HOME:-$HOME/.local/share}/cc-settings/source
```

An existing path is accepted only when it is a real, clean Git checkout with the exact official
HTTPS origin and no commits beyond official `main`. Updates clone official `main` into an isolated
staging directory, prove the existing checkout can fast-forward to that exact commit, then replace
the managed checkout atomically. They do not execute hooks, filters, file monitors, proxies, or
other Git configuration from the existing checkout. The durable checkout makes auto-update and
later maintenance independent of temporary directories.

Clone manually when you want a source checkout that you own:

```bash
git clone https://github.com/darkroomengineering/cc-settings.git
cd cc-settings
bash setup.sh --target=both --dry-run
bash setup.sh --target=both
```

On Windows, use `.\setup.ps1` in place of `bash setup.sh`.

## Select a target

Use `--target=auto|claude|codex|antigravity|both|claude-antigravity|all` with installation and every lifecycle
command. Unknown flags and invalid values fail before any product changes.

| Target | Behavior |
|---|---|
| `auto` | Default. Selects Claude Code and detects `codex` and `agy` on `PATH`. |
| `claude` | Manages only `~/.claude` and the cc-settings-owned Claude entries in `~/.claude.json`. |
| `codex` | Manages only `$CODEX_HOME`, or `~/.codex` when `CODEX_HOME` is unset. |
| `antigravity` | Manages the Antigravity plugin or global configuration under `~/.gemini`. |
| `both` | Manages Claude Code and Codex in one compensated operation. |
| `claude-antigravity` | Manages Claude Code and Antigravity in one compensated operation. |
| `all` | Manages Claude Code, Codex, and Antigravity in one compensated operation. |

## Full and light profiles

Full is the default. `--light` selects the smaller profiles for Claude Code and Codex.
Antigravity uses its full package whenever selected.

| Surface | Claude light | Claude full | Codex light | Codex full |
|---|---|---|---|---|
| Shared skills | `share-learning` only | All 24 | None through plugin | All 24 through plugin |
| Instructions | Claude defaults | Darkroom instructions, rules, and profiles | Managed Darkroom `AGENTS.md` block | Same managed block |
| Role agents | None | All Claude roles | None | Native roles except `codex-verifier`, plus `claude-verifier` |
| Hooks | Statusline only | Full Claude hook set | None through plugin | Compatible user hooks |
| MCP servers | None | Context7, TLDR, Figma; Chrome DevTools inside the `tester` and `browser` agents | None | Fixed HTTPS Figma only |
| Runtime and sentinel | Yes | Yes | Yes | Yes |

Re-run with or without `--light` to switch tiers. The installer removes only entries recorded as
cc-settings-owned.

## Public flags

Run `bash setup.sh --help` or `.\setup.ps1 --help` for the wrapper you use.

An interactive install asks all of its questions before it changes anything: target selection
with `--target=auto`, the TypeSafe key when none is set, daily auto-update on a
first macOS install, whether to install rsrc, and whether to remove skills cc-settings
no longer ships. After that it runs
unattended, printing numbered phases and a live spinner with elapsed seconds on each slow step.
Without a terminal (CI, the auto-update job), it prints plain lines and uses the same defaults.

| Flag | Effect |
|---|---|
| `--target=auto|claude|codex|antigravity|both|claude-antigravity|all` | Select the products to manage. |
| `--source=<dir>` | Use an explicit cc-settings source checkout. The wrappers normally set this. |
| `--dry-run` | Print the planned operation without changing product state. |
| `--light` | Install or switch to the light profile. Omit for full. |
| `--fresh` | Reinstall as if from scratch: removes settings.json, prior-install state, and the repo's local approvals, then installs the full baseline. Login, history, and memory untouched. Recover with --rollback. |
| `--accept-overrides` | Apply `~/.claude/personal-overrides.json` without asking when its safety-net allow list or dropped rules differ from the last install. Without it a terminal asks first and a non-interactive run stops before changing anything. |
| `--status` | Report installed versus packaged health for the selected target. |
| `--rollback[=TIMESTAMP]` | Restore the newest eligible backup or the named backup. |
| `--uninstall` | Remove managed state for the selected target and keep backups. |
| `--auto-update=on|off` | Enable or disable the macOS daily update job. |
| `--interactive` | Prompt on supported Claude settings conflicts instead of using non-interactive merge defaults. `CC_INTERACTIVE=1` is equivalent. |
| `--migrate-only` | Run only the Claude settings migration and sentinel path. Select a target that includes Claude Code. Changed personal overrides require a full setup. |
| `--help`, `-h` | Show public wrapper usage and every supported flag. |

## Side effects and ownership

The installer owns only the rows marked managed. Paths installed by another product manager remain
outside cc-settings ownership.

| Path or system surface | Action and possible prompt | Ownership | Rollback and uninstall |
|---|---|---|---|
| Claude Code or Codex executable | Required before the selected full install; authentication belongs to that product. | Not owned | Never removed. |
| `${XDG_DATA_HOME:-$HOME/.local/share}/cc-settings/source` | Remote installs (`npx darkroom-settings`, the shell one-liner, or a lone downloaded `setup.sh`) create or atomically replace the durable checkout with a fresh, config-isolated copy of official `main`. It refuses a symlink, wrong origin, dirty tree, local commits, or unsafe collision. | Managed remote-install source | Product rollback does not rewind the Git checkout. Uninstall leaves it for maintenance and recovery. |
| A manual cc-settings clone | Read and executed as the source. | User owned | Never removed or changed by uninstall. |
| `~/.bun` | Bootstrap may install Bun when missing. | Not owned | Never removed. |
| System `jq` package | Full Claude install may invoke brew, apt, dnf, yum, pacman, zypper, apk, choco, scoop, winget, or MacPorts. Administrator prompt depends on the manager. | Not owned | Never removed. |
| Worktree hooks | Full setup enables [copy-on-write worktrees](./hooks-reference.md#worktreecreate--worktreeremove) on macOS and Linux. Windows uses native worktrees. | Managed hooks | Removes the hook entries. |
| `rsrc` (`~/.local/bin`, or `$UV_TOOL_BIN_DIR`) | Lets agents read X posts, threads and timelines, Reddit threads, Hacker News, YouTube details and transcripts, public LinkedIn posts and App Store reviews through the [`research-sources`](./skills.md) skill. On macOS and Linux, a full Claude, Codex or combined install without rsrc asks once, when uv is present and a terminal is attached, whether to run `uv tool install git+https://github.com/SamuelZ12/research-sources@e8d2b62820f7ce3b137705cf0ac1f47b52b02395`, a reviewed commit of [research-sources](https://github.com/SamuelZ12/research-sources) (MIT, Samuel Zhang); otherwise it prints that command. A no is remembered in `~/.claude/.rsrc-declined` (`$CODEX_HOME/.rsrc-declined` for a Codex-only install), and `CC_RSRC=0` silences the offer. An rsrc that is already installed is left alone, whatever its commit. On Windows, which upstream has not tested, setup prints the command instead of offering it. rsrc can call optional extras that are separate installs cc-settings does not vet: yt-dlp, deno, vidscribe, Ego Lite and Chrome. Without an X session, X search queries go to FxTwitter, a third party, and Hacker News queries go to Algolia. X search and Reddit search run as your own account; setting up cookies, `rsrc x connect` or Ego Lite is your step. Keep X cookies in the mode-600 `~/.config/rsrc/x.env`, never in an exported `AUTH_TOKEN`, and use the Chrome window `rsrc x connect` opens only for X, since it keeps a loopback debug port open until you quit it (see upstream's [X session guide](https://github.com/SamuelZ12/research-sources/blob/e8d2b62820f7ce3b137705cf0ac1f47b52b02395/docs/x-session.md)). | Not owned | Never removed. Uninstall leaves the `.rsrc-declined` marker. |
| 1Password app and CLI (`op`) | Lets agents load secrets from 1Password into processes without seeing the values, through the [`1password`](./skills.md) skill. On macOS and Windows, a full Claude install missing either piece asks, when a terminal is attached, whether to run `brew install --cask 1password 1password-cli` (macOS) or `winget install -e --id AgileBits.1Password` and `winget install -e --id AgileBits.1Password.CLI` (Windows); the default is no, and without a terminal (the nightly auto-update) it only prints the command. brew or winget may ask for an administrator password. Linking the CLI stays your step: 1Password app > Settings > Developer > Integrate with 1Password CLI. | Not owned | Never removed. |
| `~/.claude/CLAUDE.md`, `AGENTS.md`, `settings.json`, `skills/`, `agents/`, `profiles/`, `rules/`, `src/` | Full or light Claude footprint. A first install refuses an unowned same-path collision, except `CLAUDE.md` and `AGENTS.md`: when either holds bytes cc-settings did not write, setup saves them to `~/.claude/backups/<name>.user-edit-<timestamp>` and installs its own copy. | Managed files recorded by hash in the Claude sentinel | Rollback restores the backup snapshot. Uninstall removes owned files only. |
| `~/.claude/personal.md` | Full install creates it once, only when nothing exists at that path. The installed `CLAUDE.md` imports it last, so your own global instructions load in every Claude Code session and subagent. Codex does not read it. | User owned; never recorded in the sentinel | Never replaced, backed up, rolled back, or removed. |
| `~/.claude/src/node_modules` | Installer runs `bun install --production --frozen-lockfile --ignore-scripts` inside the managed runtime. It is a real directory, not a link to the checkout. Legacy owned source links are replaced during update. | Managed runtime dependencies | Regenerated by install; removed by uninstall. The source checkout can disappear without breaking installed scripts. |
| `~/.claude.json` | Full Claude install composes the four managed MCP server entries while preserving unrelated user servers. | Only recognized cc-settings entries | Rollback restores captured state; uninstall removes recognized managed entries. |
| `~/.claude/backups` | Created before destructive Claude changes. | Managed backup store | Rollback reads it. Uninstall leaves backups. |
| Claude plugin store (`fast-jev-compaction@fast-jev-compaction`, `compaction-trigger@cc-settings`) | Sets `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` in `settings.json` env, registers the `fast-jev-compaction` and `cc-settings` marketplaces, and installs both plugins via the `claude` CLI when it's on PATH. A TypeSafe key unlocks verbatim Jev compaction: an interactive install prompts for it once (input hidden; Enter skips), `--typesafe-key=<key>` supplies it non-interactively, and either way it is stored through the plugin's sensitive `apiKey` option and written as `TYPESAFE_API_KEY` into the settings `env` block (mode 600), so the session banner, hooks, and scripts can read it; the plugin store is opaque to everything but the plugin. Before the prompt, and after `--typesafe-key`, the installer lists what a key sends to api.typesafe.ai and that prompt scoring and drift scoring stay off in a project until it sets `CC_TYPESAFE_PROJECT=1` in its settings `env` (see [TypeSafe: what is sent](./hooks-reference.md#typesafe-what-is-sent-and-the-per-project-opt-in)); `fast-jev-compaction` itself is not gated by that variable. A key already present as `TYPESAFE_API_KEY` in the shell or the settings `env` block is used as is. Add one later with `printf '{"apiKey":"<key>"}' | claude plugin configure fast-jev-compaction@fast-jev-compaction --values-stdin`, which keeps the key out of process arguments (Claude Code 2.1.285+). Without a key, both plugins fall back to native behavior. Fail-open: a failed `claude plugin ...` call only warns. Skipped for the light profile, when `claude` is absent, or when `CC_SETTINGS_SKIP_PLUGIN_INSTALL=1`. See [Function hooks](./hooks-reference.md#function-hooks-early-access). | Not owned (product-managed plugin store) | Never removed automatically — uninstall prints `claude plugin remove fast-jev-compaction@fast-jev-compaction && claude plugin remove compaction-trigger@cc-settings`. |
| `~/Library/LaunchAgents/com.darkroom.cc-settings-autoupdate.plist` and Claude update logs | On macOS, an interactive first install can ask whether to enable a daily 10:00 local update. Explicit `--auto-update` overrides the remembered choice. | Managed scheduler state | Rollback restores the scheduler state captured in that backup. Check or override enrollment afterward. Uninstall and `--auto-update=off` remove the managed job. |
| `$COPILOT_HOME/copilot-instructions.md` or `~/.copilot/copilot-instructions.md` | Claude install, rollback, and uninstall sync a marked block copied from the installed `~/.claude/AGENTS.md`, and preserve surrounding text. Skipped when the Copilot CLI config directory does not exist. | Managed block | Re-synced after rollback; removed (with the file, when it held nothing else) once `~/.claude/AGENTS.md` is gone. |
| `$CODEX_HOME/AGENTS.md` or `~/.codex/AGENTS.md` | Writes only the marked Darkroom block and preserves surrounding text. | Managed block | Rollback restores the snapshot; uninstall removes only the block. |
| `$CODEX_HOME/agents/*.toml` and `$CODEX_HOME/rules/darkroom.rules` | Full profile writes native roles and command policy. A first install refuses unowned same-name files. | Files listed in the Codex sentinel | Tier switch, rollback, and uninstall remove only recorded files. |
| `$CODEX_HOME/darkroom/source` | Copies an allowlisted runtime package and installs production dependencies. | Managed | Restored or removed with Codex lifecycle operations. |
| `$CODEX_HOME/plugins` enrollment and fixed Figma MCP | Full profile calls the Codex plugin CLI and asks Codex to manage plugin trust. | Managed enrollment, product-owned cache | Rollback restores captured enrollment; uninstall removes cc-settings enrollment. |
| `$CODEX_HOME/backups/cc-settings` | Stores Codex snapshots. | Managed backup store | Rollback reads it. Uninstall leaves backups. |
| `~/.agents/skills` and `$CODEX_HOME/config.toml` (or `~/.codex/config.toml`) | Full Codex install and dry-run read direct child names to warn about legacy entries that duplicate plugin skills. The migration reads Desktop's import-sync setting because enabled sync recreates moved directories. It never edits the Codex config. | Not owned | Run `bun run migrate:codex-skills` to preview. If Desktop import sync is enabled, disable it, restart Codex, and preview again; `--apply` otherwise refuses without moving files or creating a backup. A permitted apply writes a timestamped backup and preserves non-overlaps. |
| `~/.gemini/config/plugins/darkroom` (or `~/.gemini/config/{skills,agents,rules,hooks.json,mcp_config.json,cc-settings-runtime}`) | Antigravity plugin (when `agy` is on `PATH`) or fallback shared files. Skips user-owned entries and stops on a user-owned `darkroom` plugin or runtime directory. | Managed plugin or recorded files | Rollback restores the backup snapshot; uninstall removes owned entries. |
| `~/.gemini/cc-settings` | Stores Antigravity install state (`installed.json`), releases, and backups. | Managed state and backup store | Rollback reads it. Uninstall leaves backups. |
| `~/.gemini/antigravity-cli/settings.json` | Merges supported POSIX command denies into `permissions.deny` and records the added entries. | Only recorded `permissions.deny` entries | Rollback restores prior values; uninstall removes recorded entries. |

Reinstalls preserve unrelated Claude permissions, custom hooks, local overrides, and MCP servers,
including unknown fields in existing MCP server definitions.
They preserve unrelated Codex agents, rules, and text outside the marked `AGENTS.md` block. The
Claude settings merge compares values with the previous install's recorded **team contribution**
(`team_settings`), never the merged restoration snapshot (`settings`). A differing personal value
survives; a value still equal to the prior team default follows a changed default, and retired env
keys are removed only when their value still matches the prior team's value. Explicit legacy
migrations still apply. Legacy snapshots without `team_settings` cannot prove ownership and retain
user-wins behavior. A personal value equal to a recorded team default is indistinguishable from an
unchanged default. The install output reports updates and retirement as "Updated N stale
default(s)" and "Pruned N env var(s)". See [settings merge behavior](./settings-reference.md#re-install-merge-behavior)
for field-specific policies.

Project initialization uses a separate ownership check. `project-init` replaces existing
instruction files only when their first line matches a supported generated cc-settings ownership
stamp. A heading or personal instruction that merely mentions `cc-settings` does not authorize
overwrite; custom files are preserved.

Managed source inventories are explicit and versioned. Each install records its manifest
version, and every version keeps the exact file list that installer copied, for rollback and
uninstall. `bun run manifests:emit` derives the current Claude (full and light) and Codex runtime
lists from the tracked source tree, using the rules and exceptions in
`src/scripts/emit-manifests.ts`. When a list changed, it appends a new version record to
`src/lib/generated/current-manifests.ts`. After adding, removing, or renaming an installed file,
`git add` it, run `bun run manifests:emit`, and commit the result. CI runs the same emit and fails
on any diff, or when the records do not extend main's records unchanged
(`bun run manifests:check` runs both against `origin/main`). Never edit the generated records or the hand-written versions before them in
`src/lib/claude-managed-file-manifests.ts` and `src/lib/codex-runtime-manifests.ts`.
The installer separates settings and ownership (`claude-install-settings.ts`,
`claude-install-ownership.ts`), lifecycle coordination (`install-lifecycle.ts`), display
(`install-display.ts`), and rollback validation (`claude-rollback-validation.ts`) under `src/lib/`.
Codex runtime, backup, native-agent, and manifest handling live in their corresponding
`src/lib/codex-*.ts` modules.

Installer lock acquisition and release serialize ownership transitions through the exclusive
`install.lock.guard` sidecar. A stranded guard fails closed instead of being reclaimed
automatically: retry first, and remove it manually only after verifying that no installer is
running. Cleanup attempts every acquired lock release and reports aggregated failures.

If Codex reports shortened skill descriptions, follow the
[duplicate legacy skill migration](./codex.md#if-codex-says-skill-descriptions-were-shortened).

## Auto-update

Auto-update is an opt-in macOS scheduler. An interactive first install asks once whether to check
official `main` from isolated staging and rerun setup each day at 10:00 local time. Non-interactive
installs do not create a new decision unless `--auto-update=on|off` is explicit.

The job validates the exact enrolled checkout path and official origin, clones official `main` into
isolated staging, and runs setup from staging when official `main` carries a newer version than the
installed one. Local edits, untracked files, feature branches, and local commits in the enrolled
checkout never block the update, and the job leaves that checkout, including ignored files,
branches, tags, reflogs, and local Git configuration, untouched. It never executes mutable Git configuration from the enrolled checkout.
The job records the result in Claude logs. It does not roll back product files after a later setup
failure.

Because auto-update leaves the enrolled checkout untouched, status from that checkout can later say
the packaged source is older than the installed version. Update or replace the checkout before a
manual reinstall. Use `--rollback` when you explicitly intend to downgrade; a normal install refuses
to replace a newer installed version with older packaged source.

Rollback restores the scheduler state saved with the selected backup. If the backup was enrolled,
the job can become enrolled again. Check status and override it when needed:

```bash
bash setup.sh --target=claude --status
bash setup.sh --target=claude --auto-update=off
```

Read the [auto-update threat model](../SECURITY.md#the-auto-update-launchd-job--a-persistence-surface-outside-the-four-layers)
before enabling it on a security-sensitive machine.

## Lifecycle commands

Use the smallest product target that contains the problem:

```bash
bash setup.sh --target=both --dry-run
bash setup.sh --target=both --status
bash setup.sh --target=claude --rollback
bash setup.sh --target=codex --rollback=20260819120000
bash setup.sh --target=both --uninstall
```

Claude and Codex keep separate backup stores. A successful `both` operation gives the paired
backups one shared ID. Bare combined rollback selects the newest common pair and ignores a newer
one-sided backup left by a failed operation. An explicit combined timestamp must identify exactly
one common pair. `all` uses a shared backup ID across all three product stores.

Rollback restores files and scheduler or plugin state captured in the backup. Uninstall removes
managed product state and leaves backup stores, Bun, `jq`, the selected products, and manual source
checkouts in place.

## Finish the installation

1. Restart each selected product after a full cc-settings setup to load its instructions, settings, and hooks.
2. In Codex full installs, open `/hooks` and review the hooks.
3. Run product-specific status from the checkout.
4. Claude users can inspect user-scope behavior with
   `bun ~/.claude/src/scripts/whats-on.ts`.
5. Follow [your first session](./first-session.md) and run a read-only exploration task.

For a plugin-only install in Claude Code 2.1.337, use `/plugin install <git address>` with a `git@`, `https://`, or `owner/repo` address. An open session can also discover plugins installed from another terminal or by a SessionStart hook without `/reload-plugins`. If your organization blocks the plugin, Claude Code rejects configuration options for it. In VS Code, the install prompts only for required options without defaults, and saving them needs no restart.

See [troubleshooting](./troubleshooting.md) for hook warnings, missing prerequisites, rollback, and
host-specific inspection. For Antigravity paths, permission mapping, and hook coverage, see
[Antigravity support](./antigravity.md).
