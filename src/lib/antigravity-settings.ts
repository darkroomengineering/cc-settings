import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type OwnedSettings, type Release, safeAntigravityPath } from "./antigravity-state.ts";
import { assertRuntimeSourceFile } from "./codex-install-state.ts";
import { atomicWriteString, readJsonOrNull } from "./json-io.ts";
import { isWindows } from "./platform.ts";

type Json = z.infer<ReturnType<typeof z.json>>;
const jsonObject = z.record(z.string(), z.json());
type JsonObject = Record<string, Json>;
type Surface = "hooks" | "mcp" | "permissions";
type SharedValues = Record<Surface, JsonObject>;

const sharedPaths = {
  hooks: "config/hooks.json",
  mcp: "config/mcp_config.json",
  permissions: "antigravity-cli/settings.json",
} as const;

export async function antigravityPermissionDeny(sourceDir: string): Promise<JsonObject> {
  if (isWindows()) return {};
  const permissionsFile = "config/30-permissions.json";
  await assertRuntimeSourceFile(sourceDir, permissionsFile);
  const config = z
    .object({ permissions: z.object({ deny: z.array(z.string()) }) })
    .parse(await readJsonOrNull(join(sourceDir, permissionsFile)));
  const prefixes = config.permissions.deny.flatMap((rule) => {
    const match = /^Bash\(([\w.-]+(?: [\w./-]+)*):\*\)$/.exec(rule);
    return match ? [`command(${match[1]})`] : [];
  });
  return Object.fromEntries(prefixes.map((rule) => [rule, true]));
}

const readText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
};

interface PlannedSettings {
  owned: OwnedSettings;
  change: z.infer<typeof SettingsChange> | null;
  apply(): Promise<void>;
  undo(): Promise<void>;
}

const SettingsChange = z.object({
  before: z.string().nullable(),
  after: z.string().nullable(),
  mode: z.number().int().min(0).max(0o777).optional(),
});

export const PendingAntigravitySettings = z.object({
  hooks: SettingsChange.nullable(),
  mcp: SettingsChange.nullable(),
  permissions: SettingsChange.nullable(),
});

async function replaceSettings(
  path: string,
  before: string | null,
  after: string | null,
  mode?: number,
): Promise<void> {
  if (before === after) return;
  if ((await readText(path)) !== before)
    throw new Error(`Antigravity settings changed during setup: ${path}`);
  if (after === null) {
    await rm(path);
  } else {
    await mkdir(dirname(path), { recursive: true });
    await atomicWriteString(path, after, mode);
  }
}

export async function planAntigravitySettingsRecovery(
  settings: z.infer<typeof PendingAntigravitySettings>,
): Promise<Array<() => Promise<void>>> {
  const restore: Array<() => Promise<void>> = [];
  for (const surface of ["hooks", "mcp", "permissions"] as const) {
    const change = settings[surface];
    if (!change) continue;
    const path = await safeAntigravityPath(sharedPaths[surface], "file");
    const live = await readText(path);
    if (live === change.before) continue;
    if (live !== change.after) {
      throw new Error(`Antigravity settings changed during setup: ${path}`);
    }
    restore.push(() => replaceSettings(path, change.after, change.before, change.mode));
  }
  return restore;
}

async function planSettings(
  surface: Surface,
  previous: OwnedSettings | undefined,
  desired: JsonObject,
  restoring: boolean,
): Promise<PlannedSettings> {
  const unchanged = async () => {};
  if (!Object.keys(desired).length && !Object.keys(previous?.values ?? {}).length) {
    return {
      owned: { values: {}, createdFile: false, createdContainer: false },
      change: null,
      apply: unchanged,
      undo: unchanged,
    };
  }
  const path = await safeAntigravityPath(sharedPaths[surface], "file");
  const original = await readText(path);
  const document = original === null ? {} : jsonObject.parse(JSON.parse(original));
  const container =
    surface === "permissions" ? "permissions" : surface === "mcp" ? "mcpServers" : null;
  const nested = container
    ? Object.hasOwn(document, container)
      ? jsonObject.parse(document[container])
      : {}
    : document;
  const deny =
    surface === "permissions" && Object.hasOwn(nested, "deny")
      ? z.array(z.string()).parse(nested.deny)
      : [];
  const existing: JsonObject =
    surface === "permissions"
      ? Object.fromEntries(deny.map((rule) => [rule, true]))
      : { ...nested };

  for (const [key, value] of Object.entries(previous?.values ?? {})) {
    if (Object.hasOwn(existing, key) && !Bun.deepEquals(existing[key], value)) {
      throw new Error(`Antigravity managed entry was edited: ${path} (${key})`);
    }
    delete existing[key];
  }

  const values: JsonObject = {};
  for (const [key, value] of Object.entries(desired)) {
    if (Object.hasOwn(existing, key)) {
      if (restoring) throw new Error(`Antigravity rollback would replace ${path} (${key})`);
      console.log(`Preserved user Antigravity entry: ${path} (${key})`);
      continue;
    }
    Object.defineProperty(values, key, { value, enumerable: true });
  }

  const createdFile = previous?.createdFile || original === null;
  const createdContainer =
    previous?.createdContainer || (container !== null && !Object.hasOwn(document, container));
  const createdDeny =
    surface === "permissions" && (previous?.createdDeny || !Object.hasOwn(nested, "deny"));
  const updated = { ...existing, ...values };
  let next: JsonObject;
  if (surface === "permissions") {
    const remainingDeny = deny.filter((rule) => !Object.hasOwn(previous?.values ?? {}, rule));
    const nextDeny = [...remainingDeny, ...Object.keys(values)];
    const permissions: JsonObject = { ...nested, deny: nextDeny };
    if (!nextDeny.length && createdDeny) delete permissions.deny;
    next = { ...document, permissions };
    if (!Object.keys(permissions).length && createdContainer) delete next.permissions;
  } else if (container) {
    next = { ...document, [container]: updated };
    if (!Object.keys(updated).length && createdContainer) delete next[container];
  } else {
    next = updated;
  }
  const encoded = Bun.deepEquals(next, document)
    ? original
    : createdFile && !Object.keys(next).length
      ? null
      : `${JSON.stringify(next, null, 2)}\n`;
  const mode = original !== null && encoded === null ? (await stat(path)).mode & 0o777 : undefined;
  return {
    owned: { values, createdFile, createdContainer, ...(createdDeny && { createdDeny }) },
    change: original === encoded ? null : { before: original, after: encoded, mode },
    apply: () => replaceSettings(path, original, encoded),
    undo: () => replaceSettings(path, encoded, original, mode),
  };
}

export async function planAntigravitySettings(
  previous: Release | null,
  desired: SharedValues,
  restoring: boolean,
) {
  return {
    hooks: await planSettings("hooks", previous?.hooks, desired.hooks, restoring),
    mcp: await planSettings("mcp", previous?.mcp, desired.mcp, restoring),
    permissions: await planSettings(
      "permissions",
      previous?.permissions,
      desired.permissions,
      restoring,
    ),
  };
}
