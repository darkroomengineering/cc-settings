// Tests for src/scripts/auto-update.ts. Spawns the real script with HOME
// sandboxed to a temp dir — same pattern as tests/freeze.test.ts and
// tests/tool-cadence.test.ts — so the writeState() breadcrumb write
// (hook-runtime.ts's TMP_DIR is always real-HOME-derived, not parameterized)
// never touches the developer/CI machine's actual ~/.claude/tmp.
//
// Every fabricated "remote" is a local git repo on disk — zero network
// access in any test. Cases that reach setup.sh substitute a fixture script.
// no-repo short-circuits before any git op, and blocked-origin/blocked-path
// short-circuit before the clone itself — the origin allowlist and
// CC_EXPECTED_REPO path pin (see src/lib/schedule.ts, SECURITY.md) must
// reject a forged repo_path before any pull or install.

import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GIT_ISOLATION_ENV } from "./support/git.ts";
import { gitBashPath, prependTestPath, shellFixtureCommand } from "./support/portable-process.ts";

const AUTO_UPDATE_SCRIPT = resolve(import.meta.dir, "..", "src", "scripts", "auto-update.ts");

interface GitResult {
  exit: number;
  stdout: string;
  stderr: string;
}

async function git(args: string[], cwd: string): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, ...GIT_ISOLATION_ENV },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  if (exit !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr}`);
  return { exit, stdout, stderr };
}

async function writeSentinel(fakeHome: string, repoPath: string | undefined): Promise<void> {
  const claudeDir = join(fakeHome, ".claude");
  await mkdir(claudeDir, { recursive: true });
  await Bun.write(
    join(claudeDir, ".cc-settings-version"),
    JSON.stringify({
      version: "1.0.0",
      installed_at: new Date().toISOString(),
      installer: "src/setup.ts",
      ...(repoPath !== undefined ? { repo_path: repoPath } : {}),
    }),
  );
}

async function runAutoUpdateScript(
  fakeHome: string,
  extraEnv: Record<string, string> = {},
): Promise<{ exit: number; stderr: string }> {
  const proc = Bun.spawn([process.execPath, AUTO_UPDATE_SCRIPT], {
    env: {
      ...process.env,
      ...GIT_ISOLATION_ENV,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      NODE_ENV: "test",
      CC_SETTINGS_TEST_MODE: "auto-update",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  return { exit, stderr };
}

async function readLastRun(fakeHome: string): Promise<{
  at: string;
  status: string;
  fromVersion: string | null;
  toVersion: string | null;
} | null> {
  try {
    const raw = await readFile(
      join(fakeHome, ".claude", "tmp", "auto-update-last-run.json"),
      "utf8",
    );
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

describe("runAutoUpdate (via src/scripts/auto-update.ts)", () => {
  test("zero-exit setup with an unreadable sentinel records an unverified update", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-auto-unverified-"));
    try {
      const repo = join(home, "repo");
      await mkdir(join(repo, ".git"), { recursive: true });
      await writeFile(join(repo, ".git", "config"), "");
      await writeSentinel(home, repo);

      const gitFixture = join(home, "git.ts");
      await writeFile(
        gitFixture,
        `import { mkdir } from "node:fs/promises";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args.includes("config")) {
  console.log("https://github.com/darkroomengineering/engine.git");
} else if (args.includes("clone")) {
  const plugin = join(args.at(-1), ".claude-plugin");
  await mkdir(plugin);
  await Bun.write(join(plugin, "plugin.json"), '{"version":"2.0.0"}');
} else if (args.includes("rev-parse")) {
  console.log("2".repeat(40));
} else {
  process.exit(2);
}
`,
      );
      const setup = join(home, "setup.ts");
      await writeFile(
        setup,
        `import { join } from "node:path";
await Bun.write(join(process.env.HOME, ".claude", ".cc-settings-version"), "invalid JSON");
`,
      );

      const result = await runAutoUpdateScript(home, {
        CC_SETTINGS_TEST_GIT_COMMAND_JSON: JSON.stringify([process.execPath, gitFixture]),
        CC_SETTINGS_TEST_SETUP_COMMAND_JSON: JSON.stringify([process.execPath, setup]),
      });
      expect(result.exit, result.stderr).toBe(0);
      expect(await readLastRun(home)).toMatchObject({
        status: "unverified-update",
        fromVersion: "1.0.0",
        toVersion: null,
      });
      expect(await readFile(join(home, ".claude", "logs", "auto-update.log"), "utf8")).toContain(
        "setup.sh succeeded — installed version could not be verified",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each(["clean", "modified", "staged", "untracked", "branch"] as const)(
    "a %s enrolled checkout still installs official main and is left untouched",
    async (mode) => {
      const home = await mkdtemp(join(tmpdir(), "cc-auto-real-checkout-"));
      try {
        const repo = join(home, "repo");
        await mkdir(join(repo, ".claude-plugin"), { recursive: true });
        await git(["init", "-b", "main"], repo);
        await git(["config", "user.email", "test@example.com"], repo);
        await git(["config", "user.name", "Test"], repo);
        await git(
          ["remote", "add", "origin", "https://github.com/darkroomengineering/engine.git"],
          repo,
        );
        await writeFile(join(repo, ".claude-plugin", "plugin.json"), '{"version":"2.0.0"}\n');
        await writeFile(join(repo, "README.md"), "committed bytes\n");
        await git(["add", "."], repo);
        await git(["commit", "-qm", "baseline"], repo);
        if (mode === "modified" || mode === "staged") {
          await writeFile(join(repo, "README.md"), "personal edit\n");
        }
        if (mode === "staged") await git(["add", "README.md"], repo);
        if (mode === "untracked") await writeFile(join(repo, "scratch.md"), "wip\n");
        if (mode === "branch") {
          await git(["switch", "-qc", "feature"], repo);
          await writeFile(join(repo, "README.md"), "branch bytes\n");
          await git(["commit", "-qam", "local work"], repo);
        }
        const localHead = (await git(["rev-parse", "HEAD"], repo)).stdout.trim();
        const localStatus = (await git(["status", "--porcelain"], repo)).stdout;
        const setup = join(home, "setup.sh");
        await writeFile(
          setup,
          `#!/bin/bash
printf '{"version":"2.0.0","repo_path":"%s"}\\n' "$CC_SETTINGS_ENROLLED_REPO" > "$HOME/.claude/.cc-settings-version"
`,
        );
        const wrapper = join(home, "local-git.ts");
        // Only transport is substituted; every other operation uses real Git.
        await writeFile(
          wrapper,
          `const args = process.argv.slice(2);
if (args.includes("clone")) args[args.length - 2] = ${JSON.stringify(repo)};
const child = Bun.spawn(["git", ...args], { env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
        );
        await writeSentinel(home, repo);
        const result = await runAutoUpdateScript(home, {
          CC_SETTINGS_TEST_GIT_COMMAND_JSON: JSON.stringify([process.execPath, wrapper]),
          CC_SETTINGS_TEST_SETUP_COMMAND_JSON: shellFixtureCommand(setup),
        });
        expect(result.exit, result.stderr).toBe(0);
        const lastRun = await readLastRun(home);
        expect(lastRun?.status).toBe("updated");
        expect(lastRun?.toVersion).toBe("2.0.0");
        expect((await git(["rev-parse", "HEAD"], repo)).stdout.trim()).toBe(localHead);
        expect((await git(["status", "--porcelain"], repo)).stdout).toBe(localStatus);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );
  test(
    "missing repo → status no-repo, exits cleanly (0)",
    async () => {
      const fakeHome = await mkdtemp(join(tmpdir(), "cc-autoupdate-norepo-"));
      try {
        await writeSentinel(fakeHome, join(fakeHome, "does-not-exist"));
        const result = await runAutoUpdateScript(fakeHome);
        expect(result.exit).toBe(0);

        const lastRun = await readLastRun(fakeHome);
        expect(lastRun?.status).toBe("no-repo");
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "a run that throws is recorded as error, not no-repo",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-autoupdate-throw-"));
      try {
        const repo = join(home, "repo");
        await mkdir(repo, { recursive: true });
        await git(["init", "-b", "main"], repo);
        await git(
          ["remote", "add", "origin", "https://github.com/darkroomengineering/engine.git"],
          repo,
        );
        await writeSentinel(home, repo);
        // An unparsable test git command makes the script's first git call throw.
        const result = await runAutoUpdateScript(home, {
          CC_SETTINGS_TEST_GIT_COMMAND_JSON: "not json",
        });
        expect(result.exit).toBe(1);
        expect((await readLastRun(home))?.status).toBe("error");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test.each([
    "https://github.com/darkroomengineering/engine.git",
    "https://github.com/darkroomengineering/cc-settings.git",
    "git@github.com:darkroomengineering/cc-settings.git",
    "git@github.com:darkroomengineering/engine.git",
  ])(
    "enrollment at %s checks only Engine main and skips reinstall when current",
    async (origin) => {
      const fakeHome = await mkdtemp(join(tmpdir(), "cc-autoupdate-official-home-"));
      const repoDir = await mkdtemp(join(tmpdir(), "cc-autoupdate-official-repo-"));
      const binDir = join(fakeHome, "bin");
      const gitLog = join(fakeHome, "git.log");
      try {
        await mkdir(join(repoDir, ".git"), { recursive: true });
        await mkdir(join(repoDir, ".git", "refs", "heads"), { recursive: true });
        await mkdir(binDir, { recursive: true });
        await writeFile(join(repoDir, "package.json"), '{"version":"1.0.0"}\n');
        await writeFile(join(repoDir, "setup.sh"), "#!/bin/sh\nexit 0\n");
        await writeFile(join(repoDir, ".git", "config"), `[remote "origin"]\n  url = ${origin}\n`);
        await writeFile(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
        await writeFile(join(repoDir, ".git", "refs", "heads", "main"), `${"0".repeat(40)}\n`);
        await writeFile(join(repoDir, ".git", "index"), "fixture\n");
        await writeFile(
          join(binDir, "git"),
          `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_GIT_LOG"
case " $* " in
  *" config --file "*" remote.origin.url "*) printf '${origin}\n' ;;
  *" clone "*)
    destination="\${!#}"
    mkdir -p "$destination/.git/refs/heads"
    cp "$FAKE_REPO/package.json" "$destination/package.json"
    cp "$FAKE_REPO/setup.sh" "$destination/setup.sh"
    printf '[remote "origin"]\n  url = https://github.com/darkroomengineering/engine.git\n' > "$destination/.git/config"
    printf 'ref: refs/heads/main\n' > "$destination/.git/HEAD"
    printf '${"1".repeat(40)}\n' > "$destination/.git/refs/heads/main"
    printf fixture > "$destination/.git/index"
    ;;
  *" rev-parse HEAD "*) printf '${"1".repeat(40)}\n' ;;
  *) exit 2 ;;
esac
`,
        );
        await chmod(join(binDir, "git"), 0o755);
        await writeSentinel(fakeHome, repoDir);

        const result = await runAutoUpdateScript(fakeHome, {
          PATH: prependTestPath(binDir),
          CC_SETTINGS_TEST_GIT_COMMAND_JSON: shellFixtureCommand(join(binDir, "git")),
          FAKE_GIT_LOG: gitBashPath(gitLog),
          FAKE_REPO: gitBashPath(repoDir),
        });

        expect(result.exit).toBe(0);
        expect((await readLastRun(fakeHome))?.status).toBe("up-to-date");
        const commands = await readFile(gitLog, "utf8");
        expect(commands).toContain(
          "clone --branch main --single-branch https://github.com/darkroomengineering/engine.git ",
        );
        expect(commands).toContain("http.followRedirects=false");
        expect(commands).not.toContain("darkroomengineering/cc-settings");
        expect(commands.trim().split("\n")).toHaveLength(3);
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
        await rm(repoDir, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "mutable Git config is never executed and the enrolled checkout metadata is preserved",
    async () => {
      const fakeHome = await mkdtemp(join(tmpdir(), "cc-autoupdate-isolated-home-"));
      const repoDir = await mkdtemp(join(tmpdir(), "cc-autoupdate-isolated-repo-"));
      const binDir = join(fakeHome, "bin");
      const gitLog = join(fakeHome, "git.log");
      const marker = join(fakeHome, "mutable-config-ran");
      const stagedSetup = join(fakeHome, "staged-setup.sh");
      const oldHead = "1".repeat(40);
      const newHead = "2".repeat(40);
      try {
        await mkdir(join(repoDir, ".git", "refs", "heads"), { recursive: true });
        await mkdir(join(repoDir, ".git", "refs", "tags"), { recursive: true });
        await mkdir(join(repoDir, ".git", "logs"), { recursive: true });
        await mkdir(binDir, { recursive: true });
        await writeFile(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
        await writeFile(join(repoDir, ".git", "refs", "heads", "main"), `${oldHead}\n`);
        await writeFile(join(repoDir, ".git", "refs", "heads", "local-only"), `${oldHead}\n`);
        await writeFile(join(repoDir, ".git", "refs", "tags", "local-tag"), `${oldHead}\n`);
        await writeFile(join(repoDir, ".git", "logs", "HEAD"), "local reflog\n");
        await writeFile(join(repoDir, ".git", "index"), "fixture\n");
        await writeFile(join(repoDir, "ignored-local.txt"), "keep me\n");
        await writeFile(join(repoDir, "package.json"), '{"version":"1.0.0"}\n');
        // Forward-slash the marker path: raw Windows backslashes make the whole
        // config unparseable ("invalid escape"), failing the real-git origin-url
        // read for the wrong reason instead of exercising the mutable-config threat.
        const configMarker = gitBashPath(marker);
        await writeFile(
          join(repoDir, ".git", "config"),
          `[core]\n  fsmonitor = ${configMarker}\n[filter "attack"]\n  clean = ${configMarker}\n[url "https://attacker.invalid/"]\n  insteadOf = https://github.com/\n[http]\n  proxy = http://attacker.invalid\n  sslVerify = false\n[remote "origin"]\n  url = https://github.com/darkroomengineering/engine.git\n`,
        );
        await writeFile(
          stagedSetup,
          `#!/bin/bash
printf '%s\n%s\n' "$CC_SETTINGS_ENROLLED_REPO" "$CC_EXPECTED_REPO" > "$HOME/setup-env"
printf '{"version":"2.0.0","repo_path":"%s","auto_update":true}\n' "$CC_SETTINGS_ENROLLED_REPO" > "$HOME/.claude/.cc-settings-version"
mkdir -p "$HOME/.claude/backups" && printf 'mine\n' > "$HOME/.claude/backups/CLAUDE.md.user-edit-20260929000000000"
`,
        );
        const realGit = Bun.which("git");
        if (!realGit) throw new Error("Test requires git");
        await writeFile(
          join(binDir, "git"),
          `#!/usr/bin/env bash
printf '%s|%s|%s|%s|%s\n' "$GIT_CONFIG_GLOBAL" "$GIT_CONFIG_SYSTEM" "$GIT_SSL_NO_VERIFY" "$GIT_EXEC_PATH" "$*" >> "$FAKE_GIT_LOG"
case " $* " in
  *" config --file "*" remote.origin.url "*) exec "$REAL_GIT" "$@" ;;
  *" clone "*)
    destination="\${!#}"
    mkdir -p "$destination/.git/refs/heads" "$destination/.claude-plugin"
    cp "$FAKE_SETUP" "$destination/setup.sh"
    printf '{"version":"2.0.0"}\n' > "$destination/package.json"
    printf '{"version":"2.0.0"}\n' > "$destination/.claude-plugin/plugin.json"
    printf 'ref: refs/heads/main\n' > "$destination/.git/HEAD"
    printf '%s\n' "$FAKE_NEW_HEAD" > "$destination/.git/refs/heads/main"
    ;;
  *" rev-parse HEAD "*) printf '%s\n' "$FAKE_NEW_HEAD" ;;
  *) exit 2 ;;
esac
`,
        );
        await chmod(join(binDir, "git"), 0o755);
        await writeSentinel(fakeHome, repoDir);

        const result = await runAutoUpdateScript(fakeHome, {
          PATH: prependTestPath(binDir),
          CC_SETTINGS_TEST_GIT_COMMAND_JSON: shellFixtureCommand(join(binDir, "git")),
          CC_SETTINGS_TEST_SETUP_COMMAND_JSON: shellFixtureCommand(stagedSetup),
          FAKE_GIT_LOG: gitBashPath(gitLog),
          FAKE_SETUP: gitBashPath(stagedSetup),
          FAKE_NEW_HEAD: newHead,
          REAL_GIT: gitBashPath(realGit),
          GIT_SSL_NO_VERIFY: "1",
          GIT_EXEC_PATH: join(fakeHome, "attacker-git-exec-path"),
        });

        expect(result.exit).toBe(0);
        expect((await readLastRun(fakeHome))?.status).toBe("updated");
        expect(await readFile(marker, "utf8").catch(() => null)).toBeNull();
        expect(await readFile(join(repoDir, "ignored-local.txt"), "utf8")).toBe("keep me\n");
        expect(await readFile(join(repoDir, ".git", "refs", "heads", "local-only"), "utf8")).toBe(
          `${oldHead}\n`,
        );
        expect(await readFile(join(repoDir, ".git", "refs", "tags", "local-tag"), "utf8")).toBe(
          `${oldHead}\n`,
        );
        expect(await readFile(join(repoDir, ".git", "logs", "HEAD"), "utf8")).toBe(
          "local reflog\n",
        );
        expect(await readFile(join(fakeHome, "setup-env"), "utf8")).toBe(
          `${gitBashPath(repoDir)}\n${gitBashPath(repoDir)}\n`,
        );
        expect((await readLastRun(fakeHome))?.toVersion).toBe("2.0.0");
        // Setup saved a hand-edited CLAUDE.md during the run; the run reports it.
        expect(
          await readFile(join(fakeHome, ".claude", "logs", "auto-update.log"), "utf8"),
        ).toContain("replaced hand-edited CLAUDE.md");
        const commands = await readFile(gitLog, "utf8");
        expect(commands).toContain("/dev/null|/dev/null|||");
        expect(commands).not.toContain(` -C ${repoDir} `);
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
        await rm(repoDir, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "missing repo_path field entirely → status no-repo, exits cleanly (0)",
    async () => {
      const fakeHome = await mkdtemp(join(tmpdir(), "cc-autoupdate-norepo2-"));
      try {
        await writeSentinel(fakeHome, undefined);
        const result = await runAutoUpdateScript(fakeHome);
        expect(result.exit).toBe(0);

        const lastRun = await readLastRun(fakeHome);
        expect(lastRun?.status).toBe("no-repo");
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "clean + non-github origin → status blocked-origin, never pulls, never spawns setup.sh",
    async () => {
      // SECURITY (FIX 1): a forged repo_path could point at any repo with a
      // clean --ff-only history against itself. The origin allowlist
      // (isAllowedPullSource) must reject anything that isn't the real
      // darkroomengineering/engine repo over HTTPS BEFORE any pull or
      // setup.sh spawn — regardless of how clean the local repo's tree is.
      // `git remote get-url origin` reads the configured value without
      // contacting it, so a nonexistent path is sufficient here — zero
      // network in this test.
      const fakeHome = await mkdtemp(join(tmpdir(), "cc-autoupdate-blocked-"));
      const repoDir = await mkdtemp(join(tmpdir(), "cc-autoupdate-blocked-repo-"));
      try {
        await git(["init", "-b", "main"], repoDir);
        await git(["config", "user.email", "test@example.com"], repoDir);
        await git(["config", "user.name", "Test"], repoDir);
        await writeFile(join(repoDir, "README.md"), "# fixture\n");
        await git(["add", "."], repoDir);
        await git(["commit", "-m", "init"], repoDir);
        await git(["remote", "add", "origin", "/tmp/attacker-controlled-repo"], repoDir);

        await writeSentinel(fakeHome, repoDir);
        // NODE_ENV=production proves the test-only git override is ignored
        // outside tests; it also unmutes desktop notifications, so CI=true
        // keeps the blocked-origin toast off the developer's screen.
        const result = await runAutoUpdateScript(fakeHome, {
          NODE_ENV: "production",
          CI: "true",
          CC_SETTINGS_TEST_GIT_COMMAND_JSON: "not-json",
        });
        expect(result.exit).toBe(0);

        const lastRun = await readLastRun(fakeHome);
        expect(lastRun?.status).toBe("blocked-origin");

        // The log must show the allowlist rejection, never a "running
        // setup.sh" or "already up to date" line — either would mean the
        // guard was bypassed and a pull/install was attempted.
        const logRaw = await readFile(
          join(fakeHome, ".claude", "logs", "auto-update.log"),
          "utf8",
        ).catch(() => "");
        expect(logRaw).toContain("blocked");
        expect(logRaw).not.toContain("running setup.sh");
        expect(logRaw).not.toContain("already up to date");
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
        await rm(repoDir, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "clean + CC_EXPECTED_REPO mismatch → status blocked-path, never pulls, never spawns setup.sh",
    async () => {
      // SECURITY (FIX 1b): the plist-embedded repo-path pin. Even if the
      // origin were allowlisted, a repo_path that doesn't match the path
      // pinned at enrollment time must be rejected — a second, independent
      // surface an attacker has to compromise.
      const fakeHome = await mkdtemp(join(tmpdir(), "cc-autoupdate-pathpin-"));
      const repoDir = await mkdtemp(join(tmpdir(), "cc-autoupdate-pathpin-repo-"));
      const otherDir = await mkdtemp(join(tmpdir(), "cc-autoupdate-pathpin-other-"));
      try {
        await git(["init", "-b", "main"], repoDir);
        await git(["config", "user.email", "test@example.com"], repoDir);
        await git(["config", "user.name", "Test"], repoDir);
        await writeFile(join(repoDir, "README.md"), "# fixture\n");
        await git(["add", "."], repoDir);
        await git(["commit", "-m", "init"], repoDir);
        await git(
          ["remote", "add", "origin", "https://github.com/darkroomengineering/engine"],
          repoDir,
        );

        await writeSentinel(fakeHome, repoDir);

        const proc = Bun.spawn([process.execPath, AUTO_UPDATE_SCRIPT], {
          env: {
            ...process.env,
            ...GIT_ISOLATION_ENV,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            CC_EXPECTED_REPO: otherDir,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        await new Response(proc.stdout).text();
        await new Response(proc.stderr).text();
        const exit = await proc.exited;
        expect(exit).toBe(0);

        const lastRun = await readLastRun(fakeHome);
        expect(lastRun?.status).toBe("blocked-path");

        const logRaw = await readFile(
          join(fakeHome, ".claude", "logs", "auto-update.log"),
          "utf8",
        ).catch(() => "");
        expect(logRaw).toContain("blocked");
        expect(logRaw).not.toContain("running setup.sh");
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
        await rm(repoDir, { recursive: true, force: true });
        await rm(otherDir, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );
});
