---
name: fleet
argument-hint: "[run|status|install]"
description: Dispatch well-scoped, multi-file work to the fleet worker pipeline or inspect/manage fleet GPU boxes. Triggers "send this to fleet", "run it on the fleet", "let the workers do it", "fleet status", "fleet box", or when fleet is installed locally and a large well-scoped task fits parallel worker execution.
context: main
---

# fleet

Offload well-scoped, multi-file code changes to the fleet pipeline (a frontier orchestrator plans and checks; private GPU workers write exact edits) and get back a branch to review, without pushing or opening a PR.

## Phase 1 — Check local install

Before running any fleet command, verify both `~/.config/fleet/fleet.env` and `~/.local/share/fleet/bin/fleet-run.ts` exist.

If either is missing, **stop** and give the user the install steps instead of running fleet commands:

1. Get a personal fleet key via `/fleet-key` in Slack.
2. Run the installer in a terminal:

```sh
curl -fsSL https://fleet.darkroom.engineering/install | sh
```

Do not run the installer yourself; it prompts interactively for the personal key.

## When to use (and when to offer)

- **Good fit:** Multi-file or non-trivial work (> ~30 lines) where requirements, target files, and verification commands are clear enough to write as a ticket.
- **Poor fit:** Tiny single-file edits (< ~30 lines), open-ended exploration, or ambiguous requirements. Handle those directly in the session.
- **Proactive offer:** Only suggest dispatching a task to `/fleet` when fleet is installed on this machine (indicated by the `Fleet: installed` session-start line or `~/.config/fleet/fleet.env`). Never suggest it when fleet is not installed.

## Phase 2 — Confirm scope and write the ticket

**Stop and confirm with the user** before starting a run:

1. Confirm they want to dispatch the work to fleet.
2. Ask which `--scope` to use if they have not specified one — never pick it for them:
   - `security-max`: worker calls reach RunPod boxes only.
   - `security-min`: worker calls may use any box, Vast included.

Write the task file like a ticket:
- The desired behavior and where it lives (file paths, function names, and exact `path:start-end` ranges for files already read in this session).
- Checkable "done" conditions with concrete expected values.
- For UI work, which states to screenshot.

## Phase 3 — Run `fleet-run`

Start the run in the background (runs take 15 to 60 minutes) and read the result when it finishes:

```sh
cd "$HOME/.local/share/fleet"
bun --no-env-file bin/fleet-run.ts --repo <repo path> --task-file <task.md> --scope <security-max|security-min>
```

Common options:
- `--here`: land commits on the repo's current clean branch/worktree instead of creating a new branch from `--base` (default `main`) under `~/.cache/fleet-run/<time>/repo`. **Never pass `--here` while on `main` or `master`** (projects disallow pushing to `main`); either omit `--here` so `fleet-run` creates a fresh branch, or switch to a feature branch first. Do not edit files in that worktree while the run is active.
- `--base <ref>`, `--budget <usd>` (default 50), `--runner claude|agy` (auto-detected), `--planner <model>`, `--slots <n>` (default 4), `--check "<cmd>"`, `--suite "<cmd>"`, `--no-pane` (stay in place inside programa), `--no-update` (skip auto-update check; also `FLEET_UPDATE=0`).

If no box is up for the chosen scope (or the worker does not answer through the gateway), check `fleet-box.ts status`, tell the user that starting a box has a cold start of several minutes while the GPU provisions and loads the model, and ask for approval before starting one.

## Managing GPU boxes (`fleet-box`)

Inspect boxes, slots, queue, tok/s, and scaling advice (read-only):

```sh
bun --no-env-file "$HOME/.local/share/fleet/bin/fleet-box.ts" status
```

**Always get explicit user approval before running `up`, `stop`, or `down`.** When no box is running, tell the user that cold-starting a box takes several minutes (provisioning + model load) before asking to run `up`. Never start, scale, or stop a GPU box on your own:

```sh
bun --no-env-file "$HOME/.local/share/fleet/bin/fleet-box.ts" up --provider vast|runpod --wait
bun --no-env-file "$HOME/.local/share/fleet/bin/fleet-box.ts" stop <id>
bun --no-env-file "$HOME/.local/share/fleet/bin/fleet-box.ts" down <id>
```

## Phase 4 — Report the result

- Lead with `READY FOR REVIEW` (exit 0) or `NOT READY` (exit 2) from the harness, not the planner's own verdict.
- Report the branch, final check command and result, any weakened tests, cost, and reported screenshots.
- On `NOT READY`, state why (failing check, weakened tests, no commits, or `MISSING`/`BLOCKED` items) and offer to finish the gap in-session or rerun with a narrower ticket.

## What this skill does NOT do

- Never pushes branches or opens pull requests.
- Never targets `main` or `master` directly (never pass `--here` on `main`/`master`).
- Never chooses `--scope` without the user.
- Never runs `fleet-box.ts up`, `stop`, or `down` without explicit user approval.
