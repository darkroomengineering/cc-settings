# Engine audit routing

Use the [audit CLI](../src/scripts/audit-route.ts) from an Engine checkout with Bun and the repository dependencies installed. **Preview stays local.** Only `--run-public` makes provider calls. This pilot accepts approved public evidence only. Keep client data, private code, credentials and internal references out of both examples.

## Preview available tools

Pass a JSON object on standard input. You supply the allowed, available and optionally exhausted tools. This quick preview does no discovery, quota lookup or project authorization.

```sh
printf '%s\n' '{"performance":true,"allowed":["codex","agy","claude"],"available":["codex","agy"]}' |
  bun --no-env-file src/scripts/audit-route.ts
```

Expect `gpt-6.3-astra` as director and synthesizer and `gemini-4-neon-high` for performance. Set `performance` to `false` to omit the specialist.

| Role | Default preference in the [router](../src/lib/audit-routing.ts) |
| --- | --- |
| Direction and synthesis | Codex Astra, Claude Opus, Antigravity Hydrogen |
| Performance investigation | Antigravity Neon High, Codex Sol, Claude Sonnet |

## Prepare a public example

The following shell examples use synthetic data. Review the literal packet first. Only create this approval if the example can go to both signed-in accounts and those models are available. The CLI trusts this file. It cannot attest account identity or check that the contents are public.

```sh
packet() {
  printf '%s\n' 'Synthetic example. A 60 Hz animation has a 22 ms frame on a trace with 15 ms of layout. What should we measure next?'
}
packet | bun --no-env-file -e '
  import { mkdirSync, writeFileSync } from "node:fs"
  import { homedir } from "node:os"
  import { join } from "node:path"
  const dir = join(homedir(), ".engine")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const available = [
    { harness: "codex", account: "current", models: ["gpt-6.3-astra"] },
    { harness: "agy", account: "current", models: ["gemini-4-neon-high"] }
  ]
  const settings = {
    project: "public-demo", performance: true, available,
    policy: {
      project: "public-demo", revision: "demo-1", profile: "approved-cloud",
      expiresAt: Date.now() + 900000, allowed: available
    },
    evidenceSha256: Bun.SHA256.hash(await Bun.stdin.text(), "hex")
  }
  writeFileSync(join(dir, "public-audit.json"), JSON.stringify(settings, null, 2),
    { flag: "wx", mode: 0o600 })
'
```

This creates `~/.engine/public-audit.json` with a 15-minute expiration and refuses to overwrite existing settings. Stop if creation fails. Use a regular file and directory without symlinks. The lowercase SHA-256 digest binds the exact UTF-8 packet, including its final newline. Any change requires fresh review and approval.

## Preview the project decision

Read the saved metadata with an expected project and revision. The preview uses the system clock and receives no evidence packet.

```sh
bun --no-env-file src/scripts/audit-route.ts --preview-public public-demo demo-1
```

Check `project`, `revision`, both selections and `blocked`. The example returns the same pair with `unknown` capacity. Denied alternatives are normal. Exit 2 indicates a missing required selection. Invalid input exits 1.

- Project policy and availability must match on tool, account and model. An explicit `requested.director` or `requested.performance` model disables fallback for that role.
- Optional `capacity` entries contain `account`, `pool`, `observedAt` in Unix milliseconds and `remaining` as a percentage. Pools are `codex`, `claude`, `agy-gemini` and `agy-claude`. Fresh positive readings take priority. Fresh zero excludes that account and pool. Readings older than ten minutes are stale. Unknown and stale capacity remain eligible.
- Missing, mismatched, inactive, expired, disabled and local-only policies block selection. Restricted policies, named accounts and Claude hosted through Antigravity can appear in preview. The public runner excludes them.

## Explain a recommendation

Use `--explain` with the same project and expected revision for a local report. With no additional arguments, this option reads a project routing input on stdin, including the fixture clock `now`. It accepts no evidence. The compact preview without this option keeps its usual shape.

```sh
bun --no-env-file src/scripts/audit-route.ts --explain public-demo demo-1
```

Version 1 records the project, policy profile, revision, expiry and snapshot time (`asOf`). Times are Unix milliseconds. Each approved option lists its stage, tool, model, account, quota pool, last reading and selection status. The director also synthesizes the report. The two stages can share a quota pool. Count its remaining percentage once. Missing readings have null values. The `blocked` list explains model-level decisions.

| Outcome | What to do |
| --- | --- |
| `review` | Confirm the current signed-in accounts, policy and exact public evidence before running the CLI. |
| `preview-only` | The policy, named seat or delegated model requires an executor that can verify it. |
| `manual` | At least one required role lacks a selection. Keep working manually. The CLI exits 2. |

Reports are untrusted snapshots. Never use a saved report as approval or pass it to a provider. They include approved account labels and quota details, so keep them local. The input and report are each limited to 64 KiB. Invalid input or oversized output exits 1 without a report.

## Use Programa capacity

To use an exported snapshot, set `"capacitySource": "programa"` in the approval file and omit `capacity`. The saved-project commands read `~/.engine/programa-capacity.json` locally. The file contains just a `capacity` array with `current` seats. Missing or invalid exports stop the request. Refresh in Programa after switching accounts or when readings go stale. No account identity travels with an export. A change in the selected route during execution stops the handoff.

## Run only after approval

**This command sends the packet to providers and consumes usage.** Check the active accounts separately. Run it only for the approved example. The runner rejects recognized API key, endpoint and authentication overrides in the environment. Bun's `--no-env-file` skips dotenv files but still inherits exported variables.

```sh
packet | bun --no-env-file src/scripts/audit-route.ts --run-public public-demo demo-1
```

The runner requires `approved-cloud`, `current` accounts, matching project and revision, and nonblank evidence up to 64,000 bytes. It rechecks settings before each call. The director briefs the specialist, the specialist sends its diagnosis back, and the director returns a single report in JSON. Each call includes the packet. With performance off the director receives one call. A later failure cannot retract earlier sends. A successful report still needs verification against real measurements.

## Studio handoffs

The CLI reads an optional Programa file locally. These are the proposed service responsibilities.

- Darkroom OS and Darky own project permissions and task records. Mesinyer carries selected references, feedback and status. Programa and Ultron handle local approvals and usage display.
- Engine recommends eligible destinations. Fleet would enforce worker placement and verification. Each executor must enforce its own permissions. Direct CLI use and outbound network access need separate controls.
- Browsee supplies scoped browser evidence. Verify device-specific claims on hardware. Nulla supplies measurement constraints and Backbone retains approved decisions. Designers can review authorized previews without choosing a model.
