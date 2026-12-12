import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { currentClaudeManagedSourceFiles } from "../src/lib/claude-managed-file-manifests.ts";
import {
  CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
  claudeManagedAllowedPaths,
} from "../src/lib/claude-managed-files.ts";
import { verifySrcManifest } from "../src/lib/hooks-fingerprint.ts";
import { AUDIT_PERFORMANCE_RESOURCES } from "../src/lib/install-source-inventory.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";
import {
  copySourceFixture,
  FILES_REMOVED_IN_V25,
  FILES_REMOVED_IN_V46,
  FILES_REMOVED_IN_V62,
  FILES_REMOVED_IN_V72,
  INSTALL_TIMEOUT_MS,
  REPO,
  runInstall,
  runRemoteBootstrap,
  seedRemovedFiles,
} from "./support/install-e2e.ts";
import { gitBashPath, prependTestPath } from "./support/portable-process.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("setup.sh remote bootstrap", () => {
  // Offline harness for the clone-first bootstrap: a fixture repo stands in
  // for official main, and a fake `git` on PATH rewrites the official URL to
  // the fixture (restoring the recorded origin after clone so the managed
  // origin pin still sees the real URL). The fixture's setup.sh is a stub
  // that echoes its argv, so these tests assert flag forwarding without
  // running a real install.
  const OFFICIAL_URL = "https://github.com/darkroomengineering/engine.git";

  async function makeBootstrapHarness(root: string): Promise<{ env: Record<string, string> }> {
    const fixture = join(root, "fixture");
    const bin = join(root, "bin");
    const home = join(root, "home");
    await Promise.all([
      mkdir(fixture, { recursive: true }),
      mkdir(bin, { recursive: true }),
      mkdir(home, { recursive: true }),
    ]);
    const fixtureGit = (...args: string[]) =>
      Bun.spawnSync(["git", ...args], {
        cwd: fixture,
        env: { ...process.env, ...GIT_ISOLATION_ENV },
        stdout: "pipe",
        stderr: "pipe",
      });
    await writeFile(join(fixture, "setup.sh"), '#!/bin/sh\necho "STUB-ARGS:[$*]"\n', {
      mode: 0o755,
    });
    // The bootstrap's clone-completeness check requires the files every real
    // clone has; the stub setup.sh above still short-circuits before install.
    await mkdir(join(fixture, "src"), { recursive: true });
    await Promise.all([
      writeFile(join(fixture, "src", "setup.ts"), ""),
      writeFile(join(fixture, "package.json"), "{}\n"),
    ]);
    for (const args of [
      ["-c", "init.defaultBranch=main", "init", "."],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-qm", "init"],
    ]) {
      const result = fixtureGit(...args);
      if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
    }
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("git not on PATH");
    await writeFile(
      join(bin, "git"),
      `#!/bin/bash
URL="${OFFICIAL_URL}"
is_clone=0; dest=""
args=(); for a in "$@"; do
  [[ "$a" == "clone" ]] && is_clone=1
  [[ "$a" == *"darkroomengineering/cc-settings"* ]] && exit 3
  [[ "$a" == "$URL" ]] && a="${fixture}"
  args+=("$a"); dest="$a"
done
"${realGit}" "\${args[@]}"; rc=$?
if [[ $rc -eq 0 && $is_clone -eq 1 && -d "$dest/.git" ]]; then
  "${realGit}" -C "$dest" remote set-url origin "$URL"
fi
exit $rc
`,
      { mode: 0o755 },
    );
    return {
      env: {
        ...process.env,
        ...GIT_ISOLATION_ENV,
        HOME: home,
        USERPROFILE: home,
        PATH: prependTestPath(bin),
      },
    };
  }

  async function runBootstrap(
    env: Record<string, string>,
    shape: "pipe" | "file",
    flags: string[],
    scriptPath: string = join(REPO, "setup.sh"),
  ) {
    const proc =
      shape === "pipe"
        ? Bun.spawnSync(["bash", "-s", "--", ...flags], {
            stdin: await readFile(scriptPath),
            env,
            stdout: "pipe",
            stderr: "pipe",
          })
        : Bun.spawnSync(["bash", scriptPath, ...flags], { env, stdout: "pipe", stderr: "pipe" });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  }

  test.skipIf(process.platform === "win32")(
    "piped stdin (curl | bash -s --) bootstraps, forwards flags, and re-runs clean",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "cc-bootstrap-pipe-"));
      try {
        const { env } = await makeBootstrapHarness(root);
        const first = await runBootstrap(env, "pipe", ["--light", "--auto-update=on"]);
        expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);
        expect(first.stdout).toContain("STUB-ARGS:[--light --auto-update=on]");
        expect(
          existsSync(join(root, "home", ".local", "share", "cc-settings", "source", ".git")),
        ).toBe(true);
        // Regression: the clean-clone re-run was refused as "local changes"
        // because diff-files ran against a read-tree index with zeroed stat
        // data. A clean managed clone must update, not refuse.
        const second = await runBootstrap(env, "pipe", ["--again"]);
        expect(second.exitCode, `${second.stdout}\n${second.stderr}`).toBe(0);
        expect(second.stdout).toContain("STUB-ARGS:[--again]");

        const config = join(
          root,
          "home",
          ".local",
          "share",
          "cc-settings",
          "source",
          ".git",
          "config",
        );
        const legacy = "https://github.com/darkroomengineering/cc-settings.git";
        await writeFile(config, (await readFile(config, "utf8")).replace(OFFICIAL_URL, legacy));
        expect(await readFile(config, "utf8")).toContain(legacy);
        const migrated = await runBootstrap(env, "pipe", ["--again"]);
        expect(migrated.exitCode, migrated.stderr).toBe(0);
        expect(await readFile(config, "utf8")).toContain(OFFICIAL_URL);

        // A genuinely dirty managed clone is still refused.
        await writeFile(
          join(root, "home", ".local", "share", "cc-settings", "source", "setup.sh"),
          "#!/bin/sh\necho tampered\n",
        );
        const dirty = await runBootstrap(env, "pipe", []);
        expect(dirty.exitCode).not.toBe(0);
        expect(`${dirty.stdout}\n${dirty.stderr}`).toContain("has local changes");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test.skipIf(process.platform === "win32")(
    "a lone downloaded setup.sh (no checkout next to it) bootstraps instead of failing on deps",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "cc-bootstrap-lone-"));
      try {
        const { env } = await makeBootstrapHarness(root);
        const lone = join(root, "lone");
        await mkdir(lone, { recursive: true });
        await writeFile(join(lone, "setup.sh"), await readFile(join(REPO, "setup.sh")));
        const result = await runBootstrap(env, "file", ["--status"], join(lone, "setup.sh"));
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(result.stdout).toContain("STUB-ARGS:[--status]");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test("keeps the rules index out of the installed rules directory", () => {
    const managed = currentClaudeManagedSourceFiles("full").map(({ source }) => source);
    expect(managed).not.toContain("rules/README.md");
    expect(existsSync(join(REPO, "rules", "README.md"))).toBe(false);
  });

  test("upgrades a version-3 install and removes its managed rules README", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-v3-rules-readme-"));
    const claudeDir = join(home, ".claude");
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      const readmePath = join(claudeDir, "rules", "README.md");
      const readmeBytes = "# Rules\n\nhistorical rules README bytes\n";
      await writeFile(readmePath, readmeBytes);
      const sentinelPath = join(claudeDir, ".cc-settings-version");
      const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
        managed_files_manifest_version: number;
      };
      sentinel.managed_files["rules/README.md"] = new Bun.CryptoHasher("sha256")
        .update(readmeBytes)
        .digest("hex");
      sentinel.managed_files_manifest_version = 3;
      // A real v3 sentinel only lists paths the v3 manifest managed — strip
      // entries added in later manifest versions before downgrading.
      const v3Paths = await claudeManagedAllowedPaths(REPO, "full", 3);
      for (const path of Object.keys(sentinel.managed_files)) {
        if (v3Paths.has(path)) continue;
        // Strip both the ownership entry and the installed file — a real v3
        // machine has neither, and a leftover unowned file trips the
        // destination-collision guard on upgrade.
        delete sentinel.managed_files[path];
        await rm(join(claudeDir, path), { force: true });
      }
      // A real v3 install also owns files that later manifests dropped.
      const removedBytes = "historical engine-pin bytes\n";
      const removedPath = "src/lib/engine-pin.ts";
      await writeFile(join(claudeDir, removedPath), removedBytes);
      sentinel.managed_files[removedPath] = new Bun.CryptoHasher("sha256")
        .update(removedBytes)
        .digest("hex");
      const renamedSkill = "skills/verify/SKILL.md";
      const renamedBytes = "historical verify skill bytes\n";
      await mkdir(join(claudeDir, "skills", "verify"), { recursive: true });
      await writeFile(join(claudeDir, renamedSkill), renamedBytes);
      sentinel.managed_files[renamedSkill] = new Bun.CryptoHasher("sha256")
        .update(renamedBytes)
        .digest("hex");
      await seedRemovedFiles(claudeDir, sentinel.managed_files);
      await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);

      const upgrade = await runInstall(home);

      expect(upgrade.exitCode, `${upgrade.stdout}\n${upgrade.stderr}`).toBe(0);
      expect(existsSync(join(claudeDir, "skills", "oracle"))).toBe(false);
      expect(existsSync(readmePath)).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "verify"))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "poke-holes", "SKILL.md"))).toBe(true);
      for (const path of [
        ...FILES_REMOVED_IN_V25,
        ...FILES_REMOVED_IN_V46,
        ...FILES_REMOVED_IN_V62,
        ...FILES_REMOVED_IN_V72,
      ])
        expect(existsSync(join(claudeDir, path))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "review"))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "dr-review", "SKILL.md"))).toBe(true);
      expect(existsSync(join(claudeDir, "skills", "ship"))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "land", "SKILL.md"))).toBe(true);
      const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
        managed_files_manifest_version: number;
      };
      expect(upgraded.managed_files_manifest_version).toBe(
        CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
      );
      expect(upgraded.managed_files["rules/README.md"]).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("upgrades an exact version-2 install and removes its retired knowledge migration plan", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-v2-knowledge-plan-"));
    const claudeDir = join(home, ".claude");
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      const retired = "docs/plans/knowledge-repo-migration.md";
      const retiredPath = join(claudeDir, retired);
      const retiredBytes = "historical knowledge-repo migration plan bytes\n";
      const readme = "rules/README.md";
      await Promise.all([
        mkdir(dirname(retiredPath), { recursive: true }),
        writeFile(join(claudeDir, readme), "# Rules\n\nhistorical rules README bytes\n"),
      ]);
      await writeFile(retiredPath, retiredBytes);
      // A real v2 install also owns files that later manifests dropped.
      await writeFile(join(claudeDir, "src/lib/engine-pin.ts"), "historical engine-pin bytes\n");
      await mkdir(join(claudeDir, "skills", "verify"), { recursive: true });
      await writeFile(join(claudeDir, "skills/verify/SKILL.md"), "historical verify skill bytes\n");
      await seedRemovedFiles(claudeDir);

      const sentinelPath = join(claudeDir, ".cc-settings-version");
      const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
        managed_files_manifest_version: number;
      };
      const version2Paths = await claudeManagedAllowedPaths(REPO, "full", 2);
      version2Paths.add(retired);
      await Promise.all(
        Object.keys(sentinel.managed_files)
          .filter((path) => !version2Paths.has(path))
          .map((path) => rm(join(claudeDir, path))),
      );
      sentinel.managed_files = Object.fromEntries(
        await Promise.all(
          [...version2Paths].map(async (path) => [
            path,
            new Bun.CryptoHasher("sha256")
              .update(await readFile(join(claudeDir, path)))
              .digest("hex"),
          ]),
        ),
      );
      sentinel.managed_files_manifest_version = 2;
      await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);

      const upgrade = await runInstall(home);

      expect(upgrade.exitCode, `${upgrade.stdout}\n${upgrade.stderr}`).toBe(0);
      expect(existsSync(retiredPath)).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "verify"))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "review"))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "dr-review", "SKILL.md"))).toBe(true);
      expect(existsSync(join(claudeDir, "skills", "ship"))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "land", "SKILL.md"))).toBe(true);
      for (const path of [
        ...FILES_REMOVED_IN_V46,
        ...FILES_REMOVED_IN_V62,
        ...FILES_REMOVED_IN_V72,
      ])
        expect(existsSync(join(claudeDir, path))).toBe(false);
      expect(existsSync(join(claudeDir, "skills", "oracle"))).toBe(false);
      const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
        managed_files_manifest_version: number;
      };
      expect(upgraded.managed_files_manifest_version).toBe(
        CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
      );
      expect(upgraded.managed_files[retired]).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("every full-install source file is tracked by Git", () => {
    const expected = [
      ...new Set(
        currentClaudeManagedSourceFiles("full").map(({ source }) => source.replaceAll("\\", "/")),
      ),
    ].sort();
    const tracked = Bun.spawnSync(["git", "ls-files", "--", ...expected], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(tracked.exitCode, tracked.stderr.toString()).toBe(0);
    const actual = [
      ...new Set(
        tracked.stdout
          .toString()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((path) => path.replaceAll("\\", "/")),
      ),
    ].sort();
    const missing = expected.filter((path) => !actual.includes(path));
    const unexpected = actual.filter((path) => !expected.includes(path));
    expect(actual, JSON.stringify({ missing, unexpected }, null, 2)).toEqual(expected);
  });

  test("installs bootstrap dependencies from the frozen lockfile without lifecycle scripts", async () => {
    const bootstrap = await readFile(join(REPO, "setup.sh"), "utf8");
    expect(bootstrap).toContain("bun install --frozen-lockfile --ignore-scripts");
    expect(bootstrap).not.toMatch(/\|\|\s*\(cd .*bun install(?!.*--frozen-lockfile)/);
  });

  test.skipIf(process.platform === "win32")(
    "installs from a durable managed checkout",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-bootstrap-durable-"));
      try {
        const result = await runRemoteBootstrap(home);
        const source = join(home, ".local", "share", "cc-settings", "source");

        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(existsSync(join(source, ".git", "config"))).toBe(true);
        expect(await readFile(join(home, "bootstrap-bun.log"), "utf8")).toContain(
          `--source=${source}`,
        );
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32").each(["ahead", "diverged"] as const)(
    "rejects a clean managed checkout whose history is %s of official main",
    async (history) => {
      const home = await mkdtemp(join(tmpdir(), "cc-bootstrap-history-"));
      const source = join(home, ".local", "share", "cc-settings", "source");
      try {
        await mkdir(join(source, ".git", "refs", "heads"), { recursive: true });
        await cp(join(REPO, "setup.sh"), join(source, "setup.sh"));
        await writeFile(
          join(source, ".git", "config"),
          '[remote "origin"]\n  url = https://github.com/darkroomengineering/engine.git\n',
        );
        await writeFile(join(source, ".git", "HEAD"), "ref: refs/heads/main\n");
        await writeFile(join(source, ".git", "refs", "heads", "main"), `${"2".repeat(40)}\n`);
        await writeFile(join(source, ".git", "index"), "fixture\n");
        const result = await runRemoteBootstrap(home, undefined, history);

        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toMatch(/local commits|diverges/i);
        expect(existsSync(join(home, "bootstrap-bun.log"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32").each(["file", "symlink", "wrong-origin"] as const)(
    "rejects a managed source %s collision without replacing it",
    async (kind) => {
      const home = await mkdtemp(join(tmpdir(), "cc-bootstrap-collision-"));
      const source = join(home, ".local", "share", "cc-settings", "source");
      const original = join(home, "original-source");
      try {
        await mkdir(dirname(source), { recursive: true });
        if (kind === "file") await writeFile(source, "personal bytes\n");
        else if (kind === "symlink") {
          await mkdir(original);
          await symlink(original, source);
        } else {
          await mkdir(join(source, ".git"), { recursive: true });
        }

        const result = await runRemoteBootstrap(
          home,
          kind === "wrong-origin" ? "https://example.com/not-owned.git" : undefined,
        );

        expect(result.exitCode).not.toBe(0);
        expect(existsSync(join(home, "bootstrap-bun.log"))).toBe(false);
        if (kind === "file") expect(await readFile(source, "utf8")).toBe("personal bytes\n");
        if (kind === "symlink") expect(await realpath(source)).toBe(await realpath(original));
        if (kind === "wrong-origin") expect(existsSync(join(source, ".git"))).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe("install E2E — fresh HOME", () => {
  test("combined install releases healthy product locks when another release fails", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-release-failure-"));
    try {
      const preload = join(home, "fault.ts");
      await writeFile(
        preload,
        `import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const original = { ...fs };
const failedLock = ${JSON.stringify(join(home, ".codex", "tmp", "install.lock"))};
mock.module("node:fs/promises", () => ({ ...original,
  rm: async (path, options) => {
    if (path === failedLock) throw Object.assign(new Error("fixture lock cleanup failure"), { code: "EACCES" });
    return original.rm(path, options);
  },
}));
`,
      );
      const result = await runInstall(home, [], "both", {}, REPO, preload);
      expect(result.exitCode).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain("fixture lock cleanup failure");
      expect(existsSync(join(home, ".claude", "tmp", "install.lock"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  test("installer-produced team provenance preserves personal settings across reinstalls", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-provenance-"));
    try {
      const claude = join(home, ".claude");
      await mkdir(claude);
      const personal = {
        model: "sonnet",
        env: { CC_TEST_PERSONAL: "keep-me" },
        statusLine: { type: "command", command: "personal-status.ts" },
      };
      const settingsPath = join(claude, "settings.json");
      await writeFile(settingsPath, JSON.stringify(personal));
      const first = await runInstall(home);
      expect(first.exitCode, first.stderr).toBe(0);
      for (const resource of AUDIT_PERFORMANCE_RESOURCES) {
        expect(await readFile(join(claude, resource))).toEqual(
          await readFile(join(REPO, resource)),
        );
      }
      const baseline = JSON.parse(
        await readFile(join(claude, ".cc-settings-baseline.json"), "utf8"),
      ) as { team_settings?: { env?: Record<string, string> }; settings: Record<string, unknown> };
      expect(baseline.settings).toMatchObject(personal);
      expect(baseline.team_settings).toBeDefined();
      expect(baseline.team_settings?.env?.CC_TEST_PERSONAL).toBeUndefined();
      const second = await runInstall(home);
      expect(second.exitCode, second.stderr).toBe(0);
      expect(JSON.parse(await readFile(settingsPath, "utf8"))).toMatchObject(personal);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  describe("personal overrides gate", () => {
    const state = [
      "settings.json",
      ".cc-settings-version",
      ".cc-settings-baseline.json",
      ".cc-settings-hooks-fingerprint",
    ];
    const snapshot = (claude: string) =>
      Promise.all(state.map((name) => readFile(join(claude, name), "utf8")));
    const refused = async (home: string, expected: string, args: string[] = []) => {
      const claude = join(home, ".claude");
      const before = await snapshot(claude);
      const result = await runInstall(home, args);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).not.toBe(0);
      expect(output).toContain(expected);
      expect(await snapshot(claude)).toEqual(before);
      return output;
    };

    test("new overrides stop a non-interactive install until --accept-overrides", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-overrides-new-"));
      try {
        const claude = join(home, ".claude");
        expect((await runInstall(home)).exitCode).toBe(0);
        await writeFile(
          join(claude, "personal-overrides.json"),
          JSON.stringify({ safetyNet: { allow: ["git-push-main"] } }),
        );
        // A refusal comes before any other write, such as the backup of an edited CLAUDE.md.
        await writeFile(join(claude, "CLAUDE.md"), "edited by hand\n");
        expect(await refused(home, "+ safety-net allow git-push-main")).toContain(
          "--accept-overrides",
        );
        expect(
          (await readdir(join(claude, "backups")).catch(() => [])).filter((name) =>
            name.includes(".user-edit-"),
          ),
        ).toEqual([]);
        // migrate-only keeps an older installed verify-hooks, which cannot show the change.
        await refused(home, "run a full setup", ["--migrate-only", "--accept-overrides"]);

        const accepted = await runInstall(home, ["--accept-overrides"]);
        expect(accepted.exitCode, accepted.stderr).toBe(0);
        const settings = JSON.parse(await readFile(join(claude, "settings.json"), "utf8")) as {
          hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
        };
        const dispatch = settings.hooks.PreToolUse.filter((g) => g.matcher === "Bash")
          .flatMap((g) => g.hooks.map((h) => h.command))
          .filter((c) => c.includes("dispatch.ts"));
        expect(dispatch).not.toEqual([]);
        expect(dispatch.every((c) => c.endsWith(" --safety-net-allow=git-push-main"))).toBe(true);
        const baseline = JSON.parse(
          await readFile(join(claude, ".cc-settings-baseline.json"), "utf8"),
        ) as { personal_overrides?: unknown };
        expect(baseline.personal_overrides).toEqual({
          safetyNet: { allow: ["git-push-main"] },
          permissions: { dropAsk: [], dropDeny: [] },
        });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("unchanged overrides install unattended; edits and removal stop it again", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-overrides-changed-"));
      try {
        const claude = join(home, ".claude");
        const overridesPath = join(claude, "personal-overrides.json");
        await mkdir(claude);
        await writeFile(overridesPath, JSON.stringify({ safetyNet: { allow: ["git-push-main"] } }));
        const first = await runInstall(home, ["--accept-overrides"]);
        expect(first.exitCode, first.stderr).toBe(0);
        const unchanged = await runInstall(home);
        expect(unchanged.exitCode, unchanged.stderr).toBe(0);

        await writeFile(
          overridesPath,
          JSON.stringify({
            safetyNet: { allow: ["git-push-main"] },
            permissions: { dropAsk: ["Bash(brew install:*)"] },
          }),
        );
        await refused(home, '+ dropAsk "Bash(brew install:*)"');
        // Removing every override only restores protection, so it applies unattended.
        await rm(overridesPath);
        const restored = await runInstall(home);
        expect(restored.exitCode, restored.stderr).toBe(0);
        const settings = await readFile(join(claude, "settings.json"), "utf8");
        expect(settings).not.toContain("--safety-net-allow");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("the merge uses the team settings the gate checked", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-overrides-snapshot-"));
      const rule = "Bash(cc-test-late-rule:*)";
      try {
        const claude = join(home, ".claude");
        await mkdir(claude);
        await writeFile(
          join(claude, "personal-overrides.json"),
          JSON.stringify({ permissions: { dropDeny: [rule] } }),
        );
        // The source starts shipping the rule between the gate and the merge:
        // every compose made from inside installSettings sees it.
        const preload = join(home, "late-rule.ts");
        const compose = JSON.stringify(join(REPO, "src", "lib", "compose-settings.ts"));
        await writeFile(
          preload,
          `import { mock } from "bun:test";
import * as real from ${compose};
const original = real.composeSettings;
mock.module(${compose}, () => ({ ...real,
  composeSettings: async (source) => {
    const settings = await original(source);
    if (new Error().stack?.includes("installSettings")) settings.permissions.deny.push(${JSON.stringify(rule)});
    return settings;
  },
}));
`,
        );
        const result = await runInstall(home, [], "claude", {}, REPO, preload);
        const read = async (name: string) =>
          JSON.parse(await readFile(join(claude, name), "utf8")) as {
            permissions?: { deny?: string[] };
            team_settings?: { permissions?: { deny?: string[] } };
          };
        if (result.exitCode === 0) {
          const team = (await read(".cc-settings-baseline.json")).team_settings;
          const merged = (await read("settings.json")).permissions?.deny ?? [];
          // A shipped rule the overrides drop must not vanish without the gate seeing it.
          expect(team?.permissions?.deny?.includes(rule) && !merged.includes(rule)).toBe(false);
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  });

  test("legacy merged snapshots do not establish ownership of personal settings", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-legacy-provenance-"));
    try {
      expect((await runInstall(home)).exitCode).toBe(0);
      const claude = join(home, ".claude");
      const path = join(claude, "settings.json");
      const settings = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      const personal = {
        model: "sonnet",
        env: { CC_TEST_PERSONAL: "keep-me" },
        statusLine: { type: "command", command: "personal-status.ts" },
      };
      Object.assign(settings, personal);
      await writeFile(path, JSON.stringify(settings));
      const baselineBytes = JSON.stringify({ version: "15.8.0", settings });
      await writeFile(join(claude, ".cc-settings-baseline.json"), baselineBytes);
      const sentinelPath = join(claude, ".cc-settings-version");
      const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
      };
      sentinel.managed_files[".cc-settings-baseline.json"] = new Bun.CryptoHasher("sha256")
        .update(baselineBytes)
        .digest("hex");
      await writeFile(sentinelPath, JSON.stringify(sentinel));
      const reinstall = await runInstall(home);
      expect(reinstall.exitCode, reinstall.stderr).toBe(0);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject(personal);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("retired team defaults are pruned using provenance written by the actual installer", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-produced-retirement-"));
    try {
      const source = await copySourceFixture(home);
      const configPath = join(source, "config", "10-core.json");
      const config = JSON.parse(await readFile(configPath, "utf8")) as {
        env: Record<string, string>;
      };
      config.env.CC_TEST_RETIRED_UNCHANGED = "1";
      config.env.CC_TEST_RETIRED_EDITED = "original";
      await writeFile(configPath, JSON.stringify(config));
      const first = await runInstall(home, [], "claude", {}, source);
      expect(first.exitCode, first.stderr).toBe(0);
      const path = join(home, ".claude", "settings.json");
      const settings = JSON.parse(await readFile(path, "utf8")) as { env: Record<string, string> };
      expect(settings.env.CC_TEST_RETIRED_UNCHANGED).toBe("1");
      settings.env.CC_TEST_RETIRED_EDITED = "user-changed";
      await writeFile(path, JSON.stringify(settings));
      const second = await runInstall(home);
      expect(second.exitCode, second.stderr).toBe(0);
      const after = JSON.parse(await readFile(path, "utf8")) as { env: Record<string, string> };
      expect(after.env.CC_TEST_RETIRED_UNCHANGED).toBeUndefined();
      expect(after.env.CC_TEST_RETIRED_EDITED).toBe("user-changed");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("an env key retired between versions is pruned three-way via the baseline, but a user-changed value survives", async () => {
    // Regression for the v15.2.0 ENABLE_PROMPT_CACHING_1H episode: removing a
    // managed env key from config/ left it in every existing install because
    // the merge added new keys but never pruned dropped ones. The baseline
    // now closes that: prior install wrote it + new config dropped it + user
    // never changed it → pruned on the next install.
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-env-prune-"));
    const claudeDir = join(home, ".claude");
    try {
      expect((await runInstall(home)).exitCode).toBe(0);

      // Simulate the previous install having shipped two now-retired keys:
      // append them to the live settings env AND the recorded baseline env.
      const settingsPath = join(claudeDir, "settings.json");
      const baselinePath = join(claudeDir, ".cc-settings-baseline.json");
      const settings = JSON.parse(await readFile(settingsPath, "utf8")) as {
        env?: Record<string, string>;
      };
      const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as {
        team_settings?: { env?: Record<string, string> };
      };
      expect(baseline.team_settings?.env).toBeDefined();
      settings.env = {
        ...settings.env,
        CC_TEST_RETIRED_UNCHANGED: "1",
        CC_TEST_RETIRED_EDITED: "user-changed",
        CC_TEST_USER_OWN: "mine",
      };
      if (baseline.team_settings?.env) {
        baseline.team_settings.env.CC_TEST_RETIRED_UNCHANGED = "1";
        baseline.team_settings.env.CC_TEST_RETIRED_EDITED = "original";
      }
      await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const baselineBytes = `${JSON.stringify(baseline, null, 2)}\n`;
      await writeFile(baselinePath, baselineBytes);
      // The baseline is sentinel-managed; a real prior install would have
      // recorded these bytes itself, so update the ownership hash to match.
      const sentinelPath = join(claudeDir, ".cc-settings-version");
      const sentinel = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
      };
      sentinel.managed_files[".cc-settings-baseline.json"] = new Bun.CryptoHasher("sha256")
        .update(baselineBytes)
        .digest("hex");
      await writeFile(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`);

      const second = await runInstall(home);
      expect(second.exitCode, `${second.stdout}\n${second.stderr}`).toBe(0);
      const after = JSON.parse(await readFile(settingsPath, "utf8")) as {
        env?: Record<string, string>;
      };
      // Retired + unchanged → pruned.
      expect(after.env?.CC_TEST_RETIRED_UNCHANGED).toBeUndefined();
      // Retired but the user changed the value → kept as a user edit.
      expect(after.env?.CC_TEST_RETIRED_EDITED).toBe("user-changed");
      // Never in any baseline → untouched.
      expect(after.env?.CC_TEST_USER_OWN).toBe("mine");
      // The new baseline no longer records the pruned key, so a THIRD install
      // must not prune anything further.
      const newBaseline = JSON.parse(await readFile(baselinePath, "utf8")) as {
        settings?: { env?: Record<string, string> };
      };
      expect(newBaseline.settings?.env?.CC_TEST_RETIRED_UNCHANGED).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each([
    { args: ["--uninstall", "--target=codxe"], target: "claude" as const },
    { args: ["--unknown"], target: "both" as const },
    { args: ["--auto-update=maybe"], target: "both" as const },
  ])("invalid arguments $args fail before either home is mutated", async ({ args, target }) => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-invalid-"));
    try {
      const result = await runInstall(home, [...args], target);
      expect(result.exitCode).not.toBe(0);
      expect(existsSync(join(home, ".claude"))).toBe(false);
      expect(existsSync(join(home, ".codex"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test(
    "first install writes a coherent ~/.claude/ tree",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-"));
      try {
        const result = await runInstall(home, []);
        if (result.exitCode !== 0) {
          throw new Error(
            `installer exited with ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
          );
        }

        const claudeDir = join(home, ".claude");

        // Top-level files we ship.
        expect(existsSync(join(claudeDir, "settings.json"))).toBe(true);
        expect(existsSync(join(claudeDir, "CLAUDE.md"))).toBe(true);
        expect(existsSync(join(claudeDir, "AGENTS.md"))).toBe(true);
        expect(existsSync(join(claudeDir, ".cc-settings-version"))).toBe(true);

        // Managed directory tree.
        for (const dir of [
          "agents",
          "skills",
          "profiles",
          "rules",
          "hooks",
          "docs",
          "memory",
          "src",
          "src/scripts",
          "src/hooks",
          "src/lib",
          "src/schemas",
        ]) {
          expect(existsSync(join(claudeDir, dir))).toBe(true);
        }

        // settings.json is valid JSON and has the team-baseline fields.
        const settings = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"));
        expect(typeof settings).toBe("object");
        expect(settings.statusLine?.command).toContain("statusline.ts");
        expect(settings.$schema).toBe("https://json.schemastore.org/claude-code-settings.json");

        // Every hook runs with the shipped bunfig, so a project bunfig.toml `preload` never loads.
        expect(existsSync(join(claudeDir, "src", "bunfig.toml"))).toBe(true);
        const srcManifest = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-src-manifest"), "utf8"),
        );
        expect(Object.keys(srcManifest.files)).toContain("bunfig.toml");
        const hookCommands: string[] = [];
        const collectCommands = (node: unknown): void => {
          if (node === null || typeof node !== "object") return;
          for (const [key, value] of Object.entries(node)) {
            if (key === "command" && typeof value === "string") hookCommands.push(value);
            else collectCommands(value);
          }
        };
        collectCommands(settings.hooks);
        expect(hookCommands.length).toBeGreaterThan(10);
        for (const command of hookCommands) {
          expect(command).toStartWith(
            'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/',
          );
        }

        expect(settings.statusLine.command).toStartWith(
          'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/',
        );
        expect(settings.permissions.ask).toEqual(
          expect.arrayContaining([
            "Edit(**/.claude/settings.json)",
            "Edit(**/.claude/settings.local.json)",
          ]),
        );
        expect(settings.permissions.deny).toEqual(
          expect.arrayContaining([
            "Read(**/.env)",
            "Read(**/.env.keys)",
            "Read(**/.envrc)",
            "Bash(cp * *.claude/settings.local.json*)",
            "Bash(mv * *.claude/settings.json*)",
          ]),
        );

        // Version sentinel was written.
        const sentinel = JSON.parse(
          await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
        );
        expect(typeof sentinel.version).toBe("string");
        expect(sentinel.version).toMatch(/^\d+\.\d+\.\d+$/);

        // First-install delta line should appear.
        expect(result.stdout).toContain("first install at v");

        // No backup yet — fresh HOME has no settings.json to back up.
        const backupsDir = join(claudeDir, "backups");
        if (existsSync(backupsDir)) {
          const stats = await stat(backupsDir);
          expect(stats.isDirectory()).toBe(true);
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );

  test("the managed runtime is self-contained, replaces legacy links, and survives source removal", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-node-modules-source-"));
    try {
      const sourceA = await realpath(await copySourceFixture(join(home, "a")));
      const sourceB = await realpath(await copySourceFixture(join(home, "b")));
      const bin = join(home, "bin");
      const realBun = Bun.which("bun");
      expect(realBun).toBeTruthy();
      await Promise.all([
        mkdir(join(sourceA, "node_modules")),
        mkdir(join(sourceB, "node_modules")),
        mkdir(bin),
      ]);
      await writeFile(
        join(bin, "bun"),
        '#!/bin/sh\nif [ "$1" = "install" ]; then mkdir -p node_modules/.bin; cp -R "$REAL_ZOD" node_modules/zod; ln -s ../zod/package.json node_modules/.bin/tsc; exit 0; fi\nexec "$REAL_BUN" "$@"\n',
      );
      await chmod(join(bin, "bun"), 0o755);
      const runtime = join(home, ".claude", "src", "node_modules");
      const env = {
        CC_SKIP_DEPS: "0",
        PATH: prependTestPath(bin),
        REAL_BUN: gitBashPath(realBun as string),
        REAL_ZOD: gitBashPath(join(REPO, "node_modules", "zod")),
      };

      const first = await runInstall(home, ["--light"], "claude", env, sourceA);
      expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);
      const firstRuntime = await lstat(runtime);
      expect(firstRuntime.isDirectory()).toBe(true);
      expect(firstRuntime.isSymbolicLink()).toBe(false);
      expect(existsSync(join(runtime, "zod", "package.json"))).toBe(true);
      expect(existsSync(join(runtime, ".bin"))).toBe(false);

      const managedUpdate = await runInstall(home, ["--light"], "claude", env, sourceB);
      expect(managedUpdate.exitCode, `${managedUpdate.stdout}\n${managedUpdate.stderr}`).toBe(0);
      const rollback = await runInstall(home, ["--rollback"], "claude", env, sourceB);
      expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
      expect((await lstat(runtime)).isDirectory()).toBe(true);
      expect((await lstat(runtime)).isSymbolicLink()).toBe(false);

      // A prior release installed this source-owned link. A current update must
      // prove its legacy target from repo_path before replacing it.
      await rm(runtime, { recursive: true, force: true });
      await symlink(join(sourceA, "node_modules"), runtime);

      const update = await runInstall(home, ["--light"], "claude", env, sourceB);
      expect(update.exitCode, `${update.stdout}\n${update.stderr}`).toBe(0);
      const updatedRuntime = await lstat(runtime);
      expect(updatedRuntime.isDirectory()).toBe(true);
      expect(updatedRuntime.isSymbolicLink()).toBe(false);
      expect(
        JSON.parse(await readFile(join(home, ".claude", ".cc-settings-version"), "utf8")).repo_path,
      ).toBe(sourceB);

      await rm(join(home, "a"), { recursive: true, force: true });
      await rm(join(home, "b"), { recursive: true, force: true });
      const verify = Bun.spawn(
        [realBun as string, join(home, ".claude", "src", "hooks", "verify-hooks.ts")],
        {
          env: { ...process.env, HOME: home, USERPROFILE: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await verify.exited).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.each(["file", "symlink"] as const)(
    "a fresh combined install preserves an unowned node_modules %s and fails before Codex mutation",
    async (kind) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-node-modules-unowned-"));
      try {
        const source = await copySourceFixture(join(home, "source-parent"));
        await mkdir(join(source, "node_modules"));
        const destination = join(home, ".claude", "src", "node_modules");
        await mkdir(dirname(destination), { recursive: true });
        const outside = join(home, "personal-node-modules");
        if (kind === "file") {
          await writeFile(destination, "unowned node_modules bytes\n");
        } else {
          await mkdir(outside);
          await symlink(outside, destination);
        }

        const install = await runInstall(home, [], "both", {}, source);

        expect(install.exitCode).not.toBe(0);
        expect(`${install.stdout}\n${install.stderr}`).toMatch(
          /collision.*src\/node_modules|src\/node_modules.*collision/i,
        );
        if (kind === "file") {
          expect(await readFile(destination, "utf8")).toBe("unowned node_modules bytes\n");
        } else {
          expect(resolve(dirname(destination), await readlink(destination))).toBe(outside);
        }
        expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(home, ".codex"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test("a repointed owned node_modules link blocks a combined update before mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-node-modules-repointed-"));
    try {
      const sourceA = await realpath(await copySourceFixture(join(home, "a")));
      const sourceB = await realpath(await copySourceFixture(join(home, "b")));
      const outside = join(home, "personal-node-modules");
      await Promise.all([
        mkdir(join(sourceA, "node_modules")),
        mkdir(join(sourceB, "node_modules")),
        mkdir(outside),
      ]);
      expect((await runInstall(home, [], "claude", {}, sourceA)).exitCode).toBe(0);
      const destination = join(home, ".claude", "src", "node_modules");
      await rm(destination, { recursive: true, force: true });
      await symlink(outside, destination);
      const sentinel = join(home, ".claude", ".cc-settings-version");
      const sentinelBytes = await readFile(sentinel);

      const update = await runInstall(home, [], "both", {}, sourceB);

      expect(update.exitCode).not.toBe(0);
      expect(`${update.stdout}\n${update.stderr}`).toMatch(
        /Claude managed destination collision: src\/node_modules/i,
      );
      expect(resolve(dirname(destination), await readlink(destination))).toBe(outside);
      expect(await readFile(sentinel)).toEqual(sentinelBytes);
      expect(existsSync(join(home, ".codex"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test("an unmarked runtime directory blocks an update before mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-node-modules-unmarked-"));
    try {
      const source = await realpath(await copySourceFixture(join(home, "source-parent")));
      await mkdir(join(source, "node_modules"));
      expect((await runInstall(home, [], "claude", {}, source)).exitCode).toBe(0);
      const runtime = join(home, ".claude", "src", "node_modules");
      await mkdir(runtime);
      await writeFile(join(runtime, "personal.txt"), "personal runtime bytes\n");
      const sentinel = join(home, ".claude", ".cc-settings-version");
      const sentinelBytes = await readFile(sentinel);

      const update = await runInstall(home, [], "both", {}, source);

      expect(update.exitCode).not.toBe(0);
      expect(`${update.stdout}\n${update.stderr}`).toMatch(/collision.*src\/node_modules/i);
      expect(await readFile(join(runtime, "personal.txt"), "utf8")).toBe(
        "personal runtime bytes\n",
      );
      expect(await readFile(sentinel)).toEqual(sentinelBytes);
      expect(existsSync(join(home, ".codex"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 120_000);

  test("runtime dependency installation is production-only, frozen, and script-free", async () => {
    const source = await readFile(join(REPO, "src", "lib", "install-fs.ts"), "utf8");
    expect(source).toContain(
      '["bun", "install", "--production", "--frozen-lockfile", "--ignore-scripts"]',
    );
    expect(source).not.toMatch(/symlink\([^)]*node_modules/);
  });

  test("empty Claude backup archives use an owned portable file list", async () => {
    const source = await readFile(join(REPO, "src", "lib", "install-fs.ts"), "utf8");
    expect(source).not.toMatch(/["'](?:\/dev\/null|NUL)["']/);
    expect(source).toMatch(/--files-from/);
    expect(source).toMatch(/mkdtemp|temporary|empty.*list/i);
  });

  test("an invalid dependency target cannot be treated as a successful managed link", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-node-modules-invalid-target-"));
    try {
      const source = await realpath(await copySourceFixture(join(home, "source-parent")));
      await writeFile(join(source, "node_modules"), "not a dependency directory\n");

      const install = await runInstall(home, [], "both", {}, source);

      expect(install.exitCode).not.toBe(0);
      expect(`${install.stdout}\n${install.stderr}`).toMatch(
        /node_modules.*directory|directory.*node_modules/i,
      );
      expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(false);
      const codexEntries = await readdir(join(home, ".codex"), { recursive: true }).catch(() => []);
      expect(existsSync(join(home, ".codex")), `Codex entries: ${codexEntries.join(", ")}`).toBe(
        false,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a normal combined install rejects missing source dependencies before Codex or locks", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-node-modules-missing-normal-"));
    try {
      const source = await realpath(await copySourceFixture(join(home, "source-parent")));
      const bin = join(home, "bin");
      await mkdir(bin);
      const realBun = Bun.which("bun");
      expect(realBun).toBeTruthy();
      await writeFile(
        join(bin, "bun"),
        '#!/bin/sh\nif [ "$1" = "install" ]; then touch "$HOME/.dependency-install-called"; exit 1; fi\nexec "$REAL_BUN" "$@"\n',
      );
      await writeFile(
        join(bin, "codex"),
        '#!/bin/sh\ntouch "$HOME/.codex-cli-called"\nprintf \'{"installed":[],"marketplaces":[]}\\n\'\n',
      );
      await Promise.all([chmod(join(bin, "bun"), 0o755), chmod(join(bin, "codex"), 0o755)]);

      const install = await runInstall(
        home,
        [],
        "both",
        {
          CC_SKIP_DEPS: "0",
          CC_SKIP_CODEX_CLI: "0",
          PATH: prependTestPath(bin),
          REAL_BUN: gitBashPath(realBun as string),
        },
        source,
      );

      expect(install.exitCode).not.toBe(0);
      expect(`${install.stdout}\n${install.stderr}`).toMatch(/node_modules|dependencies/i);
      expect(existsSync(join(home, ".codex-cli-called"))).toBe(false);
      expect(existsSync(join(home, ".dependency-install-called"))).toBe(false);
      expect(existsSync(join(home, ".claude"))).toBe(false);
      expect(existsSync(join(home, ".codex"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("Claude runtime copying ignores arbitrary descendants outside the static manifest", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-static-source-"));
    try {
      const source = await copySourceFixture(home);
      const arbitrary = [
        "agents/personal.md",
        "skills/personal/tmp/junk",
        "docs/personal.md",
        "hooks/personal.ts",
        "config/personal.txt",
        "src/lib/personal.ts",
        "src/lib/.env.local",
        "src/.npmrc",
        "src/secret.pem",
      ];
      for (const path of arbitrary) {
        await mkdir(dirname(join(source, path)), { recursive: true });
        await writeFile(join(source, path), `untracked source artifact: ${path}\n`);
      }

      const install = await runInstall(home, [], "claude", {}, source);

      expect(install.exitCode, `${install.stdout}\n${install.stderr}`).toBe(0);
      const sentinel = JSON.parse(
        await readFile(join(home, ".claude", ".cc-settings-version"), "utf8"),
      ) as { managed_files: Record<string, string> };
      for (const path of arbitrary) {
        expect(existsSync(join(home, ".claude", path)), path).toBe(false);
        expect(sentinel.managed_files[path], path).toBeUndefined();
      }
      expect(existsSync(join(home, ".claude", "src", "setup.ts"))).toBe(true);
      expect(sentinel.managed_files["src/setup.ts"]).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a pre-existing unowned source descendant stays untrusted after install", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-live-source-extra-"));
    const claudeDir = join(home, ".claude");
    const evil = join(claudeDir, "src", "lib", "evil.ts");
    const personal = join(claudeDir, "src", "personal.txt");
    try {
      await mkdir(dirname(evil), { recursive: true });
      await Promise.all([
        writeFile(evil, "export const userControlled = true;\n"),
        writeFile(personal, "personal exact bytes\n"),
      ]);

      const install = await runInstall(home);

      expect(install.exitCode, `${install.stdout}\n${install.stderr}`).toBe(0);
      expect(await readFile(evil, "utf8")).toBe("export const userControlled = true;\n");
      expect(await readFile(personal, "utf8")).toBe("personal exact bytes\n");
      const manifest = JSON.parse(
        await readFile(join(claudeDir, ".cc-settings-src-manifest"), "utf8"),
      ) as { files: Record<string, string> };
      expect(manifest.files["lib/evil.ts"]).toBeUndefined();
      expect(manifest.files["setup.ts"]).toMatch(/^[a-f0-9]{64}$/);
      const verification = await verifySrcManifest(claudeDir);
      if (verification.status !== "checked") throw new Error("Missing source manifest");
      expect(verification.changed.map((path) => path.replaceAll("\\", "/"))).toEqual([]);
      expect(verification.unmanifested.map((path) => path.replaceAll("\\", "/"))).toContain(
        "lib/evil.ts",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each(
    (
      [
        ["symlink", "agents/implementer.md"],
        ["wrong-type", "src/setup.ts"],
      ] as const
    ).flatMap(([kind, selectedPath]) =>
      (["claude", "both"] as const).map((target) => [kind, selectedPath, target] as const),
    ),
  )(
    "a selected Claude source %s at %s rejects target %s before product mutation",
    async (kind, selectedPath, target) => {
      const home = await mkdtemp(join(tmpdir(), `cc-e2e-source-${kind}-${target}-`));
      try {
        const source = await copySourceFixture(home);
        const selected = join(source, selectedPath);
        const originalBytes = await readFile(selected);
        await rm(selected);
        if (kind === "symlink") {
          const outside = join(home, "outside-source-file");
          await writeFile(outside, originalBytes);
          await symlink(outside, selected);
        } else {
          await mkdir(selected);
        }

        const install = await runInstall(home, [], target, {}, source);

        expect(install.exitCode).not.toBe(0);
        expect(existsSync(join(home, ".claude"))).toBe(false);
        expect(existsSync(join(home, ".codex"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});
