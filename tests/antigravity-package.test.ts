import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_RULE_BYTES,
  assertAntigravityRuleSize,
} from "../src/lib/antigravity-package.ts";
import { parseFrontmatter } from "../src/lib/frontmatter.ts";

const ROOT = join(import.meta.dir, "..");

test("the package carries the shared skills and agents, rules, hooks and MCP servers", async () => {
  const home = await mkdtemp(join(tmpdir(), "cc-agy-package-test-"));
  const destination = join(home, "plugin");
  try {
    const build = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import { buildAntigravityPackage } from "./src/lib/antigravity-package.ts"; await buildAntigravityPackage(Bun.argv[1], Bun.argv[2], "16.10.0", Bun.argv[2], Bun.argv[3]);',
        ROOT,
        destination,
        home,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CC_SKIP_DEPS: "1" },
      },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const read = (path: string) => readFile(join(destination, path), "utf8");
    expect(JSON.parse(await read("plugin.json"))).toMatchObject({ name: "darkroom" });
    expect(await read("rules/AGENTS.md")).toBe(await readFile(join(ROOT, "AGENTS.md"), "utf8"));
    expect(parseFrontmatter(await read("rules/darkroom-antigravity.md"))).toEqual({
      trigger: "always_on",
    });
    expect(await read("skills/codex/SKILL.md")).toBe(
      await readFile(join(ROOT, "skills/codex/SKILL.md"), "utf8"),
    );
    expect((await readdir(join(destination, "agents"))).sort()).toEqual(
      (await readdir(join(ROOT, "agents"))).sort(),
    );
    expect(parseFrontmatter(await read("agents/implementer.md"))).toEqual({
      name: "implementer",
      description: expect.any(String),
      mainAgent: false,
      subagent: true,
      tools: ["read_file", "write_file", "edit_file", "run_command", "manage_task"],
    });
    const hooks = JSON.parse(await read("hooks.json"));
    expect(hooks.darkroom.PreToolUse[0].hooks[0].command).toContain(
      join(destination, "src", "scripts", "antigravity-hook.ts"),
    );
    expect(existsSync(join(destination, "node_modules"))).toBe(false);
    expect(existsSync(join(destination, "package.json"))).toBe(false);
    expect(existsSync(join(destination, "bun.lock"))).toBe(false);
    const preview = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        `--config=${join(destination, "src/bunfig.toml")}`,
        join(destination, "src/scripts/audit-route.ts"),
      ],
      {
        cwd: home,
        env: { HOME: home, USERPROFILE: home, PATH: "" },
        stdin: Buffer.from(
          JSON.stringify({ performance: true, allowed: ["agy"], available: ["agy"] }),
        ),
      },
    );
    expect(preview.exitCode, preview.stderr.toString()).toBe(0);
    expect(JSON.parse(preview.stdout.toString()).performance.model).toBe("gemini-4-neon-high");
    expect(JSON.parse(await read("mcp_config.json"))).toEqual({
      mcpServers: {
        figma: { serverUrl: "https://mcp.figma.com/mcp" },
        context7: { serverUrl: "https://mcp.context7.com/mcp/oauth" },
        tldr: { command: "tldr-mcp", args: ["--project", "."] },
      },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("both Antigravity rules enforce the byte limit for multibyte text", () => {
  for (const path of ["rules/AGENTS.md", "rules/darkroom-antigravity.md"]) {
    const max = "é".repeat(ANTIGRAVITY_RULE_BYTES / 2);
    expect(() => assertAntigravityRuleSize(path, max)).not.toThrow();
    expect(() => assertAntigravityRuleSize(path, `${max}x`)).toThrow(
      `Antigravity rule ${path} is 24001 bytes (limit 24000)`,
    );
  }
});
