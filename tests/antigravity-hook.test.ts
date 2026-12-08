import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AntigravityHookArg,
  antigravityHookDefinition,
} from "../src/lib/antigravity-hooks.ts";

const REPO = resolve(import.meta.dir, "..");

async function runHook(
  target: AntigravityHookArg,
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
    return { code, result: raw.trim() === "" ? undefined : JSON.parse(raw), stderr };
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
  expect(result.result).toBeUndefined();
});

test.each(["", join(REPO, "package.json", "unavailable")])(
  "runs workspace-independent checks with unavailable cwd %j",
  async (cwd) => {
    const result = await runHook(
      "visual-proof",
      commandPayload("gh pr create --body 'inline'", cwd),
    );
    expect(result.result).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("[GitHub Body]"),
    });
    const bodyFile = await runHook(
      "visual-proof",
      commandPayload("gh pr create --body-file ./body.md", cwd),
    );
    expect(bodyFile.result).toBeUndefined();
    const stdinBody = await runHook(
      "visual-proof",
      commandPayload("gh pr create --body-file -", cwd),
    );
    expect(stdinBody.result).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("[GitHub Body]"),
    });
    const safety = await runHook("safety-net", commandPayload("git push --force origin main", cwd));
    expect(safety.result).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("[Safety Net]"),
    });
    const delegation = await runHook("delegation-detector", {
      conversationId: "workspace-free-guidance",
      hookEventName: "PreInvocation",
      lastUserInput: "Make this multi-file change.",
      cwd,
    });
    expect(delegation.result).toHaveProperty("injectSteps");
  },
);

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
  expect(malformed.result).toBeUndefined();
  expect(malformed.stderr).toContain("stdin must contain one JSON object");
  const crashed = await runHook("safety-net", commandPayload("git commit -m test"), {
    CC_SAFETY_TEST_CRASH: "1",
  });
  expect(crashed.code).toBe(0);
  expect(crashed.result).toBeUndefined();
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

test("asks about relative shell writes from the command's protected working directory", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "cc-antigravity-config-"));
  try {
    await mkdir(join(workspace, ".agents"));
    for (const [command, commandCwd] of [
      ["echo '{}' > hooks.json", ".agents"],
      ["echo '{}' | tee hooks.json", ".agents"],
      ["sed -i '' 's/a/b/' hooks.json", ".agents"],
      ["cd .agents && echo '{}' > hooks.json"],
      ["env -C .agents tee hooks.json"],
      ["false && cd ..; echo '{}' > hooks.json", ".agents"],
      ["cd missing; echo '{}' > hooks.json", ".agents"],
    ] as const) {
      const result = await runHook("config-guard", commandPayload(command, workspace, commandCwd));
      expect(result.result, command).toMatchObject({ decision: "ask" });
    }
    for (const command of ["echo '{}' > hooks.json", "(cd .agents); echo '{}' > hooks.json"]) {
      const ordinary = await runHook("config-guard", commandPayload(command, workspace));
      expect(ordinary.result, command).toBeUndefined();
    }
    const leftProtectedDirectory = await runHook(
      "config-guard",
      commandPayload("cd .. && echo '{}' > hooks.json", workspace, ".agents"),
    );
    expect(leftProtectedDirectory.result).toBeUndefined();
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

test("Test Guard asks about adding a skip marker by appending to a test that already has one", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "cc-antigravity-append-"));
  try {
    const file = join(workspace, "sample.test.ts");
    await writeFile(file, 'test.skip("original", () => {});\n');
    const payload = {
      hookEventName: "PreToolUse",
      cwd: workspace,
      toolCall: {
        name: "write_file",
        args: { Path: file, Content: 'test.skip("additional", () => {});\n', Append: true },
      },
    };
    const appended = await runHook("test-protect", payload);
    expect(appended.result).toMatchObject({
      decision: "ask",
      reason: expect.stringContaining("test.skip"),
    });
    const overwritten = await runHook("test-protect", {
      ...payload,
      toolCall: { ...payload.toolCall, args: { ...payload.toolCall.args, Append: false } },
    });
    expect(overwritten.result).toBeUndefined();
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("counts every requested subagent and asks when a batch crosses a threshold", async () => {
  const home = await mkdtemp(join(tmpdir(), "cc-antigravity-spawns-"));
  try {
    const invoke = (count: number) =>
      runHook(
        "spawn-cap",
        {
          cwd: REPO,
          conversationId: "batched-agents",
          hookEventName: "PreToolUse",
          toolCall: {
            name: "invoke_subagent",
            args: {
              Subagents: Array.from({ length: count }, (_, i) => ({
                Prompt: `Check part ${i}`,
                Role: "worker",
                TypeName: "general",
              })),
            },
          },
        },
        { HOME: home, USERPROFILE: home },
      );
    expect((await invoke(29)).result).toBeUndefined();
    expect((await invoke(2)).result).toMatchObject({
      decision: "ask",
      reason: expect.stringContaining("[Spawn Cap]"),
    });
    expect((await invoke(13)).result).toBeUndefined();
    expect((await invoke(1)).result).toMatchObject({ decision: "ask" });
  } finally {
    await rm(home, { recursive: true, force: true });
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

test("injects persistent guidance once per conversation and allows changed guidance", async () => {
  const home = await mkdtemp(join(tmpdir(), "cc-antigravity-advisory-"));
  try {
    const payload = {
      hookEventName: "PreInvocation",
      lastUserInput: "Make this multi-file change.",
      conversationId: "repeat-guidance",
      cwd: REPO,
    };
    const invoke = (input: typeof payload) =>
      runHook("delegation-detector", input, { HOME: home, USERPROFILE: home });
    expect((await invoke(payload)).result).toHaveProperty("injectSteps");
    expect((await invoke(payload)).result).toBeUndefined();
    expect(
      (await invoke({ ...payload, lastUserInput: "Fan out across the repo." })).result,
    ).toHaveProperty("injectSteps");
    expect(
      (await invoke({ ...payload, conversationId: "other-conversation" })).result,
    ).toHaveProperty("injectSteps");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("hook commands use the absolute install root, since Antigravity runs them from the project", () => {
  const root = join(tmpdir(), "cc-settings-runtime");
  const definition = antigravityHookDefinition(root);
  const command = definition.PreToolUse[0]?.hooks[0]?.command;
  expect(command).toContain(process.execPath);
  expect(command).toContain(join(root, "src", "scripts", "antigravity-hook.ts"));
  expect(command).toContain(`--config=${join(root, "src", "bunfig.toml")}`);
  expect(() => antigravityHookDefinition(".")).toThrow(/absolute/);
  for (const entry of definition.PreToolUse) expect(entry.hooks).toHaveLength(1);
  expect(definition.PreInvocation).toHaveLength(1);
});

test("dispatches run-command and edit-file batches in one process with deny beating ask", async () => {
  const denied = await runHook("run-command", commandPayload("git push --force origin main"));
  expect(denied.code).toBe(0);
  expect(denied.result).toEqual({
    decision: "deny",
    reason: expect.stringContaining("[Safety Net]"),
  });

  const asked = await runHook("run-command", commandPayload("echo '{}' > .agents/mcp_config.json"));
  expect(asked.code).toBe(0);
  expect(asked.result).toMatchObject({
    decision: "ask",
    reason: expect.stringContaining("[Config Guard]"),
  });

  const denyOverAsk = await runHook(
    "run-command",
    commandPayload("echo '{}' > .agents/mcp_config.json && gh pr create --body 'inline'"),
  );
  expect(denyOverAsk.code).toBe(0);
  expect(denyOverAsk.result).toMatchObject({
    decision: "deny",
    reason: expect.stringContaining("[GitHub Body]"),
  });

  const workspace = await mkdtemp(join(tmpdir(), "cc-antigravity-batch-edit-"));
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
    const skipped = await runHook("edit-file", edit(content));
    expect(skipped.result).toEqual({
      decision: "ask",
      reason: expect.stringContaining("[Test Guard]"),
    });
    const staleAndSkipped = await runHook("edit-file", edit("stale content"));
    expect(staleAndSkipped.result).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("[Harness]"),
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
