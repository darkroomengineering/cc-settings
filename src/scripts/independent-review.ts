#!/usr/bin/env bun

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { resolveClaudeModel, runClaudePrint } from "../lib/claude-bridge.ts";
import {
  buildReviewPrompt,
  parseReviewArgs,
  type ReviewScope,
  resolveCodexModel,
  runCodexExec,
  sanitizeOutput,
} from "../lib/codex.ts";
import { runGit } from "../lib/git.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";
import { whichCommand } from "../lib/platform.ts";
import {
  collectText,
  independentReviewEnv,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  settlesWithin,
} from "../lib/process-tree.ts";
import { PRIVATE_KEY_HEADER, redactSecrets } from "../lib/redact.ts";

type Family = "claude" | "codex" | "gemini";
type Request = { kind: "ask"; question: string } | { kind: "review"; scope: ReviewScope };
type Result = { output: string; model?: string } | { error: string };

const USAGE =
  "Usage: independent-review.ts <ask|review> --author <claude|codex|gemini> " +
  "[--exclude <family>]... [--provider <family>] " +
  "(ask: -- <question>; review: [--staged | --base <ref> | --commit <sha>])\n" +
  "Stage new files to include them in the Git diff.";
const ROUTES = {
  ask: {
    claude: ["codex", "gemini"],
    codex: ["claude", "gemini"],
    gemini: ["codex", "claude"],
  },
  review: {
    claude: ["codex", "gemini"],
    codex: ["gemini", "claude"],
    gemini: ["codex", "claude"],
  },
} as const;
const TIMEOUT_MS = 5 * 60_000;
const AGY_AGENT = "darkroom-independent-review";
const AGY_MODEL = "gemini-4-hydrogen-medium";
const CODEX_MODEL = "gpt-6.2-sol";

function isFamily(value: string | undefined): value is Family {
  return value === "claude" || value === "codex" || value === "gemini";
}

function parseArgs(args: string[]): { request: Request; providers: Family[] } {
  const [kind, ...flags] = args;
  if (kind !== "ask" && kind !== "review") throw new Error("Choose ask or review.");

  let author: Family | undefined;
  let provider: Family | undefined;
  const excluded = new Set<Family>();
  let index = 0;
  for (; index < flags.length; index += 2) {
    const key = flags[index];
    if (key !== "--author" && key !== "--provider" && key !== "--exclude") break;
    const family = flags[index + 1];
    if (!isFamily(family)) throw new Error(`${key} requires claude, codex, or gemini.`);
    if ((key === "--author" && author) || (key === "--provider" && provider)) {
      throw new Error(`${key} can only be set once.`);
    }
    if (key === "--author") author = family;
    else if (key === "--provider") provider = family;
    else excluded.add(family);
  }
  if (!author) throw new Error("Specify the author model family with --author.");
  excluded.add(author);
  if (provider && excluded.has(provider)) {
    throw new Error("The selected provider is an author or was excluded.");
  }

  const providers = provider ? [provider] : ROUTES[kind][author].filter((p) => !excluded.has(p));
  const rest = flags.slice(index);
  if (kind === "ask") {
    const question = rest.slice(1).join(" ").trim();
    if (rest[0] !== "--" || !question) throw new Error("Pass the question after --.");
    return { request: { kind, question }, providers };
  }
  const review = parseReviewArgs(rest);
  if (!review.ok) throw new Error(review.error);
  if (review.force || review.model) throw new Error("Choose a provider with --provider.");
  return { request: { kind, scope: review.scope }, providers };
}

async function reviewSnapshot(scope: ReviewScope): Promise<string> {
  const diffFlags = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--submodule=short",
    "--raw",
    "-z",
    "--patch",
    "--no-renames",
  ];
  const git = (...args: string[]) => runGit(args, { trim: false, throwOnFailure: true });
  async function capture(command: "diff" | "show", ...args: string[]): Promise<string> {
    const output = await git(command, ...diffFlags, ...args, "--");
    if (!output) return "";
    // Read paths and patch from the same Git invocation. Disabling rename
    // detection gives every raw entry one path, including both sides of a move.
    const boundary = output.indexOf("\0\0");
    const metadata = output.slice(0, boundary).split("\0");
    if (boundary === -1 || metadata.length % 2 !== 0) {
      throw new Error("Git did not supply verifiable patch paths. No provider was called.");
    }
    for (let index = 0; index < metadata.length; index += 2) {
      const header = metadata[index];
      const path = metadata[index + 1];
      if (!header?.startsWith(":") || !path) {
        throw new Error("Git did not supply verifiable patch paths. No provider was called.");
      }
      const name = posix.basename(path).toLowerCase();
      if (name.startsWith(".env") && name !== ".env.example") {
        throw new Error("The selected patch changes a dotenv file. No provider was called.");
      }
    }
    return output.slice(boundary + 2);
  }
  switch (scope.kind) {
    case "staged":
      return capture("diff", "--cached");
    case "base":
      return capture("diff", `${scope.branch}...HEAD`);
    case "commit": {
      const commit = await git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${scope.sha}^{commit}`,
      );
      return capture("show", "--format=", "--no-notes", "--no-show-signature", commit.trim());
    }
    case "uncommitted": {
      const staged = await capture("diff", "--cached");
      const unstaged = await capture("diff");
      return [staged && `Staged diff:\n${staged}`, unstaged && `Unstaged diff:\n${unstaged}`]
        .filter(Boolean)
        .join("\n");
    }
  }
}

function redactReviewEvidence(line: string): string {
  return redactSecrets(
    line
      .replace(
        /\b((?:AWS_SECRET_ACCESS_KEY|DATABASE_URL)\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/gi,
        "$1[redacted]",
      )
      .replace(
        /("(?:password|api[_-]?key|access[_-]?token|secret|AWS_SECRET_ACCESS_KEY|DATABASE_URL)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
        '$1"[redacted]"',
      ),
  );
}

function agyResult(stdout: string, model: string): Result {
  try {
    const events: unknown[] = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const init = events.find((event) => isPlainObject(event) && event.event === "init");
    if (
      !isPlainObject(init) ||
      !isPlainObject(init.init) ||
      init.init.permission_mode !== "strict" ||
      init.init.model !== model
    ) {
      return { error: "agy did not confirm strict mode and the selected Gemini model." };
    }
    const results = events.filter((event) => isPlainObject(event) && event.event === "result");
    const envelope = results[0];
    if (results.length === 1 && isPlainObject(envelope) && isPlainObject(envelope.result)) {
      const { status, response } = envelope.result;
      if (status === "SUCCESS" && typeof response === "string") return { output: response, model };
      return { error: "agy did not complete the model turn." };
    }
  } catch {
    // Never echo the event stream, which can include the request and tool traces.
  }
  return { error: "agy did not return a valid headless result." };
}

async function runGemini(prompt: string, dir: string, pin?: string): Promise<Result> {
  const agy = whichCommand("agy");
  if (!agy) return { error: "agy is not installed on PATH." };
  const model = pin ?? (process.env.AGY_REVIEW_MODEL?.trim() || AGY_MODEL);
  if (!/^gemini-[0-9][a-z0-9.-]*$/.test(model)) {
    return { error: "AGY_REVIEW_MODEL must be a Gemini model slug." };
  }
  const agentsDir = join(dir, ".agents", "agents");
  await mkdir(agentsDir, { recursive: true });
  await writeFile(
    join(agentsDir, `${AGY_AGENT}.md`),
    [
      "---",
      `name: ${AGY_AGENT}`,
      "description: Reviews supplied evidence without tools.",
      "mainAgent: true",
      "subagent: false",
      "tools: [finish]",
      "commandExecutionPolicy: off",
      "inheritMcp: false",
      "inheritCustomizations: false",
      "---",
      "Give a second opinion or review based on the supplied evidence. Return text only.",
    ].join("\n"),
  );
  // A headless CLI can inherit permissive preferences; the tool boundary is
  // local to this run even if the user allows these actions elsewhere.
  const settings = {
    agentMode: "",
    toolPermission: "strict",
    allowNonWorkspaceAccess: false,
    permissions: {
      deny: [
        "command(*)",
        "unsandboxed(*)",
        "read_file(*)",
        "write_file(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
        "mcp(*)",
      ],
    },
  };
  const proc = Bun.spawn(
    [
      agy,
      "--agent",
      AGY_AGENT,
      "--model",
      model,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--settings",
      JSON.stringify(settings),
      "--print-timeout",
      "5m",
    ],
    {
      cwd: dir,
      env: independentReviewEnv(),
      stdin: new Blob([`${JSON.stringify({ event: "user", message: { content: prompt } })}\n`]),
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const stdout = collectText(proc.stdout);
  const finished = Promise.all([proc.exited, stdout.done]);
  if (!(await settlesWithin(finished, TIMEOUT_MS))) {
    if (proc.exitCode === null && proc.signalCode === null) killProcessTree(proc);
    await settlesWithin(finished, KILL_DRAIN_GRACE_MS);
    stdout.cancel();
    return { error: "agy timed out after 5m." };
  }
  const [exit] = await finished;
  return exit === 0 ? agyResult(stdout.text(), model) : { error: `agy exited ${exit}.` };
}

async function consult(
  provider: Family,
  kind: Request["kind"],
  prompt: string,
  cwd: string,
  pin?: string,
): Promise<Result> {
  if (provider === "gemini") return runGemini(prompt, cwd, pin);
  if (provider === "claude") {
    const model = resolveClaudeModel(pin);
    if (!model.ok) return { error: model.error };
    if (!/^(?:claude-[a-z0-9.-]+|(?:opus|sonnet|haiku|fable)(?:\[1m\])?)$/i.test(model.model)) {
      return { error: "CLAUDE_BRIDGE_MODEL must select a Claude model." };
    }
    const result = await runClaudePrint({
      prompt,
      cwd,
      model: model.model,
      timeoutMs: TIMEOUT_MS,
      independentRoute: true,
    });
    return result.kind === "succeeded"
      ? { output: result.output, model: model.model }
      : { error: result.detail };
  }

  const choice = resolveCodexModel(kind, pin);
  if (!choice.ok) return { error: choice.error };
  const model = choice.model ?? CODEX_MODEL;
  if (!/^(?:gpt-[a-z0-9.-]+|o[0-9][a-z0-9.-]*)$/i.test(model)) {
    return { error: "The configured Codex override must select an OpenAI model." };
  }
  const result = await runCodexExec({
    prompt,
    cwd,
    independentRoute: true,
    model,
    timeoutMs: TIMEOUT_MS,
  });
  return result.kind === "succeeded" ? { output: result.output, model } : { error: result.detail };
}

export async function consultPinned(provider: Family, model: string, prompt: string) {
  if (
    process.env.CC_SETTINGS_INDEPENDENT_REVIEW ||
    PRIVATE_KEY_HEADER.test(prompt) ||
    prompt.split("\n").map(redactReviewEvidence).join("\n") !== prompt
  ) {
    throw new Error("Unsafe request");
  }
  const dir = await mkdtemp(join(tmpdir(), "engine-audit-"));
  try {
    const result = await consult(provider, "ask", prompt, dir, model);
    const output = "output" in result ? sanitizeOutput(result.output).trim() : "";
    if ("error" in result || result.model !== model || !output) {
      throw new Error("Pinned consultation failed");
    }
    return output;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  if (process.env.CC_SETTINGS_INDEPENDENT_REVIEW) {
    console.error("Independent review cannot call another model bridge.");
    return 2;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }

  if (parsed.providers.length === 0) {
    console.error("All eligible model families were excluded.");
    return 1;
  }
  const { request } = parsed;
  const snapshot = request.kind === "review" ? await reviewSnapshot(request.scope) : undefined;
  if (snapshot === "") {
    console.error("The selected Git scope has no diff.");
    return 1;
  }
  const rawPrompt =
    request.kind === "ask"
      ? `Provide independent advice based on the following question.\n\n${request.question}`
      : buildReviewPrompt(request.scope, snapshot);
  if (PRIVATE_KEY_HEADER.test(rawPrompt)) {
    console.error("The input contains a private key header. No provider was called.");
    return 1;
  }
  const prompt = rawPrompt.split("\n").map(redactReviewEvidence).join("\n");
  if (prompt !== rawPrompt)
    console.error("Recognized secret patterns were redacted from the input.");
  const cwd = await mkdtemp(join(tmpdir(), "darkroom-independent-"));
  try {
    for (const provider of parsed.providers) {
      try {
        const result = await consult(provider, request.kind, prompt, cwd);
        if ("output" in result) {
          const output = sanitizeOutput(result.output).trim();
          if (output) {
            const model = result.model ? `\nModel: ${result.model}` : "";
            console.log(`Provider: ${provider}${model}\n\n${output}`);
            return 0;
          }
        }
        console.error(
          `${provider}: ${"error" in result ? sanitizeOutput(result.error) : "empty response."}`,
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`${provider}: ${sanitizeOutput(detail)}`);
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  console.error("No eligible model provider completed the independent pass.");
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(sanitizeOutput(detail));
    process.exitCode = 1;
  }
}
