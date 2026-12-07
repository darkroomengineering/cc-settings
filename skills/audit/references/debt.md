## Mode: Debt

Run `bun run lint:shortcuts -- --ledger` in cc-settings. For another repo, run the installed script with `bun <installed-src>/scripts/lint-shortcuts.ts --ledger <repo-dir>`.
The installed source is `~/.claude/src` in Claude or `${CODEX_HOME:-$HOME/.codex}/darkroom/source/src` in Codex.
It scans only known file types; when it is unavailable or the repo has others, merge in
`grep -rnE '(#|//|--|;) ?SHORTCUT:' . --exclude-dir={node_modules,.git,dist,build,vendor}`.
The marker convention is in the Laziness Ladder in `AGENTS.md`.

Add owners with `git blame` if requested. Report the ledger without estimating
savings or implementing any shortcut. Ask before saving it to `SHORTCUT-DEBT.md`.
