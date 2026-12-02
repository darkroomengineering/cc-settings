// browser-close quits the browser agent's Chrome before Claude Code stops the
// chrome-devtools server (whose SIGINT path SIGKILLs Chrome). Chrome is never
// launched here; process trees are faked as `ps` snapshots.
//
// Failure modes covered:
//  - it signals a Chrome that is not this session's: another session's run, the
//    sign-in helper's window (reparented to init), or an outer session that
//    launched this one
//  - it signals a Chrome that another run in the same session may own (a second
//    chrome-devtools server under the same Claude Code)
//  - `ps` output with spaces in the process name is misparsed
//  - it signals when no live Chrome holds the profile (free, stale, unreadable lock)
//  - it climbs past a missing process or loops forever on a bad tree
//  - the wait is unbounded, or reports a live Chrome as gone
//  - the process exits non-zero (a blocking Stop hook keeps the agent running)
//  - the agent frontmatter drops the hook or makes it blocking

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  decide,
  forgetTabs,
  hookOwner,
  type ProcInfo,
  type ProcTable,
  parsePs,
  WAIT_MS,
  waitForExit,
} from "../src/hooks/browser-close.ts";
import { recordTab, runTabsDir, tabsDir } from "../src/hooks/browser-guard.ts";
import { parseFrontmatterStrict } from "../src/lib/frontmatter.ts";
import type { LockState } from "../src/scripts/browser-signin.ts";
import { spawnCapture } from "./support/proc.ts";

const ROOT = resolve(import.meta.dir, "..");
const HOOK = resolve(ROOT, "src", "hooks", "browser-close.ts");

// Process tree measured under Claude Code 2.1.333: the MCP server is a direct
// child of Claude Code (bunx execs the server in place), and the hook runs as
// bun under `sh -c` under the same Claude Code process.
const CLAUDE = 500;
const OUTER_CLAUDE = 400;
const SERVER = 600;
const CHROME = 700;
const HOOK_SH = 800;
const HOOK_BUN = 801;
const TREE: Record<number, ProcInfo> = {
  [OUTER_CLAUDE]: { ppid: 300, comm: "claude" },
  450: { ppid: OUTER_CLAUDE, comm: "/bin/zsh" },
  [CLAUDE]: { ppid: 450, comm: "claude" },
  [SERVER]: { ppid: CLAUDE, comm: "chrome-devtools-mcp" },
  [CHROME]: { ppid: SERVER, comm: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  [HOOK_SH]: { ppid: CLAUDE, comm: "sh" },
  [HOOK_BUN]: { ppid: HOOK_SH, comm: "bun" },
};
const psOf = (tree: Record<number, ProcInfo>): ProcTable =>
  new Map(Object.entries(tree).map(([pid, info]) => [Number(pid), info]));
const ps = psOf(TREE);
const held = (pid: number): LockState => ({
  state: "in-use",
  detail: `Chrome pid ${pid} holds it`,
  pid,
});

describe("hookOwner", () => {
  test("skips the hook's bun and shell to reach its Claude Code process", () => {
    expect(hookOwner(HOOK_BUN, ps)).toBe(CLAUDE);
  });

  test("stops at the nearest Claude Code, not an outer session that launched it", () => {
    expect(hookOwner(HOOK_BUN, ps)).not.toBe(OUTER_CLAUDE);
  });

  test("a missing ancestor gives no owner", () => {
    expect(hookOwner(HOOK_BUN, psOf({ [HOOK_BUN]: TREE[HOOK_BUN] as ProcInfo }))).toBeUndefined();
  });

  test("a chain of launchers that never ends gives no owner", () => {
    const loop: Record<number, ProcInfo> = {
      10: { ppid: 11, comm: "sh" },
      11: { ppid: 10, comm: "bun" },
    };
    expect(hookOwner(10, psOf(loop))).toBeUndefined();
  });

  test("reaching init gives no owner", () => {
    expect(hookOwner(10, psOf({ 10: { ppid: 1, comm: "sh" } }))).toBeUndefined();
  });
});

describe("decide", () => {
  test("closes the Chrome whose server is a child of this hook's Claude Code", () => {
    expect(decide(held(CHROME), CLAUDE, ps)).toEqual({ action: "close", pid: CHROME });
  });

  test("skips another session's Chrome", () => {
    const other = {
      ...TREE,
      900: { ppid: 901, comm: "chrome-devtools-mcp" },
      901: { ppid: 1, comm: "claude" },
      902: { ppid: 900, comm: "Google Chrome" },
    };
    expect(decide(held(902), CLAUDE, psOf(other)).action).toBe("skip");
  });

  test("skips the sign-in helper's Chrome, which init adopted after the helper exited", () => {
    const helper = {
      ...TREE,
      910: { ppid: 1, comm: "Google Chrome" },
      1: { ppid: 0, comm: "launchd" },
    };
    expect(decide(held(910), CLAUDE, psOf(helper)).action).toBe("skip");
  });

  test("skips a Chrome launched by an outer session's server", () => {
    const outer = {
      ...TREE,
      920: { ppid: OUTER_CLAUDE, comm: "chrome-devtools-mcp" },
      921: { ppid: 920, comm: "Google Chrome" },
    };
    expect(decide(held(921), CLAUDE, psOf(outer)).action).toBe("skip");
  });

  test("skips when this session runs a second chrome-devtools server that may own the Chrome", () => {
    const twoRuns = { ...TREE, 930: { ppid: CLAUDE, comm: "chrome-devtools-mcp" } };
    expect(decide(held(CHROME), CLAUDE, psOf(twoRuns)).action).toBe("skip");
    // Linux cuts the process name to 15 characters.
    const truncated = { ...TREE, 931: { ppid: CLAUDE, comm: "chrome-devtools" } };
    expect(decide(held(CHROME), CLAUDE, psOf(truncated)).action).toBe("skip");
  });

  test("other children of Claude Code do not count as servers", () => {
    const busy = {
      ...TREE,
      940: { ppid: CLAUDE, comm: "/opt/homebrew/bin/node" },
      941: { ppid: CLAUDE, comm: "bunx" },
    };
    expect(decide(held(CHROME), CLAUDE, psOf(busy))).toEqual({ action: "close", pid: CHROME });
  });

  test.each<[string, LockState]>([
    ["free", { state: "free" }],
    ["stale", { state: "stale", pid: CHROME }],
    ["unreadable", { state: "in-use", detail: "unreadable SingletonLock target x" }],
  ])("skips a %s lock", (_name, lock) => {
    expect(decide(lock, CLAUDE, ps).action).toBe("skip");
  });

  test("skips a reused pid that is not Chrome, or whose parent is not a chrome-devtools server", () => {
    const owner = hookOwner(HOOK_BUN, psOf(TREE));
    const lock: LockState = { state: "in-use", detail: "", pid: CHROME };
    const worker = { ...TREE, [CHROME]: { ppid: SERVER, comm: "node" } };
    expect(decide(lock, owner, psOf(worker)).action).toBe("skip");
    const foreignParent = {
      ...TREE,
      [SERVER]: { ppid: CLAUDE, comm: "/opt/homebrew/bin/node" },
    };
    expect(decide(lock, owner, psOf(foreignParent)).action).toBe("skip");
  });

  test("skips when the owner or Chrome's parents are unknown", () => {
    expect(decide(held(CHROME), undefined, ps).action).toBe("skip");
    expect(decide(held(999), CLAUDE, ps).action).toBe("skip");
    const orphanServer = { ...TREE, [CHROME]: { ppid: 12345, comm: "Google Chrome" } };
    expect(decide(held(CHROME), CLAUDE, psOf(orphanServer)).action).toBe("skip");
  });
});

describe("parsePs", () => {
  test("reads pid, ppid and a process name with spaces; skips blank and malformed lines", () => {
    const procs = parsePs(
      [
        "    1     0 /sbin/launchd",
        "  700   600 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "",
        "garbage line",
      ].join("\n"),
    );
    expect(procs.size).toBe(2);
    expect(procs.get(700)).toEqual({
      ppid: 600,
      comm: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
  });
});

describe("waitForExit", () => {
  const noSleep = async () => {};

  test("true as soon as the pid is gone", async () => {
    let checks = 0;
    const alive = () => ++checks < 3;
    expect(await waitForExit(1, 1_000, alive, noSleep)).toBe(true);
    expect(checks).toBe(3);
  });

  test("false after the timeout when the pid stays alive, with a bounded number of checks", async () => {
    let checks = 0;
    const alive = () => {
      checks++;
      return true;
    };
    expect(await waitForExit(1, 1_000, alive, noSleep, 100)).toBe(false);
    expect(checks).toBe(11);
  });
});

describe("as a process", () => {
  async function run(setup: (profile: string) => void) {
    const home = await mkdtemp(join(tmpdir(), "cc-browser-close-"));
    try {
      const profile = join(home, ".cache", "chrome-devtools-mcp", "chrome-profile");
      mkdirSync(profile, { recursive: true });
      setup(profile);
      return await spawnCapture(["bun", HOOK], {
        env: { HOME: home, USERPROFILE: home },
        stdin: "{}",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  test("exits 0 silently with no Chrome on the profile", async () => {
    const r = await run(() => {});
    expect(r.exit).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("exits 0 silently on a lock it cannot parse", async () => {
    const r = await run((profile) =>
      symlinkSync(`${hostname()}-garbage`, join(profile, "SingletonLock")),
    );
    expect(r.exit).toBe(0);
    expect(r.stdout).toBe("");
  });
});

describe("agents/browser.md", () => {
  test("declares the hook as a non-blocking Stop hook with a timeout above its wait", async () => {
    const md = await readFile(join(ROOT, "agents", "browser.md"), "utf8");
    const { data } = parseFrontmatterStrict(md);
    const stop = (
      data as {
        hooks: {
          Stop: Array<{ hooks: Array<{ command: string; timeout: number; onFailure?: string }> }>;
        };
      }
    ).hooks.Stop;
    const entries = stop.flatMap((group) => group.hooks);
    const entry = entries.find((h) => h.command.includes("/.claude/src/hooks/browser-close.ts"));
    expect(entry).toBeDefined();
    expect(entry?.onFailure).toBeUndefined();
    expect((entry?.timeout ?? 0) * 1000).toBeGreaterThan(WAIT_MS);
  });
});

describe("forgetTabs", () => {
  test("deletes this run's browsee tab records and keeps other runs'", async () => {
    const base = await mkdtemp(join(tmpdir(), "cc-browser-close-tabs-"));
    try {
      const mine = { session_id: "s", agent_id: "a" };
      const other = { session_id: "s", agent_id: "b" };
      for (const payload of [mine, other]) {
        recordTab("mcp__browsee__tab_open", {}, '{"tab":5}', runTabsDir(base, payload) ?? "");
      }
      forgetTabs(base, mine);
      expect(existsSync(runTabsDir(base, mine) ?? "")).toBe(false);
      expect(existsSync(join(runTabsDir(base, other) ?? "", "5"))).toBe(true);
      // No session id: nothing to key on, nothing deleted.
      forgetTabs(base, {});
      expect(existsSync(tabsDir(base))).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
