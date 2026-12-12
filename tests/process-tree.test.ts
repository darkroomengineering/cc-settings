import { expect, mock, spyOn, test } from "bun:test";
import { descendantPids, killProcessTree, stopTimedOutProvider } from "../src/lib/process-tree.ts";

test("finds descendants and preserves their exact creation times", () => {
  const snapshot = [
    "103 101 134100000000000003",
    "100 0 134100000000000000",
    "101 100 134100000000000001",
    "102 100 134100000000000002",
    "201 200 134100000000000004",
  ].join("\r\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000001n },
    { pid: 102, created: 134100000000000002n },
    { pid: 103, created: 134100000000000003n },
  ]);
});

test("excludes a child older than its parent and the child's entire subtree", () => {
  const snapshot = [
    "100 0 134100000000000000",
    "101 100 134100000000000002",
    "102 101 134100000000000001",
    "103 102 134100000000000003",
    "104 101 134100000000000002",
    "105 100 134099999999999999",
  ].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000002n },
    { pid: 104, created: 134100000000000002n },
  ]);
});

test("finds Unix descendants without creation times or a root row", () => {
  expect(descendantPids(100, " 102\t101\n 101  100\n 201 200\n")).toEqual([
    { pid: 101 },
    { pid: 102 },
  ]);
});

test("finds Windows descendants when the launcher has exited", () => {
  const snapshot = ["101 100 134100000000000001", "102 101 134100000000000002"].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000001n },
    { pid: 102, created: 134100000000000002n },
  ]);
});

test("excludes the root even when a descendant points back to it", () => {
  expect(descendantPids(100, "100 101\n101 100")).toEqual([{ pid: 101 }]);
});

test("ignores malformed snapshot lines", () => {
  const snapshot = [
    "",
    "not-a-pid 100",
    "101 not-a-parent",
    "102",
    "103 100 not-a-time",
    "104 100 134100000000000000 extra",
    "105 100",
  ].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([{ pid: 105 }]);
});

test.each([0, 1])(
  "live Windows tree uses bounded taskkill before snapshot fallback (exit %d)",
  (exit) => {
    const platform = process.platform;
    const result = Bun.spawnSync([process.execPath, "-e", `process.exit(${exit})`]);
    const spawn = spyOn(Bun, "spawnSync").mockReturnValue(result);
    const kill = mock<(signal: NodeJS.Signals) => void>();
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      killProcessTree({ pid: 100, exitCode: null, signalCode: null, kill });
      expect(spawn).toHaveBeenCalledTimes(exit === 0 ? 1 : 2);
      const [command, options] = spawn.mock.calls[0] ?? [];
      expect(command?.[0]).toEndWith("\\System32\\taskkill.exe");
      expect(command?.slice(1)).toEqual(["/T", "/F", "/PID", "100"]);
      expect(options).toMatchObject({ timeout: 1500 });
      if (exit) expect(spawn.mock.calls[1]?.[0]?.[0]).toBe("powershell");
      expect(kill.mock.calls).toEqual([["SIGKILL"]]);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      spawn.mockRestore();
    }
  },
);

test("runs Windows tree cleanup in one PowerShell launch before killing the root", () => {
  const platform = process.platform;
  const snapshot = Bun.spawnSync([
    process.execPath,
    "-e",
    'console.log("100 0 134100000000000000\\n101 100 134100000000000001")',
  ]);
  const spawn = spyOn(Bun, "spawnSync").mockReturnValue(snapshot);
  const kill = mock<(signal: NodeJS.Signals) => void>();
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    killProcessTree({ pid: 100, kill });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, options] = spawn.mock.calls[0] ?? [];
    expect(command?.slice(0, 3)).toEqual(["powershell", "-NoProfile", "-Command"]);
    expect(options).toMatchObject({ timeout: 10_000 });
    expect(command?.[3]).toMatch(
      /Get-CimInstance Win32_Process[\s\S]*taskkill(?:\.exe)? \/T \/F \/PID[\s\S]*Get-CimInstance Win32_Process -Filter[\s\S]*\.CreationDate\.ToFileTimeUtc\(\) -eq [^\n]+[\s\S]*Stop-Process [^\n]+-Force/,
    );
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
    expect(kill.mock.invocationCallOrder[0]).toBeGreaterThan(
      spawn.mock.invocationCallOrder[0] ?? 0,
    );
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spawn.mockRestore();
  }
});

test.each([null, 0])("Windows recovery keeps the deadline (exit %s)", async (exitCode) => {
  const platform = process.platform;
  const failure = Bun.spawnSync([process.execPath, "-e", "process.exit(1)"]);
  const recovery = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  const sync = spyOn(Bun, "spawnSync").mockReturnValue(failure);
  const spawn = spyOn(Bun, "spawn").mockReturnValue(recovery);
  const unref = spyOn(recovery, "unref");
  const kill = mock<(signal: NodeJS.Signals) => void>();
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const heldPipes = new Promise<never>(() => {});
    const proc = { pid: 100, exitCode, signalCode: null, kill };
    await stopTimedOutProvider(proc, heldPipes, 1_700_000_000_000);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    if (exitCode === null) {
      expect(sync).toHaveBeenCalledTimes(1);
      expect(sync.mock.calls[0]?.[0]?.[0]).toEndWith("\\System32\\taskkill.exe");
      expect(kill.mock.calls).toEqual([["SIGKILL"]]);
      expect(kill.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0] ?? 0);
    } else {
      expect(sync).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    }
    const [command, options] = spawn.mock.calls[0] ?? [];
    expect(command).toBeArray();
    if (!Array.isArray(command)) throw new Error("expected PowerShell argv");
    expect(command[3]).toContain("Get-CimInstance Win32_Process");
    expect(command[3]).toContain("CreationDate.ToFileTimeUtc() -lt 133444736000000000");
    expect(command[3]).toContain("CreationDate.ToFileTimeUtc() -gt");
    expect(command[3]).not.toContain("taskkill");
    expect(options).toMatchObject({ timeout: 10_000, stdout: "ignore", stderr: "ignore" });
    expect(recovery.exitCode).toBeNull();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spawn.mockRestore();
    sync.mockRestore();
    unref.mockRestore();
    recovery.ref();
    recovery.stdin.end();
    await recovery.exited;
  }
});
