import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPlainObject } from "./merge-keyed.ts";

interface HookPayload {
  prompt?: unknown;
  session_id?: unknown;
  tool_input?: unknown;
}

// The full input travels over stdin. Compatibility env values are a fallback
// for hooks without stdin and must fit the OS's environment block limit.
const MAX_ENV_VALUE_BYTES = 32 * 1024;

function setCompatibilityEnv(env: Record<string, string>, key: string, value: string): void {
  if (Buffer.byteLength(value) <= MAX_ENV_VALUE_BYTES) env[key] = value;
}

export function parseHookObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("stdin must contain one JSON object");
  }
  if (!isPlainObject(parsed)) throw new Error("stdin must contain one JSON object");
  return parsed;
}

function resolveTarget(pluginRoot: string, relativeScript: string): string {
  if (
    !relativeScript ||
    isAbsolute(relativeScript) ||
    relativeScript.split(/[\\/]+/).includes("..")
  ) {
    throw new Error("target must be a safe relative path");
  }
  if (!relativeScript.endsWith(".ts")) throw new Error("target must be a TypeScript file");

  let target: string;
  try {
    target = realpathSync.native(resolve(pluginRoot, relativeScript));
  } catch {
    throw new Error(`target does not exist: ${relativeScript}`);
  }
  if (!target.endsWith(".ts")) throw new Error("target must resolve to a TypeScript file");

  const fromRoot = relative(pluginRoot, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error("target resolves outside PLUGIN_ROOT");
  }
  return target;
}

export function installedHookPaths(
  adapter: string,
  fallbackData: string,
  envRoot = process.env.PLUGIN_ROOT,
): { pluginRoot: string; dataDir: string } {
  // The script's checkout is authoritative. Native realpath normalizes
  // Windows 8.3 short names before the paths are compared.
  const pluginRoot = realpathSync.native(resolve(import.meta.dir, "..", ".."));
  if (envRoot !== undefined) {
    if (!envRoot) throw new Error("PLUGIN_ROOT is required");
    let realEnvRoot: string;
    try {
      realEnvRoot = realpathSync.native(envRoot);
    } catch {
      throw new Error(`PLUGIN_ROOT does not exist: ${envRoot}`);
    }
    if (realEnvRoot !== pluginRoot) {
      throw new Error(`PLUGIN_ROOT must be the checkout that holds ${adapter}`);
    }
    return { pluginRoot, dataDir: process.env.PLUGIN_DATA ?? pluginRoot };
  }

  try {
    mkdirSync(fallbackData, { recursive: true });
  } catch {
    throw new Error(`cannot create data directory: ${fallbackData}`);
  }
  return { pluginRoot, dataDir: fallbackData };
}

interface HookRunOptions {
  stdout: "inherit" | "pipe";
  cwd?: string;
  timeout?: number;
  killSignal?: "SIGKILL";
}

export function spawnInstalledHook<Stdout extends HookRunOptions["stdout"]>(
  paths: ReturnType<typeof installedHookPaths>,
  relativeScript: string,
  targetArgs: string[],
  raw: string,
  payload: HookPayload,
  options: Omit<HookRunOptions, "stdout"> & { stdout: Stdout },
): Bun.Subprocess<Blob, Stdout, "inherit"> {
  const { pluginRoot, dataDir } = paths;
  const target = resolveTarget(pluginRoot, relativeScript);
  const compatibilityEnv: Record<string, string> = {
    CC_SETTINGS_HOME: dataDir,
    CC_SETTINGS_SOURCE: pluginRoot,
  };

  if (isPlainObject(payload.tool_input)) {
    setCompatibilityEnv(compatibilityEnv, "TOOL_INPUT", JSON.stringify(payload.tool_input));
    for (const [key, value] of Object.entries(payload.tool_input)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        setCompatibilityEnv(compatibilityEnv, `TOOL_INPUT_${key}`, String(value));
      }
    }
  }
  if (typeof payload.prompt === "string") {
    setCompatibilityEnv(compatibilityEnv, "PROMPT", payload.prompt);
  }
  if (typeof payload.session_id === "string") {
    setCompatibilityEnv(compatibilityEnv, "CLAUDE_SESSION_ID", payload.session_id);
    setCompatibilityEnv(compatibilityEnv, "CLAUDE_CODE_SESSION_ID", payload.session_id);
  }

  const bunfig = join(pluginRoot, "src", "bunfig.toml");
  return Bun.spawn(
    [process.execPath, "--no-env-file", `--config=${bunfig}`, target, ...targetArgs],
    {
      ...options,
      env: { ...process.env, ...compatibilityEnv },
      stdin: new Blob([raw]),
      stderr: "inherit",
    },
  );
}
