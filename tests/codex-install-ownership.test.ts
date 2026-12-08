import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  BROWSEE_MCP_SERVER,
  type CodexOwnership,
  readSentinel,
  writeCodexSentinel,
} from "../src/lib/codex-install-state.ts";
import {
  CURRENT_RUNTIME_MANIFEST_VERSION,
  RUNTIME_SOURCE_FILES,
  runtimePathsForVersion,
} from "../src/lib/codex-runtime-manifests.ts";
import {
  copySourceFixture,
  expectPathsExact,
  expectSuccess,
  INSTALL_TIMEOUT_MS,
  managedAgentNames,
  REPO,
  runCodex,
  snapshotPaths,
} from "./support/codex-install.ts";
import { prependTestPath } from "./support/portable-process.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("Codex installer lifecycle", () => {
  test("Codex sentinel writer and reader enforce profile-scoped MCP ownership", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-mcp-ownership-"));
    const sentinelPath = join(home, ".cc-settings-version");
    const core = {
      version: "1.0.0",
      installed_at: "2026-01-01T00:00:00.000Z",
      repo_path: home,
      managed_agents: [],
      runtime_manifest_version: CURRENT_RUNTIME_MANIFEST_VERSION,
    };
    const hashes = { [BROWSEE_MCP_SERVER]: "a".repeat(64) };
    const lightWithHashes = {
      ...core,
      profile: "light" as const,
      managed_mcp_server_hashes: hashes,
    };
    const full = { ...core, profile: "full" as const, managed_mcp_server_hashes: hashes };
    const mismatchedMcp = { ...full, managed_mcp_servers: [] };
    // @ts-expect-error Light ownership cannot record MCP hashes.
    lightWithHashes satisfies CodexOwnership;
    // @ts-expect-error The writer derives MCP names from the hashes.
    mismatchedMcp satisfies CodexOwnership;
    try {
      await writeCodexSentinel(sentinelPath, full);
      const encoded = {
        ...full,
        managed_mcp_servers: [BROWSEE_MCP_SERVER],
      };
      expect(JSON.parse(await readFile(sentinelPath, "utf8"))).toEqual(encoded);
      expect(await readSentinel(sentinelPath)).toEqual(encoded);
      await writeFile(
        sentinelPath,
        JSON.stringify({ ...lightWithHashes, managed_mcp_servers: [BROWSEE_MCP_SERVER] }),
      );
      await expect(readSentinel(sentinelPath)).rejects.toThrow("Light Codex sentinel claims");
      await writeFile(sentinelPath, JSON.stringify(mismatchedMcp));
      await expect(readSentinel(sentinelPath)).rejects.toThrow("Invalid managed MCP servers");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  async function expectUnsafeBackupDescendantRejected(
    operation: "install" | "rollback" | "uninstall",
    invalidKind: "symlink" | "wrong-type",
  ): Promise<void> {
    const home = await mkdtemp(join(tmpdir(), `cc-codex-backup-${operation}-${invalidKind}-`));
    const codexHome = join(home, ".codex");
    const backupsDir = join(codexHome, "backups", "cc-settings");
    try {
      expectSuccess(await runCodex(home));
      if (operation === "rollback") expectSuccess(await runCodex(home));
      const invalid = join(codexHome, "darkroom", "source", "src", "lib", `unsafe-${invalidKind}`);
      if (invalidKind === "symlink") {
        await symlink(join(home, "outside"), invalid);
      } else {
        const mkfifo = Bun.spawn(["mkfifo", invalid], { stdout: "pipe", stderr: "pipe" });
        const [exitCode, stderr] = await Promise.all([
          mkfifo.exited,
          new Response(mkfifo.stderr).text(),
        ]);
        expect(exitCode, stderr).toBe(0);
      }
      const before = await snapshotPaths([
        join(codexHome, ".cc-settings-version"),
        join(codexHome, "AGENTS.md"),
        join(codexHome, "agents", "implementer.toml"),
        join(codexHome, "rules", "darkroom.rules"),
      ]);
      const backupsBefore = (await readdir(backupsDir)).sort();
      const args = operation === "install" ? [] : [`--${operation}`];

      const result = await runCodex(home, args);
      expect(result.exitCode).not.toBe(0);
      await expectPathsExact(before);
      expect((await lstat(invalid)).isSymbolicLink()).toBe(invalidKind === "symlink");
      expect((await readdir(backupsDir)).sort()).toEqual(backupsBefore);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  test.each(["install", "rollback", "uninstall"] as const)(
    "%s fails closed when the live Codex backup source contains a symlink descendant",
    async (operation) => expectUnsafeBackupDescendantRejected(operation, "symlink"),
    240_000,
  );

  // Windows has no mkfifo command or POSIX FIFO file type. Keep the symlink
  // contract above active there and skip only these three named-pipe fixtures.
  test.skipIf(process.platform === "win32").each(["install", "rollback", "uninstall"] as const)(
    "%s fails closed for a FIFO descendant (Windows skipped: POSIX FIFOs are unavailable)",
    async (operation) => expectUnsafeBackupDescendantRejected(operation, "wrong-type"),
    240_000,
  );

  test("managed-source backups exclude node_modules links and regenerate dependencies", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-runtime-backup-filter-"));
    const codexHome = join(home, ".codex");
    try {
      expectSuccess(await runCodex(home));
      const managedSource = join(codexHome, "darkroom", "source");
      const typescriptBin = join(managedSource, "node_modules", "typescript", "bin");
      const binDir = join(managedSource, "node_modules", ".bin");
      await Promise.all([
        mkdir(typescriptBin, { recursive: true }),
        mkdir(binDir, { recursive: true }),
      ]);
      await writeFile(join(typescriptBin, "tsc"), "#!/bin/sh\nexit 0\n");
      await symlink("../typescript/bin/tsc", join(binDir, "tsc"));
      expectSuccess(await runCodex(home));
      expect(existsSync(join(managedSource, "node_modules"))).toBe(false);
      expectSuccess(await runCodex(home, ["--rollback"]));
      expect(existsSync(join(managedSource, "node_modules"))).toBe(false);
      expectSuccess(await runCodex(home, ["--uninstall"]));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 240_000);

  test("managed runtime source is an allowlist, not a repository clone", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-runtime-"));
    try {
      const source = await copySourceFixture(home);
      await Promise.all([
        writeFile(join(source, ".env.local"), "SECRET=nope\n"),
        writeFile(join(source, ".npmrc"), "//registry/:_authToken=nope\n"),
        writeFile(join(source, "PLAN.md"), "plan\n"),
        mkdir(join(source, ".venv"), { recursive: true }).then(() =>
          writeFile(join(source, ".venv", "secret"), "nope\n"),
        ),
        mkdir(join(source, ".tldr"), { recursive: true }).then(() =>
          writeFile(join(source, ".tldr", "index"), "nope\n"),
        ),
        mkdir(join(source, "src", "lib", ".tldr"), { recursive: true }).then(() =>
          writeFile(join(source, "src", "lib", ".tldr", "status"), "nope\n"),
        ),
        writeFile(join(source, "src", "lib", ".env.local"), "SECRET=nope\n"),
        writeFile(join(source, "src", "lib", ".npmrc"), "registry=nope\n"),
        writeFile(join(source, "src", "lib", "secret.pem"), "nope\n"),
        writeFile(join(source, "src", "lib", "cache.tsbuildinfo"), "nope\n"),
        writeFile(join(source, "src", "lib", "user-created.ts"), "export const secret = true\n"),
        writeFile(
          join(source, "src", "scripts", "user-created.ts"),
          "export const secret = true\n",
        ),
        writeFile(join(source, "skills", "fix", "user-note.txt"), "private note\n"),
        writeFile(join(source, "codex", "user-created.json"), "{}\n"),
        mkdir(join(source, "skills", "x", "tmp"), { recursive: true }).then(() =>
          writeFile(join(source, "skills", "x", "tmp", "junk"), "nope\n"),
        ),
      ]);

      expectSuccess(await runCodex(home, [], "codex", {}, source));
      const installed = join(home, ".codex", "darkroom", "source");
      for (const excluded of [
        ".env.local",
        ".npmrc",
        ".venv",
        ".tldr",
        "PLAN.md",
        "docs",
        "hooks",
        ".git",
      ]) {
        expect(existsSync(join(installed, excluded)), `${excluded} must not be copied`).toBe(false);
      }
      for (const required of [
        "plugin.json",
        "mcp.json",
        ".mcp.json",
        "codex",
        "skills",
        "src",
      ] as const) {
        expect(existsSync(join(installed, required)), `${required} must be copied`).toBe(true);
      }
      for (const excluded of [
        "src/lib/.tldr/status",
        "src/lib/.env.local",
        "src/lib/.npmrc",
        "src/lib/secret.pem",
        "src/lib/cache.tsbuildinfo",
        "src/lib/user-created.ts",
        "src/scripts/user-created.ts",
        "skills/fix/user-note.txt",
        "codex/user-created.json",
        "skills/x/tmp/junk",
      ]) {
        expect(existsSync(join(installed, excluded)), `${excluded} must not be copied`).toBe(false);
      }
      for (const required of [
        ".claude-plugin/marketplace.json",
        "plugin.json",
        "mcp.json",
        ".mcp.json",
        "codex/hooks.json",
        "skills/fix/SKILL.md",
        "src/lib/codex-install.ts",
        "src/scripts/codex-hook.ts",
        "package.json",
        "bun.lock",
        "tsconfig.json",
      ]) {
        expect(existsSync(join(installed, required)), `${required} must be packaged`).toBe(true);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 120_000);

  test.each(
    [
      "AGENTS.md",
      "codex/AGENTS.append.md",
      "codex/rules/darkroom.rules",
      "agents/implementer.md",
      "plugin.json",
      "mcp.json",
      ".mcp.json",
      "codex/hooks.json",
    ].flatMap((artifact) => [
      [artifact, "codex"],
      [artifact, "both"],
    ]) as Array<[string, "codex" | "both"]>,
  )(
    "a symlinked selected source artifact %s aborts target %s before mutation",
    async (artifact, target) => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-source-link-"));
      try {
        const source = await copySourceFixture(home);
        const outside = join(home, "outside-source-target");
        await writeFile(outside, "outside exact bytes\n");
        await unlink(join(source, artifact));
        await symlink(outside, join(source, artifact));

        const result = await runCodex(home, [], target, {}, source);
        expect(result.exitCode).not.toBe(0);
        expect(existsSync(join(home, ".claude"))).toBe(false);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
        expect(await readFile(outside, "utf8")).toBe("outside exact bytes\n");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test.each(
    (["unexpected-file", "nested-file", "symlink", "missing-expected"] as const).flatMap(
      (mutation) => (["codex", "both"] as const).map((target) => [mutation, target] as const),
    ),
  )(
    "source agents boundary rejects %s for target %s before product mutation",
    async (mutation, target) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-agent-source-${mutation}-${target}-`));
      try {
        const source = await copySourceFixture(home);
        const agents = join(source, "agents");
        if (mutation === "unexpected-file") {
          await writeFile(join(agents, "foo.md"), "---\nname: foo\n---\n");
        } else if (mutation === "nested-file") {
          await mkdir(join(agents, "nested"));
          await writeFile(join(agents, "nested", "foo.md"), "nested\n");
        } else if (mutation === "symlink") {
          await symlink(join(source, "AGENTS.md"), join(agents, "foo.md"));
        } else {
          await rm(join(agents, "implementer.md"));
        }

        const result = await runCodex(home, [], target, {}, source);

        expect(result.exitCode).not.toBe(0);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(home, ".claude"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("unsafe agent names in sentinels and backup manifests fail before mutation", async () => {
    const sentinelHome = await mkdtemp(join(tmpdir(), "cc-codex-bad-sentinel-"));
    const backupHome = await mkdtemp(join(tmpdir(), "cc-codex-bad-backup-"));
    try {
      const sentinelPath = join(sentinelHome, ".codex", ".cc-settings-version");
      await mkdir(dirname(sentinelPath), { recursive: true });
      const sentinelBytes = `${JSON.stringify({
        version: "1.0.0",
        installed_at: new Date(0).toISOString(),
        profile: "full",
        repo_path: REPO,
        managed_agents: ["../escape"],
      })}\n`;
      await writeFile(sentinelPath, sentinelBytes);
      const sentinelResult = await runCodex(sentinelHome);
      expect(sentinelResult.exitCode).not.toBe(0);
      expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBytes);
      expect(existsSync(join(sentinelHome, ".claude"))).toBe(false);

      const backup = join(backupHome, ".codex", "backups", "cc-settings", "bad");
      await mkdir(backup, { recursive: true });
      const marker = join(backupHome, ".codex", "AGENTS.md");
      await writeFile(marker, "keep\n");
      await writeFile(
        join(backup, "manifest.json"),
        `${JSON.stringify({
          createdAt: new Date(0).toISOString(),
          present: [],
          previousManagedAgents: ["../escape"],
          nextManagedAgents: [],
        })}\n`,
      );
      const rollback = await runCodex(backupHome, ["--rollback=bad"]);
      expect(rollback.exitCode).not.toBe(0);
      expect(await readFile(marker, "utf8")).toBe("keep\n");
    } finally {
      await Promise.all([
        rm(sentinelHome, { recursive: true, force: true }),
        rm(backupHome, { recursive: true, force: true }),
      ]);
    }
  }, 120_000);

  test.each(["light", "rollback", "uninstall"] as const)(
    "%s rejects a sentinel that claims a correctly hashed personal Codex agent",
    async (operation) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-personal-sentinel-${operation}-`));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        if (operation === "rollback") expectSuccess(await runCodex(home));
        const personal = join(codexHome, "agents", "personal.toml");
        const personalBytes = 'name = "personal"\n';
        await writeFile(personal, personalBytes);
        const sentinelPath = join(codexHome, ".cc-settings-version");
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_agents: string[];
          managed_agent_hashes: Record<string, string>;
        };
        sentinel.managed_agents.push("personal");
        sentinel.managed_agent_hashes.personal = new Bun.CryptoHasher("sha256")
          .update(personalBytes)
          .digest("hex");
        const sentinelBytes = `${JSON.stringify(sentinel, null, 2)}\n`;
        await writeFile(sentinelPath, sentinelBytes);
        const before = await snapshotPaths([
          sentinelPath,
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          personal,
        ]);
        const args = operation === "light" ? ["--light"] : [`--${operation}`];

        const result = await runCodex(home, args);
        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each(
    (["install", "light", "rollback", "uninstall"] as const).flatMap((operation) =>
      (["runtime-file", "unexpected-source-file", "managed-instructions"] as const).map(
        (mutation) => [operation, mutation] as const,
      ),
    ),
  )(
    "%s rejects modified Codex-owned %s before any mutation",
    async (operation, mutation) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-owned-${operation}-${mutation}-`));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        if (operation === "rollback") expectSuccess(await runCodex(home));
        if (mutation === "runtime-file") {
          const runtime = join(codexHome, "darkroom", "source", "package.json");
          await writeFile(runtime, `${await readFile(runtime, "utf8")}\n`);
        } else if (mutation === "unexpected-source-file") {
          await writeFile(
            join(codexHome, "darkroom", "source", "user-created.txt"),
            "user bytes\n",
          );
        } else {
          const instructions = join(codexHome, "AGENTS.md");
          await writeFile(
            instructions,
            (await readFile(instructions, "utf8")).replace(
              "Use the native custom agents",
              "User changed the managed block. Use the native custom agents",
            ),
          );
        }
        const before = await snapshotPaths([
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          join(codexHome, "rules", "darkroom.rules"),
          join(codexHome, "darkroom", "source", "package.json"),
          join(codexHome, "darkroom", "source", "user-created.txt"),
        ]);
        const args =
          operation === "install" ? [] : operation === "light" ? ["--light"] : [`--${operation}`];

        const result = await runCodex(home, args);

        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test.each(["managed_source_hashes", "managed_instructions_hash"] as const)(
    "legacy full sentinel missing %s fails closed before lifecycle mutation",
    async (field) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-legacy-${field}-`));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        const sentinelPath = join(codexHome, ".cc-settings-version");
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as Record<
          string,
          unknown
        >;
        delete sentinel[field];
        await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);
        const before = await snapshotPaths([
          sentinelPath,
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          join(codexHome, "rules", "darkroom.rules"),
        ]);

        const result = await runCodex(home, ["--uninstall"]);

        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("an older full Codex agent subset upgrades safely and uninstall removes only its claims", async () => {
    const upgradeHome = await mkdtemp(join(tmpdir(), "cc-codex-agent-upgrade-"));
    const uninstallHome = await mkdtemp(join(tmpdir(), "cc-codex-agent-subset-uninstall-"));
    try {
      for (const [home, operation] of [
        [upgradeHome, "upgrade"],
        [uninstallHome, "uninstall"],
      ] as const) {
        expectSuccess(await runCodex(home));
        const codexHome = join(home, ".codex");
        const sentinelPath = join(codexHome, ".cc-settings-version");
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_agents: string[];
          managed_agent_hashes: Record<string, string>;
        };
        const omitted = sentinel.managed_agents.at(-1) as string;
        sentinel.managed_agents = sentinel.managed_agents.filter((name) => name !== omitted);
        delete sentinel.managed_agent_hashes[omitted];
        await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);
        const omittedPath = join(codexHome, "agents", `${omitted}.toml`);
        if (operation === "upgrade") {
          await rm(omittedPath);
          expectSuccess(await runCodex(home));
          expect(await managedAgentNames(codexHome)).toContain(omitted);
          expect(existsSync(omittedPath)).toBe(true);
        } else {
          const omittedBytes = await readFile(omittedPath, "utf8");
          expectSuccess(await runCodex(home, ["--uninstall"]));
          expect(await readFile(omittedPath, "utf8")).toBe(omittedBytes);
          expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(false);
        }
      }
    } finally {
      await Promise.all([
        rm(upgradeHome, { recursive: true, force: true }),
        rm(uninstallHome, { recursive: true, force: true }),
      ]);
    }
  }, 240_000);

  test.each(["previousManagedAgents", "nextManagedAgents"] as const)(
    "rollback rejects a backup whose %s claims a personal agent payload",
    async (manifestField) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-personal-backup-${manifestField}-`));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        const beforeBackups = new Set(await readdir(join(codexHome, "backups", "cc-settings")));
        expectSuccess(await runCodex(home));
        const backupId = (await readdir(join(codexHome, "backups", "cc-settings"))).find(
          (name) => !beforeBackups.has(name),
        );
        expect(backupId).toBeDefined();
        const personal = join(codexHome, "agents", "personal.toml");
        await writeFile(personal, 'name = "personal"\n');
        const backup = join(codexHome, "backups", "cc-settings", backupId as string);
        const manifestPath = join(backup, "manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
          string,
          unknown
        >;
        const names = manifest[manifestField] as string[];
        names.push("personal");
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        const payload = join(backup, "files", "agents", "personal.toml");
        await mkdir(dirname(payload), { recursive: true });
        await writeFile(payload, 'name = "personal"\n');
        const before = await snapshotPaths([
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
          personal,
        ]);

        const result = await runCodex(home, [`--rollback=${backupId}`]);
        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each([
    "previous-set-differs-from-sentinel",
    "sentinel-omitted-with-agent-payload",
    "sentinel-present-with-empty-previous-set",
    "declared-agent-payload-missing",
    "orphan-agent-payload",
  ] as const)(
    "rollback rejects internally inconsistent Codex backup ownership: %s",
    async (tamper) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-backup-cross-check-${tamper}-`));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        const beforeIds = new Set(await readdir(join(codexHome, "backups", "cc-settings")));
        expectSuccess(await runCodex(home));
        const backupId = (await readdir(join(codexHome, "backups", "cc-settings"))).find(
          (name) => !beforeIds.has(name),
        );
        expect(backupId).toBeDefined();
        const backup = join(codexHome, "backups", "cc-settings", backupId as string);
        const manifestPath = join(backup, "manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
          present: string[];
          previousManagedAgents: string[];
        };
        const managedName = manifest.previousManagedAgents[0];
        expect(managedName).toBeDefined();
        const agentRelative = join("agents", `${managedName}.toml`);
        if (tamper === "previous-set-differs-from-sentinel") {
          manifest.previousManagedAgents = manifest.previousManagedAgents.slice(1);
        } else if (tamper === "sentinel-omitted-with-agent-payload") {
          manifest.present = manifest.present.filter((path) => path !== ".cc-settings-version");
        } else if (tamper === "sentinel-present-with-empty-previous-set") {
          manifest.previousManagedAgents = [];
        } else if (tamper === "declared-agent-payload-missing") {
          await rm(join(backup, "files", agentRelative));
        } else {
          const orphan = join(backup, "files", "agents", "personal.toml");
          await writeFile(orphan, 'name = "personal"\n');
        }
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        const personal = join(codexHome, "agents", "personal.toml");
        await writeFile(personal, 'name = "personal-live"\n');
        const before = await snapshotPaths([
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          join(codexHome, "rules", "darkroom.rules"),
          personal,
        ]);

        const result = await runCodex(home, [`--rollback=${backupId}`]);

        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test.each(["light", "uninstall"] as const)(
    "modified owned native files make %s fail before either file changes",
    async (operation) => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-user-replaced-"));
      const agent = join(home, ".codex", "agents", "implementer.toml");
      const rule = join(home, ".codex", "rules", "darkroom.rules");
      const agentBytes = 'name = "user-implementer"\n';
      const ruleBytes = "# user replacement\n";
      try {
        expectSuccess(await runCodex(home));
        await writeFile(agent, agentBytes);
        await writeFile(rule, ruleBytes);
        const personal = join(home, ".codex", "agents", "personal.toml");
        await writeFile(personal, 'name = "personal"\n');
        const before = await snapshotPaths([
          join(home, ".codex", ".cc-settings-version"),
          join(home, ".codex", "AGENTS.md"),
          agent,
          rule,
          personal,
        ]);

        const result = await runCodex(home, operation === "light" ? ["--light"] : ["--uninstall"]);

        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toMatch(/modified|hash|owned/i);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test("fresh light lifecycle preserves independent full-only agent and rule destinations", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-codex-light-independent-full-only-"));
    const agent = join(home, ".codex", "agents", "implementer.toml");
    const rule = join(home, ".codex", "rules", "darkroom.rules");
    try {
      await Promise.all([
        mkdir(dirname(agent), { recursive: true }),
        mkdir(dirname(rule), { recursive: true }),
      ]);
      await Promise.all([
        writeFile(agent, 'name = "independent implementer"\n'),
        writeFile(rule, "# independent darkroom rule\n"),
      ]);
      for (const args of [["--light"], ["--light"], ["--uninstall"]]) {
        expectSuccess(await runCodex(home, args));
        expect(await readFile(agent, "utf8")).toBe('name = "independent implementer"\n');
        expect(await readFile(rule, "utf8")).toBe("# independent darkroom rule\n");
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 120_000);

  test.each([
    ["agents/implementer.toml", 'name = "user-replaced-implementer"\n'],
    ["rules/darkroom.rules", "# user-replaced rule\n"],
  ] as const)(
    "full reinstall refuses a modified managed destination %s before changing any Codex state",
    async (relativePath, replacement) => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-modified-reinstall-"));
      const codexHome = join(home, ".codex");
      try {
        expectSuccess(await runCodex(home));
        const changed = join(codexHome, relativePath);
        await writeFile(changed, replacement);
        const before = await snapshotPaths([
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          join(codexHome, "rules", "darkroom.rules"),
        ]);

        const result = await runCodex(home);

        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
        expect(await readFile(changed, "utf8")).toBe(replacement);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each(["light", "uninstall"] as const)(
    "%s fails and restores state when Codex rejects the plugin removal command",
    async (operation) => {
      const home = await mkdtemp(join(tmpdir(), `cc-codex-remove-command-${operation}-`));
      const codexHome = join(home, ".codex");
      const bin = join(home, "bin");
      try {
        expectSuccess(await runCodex(home));
        const before = await snapshotPaths([
          join(codexHome, ".cc-settings-version"),
          join(codexHome, "AGENTS.md"),
          join(codexHome, "agents", "implementer.toml"),
          join(codexHome, "rules", "darkroom.rules"),
        ]);
        await mkdir(bin);
        const fakeCodex = join(bin, "codex");
        await writeFile(
          fakeCodex,
          '#!/bin/sh\nsource="$CODEX_HOME/darkroom/source"\nesc() { printf \'%s\' "$1" | sed \'s/\\\\/\\\\\\\\/g\'; }\ncase "$2:$3" in\n  list:*) printf \'{"installed":[{"pluginId":"darkroom@cc-settings","installed":true,"enabled":true,"source":{"source":"local","path":"%s"},"marketplaceSource":{"sourceType":"local","source":"%s"}}]}\\n\' "$(esc "$source")" "$(esc "$source")"; exit 0;;\n  marketplace:list) printf \'{"marketplaces":[{"name":"cc-settings","root":"%s","marketplaceSource":{"sourceType":"local","source":"%s"}}]}\\n\' "$(esc "$source")" "$(esc "$source")"; exit 0;;\n  remove:*|marketplace:remove) echo "unrecognized subcommand" >&2; exit 1;;\nesac\nexit 0\n',
        );
        await chmod(fakeCodex, 0o755);

        const args = operation === "light" ? ["--light"] : ["--uninstall"];
        const result = await runCodex(home, args, "codex", {
          CC_SKIP_CODEX_CLI: "0",
          PATH: prependTestPath(bin),
        });
        expect(result.exitCode).not.toBe(0);
        await expectPathsExact(before);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test("uninstall removes an empty managed darkroom root but preserves unrelated content", async () => {
    const emptyHome = await mkdtemp(join(tmpdir(), "cc-codex-empty-root-"));
    const userHome = await mkdtemp(join(tmpdir(), "cc-codex-user-root-"));
    try {
      expectSuccess(await runCodex(emptyHome));
      expectSuccess(await runCodex(emptyHome, ["--uninstall"]));
      expect(existsSync(join(emptyHome, ".codex", "darkroom"))).toBe(false);

      expectSuccess(await runCodex(userHome));
      const personal = join(userHome, ".codex", "darkroom", "personal.txt");
      await writeFile(personal, "personal exact bytes\n");
      expectSuccess(await runCodex(userHome, ["--uninstall"]));
      expect(await readFile(personal, "utf8")).toBe("personal exact bytes\n");
      expect(existsSync(join(userHome, ".codex", "darkroom"))).toBe(true);
    } finally {
      await Promise.all([
        rm(emptyHome, { recursive: true, force: true }),
        rm(userHome, { recursive: true, force: true }),
      ]);
    }
  }, 180_000);

  test("files added to the runtime get a new manifest version, not a rewrite of the last one", () => {
    const added = ["src/lib/token-usage.ts", "src/scripts/token-report.ts"];
    const v9 = runtimePathsForVersion(9, "test");
    const current = runtimePathsForVersion(CURRENT_RUNTIME_MANIFEST_VERSION, "test");
    for (const path of added) {
      expect(v9).not.toContain(path);
      expect(current).toContain(path);
    }
  });

  test("version 14 swaps the Codex manifest for the root plugin.json and mcp.json", () => {
    const v13 = runtimePathsForVersion(13, "test");
    const v14 = runtimePathsForVersion(14, "test");
    expect(CURRENT_RUNTIME_MANIFEST_VERSION).toBeGreaterThanOrEqual(18);
    expect(v13).toContain(".codex-plugin/plugin.json");
    expect(v13).not.toContain("plugin.json");
    expect(v14).not.toContain(".codex-plugin/plugin.json");
    expect(v14).toContain("plugin.json");
    expect(v14).toContain("mcp.json");
    expect([...v14].filter((path) => !["plugin.json", "mcp.json"].includes(path)).sort()).toEqual(
      v13.filter((path) => path !== ".codex-plugin/plugin.json").sort(),
    );
  });

  test("version 19 adds only the hook bunfig to the Codex runtime", () => {
    expect(CURRENT_RUNTIME_MANIFEST_VERSION).toBeGreaterThanOrEqual(19);
    expect(runtimePathsForVersion(19, "test")).toEqual([
      ...runtimePathsForVersion(18, "test"),
      "src/bunfig.toml",
    ]);
  });

  test("version 20 removes only the proof-gate, session-title and cwd-changed hooks from the Codex runtime", () => {
    const removed = [
      "src/hooks/pre-commit-farolero.ts",
      "src/hooks/pre-pr-proof.ts",
      "src/hooks/pre-push-proof.ts",
      "src/scripts/cwd-changed.ts",
      "src/scripts/pre-commit-tsc.ts",
      "src/scripts/session-title.ts",
    ];
    expect(CURRENT_RUNTIME_MANIFEST_VERSION).toBeGreaterThanOrEqual(20);
    const v19 = runtimePathsForVersion(19, "test");
    for (const path of removed) expect(v19).toContain(path);
    expect(runtimePathsForVersion(20, "test")).toEqual(
      v19.filter((path) => !removed.includes(path)),
    );
  });

  test("version 21 drops the checkpoint and explore skills and renames review to dr-review in the Codex runtime", () => {
    const removed = [
      "hooks/checkpoint.md",
      "skills/checkpoint/SKILL.md",
      "skills/explore/SKILL.md",
      "src/scripts/checkpoint.ts",
    ];
    expect(CURRENT_RUNTIME_MANIFEST_VERSION).toBeGreaterThanOrEqual(21);
    const v20 = runtimePathsForVersion(20, "test");
    for (const path of [...removed, "skills/review/SKILL.md"]) expect(v20).toContain(path);
    expect(runtimePathsForVersion(21, "test")).toEqual(
      v20
        .filter((path) => !removed.includes(path))
        .map((path) => (path === "skills/review/SKILL.md" ? "skills/dr-review/SKILL.md" : path)),
    );
  });

  test("version 33 drops only the hook, refactor and zero-tech-debt skills from the Codex runtime", () => {
    const removed = [
      "skills/hook/SKILL.md",
      "skills/refactor/SKILL.md",
      "skills/zero-tech-debt/SKILL.md",
    ];
    expect(CURRENT_RUNTIME_MANIFEST_VERSION).toBeGreaterThanOrEqual(33);
    const v32 = runtimePathsForVersion(32, "test");
    for (const path of removed) expect(v32).toContain(path);
    expect(runtimePathsForVersion(33, "test")).toEqual(
      v32.filter((path) => !removed.includes(path)),
    );
  });

  // Existing installs validate ownership against the manifest version their
  // sentinel recorded. Adding a file to a shipped version makes every such
  // install fail with "missing: <file>", so shipped versions are pinned by hash.
  // A new file goes into a new version; never update these hashes.
  test("shipped Claude and Codex manifest versions never change", async () => {
    const { createHash } = await import("node:crypto");
    const { claudeManagedManifestPaths } = await import(
      "../src/lib/claude-managed-file-manifests.ts"
    );
    const hash = (paths: readonly string[]) =>
      createHash("sha256").update(JSON.stringify(paths)).digest("hex").slice(0, 16);
    const shipped: Record<string, string> = {
      "claude:1:full": "6e30d3c4c821b2dd",
      "claude:1:light": "9f4d2fa8b0606433",
      "claude:2:full": "82e8f0801d89f8d3",
      "claude:2:light": "af17b75e860e5ca6",
      "claude:3:full": "beec15f6dc781f83",
      "claude:3:light": "cb3c185fd8d2580a",
      "claude:4:full": "f1b169cc36b2112b",
      "claude:4:light": "cb3c185fd8d2580a",
      "claude:5:full": "029ba1723644a96b",
      "claude:5:light": "cb3c185fd8d2580a",
      "claude:6:full": "b3e383ca54cc7ddc",
      "claude:6:light": "003e73c0968e6dbc",
      "claude:7:full": "103ef2edd1f7272b",
      "claude:7:light": "280755f25bc90b1d",
      "claude:8:full": "9a24297f0d5cf79a",
      "claude:8:light": "ea63bcbef824eb89",
      "claude:9:full": "4d697e3c3e535718",
      "claude:9:light": "b42f650db6df9797",
      "claude:10:full": "f18b5dff5739fbc8",
      "claude:10:light": "c68bb80d876285bf",
      "claude:11:full": "58b1b8cd729db510",
      "claude:11:light": "2848f4fd7da3cbf9",
      "claude:12:full": "edc54a20285ef5e0",
      "claude:12:light": "a7229982ffb93176",
      "claude:13:full": "f7a2bf6409a1a9e5",
      "claude:13:light": "a7229982ffb93176",
      "claude:14:full": "46bf14d89ebeca49",
      "claude:14:light": "d0202d828a4513a8",
      "claude:15:full": "bd8a0adc0c6abf0e",
      "claude:15:light": "d0202d828a4513a8",
      "claude:16:full": "d6ddecdb695bef79",
      "claude:16:light": "f47339684a846fb4",
      "claude:17:full": "8525c987129502ab",
      "claude:17:light": "b6e6cbc2ebc2bb96",
      "claude:18:full": "f4431c4f21ed96f9",
      "claude:18:light": "b6e6cbc2ebc2bb96",
      "claude:19:full": "25b33c7f8bea2a5c",
      "claude:19:light": "9e50b07bdad07c25",
      "claude:20:full": "d63af72e48dbf954",
      "claude:20:light": "1f36c8faee1e842b",
      "claude:21:full": "c0ba185baf234a24",
      "claude:21:light": "1f36c8faee1e842b",
      "claude:22:full": "9c24ded4696a8fc2",
      "claude:22:light": "cd88b84025ab2b9f",
      "claude:23:full": "f5b252f7eb07537e",
      "claude:23:light": "960f33f951c29b06",
      "claude:24:full": "b904787ea2f33779",
      "claude:24:light": "a24e9bb721d0af6d",
      "claude:25:full": "7803e4e299b9e71e",
      "claude:25:light": "962d7430b0be9692",
      "claude:26:full": "10901a5c906a44cf",
      "claude:26:light": "962d7430b0be9692",
      "claude:27:full": "996cdb79c114af3d",
      "claude:27:light": "2629bcbd1007ede6",
      "claude:28:full": "7f26d180f35a29e2",
      "claude:28:light": "54f05b3b4a08e673",
      "claude:29:full": "88612da5ac9f9841",
      "claude:29:light": "4d19bbd055a3fcac",
      "claude:30:full": "acc4b8ce4b11e2cd",
      "claude:30:light": "d5d8d8e615747bc6",
      "claude:31:full": "9deb52ccf93266f2",
      "claude:31:light": "d5d8d8e615747bc6",
      "claude:32:full": "f02935e42b923152",
      "claude:32:light": "d5d8d8e615747bc6",
      "claude:33:full": "95fc80828dc080b8",
      "claude:33:light": "019dcffd50333dcb",
      "claude:34:full": "481241f225df2c1e",
      "claude:34:light": "019dcffd50333dcb",
      "claude:35:full": "0f2a8829b9192bdc",
      "claude:35:light": "2b5bdac0819d9096",
      "claude:36:full": "b4e0f59bc3f31a66",
      "claude:36:light": "2b5bdac0819d9096",
      "claude:37:full": "9659a446d215092a",
      "claude:37:light": "e721c254a5eba460",
      "claude:38:full": "12598f9e3801f08b",
      "claude:38:light": "e721c254a5eba460",
      "claude:39:full": "a8a1195208e2cce4",
      "claude:39:light": "d55d6ff7371b63bf",
      "claude:40:full": "bfba9d1a1fe8daad",
      "claude:40:light": "7e4ce15192b4feaa",
      "claude:41:full": "8b5d090336ff37eb",
      "claude:41:light": "7e4ce15192b4feaa",
      "claude:42:full": "cc8c562d3b003377",
      "claude:42:light": "7e4ce15192b4feaa",
      "claude:43:full": "370998474b0209db",
      "claude:43:light": "43affde09bb089e0",
      "claude:44:full": "ef3be9ee0dbaf62d",
      "claude:44:light": "43affde09bb089e0",
      "claude:45:full": "f58ce9a990782cfe",
      "claude:45:light": "6ea51c14c91cce62",
      "claude:46:full": "2c1c69b9be7fc907",
      "claude:46:light": "6ea51c14c91cce62",
      "claude:47:full": "3de7a87b6d73c417",
      "claude:47:light": "3093c4a22e0a828a",
      "claude:48:full": "7573992d27492ad2",
      "claude:48:light": "3093c4a22e0a828a",
      "claude:49:full": "1527ef36c415be8b",
      "claude:49:light": "3093c4a22e0a828a",
      "claude:50:full": "39174352a1536274",
      "claude:50:light": "3093c4a22e0a828a",
      "claude:51:full": "b7e398f0f99a4875",
      "claude:51:light": "3093c4a22e0a828a",
      "claude:52:full": "b15509c4b566fb91",
      "claude:52:light": "1bbdb5987ffeddec",
      "codex:1": "4dd6aeea8177953e",
      "codex:2": "b0d5af4920c948e9",
      "codex:3": "04b180972c0d0929",
      "codex:4": "28f6ed1cb257419e",
      "codex:5": "6bb31edf09f51965",
      "codex:6": "d6d4da6e5e098239",
      "codex:7": "fc694ae47f0d5e26",
      "codex:8": "e4e40ca4fd772a73",
      "codex:9": "e834d21c75122f2c",
      "codex:10": "be0861d86613ae12",
      "codex:11": "6680bdb938a0cc2c",
      "codex:12": "e13d06403b06d752",
      "codex:13": "74209d93c42f6160",
      "codex:14": "b4c53da140fa65e7",
      "codex:15": "ee43be7a7839fba2",
      "codex:16": "5ef1add0633368cc",
      "codex:17": "b057ccd538ccdb40",
      "codex:18": "c747ec91d6dc2ebb",
      "codex:19": "03e0c8cffe86b3c8",
      "codex:20": "070baceb0548e294",
      "codex:21": "055903e292275dd6",
      "codex:22": "578f430ae1902ae8",
      "codex:23": "80ba74e086bd7875",
      "codex:24": "186bb9d6a38102d1",
      "codex:25": "e74e42ad46834e6c",
      "codex:26": "0b77f746b1e1de88",
      "codex:27": "d0372831203e5f7b",
      "codex:28": "dfaeeb3e9216035e",
      "codex:29": "8cf1ece57d5e4c1d",
      "codex:30": "3e5ce9536053df7a",
      "codex:31": "1a12f1e3668d41fd",
      "codex:32": "128b633a90216dd6",
      "codex:33": "f61b1656e99b2ab2",
      "codex:34": "3eda562f3f3c08c5",
      "codex:35": "050706c4ffebda66",
      "codex:36": "84ee6c0de24ed603",
      "codex:37": "3243c748e4a2580e",
      "codex:38": "2b96442ed1d20a08",
      "codex:39": "89c3c9b8f0a246ca",
    };
    const actual: Record<string, string> = {};
    for (const key of Object.keys(shipped)) {
      const [kind, version, profile] = key.split(":");
      actual[key] =
        kind === "claude"
          ? hash(claudeManagedManifestPaths(Number(version), profile as "full" | "light", "test"))
          : hash(runtimePathsForVersion(Number(version), "test"));
    }
    expect(actual).toEqual(shipped);
  });

  test("Claude version 21 adds only the durable-agents profile, to full installs", async () => {
    const { CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION, claudeManagedManifestPaths } =
      await import("../src/lib/claude-managed-file-manifests.ts");
    expect(CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION).toBeGreaterThanOrEqual(21);
    expect(claudeManagedManifestPaths(21, "full", "test")).toEqual([
      ...claudeManagedManifestPaths(20, "full", "test"),
      "profiles/durable-agents.md",
    ]);
    expect(claudeManagedManifestPaths(21, "light", "test")).toEqual(
      claudeManagedManifestPaths(20, "light", "test"),
    );
  });

  test("Claude version 22 adds only the hook bunfig, to both profiles", async () => {
    const {
      CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
      claudeManagedManifestPaths,
      currentClaudeManagedSourceFiles,
    } = await import("../src/lib/claude-managed-file-manifests.ts");
    expect(CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION).toBeGreaterThanOrEqual(22);
    for (const profile of ["full", "light"] as const) {
      expect(claudeManagedManifestPaths(22, profile, "test")).toEqual([
        ...claudeManagedManifestPaths(21, profile, "test"),
        "src/bunfig.toml",
      ]);
      expect(currentClaudeManagedSourceFiles(profile)).toContainEqual({
        source: "src/bunfig.toml",
        destination: "src/bunfig.toml",
      });
    }
  });

  test("Claude version 23 removes only the proof-gate, session-title and cwd-changed hooks, from both profiles", async () => {
    const removed = [
      "src/hooks/pre-commit-farolero.ts",
      "src/hooks/pre-pr-proof.ts",
      "src/hooks/pre-push-proof.ts",
      "src/scripts/cwd-changed.ts",
      "src/scripts/pre-commit-tsc.ts",
      "src/scripts/session-title.ts",
    ];
    const { CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION, claudeManagedManifestPaths } =
      await import("../src/lib/claude-managed-file-manifests.ts");
    expect(CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION).toBeGreaterThanOrEqual(23);
    for (const profile of ["full", "light"] as const) {
      const v22 = claudeManagedManifestPaths(22, profile, "test");
      for (const path of removed) expect(v22).toContain(path);
      expect(claudeManagedManifestPaths(23, profile, "test")).toEqual(
        v22.filter((path) => !removed.includes(path)),
      );
    }
  });

  test("Claude version 24 adds only the hook dispatcher, to both profiles and not to the Codex runtime", async () => {
    const {
      CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
      claudeManagedManifestPaths,
      currentClaudeManagedSourceFiles,
    } = await import("../src/lib/claude-managed-file-manifests.ts");
    expect(CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION).toBeGreaterThanOrEqual(24);
    for (const profile of ["full", "light"] as const) {
      expect(claudeManagedManifestPaths(24, profile, "test")).toEqual([
        ...claudeManagedManifestPaths(23, profile, "test"),
        "src/hooks/dispatch.ts",
      ]);
      expect(currentClaudeManagedSourceFiles(profile)).toContainEqual({
        source: "src/hooks/dispatch.ts",
        destination: "src/hooks/dispatch.ts",
      });
    }
    expect(RUNTIME_SOURCE_FILES).not.toContain("src/hooks/dispatch.ts");
  });

  test("Claude version 25 drops scaffolder, checkpoint and explore and renames review to dr-review, in both profiles", async () => {
    const removed = [
      "agents/scaffolder.md",
      "hooks/checkpoint.md",
      "skills/checkpoint/SKILL.md",
      "skills/explore/SKILL.md",
      "src/scripts/checkpoint.ts",
    ];
    const { CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION, claudeManagedManifestPaths } =
      await import("../src/lib/claude-managed-file-manifests.ts");
    expect(CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION).toBeGreaterThanOrEqual(25);
    for (const profile of ["full", "light"] as const) {
      const v24 = claudeManagedManifestPaths(24, profile, "test");
      expect(claudeManagedManifestPaths(25, profile, "test")).toEqual(
        v24
          .filter((path) => !removed.includes(path))
          .map((path) => (path === "skills/review/SKILL.md" ? "skills/dr-review/SKILL.md" : path)),
      );
    }
    const v24Full = claudeManagedManifestPaths(24, "full", "test");
    for (const path of [...removed, "skills/review/SKILL.md"]) expect(v24Full).toContain(path);
  });

  test("Claude version 46 drops only the hook, refactor and zero-tech-debt skills, from full installs", async () => {
    const removed = [
      "skills/hook/SKILL.md",
      "skills/refactor/SKILL.md",
      "skills/zero-tech-debt/SKILL.md",
    ];
    const { CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION, claudeManagedManifestPaths } =
      await import("../src/lib/claude-managed-file-manifests.ts");
    expect(CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION).toBeGreaterThanOrEqual(46);
    const v45Full = claudeManagedManifestPaths(45, "full", "test");
    for (const path of removed) expect(v45Full).toContain(path);
    expect(claudeManagedManifestPaths(46, "full", "test")).toEqual(
      v45Full.filter((path) => !removed.includes(path)),
    );
    expect(claudeManagedManifestPaths(46, "light", "test")).toEqual(
      claudeManagedManifestPaths(45, "light", "test"),
    );
  });

  test("the static runtime manifest closes every transitive relative TypeScript import", async () => {
    const manifest = new Set(RUNTIME_SOURCE_FILES);
    const entrypointText = `${await readFile(join(REPO, "codex", "hooks.json"), "utf8")}\n${await readFile(join(REPO, "package.json"), "utf8")}`;
    const pending = [
      "src/scripts/codex-hook.ts",
      ...new Set(entrypointText.match(/src\/[a-z0-9_./-]+\.ts/g) ?? []),
    ];
    const visited = new Set<string>();

    while (pending.length > 0) {
      const current = pending.pop() as string;
      if (visited.has(current)) continue;
      visited.add(current);
      expect(manifest.has(current), `runtime entrypoint/import omitted: ${current}`).toBe(true);
      const source = await readFile(join(REPO, current), "utf8");
      const imports = [...source.matchAll(/(?:from\s+|import\()\s*["'](\.[^"']+)["']\)?/g)].map(
        (match) => match[1] as string,
      );
      for (const specifier of imports) {
        const unresolved = resolve(REPO, dirname(current), specifier);
        const candidates = [unresolved, `${unresolved}.ts`, join(unresolved, "index.ts")];
        const dependency = candidates.find((candidate) => existsSync(candidate));
        if (!dependency?.endsWith(".ts")) continue;
        pending.push(relative(REPO, dependency).replaceAll("\\", "/"));
      }
    }

    expect(manifest).toContain("src/lib/claude-managed-files.ts");
    for (const required of [
      ".claude-plugin/marketplace.json",
      "plugin.json",
      "mcp.json",
      ".mcp.json",
      "codex/hooks.json",
      "package.json",
      "bun.lock",
    ]) {
      expect(manifest).toContain(required);
    }
  });
});
