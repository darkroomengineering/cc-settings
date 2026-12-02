// Plugin/marketplace manifest contract: keeps the Claude and Codex manifests
// in sync with the repo so neither installable surface can drift silently.
//
// - Every version-bearing file must match the installer VERSION in src/setup.ts,
//   which is the single source of truth (see CHANGELOG's Versioning note). Four
//   places carry it: both plugin manifests, package.json, and the CHANGELOG's top heading.
//   Each has drifted at least once — plugin.json sat at 8.1.0 for two major
//   versions, and package.json sat at 13.4.3 across three releases because
//   nothing tested it.
// - Every plugin.json mcpServers entry must match its source of truth on the
//   portable transport fields: config/20-mcp.json, or for a server an agent
//   defines inline (chrome-devtools in agents/tester.md and agents/browser.md),
//   that agent's `mcpServers` entry. Plugin agents ignore `mcpServers`, so the
//   plugin declares such a server itself.
// - marketplace.json must point at the plugin defined in this repo.

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCliAvailable } from "../src/lib/codex-install-state.ts";
import { extractFrontmatterBlock } from "../src/lib/frontmatter.ts";

const ROOT = join(import.meta.dir, "..");

const VERSION_CONST_RE = /\bconst VERSION\s*=\s*["'](\d+\.\d+\.\d+)["']/;

interface McpServerConfig {
  command?: string;
  args?: string[];
  type?: string;
  url?: string;
  [key: string]: unknown;
}

async function readJson(relPath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(ROOT, relPath), "utf8"));
}

/** Inline MCP servers declared in agents/*.md frontmatter, every definition per server name. */
async function agentInlineServers(): Promise<Record<string, McpServerConfig[]>> {
  const out: Record<string, McpServerConfig[]> = {};
  const dir = join(ROOT, "agents");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".md"))) {
    const block = extractFrontmatterBlock(await readFile(join(dir, file), "utf8"));
    const fm = Bun.YAML.parse(block ?? "") as { mcpServers?: unknown } | null;
    if (!Array.isArray(fm?.mcpServers)) continue;
    for (const item of fm.mcpServers) {
      if (typeof item !== "object" || item === null) continue;
      for (const [name, server] of Object.entries(item as Record<string, McpServerConfig>)) {
        out[name] = [...(out[name] ?? []), server];
      }
    }
  }
  return out;
}

/** The one source of truth every other version must follow. */
async function installerVersion(): Promise<string> {
  const setup = await readFile(join(ROOT, "src/setup.ts"), "utf8");
  const match = setup.match(VERSION_CONST_RE);
  expect(match?.[1], 'src/setup.ts has no `const VERSION = "x.y.z"`').toBeDefined();
  return match?.[1] as string;
}

describe("version sync — every version-bearing file tracks src/setup.ts", () => {
  test("plugin.json version matches src/setup.ts VERSION", async () => {
    const plugin = await readJson(".claude-plugin/plugin.json");
    expect(plugin.version).toBe(await installerVersion());
  });

  test("Codex plugin.json version matches src/setup.ts VERSION", async () => {
    const plugin = await readJson("plugin.json");
    expect(plugin.version).toBe(await installerVersion());
  });

  test("package.json version matches src/setup.ts VERSION", async () => {
    const pkg = await readJson("package.json");
    expect(pkg.version).toBe(await installerVersion());
  });

  test("CHANGELOG's newest entry matches src/setup.ts VERSION", async () => {
    const changelog = await readFile(join(ROOT, "CHANGELOG.md"), "utf8");
    // First `## [x.y.z]` heading in the file — entries are newest-first.
    const newest = changelog.match(/^##\s*\[(\d+\.\d+\.\d+)\]/m);
    expect(newest?.[1], "CHANGELOG.md has no `## [x.y.z]` entry").toBeDefined();
    expect(newest?.[1]).toBe(await installerVersion());
  });
});

describe("always-loaded prompt byte budgets", () => {
  test.each([
    ["AGENTS.md", 18 * 1024],
    ["CLAUDE-FULL.md", 16 * 1024],
    ["output-styles/darkroom.md", 4 * 1024],
  ] as const)("%s stays within its byte ceiling", async (relativePath, budget) => {
    const bytes = Buffer.byteLength(await readFile(join(ROOT, relativePath), "utf8"), "utf8");
    expect(bytes, `${relativePath}: ${bytes} bytes exceeds ${budget}`).toBeLessThanOrEqual(budget);
  });
});

describe("plugin manifest — mcpServers match their source of truth", () => {
  test("every plugin server matches config/20-mcp.json or an agent's inline definition", async () => {
    const plugin = await readJson(".claude-plugin/plugin.json");
    const fragment = await readJson("config/20-mcp.json");
    const pluginServers = (plugin.mcpServers ?? {}) as Record<string, McpServerConfig>;
    const configServers = (fragment.mcpServers ?? {}) as Record<string, McpServerConfig>;
    const agentServers = await agentInlineServers();
    // A stdio server may omit `type`; compare the transport it resolves to.
    const transport = (s: McpServerConfig) => s.type ?? (s.command ? "stdio" : undefined);

    expect(Object.keys(pluginServers).length).toBeGreaterThan(0);

    for (const [name, server] of Object.entries(pluginServers)) {
      const fromConfig = configServers[name];
      const candidates = fromConfig ? [fromConfig] : (agentServers[name] ?? []);
      expect(
        candidates.length,
        `plugin server "${name}" is in neither config/20-mcp.json nor an agent's mcpServers`,
      ).toBeGreaterThan(0);
      // Several agents can define the same server with different flags; the
      // plugin copy must match one of them. readdir order differs by OS, so
      // never compare against just the last one read.
      const matches = (source: McpServerConfig) => {
        if (server.command !== source.command) return false;
        if (transport(server) !== transport(source)) return false;
        if (server.url !== source.url) return false;
        if (fromConfig) return Bun.deepEquals(server.args, source.args);
        // The agent definition may append flags after the plugin's; the
        // package and its pinned version must still match.
        const sourceArgs = source.args ?? [];
        const pluginArgs = server.args ?? [];
        if (pluginArgs.length === 0 && sourceArgs.length > 0) return false;
        return Bun.deepEquals(sourceArgs.slice(0, pluginArgs.length), pluginArgs);
      };
      expect(
        candidates.some(matches),
        `plugin server "${name}" matches no source definition: ${JSON.stringify(server)}`,
      ).toBe(true);
    }
  });

  // Plugin installs run the server in the main session, so it must not read or
  // write the user's own Chrome profile.
  test("the plugin's chrome-devtools server runs on a throwaway profile", async () => {
    const plugin = await readJson(".claude-plugin/plugin.json");
    const servers = (plugin.mcpServers ?? {}) as Record<string, McpServerConfig>;
    expect(servers["chrome-devtools"]?.args).toContain("--isolated");
  });

  test("plugin servers carry only documented plugin-manifest fields", async () => {
    const plugin = await readJson(".claude-plugin/plugin.json");
    const pluginServers = (plugin.mcpServers ?? {}) as Record<string, McpServerConfig>;
    const allowed = new Set(["command", "args", "env", "cwd", "type", "url", "headers"]);
    for (const [name, server] of Object.entries(pluginServers)) {
      for (const key of Object.keys(server)) {
        expect(allowed.has(key), `plugin server "${name}" has non-portable field "${key}"`).toBe(
          true,
        );
      }
    }
  });
});

describe("plugin manifest — agents", () => {
  // Plugin agents ignore `hooks`, so an agent guarded by a frontmatter hook
  // (browser) would ship unguarded. `agents` replaces the agents/ scan, so a
  // new agent missing from the list silently drops out of the plugin.
  test("lists every agents/*.md except the ones guarded by frontmatter hooks", async () => {
    const plugin = await readJson(".claude-plugin/plugin.json");
    const expected: string[] = [];
    for (const file of (await readdir(join(ROOT, "agents"))).filter((f) => f.endsWith(".md"))) {
      const block = extractFrontmatterBlock(await readFile(join(ROOT, "agents", file), "utf8"));
      const fm = Bun.YAML.parse(block ?? "") as { hooks?: unknown } | null;
      if (fm?.hooks === undefined) expected.push(`./agents/${file}`);
    }
    expect(expected).not.toContain("./agents/browser.md");
    expect([...(plugin.agents as string[])].sort()).toEqual(expected.sort());
  });
});

describe("marketplace manifest", () => {
  // The marketplace now carries two plugins — the self-referential "darkroom"
  // entry (this repo's own plugin.json) and "compaction-trigger" (its own
  // manifest under plugins/compaction-trigger/). Match by name rather than
  // assuming a single entry, so a future third plugin doesn't need this test
  // rewritten again.
  test("self-referential plugin entry matches plugin.json", async () => {
    const marketplace = await readJson(".claude-plugin/marketplace.json");
    const claudePlugin = await readJson(".claude-plugin/plugin.json");
    const codexPlugin = await readJson("plugin.json");

    expect(marketplace.name).toBe("cc-settings");
    expect((marketplace.owner as { name?: string })?.name).toBeTruthy();

    const entries = marketplace.plugins as Array<{ name: string; source: unknown }>;
    const darkroom = entries.find((e) => e.name === (claudePlugin.name as string));
    expect(
      darkroom,
      "marketplace.json has no entry named after plugin.json's own name",
    ).toBeDefined();
    expect(darkroom?.name).toBe(codexPlugin.name as string);
    expect(darkroom?.source).toBe("./");
  });

  for (const name of ["compaction-trigger", "context-report", "drift-fuse"]) {
    test(`${name} entry matches its own plugin.json`, async () => {
      const marketplace = await readJson(".claude-plugin/marketplace.json");
      const plugin = await readJson(`plugins/${name}/.claude-plugin/plugin.json`);

      const entries = marketplace.plugins as Array<{ name: string; source: unknown }>;
      const entry = entries.find((e) => e.name === name);
      expect(entry, `marketplace.json has no ${name} entry`).toBeDefined();
      expect(entry?.name).toBe(plugin.name as string);
      expect(entry?.source).toBe(`./plugins/${name}`);
    });
  }
});

describe("Codex plugin manifest", () => {
  test("is a root Agent Plugins manifest that discovers the shared skills", async () => {
    const plugin = await readJson("plugin.json");
    expect(plugin.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(plugin.name).toBe("darkroom");
    // Skills, MCP servers, and hooks are discovered or installed separately.
    expect(plugin.skills).toBeUndefined();
    expect(plugin.mcpServers).toBeUndefined();
    expect(plugin.hooks).toBeUndefined();
    expect(existsSync(join(ROOT, "skills"))).toBe(true);
    const extensions = plugin.extensions as {
      "com.openai"?: { interface?: { displayName?: string } };
    };
    expect(extensions["com.openai"]?.interface?.displayName).toBe("Darkroom Engineering");
  });

  test("identity stays aligned with the Claude plugin", async () => {
    const claudePlugin = await readJson(".claude-plugin/plugin.json");
    const codexPlugin = await readJson("plugin.json");

    expect(codexPlugin.name).toBe(claudePlugin.name);
    expect(codexPlugin.author).toEqual(claudePlugin.author);
    expect(codexPlugin.repository).toBe(claudePlugin.repository);
    expect(codexPlugin.license).toBe(claudePlugin.license);
  });

  test("references a fixed HTTPS-only Figma MCP wrapper", async () => {
    const wrapper = await readJson("mcp.json");
    const servers = wrapper.mcpServers as Record<string, McpServerConfig>;

    expect(wrapper.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    expect(Object.keys(servers)).toEqual(["figma"]);
    expect(servers.figma).toEqual({
      type: "streamable-http",
      url: "https://mcp.figma.com/mcp",
    });
  });

  test("mcp.json and the Claude plugin's .mcp.json declare the same servers and URLs", async () => {
    const codex = (await readJson("mcp.json")).mcpServers as Record<string, McpServerConfig>;
    const claude = (await readJson(".mcp.json")).mcpServers as Record<string, McpServerConfig>;
    const summarize = (servers: Record<string, McpServerConfig>) =>
      Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, server.url]));
    expect(summarize(codex)).toEqual(summarize(claude));
  });
});

describe("Codex hook package", () => {
  test("uses only portable events, fields, paths, and bounded shutdown work", async () => {
    const manifest = await readJson("hooks/hooks.json");
    const hooks = manifest.hooks as Record<
      string,
      Array<{
        if?: unknown;
        hooks?: Array<{
          type?: string;
          command?: string;
          commandWindows?: string;
          timeout?: number;
          if?: unknown;
        }>;
      }>
    >;
    const supportedEvents = new Set(["PreToolUse", "UserPromptSubmit", "PreCompact", "SessionEnd"]);

    expect(Object.keys(hooks).length).toBeGreaterThan(0);
    for (const [event, groups] of Object.entries(hooks)) {
      expect(supportedEvents.has(event), `unsupported Codex hook event ${event}`).toBe(true);
      for (const group of groups) {
        expect(group.if, `${event} must not use Claude-only if predicates`).toBeUndefined();
        for (const hook of group.hooks ?? []) {
          expect(
            hook.if,
            `${event} command must not use Claude-only if predicates`,
          ).toBeUndefined();
          if (hook.type === "command") {
            expect(hook.command?.trim().length).toBeGreaterThan(0);
            expect(hook.commandWindows).toBeDefined();
            expect((hook.commandWindows ?? "").trim().length).toBeGreaterThan(0);
            expect(hook.command).toContain("$PLUGIN_ROOT");
            expect(hook.command).not.toMatch(/(?:^|\s)CC_SETTINGS_HOME\s*=/);
            expect(hook.command).not.toContain(".claude");
            expect(hook.command).not.toMatch(/codex-verify|quota-steer/);
            expect(hook.commandWindows).toMatch(
              /["']%PLUGIN_ROOT%[\\/]src[\\/]scripts[\\/]codex-hook\.ts["']/i,
            );
            const posixTarget = hook.command?.match(/["'](src\/[a-z0-9_./-]+\.ts)["']/i)?.[1];
            const windowsTarget = hook.commandWindows?.match(
              /["'](src[\\/][a-z0-9_./\\-]+\.ts)["']/i,
            )?.[1];
            expect(posixTarget).toBeDefined();
            expect(windowsTarget?.replaceAll("\\", "/")).toBe(posixTarget);
            const posixArgs = hook.command?.slice(
              (hook.command?.indexOf(`"${posixTarget}"`) ?? -1) + (posixTarget?.length ?? 0) + 2,
            );
            const windowsNormalized = hook.commandWindows?.replaceAll("\\", "/") ?? "";
            const windowsArgs = windowsNormalized.slice(
              windowsNormalized.indexOf(`"${posixTarget}"`) + (posixTarget?.length ?? 0) + 2,
            );
            const expectedPosixArgs = posixArgs?.trim();
            expect(expectedPosixArgs).toBeDefined();
            expect(windowsArgs.trim()).toBe(expectedPosixArgs as string);
          }
          if (event === "SessionEnd") expect(hook.timeout).toBeLessThanOrEqual(3);
        }
      }
    }
  });
});

describe.skipIf(!codexCliAvailable())("Codex command policy", () => {
  const codex = Bun.which("codex");

  async function check(command: string[]): Promise<Record<string, unknown>> {
    if (!codex) throw new Error("codex executable unavailable");
    const child = Bun.spawn(
      [
        codex,
        "execpolicy",
        "check",
        "--rules",
        join(ROOT, "codex/rules/darkroom.rules"),
        ...command,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stdout] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  test("ships an execpolicy rule file", async () => {
    expect(
      (await readFile(join(ROOT, "codex/rules/darkroom.rules"), "utf8")).length,
    ).toBeGreaterThan(0);
  });

  test.skipIf(!codex)(
    "classifies destructive and read-only commands at the CLI boundary",
    async () => {
      expect((await check(["git", "push", "--force", "origin", "main"])).decision).toBe(
        "forbidden",
      );
      expect((await check(["git", "status", "--short"])).matchedRules).toEqual([]);
      expect((await check(["gh", "api", "--method", "DELETE", "repos/o/r"])).decision).toBe(
        "prompt",
      );
      expect((await check(["gh", "api", "repos/o/r", "--method", "DELETE"])).decision).toBe(
        "prompt",
      );
      for (const command of [
        ["git", "push", "origin", "main", "--force"],
        ["git", "push", "-uf", "origin", "main"],
        ["git", "push", "origin", "+main"],
        ["git", "restore", "."],
        ["git", "stash", "clear"],
        ["rm", "-rf", "."],
      ]) {
        const result = await check(command);
        expect(["prompt", "forbidden"], command.join(" ")).toContain(result.decision as string);
        expect((result.matchedRules as unknown[]).length, command.join(" ")).toBeGreaterThan(0);
      }
      for (const command of [
        ["git", "reset", "--hard", "HEAD~1"],
        ["git", "clean", "-fd"],
        ["git", "worktree", "remove", "--force", "path"],
        ["gh", "release", "delete", "v1.0.0"],
      ]) {
        expect((await check(command)).decision, command.join(" ")).toBe("allow");
      }
    },
  );
});

describe("standalone Codex workflow branches", () => {
  function standaloneSection(content: string): string {
    return content.match(/## Standalone Codex[^\n]*\n([\s\S]*?)(?=\n## |$)/i)?.[1] ?? "";
  }

  test.each([
    "skills/fix/SKILL.md",
    "skills/orchestrate/SKILL.md",
    "skills/dr-review/SKILL.md",
    "skills/land/SKILL.md",
    "skills/poke-holes/SKILL.md",
  ])("%s uses the current native agent lifecycle", async (path) => {
    const branch = standaloneSection(await readFile(join(ROOT, path), "utf8"));
    expect(branch.length).toBeGreaterThan(0);
    for (const name of [
      "spawn_agent",
      "followup_task",
      "send_message",
      "wait_agent",
      "interrupt_agent",
    ]) {
      expect(branch, `${path} must name ${name}`).toContain(name);
    }
    for (const obsoleteName of ["send_input", "resume_agent", "close_agent"]) {
      expect(branch, `${path} must not name obsolete ${obsoleteName}`).not.toContain(obsoleteName);
    }
  });

  test("orchestration uses native agents without invoking the bridge", async () => {
    const content = await readFile(join(ROOT, "skills/orchestrate/SKILL.md"), "utf8");
    const branch = content.match(/## Standalone Codex orchestration([\s\S]*?)(?=\n## |$)/i)?.[1];
    expect(branch).toBeDefined();
    expect(branch).toContain("spawn_agent");
    expect(branch).toMatch(/never invoke the Claude-to-Codex bridge/i);
  });

  test("the Codex adapter and every standalone skill branch omit obsolete lifecycle names", async () => {
    const paths = [
      "codex/AGENTS.append.md",
      "skills/fix/SKILL.md",
      "skills/orchestrate/SKILL.md",
      "skills/dr-review/SKILL.md",
      "skills/land/SKILL.md",
      "skills/poke-holes/SKILL.md",
    ];
    for (const path of paths) {
      const content = await readFile(join(ROOT, path), "utf8");
      const contract = path.startsWith("skills/") ? standaloneSection(content) : content;
      for (const obsolete of ["send_input", "resume_agent", "close_agent"]) {
        expect(contract, `${path} must not name obsolete ${obsolete}`).not.toContain(obsolete);
      }
    }
  });

  test("standalone Codex lifecycle guidance waits and reuses agents without close directives", async () => {
    const paths = [
      "codex/AGENTS.append.md",
      "skills/fix/SKILL.md",
      "skills/orchestrate/SKILL.md",
      "skills/dr-review/SKILL.md",
      "skills/land/SKILL.md",
      "skills/poke-holes/SKILL.md",
    ];
    const closeDirective =
      /\b(?:close(?:\s+it|\s+(?:the|that|a)\s+(?:agent|explorer|writer|worker|thread)|\s+(?:spawned|running)\s+(?:agent|worker|thread))|closing\s+(?:an?\s+|the\s+)?(?:agent|worker|thread))\b/i;
    for (const path of paths) {
      const content = await readFile(join(ROOT, path), "utf8");
      const contract = path.startsWith("skills/") ? standaloneSection(content) : content;
      expect(contract, `${path} directs Codex to close a spawned agent`).not.toMatch(
        closeDirective,
      );
      if (!contract.includes("spawn_agent")) continue;
      expect(contract, `${path} must wait for spawned work`).toContain("wait_agent");
      expect(contract, `${path} must reuse idle agents`).toContain("followup_task");
      expect(contract, `${path} must wait for completion or idle state`).toMatch(
        /(?:wait_agent[\s\S]{0,160}(?:finish|idle)|(?:finish|idle)[\s\S]{0,160}wait_agent)/i,
      );
    }
  });

  test.each([
    "skills/fix/SKILL.md",
    "skills/proof-of-work/SKILL.md",
    "skills/dr-review/SKILL.md",
    "skills/land/SKILL.md",
    "skills/poke-holes/SKILL.md",
  ])("%s explicitly avoids self-invoking the Claude-to-Codex bridge", async (path) => {
    const branch = standaloneSection(await readFile(join(ROOT, path), "utf8"));
    expect(branch.length).toBeGreaterThan(0);
    expect(branch).toMatch(/never spawn\s+`codex-verifier`/i);
    expect(branch).toMatch(/(?:never\s+run|never\s+call|or\s+call)\s+`codex-run\.ts`/i);
  });

  test("host-specific workflows keep their standalone Codex safety contracts", async () => {
    const [cc, bridge, freeze, autoresearch] = await Promise.all([
      readFile(join(ROOT, "skills/cc/SKILL.md"), "utf8"),
      readFile(join(ROOT, "skills/codex/SKILL.md"), "utf8"),
      readFile(join(ROOT, "skills/freeze/SKILL.md"), "utf8"),
      readFile(join(ROOT, "skills/autoresearch/SKILL.md"), "utf8"),
    ]);
    expect(cc).toContain("--target=codex");
    expect(standaloneSection(bridge)).toMatch(
      /Never recursively invoke `codex-run\.ts`|do not.*recurs/i,
    );
    expect(standaloneSection(freeze)).toMatch(/fail(?:s)? closed|refuse|stop/i);
    expect(standaloneSection(autoresearch)).toMatch(/fail(?:s)? closed|refuse|stop/i);
  });

  test("cc update trusts only the exact GitHub origin, HTTPS or SSH, before pull or setup", async () => {
    const cc = await readFile(join(ROOT, "skills/cc/SKILL.md"), "utf8");
    expect(cc).not.toMatch(/remote get-url origin[^\n]*grep/);
    expect(cc).toContain(
      '[ "$NORMALIZED_ORIGIN" = "https://github.com/darkroomengineering/cc-settings" ]',
    );
    const expression = cc.match(/NORMALIZED_ORIGIN=.*sed -E '([^']+)'/)?.[1];
    expect(expression).toBeDefined();

    const accepted = [
      "https://github.com/darkroomengineering/cc-settings",
      "https://github.com/darkroomengineering/cc-settings.git",
      "https://github.com/darkroomengineering/cc-settings/",
      "https://github.com/darkroomengineering/cc-settings.git/",
      "git@github.com:darkroomengineering/cc-settings.git",
      "git@github.com:darkroomengineering/cc-settings",
      "ssh://git@github.com/darkroomengineering/cc-settings.git",
    ];
    const rejected = [
      "https://evil.example/darkroomengineering/cc-settings",
      "https://github.com/darkroomengineering/cc-settings-extra",
      "https://github.com@evil.example/darkroomengineering/cc-settings",
      "https://evil.example/github.com/darkroomengineering/cc-settings",
      "https://github.com/darkroomengineering/cc-settings?ref=main",
      "https://github.com/darkroomengineering/cc-settings#main",
      "file:///tmp/cc-settings",
      "/tmp/cc-settings",
      "git@evil.example:darkroomengineering/cc-settings.git",
      "git@github.com:darkroomengineering/cc-settings-extra.git",
      "git@github.com.evil.example:darkroomengineering/cc-settings.git",
      "ssh://git@evil.example/darkroomengineering/cc-settings.git",
      "ssh://git@github.com:2222/darkroomengineering/cc-settings.git",
      "evil@github.com:darkroomengineering/cc-settings.git",
    ];
    const trusted = "https://github.com/darkroomengineering/cc-settings";
    const normalize = async (origin: string): Promise<string> => {
      const proc = Bun.spawn(["sed", "-E", expression as string], {
        stdin: new Blob([`${origin}\n`]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(exitCode, stderr).toBe(0);
      return stdout.trimEnd();
    };

    for (const origin of accepted) expect(await normalize(origin), origin).toBe(trusted);
    for (const origin of rejected) expect(await normalize(origin), origin).not.toBe(trusted);
    expect(cc.indexOf("remote get-url origin")).toBeLessThan(cc.indexOf("pull --ff-only origin"));
  });
});

// The pre-commit invariants hook sets CC_INVARIANTS_ONLY: this test drives the real
// Codex CLI for up to 60 s and is an install acceptance check, not a repo invariant.
// CI and the full suite still run it.
describe.skipIf(!codexCliAvailable() || process.env.CC_INVARIANTS_ONLY === "1")(
  "Codex CLI package acceptance",
  () => {
    const codex = Bun.which("codex");

    test.skipIf(!codex)(
      "the real CLI follows full, light, rollback, and uninstall plugin state",
      async () => {
        if (!codex) throw new Error("codex executable unavailable");
        const home = await mkdtemp(join(tmpdir(), "cc-codex-package-"));
        const codexHome = join(home, ".codex");
        try {
          await mkdir(codexHome, { recursive: true });
          const env = {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            CODEX_HOME: codexHome,
            CC_SKIP_DEPS: "1",
            CC_SKIP_SCHEDULE: "1",
            CC_SKIP_CODEX_CLI: "0",
            NO_COLOR: "1",
          };
          const run = async (command: string[]): Promise<string> => {
            const child = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
            const [exitCode, stdout, stderr] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ]);
            expect(exitCode, `${command.join(" ")}\n${stdout}\n${stderr}`).toBe(0);
            return stdout;
          };
          const installed = async (): Promise<
            Array<{ name?: string; installed?: boolean; enabled?: boolean }>
          > => {
            const parsed = JSON.parse(await run([codex, "plugin", "list", "--json"])) as {
              installed?: Array<{ name?: string; installed?: boolean; enabled?: boolean }>;
            };
            return parsed.installed ?? [];
          };

          await run(["bun", join(ROOT, "src/setup.ts"), `--source=${ROOT}`, "--target=codex"]);
          expect(await installed()).toContainEqual(
            expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
          );

          await run([
            "bun",
            join(ROOT, "src/setup.ts"),
            `--source=${ROOT}`,
            "--target=codex",
            "--light",
          ]);
          expect(await installed()).not.toContainEqual(
            expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
          );
          expect(
            JSON.parse(await readFile(join(codexHome, ".cc-settings-version"), "utf8")).profile,
          ).toBe("light");
          expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(false);
          expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(false);

          await run([
            "bun",
            join(ROOT, "src/setup.ts"),
            `--source=${ROOT}`,
            "--target=codex",
            "--rollback",
          ]);
          expect(await installed()).toContainEqual(
            expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
          );
          expect(
            JSON.parse(await readFile(join(codexHome, ".cc-settings-version"), "utf8")).profile,
          ).toBe("full");
          expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(true);
          expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(true);

          await run([
            "bun",
            join(ROOT, "src/setup.ts"),
            `--source=${ROOT}`,
            "--target=codex",
            "--uninstall",
          ]);
          expect(await installed()).not.toContainEqual(
            expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
          );
          expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      },
      { timeout: 60_000 },
    );
  },
);

// Both upstream manifests are hand-maintained by /cc sync. The scanner parses
// them with zod at run time, but CI only runs it on the network; this keeps a
// malformed version string from slipping past an offline test run.
describe("upstream manifests", () => {
  const SEMVER_RE = /^\d+\.\d+\.\d+$/;
  const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;

  test("claude-code manifest carries a semver version and ISO lastScan", async () => {
    const raw = JSON.parse(
      await readFile(join(ROOT, "upstream", "claude-code-manifest.json"), "utf8"),
    );
    expect(raw.claudeCodeVersion).toMatch(SEMVER_RE);
    expect(raw.lastScan).toMatch(ISO_RE);
  });

  test("codex manifest carries a semver version, ISO lastScan, and surfaces", async () => {
    const raw = JSON.parse(await readFile(join(ROOT, "upstream", "codex-manifest.json"), "utf8"));
    expect(raw.codexVersion).toMatch(SEMVER_RE);
    expect(raw.lastScan).toMatch(ISO_RE);
    expect(Array.isArray(raw.knownConfigSurfaces)).toBe(true);
    expect(raw.knownConfigSurfaces.length).toBeGreaterThan(0);
  });

  test("/cc sync documents both manifests", async () => {
    const skill = await readFile(join(ROOT, "skills", "cc", "SKILL.md"), "utf8");
    expect(skill).toContain("upstream/claude-code-manifest.json");
    expect(skill).toContain("upstream/codex-manifest.json");
    expect(skill).toContain("gh release view rust-v");
  });
});
