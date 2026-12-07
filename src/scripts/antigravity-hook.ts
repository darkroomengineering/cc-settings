#!/usr/bin/env bun

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ANTIGRAVITY_HOOK_TARGETS, type AntigravityHookTarget } from "../lib/antigravity-hooks.ts";
import {
  installedHookPaths,
  parseHookObject,
  spawnInstalledHook,
} from "../lib/installed-hook-runner.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";

type Event = "PreToolUse" | "PreInvocation";

interface HookInput {
  session_id?: string;
  prompt?: string;
  cwd: string;
  tool_name?: "Agent" | "Bash" | "Edit" | "Write";
  tool_input?: Record<string, string>;
}

interface ToolDecision {
  decision: "deny" | "ask";
  reason: string;
}

function stringField(...values: unknown[]): string | undefined {
  return values.find((value) => typeof value === "string");
}

function normalizedInputs(
  payload: Record<string, unknown>,
  target: AntigravityHookTarget,
): HookInput[] {
  const event = payload.hookEventName;
  const base = {
    session_id: stringField(payload.conversationId),
    cwd: stringField(payload.cwd) ?? process.cwd(),
  };
  if (!isAbsolute(base.cwd)) return [];
  if (event === "PreInvocation" && target === "delegation-detector") {
    return [{ ...base, prompt: stringField(payload.lastUserInput) }];
  }
  if (event !== "PreToolUse" || target === "delegation-detector") return [];

  const call = payload.toolCall;
  if (!isPlainObject(call) || !isPlainObject(call.args)) return [];
  if (target === "spawn-cap") {
    return call.name === "invoke_subagent" ? [{ ...base, tool_name: "Agent" }] : [];
  }
  const args = call.args;
  if (call.name === "run_command" && target !== "pre-edit-validate") {
    const command = stringField(args.CommandLine, args.commandLine);
    if (!command) return [];
    const workDir = stringField(args.Cwd, args.cwd, args.WorkingDirectory, args.workingDirectory);
    return [
      {
        ...base,
        cwd: workDir ? resolve(base.cwd, workDir) : base.cwd,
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
  const file_path = resolve(base.cwd, path);
  if (call.name === "write_file" && target === "test-protect") {
    const content = stringField(args.Content, args.content, args.CodeContent, args.codeContent);
    return content === undefined
      ? []
      : ([
          {
            ...base,
            tool_name: "Write",
            tool_input: { file_path, content },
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

function preToolResult(code: number, output: Record<string, unknown>): ToolDecision | undefined {
  if (code === 2 && output.decision === "block" && typeof output.reason === "string") {
    return { decision: "deny", reason: output.reason };
  }
  const specific = output.hookSpecificOutput;
  if (
    code === 0 &&
    isPlainObject(specific) &&
    specific.permissionDecision === "ask" &&
    typeof specific.permissionDecisionReason === "string"
  ) {
    return { decision: "ask", reason: specific.permissionDecisionReason };
  }
  return undefined;
}

function invocationResult(code: number, output: Record<string, unknown>) {
  const specific = output.hookSpecificOutput;
  if (code === 0 && isPlainObject(specific) && typeof specific.additionalContext === "string") {
    return { injectSteps: [{ systemMessage: { systemMessage: specific.additionalContext } }] };
  }
  return {};
}

async function main() {
  const target = process.argv[2];
  if (!target || !Object.hasOwn(ANTIGRAVITY_HOOK_TARGETS, target)) {
    throw new Error("unknown Antigravity hook target");
  }
  const name = target as AntigravityHookTarget;
  const payload = parseHookObject(await Bun.stdin.text());
  const inputs = normalizedInputs(payload, name);
  if (inputs.length === 0) return {};
  const paths = installedHookPaths(
    "antigravity-hook.ts",
    join(homedir(), ".gemini", "config", "cc-settings-data"),
  );
  const event = payload.hookEventName as Event;
  const deadline = performance.now() + (event === "PreInvocation" ? 2400 : 4400);
  let decision: ToolDecision | undefined;
  for (const input of inputs) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) break;
    const child = spawnInstalledHook(
      paths,
      ANTIGRAVITY_HOOK_TARGETS[name],
      name === "config-guard" ? ["antigravity"] : [],
      JSON.stringify(input),
      input,
      {
        stdout: "pipe",
        cwd: input.cwd,
        timeout: remaining,
        killSignal: "SIGKILL",
      },
    );
    const [code, raw] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (!raw.trim()) continue;
    const output = parseHookObject(raw);
    if (event === "PreInvocation") return invocationResult(code, output);
    const result = preToolResult(code, output);
    if (result?.decision === "deny") return result;
    decision ??= result;
  }
  return decision ?? {};
}

try {
  console.log(JSON.stringify(await main()));
} catch (cause) {
  console.error(`[antigravity-hook] ${cause instanceof Error ? cause.message : String(cause)}`);
  console.log("{}");
}
