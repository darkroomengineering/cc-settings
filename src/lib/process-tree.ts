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

function killWindowsDescendants(descendants: ProcessIdentity[]): void {
  const pairs = descendants.flatMap(({ pid, created }) =>
    created === undefined ? [] : [`${pid}:${created}`],
  );
  if (pairs.length === 0) return;

  try {
    Bun.spawnSync(
      [
        "powershell",
        "-NoProfile",
        "-Command",
        `while ($null -ne ($pair = [Console]::ReadLine())) {
          $processId, $created = $pair -split ':'
          $target = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $processId) -ErrorAction SilentlyContinue
          if ($target.CreationDate -and $target.CreationDate.ToFileTimeUtc() -eq [long]$created) {
            Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
          }
        }`,
      ],
      {
        stdin: Buffer.from(pairs.join("\n")),
        stdout: "ignore",
        stderr: "ignore",
        timeout: WINDOWS_SNAPSHOT_TIMEOUT_MS,
      },
    );
  } catch {
    // Cleanup is best effort.
  }
}

/** Kill `proc` and the processes it started. */
export function killProcessTree(proc: { pid: number; kill(signal: NodeJS.Signals): void }): void {
  const windows = process.platform === "win32";
  let descendants: ProcessIdentity[] = [];
  try {
    // Windows preserves the parent PID after the launcher exits.
    const command = windows
      ? [
          "powershell",
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process | ForEach-Object {
            if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc() }
          }`,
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
  if (windows) {
    try {
      Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)], {
        stdout: "ignore",
        stderr: "ignore",
        timeout: TREE_KILL_TIMEOUT_MS,
      });
    } catch {
      // The verified descendant kill below still runs.
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // The launcher may have already exited.
  }
  if (windows) {
    killWindowsDescendants(descendants);
    return;
  }
  for (const { pid } of descendants) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
