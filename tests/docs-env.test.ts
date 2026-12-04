import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Settings } from "../src/schemas/settings.ts";

const ROOT = join(import.meta.dir, "..");
const CONFIG = join(ROOT, "config");
const doc = readFileSync(join(ROOT, "docs", "settings-reference.md"), "utf8");
const section = doc.split(/^### `env`\r?$/m)[1]?.split(/^#{1,3} /m)[0] ?? "";
const rows = [...section.matchAll(/^\| `([^`]+)` \|([^|\r\n]*)\|/gm)];
const configured = readdirSync(CONFIG)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .flatMap((file) => {
    const fragment: { env?: unknown } = JSON.parse(readFileSync(join(CONFIG, file), "utf8"));
    const env = Settings.shape.env.parse(fragment.env);
    return Object.entries(env ?? {}).map(([key, value]) => ({ file, key, value }));
  });

describe("docs/settings-reference.md environment table", () => {
  test("lists every environment key in config fragments", () => {
    const documented = new Set(rows.map((row) => row[1]));
    const missing = configured
      .filter(({ key }) => !documented.has(key))
      .map(({ file, key }) => `config/${file}: ${key}`);
    expect(missing).toEqual([]);
  });

  test("matches the config value wherever the table shows one", () => {
    const mismatches = configured.flatMap(({ file, key, value }) => {
      const expected = `\`${value}\``;
      return rows
        .filter((row) => row[1] === key)
        .map((row) => row[2]?.trim())
        .filter((cell) => cell && cell !== expected)
        .map((cell) => `config/${file}: ${key} expects ${expected}, found ${cell}`);
    });
    expect(mismatches).toEqual([]);
  });
});
