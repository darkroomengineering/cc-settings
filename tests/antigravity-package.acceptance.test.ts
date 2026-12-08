import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const agy = Bun.which("agy");

test.skipIf(!agy)(
  "the real Antigravity CLI validates the installed Darkroom plugin",
  async () => {
    if (!agy) throw new Error("agy unavailable");
    const home = await mkdtemp(join(tmpdir(), "cc-agy-acceptance-"));
    try {
      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        BUN_INSTALL_CACHE_DIR:
          process.env.BUN_INSTALL_CACHE_DIR ??
          join(process.env.BUN_INSTALL ?? join(homedir(), ".bun"), "install", "cache"),
        CC_SKIP_DEPS: "0",
        NO_COLOR: "1",
      };
      const run = async (args: string[]): Promise<string> => {
        const child = Bun.spawn(args, { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(code, `${args.join(" ")}\n${stdout}\n${stderr}`).toBe(0);
        return stdout;
      };
      const plugin = join(home, ".gemini", "config", "plugins", "darkroom");
      const install = [process.execPath, "src/setup.ts", "--target=antigravity"];
      expect(await run([...install, "--dry-run"])).toContain(plugin);
      await run(install);
      const validation = await run([agy, "plugin", "validate", plugin]);
      console.log(validation.trimEnd());
      expect(validation).toContain("Validation passed");

      await run([agy, "plugin", "disable", "darkroom"]);
      await run(install);
      await run([...install, "--uninstall"]);
      expect(existsSync(plugin)).toBe(false);
      await run([...install, "--rollback"]);
      const registrations = JSON.parse(await run([agy, "plugin", "list", "--json"]));
      expect(registrations).toContainEqual(
        expect.objectContaining({ name: "darkroom", enabled: false }),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);
