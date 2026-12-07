#!/usr/bin/env bun
// Config Guard — PreToolUse hook (Bash). Asks the user before a shell command
// writes `.mcp.json` or anything under `.claude-plugin/` in a way permission
// globs cannot see:
//   output redirection (`>`, `>>`, `>|`, `&>`, `<>`) onto the file
//   tee onto it
//   sed -i / perl -i editing it in place
// The rest of the guard is ask rules in config/30-permissions.json: Edit (which
// also governs Write), cp, mv, ln, `claude mcp add|add-json|remove` and
// `claude plugin install|marketplace add`. Do not duplicate those here.
//
// It asks instead of blocking: setting up an MCP server or a plugin is
// legitimate, and only the user knows whether they asked for it. Fail-open.

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { OP, parseShellCommand, scanShell, shellWords } from "../lib/hook-command.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";

const REASON_TAIL =
  "MCP servers and plugin manifests load code into every session; approve only if you asked for this change.";

// Output operators after shellWords' fd/`&` prefix is stripped.
const WRITE_OPS = new Set([">", ">>", ">|", "<>", ">&"]);
const IN_PLACE_FLAG_RE = /^-[A-Za-z]*i|^--in-place(?:=|$)/;

/** `.mcp.json` anywhere, or any path through a `.claude-plugin` directory. */
export function isProtectedConfig(path: string): boolean {
  const parts = path.split(/[/\\]+/);
  return parts.at(-1) === ".mcp.json" || parts.includes(".claude-plugin");
}

function redirectTargets(stage: string): string[] {
  const words = shellWords(stage);
  const targets: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (!w.startsWith(OP)) continue;
    const op = w.slice(OP.length).replace(/^(?:\d+|&)/, "");
    const next = words[i + 1];
    if (!WRITE_OPS.has(op) || next === undefined || next.startsWith(OP)) continue;
    // `2>&1` duplicates a descriptor; it writes no file.
    if (op === ">&" && /^\d+-?$|^-$/.test(next)) continue;
    targets.push(next);
  }
  return targets;
}

function inDirectory(dir: string, path: string): string {
  return dir || isAbsolute(path) ? resolve(dir, path) : path;
}

function changeDirectory(dir: string, path: string): string {
  if (path === "-" || /[$`]/.test(path)) return "";
  const destination = /^~(?:\/|$)/.test(path) ? homedir() + path.slice(1) : path;
  return dir || isAbsolute(destination) ? resolve(dir, destination) : "";
}

/** What a Bash command writes to a protected file, one phrase per write. */
export function configWrites(
  command: string,
  protectedConfig = isProtectedConfig,
  cwd = "",
): string[] {
  const found: string[] = [];
  const { segments, scopeParents } = scanShell(command);
  const dirs = new Map([[0, [cwd]]]);
  const dirsOf = (scope: number): string[] => {
    const dir = dirs.get(scope);
    if (dir !== undefined) return dir;
    const inherited = dirsOf(scopeParents[scope] ?? 0);
    dirs.set(scope, inherited);
    return inherited;
  };
  let afterCd: { index: number; dir: string } | undefined;
  for (const [index, seg] of segments.entries()) {
    const candidates = dirsOf(seg.scope);
    const shellDirs = afterCd?.index === index ? [afterCd.dir] : candidates;
    for (const t of redirectTargets(seg.clean)) {
      if (shellDirs.some((dir) => protectedConfig(inDirectory(dir, t)))) {
        found.push(`redirects output into ${t}`);
      }
    }
    const { word, args, chdirs } = parseShellCommand(seg.clean);
    const commandDirs = shellDirs.map((dir) => chdirs.reduce(changeDirectory, dir));
    const operands = args.filter(
      (a) => !a.startsWith("-") && commandDirs.some((dir) => protectedConfig(inDirectory(dir, a))),
    );
    if (word === "tee") {
      for (const f of operands) found.push(`writes ${f} through tee`);
    } else if ((word === "sed" || word === "perl") && args.some((a) => IN_PLACE_FLAG_RE.test(a))) {
      for (const f of operands) found.push(`edits ${f} in place with ${word}`);
    }
    const previous = segments[index - 1];
    if (
      /^cd\s/.test(seg.clean.trimStart()) &&
      args.length === 1 &&
      !seg.pipedIn &&
      !(previous?.joiner === "|" && previous.scope === seg.scope) &&
      (seg.joiner === "&&" || seg.joiner === ";" || seg.joiner === "\n")
    ) {
      const dir = changeDirectory(shellDirs[0] ?? "", args[0] ?? "");
      // Later list elements can run even if the cd failed or was skipped.
      dirs.set(seg.scope, [dir, ...candidates.filter((candidate) => candidate !== dir)]);
      if (seg.joiner === "&&" && segments[index + 1]?.scope === seg.scope) {
        afterCd = { index: index + 1, dir };
      }
    }
  }
  return found;
}

export async function main(
  io: HookIO = processIO,
  protectedConfig = isProtectedConfig,
): Promise<void> {
  const { tool_name: tool, cwd } = await io.hookInput<{ tool_name: string; cwd?: string }>({
    tool_name: "TOOL_NAME",
  });
  if (tool !== "Bash") return;
  const { command } = await io.toolInput<{ command: unknown }>();
  if (typeof command !== "string") return;
  const found = configWrites(
    command,
    protectedConfig,
    typeof cwd === "string" ? cwd : process.cwd(),
  );
  if (found.length > 0) io.ask(`[Config Guard] ${found.join("; ")}. ${REASON_TAIL}`);
}

function isAntigravityConfig(path: string): boolean {
  const parts = path.split(/[/\\]+/);
  const file = parts.at(-1);
  return (
    file === "mcp_config.json" ||
    (file === "hooks.json" &&
      parts.some((part) =>
        [".agents", ".agent", "_agents", "_agent", ".gemini", "plugins"].includes(part),
      )) ||
    (file === "plugin.json" &&
      parts.some((part) => ["plugins", ".antigravity-plugin", ".gemini-plugin"].includes(part)))
  );
}

if (import.meta.main) {
  await runHook(() =>
    main(processIO, process.argv[2] === "antigravity" ? isAntigravityConfig : isProtectedConfig),
  );
}
