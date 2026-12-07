#!/usr/bin/env bun
// PostToolUse Write|Edit hook — auto-format, console.log warning, SwiftLint, review reminder.
// Port of scripts/post-edit.sh.
//
// tool_input.file_path comes via the stdin JSON payload. Never fails the hook: all side effects
// are best-effort.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { resolveEngine } from "../lib/code-intel-engine.ts";
import { type HookIO, processIO } from "../lib/hook-runtime.ts";
import { hasCommand } from "../lib/platform.ts";

const BIOMABLE = new Set([".ts", ".tsx", ".js", ".jsx", ".json", ".css"]);
const JSTS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const COMPONENT = new Set([".tsx", ".jsx"]);

// Biome with no config formats with its defaults (tabs, double quotes), which
// rewrites every file in a repo that formats with something else (oxfmt,
// Prettier). Only format when the file's repo opts into Biome.
export function usesBiome(filePath: string): boolean {
  return configDir(filePath, ["biome.json", "biome.jsonc"]) !== null;
}

/** Nearest directory at or above the file that holds one of `names`, searched up to the repo root. */
export function configDir(filePath: string, names: string[]): string | null {
  let dir = dirname(resolve(filePath));
  while (true) {
    if (names.some((name) => existsSync(join(dir, name)))) return dir;
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const SWIFTLINT_DEFAULT_CONFIG = join(import.meta.dir, "..", "lib", "swiftlint-default.yml");
const SWIFTLINT_TIMEOUT_MS = 10_000;
const SWIFTLINT_MAX_LINES = 20;

// A project's own .swiftlint.yml wins, and SwiftLint runs from its directory so
// the `baseline` and `excluded` paths in it resolve. A repo with no config gets
// the shipped size and force-unwrap limits. SwiftLint lints a file named on the
// command line even when the config excludes it, unless told `--force-exclude`.
async function swiftlint(filePath: string): Promise<string> {
  const file = resolve(filePath);
  const root = configDir(file, [".swiftlint.yml"]);
  const config = root ? [] : ["--config", SWIFTLINT_DEFAULT_CONFIG];
  const proc = Bun.spawn(["swiftlint", "lint", "--quiet", "--force-exclude", ...config, file], {
    cwd: root ?? dirname(file),
    stdout: "pipe",
    stderr: "ignore",
    timeout: SWIFTLINT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length <= SWIFTLINT_MAX_LINES) return lines.join("\n");
  return `${lines.slice(0, SWIFTLINT_MAX_LINES).join("\n")}\n...${lines.length - SWIFTLINT_MAX_LINES} more`;
}

export async function main(io: HookIO = processIO): Promise<void> {
  const { file_path: filePath = "" } = await io.toolInput<{ file_path: string }>();
  if (!filePath) return;

  const ext = extname(filePath).toLowerCase();

  // 1. Auto-format with biome.
  if (BIOMABLE.has(ext) && usesBiome(filePath)) {
    if (hasCommand("biome")) {
      const proc = Bun.spawn(["biome", "check", "--write", filePath], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await proc.exited;
    }
  }

  // 2. console.log warning for JS/TS files.
  if (JSTS.has(ext) && existsSync(filePath)) {
    try {
      const text = readFileSync(filePath, "utf8");
      const hits: Array<{ line: number; content: string }> = [];
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (/console\.log/.test(line)) {
          hits.push({ line: i + 1, content: line.replace(/^\s+/, "") });
        }
      }
      if (hits.length > 0) {
        process.stderr.write("\n");
        process.stderr.write(`[Hook] console.log found in ${filePath}\n`);
        for (const h of hits) process.stderr.write(`  Line ${h.line}: ${h.content}\n`);
        process.stderr.write("[Hook] Remove before committing\n\n");
      }
    } catch {
      // File disappeared between Edit and read — ignore.
    }
  }

  // 3. Notify the code-intel engine's daemon that this file changed, so indexes
  //    stay fresh without manual warm runs. Only a daemon-backed engine (e.g.
  //    llm-tldr) has a daemon to notify; native-ts has none, so this is skipped.
  //    Fire-and-forget; the daemon may not be running (no daemon = no-op exit).
  const { engine } = await resolveEngine();
  const daemonVerb = engine.cli.verbMap.daemon;
  if (engine.cli.supportsDaemon && daemonVerb && hasCommand(engine.cli.command)) {
    const proc = Bun.spawn([engine.cli.command, daemonVerb, "notify", filePath, "--project", "."], {
      stdout: "ignore",
      stderr: "ignore",
    });
    proc.unref?.();
    void proc.exited.catch(() => {});
  }

  // 4. SwiftLint violations for the edited Swift file.
  if (ext === ".swift" && existsSync(filePath) && hasCommand("swiftlint")) {
    try {
      const violations = await swiftlint(filePath);
      if (violations) io.context("PostToolUse", `[swiftlint]\n${violations}`);
    } catch {
      // SwiftLint failed to start: skip.
    }
  }

  // 5. Auto-review + Visual QA reminder for component files.
  // Plain console.log stdout on a PostToolUse hook never reaches the model
  // (verified against Claude Code 2.1.220 by a headless marker probe,
  // replicated twice — see docs/hooks-reference.md "Sync vs Async Behavior").
  // Emitted via the hookSpecificOutput.additionalContext envelope instead.
  if (COMPONENT.has(ext)) {
    const banner = `[review] ${basename(filePath)} edited: check a11y labels, alt text, 44px targets, transform/opacity-only animation.`;
    io.context("PostToolUse", banner);
  }
}

if (import.meta.main) await main();
