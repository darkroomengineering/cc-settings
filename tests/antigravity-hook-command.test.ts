import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsShellCommand } from "../src/lib/antigravity-hooks.ts";

const HOME = "C:\\Users\\a%b!c";

test("a home path with % and ! reaches cmd.exe only as %USERPROFILE%", () => {
  const command = windowsShellCommand(
    [
      `${HOME}\\.bun\\bin\\bun.exe`,
      "--no-env-file",
      `--config=${HOME}\\.gemini\\plugin\\src\\bunfig.toml`,
      `${HOME}\\.gemini\\plugin\\src\\scripts\\antigravity-hook.ts`,
      "safety-net",
    ],
    { USERPROFILE: HOME },
  );
  expect(command).toBe(
    '""%USERPROFILE%\\.bun\\bin\\bun.exe" "--no-env-file" "--config=%USERPROFILE%\\.gemini\\plugin\\src\\bunfig.toml" "%USERPROFILE%\\.gemini\\plugin\\src\\scripts\\antigravity-hook.ts" "safety-net""',
  );
  expect(command).not.toContain("!");
  expect(command.replaceAll("%USERPROFILE%", "")).not.toContain("%");
});

test("matching the home directory is case-insensitive and respects path boundaries", () => {
  const env = { USERPROFILE: "C:\\Users\\a%b" };
  expect(windowsShellCommand(["c:\\users\\A%B\\x"], env)).toBe('""%USERPROFILE%\\x""');
  expect(() => windowsShellCommand(["C:\\Users\\a%bc\\x"], env)).toThrow(/cmd\.exe/);
});

test("a % or ! outside the home directory is rejected", () => {
  const env = { USERPROFILE: "C:\\Users\\me" };
  expect(() => windowsShellCommand(["D:\\50%\\bun.exe"], env)).toThrow(/cmd\.exe/);
  expect(() => windowsShellCommand(["C:\\Users\\me\\%USERPROFILE%\\x"], env)).toThrow(/cmd\.exe/);
  expect(windowsShellCommand(["C:\\Users\\me\\x"], env)).toBe('""C:\\Users\\me\\x""');
  expect(() => windowsShellCommand(["D:\\hi!\\bun.exe"], env)).toThrow(/cmd\.exe/);
  expect(windowsShellCommand(["D:\\plain\\bun.exe"], env)).toBe('""D:\\plain\\bun.exe""');
});

test.skipIf(process.platform !== "win32")(
  "cmd.exe runs a hook from a home path containing % and !",
  async () => {
    const base = await mkdtemp(join(tmpdir(), "cc-hook-cmd-"));
    try {
      const home = join(base, "u%PATH%!x");
      const dir = join(home, ".gemini", "plugin");
      await mkdir(dir, { recursive: true });
      const script = join(dir, "hook.ts");
      await writeFile(script, 'console.log("hook-ok");');
      const command = windowsShellCommand([process.execPath, script], { USERPROFILE: home });
      const child = spawnSync("cmd.exe", ["/d", "/s", "/c", command], {
        env: { ...process.env, USERPROFILE: home },
        cwd: base,
        encoding: "utf8",
        windowsVerbatimArguments: true,
      });
      expect(child.stderr).toBe("");
      expect(child.stdout.trim()).toBe("hook-ok");
      expect(child.status).toBe(0);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
