import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { acquireInstallLock } from "../src/lib/install-lock.ts";
import { spawnCapture } from "./support/proc.ts";

describe("install lock ownership", () => {
  test.each(["current", "legacy"])(
    "a %s stale claimant excludes a second claimant",
    async (protocol) => {
      const dir = await mkdtemp(join(tmpdir(), "cc-lock-race-"));
      try {
        // Isolate module mocking so unrelated tests never inherit this barrier.
        const script = `
import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const original = { ...fs };
const path = ${JSON.stringify(join(dir, "install.lock"))};
await original.writeFile(path, JSON.stringify({ pid: 99999999, token: "stale" }));
await original.utimes(path, new Date(0), new Date(0));
let secondReady, firstReady, enteredReady;
const second = new Promise(resolve => { secondReady = resolve; });
const first = new Promise(resolve => { firstReady = resolve; });
const entered = new Promise(resolve => { enteredReady = resolve; });
let renames = 0;
mock.module("node:fs/promises", () => ({ ...original,
  rename: async (from, to) => {
    if (from === path) {
      if (++renames === 1) { enteredReady(); await second; }
      else { secondReady(); await first; }
    }
    return original.rename(from, to);
  },
}));
const { acquireInstallLock } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/lib/install-lock.ts"))});
async function acquireLegacy() {
  // The legacy protocol holds an exclusive .guard across the stale check and replacement.
  const guard = await original.open(path + ".guard", "wx");
  try {
    if (Date.now() - (await original.stat(path)).mtimeMs <= 60 * 60 * 1000) throw new Error("live lock");
    await fs.rename(path, path + ".legacy-stale");
    await original.writeFile(path, JSON.stringify({ pid: process.pid, token: "legacy" }), { flag: "wx" });
    return () => original.rm(path);
  } finally {
    await guard.close();
    await original.rm(path + ".guard");
  }
}
const acquireFirst = ${JSON.stringify(protocol)} === "legacy" ? acquireLegacy : () => acquireInstallLock(path);
const one = acquireFirst().then(release => { firstReady(); return release; });
await entered;
const two = acquireInstallLock(path).finally(() => secondReady());
const results = await Promise.allSettled([one, two]);
console.log(JSON.stringify({ holders: results.filter(result => result.status === "fulfilled").length }));
for (const result of results) if (result.status === "fulfilled") await result.value();
`;
        const result = await spawnCapture([process.execPath, "-e", script]);
        expect(result.exit).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ holders: 1 });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("an old release callback cannot remove a replacement owner's lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-lock-release-"));
    const path = join(dir, "install.lock");
    try {
      const release = await acquireInstallLock(path);
      const replacement = JSON.stringify({ pid: process.pid, token: "replacement" });
      await writeFile(path, replacement);
      await release();
      expect(await readFile(path, "utf8")).toBe(replacement);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a legacy guard without a provable owner blocks lock acquisition", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-lock-guard-"));
    const path = join(dir, "install.lock");
    try {
      await writeFile(`${path}.guard`, "interrupted transition");
      await expect(acquireInstallLock(path)).rejects.toThrow(/changing lock ownership/);
      expect(await readFile(`${path}.guard`, "utf8")).toBe("interrupted transition");
      expect(await Bun.file(path).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the OS releases the transition lock when a stale claimant is killed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-lock-crash-"));
    const path = join(dir, "install.lock");
    const script = `
import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const original = { ...fs };
mock.module("node:fs/promises", () => ({ ...original,
  rename: async () => {
    console.log("reclaiming");
    await Bun.stdin.text();
  },
}));
const { acquireInstallLock } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/lib/install-lock.ts"))});
await acquireInstallLock(${JSON.stringify(path)});
`;
    try {
      await writeFile(path, JSON.stringify({ pid: 99999999, token: "stale" }));
      await utimes(path, new Date(0), new Date(0));
      const child = Bun.spawn([process.execPath, "-e", script], {
        stdin: "pipe",
        stdout: "pipe",
      });
      try {
        const output = child.stdout.getReader();
        try {
          const chunk = await output.read();
          expect(new TextDecoder().decode(chunk.value).trim()).toBe("reclaiming");
          await expect(acquireInstallLock(path)).rejects.toThrow(/changing lock ownership/);
          await expect(writeFile(`${path}.guard`, "", { flag: "wx" })).rejects.toMatchObject({
            code: "EEXIST",
          });
        } finally {
          await output.cancel();
        }
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
      const release = await acquireInstallLock(path);
      await release();
      expect(await Bun.file(path).exists()).toBe(false);
      expect(await Bun.file(`${path}.guard`).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
