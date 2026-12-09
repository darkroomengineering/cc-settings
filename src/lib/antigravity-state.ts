import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { lstatOrNull, SHARED_BACKUP_ID } from "./codex-install-state.ts";
import { readJsonOrNull } from "./json-io.ts";

export const ANTIGRAVITY_PLUGIN = "darkroom";
export const PLUGIN_PATH = `config/plugins/${ANTIGRAVITY_PLUGIN}`;
export const RUNTIME_PATH = "config/cc-settings-runtime";
export const BACKUP_ID = SHARED_BACKUP_ID;
const UNIT_PATH =
  /^config\/(?:plugins\/darkroom|cc-settings-runtime|skills\/[a-z0-9-]+|agents\/[a-z0-9-]+\.md|rules\/darkroom-(?:agents|antigravity)\.md)$/;

const OwnedSettings = z.object({
  values: z.record(z.string(), z.json()),
  createdFile: z.boolean(),
  createdContainer: z.boolean(),
  createdDeny: z.boolean().optional(),
});

export const Release = z.object({
  id: z.string().regex(BACKUP_ID),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  repo_path: z.string().min(1).optional(),
  files: z.record(z.string().regex(UNIT_PATH), z.string().regex(/^[\da-f]{64}$/)),
  hooks: OwnedSettings,
  mcp: OwnedSettings,
  permissions: OwnedSettings,
  statusLine: OwnedSettings.optional(),
});
export type Release = z.infer<typeof Release>;
export type OwnedSettings = z.infer<typeof OwnedSettings>;

export const Snapshot = z.object({
  release: Release.nullable(),
  enabled: z.boolean().optional(),
});
export type Snapshot = z.infer<typeof Snapshot>;

export function antigravityPaths() {
  const home = homedir();
  const root = join(home, ".gemini");
  const state = join(root, "cc-settings");
  return {
    root,
    state,
    sentinel: join(state, "installed.json"),
    backups: join(state, "backups"),
    releases: join(state, "releases"),
    lock: join(state, "install.lock"),
  };
}

export async function safeAntigravityPath(
  path: string,
  leaf: "file" | "directory" | "either",
): Promise<string> {
  if (
    path.split("/").some((part) => !part || part === "." || part === ".." || /[\\:]/.test(part))
  ) {
    throw new Error(`Invalid Antigravity relative path: ${path}`);
  }
  let current = antigravityPaths().root;
  const parts = ["", ...path.split("/")];
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const metadata = await lstatOrNull(current);
    if (!metadata) break;
    const type = index === parts.length - 1 ? leaf : "directory";
    if (
      metadata.isSymbolicLink() ||
      (type !== "file" && !metadata.isDirectory() && !(type === "either" && metadata.isFile())) ||
      (type === "file" && !metadata.isFile())
    ) {
      throw new Error(`Unsafe Antigravity path: ${current}`);
    }
  }
  return join(antigravityPaths().root, path);
}

export async function readAntigravityRelease(): Promise<Release | null> {
  const path = await safeAntigravityPath("cc-settings/installed.json", "file");
  return Release.nullable().parse(await readJsonOrNull(path));
}

export async function validateAntigravityStatePaths(): Promise<void> {
  for (const path of ["cc-settings", "cc-settings/releases", "cc-settings/backups"]) {
    await safeAntigravityPath(path, "directory");
  }
  await safeAntigravityPath("cc-settings/install.lock", "file");
  await safeAntigravityPath("cc-settings/install.lock.guard", "file");
}

export async function unitDigest(path: string): Promise<string> {
  const metadata = await lstat(path);
  const hash = new Bun.CryptoHasher("sha256");
  if (metadata.isFile())
    return hash
      .update("file\0")
      .update(await readFile(path))
      .digest("hex");
  if (!metadata.isDirectory()) throw new Error(`Unsafe Antigravity artifact: ${path}`);
  for (const name of (await readdir(path)).sort()) {
    hash.update(JSON.stringify([name, await unitDigest(join(path, name))]));
  }
  return hash.update("directory").digest("hex");
}
