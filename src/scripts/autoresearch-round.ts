#!/usr/bin/env bun
// Runs the mechanical half of an /autoresearch measurement in one call, so the
// model spends no turns scoring samples and never sees a held-out output. The
// logic lives in src/lib/autoresearch.ts; this file wires it to git and `claude -p`.
//
// Exit 0: the call logged a row (any status, including crash from crashed samples).
// Exit 1: the cost ceiling ran out, a baseline arm had unusable samples, or a
//         logged round could not be rolled back.
// Exit 2: refused before spending (bad arguments, HEAD not a fresh mutation on
//         the accepted commit, dirty tree, missing baseline, model swap).
// Exit 3: baseline has no headroom (training score >= 0.95); nothing logged.
// Exit 4: the branch, HEAD, HEAD~1 or the tree changed while samples ran; nothing
//         logged and git left alone.

import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClaudeReply,
  type ClaudeRequest,
  type CommandResult,
  type GitOps,
  MUTATION_TYPES,
  type MutationType,
  parseClaudeOutput,
  runBaseline,
  runRound,
} from "../lib/autoresearch.ts";
import {
  collectText,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  measurementEnv,
  settlesWithin,
} from "../lib/process-tree.ts";

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_MAX_COST = 5;
const RUN_TIMEOUT_MS = 600_000;

export const HELP = `Usage:
  bun ~/.claude/src/scripts/autoresearch-round.ts baseline <skill> [--rebaseline] [options]
  bun ~/.claude/src/scripts/autoresearch-round.ts round <skill> --type <a-g> --description "<text>" [options]

Run from the repo that holds skills/<skill>/. Reads skills/<skill>/RESEARCH.md and
~/.claude/tmp/autoresearch/<skill>/results.tsv, and writes results.tsv, dashboard.md
and round-<N>/train-<i>.md there. Held-out outputs are judged in memory only.

  baseline   Measures training, held-out and a second training run for the noise
             floor, checks the judge, and logs row 0. --rebaseline logs a
             rebaseline row after a stall review changed RESEARCH.md.
  round      Evaluates the mutation committed at HEAD (it must change only
             skills/<skill>/SKILL.md, frontmatter untouched, on top of the
             accepted commit, and not already logged), applies DECIDE, rolls
             back to HEAD~1 with git reset --keep unless the status is kept or
             simplified, and logs the row. It changes nothing in git when the
             branch, HEAD or the tree moved while samples ran.

Options:
  --type <a-g>          mutation type from the skill's HYPOTHESIZE list (round only)
  --description <text>  the hypothesis line (round only)
  --concurrency <n>     claude -p calls in flight (default ${DEFAULT_CONCURRENCY})
  --max-cost-usd <n>    ceiling for the whole call (default ${DEFAULT_MAX_COST}); the overrun is
                        bounded by the calls already in flight
  -h, --help            show this text

The model is AUTORESEARCH_MODEL, else RESEARCH.md \`model\`, else claude-sonnet-5-5.`;

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: proc.exitCode === 0, out: new TextDecoder().decode(proc.stdout) };
}

export function gitOps(root: string): GitOps {
  return {
    branch: () => {
      const r = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      return r.ok ? r.out.trim() : null;
    },
    revParse: (rev) => {
      const r = git(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
      return r.ok ? r.out.trim() : null;
    },
    changedFiles: (from, to) =>
      git(root, ["diff", "--name-only", from, to]).out.split("\n").filter(Boolean),
    show: (rev, path) => {
      const r = git(root, ["show", `${rev}:${path}`]);
      return r.ok ? r.out : null;
    },
    clean: () => {
      const r = git(root, ["status", "--porcelain", "--untracked-files=no"]);
      return r.ok && r.out.trim() === "";
    },
    resetKeep: (to) => git(root, ["reset", "--keep", to]).ok,
  };
}

/** The isolated `claude -p` from the skill's Sample Isolation section. The prompt
 *  goes over stdin so an input starting with `-` is never read as a flag. */
export function claudeArgs(req: ClaudeRequest): string[] {
  const cmd = [
    "claude",
    "-p",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--model",
    req.model,
    "--no-session-persistence",
    "--output-format",
    "json",
    "--max-budget-usd",
    req.maxBudgetUsd.toFixed(4),
  ];
  if (req.tools.length === 0) {
    cmd.push("--tools", "");
  } else {
    cmd.push("--restricted", "--tools", req.tools.join(","), "--permission-mode", "acceptEdits");
  }
  if (req.appendSystemPrompt !== undefined) {
    cmd.push("--append-system-prompt", req.appendSystemPrompt);
  }
  return cmd;
}

/** Each call runs in its own empty directory under `sandbox`, removed afterwards,
 *  so no sample sees another's files or anything in the repo. */
export function claudeRunner(sandbox: string) {
  const env = measurementEnv();
  // Claude Code refuses to start inside another session while this is set.
  delete env.CLAUDECODE;
  return async (req: ClaudeRequest): Promise<ClaudeReply> => {
    const cwd = mkdtempSync(join(sandbox, "call-"));
    try {
      return await runClaude(req, cwd, env);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

async function runClaude(
  req: ClaudeRequest,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<ClaudeReply> {
  const proc = Bun.spawn({
    cmd: claudeArgs(req),
    cwd,
    env,
    stdin: new Blob([req.prompt]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const stdout = collectText(proc.stdout);
  const finished = Promise.all([proc.exited, stdout.done]);
  if (!(await settlesWithin(finished, RUN_TIMEOUT_MS))) {
    killProcessTree(proc);
    await settlesWithin(finished, KILL_DRAIN_GRACE_MS);
    stdout.cancel();
    return { text: null, costUsd: null, budgetHit: false, error: "timed out" };
  }
  return parseClaudeOutput(stdout.text());
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  const [command, skill] = argv;
  if ((command !== "baseline" && command !== "round") || !skill || skill.startsWith("-")) {
    console.error(HELP);
    return 2;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(skill)) {
    console.error(`[autoresearch] "${skill}" is not a skill folder name`);
    return 2;
  }
  const concurrency = Number(flag(argv, "--concurrency") ?? DEFAULT_CONCURRENCY);
  const maxCostUsd = Number(flag(argv, "--max-cost-usd") ?? DEFAULT_MAX_COST);
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    console.error("[autoresearch] --concurrency must be a positive integer");
    return 2;
  }
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    console.error("[autoresearch] --max-cost-usd must be a positive number");
    return 2;
  }
  const top = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (!top.ok) {
    console.error("[autoresearch] run this from inside the git repo that holds skills/<skill>/");
    return 2;
  }
  if (!Bun.which("claude")) {
    console.error("[autoresearch] claude CLI not found on PATH");
    return 2;
  }
  const root = top.out.trim();
  const sandbox = mkdtempSync(join(tmpdir(), "autoresearch-"));
  const deps = {
    claude: claudeRunner(sandbox),
    git: gitOps(root),
    root,
    dir: join(homedir(), ".claude", "tmp", "autoresearch", skill),
    env: process.env,
    now: () => new Date(),
  };
  let result: CommandResult;
  try {
    if (command === "baseline") {
      result = await runBaseline(deps, {
        skill,
        concurrency,
        maxCostUsd,
        rebaseline: argv.includes("--rebaseline"),
      });
    } else {
      const type = flag(argv, "--type");
      const description = flag(argv, "--description")?.trim();
      if (!MUTATION_TYPES.includes(type as MutationType) || !description) {
        console.error('[autoresearch] round needs --type <a-g> and --description "<text>"');
        return 2;
      }
      result = await runRound(deps, {
        skill,
        concurrency,
        maxCostUsd,
        type: type as MutationType,
        description,
      });
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
  const out = result.exitCode === 0 ? console.log : console.error;
  for (const line of result.lines) out(line);
  return result.exitCode;
}

if (import.meta.main) process.exit(await main());
