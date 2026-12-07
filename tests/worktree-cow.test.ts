// worktree-cow.ts: the WorktreeCreate/WorktreeRemove hooks, run as Claude Code runs
// them (JSON on stdin, worktree path as the only stdout line), against temp git
// repos, plus the installer's hook wiring.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { withWorktreeHooks } from "../src/lib/claude-install-settings.ts";
import { composeSettings } from "../src/lib/compose-settings.ts";

const REPO = resolve(import.meta.dir, "..");
const HOOK = join(REPO, "src", "hooks", "worktree-cow.ts");
const posix = process.platform !== "win32";
// Each test spawns several git and bun processes; the 5 s default is too tight under a loaded suite.
setDefaultTimeout(30_000);

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

function basePath(): string {
  const git = Bun.which("git");
  if (!git) throw new Error("git not on PATH");
  return [...new Set([dirname(git), dirname(process.execPath), "/usr/bin", "/bin"])].join(
    delimiter,
  );
}

let tmp: string;
let home: string;
let repo: string;
function env(): Record<string, string> {
  return { ...GIT_ENV, HOME: home, PATH: basePath(), NO_COLOR: "1" };
}

async function sh(cwd: string, ...argv: string[]): Promise<string> {
  const proc = Bun.spawn(argv, { cwd, env: env(), stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exit !== 0) throw new Error(`${argv.join(" ")} failed: ${err}`);
  return out.trim();
}

async function created(name: string): Promise<string> {
  const r = await hook("create", createPayload(name));
  expect(r.exit, r.stderr).toBe(0);
  expect(r.stdout.trim(), r.stderr).not.toBe("");
  return r.stdout.trim();
}

interface HookResult {
  exit: number;
  stdout: string;
  stderr: string;
}

async function hook(
  mode: "create" | "remove",
  payload: unknown,
  hookEnv = env(),
): Promise<HookResult> {
  const proc = Bun.spawn([process.execPath, HOOK, mode], {
    cwd: tmp,
    env: hookEnv,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(typeof payload === "string" ? payload : JSON.stringify(payload));
  proc.stdin.end();
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exit, stdout, stderr };
}

const createPayload = (name: string, cwd = repo) => ({
  hook_event_name: "WorktreeCreate",
  name,
  cwd,
  session_id: "s",
});

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "worktree-cow-")));
  home = join(tmp, "home");
  repo = join(tmp, "repo");
  await mkdir(home, { recursive: true });
  if (!posix) return;
  await mkdir(repo, { recursive: true });
  await sh(repo, "git", "init", "-q", "-b", "main");
  await writeFile(join(repo, ".gitignore"), "node_modules/\n*.local\n");
  await writeFile(join(repo, "tracked.txt"), "one\n");
  await sh(repo, "git", "add", ".");
  await sh(repo, "git", "commit", "-qm", "init");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!posix)("worktree-cow create", () => {
  test("creates a worktree on branch worktree-<name>, path is the only stdout", async () => {
    const r = await hook("create", createPayload("plain1"));
    const path = join(repo, ".claude", "worktrees", "plain1");
    expect(r.exit, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${path}\n`);
    expect(await sh(path, "git", "branch", "--show-current")).toBe("worktree-plain1");
    expect(await readFile(join(repo, ".git", "info", "exclude"), "utf8")).toContain(
      "/.claude/worktrees/\n",
    );
    expect(await sh(repo, "git", "status", "--porcelain")).toBe("");
  });

  test("an existing worktree-<name> branch is checked out without -b", async () => {
    await sh(repo, "git", "branch", "worktree-again");
    const r = await hook("create", createPayload("again"));
    const path = join(repo, ".claude", "worktrees", "again");
    expect(r.exit, r.stderr).toBe(0);
    expect(await sh(path, "git", "branch", "--show-current")).toBe("worktree-again");
  });

  test("baseRef fresh starts from origin's default branch; head from local HEAD", async () => {
    const work = join(tmp, "work");
    await sh(tmp, "git", "clone", "-q", repo, work);
    await writeFile(join(work, "local.txt"), "local\n");
    await sh(work, "git", "add", ".");
    await sh(work, "git", "commit", "-qm", "local only");
    const remoteTip = await sh(work, "git", "rev-parse", "origin/main");
    const localTip = await sh(work, "git", "rev-parse", "HEAD");
    expect(remoteTip).not.toBe(localTip);

    const fresh = await hook("create", createPayload("fresh1", work));
    expect(fresh.exit, fresh.stderr).toBe(0);
    expect(await sh(fresh.stdout.trim(), "git", "rev-parse", "HEAD")).toBe(remoteTip);

    await mkdir(join(work, ".claude"), { recursive: true });
    await writeFile(
      join(work, ".claude", "settings.json"),
      JSON.stringify({ worktree: { baseRef: "head" } }),
    );
    const head = await hook("create", createPayload("head1", work));
    expect(head.exit, head.stderr).toBe(0);
    expect(await sh(head.stdout.trim(), "git", "rev-parse", "HEAD")).toBe(localTip);

    // settings.local.json wins over settings.json.
    await writeFile(
      join(work, ".claude", "settings.local.json"),
      JSON.stringify({ worktree: { baseRef: "fresh" } }),
    );
    const local = await hook("create", createPayload("local1", work));
    expect(await sh(local.stdout.trim(), "git", "rev-parse", "HEAD")).toBe(remoteTip);
  });

  test("an existing worktree at the path is reused", async () => {
    const first = await hook("create", createPayload("reuse"));
    expect(first.exit).toBe(0);
    const second = await hook("create", createPayload("reuse"));
    expect(second.exit, second.stderr).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(second.stderr).toContain("reusing");
  });

  const interruptions =
    process.platform === "darwin" || process.platform === "linux"
      ? ["read-tree", "ls-files", "reset"]
      : ["ls-files", "reset"];
  test.each(interruptions)("recreates a worktree interrupted at git %s", async (command) => {
    await writeFile(join(repo, ".worktreeinclude"), "settings.local\n");
    await writeFile(join(repo, "settings.local"), "included\n");
    if (command === "reset") await sh(repo, "git", "config", "core.sparseCheckout", "true");
    const bin = join(tmp, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      '#!/bin/sh\nif [ "$3" = "$INTERRUPT_GIT" ]; then kill -KILL "$PPID"; exit 1; fi\nexec "$REAL_GIT" "$@"\n',
      { mode: 0o755 },
    );
    const payload = createPayload("interrupted");
    const interrupted = await hook("create", payload, {
      ...env(),
      PATH: `${bin}${delimiter}${basePath()}`,
      REAL_GIT: await sh(repo, "which", "git"),
      INTERRUPT_GIT: command,
    });
    expect(interrupted.exit).not.toBe(0);
    expect(interrupted.stdout).toBe("");

    const path = join(repo, ".claude", "worktrees", "interrupted");
    const branchTip = await sh(path, "git", "rev-parse", "HEAD");
    const gitDir = await sh(path, "git", "rev-parse", "--absolute-git-dir");
    const marked = existsSync(join(gitDir, "cow-provisioning"));
    await writeFile(join(path, "partial.local"), "partial\n");
    await sh(repo, "git", "commit", "--allow-empty", "-qm", "advance main");
    const lock = join(repo, ".git", "worktree-create", "interrupted.lock");
    // Let the retry reclaim the killed hook's lock without waiting for it to age.
    await utimes(lock, 0, 0);
    const recovered = await hook("create", payload);
    expect(recovered.exit, recovered.stderr).toBe(0);
    expect(recovered.stdout).toBe(`${path}\n`);
    expect(existsSync(join(path, "partial.local"))).toBe(false);
    expect(marked).toBe(true);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("one\n");
    expect(await readFile(join(path, "settings.local"), "utf8")).toBe("included\n");
    expect(await sh(path, "git", "branch", "--show-current")).toBe("worktree-interrupted");
    expect(await sh(path, "git", "rev-parse", "HEAD")).toBe(branchTip);
    expect(existsSync(join(gitDir, "cow-provisioning"))).toBe(false);
  });

  test("concurrent creates return the same completed worktree", async () => {
    const payload = createPayload("concurrent");
    const results = await Promise.all([hook("create", payload), hook("create", payload)]);
    const path = join(repo, ".claude", "worktrees", "concurrent");
    for (const result of results) {
      expect(result.exit, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${path}\n`);
    }
    expect(results.filter((result) => result.stderr.includes("reusing"))).toHaveLength(1);
    expect(await sh(path, "git", "status", "--short")).toBe("");
  });

  test("invalid names are refused before anything is created", async () => {
    for (const name of ["../escape", ".hidden", "a/b", "a..b", "-rf", ""]) {
      const r = await hook("create", createPayload(name));
      expect(r.exit, name).not.toBe(0);
      expect(r.stdout, name).toBe("");
    }
    expect(existsSync(join(repo, ".claude"))).toBe(false);
    expect(existsSync(join(tmp, "escape"))).toBe(false);
    expect(await readFile(join(repo, ".git", "info", "exclude"), "utf8")).not.toContain(
      ".claude/worktrees",
    );
  });

  test("garbage or nameless input prints nothing and changes nothing", async () => {
    for (const payload of ["not json{{{", "{}", '{"name":42}']) {
      const r = await hook("create", payload);
      expect(r.exit).toBe(0);
      expect(r.stdout).toBe("");
    }
    expect(existsSync(join(repo, ".claude"))).toBe(false);
  });

  test("refuses a symlinked .claude or .claude/worktrees", async () => {
    const outside = join(tmp, "outside");
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(repo, ".claude"));
    const viaClaude = await hook("create", createPayload("link1"));
    expect(viaClaude.exit).toBe(1);
    expect(viaClaude.stdout).toBe("");
    await rm(join(repo, ".claude"));
    await mkdir(join(repo, ".claude"), { recursive: true });
    await symlink(outside, join(repo, ".claude", "worktrees"));
    const viaWorktrees = await hook("create", createPayload("link2"));
    expect(viaWorktrees.exit).toBe(1);
    expect(await readdir(outside)).toEqual([]);
  });

  test("refuses an occupied path that is not a worktree, leaving its files", async () => {
    const path = join(repo, ".claude", "worktrees", "busy");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "keep.txt"), "mine\n");
    const r = await hook("create", createPayload("busy"));
    expect(r.exit).toBe(1);
    expect(r.stdout).toBe("");
    expect(await readFile(join(path, "keep.txt"), "utf8")).toBe("mine\n");
  });

  test("fresh fetches origin first; a dangling origin/HEAD falls back to origin/main", async () => {
    const work = join(tmp, "work");
    await sh(tmp, "git", "clone", "-q", repo, work);
    await writeFile(join(repo, "later.txt"), "later\n");
    await sh(repo, "git", "add", ".");
    await sh(repo, "git", "commit", "-qm", "upstream moved");
    const upstreamTip = await sh(repo, "git", "rev-parse", "HEAD");
    expect(await sh(work, "git", "rev-parse", "origin/main")).not.toBe(upstreamTip);

    const fetched = await hook("create", createPayload("fetch1", work));
    expect(fetched.exit, fetched.stderr).toBe(0);
    expect(await sh(fetched.stdout.trim(), "git", "rev-parse", "HEAD")).toBe(upstreamTip);

    await sh(work, "git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
    const dangling = await hook("create", createPayload("fetch2", work));
    expect(dangling.exit, dangling.stderr).toBe(0);
    expect(await sh(dangling.stdout.trim(), "git", "rev-parse", "HEAD")).toBe(upstreamTip);
  });

  test("an unreachable origin is logged and the cached ref is used", async () => {
    const work = join(tmp, "work");
    await sh(tmp, "git", "clone", "-q", repo, work);
    const cached = await sh(work, "git", "rev-parse", "origin/main");
    await sh(work, "git", "remote", "set-url", "origin", join(tmp, "missing-remote"));
    const r = await hook("create", createPayload("offline", work));
    expect(r.exit, r.stderr).toBe(0);
    expect(r.stderr).toContain("using the cached ref");
    expect(await sh(r.stdout.trim(), "git", "rev-parse", "HEAD")).toBe(cached);
  });

  test(".worktreeinclude skips symlinked sources and links out of the worktree", async () => {
    const outside = join(tmp, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "outside\n");
    await writeFile(join(repo, ".worktreeinclude"), "*.local\n");
    await writeFile(join(repo, "real.local"), "real\n");
    await symlink(join(outside, "secret.txt"), join(repo, "linked.local"));
    // A tracked symlinked directory in the worktree must not carry a copy outside it.
    await symlink(outside, join(repo, "escape"));
    await sh(repo, "git", "add", "escape");
    await sh(repo, "git", "commit", "-qm", "tracked link");
    await rm(join(repo, "escape"));
    await mkdir(join(repo, "escape"), { recursive: true });
    await writeFile(join(repo, "escape", "copy.local"), "would leak\n");
    const r = await hook("create", createPayload("links"));
    expect(r.exit, r.stderr).toBe(0);
    const path = r.stdout.trim();
    expect(await readFile(join(path, "real.local"), "utf8")).toBe("real\n");
    expect(existsSync(join(path, "linked.local"))).toBe(false);
    expect(await readdir(outside)).toEqual(["secret.txt"]);
  });

  test(".worktreeinclude copies only gitignored matches the worktree lacks", async () => {
    await writeFile(join(repo, ".worktreeinclude"), "*.local\nloose.txt\n");
    await mkdir(join(repo, "config"), { recursive: true });
    await writeFile(join(repo, "app.local"), "secret\n");
    await writeFile(join(repo, "config", "db.local"), "db\n");
    await writeFile(join(repo, "loose.txt"), "untracked, not ignored\n");
    await mkdir(join(repo, "node_modules"), { recursive: true });
    await writeFile(join(repo, "node_modules", "dep.js"), "dep\n");
    const r = await hook("create", createPayload("inc"));
    expect(r.exit, r.stderr).toBe(0);
    const path = r.stdout.trim();
    expect(await readFile(join(path, "app.local"), "utf8")).toBe("secret\n");
    expect(await readFile(join(path, "config", "db.local"), "utf8")).toBe("db\n");
    expect(existsSync(join(path, "loose.txt"))).toBe(false);
    expect(existsSync(join(path, "node_modules"))).toBe(false);
  });
});

describe.skipIf(!posix)("worktree-cow remove", () => {
  const removePayload = (path: string) => ({
    hook_event_name: "WorktreeRemove",
    worktree_path: path,
    session_id: "s",
  });

  test("removes the worktree and safe-deletes its merged branch", async () => {
    const path = await created("gone");
    const r = await hook("remove", removePayload(path));
    expect(r.exit, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
    expect(existsSync(path)).toBe(false);
    expect(await sh(repo, "git", "branch", "--list", "worktree-gone")).toBe("");
  });

  test("an unmerged branch survives removal", async () => {
    const path = await created("work");
    await writeFile(join(path, "new.txt"), "x\n");
    await sh(path, "git", "add", ".");
    await sh(path, "git", "commit", "-qm", "unmerged");
    const r = await hook("remove", removePayload(path));
    expect(r.exit, r.stderr).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(await sh(repo, "git", "branch", "--list", "worktree-work")).toContain("worktree-work");
  });

  test("refuses the main checkout, a locked worktree, and a nested worktree", async () => {
    const locked = await created("locked");
    await sh(repo, "git", "worktree", "lock", locked);
    const nested = join(repo, ".claude", "worktrees", "extra", "repo");
    await sh(repo, "git", "worktree", "add", "-q", "--detach", nested);
    for (const path of [repo, locked, nested]) {
      const r = await hook("remove", removePayload(path));
      expect(r.exit, path).toBe(1);
      expect(existsSync(path), path).toBe(true);
    }
  });

  test("refuses a linked worktree outside .claude/worktrees/", async () => {
    const elsewhere = join(tmp, "elsewhere");
    await sh(repo, "git", "worktree", "add", "-q", "-b", "other", elsewhere);
    const nested = join(repo, ".claude", "worktrees", "deep", "wt");
    await sh(repo, "git", "worktree", "add", "-q", "-b", "deep", nested);
    for (const path of [elsewhere, nested]) {
      const r = await hook("remove", removePayload(path));
      expect(r.exit, path).toBe(1);
      expect(existsSync(path), path).toBe(true);
    }
  });

  test("a missing directory or garbage input is a no-op", async () => {
    expect((await hook("remove", removePayload(join(repo, "nope")))).exit).toBe(0);
    expect((await hook("remove", "not json{{{")).exit).toBe(0);
  });
});

describe("worktree hook wiring", () => {
  test("withWorktreeHooks drops only the two worktree events when wiring is disabled", async () => {
    const composed = await composeSettings(REPO);
    const hooks = composed.hooks as Record<string, unknown>;
    expect(Object.keys(hooks)).toContain("WorktreeCreate");
    expect(Object.keys(hooks)).toContain("WorktreeRemove");
    const stripped = withWorktreeHooks(composed, false).hooks as Record<string, unknown>;
    expect(Object.keys(stripped).sort()).toEqual(
      Object.keys(hooks)
        .filter((e) => e !== "WorktreeCreate" && e !== "WorktreeRemove")
        .sort(),
    );
    expect(composed.hooks).toBe(hooks);
    expect(withWorktreeHooks(composed, true)).toBe(composed);
  });

  test.skipIf(!posix)(
    "installSettings wires the worktree hooks on POSIX when the installed scripts are present",
    async () => {
      const install = async (): Promise<Record<string, unknown>> => {
        const script = join(tmp, "run-install.ts");
        await writeFile(
          script,
          `import { installSettings } from ${JSON.stringify(join(REPO, "src/lib/claude-install-settings.ts"))};
import { getEngine } from ${JSON.stringify(join(REPO, "src/lib/code-intel-engine.ts"))};
import { CLAUDE_DIR } from ${JSON.stringify(join(REPO, "src/lib/platform.ts"))};
await installSettings(${JSON.stringify(REPO)}, "0.0.0-test", false, "full", getEngine("native-ts", CLAUDE_DIR));
`,
        );
        const proc = Bun.spawn([process.execPath, script], {
          env: {
            ...env(),
            USERPROFILE: home,
            NODE_ENV: "test",
            CC_SKIP_DEPS: "1",
            CC_SETTINGS_SKIP_PLUGIN_INSTALL: "1",
            CC_SKIP_SCHEDULE: "1",
            CC_SKIP_CODEX_CLI: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, exit] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(exit, `${out}\n${err}`).toBe(0);
        const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
        return settings.hooks as Record<string, unknown>;
      };

      await mkdir(join(home, ".claude", "src", "hooks"), { recursive: true });
      const script = join(home, ".claude", "src", "hooks", "worktree-cow.ts");
      const without = await install();
      expect(Object.keys(without)).not.toContain("WorktreeCreate");
      expect(Object.keys(without)).not.toContain("WorktreeRemove");
      expect(Object.keys(without)).toContain("SessionEnd");

      await writeFile(script, "");
      const noHelper = await install();
      expect(Object.keys(noHelper)).not.toContain("WorktreeCreate");
      const lib = join(home, ".claude", "src", "lib");
      await mkdir(lib, { recursive: true });
      await writeFile(join(lib, "cow-worktree.ts"), "");
      const wired = await install();
      expect(JSON.stringify(wired.WorktreeCreate)).toContain("worktree-cow.ts");
      expect(JSON.stringify(wired.WorktreeRemove)).toContain("worktree-cow.ts");
      const after = await install();
      expect(after.WorktreeCreate).toEqual(wired.WorktreeCreate);
      expect(after.WorktreeRemove).toEqual(wired.WorktreeRemove);
      expect(after.WorktreeCreate as unknown[]).toHaveLength(1);
      expect(after.WorktreeRemove as unknown[]).toHaveLength(1);
    },
    90_000,
  );
});
