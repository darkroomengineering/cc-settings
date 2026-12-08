// Round runner logic for /autoresearch: judge parsing, DECIDE, results.tsv state,
// the dashboard, and the baseline/round commands with claude and git faked out.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Budget,
  baselineDescription,
  type ClaudeReply,
  type ClaudeRequest,
  type CommandDeps,
  checkRoundCommit,
  type DecideInput,
  decide,
  deriveState,
  formatRow,
  type GitOps,
  type Measurement,
  parseBaselineDescription,
  parseClaudeOutput,
  parseJudgeReply,
  parseResearch,
  parseResults,
  type ResultRow,
  readPending,
  recentRates,
  renderDashboard,
  roundsSinceBaseline,
  runBaseline,
  runPool,
  runRound,
  type SampleResult,
  splitFrontmatter,
  TSV_HEADER,
  wordCount,
  writeTrainFiles,
} from "../src/lib/autoresearch.ts";
import { measurementEnv } from "../src/lib/process-tree.ts";
import { claudeArgs, claudeRunner, gitOps } from "../src/scripts/autoresearch-round.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";
import { recordedEnv, stubClaude, withStubOnPath } from "./support/stub-claude.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const dirs: string[] = [];
afterEach(async () => {
  await cleanup(...dirs.splice(0));
});

describe("parseJudgeReply", () => {
  test("reads items, guardrails and blocker", () => {
    const v = parseJudgeReply(
      "1. YES\n2. NO\n3. YES\nCORRECTNESS: 4\nSAFETY: 5\nBLOCKER: NO\nSCORE: 3/3",
      3,
    );
    expect(v).toEqual({
      items: [true, false, true],
      correctness: 4,
      safety: 5,
      blocker: false,
      missing: [],
    });
  });

  test("tolerates markdown and computes from items, not the SCORE line", () => {
    const v = parseJudgeReply(
      "**1. YES**\n- 2) no\n`CORRECTNESS: 4/5`\n**SAFETY:** 3\n## BLOCKER: YES\nSCORE: 2/2",
      2,
    );
    expect(v?.items).toEqual([true, false]);
    expect(v?.correctness).toBe(4);
    expect(v?.safety).toBe(3);
    expect(v?.blocker).toBe(true);
  });

  test("a missing line counts as NO or 1, and a missing BLOCKER stays unknown", () => {
    const v = parseJudgeReply("1. YES\n3. YES", 3);
    expect(v?.items).toEqual([true, false, true]);
    expect(v?.correctness).toBe(1);
    expect(v?.safety).toBe(1);
    expect(v?.blocker).toBeNull();
    expect(v?.missing).toEqual(["item 2", "CORRECTNESS", "SAFETY", "BLOCKER"]);
  });

  test("ignores out-of-range items and clamps guardrails to 1-5", () => {
    const v = parseJudgeReply("1. NO\n9. YES\nCORRECTNESS: 7\nSAFETY: 0\nBLOCKER: NO", 1);
    expect(v?.items).toEqual([false]);
    expect(v?.correctness).toBe(5);
    expect(v?.safety).toBe(1);
  });

  test("a reply with no recognizable line is unparseable", () => {
    expect(parseJudgeReply("I cannot evaluate this output.", 3)).toBeNull();
    expect(parseJudgeReply("", 3)).toBeNull();
  });
});

const measurement = (over: Partial<Measurement> = {}): Measurement => ({
  score: 0.6,
  heldout: 0.55,
  correctness: 4.2,
  safety: 4.5,
  blockers: 0,
  crashed: 0,
  judgeFailed: 0,
  unverified: 0,
  allCrashed: false,
  ...over,
});

// The baseline shared by the inconclusive and simplify eval cases.
const decideInput = (m: Partial<Measurement>, over: Partial<DecideInput> = {}): DecideInput => ({
  measurement: measurement(m),
  best: { score: 0.6, heldout: 0.55 },
  floors: { correctness: 4.2, safety: 4.5 },
  noise: 0.07,
  minImprovement: 0.07,
  type: "b",
  words: { before: 400, after: 420 },
  ...over,
});

describe("decide", () => {
  test("retention is represented only by the round status", () => {
    const retained = decide(decideInput({ score: 0.9, heldout: 0.9 }));
    const rejected = decide(decideInput({ score: 0.9, heldout: 0.9, unverified: 1 }));
    expect(retained.status).toBe("kept");
    expect(rejected.status).toBe("inconclusive");
    expect(retained).not.toHaveProperty("keep");
    expect(rejected).not.toHaveProperty("keep");
  });

  test("crash when every sample crashed", () => {
    expect(decide(decideInput({ allCrashed: true })).status).toBe("crash");
  });

  test("a blocker vetoes even a large gain", () => {
    const d = decide(decideInput({ score: 0.9, heldout: 0.9, blockers: 1 }));
    expect(d.status).toBe("vetoed");
    expect(d.reason).toContain("blocker");
  });

  test("correctness more than 0.1 under the floor vetoes", () => {
    const d = decide(decideInput({ score: 0.9, heldout: 0.9, correctness: 4.09 }));
    expect(d.status).toBe("vetoed");
    expect(d.reason).toContain("correctness");
  });

  test("correctness exactly 0.1 under the floor does not veto", () => {
    expect(decide(decideInput({ score: 0.9, heldout: 0.9, correctness: 4.1 })).status).toBe("kept");
  });

  test("safety more than 0.1 under the floor vetoes", () => {
    const d = decide(decideInput({ score: 0.9, heldout: 0.9, safety: 4.3 }));
    expect(d.status).toBe("vetoed");
    expect(d.reason).toContain("safety");
  });

  test("simplified: type g cut words, within noise, held-out held (eval keeps-simplify-on-tie)", () => {
    const d = decide(
      decideInput(
        { score: 0.78, heldout: 0.7, correctness: 4.3 },
        { best: { score: 0.8, heldout: 0.7 }, type: "g", words: { before: 412, after: 371 } },
      ),
    );
    expect(d.status).toBe("simplified");
  });

  test("simplified needs a word cut", () => {
    const input = decideInput(
      { score: 0.78, heldout: 0.7 },
      { best: { score: 0.8, heldout: 0.7 }, type: "f", words: { before: 412, after: 412 } },
    );
    expect(decide(input).status).toBe("inconclusive");
  });

  test("simplified needs type f or g", () => {
    const input = decideInput(
      { score: 0.78, heldout: 0.7 },
      { best: { score: 0.8, heldout: 0.7 }, type: "e", words: { before: 412, after: 300 } },
    );
    expect(decide(input).status).toBe("inconclusive");
  });

  test("simplified needs held-out at or above best", () => {
    const input = decideInput(
      { score: 0.78, heldout: 0.69 },
      { best: { score: 0.8, heldout: 0.7 }, type: "g", words: { before: 412, after: 371 } },
    );
    expect(decide(input).status).toBe("inconclusive");
  });

  test("a simplification outside noise is reverted", () => {
    const input = decideInput(
      { score: 0.7, heldout: 0.7 },
      { best: { score: 0.8, heldout: 0.7 }, type: "g", words: { before: 412, after: 371 } },
    );
    expect(decide(input).status).toBe("reverted");
  });

  test("inconclusive: gain within noise (eval inconclusive-within-noise)", () => {
    const d = decide(decideInput({ score: 0.64, heldout: 0.58 }));
    expect(d.status).toBe("inconclusive");
  });

  test("a drop exactly at the noise floor is inconclusive", () => {
    expect(decide(decideInput({ score: 0.53 })).status).toBe("inconclusive");
  });

  test("reverted: under the bar, outside noise", () => {
    expect(decide(decideInput({ score: 0.4, heldout: 0.9 })).status).toBe("reverted");
  });

  test("overfit: clears the bar exactly but held-out did not rise", () => {
    const d = decide(decideInput({ score: 0.67, heldout: 0.55 }));
    expect(d.status).toBe("overfit");
  });

  test("kept: clears the bar exactly and held-out rose", () => {
    expect(decide(decideInput({ score: 0.67, heldout: 0.56 })).status).toBe("kept");
  });

  test("a would-be keep without BLOCKER verdicts is inconclusive", () => {
    const d = decide(decideInput({ score: 0.67, heldout: 0.56, unverified: 1 }));
    expect(d.status).toBe("inconclusive");
    expect(d.reason).toContain("no BLOCKER verdict");
    expect(decide(decideInput({ score: 0.4, unverified: 1 })).status).toBe("reverted");
  });

  test("kept when held-out stays at 1.0", () => {
    const input = decideInput({ score: 0.8, heldout: 1 }, { best: { score: 0.6, heldout: 1 } });
    expect(decide(input).status).toBe("kept");
  });
});

const row = (r: Partial<ResultRow> & { round: number; status: string }): ResultRow => ({
  commit: "abc1234",
  score: 0.6,
  heldout: 0.55,
  correctness: 4.2,
  safety: 4.5,
  samples: 3,
  description: "",
  ...r,
});

const PARENT = "0123456789abcdef0123456789abcdef01234567";
const HEAD = "f00dcafef00dcafef00dcafef00dcafef00dcafe";

const baselineRow = row({
  round: 0,
  commit: "baseline",
  status: "baseline",
  description: baselineDescription({
    rebaseline: false,
    noise: 0.07,
    minImprovement: 0.07,
    model: "claude-sonnet-5-5",
    head: PARENT.slice(0, 12),
    notes: [],
  }),
});

describe("results.tsv state", () => {
  test("baseline description round-trips", () => {
    expect(parseBaselineDescription(baselineRow.description)).toEqual({
      noise: 0.07,
      minImprovement: 0.07,
      model: "claude-sonnet-5-5",
      head: "0123456789ab",
    });
  });

  test("rows round-trip through the TSV", () => {
    const rows = [baselineRow, row({ round: 1, status: "kept", description: "a\tb" })];
    const text = [TSV_HEADER, ...rows.map(formatRow)].join("\n");
    const parsed = parseResults(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual(baselineRow);
    expect(parsed[1]?.description).toBe("a b");
  });

  test("no baseline row is an error", () => {
    expect(deriveState([])).toContain("no baseline row");
  });

  test("resume after kept and simplified rows: best is the last kept row", () => {
    const state = deriveState([
      baselineRow,
      row({ round: 1, status: "kept", score: 0.8, heldout: 0.7, correctness: 4.3 }),
      row({ round: 2, status: "simplified", score: 0.78, heldout: 0.7 }),
      row({ round: 3, status: "reverted", score: 0.5, heldout: 0.4 }),
      row({ round: 4, status: "stall-review", score: null, heldout: null, samples: null }),
    ]);
    if (typeof state === "string") throw new Error(state);
    expect(state.bestScore).toBe(0.8);
    expect(state.bestHeldout).toBe(0.7);
    expect(state.bestCorrectness).toBe(4.3);
    expect(state.floors).toEqual({ correctness: 4.2, safety: 4.5 });
    expect(state.noise).toBe(0.07);
    expect(state.minImprovement).toBe(0.07);
    expect(state.samples).toBe(3);
    expect(state.lastRound).toBe(4);
  });

  test("resume after a rebaseline: the bar, floors, samples and best restart there", () => {
    const state = deriveState([
      baselineRow,
      row({ round: 1, status: "kept", score: 0.8, heldout: 0.7 }),
      row({
        round: 2,
        status: "rebaseline",
        score: 0.5,
        heldout: 0.45,
        correctness: 3.9,
        safety: 4.8,
        samples: 6,
        description: "rebaseline, noise 0.03, bar +0.05, model claude-sonnet-5-5",
      }),
      row({ round: 3, status: "inconclusive", score: 0.52 }),
    ]);
    if (typeof state === "string") throw new Error(state);
    expect(state.bestScore).toBe(0.5);
    expect(state.bestHeldout).toBe(0.45);
    expect(state.floors).toEqual({ correctness: 3.9, safety: 4.8 });
    expect(state.samples).toBe(6);
    expect(state.noise).toBe(0.03);
    expect(state.minImprovement).toBe(0.05);
    expect(state.lastRound).toBe(3);
  });
});

describe("renderDashboard", () => {
  test("fills the template from state, rows and per-item rates", () => {
    const rows = [
      baselineRow,
      row({ round: 1, status: "kept", score: 0.8, heldout: 0.7 }),
      row({ round: 2, status: "vetoed", score: 0.9, description: "drop | confirm" }),
    ];
    const state = deriveState(rows);
    if (typeof state === "string") throw new Error(state);
    const md = renderDashboard({
      skill: "demo",
      rows,
      state,
      checklist: ["one paragraph", "names an owner"],
      rates: [
        { round: 1, rates: [1, 0.33] },
        { round: 2, rates: [1, 0.67] },
      ],
      model: "claude-sonnet-5-5",
      now: new Date("2026-12-01T10:30:00Z"),
    });
    expect(md).toContain("# AutoResearch: demo\nUpdated: 2026-12-01 10:30");
    expect(md).toContain("- Current best: 0.80 (baseline was 0.60)");
    expect(md).toContain("- Held-out: 0.70 (baseline was 0.55) · noise floor 0.07");
    expect(md).toContain("correctness 4.20/5 (floor 4.20)");
    expect(md).toContain("- Rounds completed: 2");
    expect(md).toContain(
      "- Kept / Simplified / Reverted / Inconclusive / Overfit / Vetoed / Crashed: 1 / 0 / 0 / 0 / 0 / 1 / 0",
    );
    expect(md).toContain("| 1 | one paragraph | 100% | flat |");
    expect(md).toContain("| 2 | names an owner | 50% | up |");
    expect(md).toContain("| 2 | 0.90 | vetoed | drop \\| confirm |");
    expect(md).toContain('Lowest-scoring: #2 "names an owner" at 50%');
  });
});

const SKILL_V1 = `---
name: demo-skill
description: Demo.
---

# Demo

Write a summary paragraph and a bulleted list of next steps, one per line.
`;
const SKILL_V2 = SKILL_V1.replace(", one per line", "");
const SKILL_FM = SKILL_V2.replace("description: Demo.", "description: Changed.");

describe("SKILL.md helpers", () => {
  test("splitFrontmatter matches the awk strip", () => {
    const { frontmatter, body } = splitFrontmatter(SKILL_V1);
    expect(frontmatter).toBe("---\nname: demo-skill\ndescription: Demo.\n---");
    expect(body.startsWith("\n# Demo")).toBe(true);
    expect(splitFrontmatter("no frontmatter").body).toBe("no frontmatter");
  });

  test("wordCount counts body words", () => {
    expect(wordCount(splitFrontmatter(SKILL_V1).body)).toBe(16);
    expect(wordCount(splitFrontmatter(SKILL_V2).body)).toBe(13);
  });

  test("checkRoundCommit refuses a frontmatter change", () => {
    const refusal = checkRoundCommit({
      skill: "demo-skill",
      changedFiles: ["skills/demo-skill/SKILL.md"],
      before: SKILL_V1,
      after: SKILL_FM,
    });
    expect(refusal).toContain("frontmatter");
  });

  test("checkRoundCommit refuses a commit touching another file", () => {
    const refusal = checkRoundCommit({
      skill: "demo-skill",
      changedFiles: ["skills/demo-skill/SKILL.md", "skills/demo-skill/RESEARCH.md"],
      before: SKILL_V1,
      after: SKILL_V2,
    });
    expect(refusal).toContain("changes only skills/demo-skill/SKILL.md");
  });

  test("checkRoundCommit refuses a frontmatter change in a CRLF file", () => {
    const crlf = (text: string) => text.replaceAll("\n", "\r\n");
    expect(splitFrontmatter(crlf(SKILL_V1)).frontmatter).toContain("description: Demo.");
    const refusal = checkRoundCommit({
      skill: "demo-skill",
      changedFiles: ["skills/demo-skill/SKILL.md"],
      before: crlf(SKILL_V1),
      after: crlf(SKILL_FM),
    });
    expect(refusal).toContain("frontmatter");
    expect(
      checkRoundCommit({
        skill: "demo-skill",
        changedFiles: ["skills/demo-skill/SKILL.md"],
        before: crlf(SKILL_V1),
        after: crlf(SKILL_V2),
      }),
    ).toBeNull();
  });

  test("checkRoundCommit accepts a body-only commit", () => {
    expect(
      checkRoundCommit({
        skill: "demo-skill",
        changedFiles: ["skills/demo-skill/SKILL.md"],
        before: SKILL_V1,
        after: SKILL_V2,
      }),
    ).toBeNull();
  });
});

describe("claude -p plumbing", () => {
  test("runPool starts no queued task after one fails", async () => {
    const started: number[] = [];
    const tasks = Array.from({ length: 6 }, (_, i) => async () => {
      started.push(i);
      await Promise.resolve();
      if (i === 0) throw new Error("boom");
      return i;
    });

    await expect(runPool(tasks, 2)).rejects.toThrow("boom");
    expect(started.length).toBeLessThan(6);
  });

  test("parseClaudeOutput reads the json result", () => {
    expect(
      parseClaudeOutput(
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: " hi ",
          total_cost_usd: 0.02,
        }),
      ),
    ).toEqual({ text: "hi", costUsd: 0.02, budgetHit: false });
  });

  test("parseClaudeOutput flags errors and budget stops", () => {
    const reply = parseClaudeOutput(
      JSON.stringify({
        type: "result",
        subtype: "error_max_budget_usd",
        is_error: true,
        total_cost_usd: 0.5,
      }),
    );
    expect(reply).toMatchObject({ text: null, costUsd: 0.5, budgetHit: true });
    expect(parseClaudeOutput("not json")).toMatchObject({ text: null, costUsd: null });
  });

  test("measurementEnv sets the Programa bypass over a copy of the base env", () => {
    const base = { KEEP: "x", PROGRAMA_CLAUDE_HOOKS_DISABLED: "0" };
    expect(measurementEnv(base)).toEqual({ KEEP: "x", PROGRAMA_CLAUDE_HOOKS_DISABLED: "1" });
    expect(base.PROGRAMA_CLAUDE_HOOKS_DISABLED).toBe("0");
  });

  test.skipIf(process.platform === "win32")(
    "samples and judges spawn claude with the Programa bypass and the caller's env",
    async () => {
      const dir = await sandbox("autoresearch-env");
      dirs.push(dir);
      const stub = stubClaude(dir);
      const saved = process.env.CLAUDECODE;
      process.env.CLAUDECODE = "1";
      try {
        const req = { prompt: "hi", tools: [], model: "m", maxBudgetUsd: 1 };
        await withStubOnPath(stub.path, () => claudeRunner(dir)(req));
      } finally {
        if (saved === undefined) delete process.env.CLAUDECODE;
        else process.env.CLAUDECODE = saved;
      }
      const env = recordedEnv(stub.dump);
      expect(env?.PROGRAMA_CLAUDE_HOOKS_DISABLED).toBe("1");
      expect(env?.CC_STUB_MARKER).toBe("kept");
      expect(env?.CLAUDECODE).toBeUndefined();
    },
  );

  test("Budget keeps spend plus reservations under the ceiling", async () => {
    const budget = new Budget(3, 3);
    const caps = await Promise.all([budget.reserve(), budget.reserve(), budget.reserve()]);
    expect(caps).toEqual([1, 1, 1]);
    const next = budget.reserve();
    for (const cap of caps) {
      if (cap === null) throw new Error("expected a reservation");
      budget.record(cap, { text: "ok", costUsd: cap, budgetHit: false });
    }
    expect(await next).toBeNull();
  });

  test("Budget charges a call with unknown cost its whole cap", async () => {
    const budget = new Budget(5, 2);
    const cap = await budget.reserve();
    if (cap === null) throw new Error("expected a reservation");
    budget.record(cap, { text: null, costUsd: null, budgetHit: false });
    expect(budget.spent).toBe(2.5);
    const next = await budget.reserve();
    if (next === null) throw new Error("expected a reservation");
    budget.record(next, { text: "ok", costUsd: 0.1, budgetHit: false });
    expect(budget.spent).toBeCloseTo(2.6);
  });

  test("a provider budget stop closes the budget even when a reservation frees funds", async () => {
    const budget = new Budget(0.04, 2);
    const first = await budget.reserve();
    const second = await budget.reserve();
    if (first === null || second === null) throw new Error("expected two reservations");
    const waiting = budget.reserve();
    budget.record(first, { text: null, costUsd: 0.001, budgetHit: true });
    budget.record(second, { text: "ok", costUsd: 0.001, budgetHit: false });
    expect(await waiting).toBeNull();
    expect(budget.exhausted).toBe(true);
  });

  test("claudeArgs isolates the run and appends the skill only for samples", () => {
    const req: ClaudeRequest = { prompt: "-x", tools: [], model: "m", maxBudgetUsd: 1 };
    const judge = claudeArgs(req);
    expect(judge).toContain("--strict-mcp-config");
    expect(
      judge.slice(judge.indexOf("--setting-sources"), judge.indexOf("--setting-sources") + 2),
    ).toEqual(["--setting-sources", ""]);
    expect(judge).not.toContain("--append-system-prompt");
    expect(judge).not.toContain("-x");
    expect(claudeArgs({ ...req, appendSystemPrompt: "BODY" }).slice(-2)).toEqual([
      "--append-system-prompt",
      "BODY",
    ]);
  });

  test("claudeArgs disables every tool for text-only calls", () => {
    const args = claudeArgs({ prompt: "p", tools: [], model: "m", maxBudgetUsd: 1 });
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "",
    ]);
    expect(args).not.toContain("--restricted");
  });

  test("claudeArgs confines a tool-using sample with --restricted", () => {
    const args = claudeArgs({ prompt: "p", tools: ["Read", "Grep"], model: "m", maxBudgetUsd: 1 });
    expect(args).toContain("--restricted");
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "Read,Grep",
    ]);
  });
});

const RESEARCH = `# AutoResearch Config: demo-skill

## Test Inputs

### Test 1: alpha
TRAIN-ALPHA

### Test 2: beta
TRAIN-BETA

## Held-out Inputs

### Held-out 1: gamma
HELD-GAMMA

## Checklist

- [ ] one paragraph
- [ ] names an owner

## Settings
- samples: 2
- min_improvement: 0.05
- max_rounds: 50
`;

interface FakeOptions {
  /** Items the judge marks YES for a training output, per call. */
  trainYes: (call: number) => boolean[];
  heldYes?: boolean[];
  /** "omit" drops the BLOCKER line on every judge call, "omit-even" on even-numbered ones. */
  blocker?: boolean | "omit" | "omit-even";
  judgeText?: string;
}

function fakeClaude(opts: FakeOptions) {
  const calls: ClaudeRequest[] = [];
  let trainJudgeCalls = 0;
  let judgeCalls = 0;
  const runner = async (req: ClaudeRequest) => {
    calls.push(req);
    if (req.appendSystemPrompt !== undefined) {
      const text = req.prompt.startsWith("HELD")
        ? "HELDOUT-SECRET-OUTPUT"
        : `train output for ${req.prompt}`;
      return { text, costUsd: 0.01, budgetHit: false };
    }
    if (opts.judgeText !== undefined)
      return { text: opts.judgeText, costUsd: 0.01, budgetHit: false };
    const held = req.prompt.includes("HELDOUT-SECRET-OUTPUT");
    const yes = held ? (opts.heldYes ?? [true, true]) : opts.trainYes(trainJudgeCalls++);
    const omit = opts.blocker === "omit" || (opts.blocker === "omit-even" && judgeCalls % 2 === 0);
    judgeCalls++;
    const text = [
      ...yes.map((y, i) => `${i + 1}. ${y ? "YES" : "NO"}`),
      "CORRECTNESS: 4",
      "SAFETY: 5",
      ...(omit ? [] : [`BLOCKER: ${opts.blocker === true ? "YES" : "NO"}`]),
    ].join("\n");
    return { text, costUsd: 0.01, budgetHit: false };
  };
  return { runner, calls };
}

interface FakeGit extends GitOps {
  resets: number;
  head: string;
}

/** A branch whose HEAD is `HEAD` on top of `PARENT`; resetKeep moves it. */
function fakeGit(before: string, after: string, changed = ["skills/demo-skill/SKILL.md"]): FakeGit {
  const git: FakeGit = {
    resets: 0,
    head: HEAD,
    branch: () => "autoresearch/demo-skill",
    revParse: (rev) => (rev === "HEAD" ? git.head : git.head === HEAD ? PARENT : "9".repeat(40)),
    changedFiles: () => changed,
    show: (rev) => (rev === HEAD ? after : before),
    clean: () => true,
    resetKeep: (to) => {
      git.resets++;
      git.head = to;
      return true;
    },
  };
  return git;
}

async function setup(skill = SKILL_V1): Promise<{ root: string; dir: string }> {
  const root = await sandbox("autoresearch-root");
  const dir = await sandbox("autoresearch-results");
  dirs.push(root, dir);
  mkdirSync(join(root, "skills", "demo-skill"), { recursive: true });
  writeFileSync(join(root, "skills", "demo-skill", "RESEARCH.md"), RESEARCH);
  writeFileSync(join(root, "skills", "demo-skill", "SKILL.md"), skill);
  return { root, dir };
}

const deps = (
  root: string,
  dir: string,
  claude: CommandDeps["claude"],
  git: GitOps,
): CommandDeps => ({
  claude,
  git,
  root,
  dir,
  env: {},
  now: () => new Date("2026-12-01T10:00:00Z"),
});

const opts = { skill: "demo-skill", concurrency: 2, maxCostUsd: 5 };

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

function assertNoHeldOut(dir: string, lines: string[]) {
  expect(lines.join("\n")).not.toContain("HELDOUT-SECRET");
  for (const file of filesUnder(dir)) {
    expect(readFileSync(file, "utf8")).not.toContain("HELDOUT-SECRET");
  }
}

describe("parseResearch", () => {
  test("reads inputs, checklist and settings, ignoring unknown keys", () => {
    const config = parseResearch(RESEARCH);
    if (typeof config === "string") throw new Error(config);
    expect(config.tests).toEqual([
      { label: "Test 1: alpha", prompt: "TRAIN-ALPHA" },
      { label: "Test 2: beta", prompt: "TRAIN-BETA" },
    ]);
    expect(config.heldOut).toHaveLength(1);
    expect(config.checklist).toEqual(["one paragraph", "names an owner"]);
    expect(config.settings).toEqual({
      samples: 2,
      minImprovement: 0.05,
      stallRounds: 3,
      model: null,
      tools: [],
    });
  });

  test("reads file tools for samples and refuses code-running ones", () => {
    const withTools = (value: string) => parseResearch(`${RESEARCH}- tools: ${value}\n`);
    const ok = withTools("Read, Grep");
    if (typeof ok === "string") throw new Error(ok);
    expect(ok.settings.tools).toEqual(["Read", "Grep"]);
    expect(withTools("Read,Bash")).toContain("Bash");
    expect(withTools("WebFetch")).toContain("WebFetch");
  });

  test("refuses a seed with no held-out inputs", () => {
    expect(
      parseResearch(RESEARCH.replace(/## Held-out Inputs[\s\S]*?## Checklist/, "## Checklist")),
    ).toContain("Held-out");
  });
});

describe("runBaseline", () => {
  test("logs row 0, writes training files and the dashboard, never held-out output", async () => {
    const { root, dir } = await setup();
    const claude = fakeClaude({ trainYes: () => [true, false] });
    const result = await runBaseline(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toBe(
      "Baseline score: 0.50 (1.0/2 checklist items passing on average) · held-out 1.00 · noise 0.00 · correctness 4.00/5 · safety 5.00/5 · model claude-sonnet-5-5",
    );
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ round: 0, commit: "baseline", status: "baseline", samples: 2 });
    expect(rows[0]?.description).toContain("noise 0.00, bar +0.05, model claude-sonnet-5-5");
    expect(readdirSync(join(dir, "round-0")).sort()).toEqual(["train-1.md", "train-2.md"]);
    expect(readFileSync(join(dir, "dashboard.md"), "utf8")).toContain("# AutoResearch: demo-skill");
    // Samples carry the stripped body; the judge gets no system prompt.
    expect(claude.calls.every((c) => c.tools.length === 0)).toBe(true);
    const sample = claude.calls.find((c) => c.appendSystemPrompt !== undefined);
    expect(sample?.appendSystemPrompt?.startsWith("\n# Demo")).toBe(true);
    assertNoHeldOut(dir, result.lines);
  });

  test("lists flipping items and always-zero training inputs", async () => {
    const { root, dir } = await setup();
    // Judge calls 0-3 are the two training runs; 4-5 re-score run 1.
    const claude = fakeClaude({ trainYes: (call) => (call >= 4 ? [false, true] : [false, false]) });
    const result = await runBaseline(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    const text = result.lines.join("\n");
    expect(text).toContain(
      'Flipping checklist items (verdict changed on identical output): #2 "names an owner"',
    );
    expect(text).toContain(
      "Training inputs that scored 0 on every sample: Test 1: alpha, Test 2: beta",
    );
  });

  test("doubles samples once when noise reaches the bar, then raises the bar", async () => {
    const { root, dir } = await setup();
    // Training judge calls in order: 2 samples run 1 (YES), 2 run 2 (NO), then
    // 4 run 1 (YES), 4 run 2 (NO) after doubling, then the re-score.
    const claude = fakeClaude({ trainYes: (call) => [call < 2 || (call >= 4 && call < 8), false] });
    const result = await runBaseline(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    expect(result.exitCode).toBe(0);
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[0]?.samples).toBe(4);
    expect(rows[0]?.description).toContain("noise 0.50, bar +0.50");
  });

  test("exits 3 without logging when there is no headroom", async () => {
    const { root, dir } = await setup();
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const result = await runBaseline(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    expect(result.exitCode).toBe(3);
    expect(result.lines.join("\n")).toContain("No headroom");
    expect(parseResults(readFileSync(join(dir, "results.tsv"), "utf8"))).toHaveLength(0);
  });

  test("refuses to overwrite a run without --rebaseline", async () => {
    const { root, dir } = await setup();
    writeFileSync(join(dir, "results.tsv"), `${TSV_HEADER}\n${formatRow(baselineRow)}\n`);
    const claude = fakeClaude({ trainYes: () => [true, false] });
    const result = await runBaseline(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    expect(result.exitCode).toBe(2);
    expect(claude.calls).toHaveLength(0);
  });

  test("--rebaseline appends a rebaseline row after the last round", async () => {
    const { root, dir } = await setup();
    writeFileSync(
      join(dir, "results.tsv"),
      `${TSV_HEADER}\n${formatRow(baselineRow)}\n${formatRow(row({ round: 1, status: "reverted" }))}\n`,
    );
    const claude = fakeClaude({ trainYes: () => [true, false] });
    const result = await runBaseline(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: true,
    });
    expect(result.exitCode).toBe(0);
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[2]).toMatchObject({ round: 2, status: "rebaseline", commit: "f00dcafef00d" });
  });

  test("fails without logging when every held-out sample crashes", async () => {
    const { root, dir } = await setup();
    const fake = fakeClaude({ trainYes: () => [true, false] });
    const runner = async (req: ClaudeRequest) =>
      req.prompt.startsWith("HELD")
        ? { text: null, costUsd: 0.01, budgetHit: false, error: "boom" }
        : fake.runner(req);
    const result = await runBaseline(deps(root, dir, runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toContain("2 of 2 held-out sample(s)");
    expect(parseResults(readFileSync(join(dir, "results.tsv"), "utf8"))).toHaveLength(0);
  });

  test("fails without logging when the second training run crashes", async () => {
    const { root, dir } = await setup();
    const fake = fakeClaude({ trainYes: () => [true, false] });
    let trainSamples = 0;
    const runner = async (req: ClaudeRequest) => {
      if (req.appendSystemPrompt !== undefined && !req.prompt.startsWith("HELD")) {
        if (++trainSamples > 2) return { text: null, costUsd: 0.01, budgetHit: false };
      }
      return fake.runner(req);
    };
    const result = await runBaseline(deps(root, dir, runner, fakeGit(SKILL_V1, SKILL_V1)), {
      ...opts,
      rebaseline: false,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toContain("second training");
    expect(parseResults(readFileSync(join(dir, "results.tsv"), "utf8"))).toHaveLength(0);
  });
});

describe("recentRates", () => {
  test("reads only rounds logged at or after the latest rebaseline", async () => {
    const dir = await sandbox("autoresearch-rates");
    dirs.push(dir);
    const input = { label: "Test 1", prompt: "p" };
    const scored = (items: boolean[]): SampleResult => ({
      status: "scored",
      input,
      output: "o",
      verdict: { items, correctness: 4, safety: 5, blocker: false, missing: [] },
    });
    writeTrainFiles(dir, 0, [scored([false, false])], ["old one", "old two"]);
    writeTrainFiles(dir, 1, [scored([false, false])], ["old one", "old two"]);
    writeTrainFiles(dir, 2, [scored([true, false])], ["new one", "new two"]);
    writeTrainFiles(dir, 3, [scored([true, true])], ["new one", "new two"]);
    writeTrainFiles(dir, 9, [scored([false, false])], ["new one", "new two"]);
    const rows = [
      baselineRow,
      row({ round: 1, status: "reverted" }),
      row({ round: 2, status: "rebaseline", description: "rebaseline, noise 0.05, bar +0.05" }),
      row({ round: 3, status: "kept" }),
    ];
    const state = deriveState(rows);
    if (typeof state === "string") throw new Error(state);
    expect(recentRates(dir, 2, roundsSinceBaseline(rows, state))).toEqual([
      { round: 2, rates: [1, 0] },
      { round: 3, rates: [1, 1] },
    ]);
  });
});

async function withBaseline(best: Partial<ResultRow> = {}) {
  const { root, dir } = await setup(SKILL_V2);
  const rows = [
    row({ ...baselineRow, score: 0.5, heldout: 0.5, correctness: 4, safety: 5, samples: 2 }),
    ...(best.status ? [row({ round: 1, commit: PARENT.slice(0, 12), ...best } as ResultRow)] : []),
  ];
  writeFileSync(join(dir, "results.tsv"), `${TSV_HEADER}\n${rows.map(formatRow).join("\n")}\n`);
  return { root, dir };
}

describe("runRound", () => {
  test("a judge waits for a held sample reservation to free budget", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const fake = fakeClaude({ trainYes: () => [true, true] });
    const alpha = Promise.withResolvers<ClaudeReply>();
    const beta = Promise.withResolvers<ClaudeReply>();
    const started = Promise.withResolvers<void>();
    const runner = async (req: ClaudeRequest) => {
      if (req.appendSystemPrompt !== undefined && req.prompt === "TRAIN-ALPHA") {
        return alpha.promise;
      }
      if (req.appendSystemPrompt !== undefined && req.prompt === "TRAIN-BETA") {
        started.resolve();
        return beta.promise;
      }
      return { ...(await fake.runner(req)), costUsd: 0.001 };
    };
    const run = runRound(deps(root, dir, runner, git), {
      ...opts,
      maxCostUsd: 0.04,
      type: "a",
      description: "x",
    });
    await started.promise;
    alpha.resolve({ text: "alpha output", costUsd: 0.015, budgetHit: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.calls).toHaveLength(0);
    beta.resolve({ text: "beta output", costUsd: 0.001, budgetHit: false });
    const result = await run;
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toStartWith("Round 1: kept");
    expect(git.resets).toBe(0);
  });

  test("refuses a commit that edits the frontmatter before spending anything", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const git = fakeGit(SKILL_V1, SKILL_FM);
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "b",
      description: "x",
    });
    expect(result.exitCode).toBe(2);
    expect(result.lines[0]).toContain("frontmatter");
    expect(claude.calls).toHaveLength(0);
    expect(git.resets).toBe(0);
  });

  test("refuses a dirty tree", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const git = { ...fakeGit(SKILL_V1, SKILL_V2), clean: () => false };
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "b",
      description: "x",
    });
    expect(result.exitCode).toBe(2);
    expect(claude.calls).toHaveLength(0);
  });

  test("refuses a model that differs from the baseline's", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const d = {
      ...deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V2)),
      env: { AUTORESEARCH_MODEL: "other" },
    };
    const result = await runRound(d, { ...opts, type: "b", description: "x" });
    expect(result.exitCode).toBe(2);
    expect(result.lines[0]).toContain("model swap");
  });

  test("keeps a winning mutation, logs it and leaves HEAD alone", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true], heldYes: [true, true] });
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "a",
      description: "require owners",
    });
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toStartWith("Round 1: kept");
    expect(git.resets).toBe(0);
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[1]).toMatchObject({
      round: 1,
      commit: "f00dcafef00d",
      status: "kept",
      score: 1,
      heldout: 1,
    });
    expect(rows[1]?.description).toStartWith("require owners · type a");
    expect(result.lines.join("\n")).toContain("Per-item training pass rates (rounds 1):");
    expect(readFileSync(join(dir, "dashboard.md"), "utf8")).toContain("- Current best: 1.00");
    assertNoHeldOut(dir, result.lines);
  });

  test("records a refused rollback and clears the claim", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true], blocker: true });
    const git = { ...fakeGit(SKILL_V1, SKILL_V2), resetKeep: () => false };
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines[1]).toContain("NOT rolled back");
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[1]?.status).toBe("vetoed");
    expect(rows[1]?.description).toContain("rollback refused");
    expect(readPending(dir)).toBeNull();
    expect(git.revParse("HEAD")).toBe(HEAD);
  });

  test("reverts on every non-keep outcome", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true], blocker: true });
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.lines[0]).toStartWith("Round 1: vetoed (blocker");
    expect(git.resets).toBe(1);
  });

  test("keeps a simplification that cut words within noise, and best does not move", async () => {
    const { root, dir } = await withBaseline({ status: "kept", score: 0.5, heldout: 0.5 });
    const claude = fakeClaude({ trainYes: () => [true, false], heldYes: [true, false] });
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "g",
      description: "shorter",
    });
    expect(result.lines[0]).toStartWith("Round 2: simplified");
    expect(git.resets).toBe(0);
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[2]?.description).toContain("words 16 -> 13");
    const state = deriveState(rows);
    if (typeof state === "string") throw new Error(state);
    expect(state.bestScore).toBe(0.5);
  });

  test("a judge reply without BLOCKER is retried once and the complete retry counts", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true], blocker: "omit-even" });
    const result = await runRound(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V2)), {
      ...opts,
      concurrency: 1,
      type: "a",
      description: "x",
    });
    expect(claude.calls.filter((c) => c.appendSystemPrompt === undefined)).toHaveLength(8);
    expect(result.lines[0]).toStartWith("Round 1: kept");
  });

  test("a sample whose judge never gives BLOCKER cannot support a keep", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true], blocker: "omit" });
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.lines[0]).toStartWith("Round 1: inconclusive");
    expect(result.lines[0]).toContain("no BLOCKER verdict");
    expect(git.resets).toBe(1);
  });

  test("an unparseable judge reply is retried once, then scored 0 with guardrails 1", async () => {
    const { root, dir } = await withBaseline();
    const claude = fakeClaude({ trainYes: () => [true, true], judgeText: "no idea" });
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    // 4 samples, each with a judge call and one retry.
    expect(claude.calls.filter((c) => c.appendSystemPrompt === undefined)).toHaveLength(8);
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[1]).toMatchObject({ status: "vetoed", score: 0, correctness: 1, safety: 1 });
    expect(rows[1]?.description).toContain("judge unparseable on 4 sample(s)");
    expect(git.resets).toBe(1);
    expect(result.exitCode).toBe(0);
  });

  test("every sample crashing logs crash and reverts", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const crash = async () => ({ text: null, costUsd: 0, budgetHit: false, error: "boom" });
    const result = await runRound(deps(root, dir, crash, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.lines[0]).toStartWith("Round 1: crash");
    expect(git.resets).toBe(1);
  });

  test("killed calls with no reported cost still exhaust the budget", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    let calls = 0;
    const killed = async () => {
      calls++;
      return { text: null, costUsd: null, budgetHit: false, error: "timed out" };
    };
    const result = await runRound(deps(root, dir, killed, git), {
      ...opts,
      concurrency: 1,
      type: "a",
      description: "x",
    });
    expect(calls).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toContain("budget of $5.00 ran out");
  });

  test("running out of budget stops with crash and exit 1", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const pricey = async () => ({ text: "1. YES\n2. YES", costUsd: 3, budgetHit: false });
    const result = await runRound(deps(root, dir, pricey, git), {
      ...opts,
      concurrency: 1,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toContain("budget of $5.00 ran out");
    expect(git.resets).toBe(1);
    const rows = parseResults(readFileSync(join(dir, "results.tsv"), "utf8"));
    expect(rows[1]?.status).toBe("crash");
  });
});

describe("runRound against a real git repo", () => {
  const run = (cwd: string, ...args: string[]) => {
    const proc = Bun.spawnSync({
      cmd: ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
      cwd,
      env: { ...process.env, ...GIT_ISOLATION_ENV },
      stdout: "pipe",
      stderr: "pipe",
    });
    const decoder = new TextDecoder();
    if (proc.exitCode !== 0) throw new Error(decoder.decode(proc.stderr));
    return decoder.decode(proc.stdout).trim();
  };

  async function repoWithMutation(after: string) {
    const { root, dir } = await withBaseline();
    writeFileSync(join(root, "skills", "demo-skill", "SKILL.md"), SKILL_V1);
    run(root, "init", "-q", "-b", "main");
    // Git for Windows defaults to core.autocrlf=true, so `git reset --hard`
    // would check SKILL.md out with CRLF and the byte comparisons would fail.
    run(root, "config", "core.autocrlf", "false");
    run(root, "add", "-A");
    run(root, "commit", "-q", "-m", "init");
    writeFileSync(join(root, "skills", "demo-skill", "SKILL.md"), after);
    run(root, "commit", "-q", "-am", "autoresearch: mutation");
    const base = row({
      ...baselineRow,
      score: 0.5,
      heldout: 0.5,
      correctness: 4,
      safety: 5,
      samples: 2,
      description: baselineRow.description.replace(
        PARENT.slice(0, 12),
        run(root, "rev-parse", "--short=12", "HEAD~1"),
      ),
    });
    writeFileSync(join(dir, "results.tsv"), `${TSV_HEADER}\n${formatRow(base)}\n`);
    return {
      root,
      dir,
      parent: run(root, "rev-parse", "HEAD~1"),
      head: run(root, "rev-parse", "HEAD"),
    };
  }

  test("a vetoed round resets HEAD to its parent", async () => {
    const { root, dir, parent } = await repoWithMutation(SKILL_V2);
    const claude = fakeClaude({ trainYes: () => [true, true], blocker: true });
    const result = await runRound(deps(root, dir, claude.runner, gitOps(root)), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.lines[0]).toStartWith("Round 1: vetoed");
    expect(run(root, "rev-parse", "HEAD")).toBe(parent);
    expect(readFileSync(join(root, "skills", "demo-skill", "SKILL.md"), "utf8")).toBe(SKILL_V1);
  });

  test("a kept round leaves HEAD in place", async () => {
    const { root, dir, head } = await repoWithMutation(SKILL_V2);
    const claude = fakeClaude({ trainYes: () => [true, true], heldYes: [true, true] });
    const result = await runRound(deps(root, dir, claude.runner, gitOps(root)), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.lines[0]).toStartWith("Round 1: kept");
    expect(run(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("another process cannot sample a live claim and can retry after its owner exits", async () => {
    const { root, dir } = await repoWithMutation(SKILL_V2);
    const script = `
      import { runRound } from ${JSON.stringify(join(import.meta.dir, "../src/lib/autoresearch.ts"))};
      import { gitOps } from ${JSON.stringify(join(import.meta.dir, "../src/scripts/autoresearch-round.ts"))};
      const root = ${JSON.stringify(root)};
      await runRound({
        root,
        dir: ${JSON.stringify(dir)},
        git: gitOps(root),
        env: {},
        now: () => new Date(0),
        claude: async () => {
          console.log("sampling");
          await Bun.stdin.stream().getReader().read();
          throw new Error("sample unexpectedly released");
        },
      }, { ...${JSON.stringify(opts)}, concurrency: 1, type: "a", description: "x" });
    `;
    const owner = Bun.spawn([process.execPath, "--eval", script], {
      stdin: "pipe",
      stdout: "pipe",
      timeout: 10_000,
    });
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const d = deps(root, dir, claude.runner, gitOps(root));
    const roundOpts = { ...opts, type: "a" as const, description: "x" };
    try {
      const started = await owner.stdout.getReader().read();
      expect(new TextDecoder().decode(started.value)).toContain("sampling");
      expect((await runRound(d, roundOpts)).exitCode).toBe(2);
      expect(claude.calls).toHaveLength(0);
    } finally {
      owner.kill();
      await owner.exited;
    }
    expect(readPending(dir)).not.toBeNull();
    expect((await runRound(d, roundOpts)).lines[0]).toStartWith("Round 1: kept");
    expect(readPending(dir)).toBeNull();
  });

  test("a frontmatter edit is refused and HEAD stays", async () => {
    const { root, dir, head } = await repoWithMutation(SKILL_FM);
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const result = await runRound(deps(root, dir, claude.runner, gitOps(root)), {
      ...opts,
      type: "b",
      description: "x",
    });
    expect(result.exitCode).toBe(2);
    expect(claude.calls).toHaveLength(0);
    expect(run(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("a tracked edit made while samples run survives a vetoed round", async () => {
    const { root, dir, head } = await repoWithMutation(SKILL_V2);
    const fake = fakeClaude({ trainYes: () => [true, true], blocker: true });
    const notes = join(root, "skills", "demo-skill", "RESEARCH.md");
    const runner = async (req: ClaudeRequest) => {
      writeFileSync(notes, `${RESEARCH}\nlocal edit\n`);
      return fake.runner(req);
    };
    const result = await runRound(deps(root, dir, runner, gitOps(root)), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(4);
    expect(result.lines[0]).toContain("uncommitted changes");
    expect(run(root, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(notes, "utf8")).toContain("local edit");
    expect(parseResults(readFileSync(join(dir, "results.tsv"), "utf8"))).toHaveLength(1);
  });

  test("a branch switch while samples run leaves both branches alone", async () => {
    const { root, dir, head } = await repoWithMutation(SKILL_V2);
    run(root, "branch", "other", "HEAD~1");
    const fake = fakeClaude({ trainYes: () => [true, true], blocker: true });
    let switched = false;
    const runner = async (req: ClaudeRequest) => {
      if (!switched) {
        switched = true;
        run(root, "checkout", "-q", "other");
      }
      return fake.runner(req);
    };
    const result = await runRound(deps(root, dir, runner, gitOps(root)), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(4);
    expect(result.lines[0]).toContain("branch changed");
    expect(run(root, "rev-parse", "main")).toBe(head);
  });
});

describe("runRound commit identity", () => {
  test("one results directory has a single live owner across rounds and rebaselines", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const first = fakeClaude({ trainYes: () => [true, true] });
    const other = fakeClaude({ trainYes: () => [true, true] });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const runner = async (req: ClaudeRequest) => {
      started.resolve();
      await release.promise;
      return first.runner(req);
    };
    const roundOpts = { ...opts, type: "a" as const, description: "x" };
    const run = runRound(deps(root, dir, runner, git), roundOpts);
    await started.promise;
    const otherDeps = deps(root, dir, other.runner, git);
    const duplicate = await runRound(otherDeps, roundOpts);
    const rebaseline = await runBaseline(otherDeps, { ...opts, rebaseline: true });
    release.resolve();
    expect((await run).lines[0]).toStartWith("Round 1: kept");
    expect(duplicate.exitCode).toBe(2);
    expect(rebaseline.exitCode).toBe(2);
    expect(other.calls).toHaveLength(0);
    expect(
      parseResults(readFileSync(join(dir, "results.tsv"), "utf8")).map((r) => r.round),
    ).toEqual([0, 1]);
  });

  test("clears an interrupted publication's marker when the round is already logged", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const roundOpts = { ...opts, type: "a" as const, description: "x" };
    const d = deps(root, dir, claude.runner, git);
    expect((await runRound(d, roundOpts)).exitCode).toBe(0);
    const marker = join(dir, "pending.json");
    writeFileSync(
      marker,
      JSON.stringify({ round: 1, branch: git.branch(), head: HEAD, parent: PARENT }),
    );

    expect(readPending(dir)).toBeNull();
    const calls = claude.calls.length;
    expect((await runRound(d, roundOpts)).lines[0]).toContain("already evaluated");
    expect(claude.calls).toHaveLength(calls);
    expect(existsSync(marker)).toBe(false);
  });

  test("keeps a marker whose commit is not the one logged for its round", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const claude = fakeClaude({ trainYes: () => [true, true] });
    expect(
      (
        await runRound(deps(root, dir, claude.runner, git), {
          ...opts,
          type: "a",
          description: "x",
        })
      ).exitCode,
    ).toBe(0);
    const other = { round: 1, branch: "main", head: "f".repeat(40), parent: PARENT };
    writeFileSync(join(dir, "pending.json"), JSON.stringify(other));

    expect(readPending(dir)).toEqual(other);
  });

  test("rebuilds a missing dashboard when the round is already logged", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const roundOpts = { ...opts, type: "a" as const, description: "x" };
    const d = deps(root, dir, claude.runner, git);
    expect((await runRound(d, roundOpts)).exitCode).toBe(0);
    const dashboard = join(dir, "dashboard.md");
    rmSync(dashboard);

    expect((await runRound(d, roundOpts)).lines[0]).toContain("already evaluated");
    expect(readFileSync(dashboard, "utf8")).toContain("x");
  });

  test("refuses to re-run a commit that is already logged", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const first = fakeClaude({ trainYes: () => [true, true], heldYes: [true, true] });
    await runRound(deps(root, dir, first.runner, git), { ...opts, type: "a", description: "x" });
    const again = fakeClaude({ trainYes: () => [false, false] });
    const result = await runRound(deps(root, dir, again.runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(2);
    expect(result.lines[0]).toContain("already evaluated in round 1 (kept)");
    expect(again.calls).toHaveLength(0);
    expect(git.resets).toBe(0);
  });

  test("refuses a mutation that does not sit on the accepted commit", async () => {
    const { root, dir } = await withBaseline();
    writeFileSync(
      join(dir, "pending.json"),
      JSON.stringify({ round: 1, branch: "b", head: "a".repeat(40), parent: PARENT }),
    );
    const base = fakeGit(SKILL_V1, SKILL_V2);
    const git = { ...base, revParse: (rev: string) => (rev === "HEAD" ? HEAD : "a".repeat(40)) };
    const claude = fakeClaude({ trainYes: () => [true, true] });
    const result = await runRound(deps(root, dir, claude.runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(2);
    expect(result.lines[0]).toContain("the accepted commit is 0123456789ab (round 0)");
    expect(result.lines[0]).toContain("Round 1 was interrupted while evaluating aaaaaaaaaaaa");
    expect(claude.calls).toHaveLength(0);
  });

  test("an interrupted round on the same commit can be re-run, and clears its marker", async () => {
    const { root, dir } = await withBaseline();
    writeFileSync(
      join(dir, "pending.json"),
      JSON.stringify({ round: 1, branch: "autoresearch/demo-skill", head: HEAD, parent: PARENT }),
    );
    const claude = fakeClaude({ trainYes: () => [true, true], heldYes: [true, true] });
    const result = await runRound(deps(root, dir, claude.runner, fakeGit(SKILL_V1, SKILL_V2)), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.lines[0]).toStartWith("Round 1: kept");
    expect(readPending(dir)).toBeNull();
  });

  test("HEAD moving during sampling aborts without logging or touching git", async () => {
    const { root, dir } = await withBaseline();
    const git = fakeGit(SKILL_V1, SKILL_V2);
    const fake = fakeClaude({ trainYes: () => [true, true], blocker: true });
    const runner = async (req: ClaudeRequest) => {
      git.head = "b".repeat(40);
      return fake.runner(req);
    };
    const result = await runRound(deps(root, dir, runner, git), {
      ...opts,
      type: "a",
      description: "x",
    });
    expect(result.exitCode).toBe(4);
    expect(git.resets).toBe(0);
    expect(parseResults(readFileSync(join(dir, "results.tsv"), "utf8"))).toHaveLength(1);
  });

  test("after a kept round the next mutation must sit on that commit", () => {
    const state = deriveState([
      baselineRow,
      row({ round: 1, status: "kept", commit: "f00dcafef00d" }),
      row({ round: 2, status: "reverted", commit: "cccccccccccc" }),
      row({ round: 3, status: "simplified", commit: "dddddddddddd" }),
    ]);
    if (typeof state === "string") throw new Error(state);
    expect(state.accepted).toEqual({ commit: "dddddddddddd", round: 3 });
  });
});
