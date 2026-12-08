#!/usr/bin/env bun
// Sync Reminder — PreToolUse hook (Bash). Before `git commit`, reminds the
// agent to update settings, defaults, or indexes mapped to the staged files
// in `.claude/sync-targets.json`. Keeps related changes in the same PR.
// Missing or invalid mappings and Git errors pass silently. Fail-open.

import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { runGit } from "../lib/git.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";
import { matchingPaths, missedTargets, readSyncTargets } from "../lib/sync-targets.ts";
import { gitCommitArgs } from "./linear-gate.ts";

const VALUE_OPTIONS = new Set([
  "--author",
  "--cleanup",
  "--date",
  "--file",
  "--fixup",
  "--inter-hunk-context",
  "--message",
  "--pathspec-from-file",
  "--reedit-message",
  "--reuse-message",
  "--squash",
  "--template",
  "--trailer",
  "--unified",
]);

function commitOptions(args: string[]): { all: boolean; paths: string[] } {
  let all = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") return { all, paths: args.slice(i + 1) };
    if (arg.startsWith("--")) {
      if (arg === "--all" || arg === "--no-all") all = arg === "--all";
      if (VALUE_OPTIONS.has(arg)) i++;
      continue;
    }
    if (!arg.startsWith("-")) continue;
    for (const [j, flag] of [...arg.slice(1)].entries()) {
      if (flag === "a") all = true;
      if (flag === "S" || flag === "u") break;
      if ("FCUcmt".includes(flag)) {
        if (j === arg.length - 2) i++;
        break;
      }
    }
  }
  return { all, paths: [] };
}

export interface SyncReminderDeps {
  git: typeof runGit;
  readTargets: typeof readSyncTargets;
}

const defaultDeps: SyncReminderDeps = { git: runGit, readTargets: readSyncTargets };

async function reminders(
  command: string,
  cwd: string,
  { git, readTargets }: SyncReminderDeps,
): Promise<string[]> {
  const options = Array.from(gitCommitArgs(command), commitOptions);
  if (options.length === 0) return [];

  const root = await git(["rev-parse", "--show-toplevel"], { cwd, throwOnFailure: true });
  if (!root) return [];
  const targets = await readTargets(root);
  if (targets.length === 0) return [];

  const diff = (args: string[]) =>
    git(["diff", "--name-only", "--no-renames", "-z", ...args, "--"], {
      cwd: root,
      trim: false,
      throwOnFailure: true,
    });
  const [staged, unstaged] = await Promise.all([
    diff(["--cached"]),
    options.some(({ all }) => all) ? diff([]) : "",
  ]);
  const paths = new Set([...staged.split("\0"), ...unstaged.split("\0")]);
  paths.delete("");

  const explicit = options.flatMap(({ paths }) => paths);
  if (explicit.length > 0) {
    const dir = await realpath(cwd);
    for (const path of explicit) {
      const normalized = relative(root, resolve(dir, path));
      if (!normalized || isAbsolute(normalized) || normalized.split(sep)[0] === "..") continue;
      paths.add(normalized.split(sep).join("/"));
    }
  }

  const changed = [...paths];
  return missedTargets(changed, targets).map(({ name, sources, target, when, how }) => {
    const matched = matchingPaths(changed, sources).join(", ");
    return (
      `[Sync] Staged changes touch ${matched} but not ${name} (${target.join(", ")}). ` +
      `If this adds ${when}, ${how}, or say why it doesn't apply. The commit is not blocked.`
    );
  });
}

export async function main(io: HookIO = processIO, deps: SyncReminderDeps = defaultDeps) {
  try {
    const { tool_name: tool, cwd } = await io.hookInput<{ tool_name: string; cwd: string }>({
      tool_name: "TOOL_NAME",
      cwd: "PWD",
    });
    if (tool !== "Bash") return;
    const { command } = await io.toolInput<{ command: unknown }>();
    if (typeof command !== "string" || !command.includes("commit")) return;
    for (const text of await reminders(command, cwd || process.cwd(), deps)) {
      io.context("PreToolUse", text);
    }
  } catch {
    // A reminder never affects whether a command can run.
  }
}

if (import.meta.main) await runHook(main);
