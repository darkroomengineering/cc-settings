// `/cc update` leaves this marker when an update changed files that a running
// session reads only at launch, then asks the user to run `/restart`. The
// SessionStart hook of the resumed session consumes it and tells Claude to
// carry on from the handoff, so the user only has to say "continue".
//
// A marker is honored once, only in the project directory that wrote it, and
// only for MAX_AGE_MS: a forgotten marker must not hijack a later, unrelated
// resume.

import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { withStateLock, writeState } from "./hook-runtime.ts";
import { CLAUDE_DIR } from "./platform.ts";

export const UPDATE_RESUME_FILE = "update-resume.json";
const MAX_AGE_MS = 2 * 60 * 60 * 1000;

const Marker = z.object({
  id: z.uuid().optional(),
  cwd: z.string(),
  version: z.string(),
  handoff: z.string().optional(),
  restartFor: z.array(z.string()).default([]),
  at: z.number(),
});

export async function publishUpdateResume(tmpDir: string, value: unknown): Promise<void> {
  const marker = Marker.parse(value);
  await withStateLock(
    UPDATE_RESUME_FILE,
    () => writeState(UPDATE_RESUME_FILE, { ...marker, id: randomUUID() }, tmpDir),
    tmpDir,
  );
}

/** Lines for the resumed session, or [] when no marker applies. Deletes a
 *  marker it has read, whether or not it applied, unless it belongs to another
 *  project and is still fresh. */
export async function consumeUpdateResume(
  tmpDir: string,
  projectDir: string,
  now?: number,
): Promise<string[]> {
  const m = await withStateLock(
    UPDATE_RESUME_FILE,
    async () => {
      const path = join(tmpDir, UPDATE_RESUME_FILE);
      const raw = await readFile(path, "utf8");
      const parsed = Marker.safeParse(safeJson(raw));
      const age = parsed.success ? (now ?? Date.now()) - parsed.data.at : Infinity;
      const fresh = parsed.success && age >= 0 && age < MAX_AGE_MS;
      if (fresh && parsed.data.cwd !== projectDir) return null;
      await unlink(path);
      return fresh ? parsed.data : null;
    },
    tmpDir,
  ).catch(() => null);
  if (!m) return [];

  const out = [
    "",
    `[update] cc-settings v${m.version} was installed and this session restarted to load it.`,
  ];
  if (m.restartFor.length > 0) out.push(`[update] Reloaded: ${m.restartFor.join(", ")}`);
  if (m.handoff) out.push(`[update] Handoff written before the restart: ${m.handoff}`);
  out.push(
    "[update] Read the handoff, then continue the task you were on when the user ran /cc update. On the user's next message, say in one line what you are resuming.",
  );
  return out;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

if (import.meta.main) {
  await publishUpdateResume(join(CLAUDE_DIR, "tmp"), JSON.parse(await Bun.stdin.text()));
}
