#!/usr/bin/env bun
// Browser Close: Stop hook declared in the frontmatter of agents/browser.md and
// agents/tester.md. Claude Code runs it as SubagentStop when either agent
// finishes, while the agent's chrome-devtools server is still up. Right after it,
// Claude Code stops that server with SIGINT, and Puppeteer's SIGINT handler SIGKILLs Chrome, so Chrome
// never commits its pending cookie writes or records a clean exit. This hook asks
// that Chrome to quit first (SIGTERM, which Chrome on macOS and Linux treats as a
// normal quit) and waits for it to exit.
//
// Fail-open, unlike browser-guard: a Stop hook that blocks keeps the agent
// running, so every path exits 0 and the wait is bounded. It never escalates to
// SIGKILL; if Chrome is still running, the server shutdown kills it as before.
//
// It signals only a Chrome that holds the browser profile and whose parent, the
// chrome-devtools server, is the only chrome-devtools server under this hook's
// Claude Code process. Another session's browser run and the sign-in helper's
// window are left alone. When this session runs two chrome-devtools servers (two
// browser runs, or a browser and a tester run), the hook cannot tell whose Chrome
// it is and does nothing.
//
// Windows: Claude Code closes the server's stdin instead of signalling it, and
// chrome-devtools-mcp then closes Chrome over CDP, so the hook does nothing there.
//
// The tester's Chrome runs --isolated on a temporary profile, never the one this
// hook checks, so the tester passes --tabs-only and the hook deletes only its tab
// records. Without the flag, a tester whose server had already exited would see a
// concurrent browser run's server as the only one and quit that run's Chrome.
//
// On every platform it first deletes the run's browsee tab records
// (browser-guard.ts), which the guard writes on the browsee fallback.

import { realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { processIO } from "../lib/hook-runtime.ts";
import { type LockState, pidAlive, profileDir, profileLock } from "../scripts/browser-signin.ts";
import { runTabsDir } from "./browser-guard.ts";

export const WAIT_MS = 8_000;

export interface ProcInfo {
  ppid: number;
  comm: string;
}
/** A snapshot of the process table, keyed by pid. */
export type ProcTable = ReadonlyMap<number, ProcInfo>;

export type CloseDecision = { action: "close"; pid: number } | { action: "skip"; reason: string };

/** Processes between Claude Code and this script: the hook shell and bun. */
const LAUNCHERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "bun"]);
const MAX_DEPTH = 8;
// chrome-devtools-mcp sets its process title to chrome-devtools-mcp; Linux cuts
// a process name to 15 characters, which leaves this prefix.
const SERVER_COMM_PREFIX = "chrome-devtools";

/** This hook's Claude Code process: the first ancestor of `start` (itself
 *  included) that is not a shell or bun. */
export function hookOwner(start: number, procs: ProcTable): number | undefined {
  let pid = start;
  for (let depth = 0; depth < MAX_DEPTH && pid > 1; depth++) {
    const info = procs.get(pid);
    if (!info) return undefined;
    if (!LAUNCHERS.has(basename(info.comm))) return pid;
    pid = info.ppid;
  }
  return undefined;
}

export function decide(
  lock: LockState,
  owner: number | undefined,
  procs: ProcTable,
): CloseDecision {
  if (lock.state !== "in-use" || lock.pid === undefined) {
    return { action: "skip", reason: "no live Chrome holds the profile" };
  }
  if (owner === undefined) {
    return { action: "skip", reason: "this hook's Claude Code process was not found" };
  }
  const chrome = procs.get(lock.pid);
  const server = chrome && procs.get(chrome.ppid);
  if (!chrome || !server) {
    return { action: "skip", reason: `the parents of Chrome pid ${lock.pid} were not found` };
  }
  // A stale lock can name a reused pid: signal it only when it looks like Chrome
  // and its parent is a chrome-devtools server.
  if (
    !basename(server.comm).startsWith(SERVER_COMM_PREFIX) ||
    !/chrom/i.test(basename(chrome.comm)) ||
    basename(chrome.comm).startsWith(SERVER_COMM_PREFIX)
  ) {
    return { action: "skip", reason: `pid ${lock.pid} is not a chrome-devtools server's Chrome` };
  }
  if (server.ppid !== owner) {
    return {
      action: "skip",
      reason: `Chrome pid ${lock.pid} belongs to another session or the sign-in window`,
    };
  }
  const servers = [...procs.values()].filter(
    (p) => p.ppid === owner && basename(p.comm).startsWith(SERVER_COMM_PREFIX),
  ).length;
  if (servers !== 1) {
    return {
      action: "skip",
      reason: `this session runs ${servers} chrome-devtools servers, so Chrome pid ${lock.pid} may be another run's`,
    };
  }
  return { action: "close", pid: lock.pid };
}

/** Resolves true once `pid` is gone, false when `timeoutMs` passes first. */
export async function waitForExit(
  pid: number,
  timeoutMs: number,
  isAlive: (pid: number) => boolean = pidAlive,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
  stepMs = 100,
): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += stepMs) {
    if (!isAlive(pid)) return true;
    await sleep(stepMs);
  }
  return !isAlive(pid);
}

/** Delete the tab records of the run this SubagentStop payload ends. Other runs keep theirs. */
export function forgetTabs(base: string, payload: Record<string, unknown>): void {
  const dir = runTabsDir(base, payload);
  if (dir) rmSync(dir, { recursive: true, force: true });
}

/** Parses `ps -A -o pid=,ppid=,comm=`; comm may contain spaces ("Google Chrome"). */
export function parsePs(output: string): ProcTable {
  const procs = new Map<number, ProcInfo>();
  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (match) procs.set(Number(match[1]), { ppid: Number(match[2]), comm: match[3] ?? "" });
  }
  return procs;
}

async function main(): Promise<void> {
  try {
    forgetTabs(realpathSync(tmpdir()), await processIO.hookInput<Record<string, unknown>>());
  } catch {
    // The records are keyed on this run, so a leftover one grants nothing later.
  }
  if (process.platform === "win32" || process.argv.includes("--tabs-only")) return;
  const lock = profileLock(profileDir());
  if (lock.state !== "in-use") return;
  const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,comm="]);
  if (ps.exitCode !== 0) return;
  const procs = parsePs(ps.stdout.toString());
  const decision = decide(lock, hookOwner(process.pid, procs), procs);
  if (decision.action === "skip") return;
  process.kill(decision.pid, "SIGTERM");
  await waitForExit(decision.pid, WAIT_MS);
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    // Fail-open: the server shutdown still ends Chrome.
  }
  process.exit(0);
}
