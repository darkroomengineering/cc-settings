import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { copyRuntimeManifest } from "../src/lib/codex-runtime.ts";
import { REPO } from "./support/codex-install.ts";
import { runInstall } from "./support/install-e2e.ts";

const STUB = `#!${process.execPath}
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
const [group, action, source] = process.argv.slice(2);
if (group !== "plugin") process.exit(2);
const installed = join(process.env.HOME, ".gemini/config/plugins/darkroom");
const interruption = process.env.CC_AGY_INTERRUPT;
if (action === "validate") {
  const manifest = await Bun.file(join(source, "plugin.json")).json();
  if (manifest.name !== "darkroom") process.exit(3);
  console.log("Validation passed (stub)");
} else if (action === "install") {
  await mkdir(installed, { recursive: true });
  if (interruption === action) {
    await cp(join(source, "plugin.json"), join(installed, "plugin.json"));
    process.kill(process.ppid, "SIGKILL");
  } else {
    await cp(source, installed, { recursive: true, force: true });
  }
} else if (action === "list") {
  console.log(JSON.stringify([{ path: installed, enabled: true }]));
} else if (action === "uninstall") {
  await rm(interruption === "partial-uninstall" ? join(installed, "hooks.json") : installed, {
    recursive: true,
    force: true,
  });
  if (interruption === action || interruption === "partial-uninstall") {
    process.kill(process.ppid, "SIGKILL");
  }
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
  const setup = async (
    args: string[] = [],
    target = "antigravity",
    expected = 0,
    extraEnv: Record<string, string> = {},
  ) => {
    const child = Bun.spawn(
      [process.execPath, join(REPO, "src/setup.ts"), `--target=${target}`, ...args],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PATH: bin,
          CC_SKIP_DEPS: "1",
          ...extraEnv,
        },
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

async function ageAbandonedLock(home: string) {
  const past = new Date(Date.now() - 11 * 60 * 1000);
  await utimes(join(home, ".gemini", "cc-settings", "install.lock"), past, past);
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
      { mode: 0o644 },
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
    const sentinel = join(home, ".gemini", "cc-settings", "installed.json");
    expect((await Bun.file(sentinel).json()).repo_path).toBe(resolve(REPO));
    expect(await readFile(skill, "utf8")).toBe("Personal audit");
    expect(await Bun.file(join(config, "hooks.json")).json()).toHaveProperty("darkroom");
    expect(await Bun.file(join(config, "mcp_config.json")).json()).toMatchObject({
      mcpServers: { figma: { command: "personal-figma" }, context7: {} },
    });
    if (process.platform !== "win32") {
      expect((await stat(join(config, "mcp_config.json"))).mode & 0o777).toBe(0o600);
      expect((await Bun.file(settings).json()).permissions.deny).toContain(
        "command(git push --force)",
      );
    }
    expect((await Bun.file(settings).json()).statusLine).toMatchObject({
      type: "command",
      command: expect.stringContaining("--host=antigravity"),
    });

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
    expect((await Bun.file(sentinel).json()).repo_path).toBe(resolve(source));
    expect(await readFile(managedRules, "utf8")).toContain("Updated standards");
    await setup(["--rollback"]);
    expect((await Bun.file(sentinel).json()).repo_path).toBe(resolve(REPO));
    expect(await readFile(managedRules, "utf8")).toBe(original);

    // Older sentinels without repo_path still parse and uninstall cleanly.
    const { repo_path: _omitted, ...legacyRelease } = await Bun.file(sentinel).json();
    await writeFile(sentinel, JSON.stringify(legacyRelease));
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
}, 120_000);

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
}, 120_000);

test("a repeated standalone uninstall keeps the installed release as the latest rollback", async () => {
  const { home, config, backups, setup } = await fixture();
  try {
    const rule = join(config, "rules", "darkroom-agents.md");
    await setup();
    if (process.platform !== "win32") {
      expect((await stat(join(config, "mcp_config.json"))).mode & 0o777).toBe(0o600);
    }
    const installed = await readFile(rule, "utf8");
    await setup(["--uninstall"]);
    const before = (await readdir(backups)).sort();
    await setup(["--uninstall"]);
    expect((await readdir(backups)).sort()).toEqual(before);
    await setup(["--rollback"]);
    expect(await readFile(rule, "utf8")).toBe(installed);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

for (const interruption of ["uninstall", "partial-uninstall"] as const) {
  test.skipIf(process.platform === "win32")(
    `rollback recovers a plugin after an interrupted ${interruption}`,
    async () => {
      const { home, bin, config, setup } = await fixture();
      try {
        await writeFile(join(bin, "agy"), STUB, { mode: 0o755 });
        const manifest = join(config, "plugins", "darkroom", "plugin.json");
        const hooks = join(config, "plugins", "darkroom", "hooks.json");
        await setup();
        const [installed, hookSettings] = await Promise.all([
          readFile(manifest, "utf8"),
          readFile(hooks, "utf8"),
        ]);
        await setup(["--uninstall"], "antigravity", 137, { CC_AGY_INTERRUPT: interruption });
        expect(existsSync(manifest)).toBe(interruption === "partial-uninstall");
        expect(existsSync(hooks)).toBe(false);
        await ageAbandonedLock(home);
        if (interruption === "partial-uninstall") {
          const edited = `${installed}\n`;
          await writeFile(manifest, edited);
          expect(await setup(["--rollback"], "antigravity", 1)).toContain(
            "differs from recorded ownership",
          );
          expect(await readFile(manifest, "utf8")).toBe(edited);
          await writeFile(manifest, installed);
        }
        await setup(["--rollback"]);
        expect(await readFile(manifest, "utf8")).toBe(installed);
        expect(await readFile(hooks, "utf8")).toBe(hookSettings);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

test.skipIf(process.platform === "win32")(
  "rollback recovers an interrupted upgrade from loose files to a partial plugin",
  async () => {
    const { home, bin, config, setup } = await fixture();
    try {
      const rule = join(config, "rules", "darkroom-agents.md");
      const plugin = join(config, "plugins", "darkroom", "plugin.json");
      const pluginHooks = join(config, "plugins", "darkroom", "hooks.json");
      const hooks = join(config, "hooks.json");
      await setup();
      const [installed, hookSettings] = await Promise.all([
        readFile(rule, "utf8"),
        readFile(hooks, "utf8"),
      ]);
      await writeFile(join(bin, "agy"), STUB, { mode: 0o755 });
      await setup([], "antigravity", 137, { CC_AGY_INTERRUPT: "install" });
      expect(existsSync(rule)).toBe(false);
      expect(existsSync(plugin)).toBe(true);
      expect(existsSync(pluginHooks)).toBe(false);
      await ageAbandonedLock(home);
      await setup(["--rollback"]);
      expect(existsSync(plugin)).toBe(false);
      expect(await readFile(rule, "utf8")).toBe(installed);
      expect(await readFile(hooks, "utf8")).toBe(hookSettings);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "the Claude and Antigravity install prints the command for its exact shared backup",
  async () => {
    const { home, bin, config, backups } = await fixture();
    try {
      await writeFile(join(bin, "agy"), STUB, { mode: 0o755 });
      const env = { PATH: [bin, "/usr/bin", "/bin"].join(delimiter) };
      const installed = await runInstall(home, ["--target=auto", "--light"], "claude", env);
      expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
      const [backup] = await readdir(backups);
      if (!backup) throw new Error("Antigravity did not create a backup");
      const rollbackFlag = `--rollback=${backup.slice(0, -5)}`;
      expect(installed.stdout).toContain(
        `bun src/setup.ts --target=claude-antigravity ${rollbackFlag}`,
      );
      expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
      const rolledBack = await runInstall(
        home,
        ["--target=claude-antigravity", rollbackFlag],
        "claude",
        env,
      );
      expect(rolledBack.exitCode, rolledBack.stdout + rolledBack.stderr).toBe(0);
      expect(existsSync(join(config, "plugins", "darkroom", "plugin.json"))).toBe(false);
      expect(existsSync(join(home, ".claude", "skills", "share-learning", "SKILL.md"))).toBe(false);

      const beforeUninstall = new Set(await readdir(backups));
      const uninstalled = await runInstall(home, ["--uninstall"], "claude-antigravity", env);
      expect(uninstalled.exitCode, uninstalled.stdout + uninstalled.stderr).toBe(0);
      const emptySnapshots = (await readdir(backups)).filter((id) => !beforeUninstall.has(id));
      expect(emptySnapshots).toHaveLength(1);
      expect(await Bun.file(join(backups, emptySnapshots[0] ?? "")).json()).toEqual({
        release: null,
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test("preserves a user-owned statusLine and detects edits to a managed statusLine", async () => {
  const { home, cliConfig, setup } = await fixture();
  try {
    await mkdir(cliConfig, { recursive: true });
    const settings = join(cliConfig, "settings.json");
    const customStatusLine = { type: "command", command: "~/.gemini/my-statusline.sh" };
    await writeFile(settings, JSON.stringify({ statusLine: customStatusLine }));
    await setup();
    expect((await Bun.file(settings).json()).statusLine).toEqual(customStatusLine);
    await setup(["--uninstall"]);
    expect(await Bun.file(settings).json()).toEqual({ statusLine: customStatusLine });

    // Remove user statusLine so cc-settings owns it, then edit it and verify uninstall stops.
    await rm(settings);
    await setup();
    const installed = await Bun.file(settings).json();
    expect(installed.statusLine.command).toContain("--host=antigravity");
    await writeFile(
      settings,
      JSON.stringify({ ...installed, statusLine: { type: "command", command: "edited" } }),
    );
    expect(await setup(["--uninstall"], "antigravity", 1)).toContain(
      "Antigravity managed entry was edited",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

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
}, 120_000);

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
