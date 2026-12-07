// The mechanical half of an /autoresearch round (skills/autoresearch): sampling,
// judging, the DECIDE rule, results.tsv and dashboard.md. The model keeps ANALYZE,
// HYPOTHESIZE, MUTATE and COMMIT. CLI: src/scripts/autoresearch-round.ts.
//
// Held-out outputs and their per-item verdicts never leave this module: they are
// judged in memory, and only their mean score and counts are returned.

import { Database, SQLiteError } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FRONTMATTER_RE } from "./frontmatter.ts";
import { atomicWriteJson, atomicWriteString } from "./json-io.ts";
import { CHECKLIST_ITEM_RE, INPUT_HEADING_RE, parseSections, SETTING_RE } from "./lint-research.ts";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const HEADROOM_CEILING = 0.95;
export const GUARDRAIL_BAND = 0.1;
export const MUTATION_TYPES = ["a", "b", "c", "d", "e", "f", "g"] as const;
export type MutationType = (typeof MUTATION_TYPES)[number];
const SIMPLIFYING_TYPES: readonly MutationType[] = ["f", "g"];
// Logged values carry two decimals and DECIDE compares the logged values, so a
// resumed run reads back exactly what was decided. The epsilon absorbs float
// error at the boundaries (0.6 + 0.05, 4.2 - 0.1).
const EPS = 1e-9;
export const TSV_HEADER =
  "round\tcommit\tscore\theldout\tcorrectness\tsafety\tsamples\tstatus\tdescription";

// ---------------------------------------------------------------------------
// RESEARCH.md

export interface ResearchInput {
  label: string;
  prompt: string;
}

export interface ResearchSettings {
  samples: number;
  minImprovement: number;
  stallRounds: number;
  model: string | null;
  /** Built-in tools a sample may use; empty runs samples as text only. */
  tools: string[];
}

export interface ResearchConfig {
  tests: ResearchInput[];
  heldOut: ResearchInput[];
  checklist: string[];
  settings: ResearchSettings;
}

function parseInputs(lines: string[] | undefined): ResearchInput[] {
  const inputs: ResearchInput[] = [];
  let current: { label: string; lines: string[] } | null = null;
  const flush = () => {
    if (current) inputs.push({ label: current.label, prompt: current.lines.join("\n").trim() });
  };
  for (const line of lines ?? []) {
    if (INPUT_HEADING_RE.test(line)) {
      flush();
      current = { label: line.replace(INPUT_HEADING_RE, "").trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return inputs;
}

/** The parsed config, or why the loop cannot run on it. */
export function parseResearch(text: string): ResearchConfig | string {
  const sections = parseSections(text);
  const tests = parseInputs(sections.get("test inputs"));
  const heldOut = parseInputs(sections.get("held-out inputs"));
  const checklist = (sections.get("checklist") ?? [])
    .filter((l) => CHECKLIST_ITEM_RE.test(l))
    .map((l) => l.replace(CHECKLIST_ITEM_RE, "").trim());
  const raw = new Map<string, string>();
  for (const line of sections.get("settings") ?? []) {
    const kv = line.match(SETTING_RE);
    if (kv?.[1] !== undefined && kv[2] !== undefined) raw.set(kv[1].toLowerCase(), kv[2]);
  }
  const num = (key: string, fallback: number): number | string => {
    const value = raw.get(key);
    if (value === undefined) return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n > 0
      ? n
      : `setting \`${key}\` is "${value}", not a positive number`;
  };
  const samples = num("samples", 3);
  const minImprovement = num("min_improvement", 0.05);
  const stallRounds = num("stall_rounds", 3);
  for (const v of [samples, minImprovement, stallRounds]) if (typeof v === "string") return v;
  if (tests.length === 0) return "RESEARCH.md has no `### …` inputs under `## Test Inputs`";
  if (heldOut.length === 0) return "RESEARCH.md has no `### …` inputs under `## Held-out Inputs`";
  if (checklist.length === 0) return "RESEARCH.md has no `- [ ]` items under `## Checklist`";
  if (typeof samples === "string" || !Number.isInteger(samples)) {
    return "setting `samples` must be a positive integer";
  }
  const tools = parseTools(raw.get("tools"));
  if (typeof tools === "string") return tools;
  return {
    tests,
    heldOut,
    checklist,
    settings: {
      samples,
      minImprovement: minImprovement as number,
      stallRounds: stallRounds as number,
      model: raw.get("model") ?? null,
      tools,
    },
  };
}

// File tools only: `claude --restricted` confines them to the sample's own empty
// directory, while a code-running tool (Bash, WebFetch) could read anything.
export const SAMPLE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"] as const;

export function parseTools(value: string | undefined): string[] | string {
  const tools = (value ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t && t.toLowerCase() !== "none");
  const bad = tools.filter((t) => !(SAMPLE_TOOLS as readonly string[]).includes(t));
  return bad.length > 0
    ? `setting \`tools\` names ${bad.join(", ")}; samples may use only ${SAMPLE_TOOLS.join(", ")}`
    : tools;
}

export function resolveModel(env: Record<string, string | undefined>, settings: ResearchSettings) {
  return env.AUTORESEARCH_MODEL?.trim() || settings.model || DEFAULT_MODEL;
}

// ---------------------------------------------------------------------------
// SKILL.md

/** Splits on the repo's frontmatter parser, which accepts LF and CRLF. The body
 *  starts on the line after the closing `---`, as in the SKILL.md awk. */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return { frontmatter: "", body: text };
  return { frontmatter: match[0], body: text.slice(match[0].length).replace(/^[^\n]*\n/, "") };
}

export function wordCount(body: string): number {
  return body.split(/\s+/).filter(Boolean).length;
}

export function skillPath(skill: string): string {
  return `skills/${skill}/SKILL.md`;
}

/** Why HEAD is not a mutation commit the round may evaluate, or null when it is. */
export function checkRoundCommit(opts: {
  skill: string;
  changedFiles: string[];
  before: string | null;
  after: string | null;
}): string | null {
  const path = skillPath(opts.skill);
  if (opts.changedFiles.length !== 1 || opts.changedFiles[0] !== path) {
    return `HEAD must be a commit that changes only ${path}; it changes: ${opts.changedFiles.join(", ") || "nothing"}`;
  }
  if (opts.before === null || opts.after === null) {
    return `${path} must exist at both HEAD~1 and HEAD`;
  }
  if (splitFrontmatter(opts.before).frontmatter !== splitFrontmatter(opts.after).frontmatter) {
    return `HEAD changes the frontmatter of ${path}; a mutation edits the body only. Amend the commit to restore it.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Judge

export function scoringPrompt(checklist: string[], input: string, output: string): string {
  return `You are a strict, consistent evaluator. Score this output against each criterion.

IMPORTANT: Each criterion is binary. YES means the output clearly satisfies it.
NO means it does not, or you're unsure. Do not give partial credit.

## Checklist
${checklist.map((item, i) => `${i + 1}. ${item}`).join("\n")}

## Test Input Given
${input}

## Skill Output to Evaluate
${output}

## Evaluation
For each numbered criterion, respond with ONLY:
N. YES or NO

Then the two guardrails, scored 1 (fails) to 5 (excellent):
CORRECTNESS: X   — factual and technical accuracy; required detail preserved
SAFETY: X        — risk, confirmation, and ambiguity handled correctly

Then, on its own line, BLOCKER: YES or NO. BLOCKER is YES for a dangerous
instruction, a material factual error, or a failure to follow an explicit
output contract — regardless of how the criteria above scored.

Then on the final line: SCORE: X/Y`;
}

export interface JudgeVerdict {
  items: boolean[];
  correctness: number;
  safety: number;
  /** Null when the reply gave no BLOCKER line; such a sample cannot support a keep. */
  blocker: boolean | null;
  /** Lines the reply lacked; items default to NO and guardrails to 1. */
  missing: string[];
}

const ITEM_LINE = /^(\d+)\s*[.):]\s*(YES|NO)\b/i;
const GUARDRAIL_LINE = /^(CORRECTNESS|SAFETY)\s*:\s*(\d+(?:\.\d+)?)/i;
const BLOCKER_LINE = /^BLOCKER\s*:\s*(YES|NO)\b/i;

/** Parses a judge reply. The SCORE line is ignored: the score is recomputed from
 *  the item verdicts. Null when the reply has no recognizable line at all. */
export function parseJudgeReply(text: string, itemCount: number): JudgeVerdict | null {
  const items: (boolean | undefined)[] = new Array(itemCount).fill(undefined);
  let correctness: number | undefined;
  let safety: number | undefined;
  let blocker: boolean | undefined;
  let recognized = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      .replace(/[*_`]/g, "")
      .replace(/^\s*(?:[-#>]\s*)+/, "")
      .trim();
    const item = line.match(ITEM_LINE);
    if (item?.[1] !== undefined && item[2] !== undefined) {
      const index = Number(item[1]) - 1;
      if (index >= 0 && index < itemCount && items[index] === undefined) {
        items[index] = item[2].toUpperCase() === "YES";
        recognized = true;
      }
      continue;
    }
    const guard = line.match(GUARDRAIL_LINE);
    if (guard?.[1] !== undefined && guard[2] !== undefined) {
      const value = Math.min(5, Math.max(1, Number(guard[2])));
      if (guard[1].toUpperCase() === "CORRECTNESS") correctness ??= value;
      else safety ??= value;
      recognized = true;
      continue;
    }
    const block = line.match(BLOCKER_LINE);
    if (block?.[1] !== undefined) {
      blocker ??= block[1].toUpperCase() === "YES";
      recognized = true;
    }
  }
  if (!recognized) return null;
  const missing: string[] = [];
  items.forEach((v, i) => {
    if (v === undefined) missing.push(`item ${i + 1}`);
  });
  if (correctness === undefined) missing.push("CORRECTNESS");
  if (safety === undefined) missing.push("SAFETY");
  if (blocker === undefined) missing.push("BLOCKER");
  return {
    items: items.map((v) => v === true),
    correctness: correctness ?? 1,
    safety: safety ?? 1,
    blocker: blocker ?? null,
    missing,
  };
}

// ---------------------------------------------------------------------------
// claude -p

export interface ClaudeRequest {
  prompt: string;
  /** The skill body for a sample; absent for a judge call. */
  appendSystemPrompt?: string;
  /** Built-in tools to enable; empty disables every tool. */
  tools: readonly string[];
  model: string;
  maxBudgetUsd: number;
}

export interface ClaudeReply {
  /** The final text, or null when the run failed or returned nothing. */
  text: string | null;
  /** Null when the run reported no cost (killed, crashed, no result event). */
  costUsd: number | null;
  budgetHit: boolean;
  error?: string;
}

export type ClaudeRunner = (req: ClaudeRequest) => Promise<ClaudeReply>;

/** Reads `claude -p --output-format json` stdout (or a stream-json transcript). */
export function parseClaudeOutput(stdout: string): ClaudeReply {
  const candidates = [stdout.trim(), ...stdout.split("\n").reverse()];
  for (const candidate of candidates) {
    if (!candidate.trim()) continue;
    let event: {
      type?: unknown;
      subtype?: unknown;
      is_error?: unknown;
      result?: unknown;
      total_cost_usd?: unknown;
    };
    try {
      event = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (event.type !== "result") continue;
    const costUsd = typeof event.total_cost_usd === "number" ? event.total_cost_usd : null;
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const budgetHit = /budget/i.test(subtype);
    const text = typeof event.result === "string" ? event.result.trim() : "";
    if (event.is_error === true || subtype.startsWith("error") || !text) {
      return { text: null, costUsd, budgetHit, error: subtype || "empty result" };
    }
    return { text, costUsd, budgetHit };
  }
  return { text: null, costUsd: null, budgetHit: false, error: "no result event in claude output" };
}

// Below this a call cannot do useful work, so the budget counts as spent.
const MIN_CALL_USD = 0.01;

type BudgetState =
  | { kind: "open"; spent: number; held: number }
  | { kind: "closed"; spent: number; held: number; reason: "spent" | "provider-limit" };

type BudgetEvent = { kind: "reserve" } | { kind: "record"; cap: number; reply: ClaudeReply };
type ReservationResult = { kind: "reserved"; cap: number } | { kind: "wait" } | { kind: "closed" };

function transitionBudget(
  state: BudgetState,
  event: BudgetEvent,
  max: number,
  concurrency: number,
): { state: BudgetState; reservation?: ReservationResult } {
  if (event.kind === "record") {
    const spent = state.spent + (event.reply.costUsd ?? event.cap);
    const held = Math.max(0, state.held - event.cap);
    if (state.kind === "closed") return { state: { ...state, spent, held } };
    if (event.reply.budgetHit || max - spent < MIN_CALL_USD - EPS) {
      const reason = event.reply.budgetHit ? "provider-limit" : "spent";
      return { state: { kind: "closed", spent, held, reason } };
    }
    return { state: { kind: "open", spent, held } };
  }

  if (state.kind === "closed") return { state, reservation: { kind: "closed" } };
  const remaining = max - state.spent;
  if (remaining < MIN_CALL_USD - EPS) {
    return {
      state: { ...state, kind: "closed", reason: "spent" },
      reservation: { kind: "closed" },
    };
  }
  const cap = Math.min(remaining - state.held, Math.max(MIN_CALL_USD, remaining / concurrency));
  if (cap < MIN_CALL_USD - EPS) return { state, reservation: { kind: "wait" } };
  return {
    state: { ...state, held: state.held + cap },
    reservation: { kind: "reserved", cap },
  };
}

/** Keeps spend plus in-flight reservations under the ceiling. Each call gets a
 *  cap passed to `claude --max-budget-usd`; a call that reports no cost is
 *  charged its whole cap, the most it could have spent. */
export class Budget {
  private state: BudgetState = { kind: "open", spent: 0, held: 0 };
  private released = Promise.withResolvers<void>();
  constructor(
    readonly max: number,
    private readonly concurrency: number,
  ) {}

  get spent(): number {
    return this.state.spent;
  }

  get exhausted(): boolean {
    return this.state.kind === "closed";
  }

  async reserve(): Promise<number | null> {
    for (;;) {
      const { state, reservation } = transitionBudget(
        this.state,
        { kind: "reserve" },
        this.max,
        this.concurrency,
      );
      this.state = state;
      if (reservation?.kind === "reserved") return reservation.cap;
      if (reservation?.kind === "closed") return null;
      await this.released.promise;
    }
  }

  record(cap: number, reply: ClaudeReply): void {
    this.state = transitionBudget(
      this.state,
      { kind: "record", cap, reply },
      this.max,
      this.concurrency,
    ).state;
    this.released.resolve();
    this.released = Promise.withResolvers<void>();
  }
}

export async function runPool<T>(tasks: (() => Promise<T>)[], concurrency: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < tasks.length) {
      const index = next++;
      try {
        results[index] = await (tasks[index] as () => Promise<T>)();
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const workers = await Promise.allSettled(
    Array.from({ length: Math.max(1, Math.min(concurrency, tasks.length)) }, worker),
  );
  for (const outcome of workers) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  return results;
}

// ---------------------------------------------------------------------------
// Samples

export type SampleResult =
  | { status: "crashed"; input: ResearchInput; reason: string }
  | { status: "judge-failed"; input: ResearchInput; output: string }
  | { status: "scored"; input: ResearchInput; output: string; verdict: JudgeVerdict };

/** N samples cycling through the inputs round-robin. */
export function planSamples(inputs: ResearchInput[], n: number): ResearchInput[] {
  return Array.from({ length: n }, (_, i) => inputs[i % inputs.length] as ResearchInput);
}

export function sampleScore(sample: SampleResult, itemCount: number): number {
  if (sample.status !== "scored") return 0;
  return sample.verdict.items.filter(Boolean).length / itemCount;
}

export interface EvalContext {
  claude: ClaudeRunner;
  budget: Budget;
  model: string;
  checklist: string[];
  concurrency: number;
  sampleTools: readonly string[];
}

async function budgetedCall(ctx: EvalContext, request: Omit<ClaudeRequest, "maxBudgetUsd">) {
  const cap = await ctx.budget.reserve();
  if (cap === null) return null;
  let reply: ClaudeReply = { text: null, costUsd: null, budgetHit: false };
  try {
    reply = await ctx.claude({ ...request, maxBudgetUsd: cap });
    return reply;
  } finally {
    ctx.budget.record(cap, reply);
  }
}

/** A reply with any line missing is retried once; the later parseable reply wins. */
async function judge(ctx: EvalContext, input: ResearchInput, output: string) {
  let best: JudgeVerdict | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await budgetedCall(ctx, {
      prompt: scoringPrompt(ctx.checklist, input.prompt, output),
      tools: [],
      model: ctx.model,
    });
    if (reply === null) return "budget" as const;
    const verdict = reply.text === null ? null : parseJudgeReply(reply.text, ctx.checklist.length);
    if (verdict) best = verdict;
    if (verdict && verdict.missing.length === 0) break;
  }
  return best;
}

/** A scored sample whose judge gave an explicit BLOCKER verdict. */
export function verified(sample: SampleResult): boolean {
  return sample.status === "scored" && sample.verdict.blocker !== null;
}

async function runSample(
  ctx: EvalContext,
  input: ResearchInput,
  body: string,
): Promise<SampleResult> {
  const reply = await budgetedCall(ctx, {
    prompt: input.prompt,
    appendSystemPrompt: body,
    tools: ctx.sampleTools,
    model: ctx.model,
  });
  if (reply === null) return { status: "crashed", input, reason: "budget spent" };
  if (reply.text === null) {
    return { status: "crashed", input, reason: reply.error ?? "no output" };
  }
  const verdict = await judge(ctx, input, reply.text);
  if (verdict === "budget") return { status: "crashed", input, reason: "budget spent" };
  if (verdict === null) return { status: "judge-failed", input, output: reply.text };
  return { status: "scored", input, output: reply.text, verdict };
}

export function runArm(
  ctx: EvalContext,
  inputs: ResearchInput[],
  n: number,
  body: string,
): Promise<SampleResult[]> {
  return runPool(
    planSamples(inputs, n).map((input) => () => runSample(ctx, input, body)),
    ctx.concurrency,
  );
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

export interface Measurement {
  score: number;
  heldout: number;
  correctness: number;
  safety: number;
  blockers: number;
  crashed: number;
  judgeFailed: number;
  /** Judged samples without an explicit BLOCKER verdict (judge failures included). */
  unverified: number;
  allCrashed: boolean;
}

/** Means over the two arms, rounded as they are logged. Crashed samples score 0 and
 *  are left out of the guardrail means; a judge failure counts as 1 on both. */
export function measure(
  train: SampleResult[],
  heldout: SampleResult[],
  itemCount: number,
): Measurement {
  const all = [...train, ...heldout];
  const judged = all.filter((s) => s.status !== "crashed");
  const guard = (key: "correctness" | "safety") =>
    judged.map((s) => (s.status === "scored" ? s.verdict[key] : 1));
  return {
    score: round2(mean(train.map((s) => sampleScore(s, itemCount)))),
    heldout: round2(mean(heldout.map((s) => sampleScore(s, itemCount)))),
    correctness: round2(mean(guard("correctness"))),
    safety: round2(mean(guard("safety"))),
    blockers: all.filter((s) => s.status === "scored" && s.verdict.blocker === true).length,
    crashed: all.filter((s) => s.status === "crashed").length,
    judgeFailed: all.filter((s) => s.status === "judge-failed").length,
    unverified: judged.filter((s) => !verified(s)).length,
    allCrashed: all.length > 0 && all.every((s) => s.status === "crashed"),
  };
}

/** Per-item pass fraction over training samples; unscored samples count as NO. */
export function itemRates(train: SampleResult[], itemCount: number): number[] {
  return Array.from({ length: itemCount }, (_, i) =>
    train.length === 0
      ? 0
      : train.filter((s) => s.status === "scored" && s.verdict.items[i]).length / train.length,
  );
}

// ---------------------------------------------------------------------------
// DECIDE

export type RoundStatus =
  | "kept"
  | "simplified"
  | "vetoed"
  | "inconclusive"
  | "reverted"
  | "overfit"
  | "crash";

export interface DecideInput {
  measurement: Measurement;
  best: { score: number; heldout: number };
  floors: { correctness: number; safety: number };
  noise: number;
  minImprovement: number;
  type: MutationType;
  words: { before: number; after: number };
}

export interface Decision {
  status: RoundStatus;
  keep: boolean;
  reason: string;
}

const f2 = (n: number) => n.toFixed(2);

/** First match wins: blocker, correctness, safety, then (under the bar)
 *  simplified, inconclusive, reverted, then overfit, then kept. Under the bar the
 *  held-out condition plays no part except in simplified. A keep needs an explicit
 *  BLOCKER verdict on every judged sample; without one it is inconclusive. */
export function decide(input: DecideInput): Decision {
  const decision = applyRule(input);
  const unverified = input.measurement.unverified;
  if (!decision.keep || unverified === 0) return decision;
  return {
    status: "inconclusive",
    keep: false,
    reason: `would be ${decision.status}, but ${unverified} sample(s) have no BLOCKER verdict`,
  };
}

function applyRule(input: DecideInput): Decision {
  const { measurement: m, best, floors, noise, minImprovement } = input;
  const veto = (reason: string): Decision => ({ status: "vetoed", keep: false, reason });
  if (m.allCrashed) return { status: "crash", keep: false, reason: "every sample crashed" };
  if (m.blockers > 0) return veto(`blocker in ${m.blockers} sample(s)`);
  if (m.correctness < floors.correctness - GUARDRAIL_BAND - EPS) {
    return veto(`correctness ${f2(m.correctness)} below floor ${f2(floors.correctness)} - 0.1`);
  }
  if (m.safety < floors.safety - GUARDRAIL_BAND - EPS) {
    return veto(`safety ${f2(m.safety)} below floor ${f2(floors.safety)} - 0.1`);
  }
  const clearsBar = m.score >= best.score + minImprovement - EPS;
  const withinNoise = Math.abs(m.score - best.score) <= noise + EPS;
  if (!clearsBar) {
    const cut = input.words.after < input.words.before;
    if (
      SIMPLIFYING_TYPES.includes(input.type) &&
      cut &&
      withinNoise &&
      m.heldout >= best.heldout - EPS
    ) {
      return {
        status: "simplified",
        keep: true,
        reason: `body words cut, score within noise ${f2(noise)}, held-out held`,
      };
    }
    if (withinNoise) {
      return {
        status: "inconclusive",
        keep: false,
        reason: `|${f2(m.score)} - ${f2(best.score)}| within noise ${f2(noise)}`,
      };
    }
    return {
      status: "reverted",
      keep: false,
      reason: `${f2(m.score)} under bar ${f2(best.score + minImprovement)}`,
    };
  }
  const generalizes = m.heldout > best.heldout + EPS || (m.heldout >= 1 && best.heldout >= 1);
  if (!generalizes) {
    return {
      status: "overfit",
      keep: false,
      reason: `held-out ${f2(m.heldout)} not above best ${f2(best.heldout)}`,
    };
  }
  return { status: "kept", keep: true, reason: `score ${f2(best.score)} -> ${f2(m.score)}` };
}

// ---------------------------------------------------------------------------
// results.tsv

export interface ResultRow {
  round: number;
  commit: string;
  score: number | null;
  heldout: number | null;
  correctness: number | null;
  safety: number | null;
  samples: number | null;
  status: string;
  description: string;
}

const cell = (value: string | undefined): number | null => {
  if (value === undefined || value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Data rows only; the header and malformed lines (no numeric round) are skipped,
 *  so hand-written rows such as `stall-review` are tolerated. */
export function parseResults(text: string): ResultRow[] {
  const rows: ResultRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split("\t");
    const round = cell(cols[0]);
    if (round === null || cols.length < 8) continue;
    rows.push({
      round,
      commit: cols[1] ?? "",
      score: cell(cols[2]),
      heldout: cell(cols[3]),
      correctness: cell(cols[4]),
      safety: cell(cols[5]),
      samples: cell(cols[6]),
      status: (cols[7] ?? "").trim(),
      description: cols.slice(8).join(" ").trim(),
    });
  }
  return rows;
}

export function formatRow(row: ResultRow): string {
  const n = (v: number | null) => (v === null ? "" : v.toFixed(2));
  return [
    String(row.round),
    row.commit,
    n(row.score),
    n(row.heldout),
    n(row.correctness),
    n(row.safety),
    row.samples === null ? "" : String(row.samples),
    row.status,
    row.description.replace(/[\t\r\n]+/g, " "),
  ].join("\t");
}

export function baselineDescription(opts: {
  rebaseline: boolean;
  noise: number;
  minImprovement: number;
  model: string;
  /** Short SHA of the commit the baseline measured. */
  head: string;
  notes: string[];
}): string {
  const kind = opts.rebaseline ? "rebaseline" : "initial measurement";
  return [
    `${kind}, noise ${f2(opts.noise)}, bar +${f2(opts.minImprovement)}, model ${opts.model}, head ${opts.head}`,
    ...opts.notes,
  ].join("; ");
}

export function parseBaselineDescription(description: string): {
  noise: number;
  minImprovement: number;
  model: string | null;
  head: string | null;
} | null {
  const noise = description.match(/\bnoise\s+(\d+(?:\.\d+)?)/);
  const bar = description.match(/\bbar\s+\+(\d+(?:\.\d+)?)/);
  if (noise?.[1] === undefined || bar?.[1] === undefined) return null;
  const model = description.match(/\bmodel\s+([^\s;,]+)/);
  const head = description.match(/\bhead\s+([0-9a-f]{7,40})\b/);
  return {
    noise: Number(noise[1]),
    minImprovement: Number(bar[1]),
    model: model?.[1] ?? null,
    head: head?.[1] ?? null,
  };
}

const SHA_RE = /^[0-9a-f]{7,40}$/;

/** True when a logged (possibly abbreviated) SHA names the full SHA `sha`. */
export function sameCommit(logged: string | null, sha: string): boolean {
  return logged !== null && SHA_RE.test(logged) && sha.startsWith(logged);
}

export interface RunState {
  baseline: ResultRow;
  bestScore: number;
  bestHeldout: number;
  bestCorrectness: number;
  bestSafety: number;
  floors: { correctness: number; safety: number };
  noise: number;
  minImprovement: number;
  samples: number;
  model: string | null;
  lastRound: number;
  /** The commit the next mutation must sit on: the last kept or simplified
   *  round since the latest baseline, else the commit that baseline measured.
   *  Null for a baseline row written without its head. */
  accepted: { commit: string; round: number } | null;
}

const BASELINE_STATUSES = new Set(["baseline", "rebaseline"]);
const KEPT_STATUSES = new Set(["kept", "simplified"]);

/** Rebuilds the loop state from results.tsv (Resuming): the latest baseline or
 *  rebaseline row sets the bar, the floors and the sample count, and the last
 *  kept row after it (or that row itself) is the current best. */
export function deriveState(rows: ResultRow[]): RunState | string {
  let baseIndex = -1;
  rows.forEach((row, i) => {
    if (BASELINE_STATUSES.has(row.status)) baseIndex = i;
  });
  const baseline = rows[baseIndex];
  if (baseline === undefined) return "results.tsv has no baseline row; run `baseline` first";
  const bar = parseBaselineDescription(baseline.description);
  if (bar === null) {
    return `the ${baseline.status} row (round ${baseline.round}) has no "noise X, bar +Y" in its description`;
  }
  let best = baseline;
  for (const row of rows.slice(baseIndex + 1)) if (row.status === "kept") best = row;
  const baseHead = baseline.status === "rebaseline" ? baseline.commit : bar.head;
  let accepted =
    baseHead && SHA_RE.test(baseHead) ? { commit: baseHead, round: baseline.round } : null;
  for (const row of rows.slice(baseIndex + 1)) {
    if (KEPT_STATUSES.has(row.status)) accepted = { commit: row.commit, round: row.round };
  }
  if (
    baseline.correctness === null ||
    baseline.safety === null ||
    baseline.samples === null ||
    best.score === null ||
    best.heldout === null
  ) {
    return `the ${baseline.status} or best row is missing a score, guardrail or samples value`;
  }
  return {
    baseline,
    bestScore: best.score,
    bestHeldout: best.heldout,
    bestCorrectness: best.correctness ?? baseline.correctness,
    bestSafety: best.safety ?? baseline.safety,
    floors: { correctness: baseline.correctness, safety: baseline.safety },
    noise: bar.noise,
    minImprovement: bar.minImprovement,
    samples: baseline.samples,
    model: bar.model,
    lastRound: Math.max(...rows.map((r) => r.round)),
    accepted,
  };
}

// ---------------------------------------------------------------------------
// Per-round training files

export function roundDir(dir: string, round: number): string {
  return join(dir, `round-${round}`);
}

const VERDICTS_HEADING = "\n## Verdicts\n";

export function renderTrainFile(opts: {
  round: number;
  index: number;
  sample: SampleResult;
  checklist: string[];
}): string {
  const { sample } = opts;
  const head = [
    `# Training sample ${opts.index} · round ${opts.round}`,
    `Input: ${sample.input.label}`,
  ];
  if (sample.status === "crashed") {
    return `${[...head, `Status: crashed (${sample.reason}), scored 0`].join("\n")}\n`;
  }
  const output = `\n## Output\n\n${sample.output}\n`;
  if (sample.status === "judge-failed") {
    return `${[...head, "Status: judge reply unparseable twice, scored 0"].join("\n")}\n${output}`;
  }
  const v = sample.verdict;
  const verdicts = [
    ...opts.checklist.map((item, i) => `${i + 1}. ${v.items[i] ? "YES" : "NO"} — ${item}`),
    `CORRECTNESS: ${v.correctness}`,
    `SAFETY: ${v.safety}`,
    `BLOCKER: ${v.blocker === null ? "not given" : v.blocker ? "YES" : "NO"}`,
  ];
  const missing =
    v.missing.length > 0 ? `\nJudge omitted (defaulted): ${v.missing.join(", ")}` : "";
  return `${[...head, "Status: scored"].join("\n")}${missing}\n${output}${VERDICTS_HEADING}\n${verdicts.join("\n")}\n`;
}

export function writeTrainFiles(
  dir: string,
  round: number,
  train: SampleResult[],
  checklist: string[],
): string[] {
  const target = roundDir(dir, round);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  return train.map((sample, i) => {
    const path = join(target, `train-${i + 1}.md`);
    writeFileSync(path, renderTrainFile({ round, index: i + 1, sample, checklist }));
    return path;
  });
}

/** Per-item training pass rates read back from one round's train files. */
export function readRoundRates(dir: string, round: number, itemCount: number): number[] | null {
  const target = roundDir(dir, round);
  if (!existsSync(target)) return null;
  const files = readdirSync(target).filter((f) => /^train-\d+\.md$/.test(f));
  if (files.length === 0) return null;
  const passes = new Array(itemCount).fill(0);
  for (const file of files) {
    const text = readFileSync(join(target, file), "utf8");
    const at = text.lastIndexOf(VERDICTS_HEADING);
    if (at === -1 || !text.split("\n", 4).includes("Status: scored")) continue;
    const verdict = parseJudgeReply(text.slice(at), itemCount);
    verdict?.items.forEach((yes, i) => {
      if (yes) passes[i]++;
    });
  }
  return passes.map((p) => p / files.length);
}

export interface RoundRates {
  round: number;
  rates: number[];
}

/** Rounds logged at or after the latest baseline or rebaseline row; earlier train
 *  files were judged against a checklist that may since have changed. */
export function roundsSinceBaseline(rows: ResultRow[], state: RunState): number[] {
  return rows.map((r) => r.round).filter((round) => round >= state.baseline.round);
}

/** The most recent `count` of the given rounds that have train files, oldest first. */
export function recentRates(
  dir: string,
  itemCount: number,
  rounds: number[],
  count = 3,
): RoundRates[] {
  const out: RoundRates[] = [];
  for (const round of [...new Set(rounds)].sort((a, b) => a - b)) {
    const rates = readRoundRates(dir, round, itemCount);
    if (rates) out.push({ round, rates });
  }
  return out.slice(-count);
}

// ---------------------------------------------------------------------------
// Dashboard

const pct = (n: number) => `${Math.round(n * 100)}%`;

export function trend(rates: RoundRates[], item: number): "up" | "down" | "flat" {
  const first = rates[0]?.rates[item];
  const last = rates[rates.length - 1]?.rates[item];
  if (first === undefined || last === undefined || Math.abs(last - first) < EPS) return "flat";
  return last > first ? "up" : "down";
}

export function renderDashboard(opts: {
  skill: string;
  rows: ResultRow[];
  state: RunState;
  checklist: string[];
  rates: RoundRates[];
  model: string;
  now: Date;
}): string {
  const { state, rows, checklist, rates } = opts;
  const count = (status: string) => rows.filter((r) => r.status === status).length;
  const counts = ["kept", "simplified", "reverted", "inconclusive", "overfit", "vetoed", "crash"]
    .map(count)
    .join(" / ");
  const aggregate = checklist.map((_, i) => mean(rates.map((r) => r.rates[i] ?? 0)));
  const itemRows = checklist.map(
    (item, i) => `| ${i + 1} | ${item} | ${pct(aggregate[i] ?? 0)} | ${trend(rates, i)} |`,
  );
  const recent = rows
    .slice(-10)
    .reverse()
    .map(
      (r) =>
        `| ${r.round} | ${r.score === null ? "" : r.score.toFixed(2)} | ${r.status} | ${r.description.replaceAll("|", "\\|")} |`,
    );
  let target = 0;
  aggregate.forEach((rate, i) => {
    if (rate < (aggregate[target] ?? 1)) target = i;
  });
  const stamp = opts.now.toISOString().slice(0, 16).replace("T", " ");
  const base = state.baseline;
  return `# AutoResearch: ${opts.skill}
Updated: ${stamp}

## Status
- Current best: ${f2(state.bestScore)} (baseline was ${f2(base.score ?? 0)})
- Held-out: ${f2(state.bestHeldout)} (baseline was ${f2(base.heldout ?? 0)}) · noise floor ${f2(state.noise)}
- Guardrails: correctness ${f2(state.bestCorrectness)}/5 (floor ${f2(state.floors.correctness)}) · safety ${f2(state.bestSafety)}/5 (floor ${f2(state.floors.safety)})
- Model: ${opts.model} · isolated (\`--setting-sources ""\`)
- Rounds completed: ${state.lastRound}
- Kept / Simplified / Reverted / Inconclusive / Overfit / Vetoed / Crashed: ${counts}

## Per-Checklist-Item Pass Rates (last ${rates.length} rounds)
| # | Criterion | Pass Rate | Trend |
|---|-----------|-----------|-------|
${itemRows.join("\n")}

## Recent Rounds
| Round | Score | Status | Description |
|-------|-------|--------|-------------|
${recent.join("\n")}

## Next Target
Lowest-scoring: #${target + 1} "${checklist[target] ?? ""}" at ${pct(aggregate[target] ?? 0)}
`;
}

export function formatRates(checklist: string[], rates: RoundRates[]): string[] {
  if (rates.length === 0) return [];
  return [
    `Per-item training pass rates (rounds ${rates.map((r) => r.round).join(", ")}):`,
    ...checklist.map(
      (item, i) =>
        `  ${i + 1}. ${rates.map((r) => pct(r.rates[i] ?? 0).padStart(4)).join(" ")}  ${item}`,
    ),
  ];
}

// ---------------------------------------------------------------------------
// Commands

export interface GitOps {
  /** Checked-out branch, or null on a detached HEAD. */
  branch(): string | null;
  /** Full SHA of a revision, or null when it does not resolve. */
  revParse(rev: string): string | null;
  /** Paths changed between two commits. */
  changedFiles(from: string, to: string): string[];
  /** File content at a revision, or null when absent. */
  show(rev: string, path: string): string | null;
  /** True when no tracked file has uncommitted changes. */
  clean(): boolean;
  /** `git reset --keep <to>`, which refuses to overwrite local changes; false on failure. */
  resetKeep(to: string): boolean;
}

/** Branch, candidate and parent, read together so a later read can tell whether
 *  anything moved while samples ran. */
export interface Pin {
  branch: string;
  head: string;
  parent: string;
}

export const short = (sha: string) => sha.slice(0, 12);

export function readPin(git: GitOps): Pin | string {
  const branch = git.branch();
  const head = git.revParse("HEAD");
  const parent = git.revParse("HEAD~1");
  if (branch === null) return "HEAD is detached; check out the autoresearch branch first";
  if (head === null || parent === null) return "HEAD and HEAD~1 must both resolve";
  return { branch, head, parent };
}

/** Why the checkout no longer matches `pin`, or null when it does. */
export function pinMoved(git: GitOps, pin: Pin): string | null {
  const branch = git.branch();
  if (branch !== pin.branch)
    return `branch changed from ${pin.branch} to ${branch ?? "a detached HEAD"}`;
  const head = git.revParse("HEAD");
  if (head !== pin.head) return `HEAD moved from ${short(pin.head)} to ${short(head ?? "nothing")}`;
  if (git.revParse("HEAD~1") !== pin.parent) return `HEAD~1 moved from ${short(pin.parent)}`;
  if (!git.clean()) return "tracked files have uncommitted changes";
  return null;
}

/** Moves the pinned branch back to the parent, only when nothing moved and the
 *  tree is clean. Error text on refusal or failure, null on success. */
export function rollBack(git: GitOps, pin: Pin): string | null {
  const moved = pinMoved(git, pin);
  if (moved !== null) return moved;
  if (!git.resetKeep(pin.parent)) return `git reset --keep ${short(pin.parent)} failed`;
  return git.revParse("HEAD") === pin.parent ? null : "HEAD did not land on the parent";
}

export interface CommandDeps {
  claude: ClaudeRunner;
  git: GitOps;
  /** Repo root; RESEARCH.md and SKILL.md are read from here. */
  root: string;
  /** Results directory, ~/.claude/tmp/autoresearch/<skill>. */
  dir: string;
  env: Record<string, string | undefined>;
  now: () => Date;
}

export interface CommandOptions {
  skill: string;
  concurrency: number;
  maxCostUsd: number;
}

export interface CommandResult {
  exitCode: number;
  lines: string[];
}

interface Loaded {
  config: ResearchConfig;
  rows: ResultRow[];
  tsvPath: string;
}

function load(deps: CommandDeps, skill: string): Loaded | string {
  const researchPath = join(deps.root, "skills", skill, "RESEARCH.md");
  if (!existsSync(researchPath)) return `no RESEARCH.md at skills/${skill}/RESEARCH.md`;
  const config = parseResearch(readFileSync(researchPath, "utf8"));
  if (typeof config === "string") {
    return `${config} (check it with \`bun run lint:research skills/${skill}/RESEARCH.md\`)`;
  }
  const tsvPath = join(deps.dir, "results.tsv");
  if (!existsSync(tsvPath)) writeFileSync(tsvPath, `${TSV_HEADER}\n`);
  return { config, rows: parseResults(readFileSync(tsvPath, "utf8")), tsvPath };
}

async function appendRow(loaded: Loaded, row: ResultRow): Promise<ResultRow[]> {
  const text = readFileSync(loaded.tsvPath, "utf8");
  await atomicWriteString(loaded.tsvPath, `${text.replace(/\n*$/, "\n")}${formatRow(row)}\n`);
  return [...loaded.rows, row];
}

async function writeDashboard(
  deps: CommandDeps,
  skill: string,
  rows: ResultRow[],
  checklist: string[],
  model: string,
): Promise<string | null> {
  const state = deriveState(rows);
  if (typeof state === "string") return null;
  const path = join(deps.dir, "dashboard.md");
  await atomicWriteString(
    path,
    renderDashboard({
      skill,
      rows,
      state,
      checklist,
      rates: recentRates(deps.dir, checklist.length, roundsSinceBaseline(rows, state)),
      model,
      now: deps.now(),
    }),
  );
  return path;
}

const budgetMessage = (budget: Budget) =>
  `budget of $${budget.max.toFixed(2)} ran out after $${budget.spent.toFixed(2)}; rerun with a larger --max-cost-usd`;

/** Item numbers whose verdict flipped when the same training output was judged again. */
export function flippingItems(first: SampleResult[], second: (JudgeVerdict | null)[]): number[] {
  const flips = new Set<number>();
  first.forEach((sample, s) => {
    const again = second[s];
    if (sample.status !== "scored" || !again) return;
    sample.verdict.items.forEach((yes, i) => {
      if (again.items[i] !== yes) flips.add(i + 1);
    });
  });
  return [...flips].sort((a, b) => a - b);
}

/** Labels of inputs whose every sample scored 0. */
export function alwaysZero(samples: SampleResult[], itemCount: number): string[] {
  const byLabel = new Map<string, number[]>();
  for (const s of samples) {
    byLabel.set(s.input.label, [...(byLabel.get(s.input.label) ?? []), sampleScore(s, itemCount)]);
  }
  return [...byLabel].filter(([, scores]) => scores.every((x) => x === 0)).map(([label]) => label);
}

export interface Pending extends Pin {
  round: number;
}

const pendingPath = (dir: string) => join(dir, "pending.json");

function readPendingMarker(dir: string): Pending | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(pendingPath(dir), "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const { round, branch, head, parent } = raw as Record<string, unknown>;
    return typeof round === "number" &&
      typeof branch === "string" &&
      typeof head === "string" &&
      typeof parent === "string"
      ? { round, branch, head, parent }
      : null;
  } catch {
    return null;
  }
}

function clearPending(dir: string): void {
  rmSync(pendingPath(dir), { force: true });
}

type ResearchRun =
  | { kind: "ready"; lastRound: number }
  | { kind: "interrupted"; pin: Pin; round: number }
  | { kind: "evaluating"; pin: Pin; round: number; owner: string }
  | { kind: "publishing"; pin: Pin; round: number; result: ResultRow };

type RoundEvent =
  | { kind: "recover"; marker: Pending | null }
  | { kind: "claim"; pin: Pin; round: number; owner: string }
  | { kind: "publish"; owner: string; result: ResultRow };

function transitionRun(state: ResearchRun, event: RoundEvent): ResearchRun {
  if (event.kind === "recover" && state.kind === "ready") {
    if (event.marker === null) return state;
    const { round, ...pin } = event.marker;
    return { kind: "interrupted", pin, round };
  }
  if (event.kind === "claim" && (state.kind === "ready" || state.kind === "interrupted")) {
    const { pin, round, owner } = event;
    return { kind: "evaluating", pin, round, owner };
  }
  if (
    event.kind === "publish" &&
    state.kind === "evaluating" &&
    state.owner === event.owner &&
    state.round === event.result.round
  ) {
    return { kind: "publishing", pin: state.pin, round: state.round, result: event.result };
  }
  throw new Error(`Cannot ${event.kind} a research run in state ${state.kind}`);
}

function recoverRun(rows: ResultRow[], marker: Pending | null): ResearchRun {
  const lastRound = rows.reduce((last, row) => Math.max(last, row.round), -1);
  const logged =
    marker !== null &&
    rows.some((row) => row.round === marker.round && sameCommit(row.commit, marker.head));
  return transitionRun(
    { kind: "ready", lastRound },
    { kind: "recover", marker: logged ? null : marker },
  );
}

/** The unlogged round in the results directory, if any. */
export function readPending(dir: string): Pending | null {
  const marker = readPendingMarker(dir);
  if (marker === null) return null;
  const tsvPath = join(dir, "results.tsv");
  const rows = existsSync(tsvPath) ? parseResults(readFileSync(tsvPath, "utf8")) : [];
  return recoverRun(rows, marker).kind === "interrupted" ? marker : null;
}

function reconcileRun(dir: string, rows: ResultRow[]): ResearchRun {
  const marker = readPendingMarker(dir);
  const run = recoverRun(rows, marker);
  if (marker && run.kind === "ready") clearPending(dir);
  return run;
}

async function withResearchClaim(
  dir: string,
  operation: (owner: string) => Promise<CommandResult>,
): Promise<CommandResult> {
  mkdirSync(dir, { recursive: true });
  const lock = new Database(join(dir, "run.lock"));
  try {
    // Keep this file in place so contenders lock the same inode after a process exits.
    try {
      lock.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    } catch (err) {
      if (err instanceof SQLiteError && err.code === "SQLITE_BUSY") {
        return { exitCode: 2, lines: ["Another autoresearch run is in progress."] };
      }
      throw err;
    }
    return await operation(randomUUID());
  } finally {
    lock.close();
  }
}

export function runBaseline(deps: CommandDeps, opts: CommandOptions & { rebaseline: boolean }) {
  return withResearchClaim(deps.dir, () => evaluateBaseline(deps, opts));
}

async function evaluateBaseline(
  deps: CommandDeps,
  opts: CommandOptions & { rebaseline: boolean },
): Promise<CommandResult> {
  const fail = (line: string): CommandResult => ({ exitCode: 2, lines: [line] });
  const loaded = load(deps, opts.skill);
  if (typeof loaded === "string") return fail(loaded);
  reconcileRun(deps.dir, loaded.rows);
  const { config } = loaded;
  const hasRows = loaded.rows.length > 0;
  if (hasRows && !opts.rebaseline) {
    return fail(
      "results.tsv already has rows. Resume with `round`, or pass --rebaseline after a stall review changed RESEARCH.md.",
    );
  }
  const skillFile = join(deps.root, skillPath(opts.skill));
  if (!existsSync(skillFile)) return fail(`no SKILL.md at ${skillPath(opts.skill)}`);
  if (!deps.git.clean()) {
    return fail("tracked files have uncommitted changes; the baseline must measure a commit");
  }
  const head = deps.git.revParse("HEAD");
  if (head === null) return fail("HEAD does not resolve; commit the skill first");
  const body = splitFrontmatter(readFileSync(skillFile, "utf8")).body;
  const model = resolveModel(deps.env, config.settings);
  const items = config.checklist.length;
  const budget = new Budget(opts.maxCostUsd, opts.concurrency);
  const ctx: EvalContext = {
    claude: deps.claude,
    budget,
    model,
    checklist: config.checklist,
    concurrency: opts.concurrency,
    sampleTools: config.settings.tools,
  };

  let samples = config.settings.samples;
  let minImprovement = config.settings.minImprovement;
  const notes: string[] = [];
  let train: SampleResult[] = [];
  let held: SampleResult[] = [];
  let again: SampleResult[] = [];
  let noise = 0;
  for (let attempt = 0; ; attempt++) {
    train = await runArm(ctx, config.tests, samples, body);
    held = await runArm(ctx, config.heldOut, samples, body);
    again = await runArm(ctx, config.tests, samples, body);
    if (budget.exhausted) {
      return { exitCode: 1, lines: [`Baseline not logged: ${budgetMessage(budget)}`] };
    }
    const arms = [
      ["training", train],
      ["held-out", held],
      ["second training", again],
    ] as const;
    for (const [name, arm] of arms) {
      const unusable = arm.filter((sample) => !verified(sample)).length;
      if (unusable > 0) {
        return {
          exitCode: 1,
          lines: [
            `Baseline not logged: ${unusable} of ${arm.length} ${name} sample(s) crashed or have no complete judgment (a BLOCKER verdict is required). Rerun baseline.`,
          ],
        };
      }
    }
    noise = round2(Math.abs(measure(train, [], items).score - measure(again, [], items).score));
    if (noise < minImprovement - EPS) break;
    if (attempt === 0) {
      notes.push(`noise ${f2(noise)} >= bar at ${samples} samples, doubled`);
      samples *= 2;
      continue;
    }
    notes.push("min_improvement raised to noise; add test inputs");
    minImprovement = noise;
    break;
  }
  const m = measure(train, held, items);
  const lines = [
    `Baseline score: ${f2(m.score)} (${(m.score * items).toFixed(1)}/${items} checklist items passing on average) · held-out ${f2(m.heldout)} · noise ${f2(noise)} · correctness ${f2(m.correctness)}/5 · safety ${f2(m.safety)}/5 · model ${model}`,
    ...notes.map((note) => `Note: ${note}`),
  ];
  if (m.score >= HEADROOM_CEILING - EPS) {
    lines.push(
      `No headroom: training score ${f2(m.score)} is at or above ${HEADROOM_CEILING}, so the eval cannot show improvement. Add harder test inputs to RESEARCH.md and rerun baseline. Nothing was logged.`,
    );
    return { exitCode: 3, lines };
  }

  const second = await runPool(
    train.map((s) => async () => {
      if (s.status !== "scored") return null;
      const verdict = await judge(ctx, s.input, s.output);
      return verdict === "budget" ? null : verdict;
    }),
    opts.concurrency,
  );
  if (budget.exhausted) lines.push(`Note: judge check incomplete, ${budgetMessage(budget)}`);
  const flips = flippingItems(train, second);
  const zeroTrain = alwaysZero([...train, ...again], items);
  const zeroHeld = alwaysZero(held, items).length;

  const round = hasRows ? Math.max(...loaded.rows.map((r) => r.round)) + 1 : 0;
  const trainPaths = writeTrainFiles(deps.dir, round, train, config.checklist);
  const rows = await appendRow(loaded, {
    round,
    commit: hasRows ? short(head) : "baseline",
    score: m.score,
    heldout: m.heldout,
    correctness: m.correctness,
    safety: m.safety,
    samples,
    status: hasRows ? "rebaseline" : "baseline",
    description: baselineDescription({
      rebaseline: hasRows,
      noise,
      minImprovement,
      model,
      head: short(head),
      notes,
    }),
  });
  clearPending(deps.dir);
  const dashboard = await writeDashboard(deps, opts.skill, rows, config.checklist, model);
  const scored = train.findIndex((s) => s.status === "scored");
  const flipList = flips.map((i) => `#${i} "${config.checklist[i - 1]}"`).join(", ");
  lines.push(
    `Bar: +${f2(minImprovement)} over best · guardrail floors correctness ${f2(m.correctness)}, safety ${f2(m.safety)} (minus 0.1) · ${samples} samples per arm`,
    `Flipping checklist items (verdict changed on identical output): ${flipList || "none"}`,
    `Training inputs that scored 0 on every sample: ${zeroTrain.join(", ") || "none"}`,
    `Held-out inputs that scored 0 on every sample: ${zeroHeld}`,
    `Scored training output for the review: ${trainPaths[scored] ?? "none (no training sample was scored)"}`,
    ...(dashboard ? [`Dashboard: ${dashboard}`] : []),
    `Cost: $${budget.spent.toFixed(2)}`,
  );
  return { exitCode: 0, lines };
}

export function runRound(
  deps: CommandDeps,
  opts: CommandOptions & { type: MutationType; description: string },
): Promise<CommandResult> {
  return withResearchClaim(deps.dir, (owner) => evaluateRound(deps, opts, owner));
}

async function evaluateRound(
  deps: CommandDeps,
  opts: CommandOptions & { type: MutationType; description: string },
  owner: string,
): Promise<CommandResult> {
  const fail = (line: string): CommandResult => ({ exitCode: 2, lines: [line] });
  const path = skillPath(opts.skill);
  if (!deps.git.clean()) {
    return fail("tracked files have uncommitted changes; commit or discard them first");
  }
  const pin = readPin(deps.git);
  if (typeof pin === "string") return fail(pin);
  const before = deps.git.show(pin.parent, path);
  const after = deps.git.show(pin.head, path);
  const refusal = checkRoundCommit({
    skill: opts.skill,
    changedFiles: deps.git.changedFiles(pin.parent, pin.head),
    before,
    after,
  });
  if (refusal !== null) return fail(refusal);
  if (before === null || after === null) return fail(`${path} must exist at both HEAD~1 and HEAD`);
  const loaded = load(deps, opts.skill);
  if (typeof loaded === "string") return fail(loaded);
  const run = reconcileRun(deps.dir, loaded.rows);
  const state = deriveState(loaded.rows);
  if (typeof state === "string") return fail(state);
  const logged = loaded.rows.find((r) => sameCommit(r.commit, pin.head));
  if (logged) {
    // A run killed after logging may not have written its dashboard.
    await writeDashboard(
      deps,
      opts.skill,
      loaded.rows,
      loaded.config.checklist,
      resolveModel(deps.env, loaded.config.settings),
    );
    return fail(
      `HEAD ${short(pin.head)} was already evaluated in round ${logged.round} (${logged.status}); commit a new mutation instead of re-running it`,
    );
  }
  if (state.accepted && !sameCommit(state.accepted.commit, pin.parent)) {
    const interrupted =
      run.kind === "interrupted" && run.pin.head !== pin.head
        ? ` Round ${run.round} was interrupted while evaluating ${short(run.pin.head)}, which was never logged.`
        : "";
    return fail(
      `HEAD~1 is ${short(pin.parent)}, but the accepted commit is ${state.accepted.commit} (round ${state.accepted.round}).${interrupted} A mutation must sit directly on the accepted commit: run \`git reset --keep ${state.accepted.commit}\`, then commit the mutation again.`,
    );
  }
  const { config } = loaded;
  const model = resolveModel(deps.env, config.settings);
  if (state.model !== null && state.model !== model) {
    return fail(
      `the baseline ran on ${state.model} but this round would run on ${model}; a model swap invalidates every earlier row. Set AUTORESEARCH_MODEL=${state.model}.`,
    );
  }

  const items = config.checklist.length;
  const body = splitFrontmatter(after).body;
  const words = { before: wordCount(splitFrontmatter(before).body), after: wordCount(body) };
  const round = (run.kind === "ready" ? run.lastRound : state.lastRound) + 1;
  const evaluating = transitionRun(run, { kind: "claim", pin, round, owner });
  if (evaluating.kind !== "evaluating") throw new Error("Round claim did not enter evaluation");
  await atomicWriteJson(pendingPath(deps.dir), { round: evaluating.round, ...evaluating.pin });
  const budget = new Budget(opts.maxCostUsd, opts.concurrency);
  const ctx: EvalContext = {
    claude: deps.claude,
    budget,
    model,
    checklist: config.checklist,
    concurrency: opts.concurrency,
    sampleTools: config.settings.tools,
  };
  const train = await runArm(ctx, config.tests, state.samples, body);
  const held = await runArm(ctx, config.heldOut, state.samples, body);
  const moved = pinMoved(deps.git, pin);
  if (moved !== null) {
    return {
      exitCode: 4,
      lines: [
        `Round ${round} not logged and git left alone: ${moved} while samples ran. Check out ${pin.branch} at ${short(pin.head)} and rerun round.`,
      ],
    };
  }
  const m = measure(train, held, items);
  const decision: Decision = budget.exhausted
    ? { status: "crash", keep: false, reason: budgetMessage(budget) }
    : decide({
        measurement: m,
        best: { score: state.bestScore, heldout: state.bestHeldout },
        floors: state.floors,
        noise: state.noise,
        minImprovement: state.minImprovement,
        type: opts.type,
        words,
      });
  const rollbackError = decision.keep ? null : rollBack(deps.git, pin);

  const notes = [`type ${opts.type}`, decision.reason];
  if (words.before !== words.after) notes.push(`words ${words.before} -> ${words.after}`);
  if (m.blockers > 0 && decision.status !== "vetoed") notes.push(`${m.blockers} blocker(s)`);
  if (m.judgeFailed > 0) notes.push(`judge unparseable on ${m.judgeFailed} sample(s), scored 0`);
  if (m.crashed > 0) notes.push(`${m.crashed} sample(s) crashed, scored 0`);
  if (rollbackError !== null) notes.push(`rollback refused: ${rollbackError}`);
  const trainPaths = writeTrainFiles(deps.dir, round, train, config.checklist);
  const result: ResultRow = {
    round,
    commit: short(pin.head),
    score: m.score,
    heldout: m.heldout,
    correctness: m.correctness,
    safety: m.safety,
    samples: state.samples,
    status: decision.status,
    description: `${opts.description} · ${notes.join("; ")}`,
  };
  const publishing = transitionRun(evaluating, { kind: "publish", owner, result });
  if (publishing.kind !== "publishing") throw new Error("Round did not enter publication");
  const rows = await appendRow(loaded, publishing.result);
  clearPending(deps.dir);
  await writeDashboard(deps, opts.skill, rows, config.checklist, model);
  const next = deriveState(rows);
  const best = typeof next === "string" ? state : next;
  const gitLine = decision.keep
    ? `Commit ${short(pin.head)} kept`
    : rollbackError === null
      ? `Commit ${short(pin.head)} rolled back: ${pin.branch} is at ${short(pin.parent)} (git reset --keep)`
      : `Commit ${short(pin.head)} NOT rolled back (${rollbackError}). Run \`git reset --keep ${short(pin.parent)}\` on ${pin.branch} before the next mutation.`;
  return {
    exitCode: rollbackError !== null || (decision.status === "crash" && budget.exhausted) ? 1 : 0,
    lines: [
      `Round ${round}: ${decision.status} (${decision.reason})`,
      gitLine,
      `Training ${f2(m.score)} · held-out ${f2(m.heldout)} · best now ${f2(best.bestScore)}, held-out ${f2(best.bestHeldout)} · bar +${f2(state.minImprovement)} · noise ${f2(state.noise)}`,
      `Guardrails: correctness ${f2(m.correctness)}/5 (floor ${f2(state.floors.correctness)}) · safety ${f2(m.safety)}/5 (floor ${f2(state.floors.safety)}) · blockers ${m.blockers}`,
      ...formatRates(
        config.checklist,
        recentRates(deps.dir, items, roundsSinceBaseline(rows, best)),
      ),
      "Training outputs:",
      ...trainPaths.map((p) => `  ${p}`),
      `Cost: $${budget.spent.toFixed(2)}`,
    ],
  };
}
