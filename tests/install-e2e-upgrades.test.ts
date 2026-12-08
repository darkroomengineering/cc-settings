import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
  claudeManagedAllowedPaths,
} from "../src/lib/claude-managed-files.ts";
import { CREDIT_LINE } from "../src/lib/install-display.ts";
import { LIGHT_SKILLS } from "../src/lib/light-profile.ts";
import {
  copySourceFixture,
  createHistoricalSourceFixture,
  directoryEntries,
  historicalCommit,
  INSTALL_TIMEOUT_MS,
  installHistoricalClaudeFiles,
  neighboringMajor,
  packagedVersion,
  REPO,
  rewriteSentinelVersion,
  runInstall,
  SETUP_TS,
} from "./support/install-e2e.ts";
import { gitBashPath, prependTestPath } from "./support/portable-process.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("install E2E — fresh HOME", () => {
  test("an older packaged source refuses to downgrade either product before state or backups change", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-downgrade-guard-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    try {
      const first = await runInstall(home, [], "both");
      expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);

      const current = await packagedVersion();
      const installedNewer = neighboringMajor(current, "newer");
      const claudeSentinel = join(claudeDir, ".cc-settings-version");
      const codexSentinel = join(codexDir, ".cc-settings-version");
      await Promise.all([
        rewriteSentinelVersion(claudeSentinel, installedNewer),
        rewriteSentinelVersion(codexSentinel, installedNewer),
      ]);

      const tracked = [
        claudeSentinel,
        join(claudeDir, "settings.json"),
        join(claudeDir, "agents", "implementer.md"),
        codexSentinel,
        join(codexDir, "AGENTS.md"),
        join(codexDir, "darkroom", "source", "package.json"),
      ];
      const stateBefore = await Promise.all(tracked.map((path) => readFile(path)));
      const backupsBefore = await Promise.all([
        directoryEntries(join(claudeDir, "backups")),
        directoryEntries(join(codexDir, "backups", "cc-settings")),
      ]);
      const bin = join(home, "downgrade-bin");
      const backupCommandCalled = join(home, ".downgrade-backup-command-called");
      const realTar = Bun.which("tar");
      expect(realTar).toBeTruthy();
      await mkdir(bin);
      await writeFile(
        join(bin, "tar"),
        '#!/bin/sh\ntouch "$HOME/.downgrade-backup-command-called"\nexec "$REAL_TAR" "$@"\n',
      );
      await chmod(join(bin, "tar"), 0o755);

      const downgrade = await runInstall(home, [], "both", {
        PATH: prependTestPath(bin),
        REAL_TAR: gitBashPath(realTar as string),
      });

      expect(downgrade.exitCode).not.toBe(0);
      expect(`${downgrade.stdout}\n${downgrade.stderr}`).toMatch(
        /installed.*newer|older.*source|downgrade/i,
      );
      expect(existsSync(backupCommandCalled)).toBe(false);
      expect(await Promise.all(tracked.map((path) => readFile(path)))).toEqual(stateBefore);
      expect(
        await Promise.all([
          directoryEntries(join(claudeDir, "backups")),
          directoryEntries(join(codexDir, "backups", "cc-settings")),
        ]),
      ).toEqual(backupsBefore);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.each(["claude", "codex"] as const)(
    "%s dry-run refuses an older source without changing product state or backups",
    async (target) => {
      const home = await mkdtemp(join(tmpdir(), `cc-e2e-${target}-dry-run-downgrade-`));
      const productDir = join(home, target === "claude" ? ".claude" : ".codex");
      const sentinel = join(productDir, ".cc-settings-version");
      const productPaths =
        target === "claude"
          ? [
              sentinel,
              join(productDir, "settings.json"),
              join(productDir, "agents", "implementer.md"),
            ]
          : [
              sentinel,
              join(productDir, "AGENTS.md"),
              join(productDir, "darkroom", "source", "package.json"),
            ];
      const backups =
        target === "claude"
          ? join(productDir, "backups")
          : join(productDir, "backups", "cc-settings");
      try {
        const first = await runInstall(home, [], target);
        expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);

        const current = await packagedVersion();
        await rewriteSentinelVersion(sentinel, neighboringMajor(current, "newer"));
        const stateBefore = await Promise.all(productPaths.map((path) => readFile(path)));
        const backupsBefore = await directoryEntries(backups);

        const dryRun = await runInstall(home, ["--dry-run"], target);

        expect(dryRun.exitCode).not.toBe(0);
        expect(`${dryRun.stdout}\n${dryRun.stderr}`).toMatch(
          /installed.*newer|older.*source|downgrade/i,
        );
        expect(await Promise.all(productPaths.map((path) => readFile(path)))).toEqual(stateBefore);
        expect(await directoryEntries(backups)).toEqual(backupsBefore);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("a newer packaged source remains a normal supported upgrade", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-upgrade-guard-"));
    const sentinelPath = join(home, ".claude", ".cc-settings-version");
    try {
      const first = await runInstall(home);
      expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);

      const current = await packagedVersion();
      await rewriteSentinelVersion(sentinelPath, neighboringMajor(current, "older"));

      const upgrade = await runInstall(home);

      expect(upgrade.exitCode, `${upgrade.stdout}\n${upgrade.stderr}`).toBe(0);
      expect(JSON.parse(await readFile(sentinelPath, "utf8")).version).toBe(current);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 120_000);

  test("an explicit rollback remains available when installed metadata is newer than the source", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-explicit-rollback-"));
    const sentinelPath = join(home, ".claude", ".cc-settings-version");
    try {
      const first = await runInstall(home);
      expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);
      const second = await runInstall(home);
      expect(second.exitCode, `${second.stdout}\n${second.stderr}`).toBe(0);

      const current = await packagedVersion();
      await rewriteSentinelVersion(sentinelPath, neighboringMajor(current, "newer"));

      const rollback = await runInstall(home, ["--rollback"]);

      expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
      expect(JSON.parse(await readFile(sentinelPath, "utf8")).version).toBe(current);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test("full reinstall preserves personal files in every shared managed directory", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-reinstall-personal-"));
    const claudeDir = join(home, ".claude");
    const personal = new Map([
      [join(claudeDir, "agents", "personal.md"), "personal agent\n"],
      [join(claudeDir, "rules", "personal.md"), "personal rule\n"],
      [join(claudeDir, "profiles", "personal.md"), "personal profile\n"],
      [join(claudeDir, "docs", "personal.md"), "personal docs\n"],
      [join(claudeDir, "hooks", "personal.ts"), "personal hook\n"],
      [join(claudeDir, "skills", "personal", "SKILL.md"), "personal skill\n"],
    ]);
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      for (const [path, bytes] of personal) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes);
      }

      const reinstall = await runInstall(home);

      expect(reinstall.exitCode, `${reinstall.stdout}\n${reinstall.stderr}`).toBe(0);
      expect(reinstall.stdout).toContain("Installed to:");
      expect(reinstall.stdout).toContain(CREDIT_LINE);
      for (const [path, bytes] of personal) expect(await readFile(path, "utf8"), path).toBe(bytes);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a modified Claude-owned file blocks combined reinstall before either product changes", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-modified-owned-both-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    const modified = join(claudeDir, "agents", "implementer.md");
    try {
      expect((await runInstall(home, [], "both")).exitCode).toBe(0);
      await writeFile(modified, "user-modified managed agent\n");
      const tracked = [
        join(claudeDir, ".cc-settings-version"),
        join(claudeDir, "settings.json"),
        modified,
        join(codexDir, ".cc-settings-version"),
        join(codexDir, "AGENTS.md"),
        join(codexDir, "agents", "implementer.toml"),
      ];
      const before = new Map(
        await Promise.all(
          tracked.map(async (path) => [path, (await readFile(path)).toString("base64")] as const),
        ),
      );

      const reinstall = await runInstall(home, [], "both");

      expect(reinstall.exitCode).not.toBe(0);
      for (const [path, bytes] of before) {
        expect((await readFile(path)).toString("base64"), path).toBe(bytes);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each(["edited", "deleted"] as const)(
    "a hand-%s CLAUDE.md does not block reinstall",
    async (mutation) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-user-edited-claude-md-"));
      const claudeDir = join(home, ".claude");
      const claudeMd = join(claudeDir, "CLAUDE.md");
      const backupsDir = join(claudeDir, "backups");
      const edits = () =>
        readdir(backupsDir).then((names) =>
          names.filter((n) => n.startsWith("CLAUDE.md.user-edit-")),
        );
      try {
        expect((await runInstall(home)).exitCode).toBe(0);
        if (mutation === "edited") await writeFile(claudeMd, "my own instructions\n");
        else await rm(claudeMd);

        const reinstall = await runInstall(home);

        expect(reinstall.exitCode, reinstall.stderr).toBe(0);
        expect(await readFile(claudeMd, "utf8")).toBe(
          await readFile(join(REPO, "CLAUDE-FULL.md"), "utf8"),
        );
        const saved = await edits();
        if (mutation === "edited") {
          expect(saved).toHaveLength(1);
          expect(await readFile(join(backupsDir, saved[0] ?? ""), "utf8")).toBe(
            "my own instructions\n",
          );
        } else {
          expect(saved).toHaveLength(0);
        }

        expect((await runInstall(home)).exitCode).toBe(0);
        expect(await edits()).toEqual(saved);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("personal.md is created once and survives reinstall, rollback, and uninstall", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-personal-md-"));
    const claudeDir = join(home, ".claude");
    const personal = join(claudeDir, "personal.md");
    const sentinelFiles = async () =>
      Object.keys(
        (
          JSON.parse(await readFile(join(claudeDir, ".cc-settings-version"), "utf8")) as {
            managed_files?: Record<string, string>;
          }
        ).managed_files ?? {},
      );
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      expect(await readFile(personal, "utf8")).toStartWith("# Personal instructions\n");
      expect(await readFile(join(claudeDir, "CLAUDE.md"), "utf8")).toMatch(
        /\r?\n@personal\.md\r?\n/,
      );
      expect(await sentinelFiles()).not.toContain("personal.md");

      await writeFile(personal, "always answer in haiku\n");
      const reinstall = await runInstall(home);
      expect(reinstall.exitCode, reinstall.stderr).toBe(0);
      expect(await readFile(personal, "utf8")).toBe("always answer in haiku\n");
      expect(
        (await readdir(join(claudeDir, "backups"))).some((n) => n.startsWith("personal.md")),
      ).toBe(false);
      expect(await sentinelFiles()).not.toContain("personal.md");

      const rollback = await runInstall(home, ["--rollback"]);
      expect(rollback.exitCode, rollback.stderr).toBe(0);
      expect(await readFile(personal, "utf8")).toBe("always answer in haiku\n");

      const uninstall = await runInstall(home, ["--uninstall"]);
      expect(uninstall.exitCode, uninstall.stderr).toBe(0);
      expect(await readFile(personal, "utf8")).toBe("always answer in haiku\n");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 300_000);

  test("a personal CLAUDE.md does not block a first install", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-personal-claude-md-"));
    const claudeDir = join(home, ".claude");
    try {
      await mkdir(claudeDir, { recursive: true });
      await writeFile(join(claudeDir, "CLAUDE.md"), "my own instructions\n");

      const install = await runInstall(home);

      expect(install.exitCode, install.stderr).toBe(0);
      expect(await readFile(join(claudeDir, "CLAUDE.md"), "utf8")).toBe(
        await readFile(join(REPO, "CLAUDE-FULL.md"), "utf8"),
      );
      const saved = (await readdir(join(claudeDir, "backups"))).filter((n) =>
        n.startsWith("CLAUDE.md.user-edit-"),
      );
      expect(saved).toHaveLength(1);
      expect(await readFile(join(claudeDir, "backups", saved[0] ?? ""), "utf8")).toBe(
        "my own instructions\n",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.each([
    ["light", "./plans", true, false],
    ["uninstall", "./plans", true, false],
    ["light", "./docs/plans", true, true],
    ["uninstall", "./docs/plans", true, true],
    ["light", "./plans", false, true],
    ["uninstall", "./plans", false, true],
  ] as const)(
    "%s handles a leftover plansDirectory %s",
    async (operation, value, baselineShippedIt, kept) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-retired-plans-"));
      const claudeDir = join(home, ".claude");
      try {
        expect((await runInstall(home)).exitCode).toBe(0);
        const settingsPath = join(claudeDir, "settings.json");
        const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<
          string,
          unknown
        >;
        settings.plansDirectory = value;
        await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

        if (baselineShippedIt) {
          const baselinePath = join(claudeDir, ".cc-settings-baseline.json");
          const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as {
            team_settings?: Record<string, unknown>;
          };
          expect(baseline.team_settings).toBeDefined();
          if (baseline.team_settings) baseline.team_settings.plansDirectory = "./plans";
          const baselineBytes = `${JSON.stringify(baseline, null, 2)}\n`;
          await writeFile(baselinePath, baselineBytes);
          const sentinelPath = join(claudeDir, ".cc-settings-version");
          const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
            managed_files: Record<string, string>;
          };
          sentinel.managed_files[".cc-settings-baseline.json"] = new Bun.CryptoHasher("sha256")
            .update(baselineBytes)
            .digest("hex");
          await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);
        }

        const result = await runInstall(home, [operation === "light" ? "--light" : "--uninstall"]);
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
        const after = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
        if (kept) expect(after.plansDirectory).toBe(value);
        else expect("plansDirectory" in after).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each(["light", "uninstall"] as const)(
    "modified Claude ownership makes combined %s fail before either product mutates",
    async (operation) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-light-modified-owned-"));
      const claudeDir = join(home, ".claude");
      const modifiedRelative = "agents/implementer.md";
      const modified = join(claudeDir, modifiedRelative);
      const modifiedBytes = "user-modified managed agent\n";
      try {
        expect((await runInstall(home, [], "both")).exitCode).toBe(0);
        await writeFile(modified, modifiedBytes);
        const tracked = [
          join(claudeDir, ".cc-settings-version"),
          join(claudeDir, "settings.json"),
          modified,
          join(home, ".codex", ".cc-settings-version"),
          join(home, ".codex", "AGENTS.md"),
        ];
        const before = await Promise.all(tracked.map((path) => readFile(path)));

        const result = await runInstall(
          home,
          operation === "light" ? ["--light"] : ["--uninstall"],
          "both",
        );

        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toMatch(/modified|changed|hash|owned/i);
        expect(await Promise.all(tracked.map((path) => readFile(path)))).toEqual(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test(
    "--migrate-only against a fresh HOME applies merger only (no dependencies, no file copy)",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-mig-"));
      try {
        const proc = Bun.spawn(
          [process.execPath, SETUP_TS, `--source=${REPO}`, "--target=claude", "--migrate-only"],
          {
            env: {
              ...process.env,
              HOME: home,
              USERPROFILE: home,
              CC_SKIP_DEPS: "1",
              CC_SETTINGS_SKIP_PLUGIN_INSTALL: "1",
              CC_SKIP_SCHEDULE: "1",
              NO_COLOR: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const code = await proc.exited;
        if (code !== 0) {
          throw new Error(`migrate-only failed (${code})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
        }

        // settings.json + sentinel exist (merger + sentinel ran).
        expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
        expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(true);
        const migratedSentinel = JSON.parse(
          await readFile(join(home, ".claude", ".cc-settings-version"), "utf8"),
        ) as Record<string, unknown>;
        expect(migratedSentinel.managed_files).toBeUndefined();
        expect(migratedSentinel.managed_files_manifest_version).toBeUndefined();

        // CLAUDE.md was NOT copied (file-copy phase was skipped).
        expect(existsSync(join(home, ".claude", "CLAUDE.md"))).toBe(false);

        // The migrate-only banner appears in stdout.
        expect(stdout).toContain("Migrate-only");

        const full = await runInstall(home);
        expect(full.exitCode, `${full.stdout}\n${full.stderr}`).toBe(0);
        const fullSentinel = JSON.parse(
          await readFile(join(home, ".claude", ".cc-settings-version"), "utf8"),
        ) as {
          managed_files: Record<string, string>;
          managed_files_manifest_version: number;
        };
        expect(fullSentinel.managed_files_manifest_version).toBe(
          CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
        );
        expect(Object.keys(fullSentinel.managed_files).sort()).toEqual(
          [...(await claudeManagedAllowedPaths(REPO, "full"))].sort(),
        );
        for (const hash of Object.values(fullSentinel.managed_files)) {
          expect(hash).toMatch(/^[a-f0-9]{64}$/);
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test("migrate-only preserves a real historical sentinel without inventing ownership", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-migrate-legacy-"));
    const claudeDir = join(home, ".claude");
    const sentinelPath = join(claudeDir, ".cc-settings-version");
    try {
      const { source, version } = await createHistoricalSourceFixture(home);
      await installHistoricalClaudeFiles(home, source, version);
      const legacy = {
        version,
        installed_at: "2025-01-01T00:00:00.000Z",
        repo_path: source,
        profile: "full",
        engine: "native-ts",
        engine_explicit: false,
      };
      await writeFile(sentinelPath, `${JSON.stringify(legacy, null, 2)}\n`);

      const migrate = await runInstall(home, ["--migrate-only"], "claude", {}, source);
      expect(migrate.exitCode, `${migrate.stdout}\n${migrate.stderr}`).toBe(0);
      const migrated = JSON.parse(await readFile(sentinelPath, "utf8")) as Record<string, unknown>;
      expect(migrated.managed_files).toBeUndefined();
      expect(migrated.managed_files_manifest_version).toBeUndefined();

      const full = await runInstall(home, [], "claude", {}, source);
      expect(full.exitCode, `${full.stdout}\n${full.stderr}`).toBe(0);
      const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
        managed_files_manifest_version: number;
      };
      expect(upgraded.managed_files_manifest_version).toBe(
        CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
      );
      expect(Object.keys(upgraded.managed_files).sort()).toEqual(
        [...(await claudeManagedAllowedPaths(source, "full"))].sort(),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.each([false, true])(
    "a real committed no-map install upgrades safely after migrate-only=%s",
    async (migrateOnlyFirst) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-historical-no-map-"));
      const claudeDir = join(home, ".claude");
      const sentinelPath = join(claudeDir, ".cc-settings-version");
      try {
        const { source, version } = await createHistoricalSourceFixture(home);
        const historical = await installHistoricalClaudeFiles(home, source, version);
        const historicalSkill = join(claudeDir, "skills", "cc", "SKILL.md");
        const historicalSkillBytes = await readFile(historicalSkill);
        const currentSkillBytes = await readFile(join(source, "skills", "cc", "SKILL.md"));
        expect(historicalSkillBytes).not.toEqual(currentSkillBytes);
        const personalAgent = join(claudeDir, "agents", "personal.md");
        const personalSkill = join(claudeDir, "skills", "personal", "SKILL.md");
        await mkdir(dirname(personalSkill), { recursive: true });
        await Promise.all([
          writeFile(personalAgent, "personal agent exact bytes\n"),
          writeFile(personalSkill, "personal skill exact bytes\n"),
          writeFile(
            sentinelPath,
            `${JSON.stringify(
              {
                version,
                installed_at: "2026-01-01T00:00:00.000Z",
                repo_path: source,
                profile: "full",
                engine: "native-ts",
                engine_explicit: false,
                mcp_written: {},
                auto_update: false,
              },
              null,
              2,
            )}\n`,
          ),
        ]);

        if (migrateOnlyFirst) {
          const migrate = await runInstall(home, ["--migrate-only"], "claude", {}, source);
          expect(migrate.exitCode, `${migrate.stdout}\n${migrate.stderr}`).toBe(0);
          const migrated = JSON.parse(await readFile(sentinelPath, "utf8")) as Record<
            string,
            unknown
          >;
          expect(migrated.version).toBe(version);
          expect(migrated.managed_files).toBeUndefined();
          expect(migrated.managed_files_manifest_version).toBeUndefined();
        }

        const legacySentinelBytes = await readFile(sentinelPath);
        const backupsBeforeUpdate = new Set(
          await readdir(join(claudeDir, "backups")).catch(() => []),
        );
        const update = await runInstall(home, [], "claude", {}, source);
        expect(update.exitCode, `${update.stdout}\n${update.stderr}`).toBe(0);
        expect(await readFile(historicalSkill)).toEqual(currentSkillBytes);
        expect(await readFile(personalAgent, "utf8")).toBe("personal agent exact bytes\n");
        expect(await readFile(personalSkill, "utf8")).toBe("personal skill exact bytes\n");
        const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_files: Record<string, string>;
          managed_files_manifest_version: number;
        };
        const currentPaths = [...(await claudeManagedAllowedPaths(source, "full"))].sort();
        expect(upgraded.managed_files_manifest_version).toBe(
          CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
        );
        expect(Object.keys(upgraded.managed_files).sort()).toEqual(currentPaths);
        for (const retired of historical.destinations.filter(
          (path) => !currentPaths.includes(path),
        )) {
          expect(existsSync(join(claudeDir, retired)), retired).toBe(false);
        }
        const legacyBackup = (await readdir(join(claudeDir, "backups"))).find(
          (name) => /^backup-.*\.tar\.gz$/.test(name) && !backupsBeforeUpdate.has(name),
        );
        expect(legacyBackup).toBeDefined();
        const legacyBackupId = (legacyBackup as string).replace(/^backup-|\.tar\.gz$/g, "");
        const rollback = await runInstall(
          home,
          [`--rollback=${legacyBackupId}`],
          "claude",
          {},
          source,
        );
        expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
        expect(await readFile(sentinelPath)).toEqual(legacySentinelBytes);
        expect(await readFile(historicalSkill)).toEqual(historicalSkillBytes);
        expect(await readFile(personalAgent, "utf8")).toBe("personal agent exact bytes\n");
        expect(await readFile(personalSkill, "utf8")).toBe("personal skill exact bytes\n");
        const futureUpdate = await runInstall(home, [], "claude", {}, source);
        expect(futureUpdate.exitCode, `${futureUpdate.stdout}\n${futureUpdate.stderr}`).toBe(0);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test.each(
    (["modified", "deleted"] as const).flatMap((mutation) =>
      (["full", "migrate-only"] as const).map((operation) => [mutation, operation] as const),
    ),
  )(
    "a %s retired historical file blocks %s before mutation",
    async (mutation, operation) => {
      const home = await mkdtemp(join(tmpdir(), `cc-e2e-historical-${mutation}-${operation}-`));
      const claudeDir = join(home, ".claude");
      try {
        const { source, version } = await createHistoricalSourceFixture(home);
        const historical = await installHistoricalClaudeFiles(home, source, version);
        expect(historical.destinations).toContain("rules/retired-legacy.md");
        const sentinel = join(claudeDir, ".cc-settings-version");
        const retired = join(claudeDir, "rules", "retired-legacy.md");
        const personal = join(claudeDir, "agents", "personal.md");
        await Promise.all([
          writeFile(
            sentinel,
            `${JSON.stringify({ version, repo_path: source, profile: "full" }, null, 2)}\n`,
          ),
          writeFile(personal, "personal exact bytes\n"),
        ]);
        if (mutation === "modified") await writeFile(retired, "user changed retired bytes\n");
        else await rm(retired);
        const before = await Promise.all([
          readFile(sentinel),
          readFile(retired).catch(() => null),
          readFile(personal),
        ]);

        const update = await runInstall(
          home,
          operation === "migrate-only" ? ["--migrate-only"] : [],
          "both",
          {},
          source,
        );

        expect(update.exitCode).not.toBe(0);
        expect(`${update.stdout}\n${update.stderr}`).toMatch(
          /destination collision|historical|changed|missing/i,
        );
        expect(
          await Promise.all([
            readFile(sentinel),
            readFile(retired).catch(() => null),
            readFile(personal),
          ]),
        ).toEqual(before);
        expect(existsSync(join(home, ".codex"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each([
    ["unresolved", "0.0.0-unresolved", 0, /does not resolve to exactly one/i],
    // A superseded version raw-matches two commits (intro + the release that
    // removed it); the resolver filters to the single true carrier, so the
    // upgrade proceeds past resolution and fail-closes on the unrestored files.
    ["superseded-but-unrestored", "13.13.0", 2, /Historical Claude managed file is missing/i],
  ] as const)(
    "%s legacy version fails before a combined upgrade mutates either product",
    async (_case, version, expectedCommitCount, expectedError) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-historical-version-"));
      const claudeDir = join(home, ".claude");
      try {
        expect((await historicalCommit(REPO, version)).length).toBe(expectedCommitCount);
        await mkdir(claudeDir);
        const sentinel = join(claudeDir, ".cc-settings-version");
        const personal = join(claudeDir, "personal.txt");
        const sentinelBytes = `${JSON.stringify({ version, repo_path: REPO, profile: "full" })}\n`;
        await Promise.all([
          writeFile(sentinel, sentinelBytes),
          writeFile(personal, "personal exact bytes\n"),
        ]);

        const update = await runInstall(home, [], "both");

        expect(update.exitCode).not.toBe(0);
        expect(`${update.stdout}\n${update.stderr}`).toMatch(expectedError);
        expect(await readFile(sentinel, "utf8")).toBe(sentinelBytes);
        expect(await readFile(personal, "utf8")).toBe("personal exact bytes\n");
        expect(existsSync(join(home, ".codex"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test.each([
    ["full", "light"],
    ["light", "full"],
  ] as const)(
    "migrate-only from %s to %s preserves ownership for the next setup",
    async (installedProfile, settingsProfile) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-migrate-profile-"));
      const sentinelPath = join(home, ".claude", ".cc-settings-version");
      const readOwnership = async () => JSON.parse(await readFile(sentinelPath, "utf8"));
      try {
        const install = await runInstall(home, installedProfile === "light" ? ["--light"] : []);
        expect(install.exitCode, install.stderr).toBe(0);
        const before = await readOwnership();
        const migrate = await runInstall(home, [
          "--migrate-only",
          ...(settingsProfile === "light" ? ["--light"] : []),
        ]);
        expect(migrate.exitCode, migrate.stderr).toBe(0);
        const after = await readOwnership();
        const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
        expect(Boolean(settings.hooks)).toBe(settingsProfile === "full");
        expect(Boolean(after.mcp_written)).toBe(settingsProfile === "full");
        const reinstall = await runInstall(home, settingsProfile === "light" ? ["--light"] : []);
        expect(reinstall.exitCode, reinstall.stderr).toBe(0);
        expect(after.profile).toBe(installedProfile);
        expect(after.version).toBe(before.version);
        expect(after.managed_files_manifest_version).toBe(before.managed_files_manifest_version);
        expect(Object.keys(after.managed_files).sort()).toEqual(
          Object.keys(before.managed_files).sort(),
        );
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test("a full settings migration over light tracks changed and retired team env defaults", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-migrate-env-"));
    const claudeDir = join(home, ".claude");
    const sentinelPath = join(claudeDir, ".cc-settings-version");
    const readSettings = async () =>
      JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"));
    try {
      const source = await copySourceFixture(home);
      await mkdir(join(source, "node_modules"));
      const install = (...args: string[]) => runInstall(home, args, "claude", {}, source);
      const light = await install("--light");
      expect(light.exitCode, light.stderr).toBe(0);
      const before = JSON.parse(await readFile(sentinelPath, "utf8"));
      const fragment = join(source, "config", "999-test-env.json");
      await writeFile(
        fragment,
        JSON.stringify({
          env: { OSS343_CHANGED: "old", OSS343_RETIRED: "old", OSS343_PERSONAL: "old" },
        }),
      );
      const migration = await install("--migrate-only");
      expect(migration.exitCode, migration.stderr).toBe(0);
      const migrated = JSON.parse(await readFile(sentinelPath, "utf8"));
      expect(Object.keys(migrated.managed_files).sort()).toEqual(
        Object.keys(before.managed_files).sort(),
      );
      expect(migrated.managed_files[".cc-settings-src-manifest"]).toBe(
        before.managed_files[".cc-settings-src-manifest"],
      );
      const settings = await readSettings();
      expect(settings.env).toMatchObject({ OSS343_CHANGED: "old", OSS343_RETIRED: "old" });
      settings.env.OSS343_PERSONAL = "edited";
      await writeFile(join(claudeDir, "settings.json"), JSON.stringify(settings));
      await writeFile(fragment, JSON.stringify({ env: { OSS343_CHANGED: "new" } }));

      const upgrade = await install();
      expect(upgrade.exitCode, upgrade.stderr).toBe(0);
      const updated = await readSettings();
      expect(updated.env).toMatchObject({ OSS343_CHANGED: "new", OSS343_PERSONAL: "edited" });
      expect(updated.env).not.toHaveProperty("OSS343_RETIRED");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("migrate-only rejects a changed generated file before ownership mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-migrate-versioned-"));
    const claudeDir = join(home, ".claude");
    const sentinelPath = join(claudeDir, ".cc-settings-version");
    const generatedPath = join(claudeDir, ".cc-settings-hooks-fingerprint");
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      const sentinelBytes = await readFile(sentinelPath);
      await writeFile(generatedPath, "user-changed generated bytes\n");

      const migrate = await runInstall(home, ["--migrate-only"]);
      expect(migrate.exitCode).not.toBe(0);
      expect(`${migrate.stdout}\n${migrate.stderr}`).toMatch(
        /managed file is missing or modified/i,
      );
      expect(await readFile(sentinelPath)).toEqual(sentinelBytes);
      expect(await readFile(generatedPath, "utf8")).toBe("user-changed generated bytes\n");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test(
    "--migrate-only rejects Codex-only and treats both targets as Claude-only",
    async () => {
      const codexOnlyHome = await mkdtemp(join(tmpdir(), "cc-e2e-mig-codex-"));
      const bothHome = await mkdtemp(join(tmpdir(), "cc-e2e-mig-both-"));
      try {
        const codexOnly = await runInstall(codexOnlyHome, ["--migrate-only"], "codex");
        expect(codexOnly.exitCode).not.toBe(0);
        expect(existsSync(join(codexOnlyHome, ".claude"))).toBe(false);
        expect(existsSync(join(codexOnlyHome, ".codex"))).toBe(false);

        const both = await runInstall(bothHome, ["--migrate-only"], "both");
        if (both.exitCode !== 0) {
          throw new Error(
            `both-target migrate-only failed (${both.exitCode})\nstdout:\n${both.stdout}\nstderr:\n${both.stderr}`,
          );
        }
        expect(existsSync(join(bothHome, ".claude", "settings.json"))).toBe(true);
        expect(existsSync(join(bothHome, ".claude", ".cc-settings-version"))).toBe(true);
        expect(existsSync(join(bothHome, ".claude", "CLAUDE.md"))).toBe(false);
        for (const codexManagedPath of [
          ".cc-settings-version",
          "AGENTS.md",
          "darkroom/source",
          "agents/implementer.toml",
          "rules/darkroom.rules",
        ]) {
          expect(existsSync(join(bothHome, ".codex", codexManagedPath))).toBe(false);
        }
      } finally {
        await Promise.all([
          rm(codexOnlyHome, { recursive: true, force: true }),
          rm(bothHome, { recursive: true, force: true }),
        ]);
      }
    },
    { timeout: 90_000 },
  );

  test.skipIf(process.platform === "win32")(
    "a Codex-only full install offers rsrc and keeps ~/.claude untouched",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-codex-rsrc-"));
      try {
        // CC_SKIP_DEPS=0 opens the offer. A PATH without rsrc and an empty uv tool
        // dir keep a host install from hiding it; with no terminal it only hints.
        const path = (process.env.PATH ?? "")
          .split(delimiter)
          .filter((dir) => dir && !existsSync(join(dir, "rsrc")))
          .join(delimiter);
        const env = { CC_SKIP_DEPS: "0", PATH: path, UV_TOOL_BIN_DIR: join(home, "uv-tools") };
        const hint =
          "Optional: `uv tool install git+https://github.com/SamuelZ12/research-sources@";

        const install = await runInstall(home, [], "codex", env);
        const out = `${install.stdout}\n${install.stderr}`;
        expect(install.exitCode, out).toBe(0);
        expect(out).toContain(hint);
        expect(existsSync(join(home, ".claude"))).toBe(false);

        const silenced = await runInstall(home, [], "codex", { ...env, CC_RSRC: "0" });
        expect(silenced.exitCode).toBe(0);
        expect(`${silenced.stdout}\n${silenced.stderr}`).not.toContain(hint);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 180_000 },
  );
});

describe("install E2E — light profile", () => {
  test(
    "--light fresh install: only share-learning skill, no CLAUDE.md/AGENTS.md, settings=$schema+statusLine only",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-light-"));
      try {
        const result = await runInstall(home, ["--light"]);
        if (result.exitCode !== 0) {
          throw new Error(
            `light installer failed (${result.exitCode})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
          );
        }

        const claudeDir = join(home, ".claude");

        // Skills: ONLY share-learning.
        const skillsDir = join(claudeDir, "skills");
        const installedSkills = new Set(await readdir(skillsDir).catch(() => []));
        for (const skill of LIGHT_SKILLS) {
          expect(installedSkills.has(skill), `skill "${skill}" should be installed`).toBe(true);
        }
        for (const installed of installedSkills) {
          expect(
            (LIGHT_SKILLS as readonly string[]).includes(installed),
            `"${installed}" should NOT be in a light install`,
          ).toBe(true);
        }

        // No agents dir (or empty).
        const agentsDir = join(claudeDir, "agents");
        if (existsSync(agentsDir)) {
          const agentFiles = (await readdir(agentsDir).catch(() => [])).filter((f) =>
            f.endsWith(".md"),
          );
          expect(agentFiles.length).toBe(0);
        }

        // No CLAUDE.md.
        expect(existsSync(join(claudeDir, "CLAUDE.md"))).toBe(false);
        // No AGENTS.md.
        expect(existsSync(join(claudeDir, "AGENTS.md"))).toBe(false);
        for (const dir of ["rules", "contexts", "profiles"]) {
          const entries = await readdir(join(claudeDir, dir)).catch(() => []);
          expect(entries, `${dir}/ must contain no managed light-profile files`).toHaveLength(0);
        }
        // No docs/ (or empty).
        if (existsSync(join(claudeDir, "docs"))) {
          const docFiles = (await readdir(join(claudeDir, "docs")).catch(() => [])).filter((f) =>
            f.endsWith(".md"),
          );
          expect(docFiles.length).toBe(0);
        }

        // settings.json: only $schema + statusLine — no mcpServers, no hooks, no env,
        // no permissions.
        const settingsRaw = await readFile(join(claudeDir, "settings.json"), "utf8");
        const settings = JSON.parse(settingsRaw) as Record<string, unknown>;
        expect(settings.$schema).toBeTruthy();
        expect(settings.statusLine).toBeTruthy();
        expect(
          "mcpServers" in settings && Object.keys(settings.mcpServers as object).length > 0,
        ).toBe(false);
        expect("hooks" in settings && Object.keys(settings.hooks as object).length > 0).toBe(false);
        expect(
          "env" in settings &&
            (settings.env as Record<string, unknown>).CLAUDE_CODE_EFFORT_LEVEL !== undefined,
        ).toBe(false);
        expect(
          "permissions" in settings &&
            ((settings.permissions as Record<string, unknown[]>).allow?.length ?? 0) > 0,
        ).toBe(false);

        // src/ is present (statusLine command references it).
        expect(existsSync(join(claudeDir, "src"))).toBe(true);

        // Sentinel profile === "light".
        const sentinel = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
        ) as { profile?: string; managed_files?: Record<string, string> };
        expect(sentinel.profile).toBe("light");
        expect(sentinel.managed_files?.[".cc-settings-baseline.json"]).toBeUndefined();
        expect(existsSync(join(claudeDir, ".cc-settings-baseline.json"))).toBe(false);

        const uninstall = await runInstall(home, ["--uninstall"]);
        expect(uninstall.exitCode).toBe(0);
        expect(existsSync(join(claudeDir, ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(claudeDir, "src"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test(
    "full → light switch: cc-settings footprint gone, only share-learning remains",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-switch-fl-"));
      try {
        // First: full install.
        const full = await runInstall(home, []);
        expect(full.exitCode).toBe(0);

        // Verify full install has CLAUDE.md before the switch.
        expect(existsSync(join(home, ".claude", "CLAUDE.md"))).toBe(true);

        // Second: switch to light.
        const light = await runInstall(home, ["--light"]);
        if (light.exitCode !== 0) {
          throw new Error(
            `light switch failed (${light.exitCode})\nstdout:\n${light.stdout}\nstderr:\n${light.stderr}`,
          );
        }

        const claudeDir = join(home, ".claude");

        // skills: only share-learning.
        const skillsDir = join(claudeDir, "skills");
        const installedSkills = new Set(await readdir(skillsDir).catch(() => []));
        for (const skill of LIGHT_SKILLS) {
          expect(installedSkills.has(skill), `skill "${skill}" should be present`).toBe(true);
        }
        for (const installed of installedSkills) {
          expect(
            (LIGHT_SKILLS as readonly string[]).includes(installed),
            `"${installed}" should NOT be present after full→light switch`,
          ).toBe(true);
        }

        // No CLAUDE.md / AGENTS.md after switch.
        expect(existsSync(join(claudeDir, "CLAUDE.md"))).toBe(false);
        expect(existsSync(join(claudeDir, "AGENTS.md"))).toBe(false);
        // No agents dir files.
        if (existsSync(join(claudeDir, "agents"))) {
          const agentFiles = (await readdir(join(claudeDir, "agents")).catch(() => [])).filter(
            (f) => f.endsWith(".md"),
          );
          expect(agentFiles.length).toBe(0);
        }
        for (const dir of ["rules", "contexts", "profiles", "docs"]) {
          const entries = await readdir(join(claudeDir, dir)).catch(() => []);
          expect(entries, `${dir}/ must contain no managed full-profile files`).toHaveLength(0);
        }

        // settings.json: no cc-settings env, no cc-settings permissions, no cc-settings hooks.
        const settings = JSON.parse(
          await readFile(join(claudeDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        // No CLAUDE_CODE_EFFORT_LEVEL.
        const env = (settings.env ?? {}) as Record<string, unknown>;
        expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
        // No mcpServers with cc-settings content.
        const mcp = (settings.mcpServers ?? {}) as Record<string, unknown>;
        expect("context7" in mcp).toBe(false);
        // No cc-settings hooks.
        const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
        const allHookCommands = Object.values(hooks)
          .flat()
          .flatMap((g: unknown) => {
            const gr = g as { hooks?: Array<{ command?: string }> };
            return (gr.hooks ?? []).map((h) => h.command ?? "");
          });
        expect(
          allHookCommands.some(
            (c) => c.includes("/.claude/src/hooks/") || c.includes("/.claude/src/scripts/"),
          ),
        ).toBe(false);

        // No cc-settings scalar/object settings leaked from the full install
        // (sandbox, teammateMode, spinnerVerbs, attribution, …). A clean full→light
        // switch with no user-authored settings must reduce to exactly $schema + statusLine.
        expect(Object.keys(settings).sort()).toEqual(["$schema", "statusLine"]);

        // Sentinel profile === "light".
        const sentinel = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
        ) as { profile?: string; managed_files?: Record<string, string> };
        expect(sentinel.profile).toBe("light");
        expect(sentinel.managed_files?.[".cc-settings-baseline.json"]).toBeUndefined();
        expect(existsSync(join(claudeDir, ".cc-settings-baseline.json"))).toBe(false);

        const uninstall = await runInstall(home, ["--uninstall"]);
        expect(uninstall.exitCode).toBe(0);
        expect(existsSync(join(claudeDir, ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(claudeDir, "src"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 120_000 },
  );

  test(
    "light → full switch: CLAUDE.md present, agents present, all skills present, sentinel=full",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-switch-lf-"));
      try {
        // First: light install.
        const light = await runInstall(home, ["--light"]);
        expect(light.exitCode).toBe(0);

        // Second: switch to full.
        const full = await runInstall(home, []);
        if (full.exitCode !== 0) {
          throw new Error(
            `full switch failed (${full.exitCode})\nstdout:\n${full.stdout}\nstderr:\n${full.stderr}`,
          );
        }

        const claudeDir = join(home, ".claude");

        // CLAUDE.md and AGENTS.md restored.
        expect(existsSync(join(claudeDir, "CLAUDE.md"))).toBe(true);
        expect(existsSync(join(claudeDir, "AGENTS.md"))).toBe(true);

        // agents/ has content.
        const agentsDir = join(claudeDir, "agents");
        expect(existsSync(agentsDir)).toBe(true);
        const agentFiles = (await readdir(agentsDir).catch(() => [])).filter((f) =>
          f.endsWith(".md"),
        );
        expect(agentFiles.length).toBeGreaterThan(0);

        // skills has more than just share-learning.
        const skillsDir = join(claudeDir, "skills");
        const installedSkills = await readdir(skillsDir).catch(() => []);
        expect(installedSkills.length).toBeGreaterThan(1);

        // settings.json has statusLine (full inherits it).
        const settings = JSON.parse(
          await readFile(join(claudeDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        expect(settings.statusLine).toBeTruthy();

        // Sentinel profile === "full".
        const sentinel = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
        ) as { profile?: string };
        expect(sentinel.profile).toBe("full");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 120_000 },
  );
});
