// Time limits for the safety net's brace reading, in process so the time is the
// analysis alone: no Bun start, and the blocked-command log is stubbed out so a
// slow disk cannot fail the test.

import { afterAll, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs/promises";

const original = { ...fs };
mock.module("node:fs/promises", () => ({ ...original, appendFile: async () => {} }));
// A module mock outlives this file: without --isolate, every later test file in
// the same process would get the no-op appendFile.
afterAll(() => {
  mock.module("node:fs/promises", () => original);
});

const { main: safetyNetMain } = await import("../src/hooks/safety-net.ts");
const { captureIO, HookBlocked } = await import("../src/lib/hook-runtime.ts");

type Decision = "allow" | "ask" | "block";

async function decide(cmd: string): Promise<{ decision: Decision; ms: number }> {
  const io = captureIO(JSON.stringify({ tool_name: "Bash", tool_input: { command: cmd } }));
  const started = performance.now();
  let decision: Decision = "allow";
  try {
    await safetyNetMain(io);
    if (io.asks.length > 0) decision = "ask";
  } catch (error) {
    if (!(error instanceof HookBlocked)) throw error;
    decision = "block";
  }
  return { decision, ms: performance.now() - started };
}

// A busy machine slows every run by a different amount, so a fixed time limit
// fails a linear scan on a loaded runner. What a blowup changes is how the time
// grows with the input: each test builds the same shape at two sizes, times both
// in alternation, keeps the fastest run at each size (load only adds time, so the
// minimum is the reading closest to an idle machine), and compares the two.
const MIN_RUNS = 5;
const MAX_RUNS = 100;
// Fast cases keep sampling until they have spent this long, so a scheduler stall
// of a few milliseconds cannot be the whole reading.
const SAMPLE_BUDGET_MS = 150;
// A reading below this is call and timer overhead, not the scan.
const FLOOR_MS = 1;
// The hook's own timeout is 5 s. A run past it is a hang, whatever the ratio.
const HANG_MS = 5000;
// Each test times about 20 runs; bun's 5 s default would fail a slow runner.
const TEST_TIMEOUT_MS = 30_000;

type Sizes = readonly [small: number, large: number];

interface Scaling {
  decision: Decision;
  small: number;
  large: number;
  ratio: number;
}

async function scaling(build: (n: number) => string, sizes: Sizes): Promise<Scaling> {
  const [smallCmd, largeCmd] = [build(sizes[0]), build(sizes[1])];
  await decide("grep KEY README.md");
  let small = Number.POSITIVE_INFINITY;
  let large = Number.POSITIVE_INFINITY;
  let spent = 0;
  let decision: Decision = "allow";
  for (let run = 0; run < MAX_RUNS && (run < MIN_RUNS || spent < SAMPLE_BUDGET_MS); run++) {
    const first = await decide(smallCmd);
    const second = await decide(largeCmd);
    small = Math.min(small, first.ms);
    large = Math.min(large, second.ms);
    spent += first.ms + second.ms;
    decision = second.decision;
    if (second.ms > HANG_MS) break;
  }
  return { decision, small, large, ratio: large / Math.max(small, FLOOR_MS) };
}

// Linear work grows with the size factor and quadratic work with its square. The
// default limit is the factor to the power of 1.5, the geometric middle: 8x for
// a 4x input, where linear reads 4x and quadratic 16x. A shape whose size is not
// the input length passes its own limit.
function expectNearLinear(result: Scaling, sizes: Sizes, limit = (sizes[1] / sizes[0]) ** 1.5) {
  const reading = `${result.small.toFixed(2)} ms -> ${result.large.toFixed(2)} ms, ${result.ratio.toFixed(1)}x, limit ${limit.toFixed(1)}x`;
  expect(result.ratio, reading).toBeLessThan(limit);
  expect(result.large, reading).toBeLessThan(HANG_MS);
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
  // braceExpand gives up on a word with more than 64 `{` instead of reading
  // ahead from each. Sizes sit above that count and below the 2000-character
  // word limit, so the scan under test is the one that runs.
  const nested = (n: number) => `${"{".repeat(n)}${"{a,b}".repeat(6)}`;
  const braces: Sizes = [250, 1000];

  for (const [name, build] of [
    ["one word of unclosed braces", (n: number) => `grep KEY ${nested(n)}`],
    [
      "twenty words of unclosed braces",
      (n: number) => `grep KEY ${Array(20).fill(nested(n)).join(" ")}`,
    ],
    // braceExpand serves the push rule and the command word.
    ["unclosed braces in a push", (n: number) => `git push origin ${nested(n)}`],
    ["unclosed braces behind a nested git push", (n: number) => `ls git push origin ${nested(n)}`],
    ["unclosed braces in the command word", (n: number) => `${nested(n)} x`],
  ] as const) {
    test(
      name,
      async () => {
        const result = await scaling(build, braces);
        expect(["block", "ask"]).toContain(result.decision);
        expectNearLinear(result, braces);
      },
      TEST_TIMEOUT_MS,
    );
  }

  // A list that makes too many words stops at 64 words. Uncapped, each extra
  // `{a,b}` doubles the work: 16 of them cost 16 times as much as 12.
  test(
    "a list that makes too many words",
    async () => {
      const groups: Sizes = [12, 16];
      const result = await scaling((n) => `cat ${"{a,b}".repeat(n)}`, groups);
      expect(["block", "ask"]).toContain(result.decision);
      expectNearLinear(result, groups, 8);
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
      expect(result.decision).toBe("block");
      expectNearLinear(result, sizes);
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
      expect(result.decision).toBe("allow");
      expectNearLinear(result, sizes);
    },
    TEST_TIMEOUT_MS,
  );
});
