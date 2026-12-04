#!/usr/bin/env bun
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  OP,
  parseShellCommand,
  SUBSTITUTION,
  scanShell,
  shellWords,
  splitPipes,
} from "../lib/hook-command.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";

const DESIGN_RE = /\.(?:css|scss|sass|less|html|vue|svelte|astro|tsx|jsx)$/i;
const SCREENSHOTS_LINE_RE = /screenshots:\s*(?:\*\*|__)?\s*before\s*\/\s*after\s+needed/i;
const MD_IMAGE_RE = /!\[[^\]]*\]\(\s*<?([^)\s>]*)/g;
const HTML_IMAGE_RE = /<img\b([^>]*)/gi;
const SRC_ATTR_RE = /\bsrc\s*=\s*["']?([^"'\s>]*)/i;
// Committed-file URLs 404 in the PR view until the branch is merged.
const COMMITTED_IMAGE_HOST_RE = /^(?:https?:)?\/\/raw\.githubusercontent\.com\//i;
const UNRESOLVED_RE = /\$[\w{([*@$?!#-]/;
export const FILLER_PHRASES = [
  "delve",
  "game-changing",
  "cutting-edge",
  "next-level",
  "blazing fast",
  "take it to the next level",
  "in today's fast-paced world",
  "imagine a world where",
] as const;

const BODY_WORDING_RE = new RegExp(
  `\u2014|(?<![\\p{L}\\p{N}_])(?:${FILLER_PHRASES.map((phrase) => phrase.replaceAll(" ", "\\s+")).join("|")})(?![\\p{L}\\p{N}_])`,
  "iu",
);
const BODY_FILE_REASON = "[GitHub Body] Write the body to a file and pass --body-file <path>.";
const STDIN_PATHS = new Set(["-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
const MAX_BODY_FILE_BYTES = 1024 * 1024;
const SEPARATE_WRITE_REASON =
  "[GitHub Body] Write the body file in a separate Bash call, then submit it with --body-file.";
const VALUE_FLAGS = new Set([
  "--body",
  "-b",
  "--body-file",
  "-F",
  "--title",
  "-t",
  "--base",
  "-B",
  "--milestone",
  "-m",
  "--repo",
  "-R",
  "--add-label",
  "--remove-label",
  "--add-reviewer",
  "--remove-reviewer",
  "--add-assignee",
  "--remove-assignee",
  "--add-project",
  "--add-blocked-by",
  "--add-blocking",
  "--add-sub-issue",
  "--remove-blocked-by",
  "--remove-blocking",
  "--remove-project",
  "--remove-sub-issue",
  "--assignee",
  "-a",
  "--attach",
  "--blocked-by",
  "--blocking",
  "--head",
  "-H",
  "--label",
  "-l",
  "--parent",
  "--project",
  "-p",
  "--recover",
  "--reviewer",
  "-r",
  "--template",
  "-T",
  "--type",
]);
const IMAGE_URL_RE = /^(?:https?:)?\/\/[^/\s]+\.[^/\s]+\/\S+/i;
const GIT_TIMEOUT_MS = 1000;
const LISTED_FILES = 5;

interface GhBodyCommand {
  args: string[];
  cwd: string;
  stdinBody: boolean;
  expandedArgs: boolean[];
  bodyFileWritten: boolean;
}

function findFlagValue(
  args: string[],
  long: string,
  short: string,
  shortBooleans?: RegExp,
): { value: string; index: number } | undefined {
  let found: { value: string; index: number } | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") break;
    const a = shortBooleans ? arg.replace(shortBooleans, "-") : arg;
    let value: string | undefined;
    if (a === long || a === short) value = args[++i];
    else if (a.startsWith(`${long}=`)) value = a.slice(long.length + 1);
    else if (a.startsWith(short) && a.length > short.length && !a.startsWith("--")) {
      value = a.slice(short.length).replace(/^=/, "");
    } else {
      if (VALUE_FLAGS.has(a)) i++;
      continue;
    }
    found = value === undefined ? undefined : { value, index: i };
  }
  return found;
}

/** The value of the last `--long`/`-s` flag in `args`, in any of the
 *  `--long v`, `--long=v`, `-s v`, `-sv` forms. */
export function flagValue(
  args: string[],
  long: string,
  short: string,
  shortBooleans?: RegExp,
): string | undefined {
  return findFlagValue(args, long, short, shortBooleans)?.value;
}

function ghPositionals(args: string[]): [string | undefined, string | undefined] {
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") break;
    if (a === "-R" || a === "--repo") i++;
    else if (!a.startsWith("-")) pos.push(a);
  }
  const [group, sub] = pos;
  return [group, sub === "new" ? "create" : sub];
}

function shortBooleanFlags(group: string | undefined, sub: string | undefined): RegExp {
  if (sub === "review") return /^-[acr]+/;
  if (group === "pr" && sub === "create") return /^-[defw]+/;
  return /^-[ew]+/;
}

function literalPath(dir: string, path: string | undefined): string | undefined {
  const expanded = path?.replace(/^(?:~|\$HOME|\$\{HOME\})\//, () => `${homedir()}/`);
  return expanded && !unresolved(expanded) && (dir || isAbsolute(expanded))
    ? resolve(dir, expanded)
    : undefined;
}

/** GitHub body writers and the working directory established by a literal `cd`. */
export function ghBodyCommands(command: string, cwd: string): GhBodyCommand[] {
  const scan = scanShell(command);
  const found: GhBodyCommand[] = [];
  // Each reading of an ambiguous `<<` is walked on its own: a `cd` moves only
  // the commands that follow it in the same reading.
  for (const reading of scan.readings ?? [scan]) {
    if (reading.unterminated) continue;
    const earlier = [...found];
    const commands: GhBodyCommand[] = [];
    const written = new Set<string>();
    let dir = cwd;
    for (const seg of reading.segments) {
      const stages = splitPipes(seg.clean);
      for (const [index, stage] of stages.entries()) {
        const { word, args, expandedArgs, writes, heredocWords, hereStrings } =
          parseShellCommand(stage);
        const nextStage = stages[index + 1];
        // splitPipes leaves the clobber target at the start of the next stage.
        if (stage.endsWith(">") && nextStage !== undefined) {
          const [target] = shellWords(nextStage);
          if (target && !target.startsWith(OP)) writes.push(target);
        }
        if (word === "tee") {
          let options = true;
          for (const arg of args) {
            if (options && arg === "--") options = false;
            else if (!options || !arg.startsWith("-") || arg === "-") writes.push(arg);
          }
        }
        for (const write of writes) {
          const path = literalPath(dir, write);
          if (path) written.add(path);
        }
        if (word === "cd" && seg.scope === 0 && args.length === 1) {
          const target = args[0] as string;
          dir =
            target === "-" || target.startsWith("~") || unresolved(target)
              ? ""
              : dir || isAbsolute(target)
                ? resolve(dir, target)
                : "";
        }
        if (word !== "gh") continue;
        const [group, sub] = ghPositionals(args);
        if (group !== "pr" && group !== "issue") continue;
        if (
          sub !== "create" &&
          sub !== "edit" &&
          sub !== "comment" &&
          !(group === "pr" && sub === "review")
        )
          continue;
        commands.push({
          args,
          cwd: dir,
          stdinBody: heredocWords.length > 0 || hereStrings.length > 0,
          expandedArgs,
          bodyFileWritten: false,
        });
      }
    }
    for (const entry of commands) {
      const [group, sub] = ghPositionals(entry.args);
      const file = flagValue(entry.args, "--body-file", "-F", shortBooleanFlags(group, sub));
      const path = literalPath(entry.cwd, file);
      entry.bodyFileWritten = path !== undefined && written.has(path);
      const same = (other: GhBodyCommand): boolean =>
        other.cwd === entry.cwd &&
        other.stdinBody === entry.stdinBody &&
        other.bodyFileWritten === entry.bodyFileWritten &&
        other.expandedArgs.join() === entry.expandedArgs.join() &&
        other.args.join("\0") === entry.args.join("\0");
      if (!earlier.some(same)) found.push(entry);
    }
  }
  return found;
}

/** True when `gh pr edit` names a PR (number, URL or branch) instead of the current branch's. */
export function editTarget(args: string[]): boolean {
  let seen = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") return i + 1 < args.length;
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith("-") && ++seen > 2) return true;
  }
  return false;
}

function unresolved(text: string): boolean {
  return text.includes(SUBSTITUTION) || UNRESOLVED_RE.test(text);
}

function bodyWording(body: string): string | null {
  // Mask code without shifting offsets or letting a phrase match across it.
  const mask = (code: string): string => code.replace(/[^\r\n]/g, "\0");
  let fence: string | undefined;
  const prose = body
    .replace(/[^\r\n]+/g, (line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      const run = marker?.[1];
      const info = marker?.[2] ?? "";
      if (fence) {
        if (run?.startsWith(fence) && /^[ \t]*$/.test(info)) fence = undefined;
      } else {
        if (!run || (run.startsWith("`") && info.includes("`"))) return line;
        fence = run;
      }
      return mask(line);
    })
    .replace(/(?<![\\`])(?:\\\\)*(`+)(?!`)(?:(?!\r?\n[ \t]*\r?\n)[^\0])*?(?<!`)\1(?!`)/g, mask);
  const match = BODY_WORDING_RE.exec(prose.replaceAll("’", "'"));
  if (!match) return null;
  const line = body.slice(0, match.index).split(/\r\n?|\n/).length;
  const phrase = body.slice(match.index, match.index + match[0].length).replace(/\s+/g, " ");
  const problem = phrase === "\u2014" ? "an em dash" : `the filler phrase "${phrase}"`;
  return `[GitHub Body] Remove ${problem} on line ${line}. See rules/writing.md.`;
}

export interface Proof {
  ok: boolean;
  /** The body embeds only raw.githubusercontent.com images. */
  committedOnly: boolean;
}

export function bodyProof(body: string): Proof {
  if (SCREENSHOTS_LINE_RE.test(body)) return { ok: true, committedOnly: false };
  const urls = [
    ...[...body.matchAll(MD_IMAGE_RE)].map((m) => m[1] ?? ""),
    ...[...body.matchAll(HTML_IMAGE_RE)].map((m) => (m[1] ?? "").match(SRC_ATTR_RE)?.[1] ?? ""),
  ];
  const valid = urls.filter((u) => IMAGE_URL_RE.test(u));
  const hosted = valid.filter((u) => !COMMITTED_IMAGE_HOST_RE.test(u));
  return { ok: hosted.length > 0, committedOnly: valid.length > 0 && hosted.length === 0 };
}

function git(cwd: string, args: string[]): string | null {
  try {
    const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: GIT_TIMEOUT_MS,
    });
    return proc.exitCode === 0 ? proc.stdout.toString() : null;
  } catch {
    return null;
  }
}

/** Design files changed between the PR base and HEAD; null when git cannot
 *  tell. `--base X` is tried as `origin/X`, then `X`; without it the base is
 *  `origin/HEAD`, then `origin/main`. */
export function changedDesignFiles(args: string[], cwd: string): string[] | null {
  const base = flagValue(args, "--base", "-B");
  const candidates =
    base === undefined
      ? ["origin/HEAD", "origin/main"]
      : base.startsWith("origin/")
        ? [base]
        : [`origin/${base}`, base];
  for (const ref of candidates) {
    if (ref.startsWith("-") || unresolved(ref)) return null;
    const out = git(cwd, ["diff", "--name-only", "-z", `${ref}...HEAD`, "--"]);
    if (out !== null) return out.split("\0").filter((p) => DESIGN_RE.test(p));
  }
  return null;
}

function reason(files: string[], proof: Proof): string {
  const shown = files.slice(0, LISTED_FILES).join(", ");
  const more = files.length > LISTED_FILES ? ` and ${files.length - LISTED_FILES} more` : "";
  const committed = proof.committedOnly
    ? " Its raw.githubusercontent.com image does not count: that URL 404s until the branch is merged."
    : "";
  return (
    `[Visual Proof] This branch changes design files (${shown}${more}) but the PR body has no before/after image.${committed} ` +
    'Agents cannot attach images through gh, so add a "Screenshots: before/after needed" line for the author (rules/git.md), ' +
    "or embed an image hosted outside the repository, then rerun the command."
  );
}

/** The block reason for this command, or null to allow it. Never throws. */
export async function verdict(command: string, cwd: string): Promise<string | null> {
  try {
    for (const entry of ghBodyCommands(command, cwd)) {
      const [group, sub] = ghPositionals(entry.args);
      const { args } = entry;
      const shortBodyAllowed = sub === "comment" || sub === "review";
      const shortBooleans = shortBooleanFlags(group, sub);
      const inline = findFlagValue(args, "--body", "-b", shortBooleans);
      const file = flagValue(args, "--body-file", "-F", shortBooleans);
      if (
        inline !== undefined &&
        (!shortBodyAllowed ||
          entry.expandedArgs[inline.index] ||
          /[\r\n]/.test(inline.value) ||
          [...inline.value].length >= 200)
      ) {
        return BODY_FILE_REASON;
      }
      let body = inline?.value ?? null;
      if (file === undefined) {
        if (entry.stdinBody) return BODY_FILE_REASON;
      } else {
        const path = literalPath(entry.cwd, file);
        if (!path || STDIN_PATHS.has(file) || STDIN_PATHS.has(path)) return BODY_FILE_REASON;
        if (entry.bodyFileWritten) return SEPARATE_WRITE_REASON;
        const info = await stat(path).catch(() => null);
        body =
          info?.isFile() && info.size <= MAX_BODY_FILE_BYTES
            ? await readFile(path, "utf8").catch(() => null)
            : null;
      }
      if (body === null) continue;
      const wording = bodyWording(body);
      if (wording) return wording;
      // An edit naming a PR can target any branch; the local diff says nothing about it.
      if (
        group !== "pr" ||
        !entry.cwd ||
        (sub !== "create" && !(sub === "edit" && !editTarget(args)))
      )
        continue;
      const proof = bodyProof(body);
      if (proof.ok) continue;
      const files = changedDesignFiles(args, entry.cwd);
      if (files && files.length > 0) return reason(files, proof);
    }
  } catch {
    // Fail open.
  }
  return null;
}

export async function main(io: HookIO = processIO): Promise<void> {
  const { tool_name: tool, cwd: rawCwd } = await io.hookInput<{ tool_name: string; cwd: string }>({
    tool_name: "TOOL_NAME",
  });
  if (tool !== "Bash") return;
  const { command } = await io.toolInput<{ command: unknown }>();
  if (typeof command !== "string") return;
  const cwd = typeof rawCwd === "string" && rawCwd ? rawCwd : process.cwd();
  // io.block throws under the dispatcher; it must stay outside any catch.
  const blocked = await verdict(command, cwd);
  if (blocked) io.block(blocked);
}

if (import.meta.main) await runHook(main);
