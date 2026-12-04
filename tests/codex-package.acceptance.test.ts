// Drives the real Codex CLI through full, light, rollback, and uninstall installs.
// It takes seconds alone and tens of seconds when the whole suite shares the
// machine, so `bun run test` runs it after the parallel run, on its own, and
// leaves it out of that run (see `test` and `test:acceptance` in package.json).

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCliAvailable } from "../src/lib/codex-install-state.ts";

const ROOT = join(import.meta.dir, "..");

describe.skipIf(!codexCliAvailable())("Codex CLI package acceptance", () => {
  const codex = Bun.which("codex");

  test.skipIf(!codex)(
    "the real CLI follows full, light, rollback, and uninstall plugin state",
    async () => {
      if (!codex) throw new Error("codex executable unavailable");
      const home = await mkdtemp(join(tmpdir(), "cc-codex-package-"));
      const codexHome = join(home, ".codex");
      try {
        await mkdir(codexHome, { recursive: true });
        const env = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: codexHome,
          CC_SKIP_DEPS: "1",
          CC_SKIP_SCHEDULE: "1",
          CC_SKIP_CODEX_CLI: "0",
          NO_COLOR: "1",
        };
        const run = async (command: string[]): Promise<string> => {
          const child = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(exitCode, `${command.join(" ")}\n${stdout}\n${stderr}`).toBe(0);
          return stdout;
        };
        const installed = async (): Promise<
          Array<{ name?: string; installed?: boolean; enabled?: boolean }>
        > => {
          const parsed = JSON.parse(await run([codex, "plugin", "list", "--json"])) as {
            installed?: Array<{ name?: string; installed?: boolean; enabled?: boolean }>;
          };
          return parsed.installed ?? [];
        };

        await run(["bun", join(ROOT, "src/setup.ts"), `--source=${ROOT}`, "--target=codex"]);
        expect(await installed()).toContainEqual(
          expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
        );

        await run([
          "bun",
          join(ROOT, "src/setup.ts"),
          `--source=${ROOT}`,
          "--target=codex",
          "--light",
        ]);
        expect(await installed()).not.toContainEqual(
          expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
        );
        expect(
          JSON.parse(await readFile(join(codexHome, ".cc-settings-version"), "utf8")).profile,
        ).toBe("light");
        expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(false);
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(false);

        await run([
          "bun",
          join(ROOT, "src/setup.ts"),
          `--source=${ROOT}`,
          "--target=codex",
          "--rollback",
        ]);
        expect(await installed()).toContainEqual(
          expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
        );
        expect(
          JSON.parse(await readFile(join(codexHome, ".cc-settings-version"), "utf8")).profile,
        ).toBe("full");
        expect(existsSync(join(codexHome, "agents", "implementer.toml"))).toBe(true);
        expect(existsSync(join(codexHome, "rules", "darkroom.rules"))).toBe(true);

        await run([
          "bun",
          join(ROOT, "src/setup.ts"),
          `--source=${ROOT}`,
          "--target=codex",
          "--uninstall",
        ]);
        expect(await installed()).not.toContainEqual(
          expect.objectContaining({ name: "darkroom", installed: true, enabled: true }),
        );
        expect(existsSync(join(codexHome, ".cc-settings-version"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  );
});
