// The plugin install step reaches the real Claude plugin store and the
// network. It must never run from a test sandbox (HOME under the OS temp
// dir) without every spawn site having to opt out.
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  decidePluginCommands,
  engineMarketplaceVerified,
  FAST_JEV_PLUGIN_ID,
  marketplaceCloneMatchesSource,
  type ParsedMarketplaceEntry,
  type ParsedPluginEntry,
  pluginInstallAllowed,
  UPSTREAM_PINNED_SHA,
} from "../src/lib/claude-install-settings.ts";
import { killProcessTree } from "../src/lib/process-tree.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";
import { spawnCapture } from "./support/proc.ts";

test("plugin discovery finishes when a helper retains stdout after the CLI exits", async () => {
  const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (callback, ms, ...args) =>
  ms === 90_000 || ms === 500 ? setImmediate(callback, ...args) : realSetTimeout(callback, ms, ...args);
globalThis.clearTimeout = (timer) => {
  clearImmediate(timer);
  realClearTimeout(timer);
};
let cancelled = false;
let commandsAfterProbe = 0;
let launchedInGroup = false;
const signals = [];
process.kill = (...args) => { signals.push(args); return true; };
Bun.spawn = ([, , command], options) => {
  if (command === "list") {
    launchedInGroup = options.detached === true;
    return {
      pid: 99999999,
      exitCode: 0,
      exited: Promise.resolve(0),
      kill() {},
      stdout: new ReadableStream({ cancel() { cancelled = true; } }),
      stderr: new Blob().stream(),
    };
  }
  commandsAfterProbe++;
  return {
    exited: Promise.resolve(0),
    stdout: new Blob(["[]"]).stream(),
    stderr: new Blob().stream(),
  };
};
const flushDeadlines = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
  return "pending";
};
const finish = await Promise.race([
  installPlugins("full", false, { resolvedKey: null }).then(() => "finished"),
  flushDeadlines(),
]);
console.log(JSON.stringify({ finish, cancelled, ranCommands: commandsAfterProbe > 1, launchedInGroup, signals }));
`;
  const result = await spawnCapture([process.execPath, "-e", script], {
    env: { CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1", CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined },
  });
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")).toEqual({
    finish: "finished",
    cancelled: true,
    ranCommands: true,
    launchedInGroup: process.platform !== "win32",
    signals: process.platform === "win32" ? [] : [[-99999999, "SIGKILL"]],
  });
});

test("kills a detached helper started by the plugin launcher", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-plugin-tree-"));
  const launcherPath = join(dir, "launcher.ts");
  const pidFile = Bun.file(join(dir, "helper.pid"));
  const helperScript = `await Bun.write(process.argv[1], String(process.pid));
                        await Bun.sleep(60_000);`;
  let launcher: Bun.Subprocess | undefined;
  let helperPid = 0;
  try {
    await writeFile(
      launcherPath,
      `const helper = Bun.spawn([process.execPath, "-e", ${JSON.stringify(helperScript)}, process.argv[2]], {
         detached: true, stdin: "ignore", stdout: "ignore", stderr: "inherit",
       });
       if (process.platform === "win32") helper.unref();
       else await helper.exited;`,
    );
    const child = Bun.spawn([process.execPath, launcherPath, join(dir, "helper.pid")], {
      stdout: "ignore",
      stderr: "inherit",
      timeout: 5_000,
    });
    launcher = child;
    const readyDeadline = performance.now() + 3_000;
    do {
      helperPid = Number(await pidFile.text().catch(() => ""));
      if (Number.isSafeInteger(helperPid) && helperPid > 1) break;
      await Bun.sleep(10);
    } while (performance.now() < readyDeadline);
    expect(Number.isSafeInteger(helperPid) && helperPid > 1).toBe(true);
    if (process.platform === "win32") expect(await child.exited).toBe(0);
    else expect(child.exitCode).toBeNull();
    expect(() => process.kill(helperPid, 0)).not.toThrow();

    killProcessTree(child);

    const killDeadline = performance.now() + 3_000;
    do {
      try {
        process.kill(helperPid, 0);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
        throw error;
      }
      // Linux PID 1 may leave the exited helper as a zombie.
      if (
        process.platform === "linux" &&
        /^\d+ \(.*\) Z /.test(
          await Bun.file(`/proc/${helperPid}/stat`)
            .text()
            .catch(() => ""),
        )
      )
        return;
      await Bun.sleep(10);
    } while (performance.now() < killDeadline);
    throw new Error(`Plugin helper (PID ${helperPid}) survived tree cleanup`);
  } finally {
    if (launcher?.exitCode === null && launcher.signalCode === null) launcher.kill("SIGKILL");
    await launcher?.exited;
    helperPid ||= Number(await pidFile.text().catch(() => ""));
    if (Number.isSafeInteger(helperPid) && helperPid > 1) {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {
        // The helper may already be gone.
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 13_000);

describe("pluginInstallAllowed", () => {
  test("runs for a real install: HOME outside the temp dir", () => {
    expect(pluginInstallAllowed({}, "/Users/dev", "/tmp")).toBe(true);
    expect(pluginInstallAllowed({}, "/Users/dev/", "/tmp/")).toBe(true);
  });

  test("skips a HOME under the temp dir, including a real mkdtemp sandbox", async () => {
    expect(pluginInstallAllowed({}, "/tmp/cc-e2e-abc/home", "/tmp")).toBe(false);
    expect(pluginInstallAllowed({}, "/tmp", "/tmp")).toBe(false);
    const sandbox = await mkdtemp(join(tmpdir(), "cc-guard-"));
    try {
      expect(pluginInstallAllowed({}, sandbox)).toBe(false);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("a sibling path that only shares a prefix is not inside the temp dir", () => {
    expect(pluginInstallAllowed({}, "/tmpfs/home", "/tmp")).toBe(true);
  });

  test("skip flag wins over everything", () => {
    expect(
      pluginInstallAllowed(
        { CC_SETTINGS_SKIP_PLUGIN_INSTALL: "1", CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1" },
        "/Users/dev",
        "/tmp",
      ),
    ).toBe(false);
  });

  test("force flag runs the step from a sandbox", () => {
    expect(pluginInstallAllowed({ CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1" }, "/tmp/x", "/tmp")).toBe(
      true,
    );
  });
});

// decidePluginCommands ways this could fail, checked one per test below:
//   1. registered marketplace re-added — a `marketplace add` for a repo
//      already in `claude plugin marketplace list --json` must be skipped.
//   2. stale plugin wrongly skipped — an installed plugin whose version
//      differs from what the marketplace now offers must still run.
//   3. disabled plugin skipped — an installed-but-disabled plugin must not
//      be treated as "already current"; it must still run.
//   4. key-bearing install skipped — fast-jev-compaction with storeKey=true
//      (a freshly supplied API key riding the command) must never be
//      skipped, even if it's already installed, enabled, and pinned.
//   5. list failure skips anything — if either `claude plugin ... list`
//      call failed to parse (represented here as null), every command must
//      run and nothing may be marked skipped.
//   6. pinned-SHA mismatch skipped — fast-jev-compaction must not be
//      skipped when the marketplace clone's HEAD isn't UPSTREAM_PINNED_SHA.
//   7. stale plugin reinstalled instead of updated — `plugin install` is a
//      no-op on an installed plugin, so a stale enabled one needs `update`.
describe("decidePluginCommands", () => {
  const marketplaceAddCcSettings = [
    "plugin",
    "marketplace",
    "add",
    "darkroomengineering/engine",
  ] as const;
  const marketplaceAddFastJev = [
    "plugin",
    "marketplace",
    "add",
    "tamaratran/fast-jev-compaction",
  ] as const;
  const marketplaceUpdate = ["plugin", "marketplace", "update", "cc-settings"] as const;
  const installFastJev = [
    "plugin",
    "install",
    FAST_JEV_PLUGIN_ID,
    "--config",
    "compactAtPercent=100",
  ] as const;
  const installCompactionTrigger = ["plugin", "install", "compaction-trigger@cc-settings"] as const;

  const registeredMarketplaces: ParsedMarketplaceEntry[] = [
    {
      name: "cc-settings",
      repo: "darkroomengineering/engine",
      installLocation: "/home/.claude/plugins/marketplaces/cc-settings",
    },
    {
      name: "fast-jev-compaction",
      repo: "tamaratran/fast-jev-compaction",
      installLocation: "/home/.claude/plugins/marketplaces/fast-jev-compaction",
    },
  ];

  test("1. a marketplace already registered is not re-added", () => {
    const decision = decidePluginCommands(
      [marketplaceAddCcSettings, marketplaceAddFastJev],
      [],
      registeredMarketplaces,
      {},
      false,
      false,
    );
    expect(decision.toRun).toEqual([]);
    expect(decision.skipped).toHaveLength(2);
  });

  test("an unregistered marketplace is still added", () => {
    const decision = decidePluginCommands([marketplaceAddCcSettings], [], [], {}, false, false);
    expect(decision.toRun).toEqual([marketplaceAddCcSettings]);
    expect(decision.skipped).toEqual([]);
  });

  test("marketplace update always runs regardless of registration state", () => {
    const decision = decidePluginCommands(
      [marketplaceUpdate],
      [],
      registeredMarketplaces,
      {},
      false,
      false,
    );
    expect(decision.toRun).toEqual([marketplaceUpdate]);
    expect(decision.skipped).toEqual([]);
  });

  test("2 and 7. a stale installed version is updated, not skipped or reinstalled", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.2.0", enabled: true },
    ];
    const decision = decidePluginCommands(
      [installCompactionTrigger],
      installed,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
      false,
      false,
    );
    expect(decision.toRun).toEqual([["plugin", "update", "compaction-trigger@cc-settings"]]);
    expect(decision.skipped).toEqual([]);
  });

  test("a current installed version is skipped", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.3.0", enabled: true },
    ];
    const decision = decidePluginCommands(
      [installCompactionTrigger],
      installed,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
      false,
      false,
    );
    expect(decision.toRun).toEqual([]);
    expect(decision.skipped).toHaveLength(1);
  });

  test("3. an installed-but-disabled plugin is not skipped", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.3.0", enabled: false },
    ];
    const decision = decidePluginCommands(
      [installCompactionTrigger],
      installed,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
      false,
      false,
    );
    expect(decision.toRun).toEqual([installCompactionTrigger]);
    expect(decision.skipped).toEqual([]);
  });

  test("4. a key-bearing fast-jev install is never skipped", () => {
    const installed: ParsedPluginEntry[] = [{ id: FAST_JEV_PLUGIN_ID, enabled: true }];
    const decision = decidePluginCommands(
      [installFastJev],
      installed,
      registeredMarketplaces,
      {},
      true, // pinnedShaMatch — even a matching pin must not save a key-bearing install
      true, // storeKey
    );
    expect(decision.toRun).toEqual([installFastJev]);
    expect(decision.skipped).toEqual([]);
  });

  test("5. a failed plugin list skips nothing and runs every command", () => {
    const decision = decidePluginCommands(
      [marketplaceAddCcSettings, marketplaceUpdate, installFastJev, installCompactionTrigger],
      null,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
      true,
      false,
    );
    expect(decision.toRun).toHaveLength(4);
    expect(decision.skipped).toEqual([]);
  });

  test("5. a failed marketplace list skips nothing and runs every command", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.3.0", enabled: true },
    ];
    const decision = decidePluginCommands(
      [marketplaceAddCcSettings, installCompactionTrigger],
      installed,
      null,
      { "compaction-trigger@cc-settings": "0.3.0" },
      false,
      false,
    );
    expect(decision.toRun).toHaveLength(2);
    expect(decision.skipped).toEqual([]);
  });

  test("6. a pinned-SHA mismatch is not skipped", () => {
    const installed: ParsedPluginEntry[] = [{ id: FAST_JEV_PLUGIN_ID, enabled: true }];
    const decision = decidePluginCommands(
      [installFastJev],
      installed,
      registeredMarketplaces,
      {},
      false, // pinnedShaMatch: clone HEAD !== UPSTREAM_PINNED_SHA
      false,
    );
    expect(decision.toRun).toEqual([installFastJev]);
    expect(decision.skipped).toEqual([]);
  });

  test("6. a matching pinned SHA skips an installed, enabled fast-jev", () => {
    const installed: ParsedPluginEntry[] = [{ id: FAST_JEV_PLUGIN_ID, enabled: true }];
    const decision = decidePluginCommands(
      [installFastJev],
      installed,
      registeredMarketplaces,
      {},
      true,
      false,
    );
    expect(decision.toRun).toEqual([]);
    expect(decision.skipped[0]).toContain(UPSTREAM_PINNED_SHA.slice(0, 7));
  });
});

describe("marketplaceCloneMatchesSource", () => {
  const plugins = ["compaction-trigger", "context-report", "drift-fuse"] as const;

  async function sourceWith(versions: Partial<Record<(typeof plugins)[number], string>>) {
    const dir = await mkdtemp(join(tmpdir(), "cc-mkt-src-"));
    for (const [name, version] of Object.entries(versions)) {
      const manifestDir = join(dir, "plugins", name, ".claude-plugin");
      await mkdir(manifestDir, { recursive: true });
      await writeFile(join(manifestDir, "plugin.json"), JSON.stringify({ name, version }));
    }
    return dir;
  }

  function git(dir: string, ...args: string[]) {
    const result = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: dir,
      env: { ...process.env, ...GIT_ISOLATION_ENV },
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  const offeredAll = {
    "compaction-trigger": "0.3.0",
    "context-report": "0.1.0",
    "drift-fuse": "0.1.1",
  };

  test("require one canonical Engine marketplace and its actual origin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-marketplace-"));
    const entry = { name: "cc-settings", repo: "darkroomengineering/engine", installLocation: dir };
    try {
      git(dir, "init", "-q");
      git(dir, "remote", "add", "origin", "https://github.com/darkroomengineering/cc-settings.git");
      expect(await engineMarketplaceVerified([entry])).toBe(false);
      git(dir, "remote", "set-url", "origin", "https://github.com/darkroomengineering/engine.git");
      expect(await engineMarketplaceVerified([entry])).toBe(true);
      const nested = join(dir, "plugins");
      await mkdir(nested);
      expect(await engineMarketplaceVerified([{ ...entry, installLocation: nested }])).toBe(false);
      expect(await engineMarketplaceVerified([entry, entry])).toBe(false);
      expect(await engineMarketplaceVerified(null)).toBe(false);
      expect(await engineMarketplaceVerified([{ ...entry, repo: "other/engine" }])).toBe(false);
      git(dir, "remote", "set-url", "--add", "origin", "https://example.org/other");
      expect(await engineMarketplaceVerified([entry])).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips the refresh only when the clone holds the checkout's commit", async () => {
    const dir = await sourceWith(offeredAll);
    const clone = await mkdtemp(join(tmpdir(), "cc-mkt-clone-"));
    try {
      git(dir, "init", "-q");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "one");
      git(clone, "clone", "-q", dir, ".");
      expect(await marketplaceCloneMatchesSource(dir, offeredAll, clone)).toBe(true);

      // A skill rename lands without a plugin version bump.
      await writeFile(join(dir, "README.md"), "ship is now land");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "two");
      expect(await marketplaceCloneMatchesSource(dir, offeredAll, clone)).toBe(false);
      expect(await marketplaceCloneMatchesSource(dir, offeredAll)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(clone, { recursive: true, force: true });
    }
  });

  test("refreshes when the checkout ships a newer version or a plugin the clone lacks", async () => {
    const dir = await sourceWith({
      "compaction-trigger": "0.4.0",
      "context-report": "0.1.0",
      "drift-fuse": "0.1.1",
    });
    try {
      expect(
        await marketplaceCloneMatchesSource(dir, {
          "compaction-trigger": "0.3.0",
          "context-report": "0.1.0",
          "drift-fuse": "0.1.1",
        }),
      ).toBe(false);
      expect(
        await marketplaceCloneMatchesSource(dir, {
          "compaction-trigger": "0.4.0",
          "context-report": "0.1.0",
          "drift-fuse": null,
        }),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refreshes when the checkout's own manifest is unreadable", async () => {
    const dir = await sourceWith({ "compaction-trigger": "0.3.0", "context-report": "0.1.0" });
    try {
      expect(
        await marketplaceCloneMatchesSource(dir, {
          "compaction-trigger": "0.3.0",
          "context-report": "0.1.0",
          "drift-fuse": "0.1.1",
        }),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
