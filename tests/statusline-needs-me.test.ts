// The statusline's "what needs you" segment (src/hooks/statusline.ts via
// src/lib/needs-me.ts): `N agents · N PRs · N question`, zero parts omitted,
// the whole segment omitted when everything is zero. The PR count only ever
// comes from the cache; a stale entry starts a background refresh.
//
// Spawned as a subprocess with a sandboxed HOME, like statusline-cache.test.ts,
// so the real ~/.claude/sessions and ~/.claude/tmp are never read or written.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { prCacheName } from "../src/lib/needs-me.ts";
import { git, makeRepo } from "./support/git.ts";
import { prependTestPath } from "./support/portable-process.ts";
import { spawnCapture } from "./support/proc.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const HOOK = resolve(import.meta.dir, "../src/hooks/statusline.ts");

// Each test spawns a cold `bun` for the statusline; see statusline-cache.test.ts.
setDefaultTimeout(30_000);

const dirs: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await sandbox(prefix);
  dirs.push(dir);
  return dir;
}
afterAll(() => cleanup(...dirs));

const SESSION = "sess-self";

async function deadPid(): Promise<number> {
  const proc = Bun.spawn(["bun", "-e", "0"], { stdout: "ignore", stderr: "ignore" });
  await proc.exited;
  return proc.pid;
}

interface Seed {
  /** Session files: [pid, sessionId]. */
  sessions?: [number, string][];
  prCache?: Record<string, { at: number; open: number | null }>;
  /** Transcript lines for this session. */
  transcript?: object[];
}

function prEntryPath(home: string, cwd: string): string {
  return join(home, ".claude", "tmp", prCacheName(cwd));
}

async function writePrEntry(
  home: string,
  cwd: string,
  entry: { at: number; open: number | null },
): Promise<void> {
  await mkdir(dirname(prEntryPath(home, cwd)), { recursive: true });
  await writeFile(prEntryPath(home, cwd), JSON.stringify({ cwd, ...entry }));
}

async function seedHome(seed: Seed): Promise<{ home: string; transcript: string }> {
  const home = await tempDir("cc-statusline-needs-me");
  const claude = join(home, ".claude");
  await mkdir(join(claude, "sessions"), { recursive: true });
  await mkdir(join(claude, "tmp"), { recursive: true });
  for (const [pid, sessionId] of seed.sessions ?? []) {
    await writeFile(
      join(claude, "sessions", `${pid}.json`),
      JSON.stringify({ pid, sessionId, cwd: home, kind: "interactive", status: "busy" }),
    );
  }
  for (const [cwd, entry] of Object.entries(seed.prCache ?? {})) {
    await writePrEntry(home, cwd, entry);
  }
  const transcript = join(home, "transcript.jsonl");
  await writeFile(transcript, (seed.transcript ?? []).map((e) => JSON.stringify(e)).join("\n"));
  return { home, transcript };
}

async function render(
  home: string,
  cwd: string,
  transcript: string,
  env: Record<string, string | undefined> = {},
): Promise<string> {
  const { stdout, exit } = await spawnCapture(["bun", HOOK], {
    env: { HOME: home, USERPROFILE: home, NO_COLOR: "1", ...env },
    stdin: JSON.stringify({
      session_id: SESSION,
      transcript_path: transcript,
      model: { display_name: "Fable 5.1" },
      workspace: { current_dir: cwd },
    }),
  });
  expect(exit).toBe(0);
  return stdout;
}

const askPending = [
  { type: "user", message: { role: "user", content: "go" } },
  {
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "a1",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Ship it?" }] },
        },
      ],
    },
  },
];

describe("statusline needs-me segment", () => {
  test("counts other live sessions, cached PRs and a pending question", async () => {
    const repo = await makeRepo("cc-statusline-needs-me-repo");
    dirs.push(repo);
    const { home, transcript } = await seedHome({
      sessions: [
        [process.pid, "other-session"],
        [await deadPid(), "dead-session"],
        // This session's own file never counts toward "agents".
        [process.ppid, SESSION],
      ],
      prCache: { [repo]: { at: Date.now(), open: 2 } },
      transcript: askPending,
    });
    const out = await render(home, repo, transcript);
    expect(out).toContain("1 agent · 2 PRs · 1 question");
  });

  test("everything zero omits the segment", async () => {
    const { home, transcript } = await seedHome({
      transcript: [{ type: "user", message: { role: "user", content: "go" } }],
    });
    const out = await render(home, "/tmp", transcript);
    expect(out).not.toMatch(/\bagents?\b|\bPRs?\b|\bquestions?\b/);
  });

  test("no sessions directory, no cache, no transcript: still renders, no segment", async () => {
    const home = await tempDir("cc-statusline-needs-me-empty");
    const out = await render(home, "/tmp", join(home, "missing.jsonl"));
    expect(out).toContain("Fable 5.1");
    expect(out).not.toMatch(/\bagents?\b|\bPRs?\b|\bquestions?\b/);
  });

  test("outside a git repo the PR count is not shown", async () => {
    const cwd = await tempDir("cc-statusline-needs-me-plain");
    const { home, transcript } = await seedHome({
      prCache: { [cwd]: { at: Date.now(), open: 3 } },
    });
    const out = await render(home, cwd, transcript);
    expect(out).not.toContain("PR");
  });

  test.skipIf(process.platform === "win32")(
    "a stale count renders as-is and a background refresh replaces it",
    async () => {
      const repo = await makeRepo("cc-statusline-needs-me-repo");
      dirs.push(repo);
      const { home, transcript } = await seedHome({
        prCache: { [repo]: { at: Date.now() - 10 * 60_000, open: 5 } },
      });
      // The refresher starts through hookBunArgv, which points bun at the
      // installed bunfig.toml.
      await mkdir(join(home, ".claude", "src"), { recursive: true });
      await writeFile(join(home, ".claude", "src", "bunfig.toml"), "");
      const bin = join(await tempDir("cc-statusline-needs-me-gh"), "bin");
      await mkdir(bin);
      await writeFile(
        join(bin, "gh"),
        `#!/usr/bin/env bash\necho '[{"number":1,"title":"a","statusCheckRollup":[]}]'\n`,
        { mode: 0o755 },
      );
      const out = await render(home, repo, transcript, { PATH: prependTestPath(bin) });
      expect(out).toContain("5 PRs");
      expect(await waitForOpen(home, repo, 1)).toBe(1);
    },
  );

  test("a detached HEAD still shows the cached PR count", async () => {
    const repo = await makeRepo("cc-statusline-needs-me-detached");
    dirs.push(repo);
    await git(repo, ["checkout", "-q", "--detach"]);
    const { home, transcript } = await seedHome({
      prCache: { [repo]: { at: Date.now(), open: 4 } },
    });
    const out = await render(home, repo, transcript);
    expect(out).toContain("4 PRs");
  });

  test.skipIf(process.platform === "win32")(
    "concurrent statuslines on one stale directory start gh once",
    async () => {
      const repo = await makeRepo("cc-statusline-needs-me-burst");
      dirs.push(repo);
      const { home, transcript } = await seedHome({
        prCache: { [repo]: { at: Date.now() - 10 * 60_000, open: 5 } },
      });
      await mkdir(join(home, ".claude", "src"), { recursive: true });
      await writeFile(join(home, ".claude", "src", "bunfig.toml"), "");
      const dir = await tempDir("cc-statusline-needs-me-gh");
      const bin = join(dir, "bin");
      const calls = join(dir, "calls.log");
      await mkdir(bin);
      await writeFile(calls, "");
      // Slow enough that every statusline renders before the first refresh lands.
      await writeFile(
        join(bin, "gh"),
        `#!/usr/bin/env bash\necho call >> "$GH_CALLS"\nsleep 2\necho '[{"number":1,"title":"a","statusCheckRollup":[]}]'\n`,
        { mode: 0o755 },
      );
      const env = { PATH: prependTestPath(bin), GH_CALLS: calls };
      const outs = await Promise.all(
        Array.from({ length: 8 }, () => render(home, repo, transcript, env)),
      );
      for (const out of outs) expect(out).toContain("5 PRs");
      expect(await waitForOpen(home, repo, 1)).toBe(1);
      // Give any duplicate refresher time to reach gh before counting.
      await Bun.sleep(1500);
      const lines = (await readFile(calls, "utf8")).split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
    },
  );
});

async function waitForOpen(home: string, cwd: string, want: number): Promise<number | null> {
  let open: number | null = null;
  for (let i = 0; i < 150 && open !== want; i++) {
    await Bun.sleep(100);
    try {
      open = JSON.parse(await readFile(prEntryPath(home, cwd), "utf8")).open ?? null;
    } catch {
      open = null;
    }
  }
  return open;
}
