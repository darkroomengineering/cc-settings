import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AUDIT_PERFORMANCE_RESOURCES } from "../src/lib/install-source-inventory.ts";
import {
  copySourceFixture,
  createStatefulCodex,
  END,
  expectPathsExact,
  expectSuccess,
  INSTALL_TIMEOUT_MS,
  type InstallResult,
  installBrowseeHelper,
  managedAgentNames,
  neighboringMajor,
  packagedVersion,
  REPO,
  rewriteSentinelVersion,
  runCodex,
  START,
  sharedBackupIds,
  snapshotPaths,
} from "./support/codex-install.ts";
import { gitBashPath, prependTestPath } from "./support/portable-process.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("Codex installer lifecycle", () => {
  test(
    "full install and reinstall create valid native state without touching Claude",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-install-"));
      const codexHome = join(home, ".codex");
      try {
        await mkdir(codexHome, { recursive: true });
        await writeFile(join(codexHome, "AGENTS.md"), "user instructions\n");

        expectSuccess(await runCodex(home));

        expect(existsSync(join(codexHome, "AGENTS.md"))).toBe(true);
        expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(true);
        expect(existsSync(join(codexHome, "agents", "codex-verifier.toml"))).toBe(false);
        expect(existsSync(join(codexHome, "agents", "claude-verifier.toml"))).toBe(true);
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(true);
        expect(existsSync(join(codexHome, "darkroom", "source"))).toBe(true);
        for (const resource of AUDIT_PERFORMANCE_RESOURCES) {
          expect(await readFile(join(codexHome, "darkroom", "source", resource))).toEqual(
            await readFile(join(REPO, resource)),
          );
        }
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(true);
        expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);

        const names = await managedAgentNames(codexHome);
        expect(names).toHaveLength(9);
        expect(names).toContain("implementer");
        expect(names).not.toContain("codex-verifier");
        for (const name of names) {
          const raw = await readFile(join(codexHome, "agents", `${name}.toml`), "utf8");
          const parsed = Bun.TOML.parse(raw) as Record<string, unknown>;
          expect(parsed.name).toBe(name);
          expect(typeof parsed.description).toBe("string");
          expect(typeof parsed.developer_instructions).toBe("string");
          const developerInstructions = parsed.developer_instructions as string;
          for (const nativeName of [
            "exec_command",
            "apply_patch",
            "spawn_agent",
            "followup_task",
            "send_message",
            "wait_agent",
            "interrupt_agent",
          ]) {
            expect(developerInstructions).toContain(nativeName);
          }
          for (const obsoleteName of ["send_input", "resume_agent", "close_agent"]) {
            expect(developerInstructions).not.toContain(obsoleteName);
          }
          expect(developerInstructions).toContain(
            "Do not invoke codex-verifier or codex-run.ts from inside Codex",
          );
          expect(developerInstructions).toContain(
            "Use the independent-review.ts route in the shared AGENTS.md Code Review Rules",
          );
          expect(developerInstructions).not.toContain("CLAUDE.md");
          expect(typeof parsed.sandbox_mode).toBe("string");
          expect(["read-only", "workspace-write"]).toContain(parsed.sandbox_mode as string);
          expect(raw).not.toContain(".claude/src");
          expect(parsed.model).toBeUndefined();
          expect(raw).not.toMatch(/^model\s*=/m);
          if (name === "claude-verifier") {
            expect(parsed.sandbox_mode).toBe("read-only");
            expect(raw).toContain("independent-review.ts");
            expect(raw).toContain("--provider claude");
          }
          if (parsed.model_reasoning_effort !== undefined) {
            expect(typeof parsed.model_reasoning_effort).toBe("string");
            expect(["low", "medium", "high", "xhigh"]).toContain(
              parsed.model_reasoning_effort as string,
            );
          }
        }

        expectSuccess(await runCodex(home));
        const instructions = await readFile(join(codexHome, "AGENTS.md"), "utf8");
        expect(instructions).toContain("user instructions");
        expect(instructions).toContain("$CODEX_HOME/agents");
        expect(instructions).not.toContain("~/.codex/agents");
        expect(instructions.split(START)).toHaveLength(2);
        expect(instructions.split(END)).toHaveLength(2);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 120_000 },
  );

  test(
    "a reinstall removes the scaffolder agent an earlier install recorded",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-retired-agent-"));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        const sentinelPath = join(codexHome, ".cc-settings-version");
        const retiredPath = join(codexHome, "agents", "scaffolder.toml");
        const retiredBytes = 'name = "scaffolder"\n';
        await writeFile(retiredPath, retiredBytes);
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_agents: string[];
          managed_agent_hashes: Record<string, string>;
        };
        sentinel.managed_agents.push("scaffolder");
        sentinel.managed_agent_hashes.scaffolder = new Bun.CryptoHasher("sha256")
          .update(retiredBytes)
          .digest("hex");
        await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);

        expectSuccess(await runCodex(home));

        expect(existsSync(retiredPath)).toBe(false);
        expect(await managedAgentNames(codexHome)).not.toContain("scaffolder");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 120_000 },
  );

  test("status recognizes the installed plugin by its real pluginId", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-status-plugin-id-"));
    try {
      const fake = await createStatefulCodex(home);
      const env = {
        CC_SKIP_CODEX_CLI: "0",
        PATH: prependTestPath(fake.bin),
      };
      expectSuccess(await runCodex(home, [], "codex", env));

      const status = await runCodex(home, ["--status"], "codex", env);

      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("Codex:");
      expect(status.stdout).toContain("plugin: installed");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("status tells a user with older Codex settings to run the normal update", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-status-update-"));
    const sentinel = join(home, ".codex", ".cc-settings-version");
    try {
      expectSuccess(await runCodex(home));
      const packaged = await packagedVersion();
      const installed = neighboringMajor(packaged, "older");
      await rewriteSentinelVersion(sentinel, installed);

      const status = await runCodex(home, ["--status"]);

      expect(status.exitCode, `${status.stdout}\n${status.stderr}`).toBe(0);
      expect(status.stdout).toContain(installed);
      expect(status.stdout).toContain(packaged);
      expect(status.stdout).toMatch(/re-?run|update/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("status identifies an older source checkout without recommending a Codex downgrade", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-status-older-source-"));
    const sentinel = join(home, ".codex", ".cc-settings-version");
    try {
      expectSuccess(await runCodex(home));
      const packaged = await packagedVersion();
      const installed = neighboringMajor(packaged, "newer");
      await rewriteSentinelVersion(sentinel, installed);

      const status = await runCodex(home, ["--status"]);

      expect(status.exitCode, `${status.stdout}\n${status.stderr}`).toBe(0);
      expect(status.stdout).toContain(installed);
      expect(status.stdout).toContain(packaged);
      expect(status.stdout).toMatch(/source checkout.*older|update or replace/i);
      expect(status.stdout).not.toMatch(/re-?run to update/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test(
    "a Codex collision aborts a both-target install before Claude is mutated",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-both-collision-"));
      const collision = join(home, ".codex", "agents", "implementer.toml");
      const original = 'name = "personal-implementer"\n';
      try {
        await mkdir(join(home, ".codex", "agents"), { recursive: true });
        await writeFile(collision, original);

        const result = await runCodex(home, [], "both");

        expect(result.exitCode).not.toBe(0);
        expect(await readFile(collision, "utf8")).toBe(original);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
        expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test(
    "a malformed managed instruction block aborts both targets before mutation",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-both-instructions-"));
      const instructions = join(home, ".codex", "AGENTS.md");
      const original = `${START}\nbroken block without an end marker\n`;
      try {
        await mkdir(join(home, ".codex"), { recursive: true });
        await writeFile(instructions, original);

        const result = await runCodex(home, [], "both");

        expect(result.exitCode).not.toBe(0);
        expect(await readFile(instructions, "utf8")).toBe(original);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
        expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test(
    "first install refuses to overwrite an unowned same-name native agent",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-collision-"));
      const collision = join(home, ".codex", "agents", "implementer.toml");
      const original = 'name = "personal-implementer"\n';
      try {
        await mkdir(join(home, ".codex", "agents"), { recursive: true });
        await writeFile(collision, original);

        const result = await runCodex(home);

        expect(result.exitCode).not.toBe(0);
        expect(await readFile(collision, "utf8")).toBe(original);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test(
    "first install refuses to overwrite an unowned darkroom command rule",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-rule-collision-"));
      const collision = join(home, ".codex", "rules", "darkroom.rules");
      const original = "# personal darkroom policy\n";
      try {
        await mkdir(join(home, ".codex", "rules"), { recursive: true });
        await writeFile(collision, original);

        const result = await runCodex(home);

        expect(result.exitCode).not.toBe(0);
        expect(await readFile(collision, "utf8")).toBe(original);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test(
    "light, rollback, and uninstall change only files owned by the sentinel",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-lifecycle-"));
      const codexHome = join(home, ".codex");
      const personalAgent = join(codexHome, "agents", "personal.toml");
      const personalRule = join(codexHome, "rules", "personal.rules");
      try {
        await mkdir(join(codexHome, "agents"), { recursive: true });
        await mkdir(join(codexHome, "rules"), { recursive: true });
        await writeFile(join(codexHome, "AGENTS.md"), "before\n");
        await writeFile(personalAgent, 'name = "personal"\n');
        await writeFile(personalRule, "# personal\n");

        expectSuccess(await runCodex(home));
        const managed = await managedAgentNames(codexHome);
        const backupsBeforeLight = await readdir(join(codexHome, "backups", "cc-settings"));

        expectSuccess(await runCodex(home, ["--light"]));
        for (const name of managed) {
          expect(existsSync(join(codexHome, "agents", `${name}.toml`))).toBe(false);
        }
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(false);
        expect(existsSync(personalAgent)).toBe(true);
        expect(existsSync(personalRule)).toBe(true);

        expectSuccess(await runCodex(home, ["--rollback"]));
        expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(true);
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(true);
        expect(existsSync(personalAgent)).toBe(true);
        expect(existsSync(personalRule)).toBe(true);

        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(codexHome, "darkroom", "source"))).toBe(false);
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(false);
        expect(existsSync(personalAgent)).toBe(true);
        expect(existsSync(personalRule)).toBe(true);
        const instructions = await readFile(join(codexHome, "AGENTS.md"), "utf8");
        expect(instructions).toBe("before\n");
        const backupsAfterUninstall = await readdir(join(codexHome, "backups", "cc-settings"));
        expect(backupsAfterUninstall.length).toBeGreaterThanOrEqual(backupsBeforeLight.length);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 180_000 },
  );

  test.each(["claude", "both"] as const)(
    "%s rollback preserves personal shared-directory files while restoring selected managed state",
    async (target) => {
      const home = await mkdtemp(join(tmpdir(), `cc-${target}-rollback-personal-`));
      const claudeDir = join(home, ".claude");
      try {
        const sourceA = await realpath(await copySourceFixture(join(home, "source-parent")));
        const sourceB = sourceA;
        await mkdir(join(sourceA, "node_modules"));
        const managedRelative = "agents/implementer.md";
        const selectedManagedBytes = await readFile(join(sourceA, managedRelative));
        const sourceBManagedBytes = Buffer.concat([
          selectedManagedBytes,
          Buffer.from("\nsource B managed agent\n"),
        ]);
        const fake = target === "both" ? await createStatefulCodex(home) : null;
        const env: Record<string, string> = fake
          ? { CC_SKIP_CODEX_CLI: "0", PATH: prependTestPath(fake.bin) }
          : {};
        expectSuccess(await runCodex(home, [], target, env, sourceA));
        const idsBefore = await sharedBackupIds(home);
        const claudeBackupsBefore = new Set(
          await readdir(join(claudeDir, "backups")).catch(() => []),
        );
        await writeFile(join(sourceB, managedRelative), sourceBManagedBytes);
        expectSuccess(await runCodex(home, [], target, env, sourceB));
        const idsAfter = await sharedBackupIds(home);
        const backupId =
          target === "both"
            ? idsAfter.claude.find(
                (id) => idsAfter.codex.includes(id) && !idsBefore.claude.includes(id),
              )
            : (await readdir(join(claudeDir, "backups")))
                .find((name) => /^backup-.*\.tar\.gz$/.test(name) && !claudeBackupsBefore.has(name))
                ?.replace(/^backup-|\.tar\.gz$/g, "");
        expect(backupId).toBeDefined();
        expect(await readFile(join(claudeDir, managedRelative))).toEqual(sourceBManagedBytes);
        const personalFiles = new Map([
          ["agents/personal.md", "personal agent exact bytes\n"],
          ["skills/personal/SKILL.md", "personal skill exact bytes\n"],
          ["rules/personal.md", "personal rule exact bytes\n"],
          ["profiles/personal.md", "personal profile exact bytes\n"],
          ["docs/personal.md", "personal docs exact bytes\n"],
          ["hooks/personal.ts", "personal hook exact bytes\n"],
        ]);
        for (const [relativePath, bytes] of personalFiles) {
          const path = join(claudeDir, relativePath);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, bytes);
        }

        const rollback = await runCodex(home, [`--rollback=${backupId}`], target, env, sourceB);
        expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
        expect(await readFile(join(claudeDir, managedRelative))).toEqual(selectedManagedBytes);
        const sentinel = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
        ) as { repo_path: string; managed_files: Record<string, string> };
        expect(sentinel.repo_path).toBe(sourceA);
        expect(sentinel.managed_files[managedRelative]).toMatch(/^[a-f0-9]{64}$/);
        for (const [relativePath, bytes] of personalFiles) {
          expect(await readFile(join(claudeDir, relativePath), "utf8"), relativePath).toBe(bytes);
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    300_000,
  );

  test(
    "rolling back a fresh install restores the absent pre-install state",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-fresh-rollback-"));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        expect(existsSync(join(home, ".claude"))).toBe(false);
        expectSuccess(await runCodex(home, ["--rollback"]));

        expect(existsSync(join(home, ".claude"))).toBe(false);
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(codexHome, "darkroom", "source"))).toBe(false);
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(false);
        expect(existsSync(join(codexHome, "config.toml"))).toBe(false);
        expect(existsSync(join(codexHome, "plugins"))).toBe(false);

        expectSuccess(await runCodex(home));
        expect(existsSync(join(home, ".claude"))).toBe(false);
        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(existsSync(join(home, ".claude"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 120_000 },
  );

  test("fresh combined install creates one valid empty paired recovery point", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-both-fresh-recovery-"));
    const claudeDir = join(home, ".claude");
    const codexHome = join(home, ".codex");
    const claudePersonal = join(claudeDir, "personal.txt");
    const codexPersonal = join(codexHome, "personal.txt");
    const tracked = [
      claudePersonal,
      codexPersonal,
      join(claudeDir, ".cc-settings-version"),
      join(claudeDir, "settings.json"),
      join(codexHome, ".cc-settings-version"),
      join(codexHome, "AGENTS.md"),
    ];
    try {
      await Promise.all([
        mkdir(claudeDir, { recursive: true }),
        mkdir(codexHome, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(claudePersonal, "claude personal exact bytes\n"),
        writeFile(codexPersonal, "codex personal exact bytes\n"),
      ]);
      const absent = await snapshotPaths(tracked);

      expectSuccess(await runCodex(home, [], "both"));
      const first = await sharedBackupIds(home);
      const common = first.claude.filter((id) => first.codex.includes(id));
      expect(common).toHaveLength(1);
      const firstId = common[0] as string;
      const archive = join(claudeDir, "backups", `backup-${firstId}.tar.gz`);
      const sidecar = JSON.parse(await readFile(`${archive}.schedule.json`, "utf8")) as Record<
        string,
        unknown
      >;
      expect(sidecar.version).toBe(3);
      expect(
        JSON.parse(
          await readFile(
            join(codexHome, "backups", "cc-settings", firstId, "manifest.json"),
            "utf8",
          ),
        ),
      ).toEqual(expect.objectContaining({ present: expect.any(Array) }));

      expectSuccess(await runCodex(home, ["--rollback"], "both"));
      await expectPathsExact(absent);
      expectSuccess(await runCodex(home, [], "both"));
      const second = await sharedBackupIds(home);
      const newestCommon = second.claude
        .filter((id) => second.codex.includes(id))
        .sort()
        .at(-1);
      expect(newestCommon).toBeDefined();
      expectSuccess(await runCodex(home, [`--rollback=${newestCommon}`], "both"));
      await expectPathsExact(absent);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 240_000);

  test("rollback rejects a missing declared payload before changing live state", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-rollback-preflight-"));
    const codexHome = join(home, ".codex");
    try {
      expectSuccess(await runCodex(home));
      const backupsDir = join(codexHome, "backups", "cc-settings");
      const before = new Set(await readdir(backupsDir));
      expectSuccess(await runCodex(home));
      const backupName = (await readdir(backupsDir)).find((name) => !before.has(name));
      expect(backupName).toBeDefined();

      const sentinelPath = join(codexHome, ".cc-settings-version");
      const instructionsPath = join(codexHome, "AGENTS.md");
      const [sentinelBytes, instructionBytes] = await Promise.all([
        readFile(sentinelPath, "utf8"),
        readFile(instructionsPath, "utf8"),
      ]);
      await rm(join(backupsDir, backupName as string, "files", ".cc-settings-version"));

      const rollback = await runCodex(home, [`--rollback=${backupName}`]);
      expect(rollback.exitCode).not.toBe(0);
      expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
      expect(await readFile(instructionsPath, "utf8")).toBe(instructionBytes);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 120_000);

  test("rollback rejects a full backup manifest with null plugin state before mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-null-full-plugin-backup-"));
    const codexHome = join(home, ".codex");
    try {
      const fake = await createStatefulCodex(home);
      const env = {
        CC_SKIP_CODEX_CLI: "0",
        PATH: prependTestPath(fake.bin),
      };
      expectSuccess(await runCodex(home, [], "both", env));
      expectSuccess(await runCodex(home, ["--light"], "both", env));
      const backupsDir = join(codexHome, "backups", "cc-settings");
      const backupIds = (await readdir(backupsDir)).filter((name) =>
        /^\d{14}-\d{3}-\d+-\d+$/.test(name),
      );
      let backupId: string | undefined;
      for (const candidate of backupIds) {
        const candidateManifest = JSON.parse(
          await readFile(join(backupsDir, candidate, "manifest.json"), "utf8"),
        ) as Record<string, unknown>;
        if (
          candidateManifest.restoredProfile === "full" &&
          candidateManifest.pluginState !== null
        ) {
          backupId = candidate;
          break;
        }
      }
      expect(backupId).toBeDefined();
      const manifestPath = join(
        codexHome,
        "backups",
        "cc-settings",
        backupId as string,
        "manifest.json",
      );
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
      expect(manifest.restoredProfile).toBe("full");
      expect(manifest.pluginState).not.toBeNull();
      manifest.pluginState = null;
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const before = await snapshotPaths([
        join(codexHome, ".cc-settings-version"),
        join(codexHome, "AGENTS.md"),
        join(codexHome, "agents", "implementer.toml"),
        join(codexHome, "rules", "darkroom.rules"),
        fake.plugin,
        fake.marketplace,
      ]);
      await writeFile(fake.calls, "");

      const rollback = await runCodex(home, [`--rollback=${backupId}`], "codex", env);

      expect(rollback.exitCode).not.toBe(0);
      expect(`${rollback.stdout}\n${rollback.stderr}`).toMatch(/plugin state|pluginState|null/i);
      await expectPathsExact(before);
      const calls = await readFile(fake.calls, "utf8");
      expect(calls).not.toMatch(/plugin remove|marketplace remove/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 120_000);

  test.each(["install", "rollback", "uninstall"] as const)(
    "%s rejects a symlinked Codex backups parent without touching its target",
    async (operation) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-backups-link-${operation}-`));
      const codexHome = join(home, ".codex");
      const outside = join(home, "outside-backups");
      const outsideMarker = join(outside, "personal.txt");
      try {
        expectSuccess(await runCodex(home));
        await rm(join(codexHome, "backups"), { recursive: true, force: true });
        await mkdir(outside);
        await writeFile(outsideMarker, "outside exact bytes\n");
        await symlink(outside, join(codexHome, "backups"));
        const before = await snapshotPaths([
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          outsideMarker,
        ]);
        const args = operation === "install" ? [] : [`--${operation}`];

        const result = await runCodex(home, args);
        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
        expect(existsSync(join(outside, "cc-settings"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each(["tmp", "darkroom"] as const)(
    "install rejects a symlinked Codex %s parent before outside or live mutation",
    async (parent) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-${parent}-link-`));
      const codexHome = join(home, ".codex");
      const outside = join(home, `outside-${parent}`);
      const outsideMarker = join(outside, "personal.txt");
      try {
        await Promise.all([mkdir(codexHome, { recursive: true }), mkdir(outside)]);
        await writeFile(outsideMarker, "outside exact bytes\n");
        await symlink(outside, join(codexHome, parent));

        const result = await runCodex(home);
        expect(result.exitCode).not.toBe(0);
        expect(await readFile(outsideMarker, "utf8")).toBe("outside exact bytes\n");
        expect((await readdir(outside)).sort()).toEqual(["personal.txt"]);
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each(
    (["equal", "child", "parent", "symlink-equivalent"] as const).flatMap((overlap) =>
      (["codex", "both"] as const).map((target) => [overlap, target] as const),
    ),
  )(
    "CODEX_HOME/Claude root overlap %s rejects target %s before mutation",
    async (overlap, target) => {
      const home = await mkdtemp(join(tmpdir(), `cc-root-overlap-${overlap}-${target}-`));
      const claudeDir = join(home, ".claude");
      try {
        await mkdir(claudeDir);
        let codexHome: string;
        if (overlap === "equal") codexHome = claudeDir;
        else if (overlap === "child") codexHome = join(claudeDir, "codex-child");
        else if (overlap === "parent") codexHome = home;
        else {
          codexHome = join(home, "codex-link");
          await symlink(claudeDir, codexHome);
        }

        const result = await runCodex(home, [], target, { CODEX_HOME: codexHome });

        expect(result.exitCode).not.toBe(0);
        expect(await readdir(claudeDir)).toEqual([]);
        expect(existsSync(join(claudeDir, "settings.json"))).toBe(false);
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("an unrelated custom Codex root remains valid", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-root-custom-valid-"));
    const codexHome = join(home, "custom-codex-home");
    try {
      expectSuccess(await runCodex(home, [], "codex", { CODEX_HOME: codexHome }));
      expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(true);
      expect(existsSync(join(home, ".claude"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test
    .skipIf(process.platform !== "darwin")
    .each(
      (["Library", "Library/LaunchAgents"] as const).flatMap((boundary) =>
        (["claude", "both"] as const).flatMap((target) =>
          (["install", "update", "rollback", "uninstall"] as const).map(
            (operation) => [boundary, target, operation] as const,
          ),
        ),
      ),
    )(
    "symlinked scheduler boundary %s rejects %s %s before product or outside mutation",
    async (boundary, target, operation) => {
      const home = await mkdtemp(join(tmpdir(), "cc-schedule-boundary-"));
      const claudeDir = join(home, ".claude");
      const codexHome = join(home, ".codex");
      const outside = join(home, "outside-launch-agents");
      const outsideMarker = join(outside, "personal.txt");
      try {
        if (operation !== "install") {
          expectSuccess(await runCodex(home, [], target));
          if (operation === "rollback") expectSuccess(await runCodex(home, [], target));
        }
        const tracked = await snapshotPaths([
          join(claudeDir, ".cc-settings-version"),
          join(claudeDir, "settings.json"),
          join(claudeDir, "CLAUDE.md"),
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
        ]);
        await mkdir(outside);
        await writeFile(outsideMarker, "outside exact bytes\n");
        if (boundary === "Library") {
          await rm(join(home, "Library"), { recursive: true, force: true });
          await symlink(outside, join(home, "Library"));
        } else {
          await mkdir(join(home, "Library"), { recursive: true });
          await symlink(outside, join(home, "Library", "LaunchAgents"));
        }
        const bin = join(home, "bin");
        await mkdir(bin);
        await writeFile(
          join(bin, "launchctl"),
          '#!/bin/sh\ntouch "$HOME/.launchctl-was-called"\nexit 1\n',
        );
        await chmod(join(bin, "launchctl"), 0o755);
        const args =
          operation === "rollback"
            ? ["--rollback"]
            : operation === "uninstall"
              ? ["--uninstall"]
              : ["--auto-update=on"];

        const result = await runCodex(home, args, target, {
          CC_SKIP_SCHEDULE: "0",
          CI: "false",
          PATH: prependTestPath(bin),
        });

        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toMatch(/symlink|unsafe|boundary/i);
        await expectPathsExact(tracked);
        expect(await readFile(outsideMarker, "utf8")).toBe("outside exact bytes\n");
        expect(existsSync(join(home, ".launchctl-was-called"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    300_000,
  );

  test.each(["codex", "both"] as const)(
    "a missing CODEX_HOME below a symlinked ancestor rejects target %s before lock mutation",
    async (target) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-home-ancestor-${target}-`));
      const outside = join(home, "outside");
      const linkedParent = join(home, "linked-parent");
      const codexHome = join(linkedParent, "missing-codex-home");
      const outsideMarker = join(outside, "personal.txt");
      try {
        await mkdir(outside);
        await writeFile(outsideMarker, "outside exact bytes\n");
        await symlink(outside, linkedParent);

        const result = await runCodex(home, [], target, { CODEX_HOME: codexHome });

        expect(result.exitCode).not.toBe(0);
        expect(await readFile(outsideMarker, "utf8")).toBe("outside exact bytes\n");
        expect((await readdir(outside)).sort()).toEqual(["personal.txt"]);
        expect(existsSync(join(home, ".claude"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe("Codex Browsee MCP registration", () => {
  const LOCKED_SERVER = '[mcp_servers.locked]\ncommand = "/bin/cat"\nenabled_tools = []\n';

  function browseeBlock(helper: string): string {
    return `[mcp_servers.browsee]\ncommand = ${JSON.stringify(helper)}\n`;
  }

  function sha256(text: string): string {
    return new Bun.CryptoHasher("sha256").update(text).digest("hex");
  }

  async function readConfig(codexHome: string): Promise<string | null> {
    return await readFile(join(codexHome, "config.toml"), "utf8").catch(() => null);
  }

  async function writeConfig(codexHome: string, text: string): Promise<void> {
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "config.toml"), text);
  }

  async function sentinelOwnership(codexHome: string): Promise<{
    names: unknown;
    hashes: unknown;
  }> {
    const sentinel = JSON.parse(
      await readFile(join(codexHome, ".cc-settings-version"), "utf8"),
    ) as { managed_mcp_servers?: unknown; managed_mcp_server_hashes?: unknown };
    return { names: sentinel.managed_mcp_servers, hashes: sentinel.managed_mcp_server_hashes };
  }

  function output(result: InstallResult): string {
    return `${result.stdout}\n${result.stderr}`;
  }

  test("install adds the block and uninstall removes it, leaving an empty allowlist untouched", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-register-"));
    const codexHome = join(home, ".codex");
    try {
      const helper = await installBrowseeHelper(home);
      await writeConfig(codexHome, LOCKED_SERVER);

      expectSuccess(await runCodex(home));

      expect(await readConfig(codexHome)).toBe(`${LOCKED_SERVER}\n${browseeBlock(helper)}`);
      expect(await sentinelOwnership(codexHome)).toEqual({
        names: ["browsee"],
        hashes: { browsee: sha256(browseeBlock(helper)) },
      });

      expectSuccess(await runCodex(home, ["--uninstall"]));

      expect(await readConfig(codexHome)).toBe(LOCKED_SERVER);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("install adds nothing when Browsee is not installed", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-absent-"));
    const codexHome = join(home, ".codex");
    try {
      expectSuccess(await runCodex(home));

      expect(await readConfig(codexHome)).toBeNull();
      expect(await sentinelOwnership(codexHome)).toEqual({ names: undefined, hashes: undefined });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a hand-added browsee entry is left alone at install, reinstall and uninstall", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-user-entry-"));
    const codexHome = join(home, ".codex");
    try {
      const helper = await installBrowseeHelper(home);
      // The same text the installer would write, as `codex mcp add browsee -- <helper>` leaves it.
      const userConfig = `${LOCKED_SERVER}\n${browseeBlock(helper)}`;
      await writeConfig(codexHome, userConfig);

      expectSuccess(await runCodex(home));
      expectSuccess(await runCodex(home));

      expect(await readConfig(codexHome)).toBe(userConfig);
      expect(await sentinelOwnership(codexHome)).toEqual({ names: undefined, hashes: undefined });

      expectSuccess(await runCodex(home, ["--uninstall"]));

      expect(await readConfig(codexHome)).toBe(userConfig);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a reinstall keeps the managed block and uninstall removes it", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-reinstall-"));
    const codexHome = join(home, ".codex");
    try {
      const helper = await installBrowseeHelper(home);
      await writeConfig(codexHome, 'model = "gpt-5"\n');

      expectSuccess(await runCodex(home));
      expectSuccess(await runCodex(home));

      expect(await readConfig(codexHome)).toBe(`model = "gpt-5"\n\n${browseeBlock(helper)}`);
      expect((await sentinelOwnership(codexHome)).names).toEqual(["browsee"]);

      expectSuccess(await runCodex(home, ["--uninstall"]));

      expect(await readConfig(codexHome)).toBe('model = "gpt-5"\n');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("uninstall leaves a managed block the user customized", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-customized-"));
    const codexHome = join(home, ".codex");
    try {
      await installBrowseeHelper(home);
      expectSuccess(await runCodex(home));
      const customized = `${await readConfig(codexHome)}args = ["--verbose"]\n`;
      await writeConfig(codexHome, customized);

      const uninstall = await runCodex(home, ["--uninstall"]);

      expectSuccess(uninstall);
      expect(await readConfig(codexHome)).toBe(customized);
      expect(output(uninstall)).toContain("left it in place as yours");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each([
    ["does not parse as TOML", "this is = = not toml\n", "does not parse as TOML"],
    [
      "defines mcp_servers inline",
      'mcp_servers = { foo = { command = "x" } }\n',
      "cannot take a [mcp_servers.browsee] table",
    ],
  ])("install leaves a config.toml that %s alone", async (_case, config, warning) => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-unwritable-"));
    const codexHome = join(home, ".codex");
    try {
      await installBrowseeHelper(home);
      await writeConfig(codexHome, config);

      const install = await runCodex(home);

      expectSuccess(install);
      expect(await readConfig(codexHome)).toBe(config);
      expect(output(install)).toContain(warning);
      expect(await sentinelOwnership(codexHome)).toEqual({ names: undefined, hashes: undefined });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a project-level browsee entry does not stop the global one being added", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-project-"));
    const codexHome = join(home, ".codex");
    const project = join(home, "project");
    try {
      const helper = await installBrowseeHelper(home);
      await mkdir(join(project, ".codex"), { recursive: true });
      await writeFile(
        join(project, ".codex", "config.toml"),
        '[mcp_servers.browsee]\ncommand = "/opt/project/browsee"\n',
      );

      expectSuccess(await runCodex(home, [], "codex", {}, REPO, project));

      expect(await readConfig(codexHome)).toBe(browseeBlock(helper));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("switching from full to light removes the managed block", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-light-"));
    const codexHome = join(home, ".codex");
    try {
      await installBrowseeHelper(home);
      await writeConfig(codexHome, LOCKED_SERVER);
      expectSuccess(await runCodex(home));

      expectSuccess(await runCodex(home, ["--light"]));

      expect(await readConfig(codexHome)).toBe(LOCKED_SERVER);
      expect(await sentinelOwnership(codexHome)).toEqual({ names: undefined, hashes: undefined });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("rollback past the install that added the block drops it", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-rollback-"));
    const codexHome = join(home, ".codex");
    try {
      await writeConfig(codexHome, LOCKED_SERVER);
      expectSuccess(await runCodex(home));
      await installBrowseeHelper(home);
      expectSuccess(await runCodex(home));
      expect(await readConfig(codexHome)).toContain("[mcp_servers.browsee]");

      expectSuccess(await runCodex(home, ["--rollback"]));

      expect(await readConfig(codexHome)).toBe(LOCKED_SERVER);
      expect(await sentinelOwnership(codexHome)).toEqual({ names: undefined, hashes: undefined });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "a failed install leaves config.toml as it was, plus any concurrent edit (concurrent edit: %p)",
    async (concurrentEdit) => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-browsee-late-failure-"));
      const codexHome = join(home, ".codex");
      try {
        const fake = await createStatefulCodex(home);
        await installBrowseeHelper(home);
        await writeConfig(codexHome, LOCKED_SERVER);
        const failingBin = join(home, "failing-bin");
        await mkdir(failingBin);
        const wrapper = join(failingBin, "codex");
        const edit = concurrentEdit
          ? `{ printf 'concurrent = true\\n'; cat "$CODEX_HOME/config.toml"; } > "$CODEX_HOME/edited"; mv "$CODEX_HOME/edited" "$CODEX_HOME/config.toml"; `
          : "";
        await writeFile(
          wrapper,
          `#!/bin/sh\nsh "${gitBashPath(join(fake.bin, "codex"))}" "$@"\nstatus=$?\nif [ "$1:$2" = "plugin:add" ]; then ${edit}mkdir "$CODEX_HOME/.cc-settings-version"; fi\nexit $status\n`,
        );
        await chmod(wrapper, 0o755);

        const install = await runCodex(home, [], "codex", {
          CC_SKIP_CODEX_CLI: "0",
          PATH: prependTestPath(failingBin),
        });

        expect(install.exitCode).not.toBe(0);
        expect(await readConfig(codexHome)).toBe(
          concurrentEdit ? `concurrent = true\n${LOCKED_SERVER}` : LOCKED_SERVER,
        );
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
        expect(await readFile(fake.calls, "utf8")).not.toMatch(/^mcp /m);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
