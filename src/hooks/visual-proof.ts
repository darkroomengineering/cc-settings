#!/usr/bin/env bun
import { statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
  parseShellCommand,
  SUBSTITUTION,
  scanShell,
  shellCommandString,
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
  bodyFilePath?: string;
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

function literalPath(
  dir: string,
  path: string,
  offsets: number[] = [],
  start = 0,
): string | undefined {
  const live = offsets.filter((offset) => offset >= start);
  const home = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(path);
  if (live.length > 0) {
    if (live.length !== 1 || live[0] !== start || !home) return undefined;
    path = homedir() + path.slice(home[0].length);
  }
  return path && (dir || isAbsolute(path)) ? resolve(dir, path) : undefined;
}

interface FileEffects {
  written: Set<string>;
  directories: Set<string>;
}

function commandWrites(
  word: string,
  args: string[],
  pathAt: (index: number, value?: string) => string | undefined,
  { written, directories }: FileEffects,
): void {
  const add = (path: string | undefined): void => {
    if (path) written.add(path);
  };
  let options = true;
  let inPlace = false;
  let sedScript = false;
  let targetDirectory: { index: number; value?: string } | undefined;
  let noDirectory = false;
  let parents = false;
  const operands: number[] = [];
  if (
    word !== "tee" &&
    word !== "sed" &&
    word !== "cp" &&
    word !== "mv" &&
    word !== "install" &&
    word !== "mkdir"
  )
    return;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (!options || !arg.startsWith("-") || arg === "-") {
      operands.push(i);
    } else if (word === "sed") {
      if (/^(?:-[Enrsluzb]*i|--in-place(?:=|$))/.test(arg)) {
        inPlace = true;
        if (/^-[Enrsluzb]*i$/.test(arg) && args[i + 1] === "") i++;
      } else if (/^(?:-[Enrsluzb]*[ef]|--(?:expression|file)(?:=|$))/.test(arg)) {
        sedScript = true;
        if (/^(?:-[Enrsluzb]*[ef]|--expression|--file)$/.test(arg)) i++;
      }
    } else if (word === "mkdir") {
      parents ||= arg === "--parents" || /^-[pv]*p/.test(arg);
      if (arg === "--mode" || /^-[pv]*m$/.test(arg)) i++;
    } else if (word !== "tee") {
      if (word === "install" && /^(?:-d|--directory)$/.test(arg)) return;
      if (arg === "-T" || arg === "--no-target-directory") noDirectory = true;
      const attached = /^(?:-t(.+)|--target-directory=(.*))$/s.exec(arg);
      if (arg === "-t" || arg === "--target-directory") targetDirectory = { index: ++i };
      else if (attached) {
        targetDirectory = { index: i, value: attached[1] ?? attached[2] };
      } else if (/^(?:-[mogS]|--(?:mode|owner|group|suffix|strip-program))$/.test(arg)) i++;
    }
  }
  if (word === "mkdir") {
    for (const i of operands) {
      let path = pathAt(i);
      while (path && !directories.has(path)) {
        directories.add(path);
        const parent = dirname(path);
        path = parents && parent !== path ? parent : undefined;
      }
    }
  } else if (word === "tee" || (word === "sed" && inPlace)) {
    const files = word === "sed" && !sedScript ? operands.slice(1) : operands;
    for (const i of files) add(pathAt(i));
  } else if (word !== "sed") {
    const target = targetDirectory
      ? pathAt(targetDirectory.index, targetDirectory.value)
      : pathAt(operands.pop() ?? -1);
    if (!target || operands.length === 0) return;
    let directory = targetDirectory !== undefined;
    if (!directory && !noDirectory) {
      try {
        directory =
          directories.has(target) ||
          (statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false);
      } catch {
        return;
      }
    }
    if (directory) {
      for (const i of operands) {
        const source = pathAt(i);
        if (source) add(resolve(target, basename(source)));
      }
    } else {
      add(target);
    }
  }
}

const MAX_SHELL_DEPTH = 16;
const BRACE_OPEN = /^(?:\{(?:[ \t]+|$))+/;
const BRACE_CLOSE = /^\}(?:[ \t]|$)/;

/** GitHub body writers and the working directory established by a literal `cd`. */
export function ghBodyCommands(command: string, cwd: string): GhBodyCommand[] {
  return collectGhBodyCommands(command, cwd, { written: new Set(), directories: new Set() }, 0);
}

function collectGhBodyCommands(
  text: string,
  cwd: string,
  effects: FileEffects,
  depth: number,
): GhBodyCommand[] {
  const scan = scanShell(text);
  const found: GhBodyCommand[] = [];
  const initialWrites = [...effects.written];
  const initialDirectories = [...effects.directories];
  // Each reading of an ambiguous `<<` is walked on its own.
  for (const reading of scan.readings ?? [scan]) {
    if (reading.unterminated) continue;
    const earlier = [...found];
    const commands: GhBodyCommand[] = [];
    const written = new Set(initialWrites);
    const directories = new Set(initialDirectories);
    const currentEffects = { written, directories };
    const groups = new Map<number, Array<{ cwd: string; pipedIn: boolean }>>();
    const dirs = new Map([[0, cwd]]);
    const dirOf = (scope: number): string => {
      const known = dirs.get(scope);
      if (known !== undefined) return known;
      const dir = dirOf(reading.scopeParents[scope] as number);
      dirs.set(scope, dir);
      return dir;
    };
    for (const [index, seg] of reading.segments.entries()) {
      const offsets: { args: number[][]; writes: number[][] } = { args: [], writes: [] };
      const parsed = parseShellCommand(seg.clean, offsets);
      const { word, args, expandedArgs, writes, heredocWords, hereStrings, chdirs } = parsed;
      const shellDir = dirOf(seg.scope);
      const previous = reading.segments[index - 1];
      let leftScope = previous?.joiner === "|" ? previous.scope : -1;
      while (leftScope > seg.scope) leftScope = reading.scopeParents[leftScope] ?? -1;
      const pipedIn = seg.pipedIn || leftScope === seg.scope;
      const open = BRACE_OPEN.exec(seg.clean)?.[0];
      if (open) {
        const stack = groups.get(seg.scope) ?? [];
        groups.set(seg.scope, stack);
        for (let i = 0; i < open.length; i++) {
          if (open[i] === "{") stack.push({ cwd: shellDir, pipedIn: pipedIn && i === 0 });
        }
      } else if (BRACE_CLOSE.test(seg.clean)) {
        const group = groups.get(seg.scope)?.pop();
        if (group && (group.pipedIn || seg.joiner === "|")) dirs.set(seg.scope, group.cwd);
      }
      let dir = shellDir;
      for (const path of chdirs) {
        const expanded = path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path;
        dir = /[$`]/.test(path) ? "" : (literalPath(dir, expanded) ?? "");
      }
      const pathAt = (index: number, value = args[index]): string | undefined =>
        value === undefined
          ? undefined
          : literalPath(dir, value, offsets.args[index], (args[index]?.length ?? 0) - value.length);
      for (const [index, write] of writes.entries()) {
        const path = literalPath(shellDir, write, offsets.writes[index]);
        if (path) written.add(path);
      }
      commandWrites(word, args, pathAt, currentEffects);
      const piped = seg.joiner === "|" || (pipedIn && !open);
      if (
        word === "cd" &&
        args.length === 1 &&
        chdirs.length === 0 &&
        !piped &&
        seg.joiner !== "&"
      ) {
        dirs.set(seg.scope, args[0] === "-" ? "" : (pathAt(0) ?? ""));
      }
      const script = shellCommandString({ word: word.toLowerCase(), args });
      if (script && depth < MAX_SHELL_DEPTH) {
        commands.push(...collectGhBodyCommands(script, dir, currentEffects, depth + 1));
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
      const file = findFlagValue(args, "--body-file", "-F", shortBooleanFlags(group, sub));
      const path = file ? pathAt(file.index, file.value) : undefined;
      commands.push({
        args,
        cwd: dir,
        stdinBody: heredocWords.length > 0 || hereStrings.length > 0,
        expandedArgs,
        bodyFileWritten: path !== undefined && written.has(path),
        ...(path === undefined ? {} : { bodyFilePath: path }),
      });
    }
    for (const path of written) effects.written.add(path);
    for (const path of directories) effects.directories.add(path);
    for (const entry of commands) {
      const same = (other: GhBodyCommand): boolean =>
        other.cwd === entry.cwd &&
        other.stdinBody === entry.stdinBody &&
        other.bodyFileWritten === entry.bodyFileWritten &&
        other.bodyFilePath === entry.bodyFilePath &&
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
  let quoteDepth = 0;
  let canIndent = true;
  const listIndents: number[] = [];
  const prose = body
    .replace(/([^\r\n]*)(\r\n?|\n|$)/g, (_full, line: string, ending: string) => {
      let content = line;
      let depth = 0;
      while (fence === undefined || depth < quoteDepth) {
        const prefix = /^ {0,3}>[ \t]?/.exec(content);
        if (!prefix) break;
        content = content.slice(prefix[0].length);
        depth++;
      }
      if (depth !== quoteDepth) {
        fence = undefined;
        canIndent = true;
        quoteDepth = depth;
        listIndents.length = 0;
      }
      if (/^[ \t]*$/.test(content)) {
        if (fence) return mask(line) + ending;
        canIndent = true;
        return line + ending;
      }
      let added = 0;
      content = content.replace(/\t/g, (_tab, index: number) => {
        const spaces = 4 - ((index + added) % 4);
        added += spaces - 1;
        return " ".repeat(spaces);
      });
      const indent = /^ */.exec(content)?.[0].length ?? 0;
      while ((listIndents.at(-1) ?? 0) > indent) {
        listIndents.pop();
        fence = undefined;
      }
      let listIndent = listIndents.at(-1) ?? 0;
      content = content.slice(listIndent);
      if (!fence) {
        while (!/^ {0,3}([-*_])(?: *\1){2,} *$/.test(content)) {
          const item = /^( {0,3}(?:[-+*]|\d{1,9}[.)]))( +|$)/.exec(content);
          if (item?.[1] === undefined || item[2] === undefined) break;
          const padding = item[2].length;
          const itemIndent = item[1].length + (padding >= 1 && padding <= 4 ? padding : 1);
          listIndent += itemIndent;
          listIndents.push(listIndent);
          content = content.slice(itemIndent);
          canIndent = true;
        }
        if (/^ *$/.test(content)) {
          canIndent = true;
          return line + ending;
        }
        if (canIndent && content.startsWith("    ")) return mask(line) + ending;
      }
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
      const run = marker?.[1];
      const info = marker?.[2] ?? "";
      if (fence) {
        if (run?.startsWith(fence) && /^[ \t]*$/.test(info)) {
          fence = undefined;
          canIndent = true;
        }
      } else {
        if (!run || (run.startsWith("`") && info.includes("`"))) {
          canIndent = false;
          return line + ending;
        }
        fence = run;
      }
      return mask(line) + ending;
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
      const file = findFlagValue(args, "--body-file", "-F", shortBooleans);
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
        const path = entry.bodyFilePath;
        if (STDIN_PATHS.has(file.value)) return BODY_FILE_REASON;
        if (!path && !cwd && !entry.cwd && file.value && !entry.expandedArgs[file.index]) continue;
        if (!path || STDIN_PATHS.has(path)) return BODY_FILE_REASON;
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
  const cwd = typeof rawCwd === "string" ? rawCwd : process.cwd();
  // io.block throws under the dispatcher; it must stay outside any catch.
  const blocked = await verdict(command, cwd);
  if (blocked) io.block(blocked);
}

if (import.meta.main) await runHook(main);
