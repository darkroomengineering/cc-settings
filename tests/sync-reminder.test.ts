import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type SyncReminderDeps } from "../src/hooks/sync-reminder.ts";
import { runGit } from "../src/lib/git.ts";
import { captureIO } from "../src/lib/hook-runtime.ts";
import { readSyncTargets } from "../src/lib/sync-targets.ts";

const SETTING = {
  name: "Settings screen",
  sources: ["src/features/**"],
  target: ["src/settings/**"],
  when: "a new user-facing option or feature flag",
  how: "add a toggle in the matching section",
};
const SOURCE = "src/features/quick switch.ts";
const TARGET = "src/settings/screen.ts";
const COMMIT = "git commit -m 'Add feature'";
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(await realpath(tmpdir()), "cc-sync-reminder-"));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function writeMapping(contents = JSON.stringify({ targets: [SETTING] }), dir = cwd) {
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(join(dir, ".claude", "sync-targets.json"), contents);
}

async function commitFixture() {
  await runGit(
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "Fixture",
    ],
    { cwd, throwOnFailure: true },
  );
}

interface FakeGitOpts {
  staged?: string[];
  unstaged?: string[];
  failDiff?: boolean;
}

function fakeDeps(opts: FakeGitOpts = {}): SyncReminderDeps & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    readTargets: readSyncTargets,
    git: async (args, commandOpts) => {
      expect(commandOpts?.cwd).toBe(cwd);
      calls.push(args);
      if (args[0] === "rev-parse") return cwd;
      if (opts.failDiff) throw new Error("Git failed");
      const paths = args.includes("--cached") ? (opts.staged ?? []) : (opts.unstaged ?? []);
      return paths.length > 0 ? `${paths.join("\0")}\0` : "";
    },
  };
}

async function run(command: string, deps?: SyncReminderDeps, dir = cwd) {
  const io = captureIO(JSON.stringify({ tool_name: "Bash", cwd: dir, tool_input: { command } }));
  await main(io, deps);
  expect(io.asks).toEqual([]);
  expect(io.notices).toEqual([]);
  return io.contexts;
}

describe("sync reminder handler", () => {
  test("returns quietly when there is no mapping file", async () => {
    const deps = fakeDeps({ staged: [SOURCE] });
    expect(await run(COMMIT, deps)).toEqual([]);
    expect(deps.calls).toEqual([["rev-parse", "--show-toplevel"]]);
  });

  test.each(["{", JSON.stringify({ targets: [{ ...SETTING, unknown: true }] })])(
    "returns quietly when the mapping is invalid: %s",
    async (contents) => {
      await writeMapping(contents);
      const deps = fakeDeps({ staged: [SOURCE] });
      expect(await run(COMMIT, deps)).toEqual([]);
      expect(deps.calls).toEqual([["rev-parse", "--show-toplevel"]]);
    },
  );

  test("reminds when a source is staged without its target", async () => {
    await writeMapping();
    expect(await run(COMMIT, fakeDeps({ staged: [SOURCE] }))).toEqual([
      `[Sync] Staged changes touch ${SOURCE} but not Settings screen (src/settings/**). ` +
        "If this adds a new user-facing option or feature flag, add a toggle in the matching section, or say why it doesn't apply. The commit is not blocked.",
    ]);
  });

  test("emits one reminder per missed target", async () => {
    await writeMapping(
      JSON.stringify({
        targets: [SETTING, { ...SETTING, name: "Defaults file", target: ["defaults.json"] }],
      }),
    );
    const contexts = await run(COMMIT, fakeDeps({ staged: [SOURCE] }));
    expect(contexts).toHaveLength(2);
    expect(contexts[0]).toContain("Settings screen");
    expect(contexts[1]).toContain("Defaults file (defaults.json)");
  });

  test.each([[[SOURCE, TARGET]], [["README.md"]]])("passes with staged paths %j", async (paths) => {
    await writeMapping();
    expect(await run(COMMIT, fakeDeps({ staged: paths }))).toEqual([]);
  });

  test("skips Git for Bash commands that do not commit", async () => {
    await writeMapping();
    const deps = fakeDeps({ staged: [SOURCE] });
    expect(await run("git status && echo 'git commit'", deps)).toEqual([]);
    expect(deps.calls).toEqual([]);
  });

  test("returns quietly when Git fails even with an explicit source path", async () => {
    await writeMapping();
    expect(await run(`${COMMIT} -- '${SOURCE}'`, fakeDeps({ failDiff: true }))).toEqual([]);
  });

  test("includes quoted paths after --", async () => {
    await writeMapping();
    expect(
      await run(`printf ready && git -c color.ui=false commit -- './${SOURCE}'`, fakeDeps()),
    ).toHaveLength(1);
    expect(await run(`${COMMIT} -- '${TARGET}'`, fakeDeps({ staged: [SOURCE] }))).toEqual([]);
  });

  test.each(["-a -m x", "--all -m x", "-am x"])("includes unstaged paths for %s", async (args) => {
    await writeMapping();
    expect(await run(`git commit ${args}`, fakeDeps({ unstaged: [SOURCE] }))).toHaveLength(1);
    expect(
      await run(`git commit ${args}`, fakeDeps({ staged: [SOURCE], unstaged: [TARGET] })),
    ).toEqual([]);
  });

  test.each(["-m -a", "-m --all", "--message --", "-m --", "-m-ax"])(
    "does not read message values as flags: %s",
    async (args) => {
      await writeMapping();
      const deps = fakeDeps({ unstaged: [SOURCE] });
      expect(await run(`git commit ${args} '${SOURCE}'`, deps)).toEqual([]);
      expect(deps.calls).toHaveLength(2);
    },
  );

  test("reads the root mapping and real Git paths from a nested working directory", async () => {
    await writeMapping();
    const options = { cwd, throwOnFailure: true };
    await runGit(["init"], options);
    const nested = join(cwd, "src");
    await mkdir(join(nested, "features"), { recursive: true });
    const path = "src/features/café switch.ts";
    await writeFile(join(cwd, path), "export const switchEnabled = true;\n");
    await runGit(["add", "--", path], options);
    const reminders = await run(COMMIT, undefined, nested);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain(path);
    expect(await run(`${COMMIT} -- features/café\\ switch.ts`, undefined, nested)).toEqual(
      reminders,
    );
  });

  test("includes a source staged by git add in the same Bash command", async () => {
    const path = "src/hooks/x.ts";
    await writeMapping(JSON.stringify({ targets: [{ ...SETTING, sources: ["src/hooks/**"] }] }));
    await runGit(["init"], { cwd, throwOnFailure: true });
    await mkdir(join(cwd, "src/hooks"), { recursive: true });
    await writeFile(join(cwd, path), "export {};\n");
    const contexts = await run(`git add ${path} && git commit -m m`);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toContain(path);
  });

  test.each(["-A", "--all", "."])(
    "includes tracked and untracked sources for git add %s",
    async (arg) => {
      const options = { cwd, throwOnFailure: true };
      await writeMapping();
      await runGit(["init"], options);
      await mkdir(join(cwd, "src/features"), { recursive: true });
      await writeFile(join(cwd, SOURCE), "export {};\n");
      await runGit(["add", "--", SOURCE], options);
      await commitFixture();
      await writeFile(join(cwd, SOURCE), "export const changed = true;\n");
      const untracked = "src/features/untracked.ts";
      await writeFile(join(cwd, untracked), "export {};\n");
      const contexts = await run(`git add ${arg} && git commit`);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]).toContain(SOURCE);
      expect(contexts[0]).toContain(untracked);
    },
  );

  test("git -C commit reads the other worktree's mapping and index", async () => {
    const options = { cwd, throwOnFailure: true };
    await writeMapping();
    await runGit(["init"], options);
    await commitFixture();
    const worktree = "other worktree";
    const dir = join(cwd, worktree);
    await runGit(["worktree", "add", "--detach", dir], options);
    await writeMapping(
      JSON.stringify({ targets: [{ ...SETTING, name: "Worktree settings" }] }),
      dir,
    );
    await mkdir(join(dir, "src/features"), { recursive: true });
    await writeFile(join(dir, SOURCE), "export {};\n");
    const add = `git -c color.ui=false -C '${worktree}/src' add -- 'features/*.ts'`;
    const commit = `git -C '${worktree}' commit`;
    const sameWorktree = await run(`${add} && ${commit}`);
    expect(await run(`${add} && git commit`)).toEqual([]);
    await runGit(["add", "--", SOURCE], { ...options, cwd: dir });

    const contexts = await run(commit);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toContain(SOURCE);
    expect(contexts[0]).toContain("Worktree settings");
    expect(sameWorktree).toEqual(contexts);
  });
});
