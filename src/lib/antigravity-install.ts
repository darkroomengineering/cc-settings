import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { antigravityHookDefinition } from "./antigravity-hooks.ts";
import { assertAntigravityRuleSize, buildAntigravityPackage } from "./antigravity-package.ts";
import { antigravityPermissionDeny, planAntigravitySettings } from "./antigravity-settings.ts";
import {
  ANTIGRAVITY_PLUGIN,
  antigravityPaths,
  BACKUP_ID,
  PLUGIN_PATH,
  Release,
  RUNTIME_PATH,
  readAntigravityRelease,
  Snapshot,
  safeAntigravityPath,
  unitDigest,
} from "./antigravity-state.ts";
import { lstatOrNull } from "./codex-install-state.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { createInstallBackupId, isWindows, whichCommand } from "./platform.ts";

export function antigravityCliAvailable(): boolean {
  return whichCommand("agy") !== null;
}

function releaseDir(id: string): string {
  return join(antigravityPaths().releases, id);
}

async function runAgy(args: string[], report = false): Promise<string> {
  const executable = whichCommand("agy");
  if (!executable) throw new Error("agy is required to change a managed Antigravity plugin");
  const child = Bun.spawn([executable, "plugin", ...args], {
    cwd: antigravityPaths().state,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code) throw new Error(`agy plugin ${args[0]} failed (${code})\n${stdout}${stderr}`);
  if (report && stdout.trim()) console.log(stdout.trimEnd());
  return stdout;
}

async function pluginEnabled(): Promise<boolean> {
  const path = join(antigravityPaths().root, PLUGIN_PATH);
  const entries = z
    .array(z.object({ path: z.string().optional(), enabled: z.boolean().optional() }))
    .parse(JSON.parse(await runAgy(["list", "--json"])));
  const plugin = entries.find((entry) => entry.path && resolve(entry.path) === path);
  if (plugin?.enabled === undefined)
    throw new Error(`agy could not find the managed plugin at ${path}`);
  return plugin.enabled;
}

async function replacePlugin(source: string | null, enabled: boolean | undefined) {
  if (source === null) {
    const installed = await safeAntigravityPath(PLUGIN_PATH, "directory");
    if (await lstatOrNull(installed)) await runAgy(["uninstall", ANTIGRAVITY_PLUGIN]);
    return;
  }
  await runAgy(["install", source], true);
  if (enabled !== undefined && (await pluginEnabled()) !== enabled) {
    await runAgy([enabled ? "enable" : "disable", ANTIGRAVITY_PLUGIN]);
  }
}

async function placeLoose(path: string, source: string | null): Promise<void> {
  if (await lstatOrNull(path)) await rm(path, { recursive: true });
  if (source === null) return;
  await mkdir(dirname(path), { recursive: true });
  await cp(source, path, { recursive: true, force: false, errorOnExist: true });
}

async function saveRelease(release: Release | null): Promise<void> {
  const { sentinel } = antigravityPaths();
  if (release === null) await rm(sentinel, { force: true });
  else await atomicWriteJson(sentinel, release, 0o600);
}

async function captureCurrent(): Promise<Snapshot> {
  const release = await readAntigravityRelease();
  if (!release?.files[PLUGIN_PATH]) return { release };
  const path = await safeAntigravityPath(PLUGIN_PATH, "directory");
  if (!(await lstatOrNull(path))) return { release };
  return { release, enabled: await pluginEnabled() };
}

async function verifyCopy(path: string, digest: string, label: string): Promise<void> {
  if (!(await lstatOrNull(path)) || (await unitDigest(path)) !== digest) {
    throw new Error(`Antigravity ${label} differs from recorded ownership: ${path}`);
  }
}

async function transition(current: Snapshot, desired: Snapshot, restoring: boolean): Promise<void> {
  const previous = current.release;
  const next = desired.release;
  const paths = antigravityPaths();
  const previousFiles = previous?.files ?? {};
  const nextFiles = { ...next?.files };
  const changedPaths = new Set([...Object.keys(previousFiles), ...Object.keys(nextFiles)]);
  const units: Array<{
    relative: string;
    destination: string;
    old: string | null;
    next: string | null;
  }> = [];
  for (const relative of changedPaths) {
    const destination = await safeAntigravityPath(relative, "either");
    const oldHash = previousFiles[relative];
    const nextHash = nextFiles[relative];
    const old =
      oldHash && previous
        ? await safeAntigravityPath(`cc-settings/releases/${previous.id}/${relative}`, "either")
        : null;
    const source =
      nextHash && next
        ? await safeAntigravityPath(`cc-settings/releases/${next.id}/${relative}`, "either")
        : null;
    if (old && oldHash) {
      await verifyCopy(old, oldHash, "backup");
      await verifyCopy(destination, oldHash, "managed file");
    } else if (await lstatOrNull(destination)) {
      if (relative === PLUGIN_PATH || relative === RUNTIME_PATH || restoring) {
        throw new Error(`Antigravity destination is user-owned: ${destination}`);
      }
      console.log(`Preserved user Antigravity path: ${destination}`);
      delete nextFiles[relative];
      continue;
    }
    if (source && nextHash) await verifyCopy(source, nextHash, "package file");
    if (relative === PLUGIN_PATH || oldHash !== nextHash) {
      units.push({ relative, destination, old, next: source });
    }
  }
  if (changedPaths.has(PLUGIN_PATH)) {
    await safeAntigravityPath("config/import_manifest.json", "file");
    await safeAntigravityPath("config/config.json", "file");
    if (!antigravityCliAvailable()) {
      throw new Error("agy is required to change a managed Antigravity plugin");
    }
  }

  const settings = await planAntigravitySettings(
    previous,
    {
      hooks: next?.hooks.values ?? {},
      mcp: next?.mcp.values ?? {},
      permissions: next?.permissions.values ?? {},
    },
    restoring,
  );
  const undo: Array<() => Promise<void>> = [];
  try {
    for (const unit of units) {
      await safeAntigravityPath(unit.relative, "either");
      const previousDigest = previousFiles[unit.relative];
      if (previousDigest) await verifyCopy(unit.destination, previousDigest, "managed file");
      else if (await lstatOrNull(unit.destination)) {
        throw new Error(`Antigravity destination appeared during setup: ${unit.destination}`);
      }
      if (unit.relative === PLUGIN_PATH) {
        undo.push(() => replacePlugin(unit.old, current.enabled));
        await replacePlugin(unit.next, desired.enabled ?? current.enabled);
      } else {
        undo.push(() => placeLoose(unit.destination, unit.old));
        await placeLoose(unit.destination, unit.next);
      }
      const expected = nextFiles[unit.relative];
      if (expected) await verifyCopy(unit.destination, expected, "installed file");
    }
    for (const setting of Object.values(settings)) {
      await setting.apply();
      undo.push(setting.undo);
    }
    await saveRelease(
      next && {
        ...next,
        files: nextFiles,
        hooks: settings.hooks.owned,
        mcp: settings.mcp.owned,
        permissions: settings.permissions.owned,
      },
    );
  } catch (cause) {
    const failures = [cause];
    for (const restore of undo.reverse()) {
      try {
        await restore();
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `Antigravity recovery was incomplete. Backups: ${paths.backups}`,
      );
    }
    throw cause;
  }
}

async function writeBackup(id: string, snapshot: Snapshot): Promise<void> {
  if (!BACKUP_ID.test(id)) throw new Error(`Invalid Antigravity backup ID: ${id}`);
  await mkdir(antigravityPaths().backups, { recursive: true, mode: 0o700 });
  const destination = join(antigravityPaths().backups, `${id}.json`);
  if (await lstatOrNull(destination)) throw new Error(`Antigravity backup already exists: ${id}`);
  await atomicWriteJson(destination, snapshot, 0o600);
}

async function readBackup(id: string): Promise<Snapshot> {
  if (!BACKUP_ID.test(id)) throw new Error(`Invalid Antigravity backup ID: ${id}`);
  const path = await safeAntigravityPath(`cc-settings/backups/${id}.json`, "file");
  return Snapshot.parse(await readJsonOrNull(path));
}

async function backedTransition(id: string, current: Snapshot, next: Snapshot, restoring: boolean) {
  await writeBackup(id, current);
  try {
    await transition(current, next, restoring);
  } catch (cause) {
    if (!(cause instanceof AggregateError)) {
      await rm(join(antigravityPaths().backups, `${id}.json`), { force: true });
    }
    throw cause;
  }
}

export async function listAntigravityBackupIds(): Promise<string[]> {
  const path = await safeAntigravityPath("cc-settings/backups", "directory");
  if (!(await lstatOrNull(path))) return [];
  return (await readdir(path, { withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith(".json") && BACKUP_ID.test(entry.name.slice(0, -5)),
    )
    .map((entry) => entry.name.slice(0, -5))
    .sort()
    .reverse();
}

export async function restoreAntigravityCompensation(backupId: string): Promise<void> {
  await transition(await captureCurrent(), await readBackup(backupId), true);
}

export async function rollbackAntigravity(
  target: string | true,
  backupId = createInstallBackupId(),
) {
  const ids = await listAntigravityBackupIds();
  const matches =
    target === true
      ? ids.slice(0, 1)
      : BACKUP_ID.test(target)
        ? ids.filter((id) => id === target)
        : ids.filter((id) => id.includes(target));
  const [restoredBackup] = matches;
  if (!restoredBackup || matches.length !== 1) {
    throw new Error(
      `Expected one Antigravity backup matching ${target}. Available: ${ids.slice(0, 5).join(", ") || "none"}`,
    );
  }
  const current = await captureCurrent();
  const desired = await readBackup(restoredBackup);
  await backedTransition(backupId, current, desired, true);
  return { restoredBackup, compensationBackup: backupId };
}

export async function uninstallAntigravity(backupId = createInstallBackupId()): Promise<string> {
  const current = await captureCurrent();
  await backedTransition(backupId, current, { release: null }, false);
  return backupId;
}

export function dryRunAntigravity(): string[] {
  const { root, sentinel, backups } = antigravityPaths();
  const surfaces = antigravityCliAvailable()
    ? [
        `agy plugin validate and install → ${join(root, PLUGIN_PATH)}`,
        "Plugin includes skills, agents, rules, hooks and MCP servers.",
      ]
    : [
        "config/skills",
        "config/agents",
        "config/rules/darkroom-agents.md",
        "config/rules/darkroom-antigravity.md",
        "config/hooks.json",
        "config/mcp_config.json",
        RUNTIME_PATH,
      ].map((path) => join(root, path));
  return [
    ...surfaces,
    ...(isWindows() ? [] : [join(root, "antigravity-cli/settings.json")]),
    sentinel,
    backups,
  ];
}

export async function installAntigravity(
  sourceDir: string,
  version: string,
  backupId = createInstallBackupId(),
): Promise<string> {
  const current = await captureCurrent();
  if (!BACKUP_ID.test(backupId)) throw new Error(`Invalid Antigravity backup ID: ${backupId}`);
  const storage = releaseDir(backupId);
  await mkdir(dirname(storage), { recursive: true, mode: 0o700 });
  await mkdir(storage, { mode: 0o700 });
  try {
    const release = await prepareAntigravityRelease(sourceDir, version, backupId, storage);
    await backedTransition(backupId, current, { release }, false);
  } catch (cause) {
    if (!(cause instanceof AggregateError)) await rm(storage, { recursive: true, force: true });
    throw cause;
  }
  return backupId;
}

async function prepareAntigravityRelease(
  sourceDir: string,
  version: string,
  backupId: string,
  storage: string,
): Promise<Release> {
  const usePlugin = antigravityCliAvailable();
  const packagePath = usePlugin ? PLUGIN_PATH : RUNTIME_PATH;
  const bundle = join(storage, packagePath);
  const files = [packagePath];
  let hooks = {};
  let mcp = {};
  await buildAntigravityPackage(sourceDir, bundle, version);
  if (usePlugin) {
    await runAgy(["validate", bundle], true);
  } else {
    for (const dir of ["skills", "agents", "rules"]) {
      for (const entry of await readdir(join(bundle, dir), { withFileTypes: true })) {
        if (dir === "skills" && !entry.isDirectory()) continue;
        if (dir === "rules" && entry.name === "AGENTS.md") continue;
        const destination = `config/${dir}/${entry.name}`;
        await mkdir(dirname(join(storage, destination)), { recursive: true });
        await cp(join(bundle, dir, entry.name), join(storage, destination), { recursive: true });
        files.push(destination);
      }
    }
    const rule = `---\ntrigger: always_on\n---\n\n${await readFile(join(bundle, "rules/AGENTS.md"), "utf8")}`;
    const rulePath = "config/rules/darkroom-agents.md";
    assertAntigravityRuleSize(rulePath, rule);
    await writeFile(join(storage, rulePath), rule);
    files.push(rulePath);
    hooks = { darkroom: antigravityHookDefinition(join(antigravityPaths().root, RUNTIME_PATH)) };
    mcp = z
      .object({ mcpServers: z.record(z.string(), z.json()) })
      .parse(await readJsonOrNull(join(bundle, "mcp_config.json"))).mcpServers;
  }
  const owned = (values: unknown) => ({
    values: z.record(z.string(), z.json()).parse(values),
    createdFile: false,
    createdContainer: false,
  });
  return Release.parse({
    id: backupId,
    version,
    files: Object.fromEntries(
      await Promise.all(
        files.map(async (path) => [path, await unitDigest(join(storage, path))] as const),
      ),
    ),
    hooks: owned(hooks),
    mcp: owned(mcp),
    permissions: owned(await antigravityPermissionDeny(sourceDir)),
  });
}
