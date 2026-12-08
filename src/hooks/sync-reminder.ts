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
import { gitCommands } from "./linear-gate.ts";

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

const ADD_VALUE_OPTIONS = new Set([
  "-U",
  "--chmod",
  "--inter-hunk-context",
  "--pathspec-from-file",
  "--unified",
]);

function addOptions(args: string[]): { all: boolean; paths: string[] } {
  let all = false;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-A" || arg === "--all") all = true;
    if (arg === "--no-all" || arg === "--ignore-removal") all = false;
    if (ADD_VALUE_OPTIONS.has(arg)) i++;
    if (!arg.startsWith("-") || arg === "-") paths.push(arg);
  }
  return { all: all || paths.includes("."), paths };
}

export interface SyncReminderDeps {
  git: typeof runGit;
  readTargets: typeof readSyncTargets;
}

const defaultDeps: SyncReminderDeps = { git: runGit, readTargets: readSyncTargets };

interface PendingAdd {
  cwd: string;
  args: string[];
}

async function commitReminders(
  args: string[],
  cwd: string,
  adds: PendingAdd[],
  { git, readTargets }: SyncReminderDeps,
): Promise<string[]> {
  const root = await git(["rev-parse", "--show-toplevel"], { cwd, throwOnFailure: true });
  if (!root) return [];
  const targets = await readTargets(root);
  if (targets.length === 0) return [];

  const diff = (args: string[], throwOnFailure = true) =>
    git(["diff", "--name-only", "--no-renames", "-z", ...args, "--"], {
      cwd: root,
      trim: false,
      throwOnFailure,
    });
  const lsFiles = (cwd: string, args: string[]) =>
    git(["ls-files", "--others", "--exclude-standard", "-z", ...args], { cwd, trim: false });
  const { all, paths: explicit } = commitOptions(args);
  const pending = await Promise.all(
    adds.map(async (add) => {
      const addRoot =
        add.cwd === cwd ? root : await git(["rev-parse", "--show-toplevel"], { cwd: add.cwd });
      return addRoot === root ? { cwd: add.cwd, ...addOptions(add.args) } : null;
    }),
  );
  const lists = [diff(["--cached"])];
  if (pending.some((add) => add?.all)) {
    // An unborn HEAD still allows staging untracked files.
    lists.push(diff(["HEAD"], false), lsFiles(root, []));
  } else if (all) {
    lists.push(diff([]));
  }
  for (const add of pending) {
    if (!add || add.all) continue;
    for (const path of add.paths) {
      // Only paths with changes: a tracked but unchanged target must not count as updated.
      lists.push(
        lsFiles(add.cwd, ["--full-name", "--", path]),
        git(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", path], {
          cwd: add.cwd,
          trim: false,
        }),
      );
    }
  }
  const paths = new Set((await Promise.all(lists)).flatMap((list) => list.split("\0")));
  paths.delete("");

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

async function reminders(command: string, cwd: string, deps: SyncReminderDeps): Promise<string[]> {
  const adds: PendingAdd[] = [];
  const messages = new Set<string>();
  for (const { subcommand, args, chdirs } of gitCommands(command)) {
    const dir = chdirs.reduce((base, path) => resolve(base, path), cwd);
    if (subcommand === "add") {
      adds.push({ cwd: dir, args });
      continue;
    }
    const found = await commitReminders(args, dir, adds, deps).catch(() => []);
    for (const message of found) messages.add(message);
  }
  return [...messages];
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
