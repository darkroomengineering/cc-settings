import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computeDrift,
  readDefaultBranchVersion,
  readPackagedVersion,
  readSentinelInfo,
  refreshSessionInstallMap,
  SESSION_MAP_CAP,
} from "../src/lib/version-delta.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ccver-"));
}

describe("statusline version drift cache", () => {
  test.each([
    { packaged: "11.12.0", stale: true, banner: false },
    { packaged: "11.11.0", stale: true, banner: false },
    { packaged: null, stale: true, banner: false },
    { packaged: "invalid", stale: true, banner: false },
    { packaged: "9999999999999999999999999.2.3", stale: true, banner: false },
    { packaged: "11.13.0", stale: false, banner: true },
    { packaged: "11.13.0", stale: undefined, banner: true },
    { packaged: "11.13.0", stale: true, live: "11.13.0", banner: false },
  ])(
    "derives the banner from cached versions and the live sentinel ($packaged, $stale, $live)",
    async ({ packaged, stale, live = "11.12.0", banner }) => {
      const home = await tmp();
      try {
        const claude = join(home, ".claude");
        const cache = join(claude, "tmp");
        await mkdir(cache, { recursive: true });
        await writeFile(join(claude, ".cc-settings-version"), JSON.stringify({ version: live }));
        await writeFile(
          join(cache, "version-drift.json"),
          JSON.stringify({ installed: "11.12.0", packaged, stale }),
        );
        const proc = Bun.spawn(
          [process.execPath, resolve(import.meta.dir, "../src/hooks/statusline.ts")],
          {
            cwd: home,
            env: {
              ...process.env,
              HOME: home,
              USERPROFILE: home,
              CC_SETTINGS_HOME: claude,
              NO_COLOR: "1",
            },
            stdin: new Blob([
              JSON.stringify({
                model: { display_name: "Drift test" },
                workspace: { current_dir: home },
              }),
            ]),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [output, stderr, exit] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(exit, stderr).toBe(0);
        expect(output).toContain("Drift test");
        expect(output.includes("⬆ cc v11.12.0 stale")).toBe(banner);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe("computeDrift", () => {
  test("stale when packaged newer", () => {
    expect(computeDrift("11.12.0", "11.13.0")).toBe(true);
  });
  test("not stale when equal", () => {
    expect(computeDrift("11.12.0", "11.12.0")).toBe(false);
  });
  test("not stale when packaged older (downgrade/rollback)", () => {
    expect(computeDrift("11.13.0", "11.12.0")).toBe(false);
  });
  test("not stale when either side unknown", () => {
    expect(computeDrift(null, "11.13.0")).toBe(false);
    expect(computeDrift("11.12.0", null)).toBe(false);
    expect(computeDrift(null, null)).toBe(false);
  });
});

describe("readSentinelInfo", () => {
  test("missing sentinel ⇒ nulls", async () => {
    const dir = await tmp();
    try {
      expect(await readSentinelInfo(dir)).toEqual({
        version: null,
        repoPath: null,
        profile: null,
        engine: null,
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("reads version + repo_path", async () => {
    const dir = await tmp();
    try {
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({ version: "11.12.0", repo_path: "/x/y", installer: "src/setup.ts" }),
      );
      expect(await readSentinelInfo(dir)).toEqual({
        version: "11.12.0",
        repoPath: "/x/y",
        profile: null,
        engine: null,
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("reads engine when present", async () => {
    const dir = await tmp();
    try {
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({ version: "11.30.3", repo_path: "/x/y", engine: "native-ts" }),
      );
      expect(await readSentinelInfo(dir)).toEqual({
        version: "11.30.3",
        repoPath: "/x/y",
        profile: null,
        engine: "native-ts",
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("reads profile, engine ownership, and managed file hashes when present", async () => {
    const dir = await tmp();
    try {
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({
          version: "12.9.0",
          repo_path: "/x/y",
          profile: "full",
          engine: "native-ts",
          engine_explicit: true,
          mcp_written: { tldr: { command: "bun", args: ["a.ts"], serverInstructions: "x" } },
          managed_files: { "agents/reviewer.md": "a".repeat(64) },
        }),
      );
      expect(await readSentinelInfo(dir)).toEqual({
        version: "12.9.0",
        repoPath: "/x/y",
        profile: "full",
        engine: "native-ts",
        engineExplicit: true,
        mcpWritten: { tldr: { command: "bun", args: ["a.ts"], serverInstructions: "x" } },
        managedFiles: { "agents/reviewer.md": "a".repeat(64) },
        autoUpdate: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("legacy sentinel without repo_path ⇒ repoPath null", async () => {
    const dir = await tmp();
    try {
      await writeFile(join(dir, ".cc-settings-version"), JSON.stringify({ version: "11.0.0" }));
      expect(await readSentinelInfo(dir)).toEqual({
        version: "11.0.0",
        repoPath: null,
        profile: null,
        engine: null,
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("malformed JSON ⇒ nulls", async () => {
    const dir = await tmp();
    try {
      await writeFile(join(dir, ".cc-settings-version"), "{not json");
      expect(await readSentinelInfo(dir)).toEqual({
        version: null,
        repoPath: null,
        profile: null,
        engine: null,
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: null,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("reads auto_update boolean when present", async () => {
    const dir = await tmp();
    try {
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({ version: "12.3.0", repo_path: "/x/y", auto_update: true }),
      );
      expect(await readSentinelInfo(dir)).toEqual({
        version: "12.3.0",
        repoPath: "/x/y",
        profile: null,
        engine: null,
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("invalid profile and managed_files shapes degrade independently", async () => {
    const dir = await tmp();
    try {
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({
          version: "12.9.0",
          repo_path: "/x/y",
          profile: "custom",
          managed_files: { "agents/reviewer.md": 42 },
          auto_update: false,
        }),
      );
      expect(await readSentinelInfo(dir)).toEqual({
        version: "12.9.0",
        repoPath: "/x/y",
        profile: null,
        engine: null,
        engineExplicit: null,
        mcpWritten: null,
        managedFiles: null,
        autoUpdate: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("readPackagedVersion", () => {
  test("null repoPath ⇒ null", async () => {
    expect(await readPackagedVersion(null)).toBeNull();
  });
  test("deleted clone ⇒ null", async () => {
    expect(await readPackagedVersion("/no/such/repo/anywhere")).toBeNull();
  });
  test("parses version from .claude-plugin/plugin.json", async () => {
    const dir = await tmp();
    try {
      await mkdir(join(dir, ".claude-plugin"), { recursive: true });
      await writeFile(
        join(dir, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "cc-settings", version: "12.0.3" }),
      );
      expect(await readPackagedVersion(dir)).toBe("12.0.3");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("returns null when version field absent", async () => {
    const dir = await tmp();
    try {
      await mkdir(join(dir, ".claude-plugin"), { recursive: true });
      await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "x" }));
      expect(await readPackagedVersion(dir)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("returns null when manifest is malformed JSON", async () => {
    const dir = await tmp();
    try {
      await mkdir(join(dir, ".claude-plugin"), { recursive: true });
      await writeFile(join(dir, ".claude-plugin", "plugin.json"), "{not json");
      expect(await readPackagedVersion(dir)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("returns null when version is not well-formed X.Y.Z", async () => {
    const dir = await tmp();
    try {
      await mkdir(join(dir, ".claude-plugin"), { recursive: true });
      for (const bad of ["1.2", "1.2.3-beta", "latest", "v1.2.3", ""]) {
        await writeFile(
          join(dir, ".claude-plugin", "plugin.json"),
          JSON.stringify({ name: "cc-settings", version: bad }),
        );
        expect(await readPackagedVersion(dir)).toBeNull();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, ...GIT_ISOLATION_ENV },
    stdout: "ignore",
    stderr: "ignore",
  });
  if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

async function writeManifest(dir: string, version: string): Promise<void> {
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "cc-settings", version }),
  );
}

describe("readDefaultBranchVersion", () => {
  test("null repoPath ⇒ null", async () => {
    expect(await readDefaultBranchVersion(null)).toBeNull();
  });

  test("reads origin's default branch, not an unmerged version bump on the checked-out branch", async () => {
    const upstream = await tmp();
    const parent = await tmp();
    try {
      await git(upstream, "init", "-q", "-b", "main");
      await git(upstream, "config", "user.name", "t");
      await git(upstream, "config", "user.email", "t@t");
      await writeManifest(upstream, "1.0.0");
      await git(upstream, "add", ".");
      await git(upstream, "commit", "-q", "-m", "init");
      await git(parent, "clone", "-q", upstream, "checkout");
      const checkout = join(parent, "checkout");
      await git(checkout, "config", "user.name", "t");
      await git(checkout, "config", "user.email", "t@t");
      await git(checkout, "switch", "-q", "-c", "feature");
      await writeManifest(checkout, "1.1.0");
      await git(checkout, "commit", "-q", "-am", "bump");

      expect(await readPackagedVersion(checkout)).toBe("1.1.0");
      expect(await readDefaultBranchVersion(checkout)).toBe("1.0.0");
      expect(computeDrift("1.0.0", await readDefaultBranchVersion(checkout))).toBe(false);

      // Without origin/HEAD it still resolves origin/main.
      await git(checkout, "remote", "set-head", "origin", "-d");
      expect(await readDefaultBranchVersion(checkout)).toBe("1.0.0");
    } finally {
      await rm(upstream, { recursive: true, force: true });
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("falls back to the working tree outside a git repo", async () => {
    const dir = await tmp();
    try {
      await writeManifest(dir, "2.3.4");
      expect(await readDefaultBranchVersion(dir)).toBe("2.3.4");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("end-to-end", () => {
  test("stale when repo VERSION ahead of sentinel", async () => {
    const claudeDir = await tmp();
    const repoDir = await tmp();
    try {
      await mkdir(join(repoDir, ".claude-plugin"), { recursive: true });
      await writeFile(
        join(repoDir, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "cc-settings", version: "11.13.0" }),
      );
      await writeFile(
        join(claudeDir, ".cc-settings-version"),
        JSON.stringify({ version: "11.12.0", repo_path: repoDir }),
      );
      const { version, repoPath } = await readSentinelInfo(claudeDir);
      const packaged = await readPackagedVersion(repoPath);
      expect(version).toBe("11.12.0");
      expect(packaged).toBe("11.13.0");
      expect(computeDrift(version, packaged)).toBe(true);
    } finally {
      await rm(claudeDir, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});

describe("refreshSessionInstallMap", () => {
  test("records a new session at the given version", () => {
    const out = refreshSessionInstallMap({}, "s1", "12.3.1", 1000);
    expect(out).toEqual({ s1: { v: "12.3.1", t: 1000 } });
  });

  test("REFRESHES an existing entry — the resumed-session fix", () => {
    // A resumed session keeps its session_id; the entry recorded days ago at
    // an older version must be overwritten with the current install so the
    // restart-pending banner clears after a restart.
    const stale = { s1: { v: "12.2.6", t: 1 } };
    const out = refreshSessionInstallMap(stale, "s1", "12.3.1", 2000);
    expect(out).toEqual({ s1: { v: "12.3.1", t: 2000 } });
  });

  test("prunes to SESSION_MAP_CAP most recent entries, keeping the refreshed one", () => {
    const map: Record<string, { v: string; t: number }> = {};
    for (let i = 0; i < SESSION_MAP_CAP + 5; i++) map[`s${i}`] = { v: "12.3.0", t: i };
    const out = refreshSessionInstallMap(map, "fresh", "12.3.1", 10_000);
    expect(Object.keys(out).length).toBe(SESSION_MAP_CAP);
    expect(out.fresh).toEqual({ v: "12.3.1", t: 10_000 });
    // Oldest entries were dropped.
    expect(out.s0).toBeUndefined();
  });

  test("does not mutate the input map", () => {
    const input = { s1: { v: "12.2.6", t: 1 } };
    refreshSessionInstallMap(input, "s1", "12.3.1", 2000);
    expect(input.s1.v).toBe("12.2.6");
  });
});
