// Bounding a spawned CLI by its timeout: kill the process tree, then stop reading
// its pipes. Shared by the two model bridges (src/lib/codex.ts, src/lib/claude-bridge.ts).

/** The environment for a measurement `claude` run (samples, judges, evals).
 *  Programa's `claude` wrapper injects its hooks, MCP server and system prompt into
 *  nested runs; with this var set it execs the real binary unchanged. */
export function measurementEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return { ...base, PROGRAMA_CLAUDE_HOOKS_DISABLED: "1" };
}

// After the timeout kill, how long a caller waits for the process to exit and its
// pipes to drain. A process the CLI started can outlive the kill and hold the pipes
// open, so the reads are cancelled when this runs out.
export const KILL_DRAIN_GRACE_MS = 500;
const TREE_KILL_TIMEOUT_MS = 1500;
// A cold PowerShell start plus a CIM query takes seconds on a busy Windows host.
const WINDOWS_SNAPSHOT_TIMEOUT_MS = 10_000;

/** True when `pending` settles within `ms`, false when the time runs out first.
 *  The timer is cleared either way, so it never holds the caller's event loop. */
export async function settlesWithin(pending: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = () => true;
  try {
    return await Promise.race([
      pending.then(settled, settled),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads a pipe as it arrives, so the text read so far survives cancelling the read. */
export function collectText(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  })();
  return {
    done,
    text: () => text,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

function descendantPids(root: number, snapshot: string): number[] {
  const childrenOf = new Map<number, number[]>();
  for (const line of snapshot.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !ppid) continue;
    childrenOf.set(ppid, [...(childrenOf.get(ppid) ?? []), pid]);
  }
  const visited = new Set([root]);
  for (const pid of visited) {
    for (const child of childrenOf.get(pid) ?? []) visited.add(child);
  }
  visited.delete(root);
  return [...visited];
}

function taskkill(pid: number, ...flags: string[]): void {
  try {
    Bun.spawnSync(["taskkill", ...flags, "/F", "/PID", String(pid)], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: TREE_KILL_TIMEOUT_MS,
    });
  } catch {
    // Still attempt the other PIDs if one kill fails.
  }
}

/** Kill `proc` and the processes it started. */
export function killProcessTree(proc: { pid: number; kill(signal: NodeJS.Signals): void }): void {
  const windows = process.platform === "win32";
  let descendants: number[] = [];
  try {
    // Windows preserves the parent PID after the launcher exits.
    const command = windows
      ? [
          "powershell",
          "-NoProfile",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }",
        ]
      : ["ps", "-A", "-o", "pid=,ppid="];
    const snapshot = Bun.spawnSync(command, {
      stdout: "pipe",
      stderr: "ignore",
      timeout: windows ? WINDOWS_SNAPSHOT_TIMEOUT_MS : TREE_KILL_TIMEOUT_MS,
    });
    descendants = descendantPids(proc.pid, snapshot.stdout.toString());
  } catch {
    // The kill of the root below still runs.
  }
  if (windows) taskkill(proc.pid, "/T");
  try {
    proc.kill("SIGKILL");
  } catch {
    // The launcher may have already exited.
  }
  for (const pid of descendants) {
    if (windows) {
      taskkill(pid);
      continue;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
