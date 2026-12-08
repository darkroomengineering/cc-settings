// End-to-end install test. Spawns `bun src/setup.ts --source=<repo>` with
// HOME pointed at a tmpdir and asserts the resulting tree shape.
//
// Why this matters: unit tests cover the merger, the compose, and individual
// scripts. They don't cover the install ORCHESTRATION — the order things run,
// the actual file copies, the version sentinel write, the link-vs-copy logic
// for node_modules. This test fires the whole flow and verifies the end state.
//
// Sets CC_SKIP_DEPS=1 to bypass `pipx install llm-tldr` and similar global
// installs — those write outside HOME and would pollute the dev/CI environment.

import { expect } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { InstallTarget } from "../../src/lib/install-types.ts";
import { GIT_ISOLATION_ENV } from "./git.ts";
import { gitBashPath, prependTestPath } from "./portable-process.ts";

export const REPO = resolve(import.meta.dir, "../..");
export const SETUP_TS = join(REPO, "src", "setup.ts");

// Whole installer runs copy and hash the managed tree several times. Windows
// hosted runners regularly exceed Bun's 5-second unit-test default even when
// the installer succeeds, so these E2E tests use a suite-appropriate ceiling.
export const INSTALL_TIMEOUT_MS = 120_000;

interface InstallResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runInstall(
  home: string,
  extraArgs: string[] = [],
  target: Exclude<InstallTarget, "auto"> = "claude",
  extraEnv: Record<string, string> = {},
  source: string = REPO,
  preload?: string,
): Promise<InstallResult> {
  const proc = Bun.spawn(
    [
      process.execPath,
      ...(preload ? ["--preload", preload] : []),
      SETUP_TS,
      `--source=${source}`,
      `--target=${target}`,
      ...extraArgs,
    ],
    {
      env: {
        ...process.env,
        ...GIT_ISOLATION_ENV,
        HOME: home,
        // os.homedir() reads USERPROFILE on Windows, not HOME — set both so the
        // installer targets the tmpdir on every platform.
        USERPROFILE: home,
        CODEX_HOME: join(home, ".codex"),
        NODE_ENV: "test",
        CC_SKIP_DEPS: "1",
        // Never touch the real claude plugin store or the network for the
        // fast-jev-compaction/compaction-trigger install step (installPlugins
        // in claude-install-settings.ts).
        CC_SETTINGS_SKIP_PLUGIN_INSTALL: "1",
        // launchctl ignores a faked $HOME and would register/bootout a REAL
        // launchd job on the machine running the test suite — unconditional,
        // regardless of whether a given test even touches auto-update.
        CC_SKIP_SCHEDULE: "1",
        CC_SKIP_CODEX_CLI: "1",
        // Avoid color codes / banner art bleeding into assertion strings.
        NO_COLOR: "1",
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

export async function packagedVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(join(REPO, "package.json"), "utf8")) as {
    version: string;
  };
  return manifest.version;
}

export function neighboringMajor(version: string, direction: "older" | "newer"): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Expected a semantic release version, received ${version}`);
  const major = Number.parseInt(match[1] as string, 10);
  if (direction === "newer") return `${major + 1}.0.0`;
  if (major === 0) throw new Error(`Cannot construct an older major release from ${version}`);
  return `${major - 1}.0.0`;
}

export async function rewriteSentinelVersion(path: string, version: string): Promise<void> {
  const sentinel = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  sentinel.version = version;
  await writeFile(path, `${JSON.stringify(sentinel, null, 2)}\n`);
}

// Skills the library no longer ships. A real install from an older manifest version still owns
// them, so a fixture that downgrades a current install has to put their files back.
const SKILLS_REMOVED_IN_V18 = [
  "skills/adhd/SKILL.md",
  "skills/consolidate/SKILL.md",
  "skills/design-tokens/SKILL.md",
  "skills/lighthouse/SKILL.md",
  "skills/lighthouse/agents/openai.yaml",
  "skills/oracle/SKILL.md",
  "skills/plan-ceo-review/SKILL.md",
  "skills/plan-feature/SKILL.md",
  "skills/project/SKILL.md",
  "skills/qa/SKILL.md",
  "skills/qa/agents/openai.yaml",
  "skills/strategist/SKILL.md",
  "skills/test/SKILL.md",
  "skills/tldr/SKILL.md",
];

// Full-profile files manifest version 19 dropped; every earlier version owns them.
const FILES_REMOVED_IN_V19 = [
  "docs/audits/codebase-audit-2026-07-08.md",
  "docs/audits/nuclear-review-2026-07-20.md",
  "docs/audits/nuclear-review-2026-07-29.md",
  "docs/audits/nuclear-review-2026-07-31.md",
  "docs/consolidation-audits/2026-05.md",
  "profiles/maestro.md",
  "rules/react-perf.md",
  "rules/ui-skills.md",
  "src/scripts/stop-failure.ts",
  "src/scripts/stop-summary.ts",
];

// Hook scripts manifest version 23 dropped; every earlier version owns them.
const FILES_REMOVED_IN_V23 = [
  "src/hooks/pre-commit-farolero.ts",
  "src/hooks/pre-pr-proof.ts",
  "src/hooks/pre-push-proof.ts",
  "src/scripts/cwd-changed.ts",
  "src/scripts/pre-commit-tsc.ts",
  "src/scripts/session-title.ts",
];

// Files manifest version 25 dropped (skills/review became skills/dr-review); every earlier version owns them.
export const FILES_REMOVED_IN_V25 = [
  "agents/scaffolder.md",
  "skills/checkpoint/SKILL.md",
  "skills/explore/SKILL.md",
  "skills/review/SKILL.md",
  "src/scripts/checkpoint.ts",
  "hooks/checkpoint.md",
];

// Skills manifest version 46 dropped; every earlier full version owns them.
export const FILES_REMOVED_IN_V46 = [
  "skills/hook/SKILL.md",
  "skills/refactor/SKILL.md",
  "skills/zero-tech-debt/SKILL.md",
];

// Version 51 renamed ship to land; every earlier full version owns the old path.
const FILES_REMOVED_IN_V51 = ["skills/ship/SKILL.md"];

export const FILES_REMOVED_IN_V62 = ["docs/settings-merge-three-way-design.md"];

export const FILES_REMOVED_IN_V72 = [
  "hooks/README.md",
  "hooks/hooks.json",
  "hooks/verification-check.md",
];

export async function seedRemovedFiles(
  claudeDir: string,
  managedFiles?: Record<string, string>,
): Promise<void> {
  const bytes = "historical bytes\n";
  for (const path of [
    ...SKILLS_REMOVED_IN_V18,
    ...FILES_REMOVED_IN_V19,
    ...FILES_REMOVED_IN_V23,
    ...FILES_REMOVED_IN_V25,
    ...FILES_REMOVED_IN_V46,
    ...FILES_REMOVED_IN_V51,
    ...FILES_REMOVED_IN_V62,
    ...FILES_REMOVED_IN_V72,
  ]) {
    await mkdir(dirname(join(claudeDir, path)), { recursive: true });
    await writeFile(join(claudeDir, path), bytes);
    if (managedFiles) {
      managedFiles[path] = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    }
  }
}

export async function directoryEntries(path: string): Promise<string[]> {
  return (await readdir(path, { recursive: true }).catch(() => [])).sort();
}

export async function copySourceFixture(parent: string): Promise<string> {
  const source = join(parent, "source");
  await cp(REPO, source, {
    recursive: true,
    filter: (path) => {
      const relativePath = path.slice(REPO.length).replace(/^[/\\]/, "");
      return !relativePath
        .split(/[/\\]+/)
        .some((part) => [".git", "node_modules", ".venv", ".tldr", "backups"].includes(part));
    },
  });
  return source;
}

async function gitBytes(sourceDir: string, args: string[]): Promise<Buffer> {
  const child = Bun.spawn(["git", "-C", sourceDir, ...args], {
    env: { ...process.env, ...GIT_ISOLATION_ENV },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return Buffer.from(stdout);
}

export async function historicalCommit(sourceDir: string, version: string): Promise<string[]> {
  return (
    await gitBytes(sourceDir, [
      "log",
      "--format=%H",
      `-G"version"[[:space:]]*:[[:space:]]*"${version}"`,
      "--",
      "package.json",
    ])
  )
    .toString("utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
}

export async function installHistoricalClaudeFiles(
  home: string,
  sourceDir: string,
  version: string,
): Promise<{ commit: string; destinations: string[] }> {
  const commits = await historicalCommit(sourceDir, version);
  expect(commits).toHaveLength(1);
  const commit = commits[0] as string;
  const staging = join(home, "historical-source");
  const archive = join(home, "historical-source.tar");
  const candidates = [
    "CLAUDE-FULL.md",
    "AGENTS.md",
    "agents",
    "skills",
    "profiles",
    "rules",
    "hooks",
    "docs",
    "output-styles",
    "src",
    "package.json",
    "tsconfig.json",
    "bun.lock",
  ];
  const present = new Set(
    (await gitBytes(sourceDir, ["ls-tree", "--name-only", commit]))
      .toString("utf8")
      .split("\n")
      .filter(Boolean),
  );
  const selected = candidates.filter((path) => present.has(path));
  await mkdir(staging);
  await writeFile(
    archive,
    await gitBytes(sourceDir, ["archive", "--format=tar", commit, ...selected]),
  );
  const extract = Bun.spawn(["tar", "-xf", archive, "-C", staging], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [extractError, extractCode] = await Promise.all([
    new Response(extract.stderr).text(),
    extract.exited,
  ]);
  if (extractCode !== 0) throw new Error(`historical archive extraction failed: ${extractError}`);
  const listing = (await gitBytes(sourceDir, ["ls-tree", "-r", commit, "--", ...selected]))
    .toString("utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const destinations: string[] = [];
  for (const line of listing) {
    const match = /^(100644|100755) blob [a-f0-9]+\t(.+)$/.exec(line);
    if (!match) continue;
    const sourcePath = match[2] as string;
    if (sourcePath.includes("/.tldr/") || sourcePath.endsWith("/.tldrignore")) continue;
    if (["src/package.json", "src/tsconfig.json", "src/bun.lock"].includes(sourcePath)) continue;
    const destination =
      sourcePath === "CLAUDE-FULL.md"
        ? "CLAUDE.md"
        : ["package.json", "tsconfig.json", "bun.lock"].includes(sourcePath)
          ? `src/${sourcePath}`
          : sourcePath;
    const destinationPath = join(home, ".claude", destination);
    await mkdir(dirname(destinationPath), { recursive: true });
    await cp(join(staging, sourcePath), destinationPath);
    destinations.push(destination);
  }
  if (existsSync(join(sourceDir, "node_modules"))) {
    await symlink(join(sourceDir, "node_modules"), join(home, ".claude", "src", "node_modules"));
  }
  await rm(staging, { recursive: true, force: true });
  await rm(archive);
  return { commit, destinations };
}

export async function createHistoricalSourceFixture(home: string): Promise<{
  source: string;
  version: string;
}> {
  const source = await realpath(await copySourceFixture(home));
  const packagePath = join(source, "package.json");
  const skillPath = join(source, "skills", "cc", "SKILL.md");
  const retiredPath = join(source, "rules", "retired-legacy.md");
  const [currentPackage, currentSkill] = await Promise.all([
    readFile(packagePath, "utf8"),
    readFile(skillPath, "utf8"),
  ]);
  const legacyVersion = "0.0.0-legacy-fixture";
  const legacyPackage = JSON.parse(currentPackage) as Record<string, unknown>;
  legacyPackage.version = legacyVersion;
  await Promise.all([
    writeFile(packagePath, `${JSON.stringify(legacyPackage, null, 2)}\n`),
    writeFile(skillPath, "legacy cc skill bytes\n"),
    writeFile(retiredPath, "historical retired rule bytes\n"),
  ]);
  await gitBytes(source, ["init"]);
  await gitBytes(source, ["config", "user.name", "cc-settings tests"]);
  await gitBytes(source, ["config", "user.email", "tests@invalid.example"]);
  await gitBytes(source, ["add", "."]);
  await gitBytes(source, ["commit", "-m", "legacy fixture"]);
  await Promise.all([
    writeFile(packagePath, currentPackage),
    writeFile(skillPath, currentSkill),
    rm(retiredPath),
  ]);
  await mkdir(join(source, "node_modules"));
  return { source, version: legacyVersion };
}

export async function runRemoteBootstrap(
  home: string,
  origin = "https://github.com/darkroomengineering/cc-settings.git",
  history: "official" | "ahead" | "diverged" = "official",
): Promise<InstallResult> {
  const bin = join(home, "bootstrap-bin");
  const log = join(home, "bootstrap-bun.log");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "git"),
    `#!/usr/bin/env bash
case " $* " in
  *" clone "*)
    destination="\${!#}"
    cp "$BOOTSTRAP_SOURCE" "$destination/setup.sh"
    mkdir -p "$destination/src"
    : > "$destination/src/setup.ts"
    : > "$destination/package.json"
    mkdir -p "$destination/.git/refs/heads"
    printf '[remote "origin"]\\n  url = %s\\n' "$FAKE_ORIGIN" > "$destination/.git/config"
    printf 'ref: refs/heads/main\\n' > "$destination/.git/HEAD"
    printf '${"1".repeat(40)}\\n' > "$destination/.git/refs/heads/main"
    printf fixture > "$destination/.git/index"
    ;;
  *" config --file "*" remote.origin.url "*) printf '%s\\n' "$FAKE_ORIGIN" ;;
  *" merge-base --is-ancestor "*)
    [ "$FAKE_HISTORY" = "official" ]
    ;;
  *" rev-parse HEAD "*) printf '${"1".repeat(40)}\\n' ;;
  *" read-tree "*|*" update-index --refresh "*|*" diff-files --quiet "*|*" ls-files --others "*|*" diff-index --cached "*|*" checkout -B main "*|*" merge --ff-only "*) ;;
  *) printf 'unexpected git call: %s\\n' "$*" >&2; exit 2 ;;
esac
`,
  );
  await writeFile(
    join(bin, "bun"),
    '#!/bin/sh\nif [ "$1" = "install" ]; then exit 0; fi\nprintf \'%s\\n\' "$*" > "$BOOTSTRAP_LOG"\n',
  );
  await Promise.all([chmod(join(bin, "git"), 0o755), chmod(join(bin, "bun"), 0o755)]);
  const proc = Bun.spawn(["bash", "-c", 'bash <(cat "$BOOTSTRAP_SOURCE") --light'], {
    env: {
      ...process.env,
      ...GIT_ISOLATION_ENV,
      HOME: home,
      USERPROFILE: home,
      PATH: prependTestPath(bin),
      BOOTSTRAP_SOURCE: gitBashPath(join(REPO, "setup.sh")),
      BOOTSTRAP_LOG: gitBashPath(log),
      FAKE_ORIGIN: origin,
      FAKE_HISTORY: history,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}
