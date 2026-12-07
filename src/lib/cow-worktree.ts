import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
const ARG_BYTES = 64 * 1024;

async function run(argv: string[], input?: string): Promise<{ exit: number; output: string }> {
  const proc = Bun.spawn(argv, {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [bytes, exit] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  return { exit, output: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
}

async function git(cwd: string, args: string[], input?: string): Promise<string> {
  const result = await run(["git", "-C", cwd, ...args], input);
  if (result.exit !== 0) throw new Error(`git ${args[0]} exited ${result.exit}`);
  return result.output;
}

function paths(output: string): string[] {
  return output.split("\0").slice(0, -1);
}

async function entry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
}

async function localFile(path: string): Promise<boolean> {
  return (await entry(path))?.isFile() === true && (await realpath(path)) === path;
}

type Clone = (sources: string[], destination: string, recursive: boolean) => Promise<void>;

// clonefile(2) clones a whole directory tree in one call: about 1.5 s for a
// 27k-file node_modules, where cp -c -R clones file by file in about 10 s.
async function cloneTree(source: string, destination: string): Promise<boolean> {
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      clonefile: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    const cstr = (s: string) => ptr(Buffer.from(`${s}\0`));
    const ok = lib.symbols.clonefile(cstr(source), cstr(destination), 0) === 0;
    lib.close();
    return ok;
  } catch {
    return false;
  }
}

const clone: Clone = async (sources, destination, recursive) => {
  const [only] = sources;
  if (process.platform === "darwin" && recursive && sources.length === 1 && only) {
    if (await cloneTree(only, destination)) return;
    await rm(destination, { recursive: true, force: true });
  }
  const flags = process.platform === "darwin" ? ["-c"] : ["--reflink=always"];
  const result = await run([
    "cp",
    ...flags,
    "-P",
    ...(recursive ? ["-R"] : []),
    "--",
    ...sources,
    destination,
  ]);
  if (result.exit !== 0) throw new Error(`cp exited ${result.exit} cloning into ${destination}`);
};

async function cloneTracked(root: string, path: string, candidates: string[], copy: Clone) {
  const groups = new Map<string, string[]>();
  for (const rel of candidates) {
    const dir = dirname(rel);
    const group = groups.get(dir) ?? [];
    group.push(join(root, rel));
    groups.set(dir, group);
  }

  for (const [dir, sources] of groups) {
    const destination = join(path, dir);
    await mkdir(destination, { recursive: true });
    let batch: string[] = [];
    let size = 0;
    for (const source of sources) {
      const bytes = Buffer.byteLength(source) + 1;
      if (size + bytes > ARG_BYTES && batch.length) {
        await copy(batch, destination, false);
        batch = [];
        size = 0;
      }
      batch.push(source);
      size += bytes;
    }
    await copy(batch, destination, false);
  }
}

async function matchingLock(source: string, destination: string): Promise<string | undefined> {
  let matched: string | undefined;
  for (const lock of LOCKFILES) {
    const from = join(source, lock);
    const to = join(destination, lock);
    if (!(await entry(from)) && !(await entry(to))) continue;
    if (!(await localFile(from)) || !(await localFile(to))) return;
    if (!(await readFile(from)).equals(await readFile(to))) return;
    matched = from;
  }
  return matched;
}

async function probeClone(source: string, dir: string, copy: Clone) {
  // macOS cp -c silently falls back to copying bytes on unsupported filesystems.
  if (copy === clone)
    await copyFile(source, join(dir, basename(source)), constants.COPYFILE_FICLONE_FORCE);
  else await copy([source], dir, false);
}

async function cloneDependencies(
  root: string,
  path: string,
  lockPaths: string[],
  copy: Clone,
  probed: boolean,
) {
  for (const dir of new Set(lockPaths.map(dirname))) {
    const source = join(root, dir);
    const destination = join(path, dir);
    const modules = join(source, "node_modules");
    const to = join(destination, "node_modules");
    if (!(await entry(modules))?.isDirectory() || (await realpath(modules)) !== modules) continue;
    if (await entry(to)) continue;
    const lock = await matchingLock(source, destination);
    if (!lock) continue;
    if (!probed) {
      const scratch = await mkdtemp(join(destination, ".cow-probe-"));
      try {
        await probeClone(lock, scratch, copy);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      probed = true;
    }
    await copy([modules], to, true);
    if (!(await matchingLock(source, destination))) {
      throw new Error(`lockfiles changed while cloning ${modules}`);
    }
  }
}

export async function createCowWorktree(
  root: string,
  path: string,
  target: string[],
  copy: Clone = clone,
  onRegistered?: () => Promise<void>,
): Promise<void> {
  const add = async (args: string[]) => {
    const output = await git(root, ["worktree", "add", "--no-checkout", ...args]);
    await onRegistered?.();
    if (output) process.stderr.write(output);
  };
  const postCheckout = async (commit: string) => {
    const hook = await run([
      "git",
      "-C",
      path,
      "hook",
      "run",
      "--ignore-missing",
      "post-checkout",
      "--",
      "0".repeat(commit.length),
      commit,
      "1",
    ]);
    if (hook.output) process.stderr.write(hook.output);
    return hook.exit;
  };
  const addAndCheckout = async (args: string[]) => {
    await add(args);
    // Match worktree add's checkout after the caller marks the registration.
    const output = await git(path, ["reset", "--hard", "--no-recurse-submodules"]);
    if (output) process.stderr.write(output);
    const hookExit = await postCheckout((await git(path, ["rev-parse", "HEAD"])).trim());
    if (hookExit !== 0) throw new Error(`post-checkout exited ${hookExit}`);
  };
  if (process.platform !== "darwin" && process.platform !== "linux") {
    await addAndCheckout(target);
    return;
  }
  const sparse = await run(["git", "-C", root, "config", "--bool", "--get", "core.sparseCheckout"]);
  if (sparse.output.trim() === "true") {
    await addAndCheckout(target);
    return;
  }

  await add(target);
  let commit: string;
  try {
    root = await realpath(root);
    path = await realpath(path);
    commit = (await git(path, ["rev-parse", "HEAD"])).trim();
    const [changed, dirty, tree] = await Promise.all([
      git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD", commit, "--"]),
      git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no"]),
      git(path, ["ls-tree", "-r", "-z", commit]),
    ]);
    const excluded = new Set([...paths(changed), ...paths(dirty).map((record) => record.slice(3))]);
    const lockPaths: string[] = [];
    const files: string[] = [];
    const candidates: string[] = [];
    // Let Git validate every index path before creating any directories.
    await git(path, ["read-tree", commit]);
    for (const record of paths(tree)) {
      const rel = record.slice(record.indexOf("\t") + 1);
      files.push(rel);
      if (!record.startsWith("100644 ") && !record.startsWith("100755 ")) continue;
      if (LOCKFILES.includes(basename(rel))) lockPaths.push(rel);
      if (!excluded.has(rel) && (await localFile(join(root, rel)))) candidates.push(rel);
    }

    const probe = candidates[0];
    if (probe) {
      const dir = dirname(join(path, probe));
      await mkdir(dir, { recursive: true });
      await probeClone(join(root, probe), dir, copy);
      await cloneTracked(root, path, candidates.slice(1), copy);
    }

    // A fresh index has no stat cache. Refresh makes Git check cloned content;
    // checkout-index then writes only missing or mismatched files.
    const refreshed = await run(["git", "-C", path, "update-index", "-q", "--refresh"]);
    if (refreshed.exit > 1) throw new Error(`git update-index exited ${refreshed.exit}`);
    const cloned = new Set(candidates);
    const differing = paths(await git(path, ["diff-files", "--name-only", "-z"]));
    const checkout = new Set([...files.filter((rel) => !cloned.has(rel)), ...differing]);
    if (checkout.size) {
      await git(
        path,
        ["checkout-index", "--force", "-z", "--stdin"],
        `${[...checkout].join("\0")}\0`,
      );
    }
    await cloneDependencies(root, path, lockPaths, copy, probe !== undefined);
  } catch (error) {
    process.stderr.write(`[worktree-cow] ${String(error)}; retrying with git worktree add\n`);
    await git(root, ["worktree", "remove", "--force", path]);
    // The no-checkout add already created the branch. Reuse it on retry.
    const [flag, branch] = target;
    await addAndCheckout(flag === "-b" && branch ? [path, branch] : target);
    return;
  }

  const hookExit = await postCheckout(commit);
  if (hookExit !== 0) process.stderr.write(`[worktree-cow] post-checkout exited ${hookExit}\n`);
}
