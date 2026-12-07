import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AntigravityHookTarget,
  antigravityHookDefinition,
} from "../src/lib/antigravity-hooks.ts";

const REPO = resolve(import.meta.dir, "..");

async function runHook(
  target: AntigravityHookTarget,
  payload: unknown,
  extraEnv: Record<string, string> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "cc-antigravity-hook-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${join(REPO, "src/bunfig.toml")}`,
        join(REPO, "src/scripts/antigravity-hook.ts"),
        target,
      ],
      {
        env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...extraEnv },
        stdin: new Blob([typeof payload === "string" ? payload : JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, raw, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, result: JSON.parse(raw), stderr };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function commandPayload(command: string, cwd = REPO, commandCwd?: string) {
  return {
    conversationId: "test-conversation",
    hookEventName: "PreToolUse",
    cwd,
    toolCall: { name: "run_command", args: { CommandLine: command, Cwd: commandCwd } },
  };
}

test("translates a shared hook exit 2 block into an Antigravity denial", async () => {
  const result = await runHook("safety-net", commandPayload("git push --force origin main"));
  expect(result.code).toBe(0);
  expect(result.result).toEqual({
    decision: "deny",
    reason: expect.stringContaining("[Safety Net]"),
  });
});

test("leaves ordinary tool permission decisions to Antigravity", async () => {
  const result = await runHook("safety-net", commandPayload("git status"));
  expect(result.code).toBe(0);
  expect(result.result).toEqual({});
});

test("ports shell configuration asks and GitHub submission blocks", async () => {
  const config = await runHook(
    "config-guard",
    commandPayload("echo '{}' > .agents/mcp_config.json"),
  );
  expect(config.result).toMatchObject({
    decision: "ask",
    reason: expect.stringContaining("[Config Guard]"),
  });
  const submission = await runHook("visual-proof", commandPayload("gh pr create --body 'inline'"));
  expect(submission.code).toBe(0);
  expect(submission.result).toMatchObject({
    decision: "deny",
    reason: expect.stringContaining("[GitHub Body]"),
  });
});

test("fails open on malformed JSON and an unexpected guard exit", async () => {
  const malformed = await runHook("safety-net", "not json");
  expect(malformed.code).toBe(0);
  expect(malformed.result).toEqual({});
  expect(malformed.stderr).toContain("stdin must contain one JSON object");
  const crashed = await runHook("safety-net", commandPayload("git commit -m test"), {
    CC_SAFETY_TEST_CRASH: "1",
  });
  expect(crashed.code).toBe(0);
  expect(crashed.result).toEqual({});
  expect(crashed.stderr).toContain("induced crash");
});

test("uses the run_command working directory override for relative commands", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "cc-antigravity-cwd-"));
  try {
    const cwd = join(workspace, "child");
    await mkdir(cwd);
    const result = await runHook("safety-net", commandPayload("rm -rf ../child", workspace, cwd));
    expect(result.result).toMatchObject({ decision: "deny" });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("translates Test Guard asks and validates single file edit targets", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "cc-antigravity-edit-"));
  try {
    const file = join(workspace, "sample.test.ts");
    const content = 'test("example", () => {});';
    await writeFile(file, content);
    const edit = (target: string) => ({
      hookEventName: "PreToolUse",
      cwd: workspace,
      toolCall: {
        name: "edit_file",
        args: { Path: file, Target: target, Replacement: 'test.skip("example", () => {});' },
      },
    });
    const skipped = await runHook("test-protect", edit(content));
    expect(skipped.result).toEqual({
      decision: "ask",
      reason: expect.stringContaining("[Test Guard]"),
    });
    const staleEdit = await runHook("pre-edit-validate", edit("stale content"));
    expect(staleEdit.result).toMatchObject({ decision: "deny" });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("injects the delegation advisory at PreInvocation", async () => {
  const result = await runHook("delegation-detector", {
    hookEventName: "PreInvocation",
    lastUserInput:
      "Make this multi-file change in src/foo.ts, src/bar.ts, src/baz.ts and src/qux.ts.",
    conversationId: "test-conversation",
    cwd: REPO,
  });
  expect(result.code).toBe(0);
  expect(result.result).toEqual({
    injectSteps: [
      {
        systemMessage: { systemMessage: expect.stringContaining("Apply the delegation heuristic") },
      },
    ],
  });
});

test("uses the same named hook body with a relocated runtime", () => {
  const plugin = antigravityHookDefinition();
  const global = antigravityHookDefinition("./cc-settings-runtime");
  const command = global.PreToolUse[0]?.hooks[0]?.command;
  expect(command).toContain(process.execPath);
  expect(command).toContain(join("cc-settings-runtime", "src", "scripts", "antigravity-hook.ts"));
  expect(plugin.PreToolUse[0]?.hooks[0]?.command).not.toContain("cc-settings-runtime");
});
