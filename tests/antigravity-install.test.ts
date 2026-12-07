import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { copyRuntimeManifest } from "../src/lib/codex-runtime.ts";
import { REPO } from "./support/codex-install.ts";
import { runInstall } from "./support/install-e2e.ts";

const STUB = `#!${process.execPath}
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
const [group, action, source] = process.argv.slice(2);
if (group !== "plugin") process.exit(2);
const installed = join(process.env.HOME, ".gemini/config/plugins/darkroom");
if (action === "validate") {
  const manifest = await Bun.file(join(source, "plugin.json")).json();
  if (manifest.name !== "darkroom") process.exit(3);
  console.log("Validation passed (stub)");
} else if (action === "install") {
  await mkdir(installed, { recursive: true });
  await cp(source, installed, { recursive: true, force: true });
} else if (action === "list") {
  console.log(JSON.stringify([{ path: installed, enabled: true }]));
} else if (action === "uninstall") {
  await rm(installed, { recursive: true });
} else {
  process.exit(4);
}
`;

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "cc-agy-install-"));
  const bin = join(home, "bin");
  const config = join(home, ".gemini", "config");
  const cliConfig = join(home, ".gemini", "antigravity-cli");
  const backups = join(home, ".gemini", "cc-settings", "backups");
  await mkdir(bin);
  const setup = async (args: string[] = [], target = "antigravity", expected = 0) => {
    const child = Bun.spawn(
      [process.execPath, join(REPO, "src/setup.ts"), `--target=${target}`, ...args],
      {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home, PATH: bin, CC_SKIP_DEPS: "1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, output + errors).toBe(expected);
    return output + errors;
  };
  return { home, bin, config, cliConfig, backups, setup };
}

test("global install upgrades and rolls back managed files while preserving user entries", async () => {
  const { home, config, cliConfig, setup } = await fixture();
  try {
    const skill = join(config, "skills", "audit", "SKILL.md");
    const managedRules = join(config, "rules", "darkroom-agents.md");
    await mkdir(join(config, "skills", "audit"), { recursive: true });
    await writeFile(skill, "Personal audit");
    await mkdir(cliConfig);
    await writeFile(
      join(config, "mcp_config.json"),
      JSON.stringify({
        mcpServers: { figma: { command: "personal-figma" } },
      }),
    );
    const settings = join(cliConfig, "settings.json");
    const userSettings = {
      editor: "custom",
      permissions: { deny: ["command(sudo)"], ask: ["command(git)"] },
    };
    await writeFile(settings, JSON.stringify(userSettings));

    const preview = await setup(["--dry-run"]);
    expect(preview).toContain(join(config, "hooks.json"));
    expect(existsSync(managedRules)).toBe(false);
    await setup();
    expect(await readFile(skill, "utf8")).toBe("Personal audit");
    expect(await Bun.file(join(config, "hooks.json")).json()).toHaveProperty("darkroom");
    expect(await Bun.file(join(config, "mcp_config.json")).json()).toMatchObject({
      mcpServers: { figma: { command: "personal-figma" }, context7: {} },
    });
    if (process.platform !== "win32") {
      expect((await Bun.file(settings).json()).permissions.deny).toContain(
        "command(git push --force)",
      );
    }

    const original = await readFile(managedRules, "utf8");
    // Same shipped package can be reinstalled from an updated checkout at the same version.
    const source = join(home, "updated");
    const { RUNTIME_SOURCE_FILES } = await import("../src/lib/codex-runtime-manifests.ts");
    const { ANTIGRAVITY_HOOK_TARGETS } = await import("../src/lib/antigravity-hooks.ts");
    const agents = [...new Bun.Glob("agents/*.md").scanSync({ cwd: REPO })];
    await copyRuntimeManifest(REPO, source, [
      ...new Set([
        ...RUNTIME_SOURCE_FILES,
        ...agents,
        ...Object.values(ANTIGRAVITY_HOOK_TARGETS),
        "AGENTS.md",
        "config/20-mcp.json",
        "config/30-permissions.json",
        "src/scripts/antigravity-hook.ts",
        "src/lib/installed-hook-runner.ts",
      ]),
    ]);
    await writeFile(join(source, "AGENTS.md"), "# Updated standards\n");
    await setup([`--source=${source}`]);
    expect(await readFile(managedRules, "utf8")).toContain("Updated standards");
    await setup(["--rollback"]);
    expect(await readFile(managedRules, "utf8")).toBe(original);

    await setup(["--uninstall"]);
    expect(existsSync(managedRules)).toBe(false);
    expect(existsSync(join(config, "hooks.json"))).toBe(false);
    expect(await readFile(skill, "utf8")).toBe("Personal audit");
    expect(await Bun.file(join(config, "mcp_config.json")).json()).toEqual({
      mcpServers: { figma: { command: "personal-figma" } },
    });
    expect(await Bun.file(settings).json()).toEqual(userSettings);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform === "win32")(
  "agy installs the plugin and can restore it after uninstall",
  async () => {
    const { home, bin, config, setup } = await fixture();
    try {
      await writeFile(join(bin, "agy"), STUB, { mode: 0o755 });
      const plugin = join(config, "plugins", "darkroom");
      expect(await setup(["--dry-run"])).toContain(plugin);
      const auto = await setup(["--dry-run"], "auto");
      expect(auto).toContain("Antigravity dry run");
      expect(await setup(["--dry-run", "--light"], "both")).not.toContain("Antigravity dry run");
      expect(await setup(["--dry-run", "--light"], "all")).toContain("Antigravity dry run");
      expect(await setup()).toContain("Validation passed (stub)");
      expect(existsSync(join(plugin, "hooks.json"))).toBe(true);
      expect(existsSync(join(config, "hooks.json"))).toBe(false);
      await setup(["--uninstall"]);
      expect(existsSync(plugin)).toBe(false);
      await setup(["--rollback"]);
      expect(existsSync(join(plugin, "hooks.json"))).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test("uninstall refuses to delete a modified owned rule", async () => {
  const { home, config, setup } = await fixture();
  try {
    await setup();
    const rule = resolve(config, "rules/darkroom-agents.md");
    await writeFile(rule, "Personal edits");
    expect(await setup(["--uninstall"], "antigravity", 1)).toContain(
      "differs from recorded ownership",
    );
    expect(await readFile(rule, "utf8")).toBe("Personal edits");
    expect(existsSync(join(config, "hooks.json"))).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("uninstall removes the deny array it added to an existing permissions object", async () => {
  const { home, cliConfig, setup } = await fixture();
  try {
    await mkdir(cliConfig, { recursive: true });
    const settings = join(cliConfig, "settings.json");
    const original = { permissions: { ask: ["command(git)"] } };
    await writeFile(settings, JSON.stringify(original));
    await setup();
    await setup(["--uninstall"]);
    expect(await Bun.file(settings).json()).toEqual(original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "all rolls back the three products to the same backup",
  async () => {
    const { home, bin, config } = await fixture();
    try {
      await writeFile(join(bin, "agy"), STUB, { mode: 0o755 });
      const paths = [
        join(home, ".claude", ".cc-settings-version"),
        join(home, ".codex", ".cc-settings-version"),
        join(config, "plugins", "darkroom", "plugin.json"),
      ];
      const managedClaudeSkill = join(home, ".claude", "skills", "share-learning", "SKILL.md");
      const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
      const installed = await runInstall(home, ["--light"], "all", env);
      expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
      for (const path of paths) expect(existsSync(path), path).toBe(true);
      const rolledBack = await runInstall(home, ["--rollback"], "all", env);
      expect(rolledBack.exitCode, rolledBack.stdout + rolledBack.stderr).toBe(0);
      expect(rolledBack.stdout).toContain("Antigravity restored from backup");
      for (const path of [managedClaudeSkill, ...paths.slice(1)]) {
        expect(existsSync(path), path).toBe(false);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);
