import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { constants, existsSync } from "node:fs";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createCowWorktree } from "../src/lib/cow-worktree.ts";

const canClone = process.platform === "darwin" || process.platform === "linux";

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await Bun.$`git -C ${cwd} ${args}`.quiet()).text().trim();
}

async function fixtureCopy(sources: string[], destination: string, recursive: boolean) {
  if (recursive) {
    for (const source of sources)
      await cp(source, destination, { recursive, verbatimSymlinks: true });
    return;
  }
  for (const source of sources) await copyFile(source, join(destination, basename(source)));
}

describe.skipIf(!canClone)("copy-on-write checkout", () => {
  let temp: string;
  let root: string;
  let path: string;

  async function commit() {
    await git(root, "add", ".");
    await git(
      root,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "fixture",
    );
  }

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "cow-worktree-")));
    root = join(temp, "repo");
    path = join(temp, "checkout");
    await mkdir(root);
    await git(root, "init", "-q", "--template=");
    await writeFile(join(root, ".gitignore"), "node_modules/\n");
    await writeFile(join(root, "tracked.txt"), "commit\n");
    await writeFile(join(root, "bun.lock"), "root lock\n");
    await mkdir(join(root, "packages", "app"), { recursive: true });
    await writeFile(join(root, "packages", "app", "yarn.lock"), "workspace lock\n");
    await commit();
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  async function seedDeps(dir: string) {
    const modules = join(root, dir, "node_modules");
    await mkdir(modules);
    await writeFile(join(modules, "dep.js"), "cached\n");
  }

  test("creates a clean checkout using the host cloner when the filesystem supports it", async () => {
    await seedDeps(".");
    await seedDeps("packages/app");
    const supported = await copyFile(
      join(root, "tracked.txt"),
      join(temp, "probe"),
      constants.COPYFILE_FICLONE_FORCE,
    ).then(
      () => true,
      () => false,
    );
    await createCowWorktree(root, path, ["--detach", path, "HEAD"]);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("commit\n");
    expect(await git(path, "status", "--short")).toBe("");
    for (const dir of [".", "packages/app"]) {
      const dep = join(path, dir, "node_modules", "dep.js");
      expect(existsSync(dep)).toBe(supported);
      if (supported) expect(await readFile(dep, "utf8")).toBe("cached\n");
    }
  });

  test("replaces content cloned after the source changes and skips a dirty source", async () => {
    await writeFile(join(root, "dirty.txt"), "original\n");
    await commit();
    await writeFile(join(root, "dirty.txt"), "dirty\n");
    const copied: string[] = [];
    let cleanInode: number | undefined;
    await createCowWorktree(
      root,
      path,
      ["--detach", path, "HEAD"],
      async (sources, destination, recursive) => {
        copied.push(...sources);
        if (sources.includes(join(root, "tracked.txt"))) {
          await writeFile(join(root, "tracked.txt"), "wrong!\n");
        }
        await fixtureCopy(sources, destination, recursive);
        if (sources.includes(join(root, ".gitignore"))) {
          cleanInode = (await lstat(join(destination, ".gitignore"))).ino;
        }
      },
    );
    expect(copied).toContain(join(root, "tracked.txt"));
    expect(copied).not.toContain(join(root, "dirty.txt"));
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("commit\n");
    expect(await readFile(join(path, "dirty.txt"), "utf8")).toBe("original\n");
    expect(cleanInode).toBe((await lstat(join(path, ".gitignore"))).ino);
    expect(await git(path, "status", "--short")).toBe("");
  });

  test("retries a failed batch with a plain checkout on the requested branch", async () => {
    const missing = join(temp, "missing");
    await git(root, "worktree", "add", "--detach", missing, "HEAD");
    await rm(missing, { recursive: true });
    let attempts = 0;
    await createCowWorktree(root, path, ["-b", "worktree-retry", path, "HEAD"], async (...args) => {
      attempts++;
      await fixtureCopy(...args);
      if (attempts === 2) throw new Error("injected clone failure");
    });
    expect(attempts).toBe(2);
    expect(await git(path, "branch", "--show-current")).toBe("worktree-retry");
    expect(await git(path, "status", "--short")).toBe("");
    const registered = await git(root, "worktree", "list", "--porcelain");
    expect(registered).toContain(`worktree ${missing}\n`);
    expect(registered.match(/^worktree /gm)).toHaveLength(3);
  });

  test("clones matching workspace dependencies and skips a root with any lockfile mismatch", async () => {
    await seedDeps(".");
    await seedDeps("packages/app");
    await writeFile(join(root, "package-lock.json"), "different root lock\n");
    await createCowWorktree(root, path, ["--detach", path, "HEAD"], fixtureCopy);
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(await readFile(join(path, "packages", "app", "node_modules", "dep.js"), "utf8")).toBe(
      "cached\n",
    );
  });

  test("lets Git write tracked symlinks and skips a linked dependency directory", async () => {
    const outside = join(temp, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "dep.js"), "outside\n");
    await symlink("tracked.txt", join(root, "tracked-link"));
    await commit();
    await symlink(outside, join(root, "node_modules"));
    const copied: string[] = [];
    await createCowWorktree(root, path, ["--detach", path, "HEAD"], async (...args) => {
      copied.push(...args[0]);
      await fixtureCopy(...args);
    });
    expect(copied).not.toContain(join(root, "tracked-link"));
    expect(copied).not.toContain(join(root, "node_modules"));
    expect((await lstat(join(path, "tracked-link"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "tracked-link"))).toBe("tracked.txt");
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(await git(path, "status", "--short")).toBe("");
  });
});
