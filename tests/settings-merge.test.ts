// Unit tests for the individual merge strategies in src/lib/settings-merge.ts.
// Each test constructs minimal settings blobs, calls the strategy directly,
// and asserts on the result — no file I/O needed.

import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeSettings } from "../src/lib/compose-settings.ts";
import * as prompts from "../src/lib/prompts.ts";
import type { MergeAccounting, MergeOptions, StrategyContext } from "../src/lib/settings-merge.ts";
import {
  autoModeStrategy,
  DEPRECATED_COMMAND_PATTERNS,
  envStrategy,
  hooksStrategy,
  isStaleManagedHookCommand,
  mergeSettings,
  permissionRuleIsDeprecated,
  permissionsStrategy,
  pruneDeprecatedHooks,
  pruneStaleManagedHooks,
  RETIRED_PERMISSION_RULES,
  statusLineStrategy,
  userWinsScalarStrategy,
} from "../src/lib/settings-merge.ts";

function makeCtx(opts: MergeOptions = {}): StrategyContext {
  const accounting: MergeAccounting = {
    permissionsAdded: 0,
    permissionsDeclined: 0,
    permissionsAdoptedScalars: 0,
    permissionsPruned: 0,
    hooksAdded: 0,
    hooksDeclined: 0,
    hooksPruned: 0,
    hooksSuperseded: 0,
    envUserWins: 0,
    envAdoptedScalars: 0,
    envPruned: 0,
    defaultsUpdated: 0,
    scalarsAdopted: 0,
    retiredDefaultsPruned: 0,
    defaultsAdded: 0,
    statusLineReset: false,
  };
  return { opts, accounting };
}

// ---------------------------------------------------------------------------
// permissionsStrategy
// ---------------------------------------------------------------------------

describe("permissionsStrategy", () => {
  test("both undefined → keep:false", async () => {
    const ctx = makeCtx();
    const result = await permissionsStrategy("permissions", undefined, undefined, ctx);
    expect(result.keep).toBe(false);
  });

  test("empty user + non-empty team → all team allow rules present", async () => {
    const ctx = makeCtx();
    const team = { allow: ["Bash(*)", "Read"] };
    const result = await permissionsStrategy("permissions", team, {}, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.allow).toEqual(["Bash(*)", "Read"]);
    expect(ctx.accounting.permissionsAdded).toBe(0); // no user extras
  });

  test("user-only allow rules are preserved", async () => {
    const ctx = makeCtx();
    const team = { allow: ["Bash(*)"] };
    const user = { allow: ["Bash(*)", "Grep", "Edit"] };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    const allow = merged.allow as string[];
    expect(allow).toContain("Bash(*)");
    expect(allow).toContain("Grep");
    expect(allow).toContain("Edit");
    expect(ctx.accounting.permissionsAdded).toBe(2); // Grep and Edit are user-only
  });

  test("null permissions on both sides → keep:true (null coerces to empty object, not absent)", async () => {
    const ctx = makeCtx();
    // null coerces to {} — no arrays, no fields
    const result = await permissionsStrategy("permissions", null, null, ctx);
    // null is treated as present (not undefined), so keep:true with empty-ish object
    expect(result.keep).toBe(true);
  });

  test("user-only rules naming removed tools are pruned (MultiEdit)", async () => {
    const ctx = makeCtx();
    const team = { allow: ["Edit"], deny: ["Edit(~/.claude/settings.json)"] };
    // Simulates an install that synced before v12.2.6 removed the MultiEdit rules.
    const user = {
      allow: ["Edit", "MultiEdit(*)"],
      deny: [
        "Edit(~/.claude/settings.json)",
        "MultiEdit(~/.claude/settings.json)",
        "MultiEdit(~/.claude.json)",
      ],
    };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.allow).toEqual(["Edit"]);
    expect(merged.deny).toEqual(["Edit(~/.claude/settings.json)"]);
    expect(ctx.accounting.permissionsPruned).toBe(3);
    expect(ctx.accounting.permissionsAdded).toBe(0); // pruned extras don't count as added
  });

  test("deprecated rules present on BOTH sides (or team-only) are pruned too", async () => {
    const ctx = makeCtx();
    // Both-sides: an older team fragment that still ships the rule must not
    // resurrect it. Team-only deny exercises the alwaysAccept path.
    const team = { allow: ["Edit", "MultiEdit(*)"], deny: ["MultiEdit(~/.claude.json)"] };
    const user = { allow: ["Edit", "MultiEdit(*)"] };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.allow).toEqual(["Edit"]);
    expect(merged.deny).toEqual([]);
  });

  test("user array containing ONLY deprecated rules merges to [], not the raw array", async () => {
    const ctx = makeCtx();
    // Regression guard: the { ...t, ...u } spread must not carry the raw
    // deprecated array through when the post-prune union is empty.
    const user = { allow: ["MultiEdit(*)"] };
    const result = await permissionsStrategy("permissions", {}, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.allow).toEqual([]);
    expect(ctx.accounting.permissionsPruned).toBe(1);
  });

  test("additionalDirectories are paths, never pruned as rules", async () => {
    const ctx = makeCtx();
    const user = { additionalDirectories: ["MultiEdit(weird-dir)", "/srv/app"] };
    const result = await permissionsStrategy("permissions", {}, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.additionalDirectories).toEqual(["MultiEdit(weird-dir)", "/srv/app"]);
    expect(ctx.accounting.permissionsPruned).toBe(0);
  });

  test("permissionRuleIsDeprecated matches only real MultiEdit rules", () => {
    const cases: Array<[string, boolean]> = [
      ["MultiEdit(*)", true],
      ["MultiEdit(~/.claude/settings.json)", true],
      ["MultiEditor(*)", false],
      ["multiedit(*)", false],
      ["Edit", false],
      ["Bash(MultiEdit(*))", false],
    ];
    for (const [rule, expected] of cases) {
      expect(permissionRuleIsDeprecated(rule)).toBe(expected);
    }
  });

  test("permissionRuleIsDeprecated prunes only the exact shipped Write/Glob/NotebookEdit rules (v12.4.0)", () => {
    const cases: Array<[string, boolean]> = [
      // exact rules cc-settings shipped pre-12.4.0 → pruned
      ["Write(*)", true],
      ["Glob(*)", true],
      ["NotebookEdit(*)", true],
      ["Write(~/.ssh/*)", true],
      ["Write(~/.claude/settings.json)", true],
      ["Write(~/.claude.json)", true],
      // user-authored rules for the same tools → left alone (pruning a custom
      // deny without rewriting it to Edit(...) would silently drop protection)
      ["Write(~/secrets/*)", false],
      ["Glob(/etc/*)", false],
      ["NotebookEdit(~/notebooks/*)", false],
      // replacements → never pruned
      ["Edit(~/.ssh/*)", false],
      ["Read", false],
    ];
    for (const [rule, expected] of cases) {
      expect(permissionRuleIsDeprecated(rule)).toBe(expected);
    }
  });

  test("retired Tool(*) allow rules are pruned; deny and ask keep them", async () => {
    const ctx = makeCtx();
    const team = { allow: ["Read", "Edit", "Grep"] };
    const user = {
      allow: ["Read(*)", "Edit(*)", "Grep(*)", "Read", "Read(~/notes/*)"],
      deny: ["Edit(*)"],
      ask: ["Grep(*)"],
    };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.allow).toEqual(["Read", "Edit", "Grep", "Read(~/notes/*)"]);
    expect(merged.deny).toEqual(["Edit(*)"]);
    expect(merged.ask).toEqual(["Grep(*)"]);
    expect(ctx.accounting.permissionsPruned).toBe(3);
  });

  test("retired workflow deny rules are pruned; a user's own variant survives", async () => {
    const ctx = makeCtx();
    const team = { deny: ["Bash(sudo:*)"] };
    const user = {
      deny: [
        "Bash(sudo:*)",
        "Bash(git reset --hard:*)",
        "Bash(gh api * -X DELETE*)",
        "Bash(git push --force-with-lease:*)",
        "Bash(git reset --hard origin/main)",
      ],
    };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.deny).toEqual(["Bash(sudo:*)", "Bash(git reset --hard origin/main)"]);
    expect(ctx.accounting.permissionsPruned).toBe(3);
  });

  test("over-matching deny rules are pruned from an older install; the narrowed rules arrive", async () => {
    const ctx = makeCtx();
    const team = (await composeSettings(join(import.meta.dir, ".."))).permissions as Record<
      string,
      unknown
    >;
    const teamDeny = team.deny as string[];
    const teamAsk = team.ask as string[];
    const oldRules = [
      "Bash(curl * -o*)",
      "Bash(curl * -O*)",
      "Bash(rm -rf /*)",
      "Bash(rm -fr /*)",
      "Bash(git checkout -- *)",
    ];
    for (const rule of oldRules) expect(teamDeny).not.toContain(rule);
    for (const rule of [
      "Bash(rm -rf /usr*)",
      "Bash(rm -fr /Users)",
      "Bash(rm -rf /home)",
      "Bash(rm -rf /private)",
      "Bash(rm -rf /Users/)",
      "Bash(rm -fr /home/)",
      "Bash(rm -fr /private/)",
    ])
      expect(teamDeny).toContain(rule);
    expect(teamAsk).toContain("Bash(git checkout -- *)");
    expect(teamDeny).toContain("Bash(git checkout -- .:*)");

    const user = { deny: ["Bash(sudo:*)", ...oldRules] };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, string[]>;
    for (const rule of oldRules) expect(merged.deny).not.toContain(rule);
    for (const rule of ["Bash(rm -rf /usr*)", "Bash(rm -fr /Users)", "Bash(rm -rf /home)"])
      expect(merged.deny).toContain(rule);
    expect(ctx.accounting.permissionsPruned).toBe(oldRules.length);
  });

  test("with a baseline, a retired deny rule is pruned only when the previous install shipped it", async () => {
    const team = { deny: ["Bash(sudo:*)"] };
    const user = { deny: ["Bash(sudo:*)", "Bash(curl * -o*)", "Bash(rm -rf /*)"] };

    const own = makeCtx({ baselineSettings: { permissions: { deny: ["Bash(sudo:*)"] } } });
    const kept = await permissionsStrategy("permissions", team, user, own);
    if (!kept.keep) throw new Error("expected keep");
    expect((kept.value as Record<string, string[]>).deny).toEqual([
      "Bash(sudo:*)",
      "Bash(curl * -o*)",
      "Bash(rm -rf /*)",
    ]);
    expect(own.accounting.permissionsPruned).toBe(0);

    const shipped = makeCtx({
      baselineSettings: { permissions: { deny: ["Bash(sudo:*)", "Bash(curl * -o*)"] } },
    });
    const pruned = await permissionsStrategy("permissions", team, user, shipped);
    if (!pruned.keep) throw new Error("expected keep");
    expect((pruned.value as Record<string, string[]>).deny).toEqual([
      "Bash(sudo:*)",
      "Bash(rm -rf /*)",
    ]);
    expect(shipped.accounting.permissionsPruned).toBe(1);

    const legacy = makeCtx();
    const exact = await permissionsStrategy("permissions", team, user, legacy);
    if (!exact.keep) throw new Error("expected keep");
    expect((exact.value as Record<string, string[]>).deny).toEqual(["Bash(sudo:*)"]);
    expect(legacy.accounting.permissionsPruned).toBe(2);
  });

  test("a user's own ask or allow copy of an over-matching deny rule is kept", async () => {
    const ctx = makeCtx();
    const result = await permissionsStrategy(
      "permissions",
      { deny: ["Bash(sudo:*)"], ask: ["Bash(git checkout -- *)"] },
      {
        allow: ["Bash(curl * -o*)", "Bash(rm -rf /*)"],
        ask: ["Bash(curl * -O*)", "Bash(git checkout -- *)"],
      },
      ctx,
    );
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, string[]>;
    expect(merged.allow).toEqual(["Bash(curl * -o*)", "Bash(rm -rf /*)"]);
    expect(merged.ask).toEqual(["Bash(git checkout -- *)", "Bash(curl * -O*)"]);
    expect(ctx.accounting.permissionsPruned).toBe(0);
  });

  test("stale wildcard deny rules from older installs are pruned against the shipped config", async () => {
    const ctx = makeCtx();
    const team = (await composeSettings(join(import.meta.dir, ".."))).permissions as Record<
      string,
      unknown
    >;
    const teamDeny = team.deny as string[];
    expect(teamDeny.filter((r) => RETIRED_PERMISSION_RULES.has(r))).toEqual([]);
    const user = { deny: [...teamDeny, ...RETIRED_PERMISSION_RULES, "Bash(curl * --my-flag:*)"] };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const deny = (result.value as Record<string, unknown>).deny as string[];
    expect(deny).toEqual([...teamDeny, "Bash(curl * --my-flag:*)"]);
    expect(deny).toContain("Bash(rm -rf $HOME/*)");
  });

  test("a retired deny rule in the user's ask list is kept", async () => {
    const ctx = makeCtx();
    const result = await permissionsStrategy(
      "permissions",
      { deny: ["Bash(sudo:*)"] },
      { ask: ["Bash(git reset --hard:*)"] },
      ctx,
    );
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.ask).toEqual(["Bash(git reset --hard:*)"]);
    expect(ctx.accounting.permissionsPruned).toBe(0);
  });

  test("ask rules the team adds reach an existing install that has an older ask list", async () => {
    const ctx = makeCtx();
    const team = (await composeSettings(join(import.meta.dir, ".."))).permissions as Record<
      string,
      unknown
    >;
    const teamAsk = team.ask as string[];
    expect(teamAsk).toContain("Edit(**/.mcp.json)");
    const user = { ask: ["Bash(git branch -D:*)", "Bash(git stash drop:*)", "Bash(my-tool:*)"] };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).ask).toEqual([...teamAsk, "Bash(my-tool:*)"]);
  });

  test("overlapping allow with union semantics — no duplicates", async () => {
    const ctx = makeCtx();
    const team = { allow: ["Bash(*)", "Read"] };
    const user = { allow: ["Read", "Edit"] };
    const result = await permissionsStrategy("permissions", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const allow = (result.value as Record<string, unknown>).allow as string[];
    // Read appears in both; should appear once
    expect(allow.filter((r) => r === "Read").length).toBe(1);
    expect(allow).toContain("Bash(*)");
    expect(allow).toContain("Edit");
  });
});

// ---------------------------------------------------------------------------
// hooksStrategy — including DEPRECATED_COMMAND_PATTERNS prune logic
// ---------------------------------------------------------------------------

describe("hooksStrategy", () => {
  test("both undefined → keep:false", async () => {
    const ctx = makeCtx();
    const result = await hooksStrategy("hooks", undefined, undefined, ctx);
    expect(result.keep).toBe(false);
  });

  test("user-only hook group with deprecated command is pruned", async () => {
    const ctx = makeCtx();
    const deprecatedCmd = `${process.env.HOME}/.claude/scripts/post-edit.sh`;
    const team = {};
    const user = {
      PostToolUse: [{ hooks: [{ type: "command", command: deprecatedCmd }] }],
    };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    // The deprecated hook group should be pruned — empty or absent event
    const postToolUse = merged.PostToolUse as unknown[];
    expect(postToolUse.length).toBe(0);
    expect(ctx.accounting.hooksPruned).toBe(1);
  });

  test("user-only hook group with valid command is preserved", async () => {
    const ctx = makeCtx();
    const validCmd = `bun "$HOME/.claude/src/hooks/my-hook.ts"`;
    const team = {};
    const user = {
      PreToolUse: [{ hooks: [{ type: "command", command: validCmd }] }],
    };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    const preToolUse = merged.PreToolUse as unknown[];
    expect(preToolUse.length).toBe(1);
    expect(ctx.accounting.hooksPruned).toBe(0);
    expect(ctx.accounting.hooksAdded).toBe(1);
  });

  test("user copy of a team group with reordered keys is not duplicated", async () => {
    const ctx = makeCtx();
    const team = {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `bun "$HOME/.claude/src/scripts/x.ts"`,
              async: true,
              timeout: 3,
            },
          ],
        },
      ],
    };
    // Same group as Claude Code re-serializes it: trailing fields reordered.
    const user = {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `bun "$HOME/.claude/src/scripts/x.ts"`,
              timeout: 3,
              async: true,
            },
          ],
        },
      ],
    };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const groups = (result.value as Record<string, unknown>).UserPromptSubmit as unknown[];
    expect(groups.length).toBe(1);
    expect(ctx.accounting.hooksAdded).toBe(0);
  });

  test("duplicate user groups collapse to one (heals prior duplication)", async () => {
    const ctx = makeCtx();
    const group = {
      hooks: [
        {
          type: "command",
          command: `bun "$HOME/.claude/src/scripts/x.ts"`,
          timeout: 3,
          async: true,
        },
      ],
    };
    const team = {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `bun "$HOME/.claude/src/scripts/x.ts"`,
              async: true,
              timeout: 3,
            },
          ],
        },
      ],
    };
    // An install that already accumulated 7 copies via the old key-order bug.
    const user = { UserPromptSubmit: [group, group, group, group, group, group, group] };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const groups = (result.value as Record<string, unknown>).UserPromptSubmit as unknown[];
    expect(groups.length).toBe(1);
    expect(ctx.accounting.hooksAdded).toBe(0);
  });

  test("stale variant of a team-managed group is superseded by the team copy", async () => {
    const ctx = makeCtx();
    const team = {
      PreToolUse: [
        {
          matcher: "Bash",
          if: "Bash(git commit*)",
          hooks: [
            {
              type: "command",
              command: `bun "$HOME/.claude/src/scripts/check-docs-before-install.ts"`,
            },
          ],
        },
      ],
    };
    // Old team shape (no `if` filter) lingering from a previous install.
    const user = {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `bun "$HOME/.claude/src/scripts/check-docs-before-install.ts"`,
            },
          ],
        },
      ],
    };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const groups = (result.value as Record<string, unknown>).PreToolUse as Array<
      Record<string, unknown>
    >;
    expect(groups.length).toBe(1);
    expect(groups[0]?.if).toBe("Bash(git commit*)");
    expect(ctx.accounting.hooksSuperseded).toBe(1);
    expect(ctx.accounting.hooksAdded).toBe(0);
  });

  test("older managed command shapes are superseded by the --config form", async () => {
    const hook = (command: string) => ({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] }],
    });
    const team = hook(
      `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/model-switch-guard.ts"`,
    );
    for (const older of [
      `bun "$HOME/.claude/src/hooks/model-switch-guard.ts"`,
      `bun --no-env-file "$HOME/.claude/src/hooks/model-switch-guard.ts"`,
    ]) {
      const ctx = makeCtx();
      const result = await hooksStrategy("hooks", team, hook(older), ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      const groups = (result.value as Record<string, unknown>).PreToolUse as unknown[];
      expect(groups).toEqual(team.PreToolUse);
      expect(ctx.accounting.hooksSuperseded).toBe(1);
    }
  });

  test("a user's own managed-shaped hook is not superseded by a different team hook", async () => {
    const ctx = makeCtx();
    const hook = (command: string) => ({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] }],
    });
    const team = hook(
      `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/safety-net.ts"`,
    );
    const user = hook(`bun --no-env-file "$HOME/.claude/src/hooks/mine.ts"`);
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const groups = (result.value as Record<string, unknown>).PreToolUse as unknown[];
    expect(groups).toHaveLength(2);
    expect(ctx.accounting.hooksSuperseded).toBe(0);
  });

  test("user group wiring their own (non-managed) script is never superseded", async () => {
    const ctx = makeCtx();
    const team = {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `bun "$HOME/.claude/src/hooks/safety-net.ts"` }],
        },
      ],
    };
    const user = {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `bun "$HOME/my-scripts/audit.ts"` }],
        },
      ],
    };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const groups = (result.value as Record<string, unknown>).PreToolUse as unknown[];
    expect(groups.length).toBe(2);
    expect(ctx.accounting.hooksSuperseded).toBe(0);
    expect(ctx.accounting.hooksAdded).toBe(1);
  });

  test("team hook groups survive (they're not user-only)", async () => {
    const ctx = makeCtx();
    const team = {
      SessionStart: [
        { hooks: [{ type: "command", command: `bun "$HOME/.claude/src/hooks/start.ts"` }] },
      ],
    };
    const user = {};
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    const sessionStart = merged.SessionStart as unknown[];
    expect(sessionStart.length).toBe(1);
  });

  test("removed managed hook in a shared group is pruned without duplicating the surviving team hook", async () => {
    const ctx = makeCtx();
    const askGate = {
      type: "command",
      command: `bun "$HOME/.claude/src/hooks/ask-gate.ts"`,
    };
    const judge = {
      type: "command",
      command: `bun "$HOME/.claude/src/hooks/parallelmax-judge.ts"`,
      timeout: 10,
    };
    // Team now ships only ask-gate on Stop; the user still carries the old
    // pre-v11.5.1 group that bundled ask-gate + the removed judge.
    const team = { Stop: [{ hooks: [askGate] }] };
    const user = { Stop: [{ hooks: [askGate, judge] }] };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    const stop = merged.Stop as Array<{ hooks: unknown[] }>;
    // Exactly one group with one hook (ask-gate): judge gone, no duplicate.
    expect(stop.length).toBe(1);
    expect(stop[0]?.hooks.length).toBe(1);
    expect(JSON.stringify(stop)).not.toContain("parallelmax-judge");
    expect(ctx.accounting.hooksPruned).toBe(1);
  });

  test("user-extra PostToolUse group with only parallelmax-nudge/review-queue-nudge is dropped while team tool-cadence survives", async () => {
    const ctx = makeCtx();
    const toolCadence = {
      type: "command",
      command: `bun "$HOME/.claude/src/hooks/tool-cadence.ts"`,
    };
    const nudgeGroup = {
      hooks: [
        {
          type: "command",
          command: `bun "$HOME/.claude/src/hooks/parallelmax-nudge.ts"`,
        },
        {
          type: "command",
          command: `bun "$HOME/.claude/src/hooks/review-queue-nudge.ts"`,
        },
      ],
    };
    // Team ships only tool-cadence; user still carries the old nudge group.
    const team = { PostToolUse: [{ hooks: [toolCadence] }] };
    const user = { PostToolUse: [nudgeGroup] };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    const postToolUse = merged.PostToolUse as Array<{ hooks: unknown[] }>;
    // Only the team's tool-cadence group remains.
    expect(postToolUse.length).toBe(1);
    expect(JSON.stringify(postToolUse)).not.toContain("parallelmax-nudge");
    expect(JSON.stringify(postToolUse)).not.toContain("review-queue-nudge");
    expect(JSON.stringify(postToolUse)).toContain("tool-cadence");
    expect(ctx.accounting.hooksPruned).toBe(1); // the whole nudge group is dropped (one prune event)
  });

  test("duplicate accumulated copies of the same deprecated group all disappear", async () => {
    const ctx = makeCtx();
    const toolCadence = {
      type: "command",
      command: `bun "$HOME/.claude/src/hooks/tool-cadence.ts"`,
    };
    const nudgeGroup = {
      hooks: [
        {
          type: "command",
          command: `bun "$HOME/.claude/src/hooks/parallelmax-nudge.ts"`,
        },
      ],
    };
    // User has accumulated two copies of the nudge group (multiple upgrades that
    // never pruned it). Team ships only tool-cadence.
    const team = { PostToolUse: [{ hooks: [toolCadence] }] };
    const user = { PostToolUse: [nudgeGroup, nudgeGroup] };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    const postToolUse = merged.PostToolUse as Array<{ hooks: unknown[] }>;
    // Both duplicates dropped; only team's group survives.
    expect(postToolUse.length).toBe(1);
    expect(JSON.stringify(postToolUse)).not.toContain("parallelmax-nudge");
    // uniqueByKey collapses the duplicates before pruning, so the prune
    // accounting sees the group once.
    expect(ctx.accounting.hooksPruned).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// hooksStrategy + pruneStaleManagedHooks/isStaleManagedHookCommand —
// source-tree existence check (the sonor → sondeo → farolero rename bug:
// each rename left the PREVIOUS name's hook entry in settings.json as an
// "unrecognized" user extra, pointing at a .ts file the source tree no
// longer ships — "Module not found" on every git commit until pruned).
// ---------------------------------------------------------------------------

describe("hooksStrategy — stale managed-hook pruning (source-tree existence check)", () => {
  async function makeSourceTree(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
    const dir = await mkdtemp(join(tmpdir(), "cc-settings-merge-source-"));
    await mkdir(join(dir, "src", "hooks"), { recursive: true });
    await mkdir(join(dir, "src", "scripts"), { recursive: true });
    // Only the CURRENT names ship in this source tree — the renamed-away
    // hook referenced by the "stale" tests below is deliberately absent.
    await writeFile(join(dir, "src", "hooks", "model-switch-guard.ts"), "// current hook\n");
    await writeFile(
      join(dir, "src", "scripts", "check-docs-before-install.ts"),
      "// still shipped\n",
    );
    return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
  }

  test("(a) a managed-hook command whose target file is absent from source is pruned", async () => {
    const { dir, cleanup } = await makeSourceTree();
    try {
      const ctx = makeCtx({ sourceDir: dir });
      const staleCmd = `bun "$HOME/.claude/src/hooks/pre-commit-sondeo.ts"`;
      const team = {};
      const user = { PreToolUse: [{ hooks: [{ type: "command", command: staleCmd }] }] };
      const result = await hooksStrategy("hooks", team, user, ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      const preToolUse = (result.value as Record<string, unknown>).PreToolUse as unknown[];
      expect(preToolUse.length).toBe(0);
      expect(ctx.accounting.hooksPruned).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("(a) a managed-hook command whose target file DOES exist in source is preserved", async () => {
    const { dir, cleanup } = await makeSourceTree();
    try {
      const ctx = makeCtx({ sourceDir: dir });
      const liveCmd = `bun "$HOME/.claude/src/hooks/model-switch-guard.ts"`;
      const team = {};
      const user = { PreToolUse: [{ hooks: [{ type: "command", command: liveCmd }] }] };
      const result = await hooksStrategy("hooks", team, user, ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      const preToolUse = (result.value as Record<string, unknown>).PreToolUse as unknown[];
      expect(preToolUse.length).toBe(1);
      expect(ctx.accounting.hooksPruned).toBe(0);
    } finally {
      await cleanup();
    }
  });

  test("(b) real-world case: a stale renamed hook sharing a group with check-docs-before-install is pruned, and the docs-only leftover is dropped as superseded — no duplicate group survives", async () => {
    const { dir, cleanup } = await makeSourceTree();
    try {
      const ctx = makeCtx({ sourceDir: dir });
      const docsCmd = `bun "$HOME/.claude/src/scripts/check-docs-before-install.ts"`;
      // Team's current group (this install): docs check + the current hook name.
      const team = {
        PreToolUse: [
          {
            matcher: "Bash",
            if: "Bash(git commit*)",
            hooks: [
              { type: "command", command: docsCmd },
              { type: "command", command: `bun "$HOME/.claude/src/hooks/model-switch-guard.ts"` },
            ],
          },
        ],
      };
      // User's installed settings still carry the OLD group from before the
      // last rename: same matcher/if, but the second hook is the stale name —
      // a different canonicalKey from team's group, so it survives the union
      // as a "user extra" unless pruned.
      const user = {
        PreToolUse: [
          {
            matcher: "Bash",
            if: "Bash(git commit*)",
            hooks: [
              { type: "command", command: docsCmd },
              { type: "command", command: `bun "$HOME/.claude/src/hooks/pre-commit-sondeo.ts"` },
            ],
          },
        ],
      };
      const result = await hooksStrategy("hooks", team, user, ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      const groups = (result.value as Record<string, unknown>).PreToolUse as Array<
        Record<string, unknown>
      >;
      // Exactly the team's one group survives — the stale group is pruned down
      // to [docs check] alone, which duplicates what team already ships for this
      // event, so it is dropped entirely (superseded) rather than kept as a
      // second, redundant `git commit*` group.
      expect(groups.length).toBe(1);
      expect(JSON.stringify(groups)).not.toContain("pre-commit-sondeo");
      expect(JSON.stringify(groups)).toContain("model-switch-guard");
      expect(ctx.accounting.hooksPruned).toBe(1);
      expect(ctx.accounting.hooksSuperseded).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("(c) a custom hook NOT under ~/.claude/src (raw shell command) is preserved regardless of sourceDir", async () => {
    const { dir, cleanup } = await makeSourceTree();
    try {
      const ctx = makeCtx({ sourceDir: dir });
      const team = {};
      const user = {
        PreToolUse: [{ hooks: [{ type: "command", command: "echo custom-guard" }] }],
      };
      const result = await hooksStrategy("hooks", team, user, ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      const preToolUse = (result.value as Record<string, unknown>).PreToolUse as unknown[];
      expect(preToolUse.length).toBe(1);
      expect(ctx.accounting.hooksPruned).toBe(0);
    } finally {
      await cleanup();
    }
  });

  test("(c) a custom hook script elsewhere on disk (~/bin) is preserved regardless of sourceDir", async () => {
    const { dir, cleanup } = await makeSourceTree();
    try {
      const ctx = makeCtx({ sourceDir: dir });
      const team = {};
      const user = {
        PreToolUse: [
          { hooks: [{ type: "command", command: `bun "$HOME/bin/my-custom-audit.ts"` }] },
        ],
      };
      const result = await hooksStrategy("hooks", team, user, ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      const preToolUse = (result.value as Record<string, unknown>).PreToolUse as unknown[];
      expect(preToolUse.length).toBe(1);
      expect(ctx.accounting.hooksPruned).toBe(0);
    } finally {
      await cleanup();
    }
  });

  test("no sourceDir supplied: a managed-hook command pointing at a nonexistent file is NOT pruned (fails open)", async () => {
    const ctx = makeCtx(); // no sourceDir
    const staleCmd = `bun "$HOME/.claude/src/hooks/pre-commit-sondeo.ts"`;
    const team = {};
    const user = { PreToolUse: [{ hooks: [{ type: "command", command: staleCmd }] }] };
    const result = await hooksStrategy("hooks", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const preToolUse = (result.value as Record<string, unknown>).PreToolUse as unknown[];
    expect(preToolUse.length).toBe(1);
    expect(ctx.accounting.hooksPruned).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// isStaleManagedHookCommand / pruneStaleManagedHooks helpers
// ---------------------------------------------------------------------------

describe("isStaleManagedHookCommand", () => {
  test("undefined sourceDir → never stale (fails open)", () => {
    expect(isStaleManagedHookCommand(`bun "$HOME/.claude/src/hooks/anything.ts"`, undefined)).toBe(
      false,
    );
  });

  test("non-managed command → never stale, regardless of sourceDir", () => {
    expect(isStaleManagedHookCommand("echo hi", "/nonexistent/source")).toBe(false);
    expect(isStaleManagedHookCommand(`bun "$HOME/bin/custom.ts"`, "/nonexistent/source")).toBe(
      false,
    );
  });
});

describe("pruneStaleManagedHooks", () => {
  test("undefined sourceDir → group returned unchanged (same reference)", () => {
    const group = {
      hooks: [{ type: "command", command: `bun "$HOME/.claude/src/hooks/anything.ts"` }],
    };
    expect(pruneStaleManagedHooks(group, undefined)).toBe(group);
  });

  test("non-object group → returned unchanged", () => {
    expect(pruneStaleManagedHooks(null, "/tmp/whatever")).toBeNull();
    expect(pruneStaleManagedHooks(42, "/tmp/whatever")).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// pruneDeprecatedHooks helper
// ---------------------------------------------------------------------------

describe("pruneDeprecatedHooks", () => {
  test("group with only deprecated hooks → null", () => {
    const deprecatedCmd = `/home/user/.claude/scripts/post-edit.sh`;
    const group = { hooks: [{ type: "command", command: deprecatedCmd }] };
    expect(pruneDeprecatedHooks(group)).toBeNull();
  });

  test("group with no deprecated hooks → same reference", () => {
    const group = { hooks: [{ type: "command", command: `bun "$HOME/.claude/src/hooks/ok.ts"` }] };
    expect(pruneDeprecatedHooks(group)).toBe(group); // same reference
  });

  test("DEPRECATED_COMMAND_PATTERNS matches .sh scripts in .claude/scripts/", () => {
    const badCmd = `/Users/alice/.claude/scripts/post-edit.sh`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });

  test("DEPRECATED_COMMAND_PATTERNS matches the removed parallelmax-judge hook", () => {
    const badCmd = `bun "$HOME/.claude/src/hooks/parallelmax-judge.ts"`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });

  // v13.0.0: `handoff.ts create` gained --from-hook. Without a deprecation
  // entry the union merge keeps BOTH invocations on an upgrade and fires them
  // both — and the flagless one writes a handoff with no session provenance,
  // which PostCompact cannot then match. Observed on a real install before
  // this pattern existed.
  test("DEPRECATED_COMMAND_PATTERNS matches the pre-13.0.0 flagless handoff hook", () => {
    const badCmd = `bun "$HOME/.claude/src/scripts/handoff.ts" create`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });

  test("DEPRECATED_COMMAND_PATTERNS leaves the --from-hook and manual handoff forms alone", () => {
    for (const ok of [
      `bun "$HOME/.claude/src/scripts/handoff.ts" create --from-hook`,
      `bun "$HOME/.claude/src/scripts/handoff.ts" create --summary "did stuff"`,
      `bun "$HOME/.claude/src/scripts/handoff.ts" resume`,
    ]) {
      expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(ok))).toBe(false);
    }
  });

  test("DEPRECATED_COMMAND_PATTERNS matches the removed proof-gate, session-title and cwd-changed hooks", () => {
    for (const bad of [
      `bun "$HOME/.claude/src/scripts/pre-commit-tsc.ts"`,
      `bun "$HOME/.claude/src/hooks/pre-commit-farolero.ts"`,
      `bun "$HOME/.claude/src/hooks/pre-pr-proof.ts"`,
      `bun "$HOME/.claude/src/hooks/pre-push-proof.ts"`,
      `bun "$HOME/.claude/src/scripts/session-title.ts"`,
      `bun "$HOME/.claude/src/scripts/cwd-changed.ts"`,
    ]) {
      expect(
        DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(bad)),
        bad,
      ).toBe(true);
    }
  });

  test("DEPRECATED_COMMAND_PATTERNS leaves a repo's own hook with a removed hook's name alone", () => {
    for (const ok of [
      "bun /repo/tools/pre-commit-tsc.ts",
      'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/pre-push-proof.ts"',
      "node scripts/session-title.ts",
    ]) {
      expect(
        DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(ok)),
        ok,
      ).toBe(false);
    }
  });

  test("DEPRECATED_COMMAND_PATTERNS matches the per-script entries the dispatcher replaced", () => {
    const prefix = `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src`;
    for (const rel of [
      "hooks/delegation-detector",
      "hooks/quota-steer",
      "hooks/escalate-model",
      "hooks/safety-net",
      "hooks/pre-edit-validate",
      "hooks/freeze-guard",
      "hooks/knowledge-hint",
      "hooks/tool-cadence",
      "hooks/promote-memory",
      "hooks/escalate-acted",
      "scripts/post-edit",
    ]) {
      const bad = `${prefix}/${rel}.ts"`;
      expect(
        DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(bad)),
        bad,
      ).toBe(true);
    }
  });

  test("DEPRECATED_COMMAND_PATTERNS leaves the dispatcher and the entries that stay separate alone", () => {
    const prefix = `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src`;
    for (const ok of [
      `${prefix}/hooks/dispatch.ts" UserPromptSubmit`,
      `${prefix}/hooks/dispatch.ts" PreToolUse`,
      `${prefix}/hooks/dispatch.ts" PostToolUse`,
      `${prefix}/scripts/post-edit-tsc.ts"`,
      `${prefix}/scripts/check-docs-before-install.ts"`,
      `${prefix}/scripts/log-bash.ts"`,
      `${prefix}/hooks/model-switch-guard.ts"`,
      `bun "/opt/mine/hooks/safety-net.ts"`,
    ]) {
      expect(
        DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(ok)),
        ok,
      ).toBe(false);
    }
  });

  test("DEPRECATED_COMMAND_PATTERNS matches parallelmax-nudge.ts (merged into tool-cadence.ts)", () => {
    const badCmd = `bun "$HOME/.claude/src/hooks/parallelmax-nudge.ts"`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });

  test("DEPRECATED_COMMAND_PATTERNS matches review-queue-nudge.ts (merged into tool-cadence.ts)", () => {
    const badCmd = `bun "$HOME/.claude/src/hooks/review-queue-nudge.ts"`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });

  test("DEPRECATED_COMMAND_PATTERNS matches track-tldr.ts (dead telemetry removed v11.17.0)", () => {
    const badCmd = `bun "$HOME/.claude/src/hooks/track-tldr.ts"`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });

  test("DEPRECATED_COMMAND_PATTERNS matches tldr-stats.ts (dead telemetry removed v11.17.0)", () => {
    const badCmd = `bun "$HOME/.claude/src/hooks/tldr-stats.ts"`;
    expect(DEPRECATED_COMMAND_PATTERNS.some((re) => re.test(badCmd))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// statusLineStrategy
// ---------------------------------------------------------------------------

describe("statusLineStrategy", () => {
  test("both undefined → keep:false", async () => {
    const ctx = makeCtx();
    const result = await statusLineStrategy("statusLine", undefined, undefined, ctx);
    expect(result.keep).toBe(false);
  });

  test("user has non-deprecated command → user wins", async () => {
    const ctx = makeCtx();
    const team = { command: `bun "$HOME/.claude/src/hooks/status-line.ts"` };
    const user = { command: `bun "$HOME/.claude/src/hooks/my-status.ts"` };
    const result = await statusLineStrategy("statusLine", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual(user);
    expect(ctx.accounting.statusLineReset).toBe(false);
  });

  test("user command points at deprecated .sh script → reset to team", async () => {
    const ctx = makeCtx();
    const team = { command: `bun "$HOME/.claude/src/hooks/status-line.ts"` };
    const user = { command: `/Users/alice/.claude/scripts/status-line.sh` };
    const result = await statusLineStrategy("statusLine", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual(team);
    expect(ctx.accounting.statusLineReset).toBe(true);
  });

  test("older shipped statusline shapes take the --config form, keeping other user fields", async () => {
    const script = `"$HOME/.claude/src/hooks/statusline.ts"`;
    const team = {
      command: `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" ${script}`,
      refreshInterval: 30,
    };
    for (const older of [`bun ${script}`, `bun --no-env-file ${script}`]) {
      const ctx = makeCtx();
      const user = { command: older, refreshInterval: 5 };
      const result = await statusLineStrategy("statusLine", team, user, ctx);
      expect(result.keep).toBe(true);
      if (!result.keep) return;
      expect(result.value).toEqual({ command: team.command, refreshInterval: 5 });
    }
  });

  test("user command deprecated and no team value → keep:false", async () => {
    const ctx = makeCtx();
    const user = { command: `/Users/alice/.claude/scripts/status-line.sh` };
    const result = await statusLineStrategy("statusLine", undefined, user, ctx);
    expect(result.keep).toBe(false);
    expect(ctx.accounting.statusLineReset).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// envStrategy
// ---------------------------------------------------------------------------

describe("envStrategy", () => {
  test("both undefined → keep:false", async () => {
    const ctx = makeCtx();
    const result = await envStrategy("env", undefined, undefined, ctx);
    expect(result.keep).toBe(false);
  });

  test("user env value differs from team → user wins (non-interactive)", async () => {
    const ctx = makeCtx();
    const team = { CLAUDE_CODE_EFFORT_LEVEL: "xhigh", DEBUG: "0" };
    const user = { CLAUDE_CODE_EFFORT_LEVEL: "max" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
    expect(merged.DEBUG).toBe("0"); // team key, no conflict
    expect(ctx.accounting.envUserWins).toBe(1);
  });

  test("user-only env key is preserved", async () => {
    const ctx = makeCtx();
    const team = { SHARED: "1" };
    const user = { MY_CUSTOM: "hello" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect(merged.MY_CUSTOM).toBe("hello");
    expect(merged.SHARED).toBe("1");
    expect(ctx.accounting.envUserWins).toBe(0); // no conflict — user key is unique
  });

  test("retired env key is pruned from an existing install (DEPRECATED_ENV_KEYS)", async () => {
    const ctx = makeCtx();
    // Simulates an install that synced while v12.6.0 still pinned the depth.
    const team = { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" };
    const user = {
      CLAUDE_CODE_SUBAGENT_MODEL: "sonnet",
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2",
    };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH" in merged).toBe(false);
    expect(merged.CLAUDE_CODE_SUBAGENT_MODEL).toBe("sonnet"); // untouched
    expect(ctx.accounting.envPruned).toBe(1);
  });

  test("a retired key the team config still ships is NOT pruned", async () => {
    const ctx = makeCtx();
    // Re-adding a retired key to config/ must be enough to revive it, without
    // also editing DEPRECATED_ENV_KEYS — otherwise the two lists silently fight.
    const team = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "4" };
    const user = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    // Present, and the normal user-wins conflict rule still applies to it.
    expect(merged.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("2");
    expect(ctx.accounting.envPruned).toBe(0);
  });

  test("prune leaves an untouched install alone (no false positives)", async () => {
    const ctx = makeCtx();
    const team = { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" };
    const user = { MY_CUSTOM: "hello" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(ctx.accounting.envPruned).toBe(0);
  });

  // --- three-way baseline prune (opts.baselineEnv) -------------------------
  // The data-driven successor to DEPRECATED_ENV_KEYS: a key the previous
  // install's baseline wrote, the new team config dropped, and the user never
  // changed is pruned; a user-changed value survives as a user edit.

  test("baseline key dropped by team, value unchanged → pruned", async () => {
    const ctx = makeCtx({
      baselineSettings: { env: { ENABLE_PROMPT_CACHING_1H_FAKE: "1", KEPT: "x" } },
    });
    const team = { KEPT: "x" };
    const user = { ENABLE_PROMPT_CACHING_1H_FAKE: "1", KEPT: "x" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    const merged = result.value as Record<string, unknown>;
    expect("ENABLE_PROMPT_CACHING_1H_FAKE" in merged).toBe(false);
    expect(merged.KEPT).toBe("x");
    expect(ctx.accounting.envPruned).toBe(1);
  });

  test("baseline key dropped by team, user CHANGED the value → kept as a user edit", async () => {
    const ctx = makeCtx({ baselineSettings: { env: { RETIRED: "1" } } });
    const team = {};
    const user = { RETIRED: "0" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).RETIRED).toBe("0");
    expect(ctx.accounting.envPruned).toBe(0);
  });

  test("baseline key the team config still ships is NOT pruned", async () => {
    const ctx = makeCtx({ baselineSettings: { env: { SHIPPED: "1" } } });
    const team = { SHIPPED: "1" };
    const user = { SHIPPED: "1" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).SHIPPED).toBe("1");
    expect(ctx.accounting.envPruned).toBe(0);
  });

  test("user-only key absent from the baseline is untouched", async () => {
    const ctx = makeCtx({ baselineSettings: { env: { RETIRED: "1" } } });
    const team = {};
    const user = { MY_CUSTOM: "hello" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).MY_CUSTOM).toBe("hello");
    expect(ctx.accounting.envPruned).toBe(0);
  });

  test("no baselineEnv → registry-only behavior (pre-baseline installs fail open)", async () => {
    const ctx = makeCtx();
    const team = {};
    const user = { RETIRED: "1" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).RETIRED).toBe("1");
    expect(ctx.accounting.envPruned).toBe(0);
  });

  test("env conflict where the user value is still the old shipped default → team adopted", async () => {
    // We changed our own default (e.g. effort medium → high). The user never
    // touched it, so the value moves; user-wins must not freeze OUR default.
    const ctx = makeCtx({ baselineSettings: { env: { LEVEL: "medium" } } });
    const team = { LEVEL: "high" };
    const user = { LEVEL: "medium" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).LEVEL).toBe("high");
    expect(ctx.accounting.defaultsUpdated).toBe(1);
    expect(ctx.accounting.envUserWins).toBe(0);
  });

  test("env conflict where the user changed the value since the baseline → user still wins", async () => {
    const ctx = makeCtx({ baselineSettings: { env: { LEVEL: "medium" } } });
    const team = { LEVEL: "high" };
    const user = { LEVEL: "max" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).LEVEL).toBe("max");
    expect(ctx.accounting.envUserWins).toBe(1);
    expect(ctx.accounting.defaultsUpdated).toBe(0);
  });

  test("registry and baseline both matching one key count a single prune", async () => {
    const ctx = makeCtx({ baselineSettings: { env: { ENABLE_PROMPT_CACHING_1H: "1" } } });
    const team = {};
    const user = { ENABLE_PROMPT_CACHING_1H: "1" };
    const result = await envStrategy("env", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect("ENABLE_PROMPT_CACHING_1H" in (result.value as Record<string, unknown>)).toBe(false);
    expect(ctx.accounting.envPruned).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// userWinsScalarStrategy
// ---------------------------------------------------------------------------

describe("userWinsScalarStrategy", () => {
  test("both undefined → keep:false", async () => {
    const ctx = makeCtx();
    const result = await userWinsScalarStrategy("model", undefined, undefined, ctx);
    expect(result.keep).toBe(false);
  });

  test("user value wins over team for scalar key (non-interactive)", async () => {
    const ctx = makeCtx();
    const result = await userWinsScalarStrategy("model", "light", "dark", ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toBe("dark"); // user wins
    expect(ctx.accounting.scalarsAdopted).toBe(0);
  });

  test("team-only scalar passes through when user is undefined", async () => {
    const ctx = makeCtx();
    const result = await userWinsScalarStrategy("model", "xhigh", undefined, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toBe("xhigh");
  });

  test("user-only scalar passes through when team is undefined", async () => {
    const ctx = makeCtx();
    const result = await userWinsScalarStrategy("model", undefined, "custom-value", ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toBe("custom-value");
  });

  test("identical scalar values → user value returned, no accounting", async () => {
    const ctx = makeCtx();
    const result = await userWinsScalarStrategy("model", "dark", "dark", ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toBe("dark");
    expect(ctx.accounting.scalarsAdopted).toBe(0);
  });

  // Deep-merge: a team-only nested sub-key (a new config default from a sync)
  // must land inside a block the user already has, instead of being shadowed by
  // the user's whole block. This is the attribution.sessionUrl (v11.27.0) bug.
  test("team-only nested sub-key lands while user sub-keys are preserved", async () => {
    const ctx = makeCtx();
    const team = { commit: "", pr: "", sessionUrl: false };
    const user = { commit: "", pr: "" };
    const result = await userWinsScalarStrategy("attribution", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual({ commit: "", pr: "", sessionUrl: false });
    expect(ctx.accounting.defaultsAdded).toBe(1);
  });

  test("user-customized nested sub-key wins over team on conflict", async () => {
    const ctx = makeCtx();
    const team = { commit: "", pr: "", sessionUrl: false };
    const user = { commit: "Custom trailer", pr: "", sessionUrl: true };
    const result = await userWinsScalarStrategy("attribution", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    // user's commit + sessionUrl win; no team-only keys to add
    expect(result.value).toEqual({ commit: "Custom trailer", pr: "", sessionUrl: true });
    expect(ctx.accounting.defaultsAdded).toBe(0);
  });

  // enabledPlugins/extraKnownMarketplaces have no dedicated strategy, so they
  // fall to this default: a user's own plugin/marketplace entries survive and
  // cc-settings' own (fast-jev-compaction, compaction-trigger) land alongside
  // them, exactly like the attribution.sessionUrl case above.
  test("team-added plugin entries land into a user's existing enabledPlugins block", async () => {
    const ctx = makeCtx();
    const team = {
      "fast-jev-compaction@fast-jev-compaction": true,
      "compaction-trigger@cc-settings": true,
    };
    const user = { "my-own-plugin@my-marketplace": true };
    const result = await userWinsScalarStrategy("enabledPlugins", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual({
      "my-own-plugin@my-marketplace": true,
      "fast-jev-compaction@fast-jev-compaction": true,
      "compaction-trigger@cc-settings": true,
    });
    expect(ctx.accounting.defaultsAdded).toBe(2);
  });

  test("team-added marketplace entries land into a user's existing extraKnownMarketplaces block", async () => {
    const ctx = makeCtx();
    const team = {
      "fast-jev-compaction": {
        source: { source: "github", repo: "tamaratran/fast-jev-compaction" },
      },
      "cc-settings": { source: { source: "github", repo: "darkroomengineering/cc-settings" } },
    };
    const user = {
      "my-marketplace": { source: { source: "github", repo: "me/my-marketplace" } },
    };
    const result = await userWinsScalarStrategy("extraKnownMarketplaces", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual({ ...user, ...team });
    expect(ctx.accounting.defaultsAdded).toBe(2);
  });

  test("a changed marketplace sha replaces the old one when the user's value is the prior team default", async () => {
    const oldEntry = {
      source: { source: "github", repo: "darkroomengineering/cc-settings", sha: "a".repeat(40) },
    };
    const newEntry = {
      source: { source: "github", repo: "darkroomengineering/cc-settings", sha: "b".repeat(40) },
    };
    const ctx = makeCtx({
      baselineSettings: { extraKnownMarketplaces: { "cc-settings": oldEntry } },
    });
    const result = await userWinsScalarStrategy(
      "extraKnownMarketplaces",
      { "cc-settings": newEntry },
      { "cc-settings": oldEntry },
      ctx,
    );
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual({ "cc-settings": newEntry });
  });

  test("nested objects recurse (defaults land at depth > 1)", async () => {
    const ctx = makeCtx();
    const team = { enabled: true, network: { allowAppleEvents: false, proxy: "team" } };
    const user = { enabled: true, network: { proxy: "user" } };
    const result = await userWinsScalarStrategy("sandbox", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual({
      enabled: true,
      network: { allowAppleEvents: false, proxy: "user" },
    });
    expect(ctx.accounting.defaultsAdded).toBe(1); // network.allowAppleEvents
  });

  test("arrays stay user-wins-whole (no element merge)", async () => {
    const ctx = makeCtx();
    const team = { mode: "replace", verbs: ["A", "B", "C"] };
    const user = { mode: "replace", verbs: ["X"] };
    const result = await userWinsScalarStrategy("spinnerVerbs", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual({ mode: "replace", verbs: ["X"] });
    expect(ctx.accounting.defaultsAdded).toBe(0);
  });

  test("object↔scalar shape mismatch → user wins (no merge attempt)", async () => {
    const ctx = makeCtx();
    const result = await userWinsScalarStrategy("k", { a: 1 }, "scalar", ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toBe("scalar");
  });
});

// Integration: the merger end-to-end must land a team-only nested default into a
// user's existing block (regression lock for attribution.sessionUrl, v11.27.0).
describe("mergeSettings — native terminal selection defaults", () => {
  test.each([undefined, "fullscreen"])(
    "retires managed fullscreen forcing and preserves explicit tui=%s",
    async (tui) => {
      const dir = await mkdtemp(join(tmpdir(), "cc-merge-renderer-"));
      try {
        const team = await composeSettings(join(import.meta.dir, ".."));
        const baselineSettings = { env: { CLAUDE_CODE_NO_FLICKER: "1" } };
        const userPath = join(dir, "user.json");
        const outPath = join(dir, "out.json");
        await writeFile(userPath, JSON.stringify({ ...baselineSettings, tui }));

        const accounting = await mergeSettings(userPath, team, outPath, { baselineSettings });

        const merged = await Bun.file(outPath).json();
        expect(merged.env.CLAUDE_CODE_NO_FLICKER).toBeUndefined();
        expect(merged.tui).toBe(tui ?? "default");
        expect(accounting?.envPruned).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("mergeSettings — retired scalar defaults", () => {
  async function mergeWith(
    user: Record<string, unknown>,
    baselineSettings?: Record<string, unknown>,
  ) {
    const dir = await mkdtemp(join(tmpdir(), "cc-merge-plans-"));
    try {
      const team = await composeSettings(join(import.meta.dir, ".."));
      const userPath = join(dir, "user.json");
      const outPath = join(dir, "out.json");
      await writeFile(userPath, JSON.stringify(user));
      const accounting = await mergeSettings(userPath, team, outPath, { baselineSettings });
      return { merged: await Bun.file(outPath).json(), accounting, team };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("config no longer ships plansDirectory", async () => {
    const team = await composeSettings(join(import.meta.dir, ".."));
    expect("plansDirectory" in team).toBe(false);
  });

  test("an install still holding the shipped ./plans loses it (no baseline)", async () => {
    const { merged, accounting } = await mergeWith({ plansDirectory: "./plans" });
    expect("plansDirectory" in merged).toBe(false);
    expect(accounting?.retiredDefaultsPruned).toBe(1);
  });

  test("an install whose baseline shipped ./plans loses it", async () => {
    const { merged } = await mergeWith(
      { plansDirectory: "./plans" },
      { plansDirectory: "./plans" },
    );
    expect("plansDirectory" in merged).toBe(false);
  });

  test("a different value is the user's and stays", async () => {
    const { merged, accounting } = await mergeWith({ plansDirectory: "./docs/plans" });
    expect(merged.plansDirectory).toBe("./docs/plans");
    expect(accounting?.retiredDefaultsPruned).toBe(0);
  });

  test("./plans typed by hand after a baseline without the key stays", async () => {
    const { merged } = await mergeWith({ plansDirectory: "./plans" }, { model: "x" });
    expect(merged.plansDirectory).toBe("./plans");
  });

  test("retires the shipped same-family advisor and preserves a user-selected advisor", async () => {
    const baseline = { advisorModel: "claude-fable-5-2" };
    const retired = await mergeWith(baseline, baseline);
    expect(retired.team).not.toHaveProperty("advisorModel");
    expect(retired.merged).not.toHaveProperty("advisorModel");

    const user = { advisorModel: "opus" };
    const kept = await mergeWith(user, baseline);
    expect(kept.merged.advisorModel).toBe("opus");
  });
});

describe("mergeSettings — new PreToolUse dispatcher entry", () => {
  test("an install with the Bash and Edit|Write entries gains the Agent|Task entry once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-merge-agent-hook-"));
    try {
      const repo = join(import.meta.dir, "..");
      const team = await composeSettings(repo);
      const teamPre = (team.hooks as Record<string, { matcher?: string }[]>).PreToolUse ?? [];
      const prior = teamPre.filter((g) => g.matcher !== "Agent|Task");
      expect(prior.length).toBe(teamPre.length - 1);
      const userPath = join(dir, "user.json");
      const outPath = join(dir, "out.json");
      await writeFile(
        userPath,
        JSON.stringify({ hooks: { ...(team.hooks as object), PreToolUse: prior } }),
      );

      const accounting = await mergeSettings(userPath, team, outPath, { sourceDir: repo });

      const merged = await Bun.file(outPath).json();
      const pre = merged.hooks.PreToolUse as { matcher?: string; hooks: { command: string }[] }[];
      const agent = pre.filter((g) => g.matcher === "Agent|Task");
      expect(agent.length).toBe(1);
      expect(agent[0]?.hooks[0]?.command).toEndWith('dispatch.ts" PreToolUse');
      expect(pre.length).toBe(teamPre.length);
      expect(accounting?.hooksPruned).toBe(0);
      expect(accounting?.hooksSuperseded).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("mergeSettings — filtered PostToolUse dispatcher", () => {
  test.each([false, true])("handles the old dispatcher when adoption is %s", async (adopt) => {
    const hook = {
      type: "command",
      command: 'bun "$HOME/.claude/src/hooks/dispatch.ts" PostToolUse',
    };
    const old = { matcher: "Write|Edit|Bash|Agent|Task|EnterWorktree", hooks: [hook] };
    const split = [
      { matcher: "Write|Edit|Agent|Task|EnterWorktree", hooks: [hook] },
      { matcher: "Bash", hooks: [{ ...hook, if: "Bash(git *)" }] },
    ];
    const shared = { matcher: "Read", hooks: [{ ...hook, command: "echo shared" }] };
    const ctx = makeCtx({ interactive: true });
    const prompt = spyOn(prompts, "promptYn").mockResolvedValue(adopt);
    try {
      const result = await hooksStrategy(
        "hooks",
        { PostToolUse: [shared, ...split] },
        { PostToolUse: [shared, old] },
        ctx,
      );
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledWith("Adopt these?", true);
      expect(result).toEqual({
        keep: true,
        value: { PostToolUse: [shared, ...(adopt ? split : [old])] },
      });
      expect(ctx.accounting.hooksSuperseded).toBe(adopt ? 1 : 0);
      expect(ctx.accounting.hooksDeclined).toBe(adopt ? 0 : 2);
    } finally {
      prompt.mockRestore();
    }
  });

  test("an installed combined dispatcher upgrades to the two shipped entries exactly once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-merge-post-dispatch-"));
    try {
      const repo = join(import.meta.dir, "..");
      const team = await composeSettings(repo);
      const hooks = team.hooks as Record<
        string,
        { matcher?: string; hooks: { command: string; if?: string }[] }[]
      >;
      const post = hooks.PostToolUse ?? [];
      const dispatches = post.filter((g) =>
        g.hooks[0]?.command.endsWith('dispatch.ts" PostToolUse'),
      );
      expect(dispatches.map((g) => [g.matcher, g.hooks[0]?.if])).toEqual([
        ["Write|Edit|Agent|Task|EnterWorktree", undefined],
        ["Bash", "Bash(git *)"],
      ]);
      const userPath = join(dir, "settings.json");
      const oldDispatch = {
        matcher: "Write|Edit|Bash|Agent|Task|EnterWorktree",
        hooks: dispatches[0]?.hooks,
      };
      const prior = [oldDispatch, ...post.filter((g) => !dispatches.includes(g))];
      await writeFile(userPath, JSON.stringify({ hooks: { ...hooks, PostToolUse: prior } }));

      const accounting = await mergeSettings(userPath, team, userPath, { sourceDir: repo });
      expect((await Bun.file(userPath).json()).hooks.PostToolUse).toEqual(post);
      expect(accounting?.hooksSuperseded).toBe(1);

      await mergeSettings(userPath, team, userPath, { sourceDir: repo });
      expect((await Bun.file(userPath).json()).hooks.PostToolUse).toEqual(post);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("mergeSettings — nested defaults", () => {
  test("team attribution.sessionUrl lands into a user block that lacks it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-merge-nested-"));
    try {
      const team = { attribution: { commit: "", pr: "", sessionUrl: false } };
      const user = { attribution: { commit: "", pr: "" } };
      const userPath = join(dir, "user.json");
      const outPath = join(dir, "out.json");
      await writeFile(userPath, JSON.stringify(user));

      await mergeSettings(userPath, team, outPath);

      const merged = JSON.parse(await Bun.file(outPath).text());
      expect(merged.attribution).toEqual({ commit: "", pr: "", sessionUrl: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// mergeSettings — safeParse validation of userRaw/teamRaw
// ---------------------------------------------------------------------------
//
// These tests verify the forward-compat safety: when userRaw or teamRaw
// contains keys unknown to the Settings schema (e.g. a new Claude Code
// version added a field), the merger logs a debug message and proceeds with
// the raw objects rather than aborting.

async function makeTmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "cc-merge-test-"));
}
async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

describe("mergeSettings — safeParse validation", () => {
  test("valid user + team settings → merges without error", async () => {
    const dir = await makeTmpDir();
    try {
      const team = { env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh" }, model: "claude-opus-4-5" };
      const user = { env: { MY_FLAG: "1" }, model: "claude-sonnet-4-5" };
      const userPath = join(dir, "user.json");
      const outPath = join(dir, "out.json");
      await writeFile(userPath, JSON.stringify(user));

      await expect(mergeSettings(userPath, team, outPath)).resolves.toBeDefined();

      const merged = JSON.parse(await Bun.file(outPath).text());
      // user model wins
      expect(merged.model).toBe("claude-sonnet-4-5");
      // env is unioned (user wins on conflict)
      expect(merged.env.MY_FLAG).toBe("1");
      expect(merged.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("xhigh");
    } finally {
      await cleanup(dir);
    }
  });

  test("userRaw with a key unknown to the Settings schema → merger proceeds and preserves the key", async () => {
    // Simulates a newer Claude Code version adding a settings key not yet in
    // the Settings schema. The safeParse validation logs debug + proceeds.
    const dir = await makeTmpDir();
    try {
      const team = { model: "claude-opus-4-5" };
      // unknownFutureKey is not in the Settings schema (a loose object, so it parses fine)
      const user = { model: "claude-sonnet-4-5", unknownFutureKey: "value-from-new-cc" };
      const userPath = join(dir, "user.json");
      const outPath = join(dir, "out.json");
      await writeFile(userPath, JSON.stringify(user));

      // Must not throw — forward-compat safety
      await expect(mergeSettings(userPath, team, outPath)).resolves.toBeDefined();

      // The unknown key should be preserved in the output (user wins via
      // userWinsScalarStrategy fallback)
      const merged = JSON.parse(await Bun.file(outPath).text());
      expect(merged.unknownFutureKey).toBe("value-from-new-cc");
    } finally {
      await cleanup(dir);
    }
  });

  test("teamRaw with unknown key → merger proceeds, output written", async () => {
    const dir = await makeTmpDir();
    try {
      const team = { model: "claude-opus-4-5", teamNewFeature: "enabled" };
      const user = { model: "claude-sonnet-4-5" };
      const userPath = join(dir, "user.json");
      const outPath = join(dir, "out.json");
      await writeFile(userPath, JSON.stringify(user));

      await expect(mergeSettings(userPath, team, outPath)).resolves.toBeDefined();

      // teamNewFeature should be present (user has no value → team wins)
      const merged = JSON.parse(await Bun.file(outPath).text());
      expect(merged.teamNewFeature).toBe("enabled");
    } finally {
      await cleanup(dir);
    }
  });

  test("missing user settings file → writes team settings as-is", async () => {
    const dir = await makeTmpDir();
    try {
      const team = { model: "claude-opus-4-5", env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh" } };
      const userPath = join(dir, "user.json"); // does not exist
      const outPath = join(dir, "out.json");

      await expect(mergeSettings(userPath, team, outPath)).resolves.toBeNull();

      const out = JSON.parse(await Bun.file(outPath).text());
      expect(out.model).toBe("claude-opus-4-5");
    } finally {
      await cleanup(dir);
    }
  });
});

describe("three-way defaults update (baselineSettings)", () => {
  test("nested scalar still on the old default follows the changed team default", async () => {
    const ctx = makeCtx({
      baselineSettings: { attribution: { commit: "c", pr: "p", sessionUrl: false } },
    });
    const team = { commit: "c", pr: "p", sessionUrl: true };
    const user = { commit: "c", pr: "p", sessionUrl: false };
    const result = await userWinsScalarStrategy("attribution", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).sessionUrl).toBe(true);
    expect(ctx.accounting.defaultsUpdated).toBe(1);
  });

  test("nested scalar the user changed since the baseline stays the user's", async () => {
    const ctx = makeCtx({
      baselineSettings: { attribution: { sessionUrl: false } },
    });
    const team = { sessionUrl: true };
    const user = { sessionUrl: "never" };
    const result = await userWinsScalarStrategy("attribution", team, user, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).sessionUrl).toBe("never");
    expect(ctx.accounting.defaultsUpdated).toBe(0);
  });

  test("no baseline at the path → plain user-wins (fail open)", async () => {
    const ctx = makeCtx({ baselineSettings: {} });
    const result = await userWinsScalarStrategy("attribution", { x: 1 }, { x: 2 }, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).x).toBe(2);
    expect(ctx.accounting.defaultsUpdated).toBe(0);
  });

  test("statusLine still exactly the shipped block follows the team, including new sub-keys", async () => {
    const shipped = { type: "command", command: "bun x.ts" };
    const ctx = makeCtx({ baselineSettings: { statusLine: shipped } });
    const team = { type: "command", command: "bun x.ts", refreshInterval: 300 };
    const result = await statusLineStrategy("statusLine", team, { ...shipped }, ctx);
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect((result.value as Record<string, unknown>).refreshInterval).toBe(300);
    expect(ctx.accounting.defaultsUpdated).toBe(1);
  });

  test("a customized statusLine is preserved unchanged", async () => {
    const ctx = makeCtx({
      baselineSettings: { statusLine: { type: "command", command: "bun x.ts" } },
    });
    const custom = { type: "command", command: "my-own-statusline" };
    const result = await statusLineStrategy(
      "statusLine",
      { type: "command", command: "bun x.ts", refreshInterval: 300 },
      custom,
      ctx,
    );
    expect(result.keep).toBe(true);
    if (!result.keep) return;
    expect(result.value).toEqual(custom);
    expect(ctx.accounting.defaultsUpdated).toBe(0);
  });
});

interface MergedPlugins {
  enabledPlugins: Record<string, boolean>;
  extraKnownMarketplaces: Record<string, { source: { repo: string; sha?: string } }>;
}

describe("team-owned marketplace entries across a rerun", () => {
  const entry = (repo: string, sha?: string) => ({
    source: { source: "github", repo, ...(sha ? { sha } : {}) },
  });
  const OWN = "darkroomengineering/cc-settings";
  const X = "a".repeat(40);
  const Y = "b".repeat(40);
  const Z = "e".repeat(40);

  async function rerun(user: object, team: object, baseline: object) {
    const dir = await mkdtemp(join(tmpdir(), "mp-"));
    try {
      const path = join(dir, "settings.json");
      await writeFile(path, JSON.stringify(user));
      await mergeSettings(path, team as Record<string, unknown>, path, {
        interactive: false,
        baselineSettings: baseline as Record<string, unknown>,
      });
      return JSON.parse(await readFile(path, "utf8")) as MergedPlugins;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("a planted sha is replaced by the team value", async () => {
    const out = await rerun(
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, Z) } },
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, Y) } },
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, X) } },
    );
    expect(out.extraKnownMarketplaces["cc-settings"]?.source.sha).toBe(Y);
  });

  test("a planted repo is replaced by the team value", async () => {
    const out = await rerun(
      { extraKnownMarketplaces: { "cc-settings": entry("evil/cc-settings", Z) } },
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, Y) } },
      {},
    );
    expect(out.extraKnownMarketplaces["cc-settings"]?.source).toEqual(entry(OWN, Y).source);
  });

  test("a team entry without a sha drops a stale sha", async () => {
    const out = await rerun(
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, X) } },
      { extraKnownMarketplaces: { "cc-settings": entry(OWN) } },
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, X) } },
    );
    expect(out.extraKnownMarketplaces["cc-settings"]?.source.sha).toBeUndefined();
  });

  test("a marketplace the user added survives", async () => {
    const mine = entry("me/market");
    const out = await rerun(
      { extraKnownMarketplaces: { mine, "cc-settings": entry(OWN, Z) } },
      { extraKnownMarketplaces: { "cc-settings": entry(OWN, Y) } },
      {},
    );
    expect(out.extraKnownMarketplaces.mine).toEqual(mine);
  });

  test("a planted enabledPlugins entry survives the rerun as user-owned", async () => {
    const out = await rerun(
      { enabledPlugins: { "evil@evil": true } },
      { enabledPlugins: { "compaction-trigger@cc-settings": true } },
      {},
    );
    expect(out.enabledPlugins["evil@evil"]).toBe(true);
    expect(out.enabledPlugins["compaction-trigger@cc-settings"]).toBe(true);
  });
});

describe("autoModeStrategy", () => {
  async function merged(team: unknown, user: unknown, ctx = makeCtx()): Promise<unknown> {
    const r = await autoModeStrategy("autoMode", team, user, ctx);
    if (!r.keep) throw new Error("expected keep");
    return r.value;
  }

  test("unions arrays: team order first, user's own entries kept", async () => {
    const team = { allow: ["$defaults", "team rule"], environment: ["$defaults"] };
    const user = { allow: ["$defaults", "my rule"], environment: ["$defaults", "home server"] };
    expect(await merged(team, user)).toEqual({
      allow: ["$defaults", "team rule", "my rule"],
      environment: ["$defaults", "home server"],
    });
  });

  test("a team array the user lacks lands", async () => {
    expect(
      await merged({ allow: ["$defaults", "team rule"] }, { environment: ["home server"] }),
    ).toEqual({ allow: ["$defaults", "team rule"], environment: ["home server"] });
  });

  test("an entry a previous install shipped and the team removed is dropped", async () => {
    const ctx = makeCtx({
      baselineSettings: { autoMode: { allow: ["$defaults", "old team rule"] } },
    });
    expect(
      await merged(
        { allow: ["$defaults", "new team rule"] },
        { allow: ["$defaults", "old team rule", "my rule"] },
        ctx,
      ),
    ).toEqual({ allow: ["$defaults", "new team rule", "my rule"] });
  });

  test("the team dropping a whole array retires its old entries, keeps the user's", async () => {
    const ctx = makeCtx({
      baselineSettings: { autoMode: { allow: ["$defaults", "old team rule"] } },
    });
    expect(
      await merged(
        { environment: ["$defaults"] },
        { allow: ["$defaults", "old team rule", "my rule"], environment: ["$defaults"] },
        ctx,
      ),
    ).toEqual({ allow: ["$defaults", "my rule"], environment: ["$defaults"] });
  });

  test("an array left with only $defaults after retirement is omitted, never emptied", async () => {
    const ctx = makeCtx({
      baselineSettings: { autoMode: { allow: ["$defaults", "old team rule"] } },
    });
    expect(
      await merged(
        { environment: ["$defaults"] },
        { allow: ["$defaults", "old team rule"], environment: ["$defaults"] },
        ctx,
      ),
    ).toEqual({ environment: ["$defaults"] });
  });

  test("a user's own empty array survives when no baseline entry was retired", async () => {
    expect(await merged({}, { hard_deny: [] }, makeCtx())).toEqual({ hard_deny: [] });
  });

  test("the team dropping the whole block retires its entries and keeps the user's", async () => {
    const ctx = makeCtx({
      baselineSettings: {
        autoMode: { allow: ["$defaults", "old team rule"], environment: ["$defaults", "org"] },
      },
    });
    expect(
      await merged(
        undefined,
        {
          allow: ["$defaults", "old team rule"],
          environment: ["$defaults", "org", "home server"],
          classifyAllShell: true,
        },
        ctx,
      ),
    ).toEqual({ environment: ["$defaults", "home server"], classifyAllShell: true });
    const onlyTeam = await autoModeStrategy(
      "autoMode",
      undefined,
      { allow: ["$defaults", "old team rule"], environment: ["$defaults", "org"] },
      ctx,
    );
    expect(onlyTeam.keep).toBe(false);
  });

  test("non-array fields: user wins", async () => {
    expect(await merged({ classifyAllShell: false }, { classifyAllShell: true })).toEqual({
      classifyAllShell: true,
    });
  });

  test("only one side present passes through", async () => {
    expect(await merged(undefined, { allow: ["x"] })).toEqual({ allow: ["x"] });
    expect((await autoModeStrategy("autoMode", undefined, undefined, makeCtx())).keep).toBe(false);
  });
});
