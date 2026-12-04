// Time limits for the safety net's brace reading, in process so the time is the
// analysis alone: no Bun start, and the blocked-command log is stubbed out so a
// slow disk cannot fail the test.

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearGitRepositoryEnv, fixtureEnv } from "./safety-net-fixture-env.ts";

const repo = mkdtempSync(join(tmpdir(), "cc-safety-timing-"));
const spawnSync = Bun.spawnSync;
let restoreEnv: (() => void) | undefined;
beforeAll(() => {
  const env = fixtureEnv();
  restoreEnv = clearGitRepositoryEnv(process.env);
  // Bun's default spawn environment retains values present at process startup.
  Bun.spawnSync = new Proxy(spawnSync, {
    apply(target, receiver, [command, options]) {
      return Reflect.apply(
        target,
        receiver,
        Array.isArray(command) ? [command, { env, ...options }] : [{ env, ...command }],
      );
    },
  });
  expect(Bun.spawnSync(["git", "init", "-q", "-b", "feature", repo]).exitCode).toBe(0);
});
const original = { ...fs };
mock.module("node:fs/promises", () => ({ ...original, appendFile: async () => {} }));
// A module mock outlives this file: without --isolate, every later test file in
// the same process would get the no-op appendFile.
afterAll(() => {
  Bun.spawnSync = spawnSync;
  restoreEnv?.();
  rmSync(repo, { recursive: true, force: true });
  mock.module("node:fs/promises", () => original);
});

const { main: safetyNetMain } = await import("../src/hooks/safety-net.ts");
const { captureIO, HookBlocked } = await import("../src/lib/hook-runtime.ts");

type Decision = "allow" | "ask" | "block";

async function decide(cmd: string): Promise<{ decision: Decision; ms: number; cpuMs: number }> {
  const io = captureIO(
    JSON.stringify({ cwd: repo, tool_name: "Bash", tool_input: { command: cmd } }),
  );
  const cpuStarted = process.cpuUsage();
  const started = performance.now();
  let decision: Decision = "allow";
  try {
    await safetyNetMain(io);
    if (io.asks.length > 0) decision = "ask";
  } catch (error) {
    if (!(error instanceof HookBlocked)) throw error;
    decision = "block";
  }
  const ms = performance.now() - started;
  const cpu = process.cpuUsage(cpuStarted);
  return { decision, ms, cpuMs: (cpu.user + cpu.system) / 1000 };
}

// A busy machine slows every run by a different amount, so a fixed time limit
// fails a linear scan on a loaded runner. What a blowup changes is how the time
// grows with the input: each test builds the same shape at two sizes, times both
// in alternation, keeps the fastest batch at each size, and compares the two.
// The comparison uses CPU time, not wall time. Under sustained CPU contention a
// short run can finish inside one scheduler slice while a long run is preempted
// several times, so the wall-clock ratio of a linear scan grows with the load.
// Time spent descheduled does not count toward CPU time, so its ratio stays at
// the input's growth.
const MIN_RUNS = 5;
const MAX_RUNS = 100;
// Fast cases keep sampling until they have spent this long, so a scheduler stall
// of a few milliseconds cannot be the whole reading.
const SAMPLE_BUDGET_MS = 150;
// The smallest nonzero step process.cpuUsage() reports. Windows counts CPU time
// in ~15.6 ms scheduler ticks, so one fast call reads 0 or a whole tick. Each
// reading is therefore a batch of calls spanning several steps, divided by the
// call count, which keeps the per-call figure accurate at any clock resolution.
function cpuStepMs(): number {
  const deadline = performance.now() + 1000;
  let step = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const started = process.cpuUsage();
    let spent = 0;
    while (spent === 0) {
      if (performance.now() > deadline)
        throw new Error("process.cpuUsage() did not advance in 1 s");
      const cpu = process.cpuUsage(started);
      spent = cpu.user + cpu.system;
    }
    step = Math.min(step, spent / 1000);
  }
  return step;
}
const BATCH_CPU_MS = Math.max(10, 10 * cpuStepMs());
const MAX_BATCH = 1000;
// A per-call CPU reading below this is call and timer overhead, not the scan.
const FLOOR_MS = 1;
// The hook's own timeout is 5 s of wall time. A run past it is a hang, whatever
// the ratio.
const HANG_MS = 5000;
// Each test times at least 10 batches; bun's 5 s default would fail a slow runner.
const TEST_TIMEOUT_MS = 30_000;

type Sizes = readonly [small: number, large: number];

interface Scaling {
  decisions: readonly [small: Decision, large: Decision];
  small: number;
  large: number;
  // Wall time of the slowest single run, either size.
  slowest: number;
  ratio: number;
}

interface Batch {
  decision: Decision;
  // CPU time per call, averaged over the batch.
  cpuMs: number;
  // Wall time of the whole batch, and of its slowest call.
  ms: number;
  slowest: number;
}

async function batch(cmd: string): Promise<Batch> {
  const cpuStarted = process.cpuUsage();
  const started = performance.now();
  let decision: Decision = "allow";
  let slowest = 0;
  let calls = 0;
  let cpuMs = 0;
  do {
    const result = await decide(cmd);
    calls++;
    decision = result.decision;
    slowest = Math.max(slowest, result.ms);
    const cpu = process.cpuUsage(cpuStarted);
    cpuMs = (cpu.user + cpu.system) / 1000;
  } while (cpuMs < BATCH_CPU_MS && calls < MAX_BATCH && slowest <= HANG_MS);
  return { decision, cpuMs: cpuMs / calls, ms: performance.now() - started, slowest };
}

async function scaling(build: (n: number) => string, sizes: Sizes): Promise<Scaling> {
  const [smallCmd, largeCmd] = [build(sizes[0]), build(sizes[1])];
  await decide("grep KEY README.md");
  let small = Number.POSITIVE_INFINITY;
  let large = Number.POSITIVE_INFINITY;
  let slowest = 0;
  let spent = 0;
  let decisions: Scaling["decisions"] = ["allow", "allow"];
  for (let run = 0; run < MAX_RUNS && (run < MIN_RUNS || spent < SAMPLE_BUDGET_MS); run++) {
    const first = await batch(smallCmd);
    const second = await batch(largeCmd);
    small = Math.min(small, first.cpuMs);
    large = Math.min(large, second.cpuMs);
    spent += first.ms + second.ms;
    slowest = Math.max(slowest, first.slowest, second.slowest);
    decisions = [first.decision, second.decision];
    if (slowest > HANG_MS) break;
  }
  return { decisions, small, large, slowest, ratio: large / Math.max(small, FLOOR_MS) };
}

// Linear work grows with the size factor and quadratic work with its square. The
// default limit is the factor to the power of 1.5, the geometric middle: 8x for
// a 4x input, where linear reads 4x and quadratic 16x. A shape whose size is not
// the input length passes its own limit.
function expectNearLinear(result: Scaling, sizes: Sizes, limit = (sizes[1] / sizes[0]) ** 1.5) {
  const reading = `${result.small.toFixed(2)} ms -> ${result.large.toFixed(2)} ms cpu, ${result.ratio.toFixed(1)}x, limit ${limit.toFixed(1)}x`;
  expect(result.ratio, reading).toBeLessThan(limit);
  // The slowest single run, not the fastest: one hung run is a failure even when
  // the others were quick.
  expect(result.slowest, reading).toBeLessThan(HANG_MS);
}

describe("TS safety-net — zsh glob groups stay bounded in time", () => {
  // Each `(` after a space looks back for the word in front of it, not at the
  // whole line before it. At 128 KB a linear scan takes about 160 ms locally and
  // a quadratic one about 4.6 s.
  test(
    "many groups after spaces",
    async () => {
      const sizes: Sizes = [4000, 16000];
      expectNearLinear(await scaling((n) => `git log ${"a (b c) ".repeat(n)}`, sizes), sizes);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("TS safety-net — alias table defaults stay bounded in time", () => {
  // Each `${aliases[` reads ahead no further than the next one. A quadratic
  // read takes about 2 s at 20000 of them.
  test(
    "many unclosed defaults",
    async () => {
      const sizes: Sizes = [5000, 20000];
      expectNearLinear(await scaling((n) => `: ${"${aliases[".repeat(n)}`, sizes), sizes);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("TS safety-net — brace expansion stays bounded in time", () => {
  const nested = (n: number) => `${"{".repeat(n)}${"{a,b}".repeat(6)}`;

  // braceExpand serves the push rule and the command word. It gives up on a word
  // longer than 2000 characters or with more than 64 `{` instead of reading ahead
  // from each `{`, which is quadratic, and the hook then asks. The `ask` below
  // shows the timed run reached that give-up. Sizes are far past both limits: a
  // word that long takes seconds without them.
  const expanded: Sizes = [4000, 16000];
  for (const [name, build] of [
    ["unclosed braces in a push", (n: number) => `git push origin ${nested(n)}`],
    ["unclosed braces behind a nested git push", (n: number) => `ls git push origin ${nested(n)}`],
    ["unclosed braces in the command word", (n: number) => `${nested(n)} x`],
  ] as const) {
    test(
      name,
      async () => {
        const result = await scaling(build, expanded);
        expectNearLinear(result, expanded);
        expect(result.decisions).toEqual(["ask", "ask"]);
      },
      TEST_TIMEOUT_MS,
    );
  }

  // The scan's own brace reader blocks a word with more than 128 bare `{`, before
  // anything else reads it. Sizes stay under that count, so the `allow` below
  // shows the timed run read every brace.
  const scanned: Array<[string, (n: number) => string, Sizes]> = [
    ["one word of unclosed braces", (n) => `grep KEY ${nested(n)}`, [30, 120]],
    [
      "twenty words of unclosed braces",
      (n) => `grep KEY ${Array(20).fill(nested(n)).join(" ")}`,
      [20, 80],
    ],
  ];
  for (const [name, build, sizes] of scanned) {
    test(
      name,
      async () => {
        const result = await scaling(build, sizes);
        expectNearLinear(result, sizes);
        expect(result.decisions).toEqual(["allow", "allow"]);
      },
      TEST_TIMEOUT_MS,
    );
  }

  // The scan stops a list that makes more than 1024 words. Uncapped, each extra
  // `{a,b}` doubles the work: 16 of them cost 16 times as much as 12.
  test(
    "a list that makes too many words",
    async () => {
      const groups: Sizes = [12, 16];
      const result = await scaling((n) => `cat ${"{a,b}".repeat(n)}`, groups);
      expectNearLinear(result, groups, 8);
      expect(result.decisions).toEqual(["block", "block"]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("TS safety-net — line continuations stay bounded in time", () => {
  // The scanner steps over each backslash-newline instead of cutting it out of
  // the text, which would copy the whole line once per continuation. At 512 KB
  // the first takes about 250 ms locally and the copying one about 5 s.
  test(
    "many continuations, then a command to block",
    async () => {
      const sizes: Sizes = [32000, 128000];
      const result = await scaling((n) => `${"a \\\n".repeat(n)}x\ngit stash clear`, sizes);
      expectNearLinear(result, sizes);
      expect(result.decisions).toEqual(["block", "block"]);
    },
    TEST_TIMEOUT_MS,
  );
});

// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion
describe("TS safety-net — operators inside ${...} stay bounded in time", () => {
  // Each `;`, `&` or `|` inside a `${` checks that a `}` can still close it
  // against one index found up front. Searching the rest of the line at each
  // one is quadratic: at 512 KB about 400 ms locally against about 12.6 s.
  test(
    "many operators in one expansion",
    async () => {
      const sizes: Sizes = [43000, 172000];
      const result = await scaling((n) => `echo \${x:-${"a;|".repeat(n)}}`, sizes);
      expectNearLinear(result, sizes);
      expect(result.decisions).toEqual(["allow", "allow"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "many words starting with # in one expansion",
    async () => {
      const sizes: Sizes = [43000, 172000];
      const result = await scaling((n) => `echo \${x:-${"a #".repeat(n)}}`, sizes);
      expectNearLinear(result, sizes);
      expect(result.decisions).toEqual(["allow", "allow"]);
    },
    TEST_TIMEOUT_MS,
  );
});
