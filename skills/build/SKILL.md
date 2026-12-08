---
name: build
description: Build a feature, page, or integration end-to-end with a GO/NO-GO gate. Triggers "build a feature", "implement feature", "add feature", "build integration". Components go to /component.
context: fork
---

# Feature Build Workflow

## Standalone Codex

Follow the [Codex documentation lookup](../README.md#documentation-lookup).
Read `~/.claude/profiles/native-apps.md` at `$CODEX_HOME/darkroom/source/profiles/native-apps.md` (`CODEX_HOME` defaults to `~/.codex`).

## Phase 1: Research (GO/NO-GO Gate)

Before any implementation, complete this research phase:

1. **Detect stack** — check root `AGENTS.md` first: if it names Nulla, follow Nulla's `README.md` and the repo's own zero-framework structure and build/test commands (skip the satus/novus starter conventions below). Otherwise read `package.json`: `next` dep → satus / Next.js; `react-router` dep → novus / React Router. Note any starter signal (`name` field, `darkroom.starter` marker).
2. **Understand requirements** — parse what the user actually needs. When the work is a ticket (a Linear or GitHub issue, often a `/stories` ticket), read it in full: its Acceptance criteria are the done list, its Out of scope is a boundary, and its Open questions with no default make the verdict ASK. Read the kickoff it links for the standard Verify commands and the data contract. In Claude Code, when building an agent, bot, assistant, or autonomous job inside a product, read `~/.claude/profiles/durable-agents.md` before implementation. When building UI for a native app on iOS, macOS, Windows, or Android, read `~/.claude/profiles/native-apps.md` and the app's character sheet before implementation.
3. **Explore codebase** — find existing patterns, similar implementations. Fetch the team-knowledge index and read any note whose title matches the libraries and integrations this feature touches; the fetch command is in docs/knowledge-system.md (fail-open — skip if `gh` is unavailable).
4. **Fetch docs** — use Context7 in Claude or when configured in Codex; otherwise use the standalone fallback above. Never code from memory.
5. **Check versions** — read the version the lockfile pins for each library the feature touches, and research that version (AGENTS.md "External Libraries"). `bun info <package>` shows the latest, which matters only for a package you are adding.
6. **Assess feasibility** — can this be done cleanly within existing architecture?
7. **Cold-reader check.** Write what you will build as a short spec (behavior, scope, decisions made). You wrote it, so you cannot see the gaps your own context fills. Spawn a general-purpose subagent with `model: "sonnet"` (standalone Codex: a fresh read-only `spawn_agent` worker), not `explore`, whose initial prompt maps the repo and would fill the gaps itself. Paste only the spec text into the prompt below and give it no file paths. List its questions in the verdict. Answer each from the codebase and fold the answer into the spec; a question only the user can answer makes the verdict ASK.

   ```
   You are a senior engineer handed this spec to build. You cannot talk to its author and must not open any files.

   <spec>

   List only the questions you would need answered before building it: places where you would have to guess and a wrong guess would change what gets built. For each, give the question and what changes with the answer. Rank them by importance. Skip anything the spec leaves to the builder, anything you could reasonably decide yourself, and wording nits. If nothing important is left, say "nothing important left".
   ```

**GO/ASK/NO-GO Verdict**: After research, state one of:
- **GO** — requirements are clear, every cold-reader question is answered in the spec, approach is viable, proceed to implementation.
- **ASK** — requirements have more than one plausible reading. Run clarifying rounds (through the host's question tool, as the standards and host adapter define it; recommendation first) until no fork is left, then re-issue the verdict. If the user named no Linear issue, the first round also asks whether to create one now (recommended: yes); create it per the `land` skill's "Linear issue" step and put its ID in the branch name. Never open a round only for this: `/land` creates the issue anyway.
- **NO-GO** — approach has blockers or scope is too large. Report findings and stop.

Do not proceed past this gate without an explicit GO verdict.

## Phase 2: Plan

Create a brief implementation plan, opening with a `## Functional DAG` (recipe-table brace
diagram — inputs left, operations merging rightward, one terminal verification node; spec:
`docs/functional-dag.md`), then:
- Files to create/modify (with stack-correct paths — `lib/hooks/` for satus, `hooks/` for novus, or the repo's layout in Nulla)
- Key decisions and rationale
- Dependency order — read off the DAG's columns, not restated by hand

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

## Phase 3: Implement

**Linear.** When the session has a Linear project (a `Linear: team ..., project ...` line at startup, or a mapping found by the `land` skill's "Linear issue" step 2), the work needs an issue before the first commit: use the one the user named, or create it per that step. Start the branch from it (`feat/DR-123-newsletter-form`) so Linear links the PR; `/land` then adds the ID to the PR title and `Fixes DR-123` to the body. No Linear project for the repo: skip this.

Follow standard Maestro workflow: scaffold → implement → test → review.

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

## Rationalization Counters

If you catch yourself thinking any of the following, STOP — you are skipping the research gate:

| Rationalization | Why It's Wrong |
|---|---|
| "I already know how to do this" | The codebase may have existing patterns, wrappers, or conventions you'd miss |
| "The requirements are obvious" | Obvious requirements have hidden edge cases; the GO/NO-GO gate catches them |
| "Research would take too long" | Building the wrong thing takes longer than 5 minutes of research |
| "I'll figure it out as I go" | This leads to mid-implementation pivots that waste context and leave dead code |
| "It's just a small feature" | Small features in the wrong place create architectural debt |
| "The user seems impatient" | Shipping broken code is worse than a brief research pause |
| "Both starters are similar enough" | They diverge on routing, data fetching, mutations, and asset handling. The wrong shape compiles but doesn't fit |
