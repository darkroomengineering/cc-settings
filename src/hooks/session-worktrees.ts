#!/usr/bin/env bun
import { appendFile, lstat, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { pruneStaleFiles } from "../lib/artifact-store.ts";
import {
  type HookIO,
  isPlainObject,
  processIO,
  runHook,
  withStateLock,
} from "../lib/hook-runtime.ts";
import { claudePath, sha256, whichCommand } from "../lib/platform.ts";

const TOGGLE = "CC_SESSION_WORKTREE_CLEANUP_ENABLED";

const RECORD_LOCK = "worktree-ledgers";

type Cleanup = { kind: "recording" | "claimed" | "deferred"; file: string } | { kind: "complete" };

async function ifPresent<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

function log(error: unknown): void {
  console.error(`[session-worktrees] ${error instanceof Error ? error.message : String(error)}`);
}

export async function sweepStaleWorktreeTmp(dir: string, maxAgeDays: number): Promise<void> {
  const pattern =
    /^(?:session-worktrees-[0-9a-f]+\.jsonl(?:\.claimed)?|worktree-cleanup-([0-9a-f]+)\.lock\.sqlite(?:-journal|-wal|-shm)?)$/;
  const stale = (await pruneStaleFiles(dir, pattern, maxAgeDays)).map((file) => ({
    file,
    lockHash: pattern.exec(basename(file))?.[1],
  }));
  await Promise.all(
    stale.filter(({ lockHash }) => !lockHash).map(({ file }) => unlink(file).catch(() => {})),
  );
  await Promise.all(
    stale.map(async ({ file, lockHash }) => {
      if (!lockHash) return;
      const ledger = join(dir, `session-worktrees-${lockHash}.jsonl`);
      try {
        if (await ifPresent(() => lstat(ledger))) return;
        if (await ifPresent(() => lstat(`${ledger}.claimed`))) return;
        await unlink(file);
      } catch {}
    }),
  );
}

export function cleanArgs(paths: string[]): string[] {
  return [
    "storage",
    "clean",
    ...paths.flatMap((path) => ["--path", path]),
    "--now",
    "--include-external",
    "--json",
  ];
}

export function findPrograma(): string | null {
  return (
    whichCommand("programa") ??
    Bun.which(join(process.env.HOME ?? homedir(), ".local", "bin", "programa")) ??
    Bun.which("/Applications/Programa.app/Contents/Resources/bin/programa")
  );
}

export async function linkedWorktree(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null;
  const proc = Bun.spawn(
    [
      "git",
      "-C",
      path,
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
      "--show-toplevel",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 2_000, killSignal: "SIGKILL" },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exit !== 0) {
    if (proc.signalCode) throw new Error(`Git worktree lookup interrupted (${proc.signalCode})`);
    if (stderr.trim()) log(stderr.trim());
    return null;
  }
  const [gitDir, commonDir, root] = stdout.trim().split("\n");
  if (!gitDir || !commonDir || !root || !isAbsolute(root)) return null;
  const [git, common, canonicalRoot] = await Promise.all([
    realpath(gitDir),
    realpath(commonDir),
    realpath(root),
  ]);
  return git !== common ? canonicalRoot : null;
}

async function record(file: string, path: unknown): Promise<void> {
  if (typeof path !== "string") return;
  const root = await linkedWorktree(path);
  if (!root) return;
  await withStateLock(
    RECORD_LOCK,
    () => appendFile(file, `${JSON.stringify(root)}\n`),
    claudePath("tmp"),
  );
}

async function recordedPaths(file: string): Promise<{ paths: string[]; failed: boolean }> {
  const text = await readFile(file, "utf8");
  const paths = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const path: unknown = JSON.parse(line);
      if (typeof path === "string" && isAbsolute(path)) paths.add(path);
    } catch (error) {
      log(error);
    }
  }
  let failed = false;
  const roots = await Promise.all(
    [...paths].map(async (path) => {
      const root = await ifPresent(() => linkedWorktree(path)).catch((error) => {
        log(error);
        failed = true;
        return null;
      });
      // Revalidate roots so a main checkout never becomes a cleanup scope.
      return root === path ? root : null;
    }),
  );
  return { paths: roots.filter((root) => root !== null), failed };
}

async function cleanupCwd(paths: string[]): Promise<string> {
  for (const candidate of [claudePath("tmp"), tmpdir(), homedir()]) {
    const dir = await realpath(candidate).catch(() => null);
    if (!dir) continue;
    const insideTarget = paths.some((path) => {
      const fromRoot = relative(path, dir);
      return (
        fromRoot === "" ||
        (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`))
      );
    });
    if (!insideTarget) return dir;
  }
  throw new Error("No working directory outside the cleanup paths");
}

async function clean(paths: string[]): Promise<"handled" | "retry"> {
  if (paths.length === 0) return "handled";
  const programa = findPrograma();
  if (!programa) return "retry";
  const cwd = await cleanupCwd(paths);
  // Programa checks every process, including this hook, for a cwd inside a target.
  process.chdir(cwd);
  const proc = Bun.spawn([programa, ...cleanArgs(paths)], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exit !== 0) {
    log(`Programa cleanup skipped (exit ${exit}): ${stderr.trim()}`);
    return "retry";
  }
  // The scoped-clean contract does not specify JSON fields; verify removal on disk.
  JSON.parse(stdout);
  let removed = 0;
  for (const path of paths) {
    if (!(await ifPresent(() => stat(path)))) removed++;
  }
  if (removed > 0) {
    console.log(`Removed ${removed} merged worktree${removed === 1 ? "" : "s"}`);
  }
  return "handled";
}

async function transitionCleanup(state: Cleanup, discard: boolean): Promise<Cleanup> {
  if (state.kind === "complete") return state;
  if (discard) {
    await ifPresent(() => unlink(state.file));
    return { kind: "complete" };
  }
  if (state.kind === "recording") {
    const claimed = `${state.file}.claimed`;
    const found = await ifPresent(async () => {
      await rename(state.file, claimed);
      return true;
    });
    return found ? { kind: "claimed", file: claimed } : { kind: "complete" };
  }
  const { paths, failed } = await recordedPaths(state.file);
  // Keep the ledger when a lookup failed so the next SessionEnd retries that path.
  if ((await clean(paths)) === "retry" || failed) {
    return { kind: "deferred", file: state.file };
  }
  await unlink(state.file);
  return { kind: "complete" };
}

async function finish(session: string, file: string, discard: boolean): Promise<void> {
  const dir = claudePath("tmp");
  const claimed = `${file}.claimed`;
  if (!(await ifPresent(() => stat(claimed))) && !(await ifPresent(() => stat(file)))) return;
  await withStateLock(
    `worktree-cleanup-${session}`,
    async () => {
      if (await ifPresent(() => stat(claimed))) {
        const recovered = await transitionCleanup({ kind: "claimed", file: claimed }, discard);
        if (recovered.kind === "deferred") return;
      }
      const state = await withStateLock(
        RECORD_LOCK,
        () => transitionCleanup({ kind: "recording", file }, discard),
        dir,
      );
      await transitionCleanup(state, discard);
    },
    dir,
  );
}

export async function main(io: HookIO = processIO): Promise<void> {
  const input = await io.hookInput<{
    session_id: unknown;
    hook_event_name: unknown;
    tool_name: unknown;
    tool_response: unknown;
  }>();
  if (typeof input.session_id !== "string" || !input.session_id) return;
  const session = sha256(input.session_id);
  const file = claudePath("tmp", `session-worktrees-${session}.jsonl`);
  const ending = input.hook_event_name === "SessionEnd";
  try {
    const enabled = process.env[TOGGLE];
    const disabled = enabled !== undefined && enabled !== "true" && enabled !== "1";
    if (ending) await finish(session, file, disabled);
    if (disabled) return;
    if (
      input.hook_event_name === "PostToolUse" &&
      typeof input.tool_name === "string" &&
      ["Agent", "Task", "EnterWorktree"].includes(input.tool_name) &&
      isPlainObject(input.tool_response)
    ) {
      await record(file, input.tool_response.worktreePath);
    }
  } catch (error) {
    log(error);
  }
}

if (import.meta.main) await runHook(main);
