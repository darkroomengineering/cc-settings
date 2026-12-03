// Parity guard + transform unit tests for the light profile.
//
// Purpose:
//   1. PARITY GUARD — LIGHT_SKILLS stays a subset of MANAGED_SKILLS.
//   2. TRANSFORM UNITS — applyLightProfile() keeps only $schema + statusLine.
//   3. STRIP UNITS — stripManagedSettings() removes cc-settings footprint and
//      preserves genuinely user-authored content.

import { describe, expect, test } from "bun:test";
import { applyLightProfile, LIGHT_SKILLS, stripManagedSettings } from "../src/lib/light-profile.ts";
import { MANAGED_SKILLS } from "../src/lib/managed-skills.ts";

// ---------------------------------------------------------------------------
// 1. PARITY GUARD — light skills are managed skills
// ---------------------------------------------------------------------------

describe("light-profile parity guard", () => {
  test("every LIGHT_SKILLS entry is in MANAGED_SKILLS", () => {
    const managed = new Set(MANAGED_SKILLS);
    for (const skill of LIGHT_SKILLS) {
      expect(managed.has(skill), `${skill} not in MANAGED_SKILLS`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. TRANSFORM UNITS — applyLightProfile()
// ---------------------------------------------------------------------------

describe("applyLightProfile transform", () => {
  const buildFakeSettings = (): Record<string, unknown> => ({
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh", ENABLE_PROMPT_CACHING_1H: "1" },
    model: "claude-opus-4-8",
    mcpServers: {
      context7: { command: "bunx", args: ["-y", "@upstash/context7-mcp"] },
      tldr: { command: "tldr-mcp", args: ["--project", "."] },
    },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/hooks/safety-net.ts"' }],
        },
      ],
    },
    permissions: {
      allow: ["Bash(git *)", "Read(**/*)", "Edit(**/*)", "Write(**/*)", "WebSearch(*)"],
      deny: [],
    },
    statusLine: {
      command: 'bun "$HOME/.claude/src/hooks/statusline.ts"',
      timeout: 5,
    },
  });

  test("does NOT mutate the input", () => {
    const input = buildFakeSettings();
    const inputCopy = JSON.parse(JSON.stringify(input));
    applyLightProfile(input);
    expect(input).toEqual(inputCopy);
  });

  test("output contains only $schema and statusLine", () => {
    const result = applyLightProfile(buildFakeSettings());
    const keys = Object.keys(result).sort();
    expect(keys).toEqual(["$schema", "statusLine"]);
  });

  test("$schema is preserved", () => {
    const result = applyLightProfile(buildFakeSettings());
    expect(result.$schema).toBe("https://json.schemastore.org/claude-code-settings.json");
  });

  test("statusLine is preserved", () => {
    const input = buildFakeSettings();
    const result = applyLightProfile(input);
    expect(result.statusLine).toEqual((input as Record<string, unknown>).statusLine);
  });

  test("works when $schema absent", () => {
    const input: Record<string, unknown> = {
      statusLine: { command: "bun statusline.ts", timeout: 5 },
      env: { SOME_KEY: "val" },
    };
    const result = applyLightProfile(input);
    expect(Object.keys(result).sort()).toEqual(["statusLine"]);
  });

  test("works when statusLine absent", () => {
    const input: Record<string, unknown> = {
      $schema: "https://example.com/schema.json",
      env: { SOME_KEY: "val" },
    };
    const result = applyLightProfile(input);
    expect(Object.keys(result).sort()).toEqual(["$schema"]);
  });

  test("empty input returns empty output", () => {
    const result = applyLightProfile({});
    expect(result).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// 3. STRIP UNITS — stripManagedSettings()
// ---------------------------------------------------------------------------

describe("stripManagedSettings", () => {
  // Synthetic full baseline — mirrors what composeSettings would return.
  const buildFull = (): Record<string, unknown> => ({
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    env: {
      CLAUDE_CODE_EFFORT_LEVEL: "xhigh",
      ENABLE_PROMPT_CACHING_1H: "1",
      ENABLE_TOOL_SEARCH: "1",
    },
    model: "claude-opus-4-8",
    mcpServers: {
      context7: { command: "bunx", args: ["-y", "@upstash/context7-mcp"] },
      tldr: { command: "tldr-mcp", args: ["--project", "."] },
    },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/hooks/safety-net.ts"' }],
        },
      ],
      PostToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: 'bun "$HOME/.claude/src/hooks/tool-cadence.ts"',
              timeout: 3,
            },
          ],
        },
      ],
    },
    permissions: {
      allow: ["Bash(git *)", "Read(**/*)", "Edit(**/*)", "Write(**/*)", "WebSearch(*)"],
      deny: [],
    },
    statusLine: {
      command: 'bun "$HOME/.claude/src/hooks/statusline.ts"',
      timeout: 5,
    },
  });

  // A user settings.json that contains BOTH cc-settings entries AND user-only ones.
  const buildUser = (): Record<string, unknown> => ({
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    // cc-settings env vars
    env: {
      CLAUDE_CODE_EFFORT_LEVEL: "xhigh",
      ENABLE_PROMPT_CACHING_1H: "1",
      ENABLE_TOOL_SEARCH: "1",
      // user-only env var
      MY_CUSTOM_VAR: "hello",
    },
    model: "claude-opus-4-8",
    mcpServers: {
      // cc-settings servers
      context7: { command: "bunx", args: ["-y", "@upstash/context7-mcp"] },
      tldr: { command: "tldr-mcp", args: ["--project", "."] },
      // user-only server
      "my-custom-mcp": { command: "my-mcp", args: [] },
    },
    hooks: {
      // cc-settings hook group (exact match)
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/hooks/safety-net.ts"' }],
        },
        // user-only hook group
        {
          matcher: "Write",
          hooks: [{ type: "command", command: "my-custom-hook --arg" }],
        },
      ],
      PostToolUse: [
        // cc-settings hook group
        {
          hooks: [
            {
              type: "command",
              command: 'bun "$HOME/.claude/src/hooks/tool-cadence.ts"',
              timeout: 3,
            },
          ],
        },
      ],
    },
    permissions: {
      allow: [
        "Bash(git *)",
        "Read(**/*)",
        "Edit(**/*)",
        "Write(**/*)",
        "WebSearch(*)",
        // user-only permission
        "Bash(docker *)",
      ],
      deny: [],
    },
    statusLine: {
      command: 'bun "$HOME/.claude/src/hooks/statusline.ts"',
      timeout: 5,
    },
    // user-only unknown key
    myCustomSetting: "preserved",
  });

  test("does NOT mutate user input", () => {
    const user = buildUser();
    const userCopy = JSON.parse(JSON.stringify(user));
    const full = buildFull();
    stripManagedSettings(user, full);
    expect(user).toEqual(userCopy);
  });

  test("does NOT mutate full input", () => {
    const full = buildFull();
    const fullCopy = JSON.parse(JSON.stringify(full));
    stripManagedSettings(buildUser(), full);
    expect(full).toEqual(fullCopy);
  });

  test("cc-settings env vars are removed", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const env = result.env as Record<string, unknown>;
    expect("CLAUDE_CODE_EFFORT_LEVEL" in env).toBe(false);
    expect("ENABLE_PROMPT_CACHING_1H" in env).toBe(false);
    expect("ENABLE_TOOL_SEARCH" in env).toBe(false);
  });

  test("user-only env var is preserved", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const env = result.env as Record<string, unknown>;
    expect(env.MY_CUSTOM_VAR).toBe("hello");
  });

  test("cc-settings MCP servers are removed", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const mcp = result.mcpServers as Record<string, unknown>;
    expect("context7" in mcp).toBe(false);
    expect("tldr" in mcp).toBe(false);
  });

  test("user-only MCP server is preserved", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const mcp = result.mcpServers as Record<string, unknown>;
    expect("my-custom-mcp" in mcp).toBe(true);
  });

  test("cc-settings hook group (exact match) is removed", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const hooks = result.hooks as Record<string, unknown[]>;
    // PreToolUse should still exist (has user-only group) but cc-settings group removed
    expect(Array.isArray(hooks.PreToolUse)).toBe(true);
    const commands = (hooks.PreToolUse as Array<{ hooks?: Array<{ command?: string }> }>).flatMap(
      (g) => (g.hooks ?? []).map((h) => h.command ?? ""),
    );
    expect(commands.some((c) => c.includes("safety-net.ts"))).toBe(false);
  });

  test("user-only hook group is preserved", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const hooks = result.hooks as Record<string, unknown[]>;
    const commands = (hooks.PreToolUse as Array<{ hooks?: Array<{ command?: string }> }>).flatMap(
      (g) => (g.hooks ?? []).map((h) => h.command ?? ""),
    );
    expect(commands.some((c) => c.includes("my-custom-hook"))).toBe(true);
  });

  test("empty event (all groups cc-managed) is removed", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const hooks = result.hooks as Record<string, unknown>;
    // PostToolUse had only the cc-settings group — should be gone
    expect("PostToolUse" in hooks).toBe(false);
  });

  test("cc-settings permission allow entries are removed", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const perms = result.permissions as Record<string, unknown[]>;
    const allow = perms.allow as string[];
    expect(allow.includes("Bash(git *)")).toBe(false);
    expect(allow.includes("Read(**/*)")).toBe(false);
  });

  test("user-only permission allow entry is preserved", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    const perms = result.permissions as Record<string, unknown[]>;
    const allow = perms.allow as string[];
    expect(allow.includes("Bash(docker *)")).toBe(true);
  });

  test("model is removed when it equals full.model", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    expect("model" in result).toBe(false);
  });

  test("managed top-level keys (sandbox, teammateMode) are removed when equal to full", () => {
    const user = { sandbox: { enabled: true }, teammateMode: "auto", statusLine: { command: "x" } };
    const full = { sandbox: { enabled: true }, teammateMode: "auto", statusLine: { command: "y" } };
    const result = stripManagedSettings(user, full);
    expect("sandbox" in result).toBe(false);
    expect("teammateMode" in result).toBe(false);
    // statusLine is protected from the generic sweep — the light baseline owns it.
    expect("statusLine" in result).toBe(true);
  });

  test("user-diverged top-level scalar is preserved", () => {
    const result = stripManagedSettings({ teammateMode: "off" }, { teammateMode: "auto" });
    expect(result.teammateMode).toBe("off");
  });

  test("user-only top-level key absent from full is preserved", () => {
    const result = stripManagedSettings({ somethingMine: 42 }, { teammateMode: "auto" });
    expect(result.somethingMine).toBe(42);
  });

  test("user-only unknown key (myCustomSetting) is preserved", () => {
    const result = stripManagedSettings(buildUser(), buildFull());
    expect((result as Record<string, unknown>).myCustomSetting).toBe("preserved");
  });

  test("statusLine is left untouched", () => {
    const user = buildUser();
    const result = stripManagedSettings(user, buildFull());
    expect(result.statusLine).toEqual(user.statusLine);
  });

  test("env is dropped entirely when all keys are cc-managed and none user-only", () => {
    const user: Record<string, unknown> = {
      env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh", ENABLE_PROMPT_CACHING_1H: "1" },
    };
    const full: Record<string, unknown> = {
      env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh", ENABLE_PROMPT_CACHING_1H: "1" },
    };
    const result = stripManagedSettings(user, full);
    expect("env" in result).toBe(false);
  });

  test("mcpServers dropped entirely when all are cc-managed", () => {
    const user: Record<string, unknown> = {
      mcpServers: {
        context7: { command: "bunx", args: ["-y", "@upstash/context7-mcp"] },
      },
    };
    const full: Record<string, unknown> = {
      mcpServers: {
        context7: { command: "bunx", args: ["-y", "@upstash/context7-mcp"] },
      },
    };
    const result = stripManagedSettings(user, full);
    expect("mcpServers" in result).toBe(false);
  });

  test("hooks with all cc-script commands are stripped even without exact full match", () => {
    // A hook group whose command is a cc-settings script path — should be removed
    // even if it is not an exact JSON match to any full baseline group.
    const user: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: 'bun "$HOME/.claude/src/hooks/some-new-hook.ts"',
              },
            ],
          },
        ],
      },
    };
    const result = stripManagedSettings(user, {});
    expect("hooks" in result).toBe(false);
  });

  test("mixed hook group (user hook + cc-settings hook in the SAME group) drops only the managed command", () => {
    // M10 scenario: user manually added their own hook into the same matcher
    // group as a cc-settings script. Neither whole-group identity (differs
    // from the full baseline) nor an all-managed check (one hook isn't
    // managed) should let the cc-settings hook survive — it must be filtered
    // out at the individual-command level while the user's hook stays.
    const user: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: 'bun "$HOME/.claude/src/hooks/safety-net.ts"' },
              { type: "command", command: "my-custom-hook --arg" },
            ],
          },
        ],
      },
    };
    const result = stripManagedSettings(user, buildFull());
    const hooks = result.hooks as Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
    const commands = (hooks.PreToolUse ?? []).flatMap((g) =>
      (g.hooks ?? []).map((h) => h.command ?? ""),
    );
    expect(commands.some((c) => c.includes("safety-net.ts"))).toBe(false);
    expect(commands.some((c) => c.includes("my-custom-hook"))).toBe(true);
  });

  test("hook group identity ignores Claude-Code field-order rewrites (canonicalKey)", () => {
    // Same content as the full baseline's PreToolUse group but with hook-object
    // keys reordered (as Claude Code is documented to rewrite) — must still be
    // recognized as cc-settings-managed and dropped, not kept as a "user" group.
    const user: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ command: 'bun "$HOME/.claude/src/hooks/safety-net.ts"', type: "command" }],
            matcher: "Bash",
          },
        ],
      },
    };
    const result = stripManagedSettings(user, buildFull());
    expect("hooks" in result).toBe(false);
  });

  test("user env key with different value from full is preserved", () => {
    const user: Record<string, unknown> = {
      env: { CLAUDE_CODE_EFFORT_LEVEL: "max" }, // user overrode to max
    };
    const full: Record<string, unknown> = {
      env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh" },
    };
    const result = stripManagedSettings(user, full);
    const env = result.env as Record<string, unknown>;
    // Value differs from full → preserve
    expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
  });

  test("env key the previous install shipped but full dropped is stripped", () => {
    const user: Record<string, unknown> = {
      env: { CLAUDE_CODE_EFFORT_LEVEL: "medium", MY_VAR: "1" },
    };
    const full: Record<string, unknown> = { env: {} };
    const previous: Record<string, unknown> = { env: { CLAUDE_CODE_EFFORT_LEVEL: "medium" } };
    const result = stripManagedSettings(user, full, previous);
    expect(result.env).toEqual({ MY_VAR: "1" });
  });

  test("env key the user changed since the previous install is preserved", () => {
    const user: Record<string, unknown> = { env: { CLAUDE_CODE_EFFORT_LEVEL: "high" } };
    const previous: Record<string, unknown> = { env: { CLAUDE_CODE_EFFORT_LEVEL: "medium" } };
    const result = stripManagedSettings(user, { env: {} }, previous);
    expect((result.env as Record<string, unknown>).CLAUDE_CODE_EFFORT_LEVEL).toBe("high");
  });

  describe("retired permission rules", () => {
    const old = "Bash(curl * -o*)";
    const user = (): Record<string, unknown> => ({
      permissions: { deny: ["Bash(sudo:*)", old, "Bash(my own deny)"] },
    });
    const full = { permissions: { deny: ["Bash(sudo:*)"] } };

    test("an older full install going light loses the retired deny the baseline shipped", () => {
      const previous = { permissions: { deny: ["Bash(sudo:*)", old] } };
      const result = stripManagedSettings(user(), full, previous);
      expect((result.permissions as Record<string, unknown>).deny).toEqual(["Bash(my own deny)"]);
    });

    test("with a baseline, a retired string the previous install never shipped is the user's own", () => {
      const result = stripManagedSettings(user(), full, {
        permissions: { deny: ["Bash(sudo:*)"] },
      });
      expect((result.permissions as Record<string, unknown>).deny).toEqual([
        old,
        "Bash(my own deny)",
      ]);
    });

    test("without a baseline, the exact retired strings are stripped", () => {
      const result = stripManagedSettings(user(), full);
      expect((result.permissions as Record<string, unknown>).deny).toEqual(["Bash(my own deny)"]);
    });
  });

  describe("retired plansDirectory default", () => {
    const full = { model: "m" };
    test("a leftover ./plans is dropped, with or without a baseline that shipped it", () => {
      expect("plansDirectory" in stripManagedSettings({ plansDirectory: "./plans" }, full)).toBe(
        false,
      );
      expect(
        "plansDirectory" in
          stripManagedSettings({ plansDirectory: "./plans" }, full, { plansDirectory: "./plans" }),
      ).toBe(false);
    });
    test("another value is the user's and stays", () => {
      const out = stripManagedSettings({ plansDirectory: "./docs/plans" }, full, {
        plansDirectory: "./plans",
      });
      expect(out.plansDirectory).toBe("./docs/plans");
    });
    test("./plans typed by hand after a baseline without the key stays", () => {
      const out = stripManagedSettings({ plansDirectory: "./plans" }, full, { model: "m" });
      expect(out.plansDirectory).toBe("./plans");
    });
  });
});
