#!/usr/bin/env bun

import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { intEnv } from "../lib/hook-config.ts";
import { acquireInstallLock, InstallLockError } from "../lib/install-lock.ts";
import { atomicWriteString, readJsonOrNull } from "../lib/json-io.ts";
import { claudePath } from "../lib/platform.ts";

const HOUR_MS = 60 * 60 * 1000;
const GIB = 1024 ** 3;

interface PruneOptions {
  repoRoots: readonly string[];
  floorBytes: number;
  freeBytes: () => number | Promise<number>;
  busy: (path: string) => boolean | Promise<boolean>;
  rm: (path: string, options: { recursive: boolean }) => Promise<void>;
}

interface Spare {
  root: string;
  path: string;
  configuredPath: string;
  lock: string;
  marker: string;
}

function missing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

async function isFile(path: string): Promise<boolean> {
  return (
    (
      await lstat(path).catch((err: unknown) => {
        if (!missing(err)) throw err;
      })
    )?.isFile() ?? false
  );
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function findSpare(root: string): Promise<Spare | undefined> {
  if (!isAbsolute(root)) return;
  const config = await Bun.$`git -C ${root} config --get cow.base`.quiet().nothrow();
  if (config.exitCode > 1) return;
  const name = basename(root);
  const value = config
    .text()
    .trim()
    .replaceAll("{repo}", () => name);
  const configuredPath = value.startsWith("~/")
    ? join(homedir(), value.slice(2))
    : resolve(root, value || join(".claude", "worktrees", ".git-cow", name));
  const path = await realpath(configuredPath).catch((err: unknown) => {
    if (!missing(err)) throw err;
  });
  if (!path) return;

  const sidecar = join(dirname(configuredPath), `.${basename(configuredPath)}`);
  return { root, path, configuredPath, lock: `${sidecar}.lock`, marker: `${sidecar}.warmed` };
}

async function isSpare({ root, path }: Spare): Promise<boolean> {
  const list = await Bun.$`git -C ${root} worktree list --porcelain -z`.quiet().nothrow();
  if (list.exitCode !== 0) return false;
  const entries = await Promise.all(
    list
      .text()
      .split("\0\0")
      .filter(Boolean)
      .map(async (record) => {
        const [entry, ...fields] = record.split("\0");
        const worktree = entry?.slice("worktree ".length);
        if (!entry?.startsWith("worktree ") || !worktree || !isAbsolute(worktree)) return;
        return {
          path: await realpath(worktree).catch(() => worktree),
          detached: fields.includes("detached"),
        };
      }),
  );
  if (entries.some((entry) => !entry)) return false;
  const index = entries.findIndex((entry) => entry?.path === path && entry.detached);
  return (
    index > 0 &&
    !entries.some(
      (entry, i) =>
        entry &&
        i !== index &&
        (contains(path, entry.path) || (i > 0 && contains(entry.path, path))),
    )
  );
}

const FLOCK_EXCLUSIVE_NONBLOCKING = 2 | 4;
const flockLibrary =
  process.platform === "darwin"
    ? "/usr/lib/libSystem.B.dylib"
    : process.platform === "linux"
      ? "libc.so.6"
      : undefined;

async function withSpareLock(spare: Spare, work: () => Promise<void>): Promise<void> {
  if (!flockLibrary || !(await isFile(spare.lock))) return;
  const lock = await open(spare.lock, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (err: unknown) => {
      if (!missing(err)) throw err;
    },
  );
  if (!lock) return;
  try {
    // git-cow's Rust File::lock uses flock on macOS and Linux. Warming can use
    // the spare without its path appearing in argv.
    const { dlopen } = await import("bun:ffi");
    const libc = dlopen(flockLibrary, { flock: { args: ["i32", "i32"], returns: "i32" } });
    let acquired: boolean;
    try {
      acquired = libc.symbols.flock(lock.fd, FLOCK_EXCLUSIVE_NONBLOCKING) === 0;
    } finally {
      libc.close();
    }
    if (!acquired) return;
    if (await isSpare(spare)) await work();
  } finally {
    await lock.close();
  }
}

async function safeToRemoveTree(path: string): Promise<boolean> {
  const canonical = await realpath(path).catch((err: unknown) => {
    if (!missing(err)) throw err;
  });
  if (canonical !== path) return false;
  // A nested checkout may belong to another repository's worktree list.
  const nested = await Bun.$`find ${path} -name .git -print -quit`.quiet().nothrow();
  return nested.exitCode === 0 && nested.stdout.length === 0;
}

async function* cargoTargets(dir: string, depth = 0): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  if (depth > 0 && entries.some((entry) => entry.name === ".git")) return;
  if (
    depth > 0 &&
    entries.some((entry) => entry.name === "CACHEDIR.TAG" && entry.isFile()) &&
    (await isFile(join(dirname(dir), "Cargo.toml")))
  ) {
    yield dir;
    return;
  }
  if (depth === 4) return;
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") {
      yield* cargoTargets(join(dir, entry.name), depth + 1);
    }
  }
}

function log(message: string): void {
  process.stderr.write(`[disk-floor] ${message}\n`);
}

export async function pruneToFloor(opts: PruneOptions): Promise<void> {
  if (opts.floorBytes <= 0 || (await opts.freeBytes()) >= opts.floorBytes) return;

  async function remove(path: string, recursive: boolean): Promise<void> {
    await opts.rm(path, { recursive });
    log(`removed ${JSON.stringify(path)}`);
  }

  async function busy(spare: Spare): Promise<boolean> {
    return (
      (await opts.busy(spare.path)) ||
      (spare.configuredPath !== spare.path && (await opts.busy(spare.configuredPath)))
    );
  }

  const seen = new Set<string>();
  const targets: { path: string; spare: Spare }[] = [];
  for (const root of opts.repoRoots) {
    const spare = await findSpare(root);
    if (!spare || seen.has(spare.path) || (await busy(spare))) continue;
    let floorReached = false;
    await withSpareLock(spare, async () => {
      seen.add(spare.path);
      for await (const path of cargoTargets(spare.path)) {
        for (const profile of await readdir(path, { withFileTypes: true })) {
          if (!profile.isDirectory()) continue;
          const incremental = join(path, profile.name, "incremental");
          const entry = await lstat(incremental).catch((err: unknown) => {
            if (!missing(err)) throw err;
          });
          if (entry?.isDirectory() && (await safeToRemoveTree(incremental))) {
            if (await busy(spare)) return;
            await remove(incremental, true);
          }
        }
        floorReached = (await opts.freeBytes()) >= opts.floorBytes;
        if (floorReached) return;
        targets.push({ path, spare });
      }
    });
    if (floorReached) return;
  }

  const sizes = [];
  for (const target of targets) {
    const size = await Bun.$`du -sk ${target.path}`.quiet().nothrow();
    if (size.exitCode !== 0) log(`could not size ${JSON.stringify(target.path)}`);
    sizes.push({ ...target, blocks: Number.parseInt(size.text(), 10) || 0 });
  }
  sizes.sort((a, b) => b.blocks - a.blocks);
  for (const { path, spare } of sizes) {
    await withSpareLock(spare, async () => {
      if (
        !(await isFile(join(path, "CACHEDIR.TAG"))) ||
        !(await isFile(join(dirname(path), "Cargo.toml"))) ||
        !(await safeToRemoveTree(path)) ||
        (await busy(spare))
      )
        return;
      await remove(path, true);
      if (await isFile(spare.marker)) await remove(spare.marker, false);
    });
    if ((await opts.freeBytes()) >= opts.floorBytes) return;
  }
}

async function freeBytes(): Promise<number> {
  const { bavail, bsize } = await statfs(homedir());
  return bavail * bsize;
}

async function processBusy(path: string): Promise<boolean> {
  const literal = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const result = await Bun.$`pgrep -f -- ${literal}`.quiet().nothrow();
  if (result.exitCode > 1) throw new Error(`pgrep: ${result.stderr.toString().trim()}`);
  return result.exitCode === 0;
}

async function main(): Promise<void> {
  const floorBytes = intEnv("DISK_FLOOR_GB", 80) * GIB;
  if (!flockLibrary || floorBytes <= 0 || (await freeBytes()) >= floorBytes) return;
  const registry = await readJsonOrNull(claudePath("git-cow-repos.json"));
  if (registry === null) return;
  if (!Array.isArray(registry) || !registry.every((path) => typeof path === "string")) {
    throw new Error("git-cow-repos.json must contain an array of paths");
  }
  const stamp = claudePath("disk-floor.stamp");
  const release = await acquireInstallLock(`${stamp}.lock`).catch((err: unknown) => {
    if (!(err instanceof InstallLockError)) throw err;
  });
  if (!release) return;
  try {
    const available = await freeBytes();
    if (available >= floorBytes) return;
    if (available >= floorBytes / 2) {
      const lastRun = await stat(stamp).catch((err: unknown) => {
        if (!missing(err)) throw err;
      });
      if (lastRun && Date.now() - lastRun.mtimeMs < HOUR_MS) return;
    }
    await atomicWriteString(stamp, "");
    await pruneToFloor({
      repoRoots: registry,
      floorBytes,
      freeBytes,
      busy: processBusy,
      rm: (path, options) => rm(path, { ...options, force: true }),
    });
  } finally {
    await release();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
