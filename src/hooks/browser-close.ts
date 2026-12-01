#!/usr/bin/env bun
// Browser Close: Stop hook declared in agents/browser.md frontmatter. Claude Code
// runs it as SubagentStop when the browser agent finishes, while the agent's
// chrome-devtools server is still up. Right after it, Claude Code stops that
// server with SIGINT, and Puppeteer's SIGINT handler SIGKILLs Chrome, so Chrome
// never commits its pending cookie writes or records a clean exit. This hook asks
// that Chrome to quit first (SIGTERM, which Chrome on macOS and Linux treats as a
// normal quit) and waits for it to exit.
//
// Fail-open, unlike browser-guard: a Stop hook that blocks keeps the agent
// running, so every path exits 0 and the wait is bounded. It never escalates to
// SIGKILL; if Chrome is still running, the server shutdown kills it as before.
//
// It signals only a Chrome that holds the browser profile and whose parent, the
// chrome-devtools server, is a child of this hook's Claude Code process. Another
// session's browser run and the sign-in helper's window are left alone.
//
// Windows: Claude Code closes the server's stdin instead of signalling it, and
// chrome-devtools-mcp then closes Chrome over CDP, so the hook does nothing there.

import { basename } from "node:path";
import { type LockState, pidAlive, profileDir, profileLock } from "../scripts/browser-signin.ts";

export const WAIT_MS = 8_000;

export interface ProcInfo {
  ppid: number;
  comm: string;
}
export type Ps = (pid: number) => ProcInfo | undefined;

export type CloseDecision = { action: "close"; pid: number } | { action: "skip"; reason: string };

/** Processes between Claude Code and this script: the hook shell and bun. */
const LAUNCHERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "bun"]);
const MAX_DEPTH = 8;

/** This hook's Claude Code process: the first ancestor of `start` (itself
 *  included) that is not a shell or bun. */
export function hookOwner(start: number, ps: Ps): number | undefined {
  let pid = start;
  for (let depth = 0; depth < MAX_DEPTH && pid > 1; depth++) {
    const info = ps(pid);
    if (!info) return undefined;
    if (!LAUNCHERS.has(basename(info.comm))) return pid;
    pid = info.ppid;
  }
  return undefined;
}

export function decide(lock: LockState, owner: number | undefined, ps: Ps): CloseDecision {
  if (lock.state !== "in-use" || lock.pid === undefined) {
    return { action: "skip", reason: "no live Chrome holds the profile" };
  }
  if (owner === undefined) {
    return { action: "skip", reason: "this hook's Claude Code process was not found" };
  }
  const chrome = ps(lock.pid);
  const server = chrome && ps(chrome.ppid);
  if (!chrome || !server) {
    return { action: "skip", reason: `the parents of Chrome pid ${lock.pid} were not found` };
  }
  if (server.ppid !== owner) {
    return {
      action: "skip",
      reason: `Chrome pid ${lock.pid} belongs to another session or the sign-in window`,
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

function psInfo(pid: number): ProcInfo | undefined {
  const result = Bun.spawnSync(["ps", "-o", "ppid=,comm=", "-p", String(pid)]);
  if (result.exitCode !== 0) return undefined;
  const match = result.stdout
    .toString()
    .trim()
    .match(/^(\d+)\s+(.+)$/);
  return match ? { ppid: Number(match[1]), comm: match[2] ?? "" } : undefined;
}

async function main(): Promise<void> {
  if (process.platform === "win32") return;
  const decision = decide(profileLock(profileDir()), hookOwner(process.pid, psInfo), psInfo);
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
