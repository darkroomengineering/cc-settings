import { join } from "node:path";
import type { SyncTarget } from "../schemas/sync-targets.ts";

export async function readSyncTargets(cwd: string): Promise<SyncTarget[]> {
  try {
    const file = Bun.file(join(cwd, ".claude", "sync-targets.json"));
    const data: unknown = await file.json();
    const { SyncTargetsSchema } = await import("../schemas/sync-targets.ts");
    const parsed = SyncTargetsSchema.safeParse(data);
    return parsed.success ? parsed.data.targets : [];
  } catch {
    return [];
  }
}

export function matchingPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  const globs = patterns.map((pattern) => new Bun.Glob(pattern.replace(/^(?:\.\/)+/, "")));
  return paths.filter((path) => globs.some((glob) => glob.match(path)));
}

export function missedTargets(
  stagedPaths: readonly string[],
  targets: readonly SyncTarget[],
): SyncTarget[] {
  return targets.filter(
    ({ sources, target }) =>
      matchingPaths(stagedPaths, sources).length > 0 &&
      matchingPaths(stagedPaths, target).length === 0,
  );
}
