#!/usr/bin/env bun

import { homedir } from "node:os";
import { join } from "node:path";
import {
  installedHookPaths,
  parseHookObject,
  spawnInstalledHook,
} from "../lib/installed-hook-runner.ts";

try {
  const [script, ...args] = process.argv.slice(2);
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const paths = installedHookPaths(
    "codex-hook.ts",
    join(codexHome, "plugins", "data", "darkroom-cc-settings"),
    process.env.PLUGIN_ROOT ?? process.env.CLAUDE_PLUGIN_ROOT,
  );
  if (!script) throw new Error("missing relative script target");
  const raw = await Bun.stdin.text();
  const child = spawnInstalledHook(paths, script, args, raw, parseHookObject(raw), {
    stdout: "inherit",
  });
  process.exit(await child.exited);
} catch (cause) {
  console.error(`[codex-hook] ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exit(2);
}
