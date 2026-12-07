// `bun run needs-me` (src/scripts/needs-me.ts) and its shared readers
// (src/lib/needs-me.ts): formatting, check classification, the transcript
// question rule, the session registry reader, and each section's degrade path.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  classifyChecks,
  formatNeedsMeSegment,
  pendingQuestion,
  prCacheName,
  readLiveSessions,
  summarizePrs,
} from "../src/lib/needs-me.ts";
import { formatReport, gatherReport, type Sources } from "../src/scripts/needs-me.ts";

const LIB = resolve(import.meta.dir, "..", "src", "lib", "needs-me.ts");

import { prependTestPath } from "./support/portable-process.ts";
import { spawnCapture } from "./support/proc.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const SCRIPT = resolve(import.meta.dir, "..", "src", "scripts", "needs-me.ts");

// The CLI cases spawn a cold `bun`; under `bun test --parallel` on a loaded
// machine that passes bun's 5 s default.
setDefaultTimeout(30_000);

const dirs: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await sandbox(prefix);
  dirs.push(dir);
  return dir;
}
afterAll(() => cleanup(...dirs));

const jsonl = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join("\n");
const user = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const result = (id: string) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
});
const assistant = (...blocks: object[]) => ({
  type: "assistant",
  message: { role: "assistant", content: blocks },
});
const text = (t: string) => ({ type: "text", text: t });
const ask = (id: string, question: string) => ({
  type: "tool_use",
  id,
  name: "AskUserQuestion",
  input: { questions: [{ question, options: [] }] },
});
const bash = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "ls" } });

describe("formatNeedsMeSegment", () => {
  test("all parts, singular and plural", () => {
    expect(formatNeedsMeSegment({ agents: 2, prs: 1, questions: 1 })).toBe(
      "2 agents · 1 PR · 1 question",
    );
    expect(formatNeedsMeSegment({ agents: 1, prs: 3, questions: 0 })).toBe("1 agent · 3 PRs");
  });

  test("zero parts are omitted, all zero is empty", () => {
    expect(formatNeedsMeSegment({ agents: 0, prs: 2, questions: 0 })).toBe("2 PRs");
    expect(formatNeedsMeSegment({ agents: 0, prs: 0, questions: 0 })).toBe("");
  });

  test("a full page of PRs shows as 100+", () => {
    expect(formatNeedsMeSegment({ agents: 0, prs: 100, questions: 0 })).toBe("100+ PRs");
  });
});

describe("classifyChecks", () => {
  const run = (status: string, conclusion: string | null = null) => ({ status, conclusion });

  test("no checks is none, never green", () => {
    expect(classifyChecks([])).toBe("none");
  });

  test("all completed successes or skips are green", () => {
    expect(classifyChecks([run("COMPLETED", "SUCCESS"), run("COMPLETED", "SKIPPED")])).toBe(
      "green",
    );
  });

  test("an unfinished check is pending", () => {
    expect(classifyChecks([run("COMPLETED", "SUCCESS"), run("IN_PROGRESS")])).toBe("pending");
  });

  test("a failure wins over a pending check", () => {
    expect(classifyChecks([run("QUEUED"), run("COMPLETED", "FAILURE")])).toBe("failing");
    expect(classifyChecks([run("COMPLETED", "TIMED_OUT")])).toBe("failing");
  });

  test("status contexts use state", () => {
    expect(classifyChecks([{ state: "SUCCESS" }])).toBe("green");
    expect(classifyChecks([{ state: "PENDING" }])).toBe("pending");
    expect(classifyChecks([{ state: "ERROR" }])).toBe("failing");
  });
});

describe("summarizePrs", () => {
  const green = [{ status: "COMPLETED", conclusion: "SUCCESS" }];
  const pr = (
    number: number,
    reviewDecision: string,
    statusCheckRollup: object[] = green,
    extra: object = {},
  ) => ({
    number,
    title: `PR ${number}`,
    reviewDecision,
    statusCheckRollup,
    isDraft: false,
    mergeable: "MERGEABLE",
    ...extra,
  });

  test("ready needs a non-draft, conflict-free PR, not only green and approved", () => {
    expect(
      summarizePrs([
        pr(1, "APPROVED"),
        pr(2, "APPROVED", green, { isDraft: true }),
        pr(3, "APPROVED", green, { mergeable: "CONFLICTING" }),
        pr(4, "APPROVED", green, { mergeable: "UNKNOWN" }),
        pr(5, "APPROVED", [{ status: "COMPLETED", conclusion: "FAILURE" }], { isDraft: true }),
      ]).map((p) => p.state),
    ).toEqual(["ready", "draft", "conflicts", "merge-unknown", "draft"]);
  });

  test("mergeable needs green checks and an approval", () => {
    expect(
      summarizePrs([
        pr(1, "APPROVED"),
        pr(2, ""),
        pr(3, "REVIEW_REQUIRED"),
        pr(4, "CHANGES_REQUESTED"),
        pr(5, "APPROVED", [{ status: "COMPLETED", conclusion: "FAILURE" }]),
        pr(6, "APPROVED", [{ status: "QUEUED", conclusion: null }]),
        pr(7, "APPROVED", []),
      ]).map((p) => p.state),
    ).toEqual([
      "ready",
      "needs-review",
      "needs-review",
      "changes-requested",
      "failing",
      "pending",
      "no-checks",
    ]);
  });

  test("a malformed list throws instead of guessing", () => {
    expect(() => summarizePrs({ not: "a list" })).toThrow();
  });
});

describe("pendingQuestion", () => {
  test("an unanswered AskUserQuestion is pending", () => {
    const q = pendingQuestion(jsonl([user("go"), assistant(ask("a1", "Which form?"))]));
    expect(q).toEqual({ kind: "ask", text: "Which form?" });
  });

  test("an answered AskUserQuestion is not", () => {
    expect(
      pendingQuestion(jsonl([user("go"), assistant(ask("a1", "Which form?")), result("a1")])),
    ).toBeNull();
  });

  test("a result for another tool call does not answer it", () => {
    const q = pendingQuestion(
      jsonl([assistant(bash("b0")), assistant(ask("a1", "Q?")), result("b0")]),
    );
    expect(q?.kind).toBe("ask");
  });

  test("a turn ending in a prose question is pending, as its question line", () => {
    const q = pendingQuestion(jsonl([user("go"), assistant(text("Done.\n\nShould I merge it?"))]));
    expect(q).toEqual({ kind: "prose", text: "Should I merge it?" });
  });

  test("a question followed by a code block reports the question, not the fence", () => {
    const q = pendingQuestion(
      jsonl([assistant(text("Run this one?\n\n```sh\nbun run needs-me\n```"))]),
    );
    expect(q).toEqual({ kind: "prose", text: "Run this one?" });
  });

  test("a sibling tool call or later assistant text does not clear a pending ask", () => {
    expect(
      pendingQuestion(jsonl([user("go"), assistant(ask("a1", "Which form?"), bash("b1"))])),
    ).toEqual({ kind: "ask", text: "Which form?" });
    expect(
      pendingQuestion(
        jsonl([
          user("go"),
          assistant(ask("a1", "Which form?")),
          result("b1"),
          assistant(text("Waiting on your answer.")),
        ]),
      ),
    ).toEqual({ kind: "ask", text: "Which form?" });
  });

  test("synthetic user entries do not clear a pending ask; a human turn does", () => {
    const asked = [user("go"), assistant(ask("a1", "Which form?"))];
    const synthetic = [
      {
        type: "user",
        origin: { kind: "task-notification" },
        message: { content: "<task-notification>" },
      },
      {
        type: "user",
        origin: { kind: "peer" },
        isMeta: true,
        message: { content: "peer message" },
      },
      { type: "user", isMeta: true, message: { content: [{ type: "text", text: "skill body" }] } },
    ];
    expect(pendingQuestion(jsonl([...asked, ...synthetic]))?.kind).toBe("ask");
    const human = { type: "user", origin: { kind: "human" }, message: { content: "never mind" } };
    expect(pendingQuestion(jsonl([...asked, ...synthetic, human]))).toBeNull();
    expect(pendingQuestion(jsonl([...asked, user("never mind")]))).toBeNull();
  });

  test("a prose question followed by a tool call or a user message is not", () => {
    expect(pendingQuestion(jsonl([assistant(text("Why?")), assistant(bash("b1"))]))).toBeNull();
    expect(pendingQuestion(jsonl([assistant(text("Why?")), user("because")]))).toBeNull();
  });

  test("a statement, an empty transcript, and garbage lines are not", () => {
    expect(pendingQuestion(jsonl([user("go"), assistant(text("Merged."))]))).toBeNull();
    expect(pendingQuestion("")).toBeNull();
    expect(pendingQuestion('{"type":"assistant","mess\nnot json')).toBeNull();
  });
});

describe("readLiveSessions", () => {
  const session = (pid: number, extra: object = {}) =>
    JSON.stringify({ pid, sessionId: `s-${pid}`, cwd: "/w", kind: "interactive", ...extra });

  test("keeps live pids, drops dead ones and malformed files", async () => {
    const dir = await tempDir("needs-me-sessions");
    await writeFile(join(dir, "11.json"), session(11, { name: "alive", status: "busy" }));
    await writeFile(
      join(dir, "22.json"),
      session(22, { name: "waiting", status: "waiting", waitingFor: "permission prompt" }),
    );
    await writeFile(join(dir, "33.json"), session(33, { name: "dead" }));
    await writeFile(join(dir, "44.json"), "{not json");
    await writeFile(join(dir, "11.abc.key"), "secret-looking key file");
    const live = await readLiveSessions(dir, (pid) => pid !== 33);
    expect(live.map((s) => s.name)).toEqual(["alive", "waiting"]);
    expect(live[1]?.waitingFor).toBe("permission prompt");
  });

  test("a missing directory throws so the section reports unavailable", async () => {
    await expect(readLiveSessions("/nonexistent/needs-me/sessions")).rejects.toThrow();
  });
});

// Run a snippet against the shared module under a throwaway HOME, so the
// cache lands in that HOME's ~/.claude/tmp.
async function inHome(home: string, body: string): Promise<string> {
  const { stdout, exit } = await spawnCapture(
    ["bun", "-e", `const m = await import(${JSON.stringify(LIB)});\n${body}`],
    { env: { HOME: home, USERPROFILE: home, CC_SETTINGS_HOME: undefined } },
  );
  expect(exit).toBe(0);
  return stdout.trim();
}

describe("PR count cache", () => {
  test("a superseded worker cannot publish over its successor", async () => {
    const home = await tempDir("needs-me-superseded");
    const out = await inHome(
      home,
      `const cwd = "/repo/superseded";
       const first = await m.claimPrRefresh(cwd);
       const second = await m.claimPrRefresh(cwd, Date.now() + m.PR_CLAIM_STALE_MS + 1000);
       await m.writePrCount(cwd, 2, 200, second);
       await m.writePrCount(cwd, 1, 300, first);
       const whileHeld = await m.readPrCacheEntry(cwd);
       await m.releasePrRefresh(cwd, second);
       await m.writePrCount(cwd, 1, 400, first);
       console.log(JSON.stringify({ whileHeld, afterRelease: await m.readPrCacheEntry(cwd) }));`,
    );
    expect(JSON.parse(out)).toMatchObject({
      whileHeld: { open: 2, at: 200 },
      afterRelease: { open: 2, at: 200 },
    });
  });

  test("concurrent writes for different directories all survive", async () => {
    const home = await tempDir("needs-me-cache");
    const out = await inHome(
      home,
      `const dirs = Array.from({ length: 12 }, (_, i) => "/repo/" + i);
       await Promise.all(dirs.map(async (d, i) => m.writePrCount(d, i, Date.now(), await m.claimPrRefresh(d))));
       const read = await Promise.all(dirs.map((d) => m.readPrCacheEntry(d)));
       console.log(JSON.stringify(read.map((e) => e?.open ?? null)));`,
    );
    expect(JSON.parse(out)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test("of many concurrent claims for one directory exactly one wins", async () => {
    const home = await tempDir("needs-me-claim");
    const out = await inHome(
      home,
      `const won = await Promise.all(Array.from({ length: 10 }, () => m.claimPrRefresh("/repo/x")));
       const again = await m.claimPrRefresh("/repo/x");
       await m.releasePrRefresh("/repo/x", won.find((g) => g !== null));
       const afterRelease = await m.claimPrRefresh("/repo/x");
       console.log(JSON.stringify({ won: won.filter((g) => g !== null).length, again: again !== null, afterRelease: afterRelease !== null }));`,
    );
    expect(JSON.parse(out)).toEqual({ won: 1, again: false, afterRelease: true });
  });

  test("a claim older than the stale limit is taken over by exactly one claimant", async () => {
    const home = await tempDir("needs-me-stale-claim");
    const out = await inHome(
      home,
      `const { utimes } = await import("node:fs/promises");
       const { homedir } = await import("node:os");
       const { join } = await import("node:path");
       await m.claimPrRefresh("/repo/y");
       const claim = join(homedir(), ".claude", "tmp", m.prCacheName("/repo/y").replace(/\\.json$/, ".claim"));
       const old = new Date(Date.now() - m.PR_CLAIM_STALE_MS - 1000);
       await utimes(claim, old, old);
       const won = await Promise.all(Array.from({ length: 10 }, () => m.claimPrRefresh("/repo/y")));
       console.log(won.filter((g) => g !== null).length);`,
    );
    expect(out).toBe("1");
  });

  test("a refresher that outlived its claim leaves the successor's claim held", async () => {
    const home = await tempDir("needs-me-late-release");
    const out = await inHome(
      home,
      `const late = await m.claimPrRefresh("/repo/z");
       const successor = await m.claimPrRefresh("/repo/z", Date.now() + m.PR_CLAIM_STALE_MS + 1000);
       await m.releasePrRefresh("/repo/z", late);
       const third = await m.claimPrRefresh("/repo/z");
       console.log(JSON.stringify({ late, successor, third }));`,
    );
    expect(JSON.parse(out)).toEqual({ late: 0, successor: 1, third: null });
  });

  // Every interleaving of two more claimants with one claimant's filesystem
  // calls: `a` and `b` are the steps (0 = before it starts) after which an
  // intruder claims. The `node:fs/promises` mock exists only in this spawned
  // process. Whatever the order, one claim of the stale claim wins.
  test("claims of a stale claim interleaved at every filesystem step yield one winner", async () => {
    const home = await tempDir("needs-me-interleave");
    const script = `
      import { mock } from "bun:test";
      import { homedir } from "node:os";
      import { join } from "node:path";
      const real = { ...(await import("node:fs/promises")) };
      let step = 0;
      let watching = false;
      let schedule = {};
      let pending = [];
      const wrapped = Object.fromEntries(
        Object.entries(real).map(([name, fn]) => [
          name,
          typeof fn !== "function" ? fn : async (...args) => {
            const out = await fn(...args);
            if (watching) {
              step += 1;
              const intruders = schedule[step] ?? [];
              watching = false;
              for (const run of intruders) pending.push(run());
              watching = true;
            }
            return out;
          },
        ]),
      );
      mock.module("node:fs/promises", () => wrapped);
      const m = await import(${JSON.stringify(LIB)});

      let n = 0;
      async function scenario(a, b) {
        const cwd = "/repo/interleave-" + n++;
        await m.claimPrRefresh(cwd);
        const claim = join(homedir(), ".claude", "tmp", m.prCacheName(cwd).replace(/\\.json$/, ".claim"));
        const old = new Date(Date.now() - m.PR_CLAIM_STALE_MS - 1000);
        await real.utimes(claim, old, old);
        const results = [];
        const intrude = () => m.claimPrRefresh(cwd).then((won) => results.push(won !== null));
        schedule = { [a]: [...(schedule[a] ?? []), intrude] };
        schedule[b] = [...(schedule[b] ?? []), intrude];
        for (const run of schedule[0] ?? []) await run();
        step = 0;
        watching = true;
        const won = await m.claimPrRefresh(cwd);
        watching = false;
        schedule = {};
        await Promise.all(pending);
        pending = [];
        results.push(won !== null, (await m.claimPrRefresh(cwd)) !== null);
        return results;
      }

      // Count the steps one claim of a stale claim takes.
      let steps = 0;
      {
        const cwd = "/repo/interleave-count";
        await m.claimPrRefresh(cwd);
        const claim = join(homedir(), ".claude", "tmp", m.prCacheName(cwd).replace(/\\.json$/, ".claim"));
        const old = new Date(Date.now() - m.PR_CLAIM_STALE_MS - 1000);
        await real.utimes(claim, old, old);
        step = 0;
        watching = true;
        await m.claimPrRefresh(cwd);
        watching = false;
        steps = step;
      }
      const bad = [];
      let pairs = 0;
      for (let a = 0; a <= steps; a++) {
        for (let b = a; b <= steps; b++) {
          pairs += 1;
          const results = await scenario(a, b);
          const wins = results.filter(Boolean).length;
          if (wins !== 1) bad.push({ a, b, results });
        }
      }
      console.log(JSON.stringify({ steps, pairs, bad }));
    `;
    const { stdout, exit } = await spawnCapture(["bun", "-e", script], {
      env: { HOME: home, USERPROFILE: home, CC_SETTINGS_HOME: undefined },
    });
    expect(exit).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    expect(out.steps).toBeGreaterThanOrEqual(3);
    expect(out.bad).toEqual([]);
  });

  test("an entry under a colliding key is not read as this directory's", async () => {
    const home = await tempDir("needs-me-collide");
    const name = prCacheName("/repo/z");
    await mkdir(join(home, ".claude", "tmp", "needs-me-prs"), { recursive: true });
    await writeFile(
      join(home, ".claude", "tmp", name),
      JSON.stringify({ cwd: "/repo/other", at: Date.now(), open: 7 }),
    );
    expect(
      await inHome(home, `console.log(JSON.stringify(await m.readPrCacheEntry("/repo/z")));`),
    ).toBe("null");
  });
});

describe("report", () => {
  const ok: Sources = {
    agents: async () => ({
      sessions: [
        {
          pid: 1,
          sessionId: "me",
          cwd: "/w/a",
          kind: "interactive",
          name: "a-b0",
          status: "busy",
        },
        {
          pid: 2,
          sessionId: "bg",
          cwd: "/w/b",
          kind: "bg",
          name: "nightly",
          status: "waiting",
          waitingFor: "permission prompt",
        },
      ],
      currentSessionId: "me",
      currentSubagents: "2 opus",
    }),
    prs: async () => [
      { number: 9, title: "pending one", state: "pending" },
      { number: 7, title: "ready one", state: "ready" },
    ],
    questions: async () => ({ kind: "ask", text: "Which form should I build?" }),
  };

  test("formats all three sections", async () => {
    const out = formatReport(await gatherReport(ok));
    expect(out).toContain("Running agents\n  a-b0: busy, /w/a (this session; subagents: 2 opus)");
    expect(out).toContain("  nightly: waiting: permission prompt, /w/b (background)");
    expect(out).toContain("Subagents are listed for this session only.");
    // Ready-to-merge PRs sort first.
    expect(out).toContain(
      "PRs waiting\n  #7 ready one: green and approved, ready to merge\n  #9 pending one: checks pending",
    );
    expect(out).toContain(
      "Questions waiting on you\n  AskUserQuestion: Which form should I build?",
    );
  });

  test("each failing source degrades to one line without touching the others", async () => {
    const report = await gatherReport({
      agents: async () => {
        throw new Error("ENOENT sessions");
      },
      prs: async () => {
        throw new Error("gh timed out after 4 s");
      },
      questions: ok.questions,
    });
    expect(report.agents).toEqual({ status: "unavailable", reason: "ENOENT sessions" });
    const out = formatReport(report);
    expect(out).toContain("Running agents: unavailable: ENOENT sessions");
    expect(out).toContain("PRs waiting: unavailable: gh timed out after 4 s");
    expect(out).toContain("AskUserQuestion: Which form should I build?");
  });

  test("empty sections say so", async () => {
    const out = formatReport(
      await gatherReport({
        agents: async () => ({ sessions: [], currentSessionId: null, currentSubagents: "" }),
        prs: async () => [],
        questions: async () => null,
      }),
    );
    expect(out).toBe(
      "Running agents\n  none\n\nPRs waiting\n  none open\n\nQuestions waiting on you\n  none",
    );
  });

  test("a prose question shows its question line", async () => {
    const out = formatReport(
      await gatherReport({
        ...ok,
        questions: async () => ({ kind: "prose", text: "Merge it?" }),
      }),
    );
    expect(out).toContain("Questions waiting on you\n  Merge it?");
  });

  test("terminal control sequences in dynamic fields are never printed raw", async () => {
    const esc = "\u001b";
    const evil = `${esc}]0;pwned\u0007${esc}[31mred${esc}[0m\u009bx\u0008`;
    const out = formatReport(
      await gatherReport({
        agents: async () => ({
          sessions: [
            {
              pid: 1,
              sessionId: "s",
              cwd: `/w/${evil}`,
              kind: evil,
              name: `name ${evil}`,
              status: evil,
              waitingFor: evil,
            },
          ],
          currentSessionId: "s",
          currentSubagents: evil,
        }),
        prs: async () => [{ number: 1, title: `title ${evil}`, state: "pending" }],
        questions: async () => ({ kind: "ask", text: `ask ${evil}` }),
      }),
    );
    expect(out).not.toMatch(/\p{Cc}(?<!\n)/u);
    expect(out).toContain("title red\\x9bx\\x08");
    const failed = formatReport(
      await gatherReport({
        agents: async () => {
          throw new Error(`boom ${evil}`);
        },
        prs: ok.prs,
        questions: ok.questions,
      }),
    );
    expect(failed).toContain("Running agents: unavailable: boom red\\x9bx\\x08");
    expect(failed).not.toContain(esc);
  });

  test("a full page of PRs says more may be open", async () => {
    const prs = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `pr ${i + 1}`,
      state: "pending" as const,
    }));
    const out = formatReport(await gatherReport({ ...ok, prs: async () => prs }));
    expect(out).toContain("  Showing the first 100; more may be open.");
  });
});

// The real sources, run as the CLI under a throwaway HOME with a fake `gh`.
async function fakeGh(body: string): Promise<string> {
  const bin = join(await tempDir("needs-me-gh"), "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return prependTestPath(bin);
}

describe.skipIf(process.platform === "win32")("needs-me CLI", () => {
  test("--json: every source unavailable degrades per section, exit 0", async () => {
    const home = await tempDir("needs-me-home");
    const { stdout, exit } = await spawnCapture(["bun", SCRIPT, "--json"], {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CODE_SESSION_ID: undefined,
        PATH: await fakeGh(
          'echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4',
        ),
      },
    });
    expect(exit).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.agents.status).toBe("unavailable");
    expect(report.prs).toEqual({
      status: "unavailable",
      reason: "To get started with GitHub CLI, please run:  gh auth login",
    });
    expect(report.questions.status).toBe("unavailable");
    expect(report.questions.reason).toContain("CLAUDE_CODE_SESSION_ID");
  });

  test("reads the session registry, the PR list and this session's transcript", async () => {
    const home = await tempDir("needs-me-home");
    const work = join(home, "work");
    const sessions = join(home, ".claude", "sessions");
    const project = join(home, ".claude", "projects", work.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(work, { recursive: true });
    await mkdir(sessions, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(
      join(sessions, `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: "sess-1",
        cwd: work,
        name: "test-b0",
        status: "idle",
      }),
    );
    await writeFile(
      join(project, "sess-1.jsonl"),
      jsonl([user("go"), assistant(ask("a1", "Ship it?"))]),
    );
    const prs = JSON.stringify([
      {
        number: 12,
        title: "feat: thing",
        reviewDecision: "APPROVED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        isDraft: false,
        mergeable: "MERGEABLE",
      },
    ]);
    const argsLog = join(home, "gh-args.log");
    const { stdout, exit } = await spawnCapture(["bun", SCRIPT], {
      cwd: work,
      env: {
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CODE_SESSION_ID: "sess-1",
        GH_ARGS_LOG: argsLog,
        PATH: await fakeGh(`echo "$*" > "$GH_ARGS_LOG"; echo '${prs}'`),
      },
    });
    expect(exit).toBe(0);
    const args = await readFile(argsLog, "utf8");
    expect(args).toContain("--limit 100");
    expect(args).toContain("isDraft");
    expect(args).toContain("mergeable");
    expect(stdout).toContain("test-b0: idle, ~/work (this session)");
    expect(stdout).toContain("#12 feat: thing: green and approved, ready to merge");
    expect(stdout).toContain("AskUserQuestion: Ship it?");
  });

  test("a hung gh is killed at the timeout", async () => {
    const cwd = await tempDir("needs-me-cwd");
    const started = Date.now();
    const { stdout } = await spawnCapture(
      [
        "bun",
        "-e",
        `const { fetchPrs } = await import(${JSON.stringify(SCRIPT)}); await fetchPrs(${JSON.stringify(cwd)}, 300).catch((e) => console.log(e.message)); process.exit(0);`,
      ],
      { env: { PATH: await fakeGh("sleep 20") } },
    );
    expect(stdout.trim()).toBe("gh timed out after 0.3 s");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test("--refresh-prs writes the open count for that directory and releases the claim", async () => {
    const home = await tempDir("needs-me-home");
    const cwd = await tempDir("needs-me-cwd");
    const claimed = await inHome(
      home,
      `console.log(await m.claimPrRefresh(${JSON.stringify(cwd)}));`,
    );
    expect(claimed).toBe("0");
    const { exit } = await spawnCapture(["bun", SCRIPT, "--refresh-prs", cwd, claimed], {
      cwd,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: await fakeGh(
          `echo '[{"number":1,"title":"a","statusCheckRollup":[]},{"number":2,"title":"b","statusCheckRollup":[]}]'`,
        ),
      },
    });
    expect(exit).toBe(0);
    const entry = JSON.parse(
      await readFile(join(home, ".claude", "tmp", prCacheName(cwd)), "utf8"),
    );
    expect(entry).toMatchObject({ cwd, open: 2 });
    const reclaimed = await inHome(
      home,
      `console.log((await m.claimPrRefresh(${JSON.stringify(cwd)})) !== null);`,
    );
    expect(reclaimed).toBe("true");
  });

  test("an unknown flag prints usage and exits 1", async () => {
    const { exit } = await spawnCapture(["bun", SCRIPT, "--nope"], { stderr: "ignore" });
    expect(exit).toBe(1);
  });
});
