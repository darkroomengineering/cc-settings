#!/usr/bin/env bun
// Moves env values that live in older 1Password items into one
// <project>-<environment>-envs item with one concealed field per variable.
//
//   bun migrate-envs.ts --vault <vault> --to <project>-<environment>-envs \
//     --from "<item title>" [--from "<item title>=<KEY>" ...] [--env-op <path>] [--apply]
//
// --from "<title>" reads a .env-style note (KEY=value lines) plus any custom
// fields whose label is already an env key. --from "<title>=<KEY>" reads an
// item that holds a single value and names it KEY.
//
// Without --apply it prints only key names, line numbers and field labels.
// With --apply it creates the item from a JSON template on op's stdin, so no
// value reaches the command line, then re-reads the new item and compares
// every value in memory. It never prints a value and never edits or deletes
// the source items: archive those by hand once the project runs on the new one.
// Self-contained: it runs from ~/.claude/skills and cannot import from src/.

import { writeFileSync } from "node:fs";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TARGET = /^[a-z0-9]+(?:-[a-z0-9]+)*-envs$/;
const USAGE =
  'usage: bun migrate-envs.ts --vault <vault> --to <project>-<environment>-envs --from "<item>" [--from "<item>=<KEY>"] [--env-op <path>] [--apply]';

export interface Source {
  title: string;
  key?: string;
}

export interface Options {
  vault: string;
  to: string;
  sources: Source[];
  envOp?: string;
  apply: boolean;
}

export interface OpField {
  id?: string;
  type?: string;
  purpose?: string;
  label?: string;
  value?: string;
}

export interface OpItem {
  title?: string;
  category?: string;
  fields?: OpField[];
}

export interface RunResult {
  code: number;
  stdout: string;
}

/** Runs argv; `input` goes to stdin. op's stdout can hold values: never print it. */
export type Runner = (argv: string[], input?: string) => Promise<RunResult>;

export function parseArgs(argv: string[]): Options {
  let vault = "";
  let to = "";
  let envOp: string | undefined;
  let apply = false;
  const sources: Source[] = [];
  for (let i = 0; i < argv.length; i++) {
    const [flag, attached] = (argv[i] as string).split(/=(.*)/s);
    const next = () => attached ?? argv[++i] ?? "";
    if (flag === "--apply") apply = true;
    else if (flag === "--vault") vault = next();
    else if (flag === "--to") to = next();
    else if (flag === "--env-op") envOp = next();
    else if (flag === "--from") sources.push(parseSource(next()));
    else throw new Error(`unknown argument ${argv[i]}\n${USAGE}`);
  }
  if (!vault || !to || sources.length === 0) {
    throw new Error(`--vault, --to and at least one --from are required\n${USAGE}`);
  }
  if (!TARGET.test(to)) {
    throw new Error(
      `--to must be <project>-<environment>-envs in lowercase with hyphens, e.g. lightfield-production-envs`,
    );
  }
  return { vault, to, sources, envOp, apply };
}

/** "<title>=<KEY>" names a single-value item; a title alone is a .env note. */
export function parseSource(spec: string): Source {
  const eq = spec.lastIndexOf("=");
  if (eq > 0) {
    const key = spec.slice(eq + 1).trim();
    if (KEY.test(key)) return { title: spec.slice(0, eq).trim(), key };
  }
  if (!spec.trim()) throw new Error("--from needs an item title");
  return { title: spec.trim() };
}

export interface Parsed {
  entries: Map<string, string>;
  problems: string[];
  skipped?: string[];
}

/** Env keys are upper case; other labels (Owner, website) are item metadata. */
const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;

/** KEY=value lines. Problems name the line, never its content. */
export function parseEnvText(text: string): Parsed {
  const entries = new Map<string, string>();
  const problems: string[] = [];
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match) {
      problems.push(`line ${n + 1} is not KEY=value`);
      continue;
    }
    const key = match[1] as string;
    let value = (match[2] as string).trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      if (value.length < 2 || !value.endsWith(quote)) {
        problems.push(`line ${n + 1} (${key}) opens a quote it does not close; move it by hand`);
        continue;
      }
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    const earlier = entries.get(key);
    if (earlier === value) continue;
    if (earlier !== undefined) {
      problems.push(`line ${n + 1}: ${key} appears twice with different values; keep one`);
    }
    entries.set(key, value);
  }
  return { entries, problems };
}

const isNotes = (f: OpField) => f.purpose === "NOTES" || f.id === "notesPlain";

/** Values from one source item, keyed by env name. */
export function extract(item: OpItem, source: Source): Parsed {
  const fields = item.fields ?? [];
  const notes = fields.find(isNotes)?.value ?? "";
  const valued = fields.filter((f) => !isNotes(f) && (f.value ?? "") !== "");
  if (source.key) {
    if (valued.length === 1) {
      return { entries: new Map([[source.key, valued[0]?.value as string]]), problems: [] };
    }
    if (valued.length === 0) {
      const lines = notes.split(/\r?\n/).filter((l) => l.trim() !== "");
      if (lines.length === 1) {
        const parsed = parseEnvText(notes);
        const only = parsed.entries.size === 1 ? [...parsed.entries.values()][0] : undefined;
        return {
          entries: new Map([[source.key, only ?? (lines[0] as string).trim()]]),
          problems: [],
        };
      }
    }
    const labels = valued.map((f) => f.label ?? f.id ?? "?").join(", ") || "none";
    return {
      entries: new Map(),
      problems: [
        `expected one value, found fields [${labels}] and ${notes.split(/\r?\n/).filter((l) => l.trim()).length} note line(s); move it by hand`,
      ],
    };
  }
  const parsed = parseEnvText(notes);
  for (const f of valued) {
    const label = f.label ?? "";
    if (!ENV_KEY.test(label)) {
      parsed.skipped = [...(parsed.skipped ?? []), label || (f.id ?? "?")];
    } else if (parsed.entries.has(label)) {
      parsed.problems.push(`${label} is both a field and a note line`);
    } else {
      parsed.entries.set(label, f.value as string);
    }
  }
  if (parsed.entries.size === 0 && parsed.problems.length === 0) {
    parsed.problems.push("no values found");
  }
  return parsed;
}

export function buildItem(to: string, sources: Source[], entries: Map<string, string>): OpItem {
  return {
    title: to,
    category: "SECURE_NOTE",
    fields: [
      {
        id: "notesPlain",
        type: "STRING",
        purpose: "NOTES",
        label: "notesPlain",
        value: `Moved from: ${sources.map((s) => s.title).join("; ")}`,
      },
      ...[...entries].map(([label, value]) => ({ type: "CONCEALED", label, value })),
    ],
  };
}

export function envOpText(vault: string, to: string, keys: string[]): string {
  return `${keys.map((k) => `${k}=op://${vault}/${to}/${k}`).join("\n")}\n`;
}

/** JSON.parse errors quote the input, which can be a value. */
function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("op returned output that is not JSON");
  }
}

async function getItem(run: Runner, vault: string, title: string): Promise<OpItem | null> {
  const res = await run(["op", "item", "get", title, "--vault", vault, "--format", "json"]);
  if (res.code !== 0) return null;
  return parseJson<OpItem>(res.stdout);
}

export async function migrate(
  options: Options,
  run: Runner,
  log: (line: string) => void = console.log,
): Promise<number> {
  const list = await run(["op", "item", "list", "--vault", options.vault, "--format", "json"]);
  if (list.code !== 0) {
    log(`op item list failed for vault ${options.vault} (exit ${list.code})`);
    return 1;
  }
  const titles = parseJson<OpItem[]>(list.stdout).map((i) => i.title);
  if (titles.includes(options.to)) {
    log(`${options.to} already exists in ${options.vault}; nothing to do. Edit it in the app.`);
    return 1;
  }

  const all = new Map<string, string>();
  let problems = 0;
  for (const source of options.sources) {
    const item = await getItem(run, options.vault, source.title);
    if (!item) {
      log(`${source.title}: not found in ${options.vault}`);
      problems++;
      continue;
    }
    const { entries, problems: found, skipped } = extract(item, source);
    for (const p of found) log(`${source.title}: ${p}`);
    if (skipped?.length) {
      log(`${source.title}: left out, not env keys (copy by hand if needed): ${skipped.join(", ")}`);
    }
    problems += found.length;
    for (const [key, value] of entries) {
      if (all.has(key)) {
        log(`${source.title}: ${key} also comes from another source`);
        problems++;
      }
      all.set(key, value);
    }
    log(`${source.title}: ${[...entries.keys()].join(", ") || "(none)"}`);
  }

  const keys = [...all.keys()];
  if (problems > 0) {
    log(`${problems} problem(s); fix them in the source items and run again. Nothing created.`);
    return 1;
  }
  if (!options.apply) {
    log(`Dry run: would create ${options.to} in ${options.vault} with ${keys.length} field(s).`);
    log("Add --apply to create it.");
    return 0;
  }

  const created = await run(
    ["op", "item", "create", "--vault", options.vault, "--format", "json", "-"],
    JSON.stringify(buildItem(options.to, options.sources, all)),
  );
  if (created.code !== 0) {
    log(`op item create failed (exit ${created.code}); nothing created`);
    return 1;
  }
  const check = await getItem(run, options.vault, options.to);
  const stored = new Map(
    (check?.fields ?? []).filter((f) => !isNotes(f)).map((f) => [f.label ?? "", f.value ?? ""]),
  );
  const mismatched = keys.filter((k) => stored.get(k) !== all.get(k));
  if (mismatched.length > 0) {
    log(`Created ${options.to}, but these fields do not match the source: ${mismatched.join(", ")}`);
    return 1;
  }
  log(`Created ${options.to} in ${options.vault}; all ${keys.length} field(s) match the source.`);
  if (options.envOp) {
    writeFileSync(options.envOp, envOpText(options.vault, options.to, keys));
    log(`Wrote ${keys.length} reference(s) to ${options.envOp}.`);
  }
  log("The source items are unchanged. Archive them once the project runs on the new item.");
  return 0;
}

const spawnRunner: Runner = async (argv, input) => {
  const [bin, ...args] = argv;
  const path = Bun.which(bin as string);
  if (path === null) return { code: 127, stdout: "" };
  const proc = Bun.spawn([path, ...args], {
    stdin: input === undefined ? "inherit" : "pipe",
    stdout: "pipe",
    // op's stderr carries prompts and errors, never values.
    stderr: "inherit",
  });
  if (input !== undefined && proc.stdin) {
    proc.stdin.write(input);
    await proc.stdin.end();
  }
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
};

if (import.meta.main) {
  try {
    process.exit(await migrate(parseArgs(process.argv.slice(2)), spawnRunner));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
