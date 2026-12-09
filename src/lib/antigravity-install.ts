import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { antigravityHookDefinition, antigravityStatusLineDefinition } from "./antigravity-hooks.ts";
import { assertAntigravityRuleSize, buildAntigravityPackage } from "./antigravity-package.ts";
import {
  antigravityPermissionDeny,
  PendingAntigravitySettings,
  planAntigravitySettings,
  planAntigravitySettingsRecovery,
} from "./antigravity-settings.ts";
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
import { createInstallBackupId, whichCommand } from "./platform.ts";

export function antigravityCliAvailable(): boolean {
  return whichCommand("agy") !== null;
}

const PENDING_PATH = "cc-settings/pending.json";
const STAGING_PATH = "cc-settings/pending-files";
const PendingTransition = z.object({
  before: Snapshot,
  after: Snapshot,
  settings: PendingAntigravitySettings,
});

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

async function placeLoose(
  relative: string,
  path: string,
  source: string | null,
  expected: string | undefined,
  mutated?: (present: boolean) => void,
): Promise<void> {
  const staging = await safeAntigravityPath(STAGING_PATH, "directory");
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(staging, "unit-"));
  try {
    // Keep partially copied or removed directories out of live configuration.
    const copy = join(scratch, "next");
    if (source !== null) {
      await mkdir(dirname(path), { recursive: true });
      await cp(source, copy, { recursive: true, force: false, errorOnExist: true });
    }
    await verifyLive(relative, path, expected);
    if (expected) {
      await rename(path, join(scratch, "old"));
      mutated?.(false);
    }
    if (source !== null) {
      await rename(copy, path);
      mutated?.(true);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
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

async function verifyLive(relative: string, path: string, expected: string | undefined) {
  await safeAntigravityPath(relative, "either");
  if (expected) await verifyCopy(path, expected, "managed file");
  else if (await lstatOrNull(path)) {
    throw new Error(`Antigravity destination appeared during setup: ${path}`);
  }
}

async function releaseCopy(release: Release | null, relative: string, label: string) {
  const digest = release?.files[relative];
  if (!release || !digest) return null;
  const path = await safeAntigravityPath(
    `cc-settings/releases/${release.id}/${relative}`,
    "either",
  );
  await verifyCopy(path, digest, label);
  return path;
}

async function validatePluginTransition(): Promise<void> {
  await safeAntigravityPath("config/import_manifest.json", "file");
  await safeAntigravityPath("config/config.json", "file");
  if (!antigravityCliAvailable()) {
    throw new Error("agy is required to change a managed Antigravity plugin");
  }
}

async function matchesRecordedFiles(path: string, copies: string[]): Promise<boolean> {
  const live = await lstatOrNull(path);
  if (live?.isFile()) {
    const digest = await unitDigest(path);
    for (const copy of copies) {
      if ((await lstatOrNull(copy))?.isFile() && (await unitDigest(copy)) === digest) return true;
    }
    return false;
  }
  if (!live?.isDirectory()) return false;
  const directories: string[] = [];
  for (const copy of copies) {
    if ((await lstatOrNull(copy))?.isDirectory()) directories.push(copy);
  }
  if (directories.length === 0) return false;
  for (const name of await readdir(path)) {
    const candidates = directories.map((dir) => join(dir, name));
    if (!(await matchesRecordedFiles(join(path, name), candidates))) return false;
  }
  return true;
}

async function clearPending(path: string): Promise<void> {
  const staging = await safeAntigravityPath(STAGING_PATH, "directory");
  await rm(staging, { recursive: true, force: true });
  await rm(path);
}

async function recoverPendingTransition(): Promise<void> {
  const path = await safeAntigravityPath(PENDING_PATH, "file");
  if (!(await lstatOrNull(path))) return;
  const { before, after, settings } = PendingTransition.parse(await readJsonOrNull(path));
  const active = await readAntigravityRelease();
  if (!Bun.deepEquals(active, before.release) && !Bun.deepEquals(active, after.release)) {
    throw new Error("Antigravity ownership changed during setup");
  }
  const oldFiles = before.release?.files ?? {};
  const newFiles = after.release?.files ?? {};
  const units = Object.keys({ ...oldFiles, ...newFiles });
  const restore: Array<() => Promise<void>> = [];
  for (const relative of units) {
    const destination = await safeAntigravityPath(relative, "either");
    const live = (await lstatOrNull(destination)) ? await unitDigest(destination) : undefined;
    const old = oldFiles[relative];
    const next = newFiles[relative];
    const plugin = relative === PLUGIN_PATH;
    if (!plugin && live === old) continue;
    if (plugin) await validatePluginTransition();
    const source = await releaseCopy(before.release, relative, "backup");
    if (live !== old && live !== next && (live !== undefined || (!plugin && old === next))) {
      const nextSource = plugin ? await releaseCopy(after.release, relative, "backup") : null;
      const copies = [source, nextSource].filter((copy) => copy !== null);
      if (!plugin || !(await matchesRecordedFiles(destination, copies))) {
        throw new Error(`Antigravity managed file differs from recorded ownership: ${destination}`);
      }
    }
    restore.push(async () => {
      if (plugin) {
        await verifyLive(relative, destination, live);
        // Agy also clears registrations whose plugin directory is missing.
        if (live !== old || source === null) await runAgy(["uninstall", ANTIGRAVITY_PLUGIN]);
        if (source !== null) await replacePlugin(source, before.enabled);
      } else {
        await placeLoose(relative, destination, source, live);
      }
      await verifyLive(relative, destination, old);
    });
  }
  restore.push(...(await planAntigravitySettingsRecovery(settings)));
  for (const apply of restore) await apply();
  await saveRelease(before.release);
  await clearPending(path);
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
    const old = await releaseCopy(previous, relative, "backup");
    if (oldHash) {
      await verifyCopy(destination, oldHash, "managed file");
    } else if (await lstatOrNull(destination)) {
      if (relative === PLUGIN_PATH || relative === RUNTIME_PATH || restoring) {
        throw new Error(`Antigravity destination is user-owned: ${destination}`);
      }
      console.log(`Preserved user Antigravity path: ${destination}`);
      delete nextFiles[relative];
      continue;
    }
    const source = await releaseCopy(next, relative, "package file");
    if (relative === PLUGIN_PATH || oldHash !== nextHash) {
      units.push({ relative, destination, old, next: source });
    }
  }
  if (changedPaths.has(PLUGIN_PATH)) await validatePluginTransition();

  const settings = await planAntigravitySettings(
    previous,
    {
      hooks: next?.hooks.values ?? {},
      mcp: next?.mcp.values ?? {},
      permissions: next?.permissions.values ?? {},
      statusLine: next?.statusLine?.values ?? {},
    },
    restoring,
  );
  const installed = next && {
    ...next,
    files: nextFiles,
    hooks: settings.hooks.owned,
    mcp: settings.mcp.owned,
    permissions: settings.permissions.owned,
    statusLine: settings.statusLine,
  };
  const enabled = desired.enabled ?? current.enabled;
  const pending = await safeAntigravityPath(PENDING_PATH, "file");
  await atomicWriteJson(
    pending,
    {
      before: current,
      after: { release: installed, enabled },
      settings: {
        hooks: settings.hooks.change,
        mcp: settings.mcp.change,
        permissions: settings.permissions.change,
      },
    } satisfies z.infer<typeof PendingTransition>,
    0o600,
  );
  const undo: Array<() => Promise<void>> = [];
  try {
    for (const unit of units) {
      const previousDigest = previousFiles[unit.relative];
      const expected = nextFiles[unit.relative];
      if (unit.relative === PLUGIN_PATH) {
        await verifyLive(unit.relative, unit.destination, previousDigest);
        undo.push(async () => {
          if (unit.old === null) await runAgy(["uninstall", ANTIGRAVITY_PLUGIN]);
          else await replacePlugin(unit.old, current.enabled);
          await verifyLive(unit.relative, unit.destination, previousDigest);
        });
        await replacePlugin(unit.next, enabled);
      } else {
        let live = previousDigest;
        const recordMutation = (present: boolean) => {
          live = present ? expected : undefined;
        };
        try {
          await placeLoose(
            unit.relative,
            unit.destination,
            unit.next,
            previousDigest,
            recordMutation,
          );
        } finally {
          if (live !== previousDigest) {
            undo.push(() => placeLoose(unit.relative, unit.destination, unit.old, live));
          }
        }
      }
      if (expected) await verifyCopy(unit.destination, expected, "installed file");
    }
    for (const setting of [settings.hooks, settings.mcp, settings.permissions]) {
      await setting.apply();
      undo.push(setting.undo);
    }
    await saveRelease(installed);
  } catch (cause) {
    const failures = [cause];
    for (const restore of undo.reverse()) {
      try {
        await restore();
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length === 1) {
      try {
        await clearPending(pending);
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
  try {
    await clearPending(pending);
  } catch (cause) {
    throw new AggregateError([cause], `Antigravity recovery record remains at ${pending}`);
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
  await recoverPendingTransition();
  await transition(await captureCurrent(), await readBackup(backupId), true);
}

export async function rollbackAntigravity(
  target: string | true,
  backupId = createInstallBackupId(),
) {
  await recoverPendingTransition();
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

export async function uninstallAntigravity(backupId?: string): Promise<string | null> {
  await recoverPendingTransition();
  const current = await captureCurrent();
  if (!current.release) {
    if (backupId) await writeBackup(backupId, current);
    return backupId ?? null;
  }
  const id = backupId ?? createInstallBackupId();
  await backedTransition(id, current, { release: null }, false);
  return id;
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
  return [...surfaces, join(root, "antigravity-cli/settings.json"), sentinel, backups];
}

export async function installAntigravity(
  sourceDir: string,
  version: string,
  backupId = createInstallBackupId(),
): Promise<string> {
  await recoverPendingTransition();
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
  const installRoot = join(antigravityPaths().root, packagePath);
  await buildAntigravityPackage(sourceDir, bundle, version, installRoot);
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
    hooks = { darkroom: antigravityHookDefinition(installRoot) };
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
    repo_path: resolve(sourceDir),
    files: Object.fromEntries(
      await Promise.all(
        files.map(async (path) => [path, await unitDigest(join(storage, path))] as const),
      ),
    ),
    hooks: owned(hooks),
    mcp: owned(mcp),
    permissions: owned(await antigravityPermissionDeny(sourceDir)),
    statusLine: owned({ statusLine: antigravityStatusLineDefinition(installRoot) }),
  });
}
