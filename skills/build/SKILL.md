---
name: build
description: Build a feature, page, or integration end-to-end. Triggers "build a feature", "implement feature", "add feature", "build integration". Components go to /component.
context: fork
---

# Feature Build Workflow

## Standalone Codex

Follow the [Codex documentation lookup](../README.md#documentation-lookup).
For native UI, find `profiles/native-apps.md` under `$CODEX_HOME/darkroom/source` (`CODEX_HOME` defaults to `~/.codex`).

## Define the outcome

Identify the acceptance criteria, project conventions, and verification commands before editing. For a ticket, read its acceptance criteria, scope, open questions, and linked kickoff. Resolve questions from the repo where possible. Ask the user when an answer would change the feature, its data contract, or another material outcome. Report concrete blockers with the evidence.

Check root `AGENTS.md` and the repository's own commands. In Nulla projects, follow Nulla's `README.md`. For web starters, check `package.json` for `next` or `react-router` and for the satus or novus marker. Reuse existing patterns and consult the pinned library documentation where needed. Read relevant team knowledge when it is available. For a product agent or autonomous job in Claude Code, read `~/.claude/profiles/durable-agents.md`. For native UI, read the native-app profile and the app's character sheet.

A cold reader can reveal gaps when a guess would be expensive to unwind. Give a fresh read-only agent only the short spec (behavior, scope, decisions) and ask which guesses would materially change what gets built. Resolve those questions before the affected work proceeds.

## Plan proportionately

Name the affected files, consequential choices, and completion checks. Use a [Functional DAG](../../docs/functional-dag.md) when dependencies, rollout order, or parallel ownership need to be visible. A short list is enough for a straightforward sequence.

### Design red flags

Screen the approach against this table before listing files. The next contributor is often an agent that sees only the file it opened, copies the nearest example, and takes the shortest path that compiles, so prefer the design where an edit that looks right in one file is right for the whole repo. A flag is a cost, not a veto: change the approach, or record the flag under Key decisions with why it is accepted. The `planner` agent screens its candidate designs against this same table.

| Flag | How it shows | Direction |
|---|---|---|
| Shallow module | Callers chain several calls to do one job, or its options name its internal stages | Hide more behind a smaller surface |
| Leaked decision | One format, rule, or wire type appears in several modules, or a transport type is re-exported | Parse at the edge into domain types; one module owns the decision |
| Split by run order | Load, check, transform, and save stages each handle the same data and its rules | Group code by the knowledge it owns, not by when it runs |
| Pass-through layer | A method hands the same arguments to a method of the same shape | Delete it, or give it real policy or adaptation |
| Two writers | Two modules write the same state or keep their own copy of it | One owner writes; the others read it or ask the owner |
| Two routes to one result | An old path stays "for now" beside the new one | Keep one; move its callers and delete the other in the same change |
| Reachable internals | Outside code can import a module's private parts | Make that import fail the build |
| Hand-synced lists | Adding an item means editing several lists | Derive every list from one, or fail the build when they disagree |

## Implement and verify

**Linear.** When the session has a Linear project (a `Linear: team ..., project ...` line at startup, or a mapping found by the `land` skill's "Linear issue" step 2), the work needs an issue before the first commit: use the one the user named, or create it per that step. Start the branch from it (`feat/DR-123-newsletter-form`) so Linear links the PR; `/land` then adds the ID to the PR title and `Fixes DR-123` to the body. No Linear project for the repo: skip this.

Keep cohesive work in one context. Delegate bounded work when it can proceed independently, needs substantial separate context, or benefits from a fresh perspective. Use focused checks during development. Run the repository's applicable checks on the finished change and apply the shared review policy when independent review is warranted.

If `.claude/sync-targets.json` exists at the repo root, check the implementation diff against it. When the diff touches a source but misses its target, use `when` and `how` to update the target in the same PR or explain in the PR body why the update does not apply. If the repo has no mapping and has an obvious settings screen or index, propose a mapping.

For satus and novus, use the right primitives for the stack (Nulla repos follow Nulla's `README.md` and native platform primitives):

| Concern | satus (Next.js) | novus (React Router) |
|---|---|---|
| Page | `app/<path>/page.tsx` | `app/routes/<path>.tsx` |
| Layout | `app/<path>/layout.tsx` | `app/root.tsx` or nested route |
| Data fetching | Server Component `async function` | `loader()` route export |
| Mutations | Server Actions (`'use server'`) | `action()` route export |
| Image | `next/image` | `<img>` (or Vite plugin) |
| Link | `@/components/link` (project wrapper) | `react-router` `Link` |

Use the starter's conventions: CSS modules as `s`, path alias `@/` (satus) or `~/` (novus).

## Output

Return a concise summary:
- **Stack detected**: Nulla / satus / novus / other (with evidence — e.g. `AGENTS.md` Nulla declaration or `next ^16.0.0`)
- **What was built**: feature description
- **Files created**: list of new files
- **Files modified**: list of changed files
- **How to use**: quick usage guide
- **Tests added**: what's covered

### Ticket builds end with the closing comment

When the work is a ticket (a Linear or GitHub issue), the last block of your final message is this closing comment draft. Write it however small the ticket, when a gate step was shortened, when the build is partial, and when nothing could be run or rendered. A final message without it leaves the build unfinished. Keep these labels and their order; the rules are in `~/.claude/skills/stories/references/closing-comment.md`.

```markdown
**US-<n>: preview ready for review**

**Preview:** <URL that opens the right page, or "none yet" and why>

**What's implemented**
- <each acceptance criterion you saw working, in plain words, with where the merchant setting lives>

**How it was validated**
- <what you ran or looked at: live render at desktop and mobile, devices, validators, command output; or that nothing could be run, and why>

**Notes**
- Open question resolved: <answer and source>
- Verified by logic, not live: <each criterion checked only by reading code or reasoning>
- Needs a human run: <for example, a real form submit that emails the store>
- Not done: <each criterion not implemented, and why>
```

- Without a `US-<n>`, the title line uses the issue title.
- Every acceptance criterion appears exactly once: under What's implemented, in the Verified by logic, not live bullet (implemented and checked by reading code), or in the Not done bullet (not implemented, or not checked at all). What's implemented lists only criteria you saw working; code that is written but was never run, rendered or tested goes in the Verified by logic, not live bullet. That bullet sits under Notes, never as its own heading, and is required whenever any criterion was not seen working. When nothing was seen working, What's implemented says so.
- Leave out a Notes bullet that does not apply, never one of the bold labels.
- The main session posts it: Linear through the `linear` agent's `review-ready` event, GitHub with `gh issue comment`. Do not post it or mark the ticket done.
