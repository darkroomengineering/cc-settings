import { readlinkSync } from "node:fs";
import { getPriority, setPriority } from "node:os";
import { basename } from "node:path";
import { parseShellCommand, scanShell, splitPipes } from "../lib/hook-command.ts";
import { readToolInput } from "../lib/hook-runtime.ts";

const NICE = 10;
const POLL_MS = 2000;
const DEFAULT_WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 3600;
const VERSIONED_CLAUDE = /(?:^|\/)claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;
const STANDALONE = new Set(["vitest", "jest", "tsc", "xcodebuild", "gradle", "gradlew"]);

function isHeavyInvocation(executable: string, args: readonly string[]): boolean {
  const [first, second] = args;
  const word = basename(executable);
  if (STANDALONE.has(word)) return first !== "--help" && first !== "--version";
  switch (word) {
    case "next":
    case "vite":
    case "swift":
      return first === "build";
    case "playwright":
      return first === "test";
    case "cargo":
      return first === "build" || first === "test";
    case "bun":
      if (first === "test" || first === "check") return true;
      if (first === "run") return second === "build" || second === "test" || second === "typecheck";
      break;
  }
  const launcherArgs = word === "bun" && first === "x" ? args.slice(1) : args;
  if (word === "bun" || word === "bunx" || word === "npx" || word === "node") {
    const [entry, ...entryArgs] =
      launcherArgs[0] === "--bun" ? launcherArgs.slice(1) : launcherArgs;
    if (entry && !entry.startsWith("-")) {
      const script = /(?:^|\/)playwright(?:-core)?\/cli\.js$/.test(entry)
        ? "playwright"
        : entry.replace(/\.[cm]?js$/, "");
      const name = basename(script);
      if (name !== "bun" && name !== "bunx" && name !== "npx" && name !== "node") {
        return isHeavyInvocation(script, entryArgs);
      }
    }
  }
  return false;
}

export function isHeavyCommand(command: string): boolean {
  return scanShell(command).segments.some((segment) =>
    splitPipes(segment.clean).some((stage) => {
      const { word, args } = parseShellCommand(stage);
      return isHeavyInvocation(word, args);
    }),
  );
}

function ps(fields: string): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("User ID unavailable");
  const result = Bun.spawnSync(["/bin/ps", "-ww", "-U", String(uid), "-o", fields], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 1000,
  });
  if (!result.success) throw new Error("Process list unavailable");
  return result.stdout.toString();
}

export function raiseClaudePriority(
  snapshot: string,
  parentPid: number,
  get = getPriority,
  set: (pid: number, nice: number) => void = setPriority,
): void {
  const parents = new Map<number, { ppid: number; executable: string }>();
  for (const line of snapshot.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (row) parents.set(Number(row[1]), { ppid: Number(row[2]), executable: row[3] ?? "" });
  }
  for (let pid = parentPid; pid > 1; ) {
    const parent = parents.get(pid);
    if (!parent) return;
    const name = basename(parent.executable);
    // Linux comm can be the versioned native binary's basename.
    const executable =
      process.platform === "linux" && /^\d+\.\d+\.\d+/.test(name)
        ? readlinkSync(`/proc/${pid}/exe`)
        : parent.executable;
    if (name === "claude" || VERSIONED_CLAUDE.test(executable)) {
      if (get(pid) < NICE) set(pid, NICE);
      return;
    }
    pid = parent.ppid;
  }
}

export function countHeavyProcesses(snapshot: string): number {
  const parents = new Map<number, number>();
  const heavy = new Set<number>();
  for (const line of snapshot.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const [, pid, ppid, stat, command] = row;
    parents.set(Number(pid), Number(ppid));
    if (stat?.startsWith("Z") || !command) continue;
    const [word = "", ...args] = command.trim().split(/\s+/);
    if (
      isHeavyInvocation(word, args) ||
      basename(word) === "swift-build" ||
      (basename(word) === "java" &&
        args.some((arg) =>
          /^org\.gradle\.(?:wrapper\.GradleWrapperMain|launcher\.GradleMain)$/.test(arg),
        ))
    ) {
      heavy.add(Number(pid));
    }
  }
  let count = 0;
  for (const pid of heavy) {
    // A Bun script and the test runner it launches occupy one slot.
    let ancestor = parents.get(pid);
    while (ancestor && !heavy.has(ancestor)) ancestor = parents.get(ancestor);
    if (!ancestor) count++;
  }
  return count;
}

interface WaitClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export async function waitForBuildSlot(
  cap: number,
  timeoutMs: number,
  listProcesses: () => string,
  clock: WaitClock,
): Promise<void> {
  const deadline = clock.now() + timeoutMs;
  // SHORTCUT: admit commands based on live snapshots without reserving slots.
  // ceiling: simultaneous hooks can both see a free slot and start together.
  // upgrade: revisit admission if concurrent starts routinely exceed the cap.
  try {
    while (clock.now() < deadline && countHeavyProcesses(listProcesses()) >= cap) {
      const remaining = deadline - clock.now();
      if (remaining <= 0) return;
      await clock.sleep(Math.min(POLL_MS, remaining));
    }
  } catch {
    // A failed process scan releases the command immediately.
  }
}

function integer(value: string | undefined, fallback: number, minimum: number): number {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

export async function runAgentPriority(
  action: string | undefined,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  prioritize = () => raiseClaudePriority(ps("pid=,ppid=,comm="), process.ppid),
  capBuilds = async () => {
    const { command } = await readToolInput<{ command: unknown }>();
    if (typeof command !== "string" || !isHeavyCommand(command)) return;
    const cap = integer(env.CC_AGENT_BUILD_CAP, 2, 1);
    const seconds = Math.min(
      integer(env.CC_AGENT_BUILD_TIMEOUT_SECONDS, DEFAULT_WAIT_SECONDS, 0),
      MAX_WAIT_SECONDS,
    );
    await waitForBuildSlot(cap, seconds * 1000, () => ps("pid=,ppid=,stat=,args="), {
      now: () => performance.now(),
      sleep: Bun.sleep,
    });
  },
): Promise<void> {
  if (env.CC_AGENT_PRIORITY === "normal" || (platform !== "darwin" && platform !== "linux")) return;
  try {
    if (action === "priority") prioritize();
    if (action === "cap") await capBuilds();
  } catch {
    // Priority and admission are advisory and must never affect hook decisions.
  }
}

if (import.meta.main) await runAgentPriority(process.argv[2], process.env);
