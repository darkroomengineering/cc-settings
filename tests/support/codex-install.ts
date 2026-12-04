import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { shellFixtureCommand } from "./portable-process.ts";

export const REPO = resolve(import.meta.dir, "../..");
const SETUP_TS = join(REPO, "src", "setup.ts");
export const START = "<!-- cc-settings:codex:start -->";
export const END = "<!-- cc-settings:codex:end -->";

// Full installer subprocesses and rollback can exceed Bun's five-second default on Windows.
export const INSTALL_TIMEOUT_MS = 120_000;

export interface InstallResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runCodex(
  home: string,
  extraArgs: string[] = [],
  target: "claude" | "codex" | "both" = "codex",
  extraEnv: Record<string, string> = {},
  source: string = REPO,
  cwd?: string,
): Promise<InstallResult> {
  const codexHome = join(home, ".codex");
  const firstPathEntry = extraEnv.PATH?.split(delimiter)[0];
  const fixture = firstPathEntry ? join(firstPathEntry, "codex") : null;
  const commandEnv =
    fixture && existsSync(fixture)
      ? {
          CC_SETTINGS_TEST_MODE: "codex-install",
          CC_SETTINGS_TEST_CODEX_COMMAND_JSON: shellFixtureCommand(fixture),
        }
      : {};
  const child = Bun.spawn(
    [process.execPath, SETUP_TS, `--source=${source}`, `--target=${target}`, ...extraArgs],
    {
      ...(cwd ? { cwd } : {}),
      env: {
        ...process.env,
        NODE_ENV: "test",
        CC_SKIP_DEPS: "1",
        CC_SKIP_SCHEDULE: "1",
        CC_SKIP_CODEX_CLI: "1",
        NO_COLOR: "1",
        ...extraEnv,
        ...commandEnv,
        HOME: extraEnv.HOME ?? home,
        USERPROFILE: extraEnv.USERPROFILE ?? home,
        CODEX_HOME: extraEnv.CODEX_HOME ?? codexHome,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

export async function copySourceFixture(parent: string): Promise<string> {
  const source = join(parent, "source");
  await cp(REPO, source, {
    recursive: true,
    filter: (path) => {
      const relative = path.slice(REPO.length).replace(/^[/\\]/, "");
      return !relative
        .split(/[/\\]+/)
        .some((part) => [".git", "node_modules", ".venv", ".tldr", "backups"].includes(part));
    },
  });
  return source;
}

export async function packagedVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(join(REPO, "package.json"), "utf8")) as {
    version: string;
  };
  return manifest.version;
}

export function neighboringMajor(version: string, direction: "older" | "newer"): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Expected a semantic release version, received ${version}`);
  const major = Number.parseInt(match[1] as string, 10);
  if (direction === "newer") return `${major + 1}.0.0`;
  if (major === 0) throw new Error(`Cannot construct an older major release from ${version}`);
  return `${major - 1}.0.0`;
}

export async function rewriteSentinelVersion(path: string, version: string): Promise<void> {
  const sentinel = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  sentinel.version = version;
  await writeFile(path, `${JSON.stringify(sentinel, null, 2)}\n`);
}

export function expectSuccess(result: InstallResult): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `Codex lifecycle exited ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}

export async function managedAgentNames(codexHome: string): Promise<string[]> {
  const sentinel = JSON.parse(await readFile(join(codexHome, ".cc-settings-version"), "utf8")) as {
    managed_agents: string[];
  };
  return sentinel.managed_agents;
}

export async function snapshotPaths(paths: string[]): Promise<Map<string, string | null>> {
  return new Map(
    await Promise.all(
      paths.map(async (path) => {
        const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        return [path, bytes === null ? null : bytes.toString("base64")] as const;
      }),
    ),
  );
}

export async function expectPathsExact(snapshot: Map<string, string | null>): Promise<void> {
  for (const [path, expected] of snapshot) {
    const current = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    expect(current === null ? null : current.toString("base64"), path).toBe(expected);
  }
}

export async function sharedBackupIds(
  home: string,
): Promise<{ claude: string[]; codex: string[] }> {
  const claudeDir = join(home, ".claude", "backups");
  const codexDir = join(home, ".codex", "backups", "cc-settings");
  const claude = (await readdir(claudeDir).catch(() => []))
    .map((name) => name.match(/^backup-(\d{14}-\d{3}-\d+-\d+)\.tar\.gz$/)?.[1])
    .filter((id): id is string => id !== undefined)
    .sort();
  const codex = (await readdir(codexDir).catch(() => []))
    .filter((name) => /^\d{14}-\d{3}-\d+-\d+$/.test(name))
    .sort();
  return { claude, codex };
}

function browseeHelper(home: string): string {
  return join(home, "Applications", "browsee.app", "Contents", "Helpers", "browsee-mcp");
}

export async function installBrowseeHelper(home: string): Promise<string> {
  const helper = browseeHelper(home);
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, "#!/bin/sh\nexit 0\n");
  await chmod(helper, 0o755);
  return helper;
}

export async function createStatefulCodex(home: string): Promise<{
  bin: string;
  plugin: string;
  disabled: string;
  marketplace: string;
  calls: string;
}> {
  const bin = join(home, "bin");
  const plugin = join(home, ".fake-plugin-installed");
  const disabled = join(home, ".fake-plugin-disabled");
  const marketplace = join(home, ".fake-marketplace-installed");
  const calls = join(home, ".fake-codex-calls");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "codex");
  await writeFile(
    executable,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: "${4:-$managed}" is POSIX parameter expansion inside a shell-script fixture, not a JS template placeholder
    '#!/bin/sh\nplugin="$HOME/.fake-plugin-installed"\ndisabled="$HOME/.fake-plugin-disabled"\nmarket="$HOME/.fake-marketplace-installed"\nmanaged="$CODEX_HOME/darkroom/source"\ncalls="$HOME/.fake-codex-calls"\nesc() { printf \'%s\' "$1" | sed \'s/\\\\/\\\\\\\\/g\'; }\nprintf \'%s\\n\' "$*" >> "$calls"\nif [ "$FAKE_CROSS_SECOND" = "1" ] && [ ! -e "$HOME/.crossed-second" ]; then date +%s > "$HOME/.codex-start-second"; sleep 1.1; date +%s > "$HOME/.codex-end-second"; touch "$HOME/.crossed-second"; fi\ncase "$2:$3" in\n  list:*) if [ -e "$plugin" ]; then if [ -e "$disabled" ]; then enabled=false; else enabled=true; fi; source=$(esc "$(cat "$plugin")"); printf \'{"installed":[{"pluginId":"darkroom@cc-settings","installed":true,"enabled":%s,"source":{"source":"local","path":"%s"},"marketplaceSource":{"sourceType":"local","source":"%s"}}]}\\n\' "$enabled" "$source" "$source"; else printf \'{"installed":[]}\\n\'; fi; exit 0;;\n  marketplace:list) if [ -e "$market" ]; then root=$(esc "$(cat "$market")"); printf \'{"marketplaces":[{"name":"cc-settings","root":"%s","marketplaceSource":{"sourceType":"local","source":"%s"}}]}\\n\' "$root" "$root"; else printf \'{"marketplaces":[]}\\n\'; fi; exit 0;;\n  marketplace:add) printf \'%s\n\' "${4:-$managed}" > "$market"; exit 0;;\n  marketplace:remove) cp "$market" "$market.stash" 2>/dev/null; rm -f "$market"; exit 0;;\n  add:*) if [ -e "$market" ]; then cat "$market" > "$plugin"; else printf \'%s\n\' "$managed" > "$plugin"; fi; rm -f "$disabled"; exit 0;;\n  remove:*) rm -f "$plugin" "$disabled"; exit 0;;\n  enable:*) if [ ! -e "$plugin" ]; then if [ -e "$market" ]; then cat "$market" > "$plugin"; else printf \'%s\n\' "$managed" > "$plugin"; fi; fi; rm -f "$disabled"; exit 0;;\n  disable:*) touch "$disabled"; exit 0;;\nesac\nexit 0\n',
  );
  await chmod(executable, 0o755);
  return { bin, plugin, disabled, marketplace, calls };
}
