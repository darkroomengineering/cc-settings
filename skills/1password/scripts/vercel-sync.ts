#!/usr/bin/env bun
// Pushes the variables a .env.op file names from 1Password to Vercel, one way.
//
//   bun vercel-sync.ts --env-file .env.op --environment production|preview|development [--apply]
//
// Without --apply it lists the KEY names it would push and touches nothing. With
// --apply, each value is read with `op read` into memory and written to the
// stdin of `vercel env add <KEY> <environment> --force`. A value is never
// printed or logged: vercel's output is shown only on failure, with the value
// replaced by [redacted]. For preview, Vercel CLI targets every Preview branch
// when it runs non-interactively (under an agent); from a terminal it may ask.
//
// The value is buffered before vercel starts because `vercel env add` waits
// only 500 ms for stdin data, and `op read` can wait longer on an unlock prompt.
// Self-contained: it runs from ~/.claude/skills and cannot import from src/.

import { readFileSync } from "node:fs";

export const ENVIRONMENTS = ["production", "preview", "development"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export interface Options {
  envFile: string;
  environment: Environment;
  apply: boolean;
}

export interface EnvRef {
  key: string;
  ref: string;
}

export interface RunResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

/** Runs argv; `input` goes to its stdin. op's stdout is the value: never print it. */
export type Runner = (argv: string[], input?: Uint8Array) => Promise<RunResult>;

const USAGE =
  "usage: bun vercel-sync.ts --env-file .env.op --environment production|preview|development [--apply]";

export function parseArgs(argv: string[]): Options {
  let envFile = "";
  let environment = "";
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const [flag, attached] = (argv[i] as string).split(/=(.*)/s);
    if (flag === "--apply") apply = true;
    else if (flag === "--env-file") envFile = attached ?? argv[++i] ?? "";
    else if (flag === "--environment") environment = attached ?? argv[++i] ?? "";
    else throw new Error(`unknown argument ${argv[i]}\n${USAGE}`);
  }
  if (!envFile) throw new Error(`--env-file is required\n${USAGE}`);
  if (!(ENVIRONMENTS as readonly string[]).includes(environment)) {
    throw new Error(`--environment must be production, preview or development\n${USAGE}`);
  }
  return { envFile, environment: environment as Environment, apply };
}

/** `KEY=op://...` lines. An error names the line and key, never the value. */
export function parseEnvOp(text: string): EnvRef[] {
  const refs: EnvRef[] = [];
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error(`line ${n + 1}: expected KEY=op://<vault>/<item>/<field>`);
    const key = match[1] as string;
    let value = (match[2] as string).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length > 1) {
      value = value.slice(1, -1);
    }
    if (!value.startsWith("op://")) {
      throw new Error(
        `line ${n + 1} (${key}): not an op:// reference; .env.op holds references only`,
      );
    }
    refs.push({ key, ref: value });
  }
  return refs;
}

export function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

/** Pushes every ref, or lists them on a dry run. Returns the exit code. */
export async function sync(
  refs: EnvRef[],
  options: Options,
  run: Runner,
  log: (line: string) => void = console.log,
): Promise<number> {
  if (!options.apply) {
    for (const { key } of refs) log(`would push ${key}`);
    log(
      `Dry run: ${refs.length} variable(s) for ${options.environment}. Add --apply to push them.`,
    );
    return 0;
  }
  let failed = 0;
  const decoder = new TextDecoder();
  for (const { key, ref } of refs) {
    const read = await run(["op", "read", "--no-newline", ref]);
    if (read.code !== 0) {
      log(`${key}: op read failed (exit ${read.code}); nothing pushed`);
      failed++;
      continue;
    }
    const value = read.stdout;
    try {
      const add = await run(["vercel", "env", "add", key, options.environment, "--force"], value);
      if (add.code === 0) {
        log(`pushed ${key}`);
      } else {
        const secret = decoder.decode(value);
        const output = redact(`${decoder.decode(add.stdout)}${add.stderr}`, secret).trim();
        log(`${key}: vercel env add failed (exit ${add.code})${output ? `\n${output}` : ""}`);
        failed++;
      }
    } finally {
      value.fill(0);
    }
  }
  log(`${refs.length - failed} of ${refs.length} variable(s) pushed to ${options.environment}.`);
  return failed === 0 ? 0 : 1;
}

/** Spawns through the PATH lookup, so Windows finds vercel.cmd. */
const spawnRunner: Runner = async (argv, input) => {
  const [bin, ...args] = argv;
  const path = Bun.which(bin as string);
  if (path === null) return { code: 127, stdout: new Uint8Array(), stderr: `${bin} not found` };
  const proc = Bun.spawn([path, ...args], {
    // op may ask for a password on the terminal when app integration is off.
    stdin: input ? "pipe" : "inherit",
    stdout: "pipe",
    stderr: bin === "op" ? "inherit" : "pipe",
  });
  if (input && proc.stdin) {
    proc.stdin.write(input);
    await proc.stdin.end();
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);
  return { code, stdout: new Uint8Array(stdout), stderr };
};

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const refs = parseEnvOp(readFileSync(options.envFile, "utf8"));
    process.exit(await sync(refs, options, spawnRunner));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
