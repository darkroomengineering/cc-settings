#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { statSync, writeSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AntigravityHookGroup, AntigravityHookTarget } from "../lib/antigravity-hooks.ts";
import type { HookIO } from "../lib/hook-runtime.ts";
import { installedHookPaths, parseHookObject } from "../lib/installed-hook-runner.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";

type Event = "PreToolUse" | "PreInvocation";

interface HookInput {
  session_id?: string;
  prompt?: string;
  cwd: string;
  tool_name?: "Agent" | "Bash" | "Edit" | "Write";
  tool_input?: Record<string, string | number | boolean>;
}

interface ToolDecision {
  decision: "deny" | "ask";
  reason: string;
}

function stringField(...values: unknown[]): string | undefined {
  return values.find((value) => typeof value === "string");
}

function validDirectory(path: string): string {
  if (!isAbsolute(path)) return "";
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : "";
  } catch {
    return "";
  }
}

function toolPath(cwd: string, path: string): string {
  return cwd || isAbsolute(path) ? resolve(cwd, path) : "";
}

function normalizedInputs(
  payload: Record<string, unknown>,
  target: AntigravityHookTarget,
): HookInput[] {
  const event = payload.hookEventName;
  const base = {
    session_id: stringField(payload.conversationId),
    cwd: "",
  };
  if (event === "PreInvocation" && target === "delegation-detector") {
    return [{ ...base, prompt: stringField(payload.lastUserInput) }];
  }
  if (event !== "PreToolUse" || target === "delegation-detector") return [];

  const call = payload.toolCall;
  if (!isPlainObject(call) || !isPlainObject(call.args)) return [];
  const args = call.args;
  if (target === "spawn-cap") {
    if (call.name !== "invoke_subagent") return [];
    const agents = args.Subagents ?? args.subagents;
    const count = Array.isArray(agents) ? agents.length : 1;
    return count > 0 ? [{ ...base, tool_name: "Agent", tool_input: { count } }] : [];
  }
  base.cwd = validDirectory(stringField(payload.cwd) ?? process.cwd());
  if (call.name === "run_command" && target !== "pre-edit-validate") {
    const command = stringField(args.CommandLine, args.commandLine);
    if (!command) return [];
    const workDir = stringField(args.Cwd, args.cwd, args.WorkingDirectory, args.workingDirectory);
    return [
      {
        ...base,
        cwd: workDir ? validDirectory(toolPath(base.cwd, workDir)) : base.cwd,
        tool_name: "Bash",
        tool_input: { command },
      },
    ] satisfies HookInput[];
  }
  if (target === "safety-net" || target === "config-guard" || target === "visual-proof") return [];

  const path = stringField(
    args.Path,
    args.path,
    args.TargetFile,
    args.targetFile,
    args.target_file,
  );
  if (!path) return [];
  const file_path = toolPath(base.cwd, path);
  if (!file_path) return [];
  if (call.name === "write_file" && target === "test-protect") {
    const content = stringField(args.Content, args.content, args.CodeContent, args.codeContent);
    return content === undefined
      ? []
      : ([
          {
            ...base,
            tool_name: "Write",
            tool_input: { file_path, content, append: (args.Append ?? args.append) === true },
          },
        ] satisfies HookInput[]);
  }
  if (call.name !== "edit_file") return [];

  const edits = args.Edits ?? args.edits ?? args.ReplacementChunks ?? args.replacementChunks;
  // Multi-edit tools may match against intermediate content after an earlier edit.
  // Only the host knows those intermediate states, so pre-edit validation checks single edits.
  if (Array.isArray(edits) && target === "pre-edit-validate") return [];
  const chunks: unknown[] = Array.isArray(edits) ? edits : [args];
  return chunks.flatMap((chunk): HookInput[] => {
    if (!isPlainObject(chunk)) return [];
    const oldString = stringField(
      chunk.Target,
      chunk.target,
      chunk.TargetContent,
      chunk.targetContent,
    );
    const newString = stringField(
      chunk.Replacement,
      chunk.replacement,
      chunk.ReplacementContent,
      chunk.replacementContent,
    );
    if (oldString === undefined || newString === undefined) return [];
    return [
      {
        ...base,
        tool_name: "Edit",
        tool_input: { file_path, old_string: oldString, new_string: newString },
      },
    ];
  });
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

interface HookModule {
  main: (io: HookIO, protectedConfig?: (path: string) => boolean) => Promise<void>;
}

async function loadHandler(
  pluginRoot: string,
  target: AntigravityHookTarget,
  relativeScript: string,
): Promise<(io: HookIO) => Promise<void>> {
  const mod = (await import(
    pathToFileURL(join(pluginRoot, relativeScript)).href
  )) as Partial<HookModule>;
  if (typeof mod.main !== "function") {
    throw new Error(`${relativeScript} does not export main`);
  }
  const run = mod.main;
  return target === "config-guard" ? (io) => run(io, isAntigravityConfig) : (io) => run(io);
}

async function within(work: Promise<void>, ms: number): Promise<void> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function invocationResult(message: string, dataDir: string, sessionId: string | undefined) {
  if (sessionId) {
    const key = createHash("sha256")
      .update(JSON.stringify([sessionId, message]))
      .digest("hex");
    await mkdir(dataDir, { recursive: true }).catch(() => {});
    try {
      await writeFile(join(dataDir, `delegation-injection-${key}`), "", { flag: "wx" });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST") return {};
    }
  }
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0) throw new Error("unknown Antigravity hook target");

  // Set CC_SETTINGS_HOME before loading platform.ts (via antigravity-hooks.ts,
  // hook-runtime.ts, or any hook module), since platform.ts captures RUNTIME_DIR
  // at module evaluation time.
  const fallbackData = join(homedir(), ".gemini", "config", "cc-settings-data");
  const paths = installedHookPaths("antigravity-hook.ts", fallbackData);
  process.env.CC_SETTINGS_HOME = paths.dataDir;
  process.env.CC_SETTINGS_SOURCE = paths.pluginRoot;

  const [{ ANTIGRAVITY_HOOK_GROUPS, ANTIGRAVITY_HOOK_TARGETS }, { captureIO, HookBlocked }] =
    await Promise.all([import("../lib/antigravity-hooks.ts"), import("../lib/hook-runtime.ts")]);

  const targets: AntigravityHookTarget[] = [];
  const seen = new Set<AntigravityHookTarget>();
  const addTarget = (target: AntigravityHookTarget) => {
    if (!seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  };
  for (const arg of rawArgs) {
    if (Object.hasOwn(ANTIGRAVITY_HOOK_GROUPS, arg)) {
      for (const target of ANTIGRAVITY_HOOK_GROUPS[arg as AntigravityHookGroup]) addTarget(target);
    } else if (Object.hasOwn(ANTIGRAVITY_HOOK_TARGETS, arg)) {
      addTarget(arg as AntigravityHookTarget);
    } else {
      throw new Error("unknown Antigravity hook target");
    }
  }

  const payload = parseHookObject(await Bun.stdin.text());
  const event = payload.hookEventName as Event;
  const deadline = performance.now() + (event === "PreInvocation" ? 2400 : 4400);
  const asks: string[] = [];

  const originalCwd = process.cwd();
  for (const [targetIndex, target] of targets.entries()) {
    const inputs = normalizedInputs(payload, target);
    if (inputs.length === 0) continue;
    let handler: ((io: HookIO) => Promise<void>) | undefined;
    try {
      handler = await loadHandler(paths.pluginRoot, target, ANTIGRAVITY_HOOK_TARGETS[target]);
    } catch (cause) {
      console.error(
        `[antigravity-hook] ${target}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      continue;
    }
    const remainingTargets = targets.length - targetIndex;
    for (const input of inputs) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) break;
      const slice = Math.max(100, Math.floor(remaining / remainingTargets));
      const budget = Math.min(remaining, slice);
      const io = captureIO(JSON.stringify(input));
      const switched = Boolean(input.cwd && input.cwd !== process.cwd());
      if (switched) {
        try {
          process.chdir(input.cwd);
        } catch {
          // keep originalCwd if directory disappeared between stat and chdir
        }
      }
      try {
        await within(handler(io), budget);
      } catch (cause) {
        io.close();
        if (cause instanceof HookBlocked) {
          return { decision: "deny", reason: cause.reason } satisfies ToolDecision;
        }
        console.error(
          `[antigravity-hook] ${target}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      } finally {
        if (switched) {
          try {
            process.chdir(originalCwd);
          } catch {
            // ignore restore errors on exit
          }
        }
      }
      if (event === "PreInvocation" && io.contexts.length > 0) {
        return invocationResult(io.contexts.join("\n"), paths.dataDir, input.session_id);
      }
      if (io.asks.length > 0) asks.push(...io.asks);
    }
  }

  if (asks.length > 0) {
    return { decision: "ask", reason: asks.join("\n") } satisfies ToolDecision;
  }
  return {};
}

// Antigravity reads `{}` as a deny with an empty reason, so "no decision" prints nothing.
try {
  const result = await main();
  if (Object.keys(result).length > 0) writeSync(1, `${JSON.stringify(result)}\n`);
} catch (cause) {
  console.error(`[antigravity-hook] ${cause instanceof Error ? cause.message : String(cause)}`);
}
process.exit(0);
