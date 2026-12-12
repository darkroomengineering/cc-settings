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

export function independentReviewEnv(): Record<string, string | undefined> {
  return { ...measurementEnv(), CC_SETTINGS_INDEPENDENT_REVIEW: "1" };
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

interface ProcessIdentity {
  pid: number;
  created?: bigint;
}

export function descendantPids(root: number, snapshot: string): ProcessIdentity[] {
  const childrenOf = new Map<number, ProcessIdentity[]>();
  let rootCreated: bigint | undefined;
  for (const line of snapshot.split("\n")) {
    const fields = line.trim().match(/^(\d+)\s+(\d+)(?:\s+(\d+))?$/);
    if (!fields) continue;
    const [, pidField, ppidField, createdField] = fields;
    const pid = Number(pidField);
    const ppid = Number(ppidField);
    if (!pid || !Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    const created = createdField === undefined ? undefined : BigInt(createdField);
    if (pid === root) rootCreated = created;
    if (!ppid) continue;
    const child = created === undefined ? { pid } : { pid, created };
    const siblings = childrenOf.get(ppid);
    if (siblings) siblings.push(child);
    else childrenOf.set(ppid, [child]);
  }
  const visited = new Map<number, ProcessIdentity>([[root, { pid: root, created: rootCreated }]]);
  for (const { pid, created } of visited.values()) {
    for (const child of childrenOf.get(pid) ?? []) {
      if (visited.has(child.pid)) continue;
      if (created !== undefined && child.created !== undefined && child.created < created) continue;
      visited.set(child.pid, child);
    }
  }
  visited.delete(root);
  return [...visited.values()];
}

function taskkill(rootId: number): boolean {
  try {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const result = Bun.spawnSync(
      [`${systemRoot}\\System32\\taskkill.exe`, "/T", "/F", "/PID", String(rootId)],
      {
        stdout: "ignore",
        stderr: "ignore",
        timeout: TREE_KILL_TIMEOUT_MS,
      },
    );
    return result.exitCode === 0 && !result.signalCode && !result.exitedDueToTimeout;
  } catch {
    return false;
  }
}

const snapshotOptions = {
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
  timeout: WINDOWS_SNAPSHOT_TIMEOUT_MS,
} as const;

function windowsSnapshot(rootId: number, lifetime?: { start: bigint; end: bigint }): string[] {
  return [
    "powershell",
    "-NoProfile",
    "-Command",
    `[long]$rootId = ${rootId}
      $createdById = @{}
      $childrenOf = @{}
      foreach ($entry in (Get-CimInstance Win32_Process)) {
        [long]$processId = $entry.ProcessId
        if ($processId -eq 0 -or -not $entry.CreationDate) { continue }
        ${lifetime ? `if ($entry.CreationDate.ToFileTimeUtc() -lt ${lifetime.start} -or $entry.CreationDate.ToFileTimeUtc() -gt ${lifetime.end}) { continue }` : ""}
        $createdById[$processId] = $entry.CreationDate.ToFileTimeUtc()
        [long]$parentId = $entry.ParentProcessId
        if ($parentId -eq 0) { continue }
        if (-not $childrenOf.ContainsKey($parentId)) {
          $childrenOf[$parentId] = [System.Collections.Generic.List[long]]::new()
        }
        $childrenOf[$parentId].Add($processId)
      }

      $processIds = [System.Collections.Generic.List[long]]::new()
      $visited = [System.Collections.Generic.HashSet[long]]::new()
      $processIds.Add($rootId)
      $null = $visited.Add($rootId)
      for ($i = 0; $i -lt $processIds.Count; $i++) {
        $parentId = $processIds[$i]
        $parentCreated = $createdById[$parentId]
        foreach ($childId in $childrenOf[$parentId]) {
          if ($null -ne $parentCreated -and $createdById[$childId] -lt $parentCreated) { continue }
          if ($visited.Add($childId)) { $processIds.Add($childId) }
        }
      }

      ${lifetime ? "" : "try { taskkill.exe /T /F /PID $rootId } catch {}"}
      for ($i = 1; $i -lt $processIds.Count; $i++) {
        $processId = $processIds[$i]
        $target = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $processId) -ErrorAction SilentlyContinue
        if ($target.CreationDate -and $target.CreationDate.ToFileTimeUtc() -eq $createdById[$processId]) {
          Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
        }
      }`,
  ];
}

function killWindowsProcessTree(rootId: number, running: boolean): void {
  if (!Number.isSafeInteger(rootId) || rootId <= 0) return;
  // A live launcher anchors /T. Once it exits, finding detached helpers needs a snapshot.
  if (running && taskkill(rootId)) return;
  let finished = false;
  try {
    const result = Bun.spawnSync(windowsSnapshot(rootId), snapshotOptions);
    finished = result.exitCode !== null && !result.signalCode;
  } catch {
    // Falls through to the plain tree kill.
  }
  // PowerShell never ran to completion, so the tree kill may not have run.
  if (!finished && !running) taskkill(rootId);
}

interface Launcher {
  pid: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): void;
}

function killRoot(proc: Launcher): void {
  try {
    proc.kill("SIGKILL");
  } catch {
    // The launcher may have already exited.
  }
}

/** Keep the Windows CIM fallback off the provider's response deadline. */
export async function stopTimedOutProvider(
  proc: Launcher,
  finished: Promise<unknown>,
  startedAt: number,
): Promise<void> {
  let recovery: Promise<number> | undefined;
  const running = proc.exitCode === null && proc.signalCode === null;
  if (process.platform === "win32") {
    const valid = Number.isSafeInteger(proc.pid) && proc.pid > 0;
    const stopped = valid && running && taskkill(proc.pid);
    if (running) killRoot(proc);
    if (valid && !stopped) {
      // A delayed snapshot must never kill the root by PID or follow a reused PID.
      // Windows FILETIME counts 100 ns ticks since 1601-01-01 UTC.
      const fileTime = (ms: number) => (BigInt(Math.floor(ms)) + 11_644_473_600_000n) * 10_000n;
      try {
        const lifetime = { start: fileTime(startedAt), end: fileTime(Date.now() + 1) - 1n };
        const child = Bun.spawn(windowsSnapshot(proc.pid, lifetime), snapshotOptions);
        child.unref();
        recovery = child.exited;
      } catch {
        // The launcher was stopped even if PowerShell is unavailable.
      }
    }
  } else {
    if (!running) return;
    killProcessTree(proc);
  }
  await settlesWithin(Promise.all([finished, recovery]), KILL_DRAIN_GRACE_MS);
}

/** Kill `proc` and the processes it started. */
export function killProcessTree(proc: Launcher): void {
  let descendants: ProcessIdentity[] = [];
  try {
    if (process.platform === "win32") {
      killWindowsProcessTree(proc.pid, proc.exitCode === null && proc.signalCode === null);
    } else {
      const snapshot = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], {
        stdout: "pipe",
        stderr: "ignore",
        timeout: TREE_KILL_TIMEOUT_MS,
      });
      descendants = descendantPids(proc.pid, snapshot.stdout.toString());
    }
  } catch {
    // The kill of the root below still runs.
  }
  killRoot(proc);
  for (const { pid } of descendants) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
