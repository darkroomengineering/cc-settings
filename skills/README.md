# Skills

Skills turn ordinary requests into repeatable workflows. Claude Code and standalone Codex install
the same active skill sources, but each host uses its own invocation, agent, hook, and tool
mechanics.

- Start with the [human skill guide](../docs/skills.md) for value, effects, approvals, output,
  background behavior, prerequisites, host differences, and nearby alternatives.
- Read a specific `skills/<name>/SKILL.md` for the executable procedure that the host follows.
- Read [skill authoring](../docs/skill-authoring.md) before creating or changing a skill.

Natural language works in both hosts. Pin a skill as `/skill-name` in Claude Code or `$skill-name`
in standalone Codex. The canonical active-name registry is `ACTIVE_SKILLS` in
[`src/lib/managed-skills.ts`](../src/lib/managed-skills.ts); this README does not maintain a second
inventory.

Most Claude skills with `context: fork` run in the background and return by task notification.
Standalone Codex keeps the same outcome and safety boundary through native agent controls, but its
background behavior and tool availability can differ. See
[Claude Code and Codex](../docs/claude-vs-codex.md).

## Standalone Codex

Use the host's native tools. Claude frontmatter does not enforce a fork or an agent identity.
Run any commands required from Claude's `!command` interpolation explicitly. Agent teams and
dynamic workflows require Claude Code.

### Native agent workflow

Never invoke the Claude-to-Codex bridge from Codex. Never spawn `codex-verifier`
or call `codex-run.ts` from inside Codex.
For a cross-model opinion, use the [shared route](../AGENTS.md#code-review-rules)
and choose by the family that authored the work.

Create each fresh agent with `spawn_agent`, deliver context to a running agent with
`send_message`, and trigger another turn on an idle agent with `followup_task`.
Use `wait_agent` until work finishes or the agent is idle, and use `interrupt_agent`
only when its current turn needs to stop.
Stay within the live concurrency limit and queue dependent work.

Writers share the working tree unless the host explicitly offers isolation. Assign each writer
non-overlapping ownership and serialize implementer, test-writer, and verification writer phases.
Only read-only reviewers may overlap.

### MCP servers

Use MCP servers the user has configured. The plugin does not auto-run unpinned registry MCP packages.

### Documentation lookup

Use Context7 when configured. Otherwise consult official library documentation through native
browsing or inspect the pinned local package, manifests, and lockfiles. Say which source supplied
the API contract and mark claims unverified when the available sources cannot establish them.
