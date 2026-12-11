import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { claudeManagedAllowedPaths } from "../src/lib/claude-managed-files.ts";
import { autoUpdateLogPath, buildPlist, plistPath } from "../src/lib/schedule.ts";
import { INSTALL_TIMEOUT_MS, REPO, runInstall } from "./support/install-e2e.ts";
import { prependTestPath } from "./support/portable-process.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("install E2E — uninstall ownership", () => {
  test.skipIf(process.platform !== "darwin")(
    "a paired managed-absent Claude snapshot is a no-op until a later managed install exists",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-claude-managed-absent-"));
      const claudeDir = join(home, ".claude");
      const codexDir = join(home, ".codex");
      const plist = join(
        home,
        "Library",
        "LaunchAgents",
        "com.darkroom.cc-settings-autoupdate.plist",
      );
      const loaded = join(home, ".fake-launchctl-loaded");
      try {
        const bin = join(home, "bin");
        await Promise.all([mkdir(bin), mkdir(claudeDir)]);
        const launchctl = join(bin, "launchctl");
        await writeFile(
          launchctl,
          '#!/bin/sh\ncase "$1" in\n  print) if [ -e "$HOME/.fake-launchctl-loaded" ]; then exit 0; fi; printf \'Bad request.\\nCould not find service "com.darkroom.cc-settings-autoupdate" in domain for user gui: %s\\n\' "$(id -u)" >&2; exit 113;;\n  bootout) rm -f "$HOME/.fake-launchctl-loaded"; exit 0;;\n  bootstrap) touch "$HOME/.fake-launchctl-loaded"; exit 0;;\nesac\n',
        );
        await chmod(launchctl, 0o755);
        const scheduleEnv = {
          CC_SKIP_SCHEDULE: "0",
          CI: "false",
          PATH: prependTestPath(bin),
        };
        const settings = join(claudeDir, "settings.json");
        const globalConfig = join(home, ".claude.json");
        const personal = join(claudeDir, "personal.txt");
        await Promise.all([
          writeFile(settings, `${JSON.stringify({ personalSetting: "before" })}\n`),
          writeFile(globalConfig, `${JSON.stringify({ personalGlobal: "before" })}\n`),
          writeFile(personal, "personal before snapshot\n"),
        ]);
        const absentSnapshot = new Map(
          await Promise.all(
            [settings, globalConfig, personal, plist, loaded].map(
              async (path) => [path, await readFile(path).catch(() => null)] as const,
            ),
          ),
        );

        expect((await runInstall(home, ["--light"], "codex", scheduleEnv)).exitCode).toBe(0);
        expect((await runInstall(home, ["--uninstall"], "both", scheduleEnv)).exitCode).toBe(0);
        const claudeBackups = (await readdir(join(claudeDir, "backups")))
          .map((name) => name.match(/^backup-(.+)\.tar\.gz$/)?.[1])
          .filter((id): id is string => id !== undefined);
        const codexBackups = new Set(await readdir(join(codexDir, "backups", "cc-settings")));
        const backupId = claudeBackups.find((id) => codexBackups.has(id));
        expect(backupId).toBeDefined();
        const archive = join(claudeDir, "backups", `backup-${backupId}.tar.gz`);
        expect(JSON.parse(await readFile(`${archive}.state.json`, "utf8"))).toEqual(
          expect.objectContaining({ restore_scope: "managed-absent", present: [] }),
        );

        const immediate = await runInstall(home, [`--rollback=${backupId}`], "both", scheduleEnv);
        expect(immediate.exitCode, `${immediate.stdout}\n${immediate.stderr}`).toBe(0);
        for (const [path, bytes] of absentSnapshot) {
          const current = await readFile(path).catch(() => null);
          expect(current, path).toEqual(bytes);
        }

        const installClaude = await runInstall(home, ["--auto-update=on"], "claude", scheduleEnv);
        expect(installClaude.exitCode, `${installClaude.stdout}\n${installClaude.stderr}`).toBe(0);
        expect(existsSync(plist)).toBe(true);
        expect(existsSync(loaded)).toBe(true);
        const mergedSettings = JSON.parse(await readFile(settings, "utf8")) as Record<
          string,
          unknown
        >;
        mergedSettings.postSnapshot = "preserve";
        await writeFile(settings, `${JSON.stringify(mergedSettings, null, 2)}\n`);
        const afterPersonal = join(claudeDir, "personal-after.txt");
        await writeFile(afterPersonal, "personal after snapshot\n");

        const rollback = await runInstall(home, [`--rollback=${backupId}`], "both", scheduleEnv);
        expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
        expect(existsSync(join(claudeDir, ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(claudeDir, "CLAUDE.md"))).toBe(false);
        expect(existsSync(join(claudeDir, "src"))).toBe(false);
        expect(existsSync(plist)).toBe(false);
        expect(existsSync(loaded)).toBe(false);
        expect(await readFile(personal, "utf8")).toBe("personal before snapshot\n");
        expect(await readFile(afterPersonal, "utf8")).toBe("personal after snapshot\n");
        expect(JSON.parse(await readFile(settings, "utf8"))).toEqual(
          expect.objectContaining({ personalSetting: "before", postSnapshot: "preserve" }),
        );
        expect(JSON.parse(await readFile(globalConfig, "utf8"))).toEqual(
          expect.objectContaining({ personalGlobal: "before" }),
        );
        expect(existsSync(join(codexDir, ".cc-settings-version"))).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test("a managed-absent Claude install uninstalls without removing any files", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-migrate-only-uninstall-"));
    const claudeDir = join(home, ".claude");
    try {
      await mkdir(claudeDir);
      const personal = join(claudeDir, "personal.txt");
      await writeFile(personal, "keep me\n");

      const migrate = await runInstall(home, ["--migrate-only"], "claude");
      expect(migrate.exitCode, `${migrate.stdout}\n${migrate.stderr}`).toBe(0);
      const sentinel = JSON.parse(
        await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
      ) as Record<string, unknown>;
      expect(sentinel.managed_files_state).toBe("managed-absent");

      const uninstall = await runInstall(home, ["--uninstall"], "claude");
      expect(uninstall.exitCode, `${uninstall.stdout}\n${uninstall.stderr}`).toBe(0);
      expect(existsSync(join(claudeDir, ".cc-settings-version"))).toBe(false);
      expect(await readFile(personal, "utf8")).toBe("keep me\n");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 240_000);

  test("a modified currently owned Claude file blocks paired rollback before Codex mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-rollback-modified-claude-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    try {
      expect((await runInstall(home, ["--light"], "both")).exitCode).toBe(0);
      expect((await runInstall(home, ["--light"], "both")).exitCode).toBe(0);
      const claudeIds = (await readdir(join(claudeDir, "backups")))
        .map((name) => name.match(/^backup-(.+)\.tar\.gz$/)?.[1])
        .filter((id): id is string => id !== undefined);
      const codexIds = new Set(await readdir(join(codexDir, "backups", "cc-settings")));
      const backupId = claudeIds
        .filter((id) => codexIds.has(id))
        .sort()
        .at(-1);
      expect(backupId).toBeDefined();
      const modified = join(claudeDir, "skills", "share-learning", "SKILL.md");
      await writeFile(modified, "user modified currently owned skill\n");
      const tracked = [
        join(claudeDir, ".cc-settings-version"),
        modified,
        join(codexDir, ".cc-settings-version"),
        join(codexDir, "AGENTS.md"),
      ];
      const before = await Promise.all(tracked.map((path) => readFile(path)));

      const rollback = await runInstall(home, [`--rollback=${backupId}`], "both");

      expect(rollback.exitCode).not.toBe(0);
      expect(`${rollback.stdout}\n${rollback.stderr}`).toMatch(/modified managed content/i);
      expect(await Promise.all(tracked.map((path) => readFile(path)))).toEqual(before);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.skipIf(process.platform !== "darwin")(
    "missing product sentinels make combined uninstall preserve the unowned product exactly",
    async () => {
      const noClaudeSentinelHome = await mkdtemp(join(tmpdir(), "cc-e2e-no-claude-sentinel-"));
      const noCodexSentinelHome = await mkdtemp(join(tmpdir(), "cc-e2e-no-codex-sentinel-"));
      const seedUnownedClaude = async (home: string): Promise<Map<string, string>> => {
        const claude = join(home, ".claude");
        const plist = join(
          home,
          "Library",
          "LaunchAgents",
          "com.darkroom.cc-settings-autoupdate.plist",
        );
        const paths = [
          join(claude, "CLAUDE.md"),
          join(claude, "AGENTS.md"),
          join(claude, "skills", "fix", "SKILL.md"),
          join(claude, "settings.json"),
          join(home, ".claude.json"),
          plist,
          join(home, ".fake-launchctl-loaded"),
        ];
        await Promise.all([
          mkdir(join(claude, "skills", "fix"), { recursive: true }),
          mkdir(dirname(plist), { recursive: true }),
        ]);
        await Promise.all([
          writeFile(paths[0] as string, "# user CLAUDE lookalike\n"),
          writeFile(paths[1] as string, "# user AGENTS lookalike\n"),
          writeFile(paths[2] as string, "---\nname: fix\n---\nuser skill\n"),
          writeFile(
            paths[3] as string,
            `${JSON.stringify({ mcpServers: { context7: { command: "user-context7" } } })}\n`,
          ),
          writeFile(
            paths[4] as string,
            `${JSON.stringify({ mcpServers: { figma: { command: "user-figma" } } })}\n`,
          ),
          writeFile(paths[5] as string, "user launch agent bytes\n"),
          writeFile(paths[6] as string, "loaded\n"),
        ]);
        return new Map(
          await Promise.all(
            paths.map(async (path) => [path, (await readFile(path)).toString("base64")] as const),
          ),
        );
      };
      const fakeLaunchctlEnv = async (home: string): Promise<Record<string, string>> => {
        const bin = join(home, "bin");
        await mkdir(bin, { recursive: true });
        const launchctl = join(bin, "launchctl");
        await writeFile(
          launchctl,
          '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/.fake-launchctl-calls"\ncase "$1" in\n  print) [ -e "$HOME/.fake-launchctl-loaded" ] && exit 0; exit 1;;\n  bootout) rm -f "$HOME/.fake-launchctl-loaded"; exit 0;;\n  bootstrap) printf \'loaded\\n\' > "$HOME/.fake-launchctl-loaded"; exit 0;;\nesac\n',
        );
        await chmod(launchctl, 0o755);
        return {
          CC_SKIP_SCHEDULE: "0",
          CI: "false",
          PATH: prependTestPath(bin),
        };
      };
      const backupIds = async (
        home: string,
      ): Promise<{ claude: Set<string>; codex: Set<string> }> => ({
        claude: new Set(
          (await readdir(join(home, ".claude", "backups")).catch(() => []))
            .map((name) => name.match(/^backup-(.+)\.tar\.gz$/)?.[1])
            .filter((id): id is string => id !== undefined),
        ),
        codex: new Set(
          (await readdir(join(home, ".codex", "backups", "cc-settings")).catch(() => [])).filter(
            (name) => /^\d{14}-\d{3}-\d+-\d+$/.test(name),
          ),
        ),
      });
      try {
        expect((await runInstall(noClaudeSentinelHome, [], "codex")).exitCode).toBe(0);
        const claudeBefore = await seedUnownedClaude(noClaudeSentinelHome);
        const env = await fakeLaunchctlEnv(noClaudeSentinelHome);
        const idsBeforeCodexUninstall = await backupIds(noClaudeSentinelHome);
        const asymmetricUninstall = await runInstall(
          noClaudeSentinelHome,
          ["--uninstall"],
          "both",
          env,
        );
        expect(
          asymmetricUninstall.exitCode,
          `${asymmetricUninstall.stdout}\n${asymmetricUninstall.stderr}`,
        ).toBe(0);
        for (const [path, bytes] of claudeBefore) {
          expect((await readFile(path)).toString("base64")).toBe(bytes);
        }
        expect(existsSync(join(noClaudeSentinelHome, ".codex", ".cc-settings-version"))).toBe(
          false,
        );
        const launchctlCalls = await readFile(
          join(noClaudeSentinelHome, ".fake-launchctl-calls"),
          "utf8",
        );
        expect(launchctlCalls).toContain("print");
        expect(launchctlCalls).not.toMatch(/bootout|bootstrap/);
        const idsAfterCodexUninstall = await backupIds(noClaudeSentinelHome);
        const newClaudeIds = [...idsAfterCodexUninstall.claude].filter(
          (id) => !idsBeforeCodexUninstall.claude.has(id),
        );
        const newCodexIds = [...idsAfterCodexUninstall.codex].filter(
          (id) => !idsBeforeCodexUninstall.codex.has(id),
        );
        expect(newClaudeIds).toEqual(newCodexIds);
        expect(newClaudeIds).toHaveLength(1);
        expect((await runInstall(noClaudeSentinelHome, ["--rollback"], "both", env)).exitCode).toBe(
          0,
        );
        expect(existsSync(join(noClaudeSentinelHome, ".codex", ".cc-settings-version"))).toBe(true);
        for (const [path, bytes] of claudeBefore) {
          expect((await readFile(path)).toString("base64")).toBe(bytes);
        }
        expect(
          (await runInstall(noClaudeSentinelHome, ["--uninstall"], "both", env)).exitCode,
        ).toBe(0);
        const explicitPairs = await backupIds(noClaudeSentinelHome);
        const explicitId = [...explicitPairs.claude]
          .filter((id) => explicitPairs.codex.has(id))
          .sort()
          .at(-1);
        expect(explicitId).toBeDefined();
        expect(
          (await runInstall(noClaudeSentinelHome, [`--rollback=${explicitId}`], "both", env))
            .exitCode,
        ).toBe(0);
        expect(existsSync(join(noClaudeSentinelHome, ".codex", ".cc-settings-version"))).toBe(true);

        expect((await runInstall(noCodexSentinelHome)).exitCode).toBe(0);
        const codexPaths = [
          join(noCodexSentinelHome, ".codex", "AGENTS.md"),
          join(noCodexSentinelHome, ".codex", "darkroom", "source", "personal.txt"),
        ];
        await mkdir(dirname(codexPaths[1] as string), { recursive: true });
        await Promise.all([
          writeFile(codexPaths[0] as string, "unowned Codex instructions\n"),
          writeFile(codexPaths[1] as string, "unowned Codex source\n"),
        ]);
        const codexBefore = new Map(
          await Promise.all(
            codexPaths.map(
              async (path) => [path, (await readFile(path)).toString("base64")] as const,
            ),
          ),
        );
        const idsBeforeClaudeUninstall = await backupIds(noCodexSentinelHome);
        expect((await runInstall(noCodexSentinelHome, ["--uninstall"], "both")).exitCode).toBe(0);
        for (const [path, bytes] of codexBefore) {
          expect((await readFile(path)).toString("base64")).toBe(bytes);
        }
        expect(existsSync(join(noCodexSentinelHome, ".claude", ".cc-settings-version"))).toBe(
          false,
        );
        const idsAfterClaudeUninstall = await backupIds(noCodexSentinelHome);
        const newClaudePairIds = [...idsAfterClaudeUninstall.claude].filter(
          (id) => !idsBeforeClaudeUninstall.claude.has(id),
        );
        const newEmptyCodexIds = [...idsAfterClaudeUninstall.codex].filter(
          (id) => !idsBeforeClaudeUninstall.codex.has(id),
        );
        expect(newClaudePairIds).toEqual(newEmptyCodexIds);
        expect(newClaudePairIds).toHaveLength(1);
        const claudeRollback = await runInstall(noCodexSentinelHome, ["--rollback"], "both");
        expect(claudeRollback.exitCode, `${claudeRollback.stdout}\n${claudeRollback.stderr}`).toBe(
          0,
        );
        expect(existsSync(join(noCodexSentinelHome, ".claude", ".cc-settings-version"))).toBe(true);
        for (const [path, bytes] of codexBefore) {
          expect((await readFile(path)).toString("base64")).toBe(bytes);
        }
      } finally {
        await Promise.all([
          rm(noClaudeSentinelHome, { recursive: true, force: true }),
          rm(noCodexSentinelHome, { recursive: true, force: true }),
        ]);
      }
    },
    240_000,
  );

  test.each([
    ["malformed JSON", "{not json", "claude"],
    ["primitive", "42", "claude"],
    ["array", "[]", "claude"],
    ["invalid profile", JSON.stringify({ profile: "custom" }), "claude"],
    ["non-object mcp_written", JSON.stringify({ mcp_written: [] }), "claude"],
    ["non-object managed_files", JSON.stringify({ managed_files: [] }), "claude"],
    ["invalid managed hash", JSON.stringify({ managed_files: { "agents/a.md": "bad" } }), "claude"],
    [
      "unsafe managed path",
      JSON.stringify({ managed_files: { "../escape": "a".repeat(64) } }),
      "both",
    ],
  ] as const)(
    "strict sentinel rejects %s before uninstall mutates either product",
    async (_label, sentinelBytes, target) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-strict-sentinel-"));
      const claudeDir = join(home, ".claude");
      const codexDir = join(home, ".codex");
      try {
        await Promise.all([
          mkdir(claudeDir, { recursive: true }),
          mkdir(codexDir, { recursive: true }),
        ]);
        const sentinelPath = join(claudeDir, ".cc-settings-version");
        const personalPath = join(claudeDir, "personal.txt");
        const codexMarker = join(codexDir, "personal.txt");
        await Promise.all([
          writeFile(sentinelPath, sentinelBytes),
          writeFile(personalPath, "claude exact bytes\n"),
          writeFile(codexMarker, "codex exact bytes\n"),
        ]);

        const result = await runInstall(home, ["--uninstall"], target);
        expect(result.exitCode).not.toBe(0);
        expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
        expect(await readFile(personalPath, "utf8")).toBe("claude exact bytes\n");
        expect(await readFile(codexMarker, "utf8")).toBe("codex exact bytes\n");
        expect(existsSync(join(claudeDir, "tmp"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test(
    "uninstall removes the Claude footprint while preserving user files and backup history",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-uninstall-"));
      const claudeDir = join(home, ".claude");
      const userSettings = { personalSetting: "keep exactly" };
      const userClaudeJson = {
        mcpServers: {
          personal: { command: "personal-mcp", args: ["--keep"] },
        },
      };
      const personalFiles = new Map([
        [join(claudeDir, "agents", "personal.md"), "personal agent\nsecond line\n"],
        [join(claudeDir, "rules", "personal.md"), "# personal rule\n"],
        [join(claudeDir, "skills", "personal", "SKILL.md"), "# Personal skill\n"],
        [join(claudeDir, "output-styles", "personal.md"), "personal style bytes\n"],
      ]);

      try {
        await mkdir(claudeDir, { recursive: true });
        await writeFile(join(claudeDir, "settings.json"), `${JSON.stringify(userSettings)}\n`);
        await writeFile(join(home, ".claude.json"), `${JSON.stringify(userClaudeJson)}\n`);

        const install = await runInstall(home);
        if (install.exitCode !== 0) {
          throw new Error(
            `full installer failed (${install.exitCode})\nstdout:\n${install.stdout}\nstderr:\n${install.stderr}`,
          );
        }

        const backupsDir = join(claudeDir, "backups");
        const backupsBefore = await readdir(backupsDir);
        expect(backupsBefore.length).toBeGreaterThan(0);

        const sentinelPath = join(claudeDir, ".cc-settings-version");
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_files?: Record<string, string>;
        };
        expect(Object.keys(sentinel.managed_files ?? {}).length).toBeGreaterThan(0);
        for (const [path, hash] of Object.entries(sentinel.managed_files ?? {})) {
          expect(path.startsWith("/")).toBe(false);
          expect(path.split(/[\\/]+/)).not.toContain("..");
          expect(hash).toMatch(/^[a-f0-9]{64}$/);
        }

        for (const [path, bytes] of personalFiles) {
          await mkdir(resolve(path, ".."), { recursive: true });
          await writeFile(path, bytes);
        }

        const driftedRule = join(claudeDir, "rules", "future-source.md");
        const driftedRuleBytes = "# newer source-owned name, not owned by this sentinel\n";
        await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);
        await writeFile(driftedRule, driftedRuleBytes);

        const claudeJson = JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as {
          mcpServers: Record<string, unknown>;
        };
        const userFigma = { type: "http", url: "https://user.example/mcp" };
        claudeJson.mcpServers.figma = userFigma;
        await writeFile(join(home, ".claude.json"), `${JSON.stringify(claudeJson)}\n`);

        for (const managedPath of [
          "CLAUDE.md",
          "AGENTS.md",
          "src",
          ".cc-settings-version",
          "agents/reviewer.md",
          "skills/fix/SKILL.md",
          "rules/security.md",
          "output-styles/darkroom.md",
        ]) {
          expect(existsSync(join(claudeDir, managedPath)), `${managedPath} must be installed`).toBe(
            true,
          );
        }

        const uninstall = await runInstall(home, ["--uninstall"]);
        if (uninstall.exitCode !== 0) {
          throw new Error(
            `uninstall failed (${uninstall.exitCode})\nstdout:\n${uninstall.stdout}\nstderr:\n${uninstall.stderr}`,
          );
        }

        for (const managedPath of [
          "CLAUDE.md",
          "AGENTS.md",
          "src",
          ".cc-settings-version",
          "agents/reviewer.md",
          "skills/fix",
          "rules/security.md",
          "output-styles/darkroom.md",
        ]) {
          expect(existsSync(join(claudeDir, managedPath)), `${managedPath} must be removed`).toBe(
            false,
          );
        }
        for (const [path, bytes] of personalFiles) {
          expect(await readFile(path, "utf8")).toBe(bytes);
        }
        expect(await readFile(driftedRule, "utf8")).toBe(driftedRuleBytes);

        expect(JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"))).toEqual(
          userSettings,
        );
        expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8"))).toEqual({
          mcpServers: { ...userClaudeJson.mcpServers, figma: userFigma },
        });
        expect(await readdir(backupsDir)).toEqual(backupsBefore);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 90_000 },
  );

  test.each([
    ["projects/user-data.json", "claude"],
    ["output-styles/personal.md", "both"],
    ["skills/personal/SKILL.md", "claude"],
  ] as const)(
    "uninstall rejects correctly hashed but unmanaged sentinel path %s for target %s",
    async (relativePath, target) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-unmanaged-sentinel-path-"));
      const claudeDir = join(home, ".claude");
      try {
        expect((await runInstall(home)).exitCode).toBe(0);
        const sentinelPath = join(claudeDir, ".cc-settings-version");
        const personalPath = join(claudeDir, relativePath);
        const personalBytes = `personal bytes for ${relativePath}\n`;
        await mkdir(resolve(personalPath, ".."), { recursive: true });
        await writeFile(personalPath, personalBytes);
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_files: Record<string, string>;
        };
        sentinel.managed_files[relativePath] = new Bun.CryptoHasher("sha256")
          .update(personalBytes)
          .digest("hex");
        const sentinelBytes = `${JSON.stringify(sentinel, null, 2)}\n`;
        await writeFile(sentinelPath, sentinelBytes);
        const managedAgent = join(claudeDir, "agents", "implementer.md");
        const managedAgentBytes = await readFile(managedAgent, "utf8");

        const result = await runInstall(home, ["--uninstall"], target);
        expect(result.exitCode).not.toBe(0);
        expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
        expect(await readFile(personalPath, "utf8")).toBe(personalBytes);
        expect(await readFile(managedAgent, "utf8")).toBe(managedAgentBytes);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each(["full", "light"] as const)(
    "%s sentinel rejects every incomplete managed_files map and accepts the exact map",
    async (profile) => {
      const home = await mkdtemp(join(tmpdir(), `cc-e2e-managed-map-${profile}-`));
      const claudeDir = join(home, ".claude");
      try {
        expect((await runInstall(home, profile === "light" ? ["--light"] : [])).exitCode).toBe(0);
        const sentinelPath = join(claudeDir, ".cc-settings-version");
        const original = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_files: Record<string, string>;
        };
        const paths = Object.keys(original.managed_files);
        expect(paths).toEqual(
          expect.arrayContaining([
            ".cc-settings-hooks-fingerprint",
            ".cc-settings-src-manifest",
            "src/setup.ts",
          ]),
        );
        if (profile === "full") expect(paths).toContain(".cc-settings-baseline.json");
        const representative = paths.find((path) => existsSync(join(claudeDir, path)));
        expect(representative).toBeDefined();
        const managedPath = join(claudeDir, representative as string);
        const managedBytes = await readFile(managedPath, "utf8");
        for (const missing of [null, ...paths]) {
          const managed_files =
            missing === null
              ? {}
              : Object.fromEntries(
                  Object.entries(original.managed_files).filter(([path]) => path !== missing),
                );
          const mutatedBytes = `${JSON.stringify({ ...original, managed_files }, null, 2)}\n`;
          await writeFile(sentinelPath, mutatedBytes);
          const uninstall = await runInstall(home, ["--uninstall"]);
          expect(uninstall.exitCode, `missing ${missing ?? "all"}`).not.toBe(0);
          expect(await readFile(sentinelPath, "utf8")).toBe(mutatedBytes);
          expect(await readFile(managedPath, "utf8")).toBe(managedBytes);
        }
        await writeFile(sentinelPath, `${JSON.stringify(original, null, 2)}\n`);
        expect((await runInstall(home, ["--uninstall"])).exitCode).toBe(0);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    300_000,
  );

  test("legacy absent managed_files fails closed before uninstall mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-null-managed-map-"));
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      const sentinelPath = join(home, ".claude", ".cc-settings-version");
      const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as Record<string, unknown>;
      delete sentinel.managed_files;
      const sentinelBytes = `${JSON.stringify(sentinel, null, 2)}\n`;
      await writeFile(sentinelPath, sentinelBytes);
      const managedPath = join(home, ".claude", "agents", "implementer.md");
      const managedBytes = await readFile(managedPath, "utf8");
      const uninstall = await runInstall(home, ["--uninstall"]);
      expect(uninstall.exitCode).not.toBe(0);
      expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
      expect(await readFile(managedPath, "utf8")).toBe(managedBytes);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test("an older Claude managed-file subset upgrades only when the newly managed path is absent", async () => {
    const absentHome = await mkdtemp(join(tmpdir(), "cc-e2e-claude-upgrade-absent-"));
    const liveHome = await mkdtemp(join(tmpdir(), "cc-e2e-claude-upgrade-live-"));
    try {
      for (const [home, removeLivePath, target] of [
        [absentHome, true, "claude"],
        [liveHome, false, "both"],
      ] as const) {
        expect((await runInstall(home, [], target)).exitCode).toBe(0);
        const claudeDir = join(home, ".claude");
        const sentinelPath = join(claudeDir, ".cc-settings-version");
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_files: Record<string, string>;
        };
        const previousPaths = await claudeManagedAllowedPaths(REPO, "full", 1);
        const newlyManaged = Object.keys(sentinel.managed_files).filter(
          (path) => !previousPaths.has(path),
        );
        expect(newlyManaged.sort()).toEqual(
          [
            "agents/browser.md",
            "agents/linear.md",
            "docs/README.md",
            "docs/antigravity.md",
            "docs/claude-vs-codex.md",
            "docs/engine-routing.md",
            "docs/first-session.md",
            "docs/hooks-guide.md",
            "docs/motion-reference.md",
            "docs/performance-reference.md",
            "docs/skills.md",
            "docs/system-overview.md",
            "docs/troubleshooting.md",
            "profiles/android.md",
            "profiles/durable-agents.md",
            "profiles/native-apps.md",
            "profiles/swift.md",
            "rules/android-design.md",
            "rules/apple-design.md",
            "rules/code-shape.md",
            "rules/design.md",
            "rules/releases.md",
            "rules/swift-animation.md",
            "rules/swift.md",
            "rules/windows-design.md",
            "rules/writing.md",
            "skills/audit/references/bundle-attribution.py",
            "skills/audit/references/codebase.md",
            "skills/audit/references/debt.md",
            "skills/audit/references/docs.md",
            "skills/audit/references/full.md",
            "skills/audit/references/motion.md",
            "skills/audit/references/net-capture.mjs",
            "skills/audit/references/performance-playbook.md",
            "skills/audit/references/performance.md",
            "skills/audit/references/platform-checks.md",
            "skills/audit/references/platform.md",
            "skills/audit/references/process.md",
            "skills/audit/references/seo.md",
            "skills/audit/references/state-machines.md",
            "skills/audit/references/state.md",
            "skills/audit/references/test-audit.md",
            "skills/audit/references/tests.md",
            "skills/audit/references/threat-model.md",
            "skills/autoresearch/RESEARCH-FORMAT.md",
            "skills/case-study/SKILL.md",
            "skills/case-study/examples/clips-template.txt",
            "skills/case-study/examples/design-template.json",
            "skills/case-study/examples/play-template.js",
            "skills/case-study/examples/recipe-template.js",
            "skills/case-study/examples/soundtrack-spec.json",
            "skills/case-study/examples/transition-anatomy.js",
            "skills/case-study/examples/type-on-black.js",
            "skills/case-study/references/asset-export.md",
            "skills/case-study/references/blender.md",
            "skills/case-study/references/board.md",
            "skills/case-study/references/capture-recipes.md",
            "skills/case-study/references/faux-ui.md",
            "skills/case-study/references/gotchas.md",
            "skills/case-study/scripts/blender/chapters_lib.py",
            "skills/case-study/scripts/blender/common.py",
            "skills/case-study/scripts/blender/encode.sh",
            "skills/case-study/scripts/blender/turntable.py",
            "skills/case-study/scripts/browser/boot.js",
            "skills/case-study/scripts/browser/cdp.js",
            "skills/case-study/scripts/browser/chrome.sh",
            "skills/case-study/scripts/browser/click.js",
            "skills/case-study/scripts/browser/cold.js",
            "skills/case-study/scripts/browser/fakedata.js",
            "skills/case-study/scripts/browser/film.js",
            "skills/case-study/scripts/browser/goto.js",
            "skills/case-study/scripts/browser/hold.js",
            "skills/case-study/scripts/browser/hook.js",
            "skills/case-study/scripts/browser/instances.js",
            "skills/case-study/scripts/browser/interact.js",
            "skills/case-study/scripts/browser/layers.js",
            "skills/case-study/scripts/browser/leakcheck.js",
            "skills/case-study/scripts/browser/map.js",
            "skills/case-study/scripts/browser/netguard.js",
            "skills/case-study/scripts/browser/origin-swap.js",
            "skills/case-study/scripts/browser/prelude.js",
            "skills/case-study/scripts/browser/rec.js",
            "skills/case-study/scripts/browser/solo.js",
            "skills/case-study/scripts/browser/specimens.js",
            "skills/case-study/scripts/browser/spin.js",
            "skills/case-study/scripts/browser/timers.js",
            "skills/case-study/scripts/browser/tokens.js",
            "skills/case-study/scripts/media/cut_film.sh",
            "skills/case-study/scripts/media/drive_upload.sh",
            "skills/case-study/scripts/media/enc_web.sh",
            "skills/case-study/scripts/media/export_sounds.sh",
            "skills/case-study/scripts/media/export_svgs.js",
            "skills/case-study/scripts/media/frames2mp4.sh",
            "skills/case-study/scripts/media/join_takes.py",
            "skills/case-study/scripts/media/sheet.sh",
            "skills/case-study/scripts/media/soundtrack.py",
            "skills/case-study/scripts/media/theatre_history.py",
            "skills/cc/references/update-restart.md",
            "skills/dr-review/SKILL.md",
            "skills/fleet/SKILL.md",
            "skills/land/SKILL.md",
            "skills/orchestrate/references/verification-check.md",
            "skills/poke-holes/SKILL.md",
            "skills/proof-of-work/references/browsee.md",
            "skills/proof-of-work/references/native.md",
            "skills/proof-of-work/references/offscreen.md",
            "skills/proof-of-work/references/verify-app-template.md",
            "skills/proof-of-work/scripts/offscreen.m",
            "skills/proof-of-work/scripts/offscreen.sh",
            "skills/research-sources/LICENSE",
            "skills/research-sources/SKILL.md",
            "skills/research-sources/references/appstore.md",
            "skills/research-sources/references/hn.md",
            "skills/research-sources/references/linkedin.md",
            "skills/research-sources/references/reddit.md",
            "skills/research-sources/references/x.md",
            "skills/research-sources/references/youtube.md",
            "skills/retro/references/prs.md",
            "skills/stories/SKILL.md",
            "skills/stories/references/closing-comment.md",
            "skills/stories/references/kickoff.md",
            "skills/stories/references/qa-checklist.md",
            "skills/stories/references/ticket.md",
            "src/bunfig.toml",
            "src/hooks/agent-priority.ts",
            "src/hooks/ask-gate.ts",
            "src/hooks/browser-close.ts",
            "src/hooks/browser-guard.ts",
            "src/hooks/cache-cold.ts",
            "src/hooks/config-guard.ts",
            "src/hooks/dispatch-handlers.ts",
            "src/hooks/dispatch.ts",
            "src/hooks/knowledge-hint.ts",
            "src/hooks/linear-gate.ts",
            "src/hooks/model-switch-guard.ts",
            "src/hooks/session-worktrees.ts",
            "src/hooks/spawn-cap.ts",
            "src/hooks/sync-reminder.ts",
            "src/hooks/test-protect.ts",
            "src/hooks/visual-proof.ts",
            "src/hooks/worktree-cow.ts",
            "src/lib/antigravity-hooks.ts",
            "src/lib/antigravity-install.ts",
            "src/lib/antigravity-package.ts",
            "src/lib/antigravity-settings.ts",
            "src/lib/antigravity-state.ts",
            "src/lib/audit-routing.ts",
            "src/lib/autoresearch.ts",
            "src/lib/cache-cold.ts",
            "src/lib/claude-bridge.ts",
            "src/lib/claude-install-ownership.ts",
            "src/lib/claude-install-settings.ts",
            "src/lib/claude-managed-file-manifests.ts",
            "src/lib/claude-managed-files.ts",
            "src/lib/claude-rollback-validation.ts",
            "src/lib/codex-backup.ts",
            "src/lib/codex-install-state.ts",
            "src/lib/codex-native-agents.ts",
            "src/lib/codex-plugin.ts",
            "src/lib/codex-runtime-manifests.ts",
            "src/lib/codex-runtime.ts",
            "src/lib/codex-skill-budget.ts",
            "src/lib/copilot-instructions.ts",
            "src/lib/cow-worktree.ts",
            "src/lib/generated/current-manifests.ts",
            "src/lib/git-transport.ts",
            "src/lib/hook-frequency.ts",
            "src/lib/hooks-block.ts",
            "src/lib/hooks-doc.ts",
            "src/lib/install-lifecycle.ts",
            "src/lib/install-source-inventory.ts",
            "src/lib/install-types.ts",
            "src/lib/installed-hook-runner.ts",
            "src/lib/jev.ts",
            "src/lib/knowledge-hint.ts",
            "src/lib/needs-me.ts",
            "src/lib/personal-overrides.ts",
            "src/lib/process-tree.ts",
            "src/lib/prose-question.ts",
            "src/lib/rsrc.ts",
            "src/lib/swiftlint-default.yml",
            "src/lib/sync-targets.ts",
            "src/lib/token-usage.ts",
            "src/lib/update-resume.ts",
            "src/schemas/knowledge-index.ts",
            "src/schemas/personal-overrides.ts",
            "src/schemas/sync-targets.ts",
            "src/scripts/antigravity-hook.ts",
            "src/scripts/audit-route.ts",
            "src/scripts/autoresearch-round.ts",
            "src/scripts/browser-signin.ts",
            "src/scripts/claude-run.ts",
            "src/scripts/codex-skill-budget.ts",
            "src/scripts/drive.ts",
            "src/scripts/emit-manifests.ts",
            "src/scripts/gen-hooks-doc.ts",
            "src/scripts/git-transport.ts",
            "src/scripts/grade-findings.ts",
            "src/scripts/hook-bench.ts",
            "src/scripts/hook-report.ts",
            "src/scripts/independent-review.ts",
            "src/scripts/migrate-legacy-codex-skills.ts",
            "src/scripts/needs-me.ts",
            "src/scripts/pr-retro.ts",
            "src/scripts/process-lease.ts",
            "src/scripts/token-report.ts",
            "src/scripts/worktrees-stale.ts",
          ].sort(),
        );
        for (const path of newlyManaged) delete sentinel.managed_files[path];
        (sentinel as Record<string, unknown>).managed_files_manifest_version = 1;
        const sentinelBytes = `${JSON.stringify(sentinel, null, 2)}\n`;
        await writeFile(sentinelPath, sentinelBytes);
        const omittedPaths = newlyManaged.map((path) => join(claudeDir, path));
        const originalBytes = await Promise.all(omittedPaths.map((path) => readFile(path, "utf8")));
        if (removeLivePath) {
          await Promise.all(omittedPaths.map((path) => rm(path)));
        }
        const codexPaths =
          target === "both"
            ? [
                join(home, ".codex", ".cc-settings-version"),
                join(home, ".codex", "AGENTS.md"),
                join(home, ".codex", "agents", "implementer.toml"),
                join(home, ".codex", "rules", "darkroom.rules"),
              ]
            : [];
        const codexBefore = new Map(
          await Promise.all(codexPaths.map(async (path) => [path, await readFile(path)] as const)),
        );

        const upgrade = await runInstall(home, [], target);
        if (removeLivePath) {
          expect(upgrade.exitCode, `${upgrade.stdout}\n${upgrade.stderr}`).toBe(0);
          const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
            managed_files: Record<string, string>;
          };
          for (const [index, path] of newlyManaged.entries()) {
            expect(upgraded.managed_files[path]).toMatch(/^[a-f0-9]{64}$/);
            expect(await readFile(omittedPaths[index] as string, "utf8")).toBe(
              originalBytes[index] as string,
            );
          }
        } else {
          expect(upgrade.exitCode).not.toBe(0);
          expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
          for (const [index, path] of omittedPaths.entries()) {
            expect(await readFile(path, "utf8")).toBe(originalBytes[index] as string);
          }
          for (const [path, bytes] of codexBefore) {
            expect(await readFile(path), path).toEqual(bytes);
          }
        }
      }
    } finally {
      await Promise.all([
        rm(absentHome, { recursive: true, force: true }),
        rm(liveHome, { recursive: true, force: true }),
      ]);
    }
  }, 240_000);

  test("unsafe managed_files paths abort uninstall without touching managed state", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-uninstall-unsafe-"));
    const claudeDir = join(home, ".claude");
    try {
      const install = await runInstall(home);
      expect(install.exitCode).toBe(0);
      const sentinelPath = join(claudeDir, ".cc-settings-version");
      const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
      };
      sentinel.managed_files["../escape"] = "0".repeat(64);
      const sentinelBytes = `${JSON.stringify(sentinel, null, 2)}\n`;
      await writeFile(sentinelPath, sentinelBytes);
      const managedPath = join(claudeDir, "agents", "reviewer.md");
      const managedBytes = await readFile(managedPath, "utf8");

      const uninstall = await runInstall(home, ["--uninstall"]);
      expect(uninstall.exitCode).not.toBe(0);
      expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
      expect(await readFile(managedPath, "utf8")).toBe(managedBytes);
      expect(existsSync(join(home, "escape"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("both-target light rollback restores full Claude ownership before clean uninstall", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-both-rollback-uninstall-"));
    const claudeDir = join(home, ".claude");
    const personalPath = join(claudeDir, "agents", "personal.md");
    const userSettings = { personalSetting: "keep" };
    const userClaudeJson = {
      mcpServers: { personal: { command: "personal-mcp", args: ["--keep"] } },
    };
    try {
      await mkdir(join(claudeDir, "agents"), { recursive: true });
      await Promise.all([
        writeFile(join(claudeDir, "settings.json"), `${JSON.stringify(userSettings)}\n`),
        writeFile(join(home, ".claude.json"), `${JSON.stringify(userClaudeJson)}\n`),
      ]);

      const full = await runInstall(home, [], "both");
      expect(full.exitCode).toBe(0);
      expect(existsSync(join(claudeDir, ".cc-settings-baseline.json"))).toBe(true);
      await writeFile(personalPath, "personal exact bytes\n");
      expect(
        (await readFile(join(claudeDir, ".cc-settings-version"), "utf8")).length,
      ).toBeGreaterThan(0);

      const light = await runInstall(home, ["--light"], "both");
      expect(light.exitCode).toBe(0);
      expect(
        JSON.parse(await readFile(join(claudeDir, ".cc-settings-version"), "utf8")).profile,
      ).toBe("light");
      const lightSentinel = JSON.parse(
        await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
      ) as { managed_files: Record<string, string> };
      expect(lightSentinel.managed_files[".cc-settings-baseline.json"]).toBeUndefined();
      expect(existsSync(join(claudeDir, ".cc-settings-baseline.json"))).toBe(false);

      const rollback = await runInstall(home, ["--rollback"], "both");
      if (rollback.exitCode !== 0) {
        throw new Error(
          `both-target rollback failed (${rollback.exitCode})\nstdout:\n${rollback.stdout}\nstderr:\n${rollback.stderr}`,
        );
      }
      const restored = JSON.parse(
        await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
      ) as {
        profile?: unknown;
        mcp_written?: unknown;
        managed_files?: unknown;
      };
      expect(restored.profile).toBe("full");
      expect(typeof restored.mcp_written).toBe("object");
      expect(Array.isArray(restored.mcp_written)).toBe(false);
      expect(Object.keys(restored.mcp_written as Record<string, unknown>).length).toBeGreaterThan(
        0,
      );
      expect(typeof restored.managed_files).toBe("object");
      expect(Array.isArray(restored.managed_files)).toBe(false);
      expect(Object.keys(restored.managed_files as Record<string, unknown>).length).toBeGreaterThan(
        0,
      );
      expect(
        (restored.managed_files as Record<string, unknown>)[".cc-settings-baseline.json"],
      ).toMatch(/^[a-f0-9]{64}$/);
      expect(existsSync(join(claudeDir, ".cc-settings-baseline.json"))).toBe(true);
      for (const path of [
        "skills/fix/SKILL.md",
        "src/setup.ts",
        ".cc-settings-hooks-fingerprint",
        ".cc-settings-src-manifest",
        ".cc-settings-baseline.json",
      ]) {
        expect(existsSync(join(claudeDir, path)), `${path} must be restored`).toBe(true);
      }

      const backupsDir = join(claudeDir, "backups");
      const backupsBeforeUninstall = (await readdir(backupsDir)).filter((name) =>
        name.endsWith(".tar.gz"),
      );
      const uninstall = await runInstall(home, ["--uninstall"], "both");
      expect(uninstall.exitCode).toBe(0);
      for (const path of [
        ".cc-settings-version",
        "skills/fix",
        "src",
        ".cc-settings-hooks-fingerprint",
        ".cc-settings-src-manifest",
      ]) {
        expect(existsSync(join(claudeDir, path)), `${path} must be removed`).toBe(false);
      }
      expect(await readFile(personalPath, "utf8")).toBe("personal exact bytes\n");
      expect(JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"))).toEqual(
        userSettings,
      );
      expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8"))).toEqual(
        userClaudeJson,
      );
      const backupsAfterUninstall = (await readdir(backupsDir)).filter((name) =>
        name.endsWith(".tar.gz"),
      );
      expect(backupsAfterUninstall.length).toBe(backupsBeforeUninstall.length + 1);
      for (const backup of backupsBeforeUninstall) expect(backupsAfterUninstall).toContain(backup);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 240_000);
});

describe("install E2E — auto-update enrollment", () => {
  test.skipIf(process.platform !== "darwin")(
    "rollback refuses to overwrite a preserve-only auto-update job pinned to a deleted checkout",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-autoupdate-rollback-"));
      const claudeDir = join(home, ".claude");
      try {
        const enrolled = await runInstall(home, ["--light", "--auto-update=on"]);
        expect(enrolled.exitCode, `${enrolled.stdout}\n${enrolled.stderr}`).toBe(0);
        const reinstalled = await runInstall(home, ["--light"]);
        expect(reinstalled.exitCode, `${reinstalled.stdout}\n${reinstalled.stderr}`).toBe(0);

        const staleRepo = join(home, ".claude", "worktrees", "deleted");
        const sentinelPath = join(claudeDir, ".cc-settings-version");
        const enrolledSentinel = JSON.parse(await readFile(sentinelPath, "utf8"));
        expect(enrolledSentinel.auto_update).toBe(true);
        const sentinel = JSON.stringify({ ...enrolledSentinel, repo_path: staleRepo });
        const plist = buildPlist({
          bunPath: process.execPath,
          scriptPath: join(claudeDir, "src", "scripts", "auto-update.ts"),
          logPath: autoUpdateLogPath(claudeDir),
          repoPath: staleRepo,
        });
        await Promise.all([writeFile(sentinelPath, sentinel), writeFile(plistPath(home), plist)]);

        const rollback = await runInstall(home, ["--rollback"]);

        expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).not.toBe(0);
        expect(`${rollback.stdout}\n${rollback.stderr}`).toContain("preserve-only auto-update job");
        expect(await readFile(plistPath(home), "utf8")).toBe(plist);
        expect(await readFile(sentinelPath, "utf8")).toBe(sentinel);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 90_000 },
  );

  test.skipIf(process.platform !== "darwin")(
    "--auto-update=on writes sentinel auto_update:true and registers the launchd plist",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-autoupdate-"));
      try {
        const result = await runInstall(home, ["--auto-update=on"]);
        if (result.exitCode !== 0) {
          throw new Error(
            `installer exited with ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
          );
        }

        const sentinel = JSON.parse(
          await readFile(join(home, ".claude", ".cc-settings-version"), "utf8"),
        ) as { auto_update?: boolean };
        expect(sentinel.auto_update).toBe(true);

        const plistPath = join(
          home,
          "Library",
          "LaunchAgents",
          "com.darkroom.cc-settings-autoupdate.plist",
        );
        expect(existsSync(plistPath)).toBe(true);
        const plistContent = await readFile(plistPath, "utf8");
        expect(plistContent).toContain("<integer>10</integer>");
        expect(plistContent).toContain("com.darkroom.cc-settings-autoupdate");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test.skipIf(process.platform !== "darwin")(
    "--auto-update=on succeeds when bootout reports ESRCH for the not-yet-loaded job",
    async () => {
      // Faithful macOS behaviour: `launchctl bootout` on a job that is not
      // loaded exits 3 with "Boot-out failed: 3: No such process", NOT the
      // 113 / "Could not find service ..." form `print` uses. Every fresh
      // enrolling install hits this exact response first.
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-autoupdate-esrch-"));
      try {
        const bin = join(home, "bin");
        await mkdir(bin, { recursive: true });
        const launchctl = join(bin, "launchctl");
        await writeFile(
          launchctl,
          `#!/bin/sh
case "$1" in
  print) [ -e "$HOME/.fake-launchctl-loaded" ] && exit 0
    printf 'Bad request.\nCould not find service "com.darkroom.cc-settings-autoupdate" in domain for user gui: %s\n' "$(id -u)" >&2
    exit 113;;
  bootout) if [ -e "$HOME/.fake-launchctl-loaded" ]; then rm -f "$HOME/.fake-launchctl-loaded"; exit 0; fi
    echo 'Boot-out failed: 3: No such process' >&2
    exit 3;;
  bootstrap) touch "$HOME/.fake-launchctl-loaded"; exit 0;;
esac
exit 0
`,
        );
        await chmod(launchctl, 0o755);
        const result = await runInstall(home, ["--auto-update=on"], "claude", {
          CC_SKIP_SCHEDULE: "0",
          CI: "false",
          PATH: prependTestPath(bin),
        });
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(existsSync(join(home, ".fake-launchctl-loaded"))).toBe(true);
        const sentinel = JSON.parse(
          await readFile(join(home, ".claude", ".cc-settings-version"), "utf8"),
        ) as { auto_update?: boolean };
        expect(sentinel.auto_update).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 90_000 },
  );

  test.skipIf(process.platform !== "darwin")(
    "an orphaned canonical plist from a crashed registration is reclaimed, not treated as independent",
    async () => {
      // Fermin's post-crash state: the pre-ESRCH-fix installer wrote the
      // canonical plist, then aborted before bootstrap and before the
      // compensating removal, leaving no sentinel. The next install must
      // reclaim that orphan and enroll — not classify it as an independent
      // third-party job (which silently skips enrollment and hard-fails
      // --auto-update=on).
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-autoupdate-orphan-"));
      try {
        const claudeDir = join(home, ".claude");
        const agents = join(home, "Library", "LaunchAgents");
        const bin = join(home, "bin");
        await Promise.all([mkdir(agents, { recursive: true }), mkdir(bin, { recursive: true })]);
        const plist = join(agents, "com.darkroom.cc-settings-autoupdate.plist");
        await writeFile(
          plist,
          buildPlist({
            bunPath: process.execPath,
            scriptPath: join(claudeDir, "src", "scripts", "auto-update.ts"),
            logPath: autoUpdateLogPath(claudeDir),
            repoPath: REPO,
          }),
        );
        await chmod(plist, 0o600);
        const launchctl = join(bin, "launchctl");
        await writeFile(
          launchctl,
          `#!/bin/sh
case "$1" in
  print) [ -e "$HOME/.fake-launchctl-loaded" ] && exit 0
    printf 'Bad request.\nCould not find service "com.darkroom.cc-settings-autoupdate" in domain for user gui: %s\n' "$(id -u)" >&2
    exit 113;;
  bootout) if [ -e "$HOME/.fake-launchctl-loaded" ]; then rm -f "$HOME/.fake-launchctl-loaded"; exit 0; fi
    echo 'Boot-out failed: 3: No such process' >&2
    exit 3;;
  bootstrap) touch "$HOME/.fake-launchctl-loaded"; exit 0;;
esac
exit 0
`,
        );
        await chmod(launchctl, 0o755);
        const result = await runInstall(home, ["--auto-update=on"], "claude", {
          CC_SKIP_SCHEDULE: "0",
          CI: "false",
          PATH: prependTestPath(bin),
        });
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(existsSync(join(home, ".fake-launchctl-loaded"))).toBe(true);
        const sentinel = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
        ) as { auto_update?: boolean };
        expect(sentinel.auto_update).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 90_000 },
  );

  test.skipIf(process.platform !== "darwin")(
    "a second run without the flag preserves the prior enrollment decision",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-autoupdate2-"));
      try {
        const first = await runInstall(home, ["--auto-update=on"]);
        expect(first.exitCode).toBe(0);

        const second = await runInstall(home, []);
        expect(second.exitCode).toBe(0);

        const sentinel = JSON.parse(
          await readFile(join(home, ".claude", ".cc-settings-version"), "utf8"),
        ) as { auto_update?: boolean };
        expect(sentinel.auto_update).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 90_000 },
  );
});
