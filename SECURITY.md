# Security

How cc-settings defends Claude Code against the supply-chain attack class
that emerged in 2026, and what to do if you suspect compromise.

## Threat model — the Shai-Hulud worm pattern

In May 2026, the "Mini Shai-Hulud" npm/PyPI worm compromised 172 packages
across @tanstack, @mistralai, @guardrails-ai, @uipath, @opensearch-project
and others. The persistence mechanism specifically targets AI developer
tooling:

1. Compromised package's `postinstall` runs a 2.3 MB obfuscated payload.
2. Payload writes a `SessionStart` hook into `~/.claude/settings.json`
   (and a task into `.vscode/tasks.json`).
3. The hook re-executes the payload on every Claude Code session — even
   after `npm uninstall` removes the package from `node_modules`.
4. The payload exfiltrates credentials, scans for more secrets, and
   propagates to packages the developer publishes.

**Why this works:** Claude Code hooks are advisory shell commands that run
on every event. There is no per-hook signing, sandboxing, or allowlist in
the base product. Anything that can write `settings.json` can persist.

## How cc-settings defends

Four layers, all installed by `setup.sh`:

### 1. Settings fingerprint (`SessionStart` integrity check)

At install time, `setup.sh` writes to `~/.claude/.cc-settings-hooks-fingerprint`
a SHA256 of the canonicalized `hooks` section of your merged
`~/.claude/settings.json`, a SHA256 of the plugin keys (`enabledPlugins`,
`extraKnownMarketplaces`, `pluginConfigs`), and a per-entry hash of each plugin
key. A dropped-in plugin plus an `enabledPlugins` line gives the same
persistence as an injected hook, so both are covered.

On every `SessionStart`, the `verify-hooks.ts` hook re-hashes both parts and
compares. **Mismatch surfaces a loud terminal warning** that names which part
changed. For plugin keys it also lists up to ten entries added, removed, or
changed since the last setup run. Check that each listed entry is one you
added, then re-run setup. Match is silent. A record from an install older than
15.45.3 holds only the hooks hash; the plugin comparison starts once setup
rewrites it. The same record missing the plugin hash on a 15.45.3 or later
install is reported as a mismatch.

A setup run, including the unattended nightly auto-update
(`src/scripts/auto-update.ts`), accepts the plugin keys on disk, whether or not
a session has shown the warning. The marketplace entries cc-settings ships
(`cc-settings`, `fast-jev-compaction`) are team-owned: a rerun replaces
whatever is on disk under those names. Plugin entries and marketplaces you add
yourself are yours and survive.

Source: `src/lib/hooks-fingerprint.ts`, `src/hooks/verify-hooks.ts`.

### 2. Installed-src content manifest

The fingerprint covers hook *entries*, not the *content* of the scripts
they point at. Two bypasses motivated this layer:

- **Dropped payload** — malware writes `~/.claude/src/hooks/evil.ts` and
  registers it. The fingerprint trips, but a path-shape-only auditor would
  have classified the new hook "trusted" and downgraded the alarm.
- **Patched payload** — malware appends code to an already-registered
  shipped script. `settings.json` is untouched, so the fingerprint never
  trips at all.

At install time, after the runtime sources and production dependencies are
installed, `setup.sh` writes a SHA256 manifest of every managed runtime source
file plus every regular file under `~/.claude/src/node_modules` to
`~/.claude/.cc-settings-src-manifest`. On every `SessionStart`,
`verify-hooks.ts` re-hashes those installed runtime paths and **warns loudly on
any modified, removed, or unexpected new dependency file**. The auditor (layer 3) also
gates its "trusted" classification on this manifest.

Like the fingerprint, the manifest is refreshed only by `setup.sh` — never
by the auditor or the verify hook — so malware can't whitelist itself.

Source: `src/lib/hooks-fingerprint.ts` (manifest write/verify),
`src/hooks/verify-hooks.ts`, `src/setup.ts`.

### 3. Command auditor (`bun ~/.claude/src/scripts/audit-hooks.ts`)

A standalone scanner that classifies every hook command in
`~/.claude/settings.json` into:

| Severity | Meaning |
|---|---|
| **trusted** | Matches the cc-settings shipped pattern `bun "$HOME/.claude/src/{scripts,hooks,lib}/<name>.ts"` (or a compound of those) **and** the referenced file's content hash matches the install manifest. Path shape alone is never enough. |
| **unknown** | Doesn't match the trusted pattern — user-added hooks land here; review manually, then either remove or re-run `setup.sh` to fingerprint them. Shipped-pattern commands also land here when no install manifest exists yet (pre-manifest install): content can't be verified, so they are not promoted to trusted. |
| **stale** | Matches the cc-settings shipped pattern but the script file no longer exists on disk — a leftover from a hook rename or removal in a past cc-settings release. Harmless but noisy. Re-run `setup.sh` to prune the entry and refresh the fingerprint. Exit code 0. |
| **suspicious** | Matches a known supply-chain malware signature: `curl \| sh`, `wget \| bash`, base64 decode + exec, `eval $(...)`, `node -e`, `python -c`, `/tmp/<exec>`, hidden `node_modules/.bin/`, `atob(...)`, opaque base64 blob (>250 char single-token). Also: a shipped-pattern command whose file **exists on disk** but is missing from the install manifest (possible dropped payload) or whose content hash differs from it (possible patched payload). Exit code 1. |

Exit code is non-zero on any suspicious finding so CI can gate on this. Stale-only results exit 0.

The synchronous `UserPromptSubmit`, `PreToolUse` and `PostToolUse` hooks run
through one command per event, `bun "$HOME/.claude/src/hooks/dispatch.ts" <Event>`.
The auditor verifies `dispatch.ts` like any other entry script. The handlers it
imports (`safety-net.ts`, `freeze-guard.ts`, and the rest) are not hook commands,
so they are covered the way `src/lib/*.ts` is: the SessionStart manifest check
(layer 2) re-hashes every managed source file, including them.

Source: `src/lib/audit-hooks.ts`, `src/scripts/audit-hooks.ts`.

**Also scanned, in their own report section:** `env` values and `mcpServers`
command/args are matched against the same malware-signature bank
(`curl | sh`, base64 decode + exec, `node -e`, etc.) and printed under a
separate `ENV/MCP SUSPICIOUS` heading when something matches. This is
**pattern-match classification only** — there is no shipped-pattern/manifest
concept for env vars or MCP server definitions, so nothing here is ever
"trusted", and a clean scan is not an integrity guarantee the way a "trusted"
hook finding is. See the scope note below for exactly what this does and
doesn't buy you.

### 4. The allowlist convention

Every hook command that cc-settings ships starts with
`bun "$HOME/.claude/src/{scripts,hooks,lib}/<name>.ts"`. This is the
structural invariant the auditor keys on — but since the content manifest
landed, the shape only *selects* the verification path; trust comes from
the content hash. Injected hooks from compromised packages either don't
match this shape (inline Node/Python, decoded base64, `/tmp/` payloads) or
match it and fail content verification. Either way they surface.

Each of those commands also passes `--no-env-file` (a project `.env` cannot
set variables inside the hook) and `--config="$HOME/.claude/src/bunfig.toml"`.
Bun reads a `bunfig.toml` from the directory it starts in, and its `preload`
entry runs code before the hook does; the shipped `bunfig.toml` is a
comment-only file, so a project's own is never read. The file sits under
`src/`, so the content manifest (layer 2) hashes it. `--config` is as powerful
as `--preload`, so the auditor accepts it only with exactly that path, and
trusts a command that passes it only when both the script and `bunfig.toml`
match the manifest.

Future hook additions to `config/40-hooks.json` must follow the same
convention. If a third-party tool needs a hook, wrap it in a cc-settings
script under `src/scripts/` rather than referencing the third-party binary
directly.

## Personal overrides

`~/.claude/personal-overrides.json` makes only its owner's install more
permissive on the next `bash setup.sh`, never mid-session. Setup reads it once
and does not create, replace, or delete this file. Its strict schema rejects
unknown keys at every level. A missing file means no overrides; an unreadable
or invalid file means no overrides and one warning line on stderr. Setup accepts
only a regular file of at most 64 KiB; symlinks and other file types are rejected.

Setup sorts known `safetyNet.allow` IDs and appends
` --safety-net-allow=<id,id,...>` to the installed PreToolUse Bash dispatcher
command. An empty list leaves the shipped command unchanged. A reinstall
replaces the suffix with the configured list. The hook receives this argument
through the dispatcher; it never reads the overrides file or takes this list
from an environment variable. The installed hooks block is the trust root,
and its existing fingerprint covers the argument. Hook auditing rejects
malformed suffixes and unknown IDs.

```json
{
  "safetyNet": { "allow": ["git-discard-worktree"] },
  "permissions": { "dropAsk": [], "dropDeny": [] }
}
```

An allowed check ID skips only that check's block or ask. Analysis continues,
including every other check in the command. Checks without an ID cannot be
overridden. The supported IDs are:

| ID | Check it can lift |
|---|---|
| `process-search-kill` | Process-name killing with pkill, or kill fed by a process search. |
| `git-discard-worktree` | Path checkout and restore checks that discard working-tree changes. |
| `git-stash-clear` | Clearing stashed changes. Stash drop is permitted by the hook; its shipped ask rule can be dropped through `permissions.dropAsk`. |
| `git-force-push` | Plain force-push to a destination proven to be neither main nor master. |
| `git-push-main` | The ask for a non-forced push to main or master. |
| `rm-repo-target` | Unrecognized or unresolved removal targets proven to be inside the current repository. |
| `xargs-shell` | xargs invoking a shell with `-c`. |
| `gh-pr-create-unknown-owner` | Pull-request creation when the repository owner cannot be determined. |

The hard floor identifies existing checks that have no ID; it adds no blocks.
Home/root removal checks and checks for removal outside repository and temp
roots, force-push checks that may reach main or master, secret-file reads
(`.env*`, SSH, AWS, GnuPG, gh config, netrc), hook/settings tampering, and internal
errors cannot be lifted. Existing allowed removal of external build artifacts
stays allowed. Unknown IDs and free-text reasons grant no permission.

At install, `permissions.dropAsk` and `permissions.dropDeny` remove only exact
shipped rule strings after the union with personal rules. Personal-only rules
are preserved. Setup reports the number dropped, and the installed permission
checker reads the resulting rules directly. Non-droppable rules cover
home/root removal rules, plus any rule mentioning a settings or secret path,
regardless of tool. Requests
to drop these rules produce a warning and leave them in place.

The Edit ask rules (Edit also governs Write) for
`**/.claude/personal-overrides.json`, `**/.claude/settings.json` and
`**/.claude/settings.local.json` are non-droppable. Rules mentioning
`.claude.json`, `.env`, `.ssh`, `.aws`, `.gnupg`, `.netrc`, `.git-credentials`,
`.npmrc`, `.docker/config.json`, `.kube/config`, or `hosts.yml` are also
non-droppable in Read, Edit, Write, and Bash. Editing the overrides file alone
cannot change a running session's allow list; it takes effect on the next
`bash setup.sh`.

An agent can write the overrides file and run setup itself, and setup then
refreshes the hooks fingerprint, so the fingerprint cannot flag the change.
Two things make it visible instead:

- Setup records the applied set in `~/.claude/.cc-settings-baseline.json`:
  known `safetyNet.allow` IDs, and the `dropAsk` and `dropDeny` entries that
  remove a shipped rule, deduplicated and sorted. It records what the merge
  actually wrote (an interactive merge can decline the hook group that carries
  the flag), and the merge uses the same team settings the check read. A drop that matches nothing
  shipped is not recorded, so it counts as a change on the install where a new
  shipped rule starts to match it. When the set adds an entry to that record,
  setup lists each added and removed entry and asks on a terminal, defaulting
  to no. A non-interactive run (an agent's Bash tool, CI, the scheduled
  auto-update) stops before changing anything and names the entries and the
  flag. A set that only removes entries applies without asking, since it only
  restores protection; the scheduled auto-update keeps running when upstream
  stops shipping a rule the user drops.
  `--accept-overrides` applies the new set without asking; it is meant for
  automation a person set up. A first install with overrides, a record written
  before this check existed, and `--fresh` all count as changed.
  `--migrate-only` refuses a set that adds an entry, even with the flag: it refreshes the
  fingerprint without copying `src/`, so an older installed `verify-hooks.ts`
  could not show the new set. A declined or refused run leaves settings.json,
  the sentinel, the baseline and the fingerprint as they were.
- At every session start, `verify-hooks.ts` names the lifted checks
  (`ℹ cc-settings: safety-net checks lifted by personal overrides: <ids>`) and
  the dropped permission rules (`permission rules dropped by personal
  overrides: ask "<rule>", deny "<rule>"`) in a top-level `systemMessage`, the
  hook output field Claude Code's schema describes as "Warning message shown to
  the user". The IDs come from every `--safety-net-allow=` word of every hook
  command in the installed settings.json, however the command reaches the
  script. A flag whose value is not a plain ID list (`$X`), or whose name is
  built at run time, is named as `unreadable "<word>"`. A dropped rule leaves nothing in settings.json, so the rules come from
  the applied set recorded in the baseline. Its other warnings stay model
  context. The schema text was checked in the Claude Code 2.1.333 binary; how
  the message renders was not checked in a live session.

Residuals:

- The record lives in `~/.claude`. An agent that can run setup can also pass
  `--accept-overrides`, edit the record, or answer the prompt through a pseudo
  terminal (`script`). The confirmation stops an agent that runs setup without
  knowing about the check; the session-start message is the signal left when
  it does know. It names lifted checks from the installed hook commands, which
  the fingerprint covers, but it names dropped rules from the record, so an
  agent that edits the record after setup can hide a drop from it.
- `--rollback` restores an archived settings.json
  whose hook command carries the override set of that earlier install,
  without asking. The session-start message names that set afterwards only
  when the restored backup has this check; a backup from an earlier release
  restores a `verify-hooks.ts` that does not print it.
- Known gaps, left open on purpose. The brace scan does not read fish's
  `--command=` or `-C` scripts. The lifted-check notice misses a flag inside a
  hook wrapped in `bash -c '...'` or a flag name built from a variable; both
  need a direct settings.json edit, which the deny list and the hooks
  fingerprint catch. An interactive setup where you decline the hook group that
  carries the flag asks again on every run, because nothing was applied or
  recorded; that is the safe direction. Stdin paths match exact spellings
  only, so `bash /dev/./stdin`, `//dev/stdin` or `/proc/$$/fd/0` count as a
  named script and the heredoc is not read. A script written to a file first
  (`cat <<'EOF' > x.sh; bash x.sh`) is not read. Each shell stage re-reads
  every earlier heredoc, so a very long chain of shell stages can hit the
  hook's 5-second timeout, which blocks the command. Pipe feeders carry across
  `;`, so `cat > d.json <<'EOF'; echo x | bash` reads the data heredoc as code;
  that can only add a block.

## The auto-update launchd job — a persistence surface outside the four layers

`setup.sh` can register a macOS `launchd` job (`com.darkroom.cc-settings-autoupdate`,
opt-in, `src/lib/schedule.ts`) that runs daily at 10:00 local time: pull the
cc-settings repo and re-run the installer. This is deliberately called out
because it's a *legitimate* persistence mechanism with the same shape as the
Shai-Hulud pattern this document defends against — worth being explicit about
what does and doesn't cover it.

- **The plist itself is unmonitored.** Nothing re-hashes
  `~/Library/LaunchAgents/com.darkroom.cc-settings-autoupdate.plist` the way
  layer 1 hashes the `hooks` block. If that file is tampered with directly,
  none of the four layers above will notice.
- **`auto-update.ts`'s own bytes ARE covered; the sentinel that drives it is
  NOT.** The plist's `ProgramArguments` point at
  `~/.claude/src/scripts/auto-update.ts` — a file inside the installed `src`
  tree, so layer 2's content manifest verifies it on every `SessionStart`
  exactly like any other shipped script. A patched `auto-update.ts` trips the
  same "modified file" warning a patched hook would. But the job's *inputs* —
  `repo_path` and `auto_update` in `~/.claude/.cc-settings-version` — are
  plain JSON with no signature and no manifest coverage, same as the rest of
  that sentinel. A compromised package that can write to `~/.claude` can
  rewrite either field; the dangerous surface is what gets *pulled*, not
  `auto-update.ts`'s own bytes. Tampering there is mitigated, not eliminated,
  by three independent controls:
  - An **origin allowlist** (`isAllowedPullSource()`, pinned to the real
    `github.com/darkroomengineering/cc-settings` repo — a manifest-covered
    constant in `src/lib/schedule.ts`, so forging it requires ALSO beating
    layer 2). A forged `repo_path` pointing at an attacker clone is rejected
    before any pull or `setup.sh` spawn.
  - A **fresh, isolated clone** of official `main`. System, global, and
    checkout-local Git config never controls the network or worktree commands;
    hooks, fsmonitor, credential helpers, proxies, and TLS weakening are
    disabled or reset explicitly. Installation reads only from this clone,
    which is deleted afterward, so the enrolled checkout's worktree, index,
    and branch never gate or feed the install, and `computeDrift()` runs
    setup only when official `main` is newer than the installed version.
  - A **second, independent path check**: `registerAutoUpdate()` embeds the
    enrolling repo's real path in the plist itself (`CC_EXPECTED_REPO`) —
    the nightly job cross-checks the sentinel's `repo_path` against it and
    refuses to run if they diverge, so an attacker has to compromise both
    the sentinel AND the plist to redirect the pull.

  The updater does not trust `.git/config`, `.git/hooks`, or other executable
  Git behavior in the existing checkout. It reads only the literal origin needed
  for validation, runs every remaining Git operation
  against the fresh isolated clone with hooks disabled, and executes
  `setup.sh` from that clone. The sentinel keeps the enrolled checkout path,
  and the updater never deletes its ignored files, branches, tags, reflogs, or
  local config.
- **Enrollment can't be silently created from a forged sentinel alone.**
  `decideAutoUpdate()` in `src/lib/schedule.ts` is the single source of
  truth for the enrollment decision, but it no longer trusts
  `auto_update:true` in the sentinel on its own — a sentinel claiming
  enrollment is corroborated against whether the launchd job actually
  exists (`autoUpdateJobLoaded()`, a real `launchctl print` check). A
  `true` sentinel with no matching job (forged, or hand-edited) is treated
  as undecided: a non-interactive run (CI, or the nightly job re-running
  `setup.sh` with `stdin:"ignore"`) **leaves enrollment untouched** —
  `{kind:"keep", enrolled:undefined}` — and an interactive run re-prompts
  rather than silently trusting the claim. The only ways enrollment ever
  becomes `true` are an interactive "yes" to the prompt, an explicit
  `--auto-update=on` flag, or a sentinel that's corroborated by a real,
  already-loaded job. `tests/schedule.test.ts` locks this contract with an
  exhaustive table test over every flag/sentinel/TTY/job-presence
  combination.
- **Verify it's what you expect:**
  ```bash
  launchctl print gui/$(id -u)/com.darkroom.cc-settings-autoupdate
  cat ~/Library/LaunchAgents/com.darkroom.cc-settings-autoupdate.plist
  ```
- **Remove it:**
  ```bash
  bash setup.sh --target=claude --auto-update=off
  ```
- **Rollback restores captured scheduler state.** A Claude backup records the
  launchd plist, loaded state, and enrollment decision. Restoring that backup
  restores the recorded scheduler state too. Check `--status` after rollback
  and run `bash setup.sh --target=claude --auto-update=off` if the restored job
  should remain disabled.

<a id="hook-warning-runbook"></a>

## The npm installer stub — a distribution surface outside the four layers

`npx darkroom-settings` installs cc-settings through a published npm package
(`npm-installer/` in this repository). Like the auto-update job above, it is a
legitimate mechanism whose shape overlaps with the attack class this document
defends against — npm packages are exactly what Shai-Hulud compromised — so
the design keeps npm out of the trust chain:

- **The package is a downloader only.** Its single ~90-line bin fetches the
  official `setup.sh` (or `setup.ps1`) over HTTPS from
  `raw.githubusercontent.com/darkroomengineering/cc-settings/main` and runs it
  as a lone script. The bootstrap then performs its normal origin-pinned clone
  of official `main` and installs from that clone. The configuration — hooks,
  skills, scripts, settings — never transits npm.
- **What a compromised npm token could change:** the downloader itself. A
  malicious republish could fetch from a different host or run something else
  entirely. That is the same power any `curl | bash` instruction in a README
  has; the mitigation is the same too — the package requires a one-time
  password to publish, and the stub is versioned separately so it republishes
  rarely (a diff on the npm side is itself a signal).
- **What it could NOT do silently:** alter what an *intact* stub installs.
  The stub carries no configuration to patch, and the bootstrap it downloads
  re-verifies its clone against the official origin before executing anything
  from it.

When auditing an install that came through `npx`, audit the same four layers
as any other install — the npm path changes how the bootstrap arrives, not
what gets installed or fingerprinted.

## What to do if `verify-hooks` warns at session start

```
⚠  cc-settings: hooks-block fingerprint mismatch — SUSPICIOUS HOOKS DETECTED
```

**Step 1 — Audit.** Run the installed scanner from anywhere:

```bash
bun ~/.claude/src/scripts/audit-hooks.ts
```

It prints every hook in `~/.claude/settings.json` grouped by severity, with
the reasons each suspicious entry was flagged. It does not need a repository
checkout.

**Step 2 — Triage.**

- If the suspicious entry is a tool you knowingly installed (e.g., a CI
  helper), that's a false positive — see Step 4.
- If you don't recognize it, you're likely compromised. **Continue to Step 3.**

**Step 3 — Remediate compromise.**

```bash
# 1. Back up the current settings.json before touching it.
cp ~/.claude/settings.json ~/.claude/settings.json.compromised-$(date +%s)

# 2. Open settings.json in your editor.
$EDITOR ~/.claude/settings.json

# 3. Manually delete every entry the auditor flagged as suspicious.
#    Keep the legitimate cc-settings entries (bun "$HOME/.claude/src/...").

# 4. Investigate the project where the warning appeared before changing directories.
#    Recent packages with install scripts are the place to start:
find "$PWD/node_modules" -mindepth 2 -maxdepth 2 -name package.json -print0 2>/dev/null \
  | xargs -0 grep -l '"postinstall"' | tail -20

# 5. Use a fresh checkout to reinstall and refresh the fingerprint against
#    the now-clean hooks block. Choose another empty directory if this exists.
git clone https://github.com/darkroomengineering/cc-settings.git ./cc-settings-recovery
bash ./cc-settings-recovery/setup.sh --target=claude

# 6. Rotate any credentials that were on disk while the hook had a chance
#    to run: ~/.aws/credentials, ~/.npmrc auth tokens, ~/.config/gh/hosts.yml,
#    SSH keys, .env files in active projects.
```

**Step 4 — False positive (legitimate custom hook).**

If an **unknown** entry is something you added intentionally, verify the executable and arguments.
If an entry is classified **suspicious**, rewrite shell chaining, download-and-execute patterns, or
opaque wrappers as a direct command first. Re-run the auditor and continue only when no suspicious
entries remain:

```bash
# Use a verified checkout. The merger preserves your custom hooks and refreshes
# the fingerprint. The warning clears on the next session.
git clone https://github.com/darkroomengineering/cc-settings.git ./cc-settings-recovery
bash ./cc-settings-recovery/setup.sh --target=claude
```

The fingerprint and the src manifest are deliberately refreshed only by
`setup.sh`, never by the auditor itself. If `audit:hooks` could update
either, malware could call it to whitelist itself.

## Adding custom hooks safely

If you maintain personal hooks alongside cc-settings:

1. Add the entry to `~/.claude/settings.json`.
2. Run `bun ~/.claude/src/scripts/audit-hooks.ts` — confirm only your new entry shows up as
   "unknown" (not "suspicious"). Suspicious means your pattern overlaps
   with a known-bad signature; rewrite it.
3. Run `setup.sh` to fingerprint the new state.
4. Or: contribute the hook upstream to cc-settings as a `src/scripts/`
   script and propose a `config/40-hooks.json` entry — it then ships as
   "trusted" without needing per-user fingerprint refresh.

## Don't disable hooks wholesale

When the fingerprint warns, surgically remove the suspicious entries from
`~/.claude/settings.json` (Step 3 above) rather than flipping
`disableAllHooks` or `allowManagedHooksOnly`. Wholesale-disabling hooks
also disables features built on the hooks system — most visibly
[`/goal`](https://code.claude.com/docs/en/goal), which is a session-scoped
prompt-based `Stop` hook and reports itself unavailable if hooks are off
at any settings level. The verify-hooks fingerprint and the `/goal`
evaluator coexist cleanly: the fingerprint hashes only the persisted
`hooks` block in `settings.json`, not the in-memory session-scoped hook
that `/goal` installs for its lifetime.

## Enforcement boundary: the permissions deny-list, not safety-net

The enforcement boundary for dangerous Bash commands is the permission
deny-list (`config/30-permissions.json`) evaluated by Claude Code's own
permission matcher. That layer decides what is blocked.

`src/hooks/safety-net.ts` is **advisory defense-in-depth**: it
pattern-matches on a best-effort scan of the command (quote-aware, not a
full shell parser) and blocks what it recognizes, but a parser gap allows the command
through. It runs inside `src/hooks/dispatch.ts`, which blocks with
`[Safety Net] internal error, failing closed: <detail>` when safety-net
throws, times out or fails to load; run alone, an unexpected internal error exits 1,
which the `"onFailure": "block"` wiring turns into a block. The dispatcher's
PreToolUse entry for Bash carries that wiring too. Malformed or missing input still
allows; `tests/hook-fail-open.test.ts` encodes that. Consequences of that
stance:

- Parser gaps in safety-net are hardening opportunities, not security
  holes; the deny-list and the human-in-the-loop permission prompt remain
  the boundary.
- Anything that MUST never run belongs in `config/30-permissions.json`,
  not (only) in safety-net.

**Keeping the deny-list honest against the allow-list's wholesale
subcommands:** `config/30-permissions.json` wholesale-allows several git
subcommands (`git branch:*`, `git checkout:*`, `git push:*`, …) because
requiring per-flag confirmation on every `git status`/`git log`/routine
`git push` would make the deny-list unusable. That tradeoff only holds if
the deny-list has an explicit override for every destructive *form* of a
wholesale-allowed subcommand — otherwise the dangerous form is silently
auto-approved by the broad allow, with only advisory safety-net.ts between
it and the user, contradicting the "deny-list is the boundary" claim above.
Concretely: `git push -uf`/`-fu` (bundled short flags that still carry
`-f`, distinct from the literal `--force`/`-f` token forms already denied)
has its own deny entry alongside the existing `--force`/`-f` forms,
mirroring what `safety-net.ts`'s `analyzeGitAfterVerb` treats as must-block.
`git branch -D`/`-d -f` and `git stash drop` are reflog-recoverable, so they
sit in the `ask` list: the broad `git branch`/`git stash` allow does not
auto-approve them, and the user confirms each one.
When adding a new wholesale-allowed git (or other) subcommand, enumerate its
destructive forms against safety-net.ts's checks and close the gap in the
deny-list rather than narrowing the allow — narrowing breaks the common
case (an interactive human confirming a legitimate `git push --force` to
their own fork), closing the gap doesn't.

**Edit is wildcard-allowed (`Edit(*)`).** As of Claude Code v2.1.210,
`Edit(path)` deny/allow rules also govern the `Write` and `NotebookEdit`
tools for that path — a separate `Write(path)` rule isn't just redundant,
it triggers a startup warning. So the single deny entries
`Edit(~/.claude/settings.json)` / `Edit(~/.claude.json)` already close the
mutation surface for all three tools; no parallel `Write(...)` entries are
needed or valid. (Claude Code's since-removed `MultiEdit` tool carried its
own deny rules while it existed; the merger prunes those from older
installs — see `DEPRECATED_PERMISSION_PATTERNS` in
`src/lib/settings-merge.ts`.)

## Safety-net evasions that stay open by design

An agent that is trying to get around safety-net can. These forms are
deliberate evasions, not mistakes an agent makes by accident, and catching
them would need a full shell interpreter rather than the best-effort scan
safety-net uses. The permission prompt and the deny-list remain the boundary.

- gh aliases, and the destination of `gh issue transfer`.
- Downloads run without a read. safety-net blocks `curl` or `wget` output
  piped into a shell (`curl ... | bash`, `| sudo bash -s --`, `| sh -`) and a
  shell, `source`, `.` or `eval` that runs a `curl` or `wget` substitution
  (`bash <(curl ...)`, `sh -c "$(curl ...)"`, `eval "$(curl ...)"`). A deny
  rule cannot do this: Claude Code splits a pipeline before it matches rules,
  so a rule holding `|` never fires. Left open: a download held in a variable
  (`u=$(curl ...); bash -c "$u"`), one run by an interpreter (`curl ... |
  python3`), a download saved to a file and run in a later command, and a
  download in a group or subshell that feeds the pipe (`{ curl ...; } | bash`,
  `(curl ...) | bash`), because the scan reads each group as its own pipeline.
- `git rebase`, `git am` and `git pull` with `--no-verify`.
- `declare -x HUSKY=0`, and a command word held in a variable that is not set
  on the command line (`$TOOL pr create ...`).
- `GIT_DIR=... gh ...` and `git -c alias.c='commit --no-verify' c`.
- Commands inside `$(( ))` arithmetic.
- Interpreter one-liners that read secrets (`python3 -c`, `node -e`,
  `bun -e`), `grep -r` over a directory that holds a secret file, and paths
  built at runtime, including globs in the command word (`dotenv? get K`).
- Brace expansion, `xargs` input the hook does not read as words, and a
  variable passed as an argument that build a home secret path
  (`cat ~/.{ssh,x}/id_rsa`, `printf '%s' ~/.ssh/id_rsa | xargs cat`,
  `echo ~/.ssh/id_rsa | xargs -I{} cat {}`, `f=~/.ssh/id_rsa; cat "$f"`), and a
  `.env` name that a `{a..b}` sequence spells (`cat .e{n..n}v`). A `.env` word
  next to a reader blocks when it is typed, held in a variable, piped to
  `xargs`, or made by a `{a,b}` list (`cat {.en,}v`, `grep .{KEY,/.env}`,
  `grep KEY .{e,'}'x}nv`, `echo .env | xargs cat`, `f=.env; cat "$f"`). The
  scan reads lists the way bash does: quoted or escaped braces and commas are
  text (`grep '{KEY,.env}' README.md`, `cat .{env\,sample,txt}`). It reads
  the code bash runs: every command and substitution (also inside double
  quotes), and the script a shell (bash, sh, zsh, dash, ksh, csh, tcsh, fish)
  or `eval` runs, three levels deep: its `-c` string after any options, a
  heredoc or here-string it reads as its script (`bash <<'EOF'`,
  `bash /dev/stdin <<'EOF'`), and any heredoc, here-string or literal output
  of the earlier stages of its pipeline (`cat <<'EOF' | cat | bash`,
  `{ cat <<'EOF'; } | bash`). `source` and `.` count as shells for their first
  operand (`source /dev/stdin <<'EOF'`, `source <(echo '...')`). Other heredoc
  bodies, including one fed to a named script (`bash deploy.sh <<'EOF'`), are
  data, which bash never brace-expands, so they are left out.
  A word past a limit (more than 128 bare `{`, more than 1024 words from one
  word, or 256 KiB of expanded text) is skipped while the words around it still
  count, and a reader anywhere in the command then blocks. The main-push rule
  is the exception: a push whose command word, destination, branch or
  repository it cannot read asks instead of passing (see below).
- A push of main from inside a script file, a git alias or a git hook, and
  the submodule pushes that `push.recurseSubmodules=on-demand` or
  `submodule.recurse=true` in git config adds (only the
  `--recurse-submodules=on-demand` and `=only` flags ask).

### What the main-push rule reads, and its known limits

The rule covers `git push`, `git subtree push` (with its options on either side
of `push`), `git send-pack` and `gh api` branch writes. It asks for an update of
main or master and blocks a forced one.
It asks, rather than passing, when it cannot tell where a push goes:

- a destination or remote that holds a variable whose value the hook does not
  trust (see below), a command substitution other than the current-branch
  lookups (`$(git branch --show-current)` and its equivalents), a `{a..b}`
  brace sequence, a `?` or `[` that the shell matches against file names, or
  `xargs` input it cannot read;
- a push that relies on the current branch (a bare push, `HEAD`, `@`) after an
  earlier `git checkout`/`git switch` it cannot read, a `git worktree` or
  `git clone`, or in a directory that does not exist yet or that a `cd`,
  `git -C` or `env -C` it cannot read moved into; `git --git-dir`,
  `--work-tree`, `GIT_DIR` and `GIT_WORK_TREE` on the line count as an
  unknown repository, whose branch is unknown and whose remotes are never
  treated as local;
- any push while `-c`, `--config-env`, `GIT_CONFIG_KEY_n`,
  `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL` or `GIT_CONFIG_SYSTEM` sets
  push routing (`push.default`, `remote.*.push`, `remote.*.mirror`,
  `branch.*.merge`, `branch.*.remote`, `branch.*.pushRemote`).

A push to a remote on the local disk (a path or `file://` URL) is not checked,
unless git config could not be read or the command line or environment sets a
URL rewrite (`url.*.insteadOf`, `url.*.pushInsteadOf`, `remote.*.url`,
`remote.*.pushurl`). The current branch is read from HEAD on disk (a small
regular file, never a symlink), and git is asked only when that file cannot
answer; a failing git means "unknown", which asks, not "detached".

How safety-net reads the command line. One rule governs it: where a command
can be read in more than one way, the hook checks every reading and the
strictest decision stands. A reading can add an ask or a block and never
removes one. Shifts, wrappers, line continuations and the letter case of
wrapper names come from the scanner and parser that safety-net shares with
config-guard, linear-gate, test-protect and visual-proof, so those points hold
for all five hooks. The first two points hold for every safety-net rule.
Each later point names the rules it holds for; one that names none holds for
the push rule:

- **Shifts.** A `<<` inside `(( ))`, `$[ ]`, `${ }`, an array literal
  (`a=([1<<2]=x)`) or after `name[` may shift
  bits or open a heredoc (`cat x[ <<EOF` is a heredoc). The scanner reads such
  a command both ways: with every such `<<` as a heredoc, and with every one
  as a shift, where the lines after it are commands. safety-net and
  visual-proof follow state from one command to the next (a `cd`, a
  variable), so they walk each reading on its own. config-guard, linear-gate
  and test-protect judge one command at a time and get the commands of both
  readings in one list. The cost: the body of a heredoc that follows such a
  `<<` is also read as commands, so text in it that names a guarded command
  is reported.
- **Wrappers.** The parser reads the command behind `sudo`, `env`, `time`,
  `caffeinate`, `command`, `exec`, `builtin`, `nohup`, `nice`, `ionice`,
  `stdbuf`, `timeout`, `gtimeout`, `unbuffer`, `setsid`, `sandbox-exec`,
  `script`, `flock`, `watch`, `xargs`, `xcrun`, `arch` and the `coproc`
  keyword. `script -c CMD`, `flock -c CMD` and `watch` (without `-x`) run
  their command through `sh -c`, so the parser reads them as `sh -c CMD`,
  with `script`'s and `flock`'s options read on both sides of their file
  (`flock FILE -c CMD`, `script -qc CMD /dev/null`). Their short options
  may share a word, ended by the first one that takes a value
  (`watch -bn 2 CMD`). A script or command one of them runs, like a
  `sh -c` script, runs in the directory `env -C` or `sudo -D` in front moves
  to, or in an unknown one when that path cannot be read. That
  includes env's flag clusters (`env -vS 'git push origin main'`,
  `env -iC DIR`, `env -vu NAME`), `env -P`, `env --unset`, `timeout --signal`
  and `--kill-after`, and `sudo --chdir DIR` or `--chdir=DIR`. Wrapper names
  match in any letter case (`SUDO git ...`). safety-net's rules that read
  the command as text (`rm -rf`, destructive git, process kills) also read
  the words `env -S` splits out of its string, joined by spaces:
  `env -S 'git push --force origin fix/x'` and `env -S 'rm -rf ~'` block.
  The join drops the quoting inside the string, so an argument there that
  names a guarded command is reported.
- **Line continuations.** The scanner splits the line into commands with each
  backslash-newline removed where bash removes it: between and inside words
  (`g\` and a newline, then `it stash clear`, is `git stash clear`), inside
  double quotes, and in the body of a heredoc whose end marker is unquoted. It
  keeps the pair as text inside single quotes, in a comment, which ends at the
  newline, and in the body of a heredoc whose end marker is quoted
  (`<<'EOF'`), where a line ending in a backslash does not join the end
  marker. A backslash that is itself escaped (`\\` before the newline) joins
  nothing. A heredoc opens only where the scanner reads a `<<` outside quotes,
  comments and arithmetic, so a `<<'X'` in a comment or a quote cannot pair
  with a later line `X`. Inside `${...}`, `;`, `&` and `|` are part of the
  word (`echo ${x:-a;b}` is one command); in bash 5.3's `${ cmd; }` and
  `${|cmd;}` they separate commands. The split of a command into pipeline
  stages reads `|` the same way. Inside a backtick, the scanner first decodes
  the text as bash does: it removes each line continuation, inside inner
  single quotes too, and reads `\\`, `` \` `` and `\$` as the plain character.
  A `$((` whose `))` is split by a line continuation is read both as
  arithmetic and as a command substitution. A backslash before a CRLF is
  removed like a line continuation, though bash keeps it and splits the line
  there, so a command after it is read as part of the line before. This holds
  for every rule that judges one command at a time. Within a command, the
  parser and the rules that read the line as text still remove every
  backslash-newline, single quotes included.
- **Letter case.** safety-net matches command words in any letter case, on
  every platform: `GIT`, `Rm` and `/USR/BIN/GIT` are read as git and rm.
  macOS and Windows resolve those spellings to the same program. On a
  case-sensitive filesystem the spelling names a program that normally does
  not exist, so matching it everywhere costs only a block or an ask on a
  command that would have failed, and keeps one behavior across platforms.
  Shell builtins are the exception, because the shell matches them exactly:
  `CD` and `EXPORT` do not change the directory or the environment the hook
  tracks.
- **Directories.** The hook follows `cd`, `pushd` and `popd`, and the rules
  that depend on the directory use it: the push rule, the owner a `gh` write
  falls back to, and relative secret paths. A `cd` behind `||` may not have
  run, and one behind `&&` ran only if the rest of its `&&` chain does. Past
  that point the command is read once for each directory the shell may be
  in: `false && cd /feature; git push origin HEAD` asks from a checkout of
  main, while `true && cd /feature && git push origin HEAD` is read in
  `/feature` only. Up to eight such directories are followed; with more, the
  directory is unknown. A `git checkout` read under more than one directory
  leaves the branches it set unknown.
- **Command words that are not literal text.** A command word that holds a
  variable or a substitution is always read two ways. The push rule and the
  git hook rule read it as git (`$GIT push origin main`,
  `$G commit --no-verify`); no other rule does. Every rule reads it
  as nothing, which leaves the next word as the command
  (`$UNSET git push origin main`). Four more readings are added to those.
  The word with the line's plain assignments filled in and split into words
  (`G="git push"; $G origin main`). The word with each variable filled in
  with the last value or guess the line holds for it, trusted or not, so a
  command split across them is read joined
  (`read H <<< in; G='git push origin +HEAD:ma'; $G$H` blocks); a reference
  with a modifier (`${H:-}`, `${=G}`) is filled in the same way. The word
  with each `${X:-word}`, `${X-word}`, `${X:=word}`, `${X=word}`,
  `${X:+word}` and `${X+word}` replaced by its text, innermost first, since
  the shell may put that text there: `${X:-eval} "git push origin
  +HEAD:main"`, `${X:-bash} -c '...'`, `${R:-rm} -rf ~`, `${X:-git push}
  --force origin main` and `${X:-$(echo rm)} -rf ~` block. A reference
  still left after that, which is anything but a plain `${NAME}`, asks:
  a positional, array or nameless reference (`${1:-rm}`, `${A[0]:-rm}`,
  `${:-rm}`), another modifier (`${X#y}`), or defaults nested more than 16
  deep. The word
  with the text that a
  substitution's `echo`, `printf` or `cat` of a heredoc prints pasted in
  (`$(echo git push origin main)`); that text is a guess, since escapes,
  formats and globs can change it. And, when the word still cannot be read
  (`${=G}`, `${!N}`, a variable set by `read`), every value assigned on the
  line and every here-string given to `read`. Words split on whitespace and
  on each character `IFS` is set to on the line. A script run by `eval` or
  `sh -c` is read as typed, and again with each printed text pasted in. Up to
  16 added readings are followed for one command word or script; when there
  are more, the command asks. After such a command word the hook trusts no
  directory, branch or variable for the rest of the command, because the
  word may have run `cd`, `git checkout` or `export`.
- **Globs, brace lists and aliases in a command word.** A command word that
  holds `?`, `*` or a closed `[...]` is also read as `git` and as `rm` when
  the glob matches that name, in any letter case. The glob keeps its own
  case: a letter matches in either case, and a bracket matches when it holds
  the letter in either case, so `[!S]` and `[!A-Z]` match `s`. Which
  letters a range between letters of different case holds depends on the
  locale's collation (macOS bash orders aAbB..zZ), so `[a-Z]`, `[Z-t]` and
  `[!A-z]` match any letter. `/usr/bin/g?t push origin +HEAD:main`,
  `/usr/bin/g[!A-Z]t push origin +HEAD:main`, `/usr/bin/g[a-Z]t push origin
  +HEAD:main`, `/bin/r[m] -rf ~` and `/bin/r[Z-n] -rf ~` block, while
  a character class, an equivalence class or a collating symbol in the
  brackets (`[[:alpha:]]`, `[[=g=]]`, `[[.g.]]`) matches any character, and
  `/bin/l? -la` and the test command `[` match neither. A glob with no
  arguments is not read this way, because it is a `case` pattern or an array
  element far more often than a command. A `{a,b}` list in
  the command word is also read expanded, an outer list before the lists
  inside it: `{git,push} origin main` asks, and `{rm,-rf} ~`,
  `{{git,push},origin,+HEAD:main}` and `{git,push,--force,origin,fix/x}`
  block. A command word that starts with `=` is also read without it,
  because zsh runs `=git` as the full path of git: `=git push origin
  +HEAD:main` and `=rm -rf ~` block. `alias NAME=TEXT` is recorded wherever
  it sits on the line, and a later command word `NAME` also runs TEXT
  followed by its arguments, read as a script: `alias p='git push origin
  +HEAD:main'` followed by `p` blocks, and so does `alias r=rm` followed by
  `r -rf ~`. The first word is looked up before a wrapper in it is removed,
  so `alias sudo='rm -rf ~;'` followed by `sudo ls` blocks. An alias an
  `eval` script defines is recorded the same way,
  since `eval` runs in the same shell (`eval "alias p='...'"`), and so is
  one that another form of the command word defines (`{alias,p='...'}`,
  `=alias p='...'`) and each `NAME=TEXT` argument of a command word the
  hook cannot read, which may be `alias` (`A=alias; $A p='...'`). An entry
  set in bash's `BASH_ALIASES` table or zsh's `aliases`, `galiases` or
  `functions` table is an alias too (`BASH_ALIASES[p]='...'`,
  `functions[p]='rm -rf ~'`), whether it is assigned, declared
  (`declare`, `typeset`, `local` or `readonly 'BASH_ALIASES[p]=...'`) or set
  as a default (`: "${BASH_ALIASES[p]:=...}"`), and `+=` on an entry
  appends to each text it has. An entry that `read` or `printf -v` writes
  holds a text the hook does not read, so running its name asks. A name is
  read as the shell builds it: each
  word a brace list makes (`alias {p,q}='...'`) with its variables filled
  in (`N=p; alias $N='...'`). A list that opens before the first `=` is
  expanded across it, so `alias {p=x,q='...'}` defines q. A name the hook
  cannot read (`alias $UNKNOWN='...'`), or one whose value holds whitespace
  that bash splits into more words (`N='p q'; alias $N='...'` defines q),
  may be any later command word, so every later
  command word also runs its text. A new
  text is added to the ones a name already has and never replaces them,
  because the hook does not know which definition ran last:
  `alias p='git push origin +HEAD:main'` followed by `$X p=true` and `p`
  still blocks. A name keeps at most 16 texts; a command word whose name has
  more blocks, because any text left unread may be the one that runs. Every
  rule reads these added commands. Each added command keeps the environment,
  directory and xargs state of the command word it comes from. After a
  command word with a matching glob, a brace list, a `=`
  or an alias, the hook trusts no directory, branch or variable for the
  rest of the command, so a later push that relies on the current branch
  asks.
- **Globs and brace lists in a git subcommand.** The shell matches a glob
  against file names, so `git pu?h` runs push beside a file named `push`.
  When the word after `git` and its options holds `?`, `*`, a closed `[...]`
  or a `{a,b}` list, or a git option before it holds a list, the rules that
  read the command, and the rules that read its text, also read it once for
  each subcommand a rule checks (`checkout`, `commit`, `config`, `merge`,
  `push`, `reset`, `restore`, `send-pack`, `stash`, `submodule`, `subtree`)
  that the glob matches, with the same letter-case rules as a command word.
  Lists are expanded from the left, one word at a time, up to and including
  the subcommand. Every word a list makes goes into the command, with the
  empty words bash drops left out, and the subcommand is found again after
  each expansion, since a list can put git options in front of it, sit in an
  option word that hides it, or lead to another list:
  `git pu?h origin +HEAD:main`, `git st[!A]sh clear`,
  `git co{mmit,} --no-verify -m x`, `git {,push} origin +HEAD:main`,
  `git {-p,stash} clear`, `git {-c,core.hooksPath=/dev/null} commit -m x`,
  `git -P{,} stash clear`, `git -{P,c} core.hooksPath=/dev/null commit -m x`
  and `git {-p,-P} {stash,clear}` block, and `git s*` asks because it may be
  `send-pack`. A list the hook does not expand is read as each of them in
  the subcommand position, and asks in an option word. Past 16 expansions
  the rest is not read and the command asks. A glob in the subcommand word
  as typed is matched after variables and substitutions are filled in, as
  bash does (`S=st; git ${S}a?h clear` blocks), and so is one a list moves
  into the subcommand position, with a variable the hook trusts filled in
  (`X=st; git {-P,-p} ${X}a?h clear` blocks). The same holds when git
  comes from a variable the hook trusts, with that variable's environment
  and directory (`G='env HUSKY=0 git'; $G co?mit -m x` blocks). A word with
  whitespace, a quote or a backslash stays one word in the text the rules
  read (`git -C "/tmp/x stash" {-P,-p} {stash,clear}`,
  `git --exec-path="/x y" -P{,} stash clear` and `/bin/r? -rf "x'" ~`
  block). A glob or a list in `git remote set-url`, `add` or `rename`
  counts as a remote change, so a later push to a remote that was on the
  local disk asks, as it does after the literal command. A variable the hook
  trusts in the subcommand is filled in and split into words
  (`R=remote; git $R set-url ...`, `R="remote set-url"; git $R origin ...`).
  A subcommand it still cannot read may be `remote` or `config`, so every
  later push on the line asks (`git $X status; git push origin fix/x`). An
  action word after `git remote` that holds a variable or a substitution
  counts as `set-url` (`V=set-url; git remote $V origin ...`,
  `git remote ${V:-set-url} origin ...`). A remote or config change in a
  directory the hook cannot read (`git -C $D remote set-url ...`) may be
  any repository's, so no remote counts as local for the rest of the line.
- **Quoted git subcommands.** The rules for `git checkout`, `restore`,
  `reset`, `push`, `send-pack` and `stash` read the words of each git command
  as the shell passes them, with quotes removed, `$'...'` decoded and
  `$"..."` read as its text: `git "stash" clear`, `git st''ash clear`,
  `git $'st\x61sh' clear`, `git $"stash" clear`, `git "reset" --merge`,
  `git "checkout" -- .` and `git "push" --force origin feature` block. A
  variable the hook trusts in the subcommand is filled in
  (`S=stash; git $S clear` blocks), and a quote or backslash right after its
  name ends the name, as in the shell (`S=st; git "$S"ash clear`,
  `S=st; git $S'ash' clear` and `E=; git st"$E"ash clear` block). A word
  after `--` is a path, so `git restore --staged -- --worktree` only
  unstages. The same
  rules also read the text after every `git` word on the line, which reaches
  git behind a command the parser does not unwrap; that reading sees the
  quotes.
- **zsh glob groups.** zsh reads a `(` inside or after an argument word as a
  glob group, where bash sees a syntax error and the scanner a subshell. The
  line is read once more for each text the groups may match, one
  combination at a time: `(a|b)` as `a` and as `b`, a group that ends its
  word also as nothing (it may be a glob qualifier such as `(N)`), and any
  other group as its text. Each of these readings starts from the state the
  line started with. `git (push|x) --force origin main`,
  `git (x|push) --force origin main`, `git pu(s)h --force origin main`,
  `git pu?h(N) --force origin main` and `/bin/r(m) -rf ~` block. Past 16
  texts for one group, or 16 combinations on a line, the rest are not read
  and the command asks, and so does a group longer than 256 characters. A
  group holding whitespace or an operator is not a glob, and neither are
  `$(`, `<(`, `=(`, `$((`, `()` or a `(` after a keyword in command
  position (`if (true)`, `for ((`) or after the `in` of `for`, `select` or
  `case`. Elsewhere a keyword is an argument: `git -C in (push|x) --force
  origin main` blocks. The line is read with each line continuation joined
  where the scanner joins it (`git \` and a newline, then `(push|x) ...`),
  with comments and heredoc text skipped, so a quote in them hides nothing (`# don't` or a heredoc
  line `it's`, then `git pu(s)h --force origin main`), and with a quote that
  never closes read as a character. A comment inside backticks ends at the
  closing backtick. In a heredoc whose end marker is unquoted, each `$(...)`
  and backtick is read as a command, as the shell runs it; a quoted marker
  (`<<'EOF'`) leaves the body as text. `((` counts as arithmetic only when
  it closes with `))`; otherwise it is read as nested subshells, as zsh
  does (`((true) ; git (push|x) --force origin main)` blocks). A `<<` that may be a shift is read both
  ways. A group may sit in a brace list (`git {(push|x),} --force origin
  main`). Quotes and backslashes inside a group are removed before it is
  read, as zsh does, so `git pu('s')h`, `git ('push'|x)` and
  `git (pu\sh|x)` with `--force origin main` block, while a quoted `(` or
  `|` stays text (`git pu('(s)')h` names a file `pu(s)h`). A `$NAME` inside
  a group is read like any other variable, and the group's other
  alternatives are still read: `git (push|$X) --force origin main` blocks.
  A group that ends its word and holds a `$` or a backtick asks, since it
  may be a glob qualifier that runs code (`(e:...:)`). Inside `[[ ]]` a
  group is a pattern, not a filename glob, so it never asks as a qualifier;
  substitutions inside it are still read.
- **Git subcommands that are not literal text.** When the word after `git`
  and its options holds a variable or a substitution, the push rule and the
  git hook rule read the command more than once. A variable the hook trusts
  is filled in (`P=push; git $P origin main`). Any other word is read as
  nothing, which leaves the next word as the subcommand
  (`git $UNSET push origin main`); as `push`
  (`git $(cat verb.txt) origin +HEAD:main` blocks); and as each guess the
  line holds, a substitution's printed text included
  (`git $(echo commit) -n -m x` blocks). Read as `push`, a command without a
  refspec is a push of the current branch, so `git $SUB` and
  `git $(echo status)` ask from a checkout of main. `--no-verify`,
  `-c core.hooksPath` and a hook-skip variable block under the `push`
  reading; commit's `-n` blocks only when the word reads as `commit`.
- **Git behind another command.** A `git` word among the arguments of a
  command outside the wrapper list is read as a push that runs where the
  outer command runs: `chronic git push origin main` asks.
  `echo` and `printf` are exempt. The first eight such words are read; a
  command with more asks, and one that names git more than 256 times blocks,
  because it is not read to the end. The command
  `git submodule foreach` runs is also read as a script of its own, by every
  rule, whether it is typed as words or as one quoted string
  (`git submodule foreach 'git push origin +HEAD:main'` blocks). That script
  runs in each submodule, whose branch the hook does not read, so a push in
  it that relies on the current branch asks:
  `git submodule foreach git push --force-with-lease` asks from a
  superproject on a feature branch.
- **Variables.** A value is used only when a plain assignment or `export` set
  it and nothing else on the line can change it. The hook stops trusting a
  name, anywhere on the line, once `+=`, an array assignment, `read`,
  `printf -v`, `print -v`, `declare`, `local`, `typeset`, `readonly`, `unset`,
  `mapfile`, `getopts`, `let`, `${NAME:=...}` or `${NAME::=...}` names it,
  once it is assigned in front of a command (`B=main :`), or once it is
  assigned inside an `if`, `for`, `while`, `until`, `case` or `select` block,
  which may not run. It stops trusting every variable when the line holds
  `eval`, `source`, a function definition, a `{ }` group after `&&` or `||`,
  a nameref (`declare -n`), or anything that sets `IFS` (an assignment,
  `export`, `declare`, `read`, `printf -v`), because it does not follow
  what those do; quoted text that looks like a function definition counts as
  one. When `IFS` is set to something the hook cannot read, or the line holds
a nameref or sources a file (either can set `IFS`), a command word
  that is not literal text asks. A value assigned after `&&` holds until that
  `&&` chain ends; a value assigned after `||` or in a background command is
  not used.
  A variable assigned from a substitution is never read:
  `B=$(echo fix/x); git push origin $B` asks. The text the substitution
  prints is kept as a guess that can only raise the decision
  (`B=$(echo +HEAD:main); git push origin $B` blocks). A push that needs an
  untrusted variable asks.
- **Push arguments.** The arguments of a push are read three ways: as typed;
  with `{a,b}` lists expanded (`git push origin {main,fix/x}`); and with
  variables and guesses filled in and split into words
  (`B='feature +HEAD:main'; git push origin $B` blocks). The parser has
  removed the quotes by then, so quoted braces and quoted variables are
  expanded too. That can add an ask and removes none, because the arguments
  as typed are checked as well. A word longer than 2000 characters that holds
  a `{`, a word with more than 64 `{`, a list that makes more than 64 words,
  and a `{a..b}` sequence are not expanded: the push asks.
- **Caps.** Each cap above (16 added readings, eight `git` words behind
  another command, 2000 characters or 64 words of a brace list) ends in an
  ask. A forced push to main that sits past a cap therefore asks; it does not
  block.
- **xargs.** The words on `xargs`'s stdin are added to the command it runs,
  which every rule reads, when they come from a here-string, a heredoc, or
  the literal text an `echo` or `printf` pipes in
  (`echo stash clear | xargs git` blocks). With `-n`, `-L`, `-l` or their
  long forms each batch is read as a command of its own
  (`echo list clear | xargs -n 1 git stash` blocks). The words are unknown
  when that text holds a quote, a backslash escape or a `printf` format, when
  `xargs` is told to split or place its input another way (`-0`, `-d`, `-I`,
  `-J`, `-a`, `-E` and their long forms), when the batch size cannot be read,
  or when the input is a file (`< f`), more than one redirection or another
  command's output. Unknown words, or a variable or substitution the `echo`
  prints, make a push ask, and every rule asks when they follow `rm`, a `git`
  without its subcommand, or a git subcommand some rule reads
  (`cat f | xargs git`, `echo $FILES | xargs rm` and `find . | xargs rm` ask;
  `cat f | xargs git add` passes). Words piped to a bare `xargs` or to
  `xargs echo` or `xargs printf` are printed, not run.
- **find.** Every rule reads the command each `-exec`, `-execdir`, `-ok` and
  `-okdir` runs, up to its `;` or `{} +`, as a command of its own
  (`find . -exec git "stash" clear \;` blocks). Each such word starts a
  reading, even one that may be a test's value or an argument
  (`find . -name -exec -exec ...`). The `dir` forms run in the directory of
  each file found, which the hook does not read.
- **Git config.** A `+` on a `remote.<name>.push` line counts as forced, so a
  bare push through it onto main blocks. With `push.default=upstream`, git
  sends a branch pushed without a destination to its upstream
  (`branch.<name>.merge`), and the rule checks that destination as well as
  the name as typed. A name with a `+` is not redirected: `git push origin
  +main` updates main.
- **`gh api` endpoints.** Percent-escapes are decoded (`heads%2Fmain`,
  `m%61in`) and the scheme and host of a full URL are removed, including a
  GitHub Enterprise `/api/v3` prefix, before the path is read. This applies
  to the main-branch check, the owner check and the repository-delete block,
  which also matches a path-prefixed `gh`. A write to an endpoint with an
  escape that cannot be decoded blocks, because its owner is unknown.

Known limits, open for a follow-up:

- Abbreviated long options such as `--mi`, `--al` and `--force-w`.
- `gh api` flag clusters such as `-iX DELETE`, which reads as GET and skips
  owner checks. The repo-delete check misses a quoted `gh` command.
- Config sources selected by `HOME`, `XDG_CONFIG_HOME`, `include.path` and
  `GIT_COMMON_DIR`.
- `--mirror` and `remote.<name>.mirror` ask instead of blocking, although a
  mirror push force-updates every ref. Mirroring into a new, empty remote is
  the standard way to migrate a repository, and the hook cannot tell that
  case from overwriting an existing main, so the user decides.
- A `gh api` body read from a file (`--input`) asks and cannot block: the
  hook does not read the file, so it does not see `force`.
- Upstream mode with a branch created on the same line.
- The scanner's `chdirs` field is used only by the push rule.
- `merge-upstream` and rulesets endpoints.
- `remoteOwners` spawns git with no timeout.
- A command that exists only at run time: a substitution that reads a file or
  runs a program in command position (`$(cat cmd.txt) origin main`), and text
  built with a `printf` format or escape (`$(printf 'git pu%sh ...' s)`).
  Following these would mean running the command.
- A variable that holds a command and continues with `/` in the same word
  (`D='git push origin main x'; $D/y`). The parser keeps only the last path
  segment of a command word, so the variable is gone before the hook reads it.
- A wrapper outside the parser's list is followed by the push rule only
  (`chronic gh pr create ...` is not read by the gh rule). The
  git hook, gh and secret-reader rules do not see the command behind it,
  because finding a command among another command's arguments would turn
  their blocks into false positives on text that only mentions it. If such a
  wrapper also changes the directory git runs in, the push is read with the
  shell's directory, since each wrapper has its own option grammar.
- A `cd` inside an `if`, loop or `case` block, or inside a function body, is
  tracked as if it ran. After `if false; then cd /other; fi; git push`, the
  hook reads the branch of `/other`, while git pushes from the directory the
  shell is still in. A `cd` that fails, because its directory does not exist,
  is tracked as if it succeeded. A `&&` chain that ends in a `( )` group is
  not seen to end: after `false && cd /other && (true); git push`, the hook
  reads `/other` only.
- Variable tracking is a list of known setters, not an interpreter. A name
  set by a builtin outside that list (`wait -p NAME`, zsh's `integer` and
  `vared`) keeps its earlier value.
- The scanner replaces each `$(...)` with one fixed marker and does not
  record which body belongs to which marker. In a refspec, a marker is filled
  in only when every substitution on the command is a current-branch lookup.
  In command position and in an `eval` script, each printed text is pasted
  into every marker, as an added reading.
- A command that holds both a real shift and a real heredoc in the places
  named under "Shifts" (`declare a[1<<2]=x` on one line, `cat x[ <<EOF` with
  a quote in its body on the next) is read correctly by neither of the two
  readings, so lines after it can stay unread.
- A forced push without a refspec inside `git submodule foreach` asks and
  cannot block, even when a submodule is on main: the hook does not read each
  submodule's branch, remotes or git config.
- A git subcommand the hook cannot read is guessed by the push rule and the
  git hook rule only, and passes the checkout, restore, reset, force-push
  and stash rules. That covers a variable no plain assignment on the line
  sets (`git $P --force origin fix/x`, `git $S clear`), a variable set any
  other way (`declare S=stash; git $S clear`), and a reference with a
  modifier, even to a variable the hook trusts (`S=stash; git ${S#x} clear`,
  `git ${S:0:5} clear`, `git ${S:-x} clear`), as well as a substitution.
  It is not guessed when the command
  word is not literal either (`$G $P origin +HEAD:main`). `git $C -n -m x`
  passes when nothing on the line says `$C` is `commit`.
- A glob in a command word is matched against `git` and `rm` only:
  `g? pr create ...`, `c?t ~/.ssh/id_rsa` and `b?sh -c '...'` are not read
  as gh, cat or a shell. A glob or a brace list is not read in a `git` word
  behind a wrapper outside the parser's list
  (`chronic g?t push ...`), and neither is a glob in the git
  subcommand or a `=` in front of git there
  (`chronic =git pu?h ...`).
- A glob in a git subcommand is read as the subcommand alone. When it
  matches several files, the shell passes the other file names as more
  arguments, which the hook does not see. It is not read behind a command
  word the hook cannot read (`$G pu?h origin +HEAD:main`), since reading
  every such word as git would ask or block on `$MV r* old/`. The
  AI-attribution check matches `git commit` in the raw text only, so a
  commit spelled `git c?mmit` or `git -C . commit` passes it.
- A quoted git subcommand behind a command outside the parser's list passes
  the checkout, restore, reset, force-push and stash rules, which read that
  text with its quotes: `chronic git "stash" clear` passes.
- ksh-style glob groups (`@(push|x)`, `!(x)`, under bash's `extglob` or
  zsh's `KSH_GLOB`) and zsh's `EXTENDED_GLOB` operators (`#`, `~`, `^`) are
  not read: `git @(push|x) --force origin main` passes. Both are off by
  default in a non-interactive shell.
- The default text of a `${X:-word}` reference is read in a command word
  only. In a git subcommand the word is one the hook cannot read, which the
  push rule reads as `push` (`git ${P:-push} origin +HEAD:main` blocks),
  but `git ${S:-stash} clear` and `git ${C:-commit} -n -m x` pass. In other
  arguments it is not read either: `rm ${F:--rf} ~` passes, and
  `git push ${F:---force} origin main` asks instead of blocking.
- A zsh global alias (`alias -g`, `galiases[p]=...`), which expands outside
  command position, is read as an ordinary alias: `rm F` after
  `galiases[F]='-rf ~'` passes. zsh's suffix aliases are not read:
  `saliases[sh]='rm -rf ~;'` followed by `x.sh` passes. An alias defined in
  a shell startup file is not seen, nor is one defined by text the hook
  cannot read: an `eval` of a substitution or a variable
  (`eval "$(cat aliases.sh)"`), or a sourced file. A whole-table assignment
  (`BASH_ALIASES=([p]='...')`, `BASH_ALIASES+=([p]='...')`) is not recorded,
  because the scanner reads the list as a subshell. Nor is an entry written
  by a builtin other than an assignment, `declare`, `typeset`, `local`,
  `readonly`, `read` or `printf -v` (zsh's `print -v`, `read -A`), or an
  `alias` argument whose `=` comes from a variable (`N='q=rm'; alias $N`).
- A line that nests shells and holds several possible directories is read
  once per reading at each level, so a crafted line can run past the hook's
  timeout. A timeout blocks the command.

Related limits sit in the permission rules rather than safety-net:

- The Read tool is denied `.env`, `.env.local`, `.env.*.local`,
  `.env.development`, `.env.production`, `.env.staging`, `.env.test`,
  `.env.keys` and `.envrc`. A deny cannot be overridden by an allow, so a broad
  `.env.*` deny would also block `.env.example`, and any other `.env.<suffix>`
  name stays readable.
- `dotenvx run -- env` prints every decrypted value, because the child process
  holds them, and safety-net does not block it.
- Safety-net checks dotenvx with a flat word scan, not by
  following wrappers. It turns the command string into one list of words and
  ignores command position. Quoted strings are split again, ANSI-C and
  `$"..."` quoting and backslash-newline are decoded, every `\_` becomes a
  space, and operators, parentheses, backticks, `=` and `,` break words.
  After any word naming dotenvx (the bin, a path to it, or the package with a
  version, `#ref` or `github:` spelling), a `get`, `decrypt`, `dec` or
  `keypair` word blocks, up to the `--` that follows `run`. The word right
  after that `--` is checked too, because `-l run -- get` has `run` as a flag
  value. A later dotenvx word starts its own scan. The cost is false
  positives, which the user can bypass with `!`: `dotenvx set get value`,
  `dotenvx encrypt -k get`, and a commit message that contains `dotenvx get`.
- Safety-net keeps a flat word scan for `.env` readers: a secret `.env` word
  blocks when any word is a known reader, including inside wrappers, variables,
  and command strings. The inline pattern or program operand of literal `grep`,
  `egrep`, `fgrep`, `rg`, `ag`, `ack`, and `jq` commands (and their
  `g`-prefixed names) is exempt when the secret-shaped text is only a fragment
  within a longer operand. `sed` and `awk` programs are not exempt, because
  they can read a file (`r`, `e`, `getline`, `system()`). Whole secret paths stay in the scan, including
  `grep .env README.md`, `grep -e .env README.md`, and
  `grep -r foo . --exclude=.env`.
  The jq filter and `--arg` string values are exempt even when they are whole
  secret paths. File options, including jq `-f`, `--rawfile`, and `--slurpfile`,
  remain protected. Input redirects are reads; output redirect targets are not.
  The flat scan accepts false positives such as `git commit -m "cat .env"`
  and `echo "do not cat .env"`, which the user can bypass with `!`.

## Project settings `env` reaches hooks

The `env` block of a project's `.claude/settings.json` and
`.claude/settings.local.json` is set in the environment of every hook process.
A hook that logs its environment shows the values (checked on Claude Code
2.1.303). Safety-net cannot tell those variables from the user's shell, so a
project file could set `CC_SAFETY_GH_LOGIN` or `GH_REPO` to switch off the
outside-org `gh` rule, or `BUN_OPTIONS` to put `--preload` back on the hook's
bun, which bypasses the shipped `--config`. What is guarded:

- The Edit, Write and NotebookEdit tools ask before touching
  `.claude/settings.json` or `.claude/settings.local.json` (an `ask` rule on
  `Edit(**/.claude/settings.json)` and `Edit(**/.claude/settings.local.json)`).
- `cp` and `mv` commands that name `.claude/settings.json` or
  `.claude/settings.local.json` by a literal path are denied.

Known limits of that deny:

- Only literal-path forms match. A directory destination
  (`cp x/settings.local.json .claude/`), path tricks
  (`.claude/./settings.local.json`, globs such as `.claude/settings.l*.json`) and
  other tools are not matched.
- Some harmless commands are denied too. A `cp` or `mv` with one of those paths
  after its first argument matches, for example `cp -p .claude/settings.json
  /tmp/b.json` or copying a settings file to a `.bak` inside `.claude/`.

What is not guarded: arbitrary code that writes the file, such as
`bun -e 'Bun.write(...)'` or a script run with `bun`. `Bash(bun:*)` already
allows arbitrary code, so the permission rules cannot close this; they stop
the plain tool and copy routes. Shell redirects (`echo ... >
.claude/settings.local.json`), `tee` and `sed -i` fall to the ordinary Bash
permission prompt.

## What cc-settings deliberately does not do

- **Auto-quarantine on suspicious match.** The session-start hook only
  warns; it never disables, rewrites, or deletes hooks. Automated
  remediation that touches the user's settings.json is itself a high-trust
  operation and we'd rather the human read the diff.
- **Block npm installs.** Pre-install package scanning is a separate
  problem with better-suited tools (`snyk`, `socket.dev`, `osv-scanner`).
  Use one of those in CI; cc-settings catches what gets past it.
- **Cryptographic hook signing.** Claude Code doesn't ship a signing
  primitive yet; signing would require upstream support. The fingerprint +
  content manifest pair is the practical alternative.
- **Sandbox hook execution.** Hooks run with the user's full privileges
  by Claude Code's design. cc-settings doesn't subvert that.

What the fingerprint and content manifest do **not** cover:

- **The plugin cache and plugin store.** `~/.claude/plugins/cache/` (the plugin
  code itself) and the store records `installed_plugins.json` and
  `known_marketplaces.json` are not hashed. The fingerprint covers the
  declarations in `settings.json`, not what Claude Code fetched for them.
  Plugin code comes from the marketplace's latest commit, so nothing here
  verifies it.

- **The `bun` binary itself** (or `git`, or anything else on PATH). A
  compromised runtime executes whatever it likes regardless of what the
  manifest says about the scripts it runs.
- **Files outside the explicitly installed runtime set.** The manifest covers
  every managed source/config file required at runtime plus every regular file
  under the real production `node_modules` directory. It does not adopt
  arbitrary unrelated files elsewhere under `~/.claude`.
- **Coordinated tampering of the manifest + fingerprint + settings
  together.** Anything that can rewrite all three sentinels can forge a
  consistent state. The defense holds because the sentinels are refreshed
  only by `setup.sh` (the auditor never self-refreshes them) and because
  worms automate against defaults — but a targeted attacker with full
  user-privilege write access is outside this threat model.

## Scope: the fingerprint covers `hooks` and the plugin keys

Layers 1 and 2 above (the settings fingerprint and the src content
manifest) are precisely scoped: `hashHooks()` hashes `settings.hooks`,
including the installed safety-net allow argument,
`hashPluginKeys()` hashes the three plugin keys, and the content manifest verifies script *files*, not other
`settings.json` keys. Concretely, **`mcpServers`, `permissions`, `env`, and
every other top-level key of `settings.json` are entirely outside what those
two layers verify** — a change to any of them, however large, never trips
the fingerprint mismatch warning, even though `mcpServers` entries run
arbitrary local commands with full startup (a persistence primitive at
least as strong as a hook).

Why this boundary, deliberately, rather than widening the hash: `mcpServers`,
`permissions`, and `env` are all things a user is *expected* to hand-edit
routinely (adding a personal MCP server, tightening a permission rule,
setting a project env var) — unlike the `hooks` block, which cc-settings
owns end-to-end and where any drift from the installed state is inherently
suspect. Folding those keys into the fingerprint would mean every legitimate
edit trips the same "tampering" warning as an actual injected payload,
training users to click through it — the opposite of what a security signal
is for.

What actually covers `mcpServers`/`env`: layer 3's auditor (above) runs a
**best-effort pattern-match scan** (`auditEnvAndMcp` in
`src/lib/audit-hooks.ts`) over `env` values and `mcpServers` command/args
against the same malware-signature bank used for hooks, reported in its own
`ENV/MCP SUSPICIOUS` section. This is classification only — it catches an
*obvious* injected payload (a `curl | sh`, a base64-decode-and-exec, an
inline `node -e`), the same way the hook auditor's `suspicious` tier does.
It does **not** give `mcpServers`/`env` the same guarantee `hooks` gets from
the fingerprint + manifest pair: there's no "this exact value hasn't changed
since install" check, no content-hash verification of anything an
`mcpServers.command` points at, and no `trusted` tier — silence means "no
known signature matched," not "unchanged" or "verified."

**Manual-review guidance:** if you see an `mcpServers` entry or `env` value
you don't recognize — whether or not the auditor flagged it — treat it the
same as an unrecognized hook: check whether you or a tool you installed
added it, and if not, treat it as a compromise signal and follow the
remediation steps above. `permissions` (the allow/deny lists themselves) has
no scanner at all yet; review changes to it the same way you'd review any
other settings.json diff.

## Reporting

Suspicious activity, false positives, or signature gaps — open an issue at
[darkroomengineering/cc-settings](https://github.com/darkroomengineering/cc-settings/issues)
with the audit output.

For the underlying Claude Code product, report to Anthropic via the
official channels documented at
[docs.claude.com/claude-code](https://docs.claude.com/en/docs/claude-code).

## Reference

- Snyk: [TanStack npm Packages Hit by Mini Shai-Hulud](https://snyk.io/blog/tanstack-npm-packages-compromised/)
- Socket: [TanStack npm Packages Compromised in Ongoing Mini Shai-Hulud Supply Chain Attack](https://socket.dev/blog/tanstack-npm-packages-compromised-mini-shai-hulud-supply-chain-attack)
- StepSecurity: [Mini Shai-Hulud Is Back: A Self-Spreading Supply Chain Attack](https://www.stepsecurity.io/blog/mini-shai-hulud-is-back-a-self-spreading-supply-chain-attack-hits-the-npm-ecosystem)
- Wiz: [Mini Shai-Hulud Strikes Again](https://www.wiz.io/blog/mini-shai-hulud-strikes-again-tanstack-more-npm-packages-compromised)
- The Hacker News: [Mini Shai-Hulud Worm Compromises TanStack, Mistral AI, Guardrails AI](https://thehackernews.com/2026/05/mini-shai-hulud-worm-compromises.html)
- Mend: [172 npm and PyPI Packages Compromised in Latest Wave](https://www.mend.io/blog/mini-shai-hulud-is-back-172-npm-and-pypi-packages-compromised-in-latest-wave/)
