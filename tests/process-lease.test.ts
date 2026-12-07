import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "../src/scripts/process-lease.ts");
const supported = process.platform === "darwin" || process.platform === "linux";
const LISTENER = `import { existsSync } from "node:fs";
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("leased") });
await Bun.write(process.argv[2], String(server.port));
const deadline = performance.now() + 30_000;
const timer = setInterval(() => {
  if (existsSync(process.argv[3]) || !existsSync(import.meta.dir) || performance.now() >= deadline) {
    clearInterval(timer);
    server.stop(true);
  }
}, 20);`;

async function until(predicate: () => boolean | Promise<boolean>, reason: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  do {
    if (await predicate()) return;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${reason}`);
}

function listenerCommand(script: string, marker: string, quit: string): string[] {
  return [
    "/bin/sh",
    "-c",
    '"$@" & wait',
    "listener-fixture",
    process.execPath,
    script,
    marker,
    quit,
  ];
}

async function listenerUrl(marker: string): Promise<string> {
  await until(
    async () =>
      /^\d+$/.test(
        await Bun.file(marker)
          .text()
          .catch(() => ""),
      ),
    "listener readiness",
  );
  return `http://127.0.0.1:${await Bun.file(marker).text()}`;
}

async function withListener(
  mode: "apply" | "report" | "exiting-shell",
  exercise: (fixture: {
    id: string;
    url: string;
    cli: (cwd: string, ...args: string[]) => Promise<unknown>;
    ownerA: string;
    ownerB: string;
    exitShell: () => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp("/tmp/ccpl-");
  const ownerA = join(root, "a");
  const ownerB = join(root, "b");
  const marker = join(root, "port");
  const quit = join(root, "quit");
  const script = join(root, "listener.ts");
  const shellPid = join(root, "shell.pid");
  const shellExit = join(root, "shell-exit");
  const command =
    mode === "exiting-shell"
      ? [
          "/bin/sh",
          "-c",
          'printf "%s" "$$" > "$1"; request=$2; shift 2; "$@" </dev/null >/dev/null 2>&1 & while [ ! -e "$request" ]; do sleep 0.02; done',
          "listener-fixture",
          shellPid,
          shellExit,
          process.execPath,
          script,
          marker,
          quit,
        ]
      : listenerCommand(script, marker, quit);
  async function cli(cwd: string, ...args: string[]): Promise<unknown> {
    const processUnderTest = Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
      cwd,
      env: { ...process.env, CC_PROCESS_LEASE_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8_000,
    });
    const [out, error, code] = await Promise.all([
      new Response(processUnderTest.stdout).text(),
      new Response(processUnderTest.stderr).text(),
      processUnderTest.exited,
    ]);
    if (code !== 0) throw new Error(`${args[0]} exited ${code}: ${error}`);
    return JSON.parse(out);
  }

  async function exitShell(): Promise<void> {
    const pid = Number(await Bun.file(shellPid).text());
    if (!Number.isSafeInteger(pid) || pid <= 1)
      throw new Error("Fixture did not write its shell PID");
    await writeFile(shellExit, "");
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
        throw error;
      }
    }, "the fixture shell to exit");
  }

  let id: string | undefined;
  try {
    await Promise.all([mkdir(ownerA), mkdir(ownerB), writeFile(script, LISTENER)]);
    const started = await cli(
      ownerA,
      "start",
      "agent-a",
      "--ttl-ms",
      "12000",
      "--grace-ms",
      "100",
      ...(mode === "report" ? [] : ["--apply"]),
      "--",
      ...command,
    );
    if (
      typeof started !== "object" ||
      started === null ||
      !("id" in started) ||
      typeof started.id !== "string"
    ) {
      throw new Error("start did not return a lease ID");
    }
    id = started.id;
    await exercise({ id, url: await listenerUrl(marker), cli, ownerA, ownerB, exitShell });
  } finally {
    try {
      await Promise.all([writeFile(quit, ""), writeFile(shellExit, "")]);
      if (id) {
        await until(async () => {
          const leases = await cli(root, "list");
          return Array.isArray(leases) && leases.length === 0;
        }, "fixture supervisor to exit");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

function fetchText(url: string): Promise<string> {
  return fetch(url, { signal: AbortSignal.timeout(300), keepalive: false }).then((response) =>
    response.text(),
  );
}

async function expectRebind(url: string): Promise<void> {
  const reclaimed = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(new URL(url).port),
    fetch: () => new Response("rebound"),
  });
  try {
    expect(await fetchText(url)).toBe("rebound");
  } finally {
    reclaimed.stop(true);
  }
}

describe.skipIf(!supported)("process leases on macOS and Linux", () => {
  test("the last release closes its listener while a shared claim and unrelated listener survive", async () => {
    const unrelated = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("unrelated"),
    });
    try {
      await withListener("apply", async ({ id, url, cli, ownerA, ownerB }) => {
        expect(await fetchText(url)).toBe("leased");
        await cli(ownerB, "claim", id, "agent-b");
        for (let step = 0; step < 3; step++) await cli(ownerA, "claim", id, "agent-a");
        await cli(ownerA, "release", id, "agent-a");
        expect(await cli(ownerB, "status", id)).toMatchObject({
          claims: [expect.objectContaining({ owner: "agent-b" })],
          eligible: false,
        });
        expect(await fetchText(url)).toBe("leased");

        await cli(ownerB, "release", id, "agent-b");
        await until(async () => {
          const leases = await cli(ownerA, "list");
          return Array.isArray(leases) && leases.length === 0;
        }, "managed process and supervisor exit");
        await expectRebind(url);
        expect(await fetchText(String(unrelated.url))).toBe("unrelated");
      });
    } finally {
      unrelated.stop(true);
    }
  }, 20_000);

  test("keep protects an unclaimed listener and report-only waits for an explicit stop", async () => {
    await withListener("report", async ({ id, url, cli, ownerA, ownerB }) => {
      await cli(ownerB, "keep", id);
      await cli(ownerA, "claim", id, "agent-a", "--ttl-ms", "100");
      await until(async () => {
        const status = await cli(ownerB, "status", id);
        return (
          typeof status === "object" &&
          status !== null &&
          "claims" in status &&
          Array.isArray(status.claims) &&
          status.claims.length === 0
        );
      }, "the claim to expire");
      expect(await cli(ownerB, "status", id)).toMatchObject({
        kept: true,
        claims: [],
        eligible: false,
      });
      await expect(cli(ownerB, "stop", id)).rejects.toThrow(
        "Lease is held or still in its grace period",
      );
      await cli(ownerB, "unkeep", id);
      await until(async () => {
        const status = await cli(ownerB, "status", id);
        return (
          typeof status === "object" &&
          status !== null &&
          "eligible" in status &&
          status.eligible === true
        );
      }, "report-only eligibility");
      expect(await fetchText(url)).toBe("leased");
      await cli(ownerB, "stop", id);
      await until(async () => {
        const leases = await cli(ownerA, "list");
        return Array.isArray(leases) && leases.length === 0;
      }, "explicit stop to finish");
    });
  }, 20_000);

  test("a descendant listener stays leased after the command shell exits and closes on release", async () => {
    await withListener("exiting-shell", async ({ id, url, cli, ownerA, ownerB, exitShell }) => {
      expect(await fetchText(url)).toBe("leased");
      await exitShell();
      expect(await cli(ownerB, "status", id)).toMatchObject({
        claims: [expect.objectContaining({ owner: "agent-a" })],
        eligible: false,
      });
      expect(await fetchText(url)).toBe("leased");

      await cli(ownerA, "release", id, "agent-a");
      await until(async () => {
        const leases = await cli(ownerB, "list");
        return Array.isArray(leases) && leases.length === 0;
      }, "the descendant and its supervisor to exit");
      await expectRebind(url);
    });
  }, 20_000);

  test("retrying after commit without launcher output recovers the original lease", async () => {
    const root = await mkdtemp("/tmp/ccpl-");
    const quit = join(root, "quit");
    const starts = join(root, "starts");
    const exitBeforeReporting = join(root, "exit-before-reporting.ts");
    const command = [
      "--",
      "/bin/sh",
      "-c",
      'printf "started\\n" >> "$1"; while [ ! -e "$2" ]; do sleep 0.02; done',
      "lease-fixture",
      starts,
      quit,
    ];
    const env = { ...process.env, CC_PROCESS_LEASE_DIR: root };
    async function launch(args: string[], preload: string[] = []) {
      const proc = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          ...preload,
          CLI,
          "start",
          "agent-a",
          ...args,
          ...command,
        ],
        { env, stdout: "pipe", stderr: "pipe", timeout: 7000 },
      );
      const [out, error, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { out, error, code };
    }
    async function waitForSupervisorExit() {
      await until(
        async () => !(await readdir(root)).some((name) => name.endsWith(".sock")),
        "the supervisor to exit",
      );
    }
    try {
      await writeFile(exitBeforeReporting, "console.log = () => process.exit(42);");
      const lost = await launch([], ["--preload", exitBeforeReporting]);
      if (lost.code !== 42) throw new Error(`Launcher exited ${lost.code}: ${lost.error}`);
      expect(lost.out).toBe("");
      await until(() => Bun.file(starts).exists(), "command startup");
      const sockets = (await readdir(root)).filter((name) => name.endsWith(".sock"));
      expect(sockets).toHaveLength(1);
      const id = /Process lease ID: ([\da-f-]{36})/.exec(lost.error)?.[1];
      expect(id).toBe(sockets[0]?.slice(0, -5));
      if (!id) throw new Error("Missing lease recovery ID");
      const recovered = await launch(["--id", id]);
      expect(recovered.code).toBe(0);
      expect(JSON.parse(recovered.out)).toMatchObject({ id });
      await writeFile(quit, "");
      await waitForSupervisorExit();
      expect(await launch(["--id", id])).toEqual(recovered);
      expect(await Bun.file(starts).text()).toBe("started\n");
    } finally {
      try {
        await writeFile(quit, "");
        await waitForSupervisorExit();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }, 12_000);

  test.each(["orphaned log", "unwritable stderr", "a supervisor killed before spawn"])(
    "starts with %s and an explicit ID",
    async (failure) => {
      const root = await mkdtemp("/tmp/ccpl-");
      const id = randomUUID();
      const quit = join(root, "quit");
      const preload = join(root, "preload.ts");
      const env = { ...process.env, CC_PROCESS_LEASE_DIR: root };
      const command = [
        "--",
        "/bin/sh",
        "-c",
        'printf "running\\n"; while [ ! -e "$1" ] && [ -d "$2" ]; do sleep 0.02; done',
        "lease-fixture",
        quit,
        root,
      ];
      try {
        if (failure === "orphaned log") {
          await writeFile(join(root, `${id}.log`), "", { mode: 0o600 });
        } else if (failure === "unwritable stderr") {
          await writeFile(
            preload,
            `
          import { mock } from "bun:test";
          const fs = { ...await import("node:fs") };
          mock.module("node:fs", () => ({
            ...fs,
            writeSync: (fd, ...args) => {
              if (fd === 2) throw new Error("stderr is closed");
              return fs.writeSync(fd, ...args);
            },
          }));
        `,
          );
        } else {
          await writeFile(
            preload,
            `
              import { mock } from "bun:test";
              const fs = { ...await import("node:fs") };
              mock.module("node:fs", () => ({
                ...fs,
                writeFileSync: (path, ...args) => {
                  if (typeof path === "string" && path.endsWith(".intent")) {
                    process.kill(process.pid, "SIGKILL");
                  }
                  else fs.writeFileSync(path, ...args);
                },
              }));
            `,
          );
          const worker = spawn(
            process.execPath,
            ["--preload", preload, CLI, "_supervise", id, "agent-a", ...command],
            { detached: true, env, stdio: ["ignore", "ignore", "ignore", "ipc"] },
          );
          const [, signal] = await once(worker, "close", { signal: AbortSignal.timeout(4000) });
          expect(signal).toBe("SIGKILL");
          expect(await readdir(root)).toEqual(expect.arrayContaining([`${id}.sock`, `${id}.log`]));
        }
        const proc = Bun.spawn(
          [
            process.execPath,
            ...(failure === "unwritable stderr" ? ["--preload", preload] : []),
            CLI,
            "start",
            "agent-a",
            "--id",
            id,
            ...command,
          ],
          {
            env,
            stdout: "pipe",
            stderr: "pipe",
            timeout: 7000,
          },
        );
        const [out, error, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (code !== 0) throw new Error(`Launcher exited ${code}: ${error}`);
        expect(JSON.parse(out)).toMatchObject({ id });
        await until(
          async () => (await Bun.file(join(root, `${id}.log`)).text()) === "running\n",
          "the command output to reach the lease log",
        );
      } finally {
        try {
          await writeFile(quit, "");
          await until(
            async () => !(await readdir(root)).includes(`${id}.sock`),
            "the supervisor to exit",
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
    12_000,
  );

  test("disconnecting before launch acknowledgement closes the started listener and control socket", async () => {
    const root = await mkdtemp("/tmp/ccpl-");
    const script = join(root, "listener.ts");
    const marker = join(root, "port");
    const quit = join(root, "quit");
    const id = randomUUID();
    try {
      await writeFile(script, LISTENER);
      const supervisor = spawn(
        process.execPath,
        [
          "--no-env-file",
          CLI,
          "_supervise",
          id,
          "agent-a",
          "--",
          ...listenerCommand(script, marker, quit),
        ],
        {
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          env: { ...process.env, CC_PROCESS_LEASE_DIR: root },
        },
      );
      const exited = once(supervisor, "close", { signal: AbortSignal.timeout(7000) });
      try {
        const [message] = await once(supervisor, "message", { signal: AbortSignal.timeout(4000) });
        expect(message).toMatchObject({ kind: "prepared" });
        const url = await listenerUrl(marker);
        expect(await fetchText(url)).toBe("leased");
        expect((await readdir(root)).some((name) => name.endsWith(".sock"))).toBe(true);

        supervisor.disconnect();
        await exited;
        expect((await readdir(root)).some((name) => name.endsWith(".sock"))).toBe(false);
        await expectRebind(url);
        const retry = Bun.spawn(
          [
            process.execPath,
            CLI,
            "start",
            "agent-a",
            "--id",
            id,
            "--",
            ...listenerCommand(script, marker, quit),
          ],
          {
            env: { ...process.env, CC_PROCESS_LEASE_DIR: root },
            stdout: "ignore",
            stderr: "pipe",
            timeout: 7000,
          },
        );
        const [error, code] = await Promise.all([new Response(retry.stderr).text(), retry.exited]);
        expect(code).toBe(1);
        expect(error).toContain(`Lease ${id} launch is indeterminate`);
      } finally {
        if (supervisor.connected) supervisor.disconnect();
        await writeFile(quit, "");
        await exited.catch(() => {});
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
