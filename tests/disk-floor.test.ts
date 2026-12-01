import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { recordCowRepo } from "../src/hooks/worktree-cow.ts";
import { pruneToFloor } from "../src/scripts/disk-floor.ts";

let fixture: string;
let root: string;
let spare: string;
let marker: string;
let removed: string[];
let stderr: Mock<typeof process.stderr.write>;

async function git(...args: string[]): Promise<void> {
  await Bun.$`git -C ${root} ${args}`.quiet();
}

async function cargoTarget(checkout: string, crate = ""): Promise<string> {
  const project = join(checkout, crate);
  const target = join(project, "target");
  await mkdir(join(target, "debug", "incremental"), { recursive: true });
  await writeFile(join(project, "Cargo.toml"), "");
  await writeFile(join(target, "CACHEDIR.TAG"), "");
  return target;
}

function prune(freeBytes: () => number, busy: (path: string) => boolean = () => false) {
  return pruneToFloor({
    repoRoots: [root],
    floorBytes: 80,
    freeBytes,
    busy,
    rm: async (path, options) => {
      await rm(path, options);
      removed.push(path);
    },
  });
}

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("disk floor", () => {
  beforeEach(async () => {
    stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    fixture = await realpath(await mkdtemp(join(tmpdir(), "cc-disk-floor-")));
    root = join(fixture, "repo");
    spare = join(root, ".claude", "worktrees", ".git-cow", basename(root));
    marker = join(dirname(spare), ".repo.warmed");
    removed = [];
    await mkdir(root);
    await git("init");
    await git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "test",
    );
    await git("worktree", "add", "--detach", spare);
    await writeFile(join(dirname(spare), ".repo.lock"), "");
    await writeFile(marker, "");
  });

  afterEach(async () => {
    stderr.mockRestore();
    await rm(fixture, { recursive: true, force: true });
  });

  test("at or above the floor, keeps all build output", async () => {
    const target = await cargoTarget(spare);
    await prune(() => 81);
    await prune(() => 80);
    expect(removed).toEqual([]);
    expect(existsSync(target)).toBe(true);
  });

  test("clears incremental output and stops when it recovers enough space", async () => {
    const target = await cargoTarget(spare);
    const incremental = join(target, "debug", "incremental");
    await prune(() => (removed.length === 0 ? 60 : 80));
    expect(removed).toEqual([incremental]);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(target)).toBe(true);
  });

  test("clears all incremental output before dropping the largest target and its warm marker", async () => {
    const small = await cargoTarget(spare, "small");
    const large = await cargoTarget(spare, "large");
    await writeFile(join(large, "artifact"), Buffer.alloc(256 * 1024, 1));
    await prune(() => (removed.includes(large) ? 80 : 60));
    expect(new Set(removed.slice(0, 2))).toEqual(
      new Set([join(small, "debug", "incremental"), join(large, "debug", "incremental")]),
    );
    expect(removed.slice(2)).toEqual([large, marker]);
    expect(existsSync(small)).toBe(true);
    expect(existsSync(large)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("skips a busy spare", async () => {
    await cargoTarget(spare);
    await prune(
      () => 60,
      (path) => path === spare,
    );
    expect(removed).toEqual([]);
  });

  test("skips a spare while git-cow holds its lock", async () => {
    const { dlopen } = await import("bun:ffi");
    const target = await cargoTarget(spare);
    const lock = await open(join(dirname(spare), ".repo.lock"), "r");
    const libc = dlopen(
      process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
      {
        flock: { args: ["i32", "i32"], returns: "i32" },
      },
    );
    try {
      expect(libc.symbols.flock(lock.fd, 2 | 4)).toBe(0);
      await prune(() => 60);
      expect(removed).toEqual([]);
      expect(existsSync(target)).toBe(true);
    } finally {
      libc.close();
      await lock.close();
    }
  });

  test("prunes a configured spare and preserves the main checkout and other worktrees", async () => {
    const mainTarget = await cargoTarget(root);
    const live = join(root, ".claude", "worktrees", "live");
    await git("worktree", "add", "--detach", live);
    const liveTarget = await cargoTarget(live);
    await git("config", "cow.base", root);
    await writeFile(join(fixture, ".repo.lock"), "");
    await prune(() => 60);
    await git("config", "cow.base", live);
    await prune(() => 60);
    expect(removed).toEqual([]);

    const configured = join(fixture, "repo-build-cache");
    await git("worktree", "move", spare, configured);
    await git("config", "cow.base", "../{repo}-build-cache");
    const target = await cargoTarget(configured);
    const configuredMarker = join(fixture, ".repo-build-cache.warmed");
    await writeFile(join(fixture, ".repo-build-cache.lock"), "");
    await writeFile(configuredMarker, "");
    await prune(() => 60);
    expect(removed).toEqual([join(target, "debug", "incremental"), target, configuredMarker]);
    expect(existsSync(mainTarget)).toBe(true);
    expect(existsSync(liveTarget)).toBe(true);
  });

  test("skips a spare containing another registered worktree", async () => {
    const target = await cargoTarget(spare);
    const live = join(target, "live");
    await git("worktree", "add", "--detach", live);
    await prune(() => 60);
    expect(removed).toEqual([]);
    expect(existsSync(live)).toBe(true);
  });

  test("keeps a cache directory containing another repository's checkout", async () => {
    const target = await cargoTarget(spare);
    const nested = join(target, "debug", "incremental", "nested");
    await mkdir(nested);
    await Bun.$`git -C ${nested} init`.quiet();
    await prune(() => 60);
    expect(removed).toEqual([]);
    expect(existsSync(join(nested, ".git"))).toBe(true);
  });

  test("does not traverse node_modules or go deeper than four levels", async () => {
    const targets = await Promise.all([
      cargoTarget(spare, "node_modules/pkg"),
      cargoTarget(spare, "a/b/c/d"),
    ]);
    await prune(() => 60);
    expect(removed).toEqual([]);
    expect(targets.every(existsSync)).toBe(true);
  });

  test("registers canonical roots once and retains concurrent additions", async () => {
    const registry = join(fixture, "git-cow-repos.json");
    await Promise.all([
      recordCowRepo(root, registry),
      recordCowRepo(join(root, ".claude", ".."), registry),
      recordCowRepo(spare, registry),
    ]);
    const registered: unknown = JSON.parse(await readFile(registry, "utf8"));
    expect(registered).toEqual(expect.arrayContaining([root, spare]));
    expect(registered).toHaveLength(2);
  });

  test("the CLI bypasses a fresh stamp when space falls below half the floor", async () => {
    const target = await cargoTarget(spare);
    await writeFile(join(fixture, "git-cow-repos.json"), JSON.stringify([root]));
    await writeFile(join(fixture, "disk-floor.stamp"), "");
    const bin = join(fixture, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { bavail, bsize } = await statfs(fixture);
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../src/scripts/disk-floor.ts")],
      {
        env: {
          ...process.env,
          HOME: fixture,
          CC_SETTINGS_HOME: fixture,
          DISK_FLOOR_GB: String(2 * (Math.ceil((bavail * bsize) / 1024 ** 3) + 1)),
          PATH: [bin, process.env.PATH].join(delimiter),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      proc.stdout.text(),
      proc.stderr.text(),
      proc.exited,
    ]);
    expect(exit, stderr).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain(`removed ${JSON.stringify(target)}`);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});
