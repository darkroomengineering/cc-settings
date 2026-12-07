import { describe, expect, test } from "bun:test";
import {
  countHeavyProcesses,
  isHeavyCommand,
  raiseClaudePriority,
  runAgentPriority,
  waitForBuildSlot,
} from "../src/hooks/agent-priority.ts";

const busy = `
  10  8 S bun run test
  11 10 S /bin/sh -c vitest run
  12 11 R node ./node_modules/vitest/vitest.mjs run
  20  9 R cargo build
  30  9 Z [xcodebuild] <defunct>
  40  9 S /bin/sh -c echo ready && tsc
  50  9 S bun src/hooks/agent-priority.ts cap
`;

describe("heavy Bash commands", () => {
  test.each([
    "next build",
    "vite build",
    "bun run build",
    "bun test ./tests",
    "bun run test",
    "bun run typecheck",
    "bun check",
    "vitest run",
    "vitest",
    "jest",
    "./node_modules/.bin/tsc --noEmit",
    "cargo build --release",
    "cargo test",
    "xcodebuild -project Demo.xcodeproj",
    "swift build",
    "gradle check",
    "./gradlew assemble",
    "playwright test",
    "bunx --bun playwright test",
    "cd src && CI=1 bun run build | tee build.log",
    'env NODE_ENV=production "vite" build',
  ])("matches %s", (command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  test.each([
    "next dev",
    "vite preview",
    "swift test",
    "cargo check",
    "bun run build:docs",
    "playwright show-report",
    'echo "next build"; rg tsc',
    "git status # bun test",
    "vitest --version",
    "node -e 'console.log(1)'",
  ])("ignores %s", (command) => {
    expect(isHeavyCommand(command)).toBe(false);
  });

  test.each([
    ["bun --no-env-file run build", true],
    ["bun run --filter app build", true],
    ["bun --bun run test", true],
    ["bun -c bunfig.toml run -F app --cwd=packages/app typecheck", true],
    ["bun --cwd packages/app run --config=bunfig.toml build", true],
    ["bun run --filter=app build:docs", false],
    ["bun run --filter build docs", false],
    ["tsc --watch", false],
    ["tsc -w", false],
    ["vitest --watch", false],
    ["vitest run --watch", false],
    ["vitest watch", false],
    ["vitest dev", false],
    ["node ./node_modules/vitest/vitest.mjs watch", false],
    ["jest --watchAll", false],
    ["bun test --watch", false],
    ["bun --watch test", false],
    ["bun run --watch build", false],
    ["next build --watch", false],
    ["vite build -w", false],
    ["cargo test --watch", false],
    ["cargo watch", false],
  ])("matches %s consistently in Bash and process listings (%s)", (command, heavy) => {
    expect(isHeavyCommand(command)).toBe(heavy);
    expect(countHeavyProcesses(`10 8 R ${command}`)).toBe(heavy ? 1 : 0);
  });
});

describe("build cap", () => {
  test("counts live runs across sessions, grouping launchers with their children", () => {
    expect(countHeavyProcesses(busy)).toBe(2);
    expect(
      countHeavyProcesses(`
      10  8 R node ./node_modules/playwright/cli.js test
      11  8 R /usr/bin/java -classpath gradle.jar org.gradle.wrapper.GradleWrapperMain test
      12  8 S /usr/bin/java -classpath gradle.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon
      13  8 R /usr/bin/swift-build
    `),
    ).toBe(3);
  });

  function fakeWait(listProcesses: () => string, timeoutMs = 600_000) {
    const sleeps: number[] = [];
    let time = 0;
    const wait = waitForBuildSlot(
      2,
      timeoutMs,
      listProcesses,
      {
        now: () => time,
        sleep: async (ms) => {
          sleeps.push(ms);
          time += ms;
        },
      },
      () => 0.5,
    );
    return { sleeps, wait };
  }

  test("releases immediately when a slot is already free", async () => {
    const { sleeps, wait } = fakeWait(() => "20 9 R cargo build");
    await wait;
    expect(sleeps).toEqual([]);
  });

  test("polls at the cap and rechecks after jitter when a run exits", async () => {
    const free = "20 9 R cargo build";
    const snapshots = [busy, busy, free, free];
    const { sleeps, wait } = fakeWait(() => snapshots.shift() ?? "");
    await wait;
    expect(sleeps).toEqual([2000, 2000, 750]);
    expect(snapshots).toEqual([]);
  });

  test("resumes polling when another run takes the free slot", async () => {
    const snapshots = [busy, "", busy, "", ""];
    const { sleeps, wait } = fakeWait(() => snapshots.shift() ?? "");
    await wait;
    expect(sleeps).toEqual([2000, 750, 2000, 750]);
    expect(snapshots).toEqual([]);
  });

  test("caps jitter at the deadline", async () => {
    const snapshots = [busy, "", busy];
    const { sleeps, wait } = fakeWait(() => snapshots.shift() ?? "", 2300);
    await wait;
    expect(sleeps).toEqual([2000, 300]);
    expect(snapshots).toEqual([busy]);
  });

  test("releases at the deadline and skips process inspection when the wait is zero", async () => {
    let calls = 0;
    const list = () => {
      calls++;
      return busy;
    };
    const { sleeps, wait } = fakeWait(list, 4500);
    await wait;
    expect(sleeps).toEqual([2000, 2000, 500]);
    expect(calls).toBe(3);
    await fakeWait(list, 0).wait;
    expect(calls).toBe(3);
  });

  test("releases immediately when listing processes fails", async () => {
    const { sleeps, wait } = fakeWait(() => {
      throw new Error("ps unavailable");
    });
    await wait;
    expect(sleeps).toEqual([]);
  });
});

test("adjusts the closest Claude ancestor and preserves an existing higher nice value", () => {
  const snapshot =
    "100 90 /bin/sh\n90 80 /home/user/.local/share/claude/versions/2.1.337\n80 1 claude";
  const changes: [number, number][] = [];
  const set = (pid: number, nice: number) => changes.push([pid, nice]);
  const listThreads = (pid: number) => [pid, pid + 1];
  raiseClaudePriority(snapshot, 100, () => 0, set, listThreads, "darwin");
  raiseClaudePriority(snapshot, 100, () => 15, set, listThreads, "darwin");
  raiseClaudePriority(snapshot, 99, () => 0, set, listThreads, "darwin");
  expect(changes).toEqual([[90, 10]]);
});

test("raises each Linux thread below the target nice value", () => {
  const changes: [number, number][] = [];
  raiseClaudePriority(
    "100 90 /bin/sh\n90 1 claude",
    100,
    (tid) => {
      if (tid === 91) throw new Error("thread exited");
      return tid === 92 ? 15 : 0;
    },
    (tid, nice) => changes.push([tid, nice]),
    (pid) => [pid, 91, 92, 93],
    "linux",
  );
  expect(changes).toEqual([
    [90, 10],
    [93, 10],
  ]);
});

test("falls back to the Claude PID if Linux thread listing fails", () => {
  const changes: [number, number][] = [];
  raiseClaudePriority(
    "90 1 claude",
    90,
    () => 0,
    (pid, nice) => changes.push([pid, nice]),
    () => {
      throw new Error("task directory unavailable");
    },
    "linux",
  );
  expect(changes).toEqual([[90, 10]]);
});

test("normal priority and unsupported platforms skip both hook actions", async () => {
  const calls: string[] = [];
  const prioritize = () => {
    calls.push("priority");
  };
  const cap = async () => {
    calls.push("cap");
  };
  for (const action of ["priority", "cap"]) {
    await runAgentPriority(action, { CC_AGENT_PRIORITY: "normal" }, "darwin", prioritize, cap);
    await runAgentPriority(action, {}, "win32", prioritize, cap);
  }
  expect(calls).toEqual([]);
  await runAgentPriority("priority", {}, "darwin", prioritize, cap);
  await runAgentPriority("cap", {}, "linux", prioritize, cap);
  expect(calls).toEqual(["priority", "cap"]);
});
