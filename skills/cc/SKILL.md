---
name: cc
argument-hint: "[sync|update|migrate]"
description: Sync cc-settings with Claude Code, Codex, and Antigravity upstreams, update a local install, or migrate a project's CLAUDE.md to AGENTS.md. Triggers "sync with claude code", "update cc-settings", "migrate to agents.md".
---

# cc — cc-settings management

Three-mode skill: **sync** keeps the repo current with the Claude Code, Codex,
and Antigravity upstreams (maintainer task); **update** refreshes the active
Claude Code, Codex, Antigravity, or combined local install (everyone); **migrate**
moves a project's `CLAUDE.md` into `AGENTS.md` so every coding agent reads one file.

## Mode: sync

Audit cc-settings against the Claude Code, Codex CLI/app, and Antigravity
CLI/app/IDE changelogs and `upstream/sources.json`; identify features to adopt
and native duplication to remove; stops for approval.

Run it by hand each week; no scheduled job runs it. Detection is scripted;
what to adopt and what counts as duplication are calls made at the Phase 4 gate.

### Before you start

Run from the `cc-settings` repo root with a clean working tree (`pwd`, `git status`).
If it is dirty, ask the user to commit or stash first so the diff is reviewable.

### Phase 1 — Detect drift

```bash
bun run upstream:scan
```

Compares `upstream/claude-code-manifest.json`, `upstream/codex-manifest.json`,
and `upstream/antigravity-manifest.json` against live `@anthropic-ai/claude-code`
npm, `@openai/codex` npm, and `google-antigravity/antigravity-cli` GitHub releases
(`manifest=A → live=B`).

It also reads the Codex app/IDE RSS feed (`codex app changelog: N entries after
<date>` after `appChangelogLastScan`), the Antigravity App and IDE panels on
`https://antigravity.google/docs/changelog/` (`antigravity changelog: N entries
after <date>` after `changelogLastScan`), and each outside project in
`upstream/sources.json` since `lastReviewed`. Unreachable lookups print
`<unknown — reason>` and end with `incomplete:`; name each unreachable one in the plan.

If nothing drifts and there is no `incomplete:` line, report "already in sync at
Claude Code v<X>, Codex v<Y>, Codex app changelog through <date>, Antigravity CLI
v<Z>, Antigravity changelog through <date>, outside sources" and end. An incomplete
scan is never "in sync". If only some sources drift, run the remaining phases for
those alone and say which.

### Phase 2 — Fetch the upstream changelog

Fetch the official changelog and extract entries between the manifest version
(exclusive) and the live version (inclusive):

```
WebFetch url: https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md
prompt: Extract entries for versions <A+1> through <B> verbatim. List each
        version's bullet points exactly as written.
```

Quote upstream bullets verbatim so the user can check your categorization.

#### Codex

Codex publishes release notes per GitHub release, not a changelog file. Stable
releases are tagged `rust-v<X>`; alpha tags and Python SDK tags are not
tracked. List the stable versions after the manifest version, then read each
release body verbatim:

```bash
gh release list -R openai/codex --exclude-pre-releases --limit 20 \
  | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\s' | awk '{print $1}'
gh release view rust-v<X> -R openai/codex --json body --jq '.body'
```

#### Codex app and IDE extension

Members who install cc-settings for Codex may run it in the desktop app or the
IDE extension instead of the CLI. Both read the same `AGENTS.md`, skills,
plugins, hooks and `config.toml`, and their release notes live only on the
shared changelog (the CLI's `rust-v` notes do not repeat them):

```bash
bun src/upstream/scan.ts --codex-app-entries
```

This prints each entry from the scan's list verbatim, iOS releases already
dropped. Triage them like CLI notes; the ones that matter name `AGENTS.md`,
skills, plugins, hooks, `config.toml`, sandboxing, or a model the bridge pins.
A ChatGPT-only entry is a SKIP.

#### Antigravity CLI

Antigravity CLI publishes release notes per GitHub release on `google-antigravity/antigravity-cli`:

```bash
gh release list -R google-antigravity/antigravity-cli --exclude-pre-releases --limit 20
gh release view <X> -R google-antigravity/antigravity-cli --json body --jq '.body'
```

#### Antigravity App and IDE

```bash
bun src/upstream/scan.ts --antigravity-entries
```

Prints each Antigravity App and Antigravity IDE entry after `changelogLastScan`.
Triage entries that affect `plugin.json`, `rules/`, `agents/`, `skills/`, `hooks.json`,
`mcp_config.json`, CLI `permissions.deny`, `agy plugin`, or tool names; UI-only items are SKIP.

#### Outside sources

If Phase 1 lists changed outside sources, `bun src/upstream/scan.ts --sources [owner/name ...]`
prints their newest release notes and commit subjects; triage them like CLI notes (an ADOPT names
the `where` paths it touches). Open any `full range:` or `all releases:` link before moving a date.

### Phase 3 — Cross-reference cc-settings

For each upstream change, decide which bucket it falls into. Read these files
to inform the decision (use parallel tool calls):

| Bucket | What to check |
|---|---|
| Settings keys | `src/schemas/settings.ts` (zod schema, strict — drift fails parse) |
| Hook events / types | `src/schemas/hooks.ts` (discriminated union) |
| MCP fields | `src/schemas/mcp.ts` (shared `mcpCommon` for cross-transport fields) |
| Env vars | `upstream/claude-code-manifest.json` `knownEnvVars`, `docs/settings-reference.md` env table, `config/10-core.json` `env` block |
| Hook wiring | `config/40-hooks.json`, `src/hooks/`, `src/scripts/` |
| Statusline | `src/hooks/statusline.ts` (Payload type) |
| Agent frontmatter | `agents/*.md` (currently uses `tools`, `disallowedTools`, `maxTurns`, `permissionMode`, `effort`, `isolation`, `hooks`, `mcpServers`, `initialPrompt`) |
| Slash commands | `docs/skills.md`, `skills/*/SKILL.md` triggers |
| User-facing docs | `MANUAL.md`, `CLAUDE-FULL.md`, `docs/settings-reference.md`, `docs/hooks-reference.md` |
| Outside sources | `upstream/sources.json`, then the entry's `where` paths |

For Codex changes, cross-reference these surfaces instead. There is no zod
schema for any of them; `upstream/codex-manifest.json` `knownConfigSurfaces`
lists what the installer writes or reads so a release note that names one is
easy to spot.

| Bucket | What to check |
|---|---|
| Native agents (`agents/*.toml` fields) | `src/lib/codex-native-agents.ts`, `codex/agents/` |
| Command policy (`rules/*.rules`) | `codex/rules/darkroom.rules` |
| Plugin manifest and hooks | `plugin.json`, `mcp.json`, `codex/hooks.json` (installed as `$CODEX_HOME/hooks.json`), `src/lib/codex-runtime-manifests.ts` |
| `config.toml` keys the installer reads | `src/lib/codex-install-state.ts`, `src/lib/codex-skill-budget.ts` |
| Skill loading and budgets | `src/lib/lint-skills.ts`, `docs/codex.md` "skill descriptions were shortened" |
| Bridge (`codex exec`, `codex review`, model pins) | `src/lib/claude-bridge.ts`, `codex-run.ts`, `docs/codex-bridge.md` |
| User-facing docs | `docs/codex.md`, `codex/AGENTS.append.md` |
| App or IDE-only behavior (a surface that loads differently outside the CLI) | `docs/codex.md` (the IDE extension and plugins note) |

For Antigravity changes, cross-reference `upstream/antigravity-manifest.json` `knownConfigSurfaces`:

| Bucket | What to check |
|---|---|
| Plugin manifest, rules, agents, MCP | `src/lib/antigravity-package.ts` (`plugin.json`, `AGENTS.md`, `HOST_RULES`, `NATIVE_TOOLS`, `mcp_config.json`, 24 KB rule limit) |
| Hooks and adapter | `src/lib/antigravity-hooks.ts`, `src/scripts/antigravity-hook.ts` (`PreToolUse`, `PreInvocation`, JSON `decision: "deny"`) |
| Shared settings and CLI permissions | `src/lib/antigravity-settings.ts` (`hooks.json`, `mcp_config.json`, `antigravity-cli/settings.json` `permissions.deny`) |
| Installer, `agy plugin`, state | `src/lib/antigravity-install.ts`, `src/lib/antigravity-state.ts` |
| User-facing docs | `docs/antigravity.md` |

Bucket each change as one of:

- **ADOPT** — new upstream feature worth taking. List the exact files to edit.
- **DEDUPE** — native feature that now overlaps with cc-settings code. List the
  files/lines to delete. Look hardest for these — they're the cleanup wins.
- **DOCS-ONLY** — purely a documentation update (e.g. slash command renamed,
  table needs refresh).
- **SKIP** — not relevant (Windows-only, enterprise-only, fixes a bug we
  didn't have, etc.). Briefly say why.

#### Common DEDUPE patterns to look for

- A new built-in hook event subsumes a custom hook script.
- A new tool replaces a wrapper we maintain.
- A new frontmatter field replaces a script-driven workaround.
- A new env var replaces a custom env-var dance.

### Phase 4 — Stop. Present the plan.

Write a markdown plan headed `## Claude Code v<A> → v<B>, Codex v<C> → v<D>, Antigravity CLI v<E> → v<F> sync plan`
(including app/IDE changelog date ranges and omitting unchanged sources) with four tables:
**Adopt** (`Change | Files | Notes`), **Dedupe** (`Native feature | What to remove | Why redundant`),
**Docs-only** (`Change | File`), and **Skip** (`Change | Reason`).

Ask the user **one** question: Approve all, Approve subset (user names rows), or Reject (no edits).
Do not edit before approval.

### Phase 5 — Execute approved changes

For approved adoptions, edit the files directly. Schemas first (they're the
contract), then config, then docs. Codex and Antigravity adoptions have no schema
step: edit the installer/hook/package surface, then `docs/codex.md` or
`docs/antigravity.md`. For deduptions, delete the orphaned code and any tests that
asserted on it.

After each schema edit, also update `upstream/claude-code-manifest.json`
(`knownSettingsKeys`, `knownHookTypes`, `knownEnvVars`) — the scanner uses
this as the source of truth.

### Phase 6 — Manifest bump + version bump + CHANGELOG

```
upstream/claude-code-manifest.json
  - claudeCodeVersion: "<B>", lastScan: <today ISO>, append notes summary
upstream/codex-manifest.json
  - codexVersion: "<D>", lastScan: <today ISO>, appChangelogLastScan: <today YYYY-MM-DD>, append notes, update knownConfigSurfaces
upstream/antigravity-manifest.json
  - cliVersion: "<F>", lastScan: <today ISO>, changelogLastScan: <newest reviewed entry date, only when the lookup succeeded>, append notes, update knownConfigSurfaces
upstream/sources.json (each reviewed source)
  - lastReviewed: { date: <today>, commit: <its --sources `head:` line>, releasedAt: <its --sources `releasedAt:` line, if any> }
package.json, .claude-plugin/plugin.json, plugin.json (Codex), src/setup.ts (VERSION)
  - bump all four together (minor for new features, patch for fixes-only)
CHANGELOG.md
  - Prepend "## [<new-version>] — <today YYYY-MM-DD>"
```

CHANGELOG entry structure (mirror the latest sync entries):

1. One-line summary.
2. **Adopted:** bullet per feature. State the upstream version, the file(s)
   touched, and a one-sentence "why this matters".
3. **Deletions / Native-now-redundant:** bullet per removed thing. State
   what replaced it and the upstream version.
4. **Files changed:** flat list, one per line.

### Phase 7 — Validate

```bash
bun run typecheck
bun test
bun run upstream:scan   # should now show "no drift detected" for every source
bun run compose | head  # spot-check that new fields surface in settings.json
```

If any fail: fix before moving on. Tests must pass.

### Phase 8 — Commit + push

```bash
git add <changed paths>
git commit -F "$MSG_FILE" -- <changed paths>
git push -u origin HEAD
gh pr create --base main --title "<commit subject> (<Linear ID>)" --body-file "$BODY_FILE"
```

Before the commit, spawn the `linear` agent with event `start`, the repo, the
branch and a one-line summary of the sync, and wait for its issue ID: every
sync PR carries a Linear issue, created without asking when none exists. Put
the ID at the end of the PR title and `Fixes <ID>` on its own line in the
body. After `gh pr create`, spawn `linear` again with event `pr-opened` and
the PR URL, and do not wait for it. Report the issue link with the PR link.
With no Linear MCP server connected, follow the `land` skill's "Linear issue"
step yourself. The `linear-gate` hook blocks a PR without an issue in a mapped
repo.

`$MSG_FILE` holds `feat(v<new-version>): sync with Claude Code v<B>, Codex v<D>, and Antigravity v<F>` (naming only drifted upstreams),
a one-paragraph summary, and Adopted / Deletions lists. Commit and PR mechanics
follow `~/.claude/rules/git.md`; read it first if present.

Work on a branch: main rejects direct pushes and requires the org `ci-gate`
workflow, which runs only on a PR, plus one approving review. Merge the PR once
both are in; `darky/review` is not required. Do not push if Phase 7 fails.

### What this mode does NOT do

- It does not edit user-installed `~/.claude/settings.json`. cc-settings is the
  source — users get the changes by re-running `setup.sh`.
- It does not bump dependencies. That's a separate concern.

---

## Mode: update

Pull the latest cc-settings into the active host. Choose `TARGET` before looking
for a checkout:

1. Explicit combined request: `both` (Claude + Codex), `claude-antigravity`
   (Claude + Antigravity), or `all` (Claude + Codex + Antigravity).
2. Standalone Antigravity session: `antigravity`; standalone Codex session: `codex`.
3. Otherwise: `claude`.

Never treat `${CODEX_HOME:-$HOME/.codex}/darkroom/source`,
`$HOME/.gemini/config/plugins/darkroom`, or `$HOME/.gemini/config/cc-settings-runtime`
as a checkout — they are copied non-git runtime/plugin directories.

### Phase 1 — Locate the real working repo

Read `repo_path` from each selected product sentinel first, then known checkout
paths. Every candidate must contain `.git` and match the expected origin.

```bash
CODEX_ROOT="${CODEX_HOME:-$HOME/.codex}"
TARGET="claude" # claude | codex | antigravity | both | claude-antigravity | all
CODEX_SENTINEL="$CODEX_ROOT/.cc-settings-version"
CLAUDE_SENTINEL="$HOME/.claude/.cc-settings-version"
ANTIGRAVITY_SENTINEL="$HOME/.gemini/cc-settings/installed.json"
NON_CHECKOUTS=("$CODEX_ROOT/darkroom/source" "$HOME/.gemini/config/plugins/darkroom" "$HOME/.gemini/config/cc-settings-runtime")

CANDIDATES=()
case "$TARGET" in *codex*|both|all) CANDIDATES+=("$(jq -r '.repo_path // empty' "$CODEX_SENTINEL" 2>/dev/null)") ;; esac
case "$TARGET" in *antigravity*|all) CANDIDATES+=("$(jq -r '.repo_path // empty' "$ANTIGRAVITY_SENTINEL" 2>/dev/null)") ;; esac
case "$TARGET" in *claude*|both|all) CANDIDATES+=("$(jq -r '.repo_path // empty' "$CLAUDE_SENTINEL" 2>/dev/null)") ;; esac
CANDIDATES+=("$CODEX_ROOT/cc-settings" "$HOME/.claude/cc-settings" "${XDG_DATA_HOME:-$HOME/.local/share}/cc-settings/source" "$PWD")

CC_REPO=""
for c in "${CANDIDATES[@]}"; do
  [ -n "$c" ] && [ -d "$c/.git" ] || continue
  for bad in "${NON_CHECKOUTS[@]}"; do [ "$c" = "$bad" ] && continue 2; done
  ORIGIN=$(git -C "$c" remote get-url origin 2>/dev/null) || continue
  NORMALIZED_ORIGIN=$(printf '%s' "$ORIGIN" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s#^git@github[.]com:#https://github.com/#; s#^ssh://git@github[.]com/#https://github.com/#; s:/+$::; s:[.]git$::')
  [ "$NORMALIZED_ORIGIN" = "https://github.com/darkroomengineering/cc-settings" ] && { CC_REPO="$c"; break; }
done
[ -n "$CC_REPO" ] || { echo "No real cc-settings git checkout found. Provide its path."; exit 1; }
```

Fail closed and ask for the real checkout path if none passes. Do not clone or
guess a path automatically.

### Phase 2 — Detect drift

```bash
INSTALLED=""
case "$TARGET" in *codex*|both|all) INSTALLED="$INSTALLED codex=$(jq -r '.version // empty' "$CODEX_SENTINEL" 2>/dev/null)" ;; esac
case "$TARGET" in *antigravity*|all) INSTALLED="$INSTALLED antigravity=$(jq -r '.version // empty' "$ANTIGRAVITY_SENTINEL" 2>/dev/null)" ;; esac
case "$TARGET" in *claude*|both|all) INSTALLED="$INSTALLED claude=$(jq -r '.version // empty' "$CLAUDE_SENTINEL" 2>/dev/null)" ;; esac
git -C "$CC_REPO" fetch --quiet origin main
LATEST=$(git -C "$CC_REPO" show origin/main:src/setup.ts | grep -E '^const VERSION' | sed -E 's/.*"([0-9.]+)".*/\1/')
echo "Installed:${INSTALLED}"
echo "Latest:    $LATEST"
```

If every selected sentinel already matches, report "already up to date" and
stop. If an installed version is newer than latest, surface the discrepancy and
ask before changing anything.

### Phase 3 — Render what changed

```bash
git -C "$CC_REPO" log --oneline "HEAD..origin/main" | head -20
git -C "$CC_REPO" show origin/main:CHANGELOG.md | sed -n '1,160p'
```

Display the relevant commits and changelog entries. **Stop and wait for
confirmation** before applying.

### Phase 4 — Pre-flight safety

```bash
if ! git -C "$CC_REPO" diff --quiet || ! git -C "$CC_REPO" diff --cached --quiet; then
  git -C "$CC_REPO" status --short
  echo "Commit, stash, or discard the checkout changes before updating."
  exit 1
fi
BRANCH=$(git -C "$CC_REPO" branch --show-current)
[ "$BRANCH" = "main" ] || { echo "Checkout is on '$BRANCH', not main. Switch first or update manually."; exit 1; }
```

### Phase 5 — Apply

For targets including Claude (`claude`, `both`, `claude-antigravity`, `all`),
first take the snapshot in `references/update-restart.md`.

```bash
git -C "$CC_REPO" pull --ff-only origin main
bash "$CC_REPO/setup.sh" --target="$TARGET"
```

Add `--interactive` only when the user asks to review the merge.

### Phase 6 — Verify, then restart only when needed

```bash
case "$TARGET" in *codex*|both|all) test "$(jq -r .version "$CODEX_SENTINEL")" = "$LATEST" || exit 1 ;; esac
case "$TARGET" in *antigravity*|all) test "$(jq -r .version "$ANTIGRAVITY_SENTINEL")" = "$LATEST" || exit 1 ;; esac
case "$TARGET" in *claude*|both|all) test "$(jq -r .version "$CLAUDE_SENTINEL")" = "$LATEST" || exit 1 ;; esac
```

- **Codex:** tell the user to restart Codex and, if plugin files changed, confirm
  the new hook commands in `/hooks`.
- **Antigravity:** tell the user to restart Antigravity (or run `/skills reload`
  in the CLI for skill-only changes).
- **Claude:** finish with `references/update-restart.md` (restart only when
  launch-time files changed, otherwise carry on).
- **Combined (`both`, `claude-antigravity`, `all`):** run every included
  product's sentinel check and restart step.

### Rollback

Rollback names the same target explicitly:

```bash
bash "$CC_REPO/setup.sh" --target=codex --rollback        # Codex (or claude|antigravity|both|claude-antigravity|all)
```

To install an older release, check out that release in the real working repo
first, then run `setup.sh` with the selected target. Never modify or pull the
Codex runtime or Antigravity plugin/runtime copies directly.

---

## Mode: migrate

Move a project's `CLAUDE.md` into `AGENTS.md`. Since Claude Code 2.1.277 a
project with no `CLAUDE.md` gets its `AGENTS.md` read natively as project
instructions, framed exactly like a `CLAUDE.md`, with `.claude/rules/` still
loading alongside. Codex, Antigravity, Cursor, and Copilot already read `AGENTS.md`. Keeping
a `CLAUDE.md` around means Claude Code ignores the `AGENTS.md` and the two
files drift. The SessionStart banner prints a one-line hint whenever a
`CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md` exists in the project
root; this mode is the action behind that hint.

Run it from the project root. It touches only that project's files, never
`~/.claude/CLAUDE.md`, which has no AGENTS.md fallback and stays as installed.

### Phase 1 — Inventory

```bash
git rev-parse --show-toplevel
for f in CLAUDE.md .claude/CLAUDE.md CLAUDE.local.md AGENTS.md .claude/AGENTS.md; do
  [ -f "$f" ] && printf '%s\t%s bytes\n' "$f" "$(wc -c < "$f")"
done
grep -n '^@' CLAUDE.md .claude/CLAUDE.md 2>/dev/null
```

Read every file found. Then classify:

- **Rename** — a `CLAUDE.md` and no `AGENTS.md`. The whole file moves.
- **Merge** — both exist. Read both; the content that is only in `CLAUDE.md`
  goes into `AGENTS.md` under a heading that names its topic (never a heading
  called "From CLAUDE.md"), duplicated guidance is dropped, and a conflict is
  listed for the user instead of resolved silently.
- **Already imported** — `CLAUDE.md` is only an `@AGENTS.md` line (plus blank
  lines). Delete it; native reading makes the import redundant.
- **Leave** — `CLAUDE.local.md` is personal and uncommitted. Report it, do not
  move it, and say that its presence alone blocks the native read; the user
  can set Project instructions to `claude-md-and-agents-md` in `/config` or
  fold the file into their own notes.

Claude-only content (output style, `/effort`, hook, or subagent notes) still
goes to `AGENTS.md`: other agents ignore what they do not understand, and one
file is the point. Only when the user objects, keep a `CLAUDE.md` holding
`@AGENTS.md` followed by the Claude-only lines.

### Phase 2 — Show the plan and stop

Print the classification, the target file, the byte counts, and, for a merge,
the sections that will move and any conflicts. Wait for approval. Do not edit
before it.

### Phase 3 — Apply

```bash
git mv CLAUDE.md AGENTS.md            # rename case
# merge case: edit AGENTS.md, then
git rm CLAUDE.md
# .claude/CLAUDE.md follows the same two paths into .claude/AGENTS.md
```

Then fix references: `grep -rn 'CLAUDE\.md' --include='*.md' --include='*.json'
--include='*.ts' --include='*.yml' .` excluding `node_modules`. Update paths
that pointed at the moved file (README setup notes, CI steps that cat it,
`claudeMdExcludes` patterns). Leave mentions of `~/.claude/CLAUDE.md` alone.

### Phase 4 — Verify

Start a new Claude Code session in the project (or `claude -p 'what are your
project instructions?'`) and look for the line
`no CLAUDE.md found; AGENTS.md loaded: <path>`. `/memory` and `/context` do not
list an `AGENTS.md` read this way, so that line is the check. If the line is
missing, the session is one that cannot load `AGENTS.md` (`disableAllHooks`,
`allowManagedHooksOnly`, or the first session after the upgrade); say so and
offer the one-line `CLAUDE.md` that holds `@AGENTS.md` as the fallback.

Commit as `chore: move CLAUDE.md into AGENTS.md` on the project's usual branch
flow (a PR through `/land`; cc-settings main also takes changes only through a PR).

