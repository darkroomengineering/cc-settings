import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/** The only variables the stub records; dumping the whole env would write API keys to disk. */
const RECORDED = ["PROGRAMA_CLAUDE_HOOKS_DISABLED", "CC_STUB_MARKER", "CLAUDECODE"];

/** Writes a fake `claude` into `dir` that records the RECORDED variables it was
 *  started with in `<dir>/env.txt` and prints an empty-skill init event, so a caller
 *  that stops on "skill not loaded" spawns it once. POSIX only (a `sh` script). */
export function stubClaude(dir: string): { path: string; dump: string } {
  const dump = join(dir, "env.txt");
  const record = RECORDED.map((v) => `[ -n "\${${v}+x}" ] && echo "${v}=$${v}"`).join("\n");
  writeFileSync(
    join(dir, "claude"),
    `#!/bin/sh\n{\n${record}\n} > "$(dirname "$0")/env.txt"\necho '{"type":"system","subtype":"init","skills":[]}'\n`,
  );
  chmodSync(join(dir, "claude"), 0o755);
  return { path: `${dir}${delimiter}${process.env.PATH ?? ""}`, dump };
}

/** The environment the stub recorded, or null when it never ran. */
export function recordedEnv(dump: string): Record<string, string> | null {
  if (!existsSync(dump)) return null;
  const env: Record<string, string> = {};
  for (const line of readFileSync(dump, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}

/** Runs `fn` with the stub first on PATH, `CC_STUB_MARKER` set and the Programa
 *  bypass var cleared (so only the code under test can set it), restoring all three. */
export async function withStubOnPath<T>(path: string, fn: () => T | Promise<T>): Promise<T> {
  const saved = {
    PATH: process.env.PATH,
    CC_STUB_MARKER: process.env.CC_STUB_MARKER,
    PROGRAMA_CLAUDE_HOOKS_DISABLED: process.env.PROGRAMA_CLAUDE_HOOKS_DISABLED,
  };
  process.env.PATH = path;
  process.env.CC_STUB_MARKER = "kept";
  delete process.env.PROGRAMA_CLAUDE_HOOKS_DISABLED;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
