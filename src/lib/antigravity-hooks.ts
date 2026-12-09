import { isAbsolute, join } from "node:path";
import { isWindows } from "./platform.ts";

export const ANTIGRAVITY_HOOK_TARGETS = {
  "safety-net": "src/hooks/safety-net.ts",
  "config-guard": "src/hooks/config-guard.ts",
  "visual-proof": "src/hooks/visual-proof.ts",
  "spawn-cap": "src/hooks/spawn-cap.ts",
  "test-protect": "src/hooks/test-protect.ts",
  "pre-edit-validate": "src/hooks/pre-edit-validate.ts",
} as const;

export const ANTIGRAVITY_HOOK_ADAPTER = "src/scripts/antigravity-hook.ts";
export const ANTIGRAVITY_STATUSLINE_SCRIPT = "src/hooks/statusline.ts";
export type AntigravityHookTarget = keyof typeof ANTIGRAVITY_HOOK_TARGETS;

export const ANTIGRAVITY_HOOK_GROUPS = {
  "run-command": ["safety-net", "test-protect", "config-guard", "visual-proof"],
  "edit-file": ["test-protect", "pre-edit-validate"],
} as const satisfies Record<string, readonly AntigravityHookTarget[]>;

export type AntigravityHookGroup = keyof typeof ANTIGRAVITY_HOOK_GROUPS;
export type AntigravityHookArg = AntigravityHookTarget | AntigravityHookGroup;

/**
 * cmd.exe expands `%VAR%` at parse time and does not rescan the result, so a
 * home path holding `%` or `!` is safe when the command names it as
 * `%USERPROFILE%` instead of spelling it out. Paths without `%` or `!` stay
 * literal. Any other `%` or `!` would be expanded, so those throw. Delayed
 * expansion (`cmd /v:on`) is off by default and is not supported.
 */
export function windowsShellCommand(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): string {
  const home = env.USERPROFILE;
  const unsafe = /[%!]/;
  const reject = () => {
    throw new Error("Antigravity hook path contains a character unsupported by cmd.exe");
  };
  const parts = args.map((arg) => {
    if (/["\r\n]/.test(arg)) reject();
    if (!unsafe.test(arg)) return `"${arg}"`;
    const at = home ? arg.toLowerCase().indexOf(home.toLowerCase()) : -1;
    if (!home || at < 0) return reject();
    const before = arg.slice(0, at);
    const after = arg.slice(at + home.length);
    if (!/^([\\/]|$)/.test(after) || unsafe.test(before + after)) return reject();
    return `"${before}%USERPROFILE%${after}"`;
  });
  // The host invokes the command via cmd /c, which strips the outer quotes.
  return `"${parts.join(" ")}"`;
}

function shellCommand(args: string[]): string {
  if (isWindows()) return windowsShellCommand(args);
  return args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}

/** The named Darkroom entry. Antigravity runs hooks from the project folder, so the root must be absolute. */
export function antigravityHookDefinition(runtimeRoot: string) {
  if (!isAbsolute(runtimeRoot)) {
    throw new Error(`Antigravity hook root must be absolute: ${runtimeRoot}`);
  }
  const command = (target: AntigravityHookArg, timeout: number) => ({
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
      { matcher: "^run_command$", hooks: [command("run-command", 5)] },
      { matcher: "^edit_file$", hooks: [command("edit-file", 5)] },
      { matcher: "^write_file$", hooks: [command("test-protect", 5)] },
      { matcher: "^invoke_subagent$", hooks: [command("spawn-cap", 5)] },
    ],
  };
}

/** Antigravity CLI `statusLine` entry pointing at the installed statusline hook. */
export function antigravityStatusLineDefinition(runtimeRoot: string) {
  if (!isAbsolute(runtimeRoot)) {
    throw new Error(`Antigravity statusline root must be absolute: ${runtimeRoot}`);
  }
  return {
    type: "command" as const,
    command: shellCommand([
      process.execPath,
      "--no-env-file",
      `--config=${join(runtimeRoot, "src", "bunfig.toml")}`,
      join(runtimeRoot, ANTIGRAVITY_STATUSLINE_SCRIPT),
      "--host=antigravity",
    ]),
  };
}
