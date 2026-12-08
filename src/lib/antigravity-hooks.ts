import { isAbsolute, join } from "node:path";
import { isWindows } from "./platform.ts";

export const ANTIGRAVITY_HOOK_TARGETS = {
  "safety-net": "src/hooks/safety-net.ts",
  "config-guard": "src/hooks/config-guard.ts",
  "visual-proof": "src/hooks/visual-proof.ts",
  "spawn-cap": "src/hooks/spawn-cap.ts",
  "test-protect": "src/hooks/test-protect.ts",
  "pre-edit-validate": "src/hooks/pre-edit-validate.ts",
  "delegation-detector": "src/hooks/delegation-detector.ts",
} as const;

export const ANTIGRAVITY_HOOK_ADAPTER = "src/scripts/antigravity-hook.ts";
export type AntigravityHookTarget = keyof typeof ANTIGRAVITY_HOOK_TARGETS;

function shellCommand(args: string[]): string {
  if (isWindows()) {
    if (args.some((arg) => /["%!\r\n]/.test(arg))) {
      throw new Error("Antigravity hook path contains a character unsupported by cmd.exe");
    }
    // The host invokes the command via cmd /c, which strips the outer quotes.
    return `"${args.map((arg) => `"${arg}"`).join(" ")}"`;
  }
  return args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}

/** The named Darkroom entry. Antigravity runs hooks from the project folder, so the root must be absolute. */
export function antigravityHookDefinition(runtimeRoot: string) {
  if (!isAbsolute(runtimeRoot)) {
    throw new Error(`Antigravity hook root must be absolute: ${runtimeRoot}`);
  }
  const command = (target: AntigravityHookTarget, timeout: number) => ({
    type: "command",
    command: shellCommand([
      process.execPath,
      "--no-env-file",
      `--config=${join(runtimeRoot, "src", "bunfig.toml")}`,
      join(runtimeRoot, ANTIGRAVITY_HOOK_ADAPTER),
      target,
    ]),
    timeout,
  });
  return {
    PreToolUse: [
      {
        matcher: "^run_command$",
        hooks: [
          command("safety-net", 5),
          command("test-protect", 5),
          command("config-guard", 5),
          command("visual-proof", 5),
        ],
      },
      {
        matcher: "^edit_file$",
        hooks: [command("test-protect", 5), command("pre-edit-validate", 5)],
      },
      { matcher: "^write_file$", hooks: [command("test-protect", 5)] },
      { matcher: "^invoke_subagent$", hooks: [command("spawn-cap", 5)] },
    ],
    PreInvocation: [command("delegation-detector", 3)],
  };
}
