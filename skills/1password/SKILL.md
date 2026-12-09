---
name: 1password
description: Load secrets from 1Password into processes without reading them, with .env.op references, op run and op inject, Darkroom vault conventions, and a 1Password-to-Vercel env sync. Triggers "API key", "set up the env vars", "where does this token go", "1Password", "op read", "sync envs to Vercel".
---

# 1Password

## Rule 1

Never read a secret value into the conversation. A value goes from 1Password straight into the process that uses it. You handle references (`op://<Vault>/<Item>/<field>`), never values.

The Safety Net blocks the commands that would print a value: `op read`, `op inject` without `-o`, every `op item get` (a note body prints even without `--reveal`; find items with `op item list`), `op document get` without `--out-file`, `op run --no-masking`, `printenv` of a secret-looking name, and environment dumps (`env`, `printenv`, `export -p`, `set`) unless a later pipe stage keeps only the names (`env | cut -d= -f1 | grep ANTHROPIC`). It checks the command inside `op run ... -- <cmd>` like any other. When one blocks, use the flow below instead of rewording the command.

## Setup

The SessionStart `1Password:` line says whether the CLI, the desktop app and the Darkroom account link are in place. When a piece is missing, ask the user before installing it, with the command the line gives. Linking is the user's step: 1Password app > Settings > Developer > Integrate with 1Password CLI. Any `op` call may wait while the user unlocks the app; say so when you start one.

## Default flow

1. Commit a `.env.op` that holds only references, one per variable:

   ```
   API_KEY=op://Lightfield/lightfield-production-envs/API_KEY
   ```
2. Make sure `.gitignore` ignores `.env` and does not ignore `.env.op`. A `.env*` pattern needs a `!.env.op` line after it. Add what is missing.
3. Render the local file once (one unlock): `op inject -i .env.op -o .env`.
4. For a one-off command or a handoff script, skip the file: `op run --env-file .env.op -- <cmd>`. `op run` masks the values in the command's output.
5. Inside a script, `VAR="$(op read "op://...")"` is fine because the value never prints. Never `echo` it.

Never ask the user to type a key on the command line: `! KEY=xxx bash script.sh` puts the key in the transcript. Write the script so it reads from 1Password itself (`op read` into a variable, or `op run`).

## Where items go

- One vault per client, named after the client.
- Shared vaults: Public (whole team), Business (partners), Social Media, Tools. Employee is each person's private vault.
- Env items: one per project and environment, named `<project>-<environment>-envs` in lowercase with hyphens and no spaces (`lightfield-production-envs`), with one concealed field per variable whose label is exactly the env key. The reference is then `op://<Client>/<project>-<environment>-envs/<KEY>`.
- Unsure where an item goes: put it in your Employee vault; an admin moves it.
- Secrets go only in concealed fields, never in notes.

To find an item, `op item list --vault <Client>` and `op vault list` are safe; they print names, not values.

## Moving old items to the convention

Items that hold envs as a pasted note body, or one token per note, move with `scripts/migrate-envs.ts`:

```
bun ~/.claude/skills/1password/scripts/migrate-envs.ts --vault Growthloop --to growthloop-production-envs --from "Growthloop envs" [--from "<single-token item>=<KEY>"] [--env-op .env.op]
```

It is a dry run by default and prints only key names and the problems it finds (line numbers, field labels). With `--apply` it creates the new item with one concealed field per key, checks every value against the source, and with `--env-op` writes the references file. It never prints a value, never overwrites an existing item, and leaves the source items for the user to archive once the project runs on the new one. Logins, Apple IDs and other non-env credentials are left out: they belong in Login or Password items, moved by hand.

## Vercel sync (1Password to Vercel, one way)

`scripts/vercel-sync.ts`, next to this file, pushes the variables a `.env.op` names to a linked Vercel project:

```
bun ~/.claude/skills/1password/scripts/vercel-sync.ts --env-file .env.op --environment production
```

It is a dry run by default and lists only the KEY names it would push. Show the user that list, then rerun with `--apply`. Each value goes from `op read` into `vercel env add <KEY> <environment> --force` and is never printed; a Vercel error is shown with the value redacted. For `preview`, current Vercel CLIs target every Preview branch when an agent runs the script; run from the user's own terminal, Vercel may ask for a branch. Never pull values the other way.

## Browser agents

A browser agent may manage vaults, members and permissions in the 1Password admin console. It never opens item details and never copies a value.

## CI and unattended runs

Use a service account token scoped to the vaults the job needs, exported as `OP_SERVICE_ACCOUNT_TOKEN` in the CI secret store. Confirm with an admin first that the Darkroom plan includes service accounts; this is not settled.
