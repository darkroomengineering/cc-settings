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

describe("TS safety-net — zsh glob groups stay bounded in time", () => {
  // Each `(` after a space looks back for the word in front of it, not at the
  // whole line before it. At 128 KB a linear scan takes about 160 ms locally and
  // a quadratic one about 4.6 s, so the limit leaves room for a slow CI runner.
  test("many groups after spaces", async () => {
    await decide("grep KEY README.md");
    const { ms } = await decide(`git log ${"a (b c) ".repeat(16000)}`);
    expect(ms).toBeLessThan(2500);
  });
});

describe("TS safety-net — alias table defaults stay bounded in time", () => {
  // Each `${aliases[` reads ahead no further than the next one. A quadratic
  // read takes about 2 s here.
  test("many unclosed defaults", async () => {
    await decide("grep KEY README.md");
    const { ms } = await decide(`: ${"${aliases[".repeat(20000)}`);
    expect(ms).toBeLessThan(500);
  });
});

describe("TS safety-net — brace expansion stays bounded in time", () => {
  const nested = `${"{".repeat(1000)}${"{a,b}".repeat(6)}`;

  for (const [name, cmd] of [
    ["one word of unclosed braces", `grep KEY ${nested}`],
    ["twenty words of unclosed braces", `grep KEY ${Array(20).fill(nested).join(" ")}`],
    ["a list that makes too many words", `cat ${"{a,b}".repeat(12)}`],
    // braceExpand serves the push rule and the command word.
    ["unclosed braces in a push", `git push origin ${nested}`],
    ["unclosed braces behind a nested git push", `ls git push origin ${nested}`],
    ["unclosed braces in the command word", `${nested} x`],
  ] as const) {
    test(name, async () => {
      await decide("grep KEY README.md");
      const { decision, ms } = await decide(cmd);
      expect(["block", "ask"]).toContain(decision);
      expect(ms).toBeLessThan(100);
    });
  }
});

describe("TS safety-net — line continuations stay bounded in time", () => {
  // The scanner steps over each backslash-newline instead of cutting it out of
  // the text, which would copy the whole line once per continuation. At 512 KB
  // the first takes about 250 ms locally and the copying one about 5 s.
  test("many continuations, then a command to block", async () => {
    await decide("grep KEY README.md");
    const { decision, ms } = await decide(`${"a \\\n".repeat(128000)}x\ngit stash clear`);
    expect(decision).toBe("block");
    expect(ms).toBeLessThan(2500);
  });
});

// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion
describe("TS safety-net — operators inside ${...} stay bounded in time", () => {
  // Each `;`, `&` or `|` inside a `${` checks that a `}` can still close it
  // against one index found up front. Searching the rest of the line at each
  // one is quadratic: at 512 KB about 400 ms locally against about 12.6 s.
  test("many operators in one expansion", async () => {
    await decide("grep KEY README.md");
    const { decision, ms } = await decide(`echo \${x:-${"a;|".repeat(172000)}}`);
    expect(decision).toBe("allow");
    expect(ms).toBeLessThan(2500);
  });
});
