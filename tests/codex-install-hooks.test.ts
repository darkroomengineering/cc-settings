import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  copySourceFixture,
  expectPathsExact,
  expectSuccess,
  INSTALL_TIMEOUT_MS,
  REPO,
  runCodex,
  snapshotPaths,
} from "./support/codex-install.ts";
import { prependTestPath } from "./support/portable-process.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("Codex installer lifecycle", () => {
  describe("user-level hooks.json", () => {
    interface HookHandler {
      command: string;
      commandWindows: string;
    }
    const handlersOf = (file: string): Array<[string, HookHandler]> => {
      const parsed = JSON.parse(file) as {
        hooks: Record<string, Array<{ hooks: HookHandler[] }>>;
      };
      return Object.entries(parsed.hooks).flatMap(([event, groups]) =>
        groups.flatMap((group) =>
          group.hooks.map((hook) => [event, hook] as [string, HookHandler]),
        ),
      );
    };
    const sha = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const sentinelOf = async (
      codexHome: string,
    ): Promise<{ managed_hook_entries_hash?: string; managed_hooks_hash?: string }> =>
      JSON.parse(await readFile(join(codexHome, ".cc-settings-version"), "utf8"));
    const retimeoutHook = async (source: string): Promise<void> => {
      const path = join(source, "codex", "hooks.json");
      await writeFile(
        path,
        (await readFile(path, "utf8")).replace('"timeout": 5,', '"timeout": 6,'),
      );
    };

    test("writes the plugin hooks with absolute managed-source paths and records no hook hash", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-user-hooks-"));
      try {
        expectSuccess(await runCodex(home));
        const codexHome = join(home, ".codex");
        const written = await readFile(join(codexHome, "hooks.json"), "utf8");
        const template = await readFile(join(REPO, "codex", "hooks.json"), "utf8");
        const expected = handlersOf(template);
        const actual = handlersOf(written);

        expect(actual.length).toBe(3);
        expect(actual.map(([event]) => event)).toEqual(expected.map(([event]) => event));
        // The installer swaps only $PLUGIN_ROOT, so the template's forward-slash tail stays (mixed separators on Windows).
        const script = `${join(codexHome, "darkroom", "source")}/src/scripts/codex-hook.ts`;
        for (const [index, [, hook]] of actual.entries()) {
          const [, original] = expected[index] as [string, HookHandler];
          const bunfig = `${join(codexHome, "darkroom", "source")}/src/bunfig.toml`;
          const flags = `--no-env-file --config="${bunfig}"`;
          // `command` runs the installer's own Bun by absolute path; commandWindows keeps bare bun.
          const runtime = `"${process.execPath}" ${flags}`;
          expect(hook.command).toBe(
            original.command
              .replace(/^bun /, `${runtime} `)
              .replace("$PLUGIN_ROOT/src/scripts/codex-hook.ts", script),
          );
          expect(hook.command.startsWith(`"${process.execPath}" --no-env-file `)).toBe(true);
          expect(hook.command).toContain(`${runtime} "${script}"`);
          expect(hook.commandWindows.startsWith(`bun ${flags} `)).toBe(true);
          expect(existsSync(bunfig)).toBe(true);
          expect(hook.commandWindows).toContain(script);
        }
        expect(written).not.toContain("PLUGIN_ROOT");
        expect(existsSync(script)).toBe(true);
        expect((await sentinelOf(codexHome)).managed_hook_entries_hash).toBeUndefined();
        expect((await sentinelOf(codexHome)).managed_hooks_hash).toBeUndefined();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("the hook command serializer refuses unquoted placeholders and unsafe paths", async () => {
      const { serializeUserHooks } = await import("../src/lib/codex-plugin.ts");
      const template = (command: string) =>
        JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command }] }] } });
      const ok = serializeUserHooks(
        template('bun "$PLUGIN_ROOT/x.ts"'),
        "/safe/source",
        "/opt/bun/bin/bun",
      );
      expect(ok).toContain(
        '\\"/opt/bun/bin/bun\\" --no-env-file --config=\\"/safe/source/src/bunfig.toml\\" \\"/safe/source/x.ts\\"',
      );
      expect(() => serializeUserHooks(template("bun $PLUGIN_ROOT/x.ts"), "/safe/source")).toThrow(
        /quote PLUGIN_ROOT/,
      );
      expect(() =>
        serializeUserHooks(template('node "$PLUGIN_ROOT/x.ts"'), "/safe/source"),
      ).toThrow(/must run bun/);
      for (const bad of ['/a"b', "/a$b", "/a`b", "/a%b", "/a\nb", "/a\u201Cb"]) {
        expect(() => serializeUserHooks(template('bun "$PLUGIN_ROOT/x.ts"'), bad)).toThrow(
          /cannot be used in a hook command/,
        );
      }
    });

    test("the installed command starts with the quoted Bun path and commandWindows keeps bare bun", async () => {
      const { serializeUserHooks } = await import("../src/lib/codex-plugin.ts");
      const template = JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: 'bun "$PLUGIN_ROOT/x.ts"',
                  commandWindows: 'bun "%PLUGIN_ROOT%/x.ts"',
                },
              ],
            },
          ],
        },
      });
      const parsed = JSON.parse(
        serializeUserHooks(template, "/safe/source", "/opt/my bun/bin/bun"),
      ) as {
        hooks: { Stop: Array<{ hooks: Array<{ command: string; commandWindows: string }> }> };
      };
      const handler = parsed.hooks.Stop[0]?.hooks[0];
      expect(handler?.command.startsWith('"/opt/my bun/bin/bun" --no-env-file ')).toBe(true);
      expect(handler?.commandWindows.startsWith("bun --no-env-file ")).toBe(true);
      const defaulted = JSON.parse(serializeUserHooks(template, "/safe/source")) as typeof parsed;
      expect(defaulted.hooks.Stop[0]?.hooks[0]?.command.startsWith(`"${process.execPath}" `)).toBe(
        true,
      );
    });

    test("a Bun path that could end the quoted string or that OWNED_RUNNER would not recognise is rejected", async () => {
      const { serializeUserHooks } = await import("../src/lib/codex-plugin.ts");
      const template = JSON.stringify({
        hooks: {
          SessionEnd: [{ hooks: [{ type: "command", command: 'bun "$PLUGIN_ROOT/x.ts"' }] }],
        },
      });
      for (const bad of [
        '/a"b/bun',
        "/a$b/bun",
        "/a`b/bun",
        "/a%b/bun",
        "/a\nb/bun",
        "/a\u201Cb/bun",
        "bun",
        "bin/bun",
        "/usr/bin/node",
        "/opt/bun/",
      ]) {
        expect(() => serializeUserHooks(template, "/safe/source", bad)).toThrow(
          /Bun executable path cannot be used/,
        );
      }
    });

    test("an install over groups written with bare bun replaces them and uninstall removes the new form", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-bare-bun-hooks-"));
      try {
        const source = join(home, ".codex", "darkroom", "source");
        const runner = join(source, "src", "scripts", "codex-hook.ts");
        const bare = (command: string) => ({ hooks: [{ type: "command", command }] });
        const foreign = bare("echo mine");
        const seed = {
          hooks: {
            UserPromptSubmit: [
              bare(
                `bun --no-env-file --config="${source}/src/bunfig.toml" "${runner}" "src/hooks/delegation-detector.ts"`,
              ),
            ],
            PreToolUse: [
              foreign,
              bare(`bun --no-env-file "${runner}" "src/hooks/safety-net.ts"`),
              bare(
                `bun --no-env-file --config="${source}/src/bunfig.toml" "${runner}" "src/hooks/safety-net.ts"`,
              ),
              // The new form written by an install that used another Bun.
              bare(
                `"/other/place/bin/bun" --no-env-file --config="${source}/src/bunfig.toml" "${runner}" "src/hooks/safety-net.ts"`,
              ),
              {
                hooks: [
                  {
                    type: "command",
                    command: `"/other/place/bin/bun" --no-env-file --config="${source}/src/bunfig.toml" "${runner}" "src/hooks/safety-net.ts"`,
                    commandWindows: `"C:\\Users\\x\\.bun\\bin\\bun.exe" --no-env-file --config="${source}/src/bunfig.toml" "${runner}" "src/hooks/safety-net.ts"`,
                  },
                ],
              },
            ],
          },
        };
        const codexHome = await seedForeign(home, seed);
        expectSuccess(await runCodex(home));
        const merged = await readDoc(codexHome);
        const staleLeft = Object.values(merged.hooks)
          .flat()
          .flatMap((group) => group.hooks)
          .filter((hook) => hook.command.includes("codex-hook.ts"))
          .filter((hook) => !hook.command.startsWith(`"${process.execPath}" --no-env-file`));
        expect(staleLeft).toEqual([]);
        expect(merged.hooks.UserPromptSubmit ?? []).toEqual([]);
        expect(merged.hooks.PreToolUse?.[0]).toEqual(foreign);
        const template = JSON.parse(
          await readFile(join(REPO, "codex", "hooks.json"), "utf8"),
        ) as HooksDoc;
        expect(ownedCount(merged)).toBe(Object.values(template.hooks).flat().length);

        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(JSON.parse(await readFile(join(codexHome, "hooks.json"), "utf8"))).toEqual({
          hooks: { PreToolUse: [foreign] },
        });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    const programaFile = (): Record<string, unknown> => ({
      hooks: Object.fromEntries(
        [
          ["Notification", "notification"],
          ["SessionEnd", "session-end"],
          ["SessionStart", "session-start"],
          ["Stop", "stop"],
          ["UserPromptSubmit", "prompt-submit"],
        ].map(([event, name]) => [
          event,
          [
            {
              hooks: [
                {
                  command: `[ -n "$PROGRAMA_SURFACE_ID" ] && command -v programa >/dev/null 2>&1 && programa codex-hook ${name} || echo '{}'`,
                  timeout: 10,
                  type: "command",
                },
              ],
            },
          ],
        ]),
      ),
    });
    type HooksDoc = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const readDoc = async (codexHome: string): Promise<HooksDoc> =>
      JSON.parse(await readFile(join(codexHome, "hooks.json"), "utf8"));
    const seedForeign = async (home: string, doc: unknown = programaFile()): Promise<string> => {
      const codexHome = join(home, ".codex");
      await mkdir(codexHome, { recursive: true });
      await writeFile(join(codexHome, "hooks.json"), `${JSON.stringify(doc, null, 2)}\n`);
      return codexHome;
    };
    const ownedCount = (doc: HooksDoc): number =>
      Object.values(doc.hooks)
        .flat()
        .filter((group) => group.hooks.every((hook) => hook.command.includes("codex-hook.ts")))
        .length;

    test("merges into a hooks.json another tool owns: foreign groups stay first and unchanged", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-foreign-hooks-"));
      try {
        const original = programaFile() as unknown as HooksDoc;
        const codexHome = await seedForeign(home);
        expectSuccess(await runCodex(home));
        const merged = await readDoc(codexHome);
        for (const [event, groups] of Object.entries(original.hooks)) {
          expect(merged.hooks[event]?.[0]).toEqual(groups[0]);
          for (const added of merged.hooks[event]?.slice(1) ?? []) {
            expect(added.hooks.every((hook) => hook.command.includes("codex-hook.ts"))).toBe(true);
          }
        }
        expect(merged.hooks.PreToolUse?.length).toBeGreaterThan(0);
        expect(ownedCount(merged)).toBeGreaterThan(0);
        expect(merged.hooks.SessionEnd?.length).toBeGreaterThan(1);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("reinstall is idempotent and does not duplicate groups", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-idem-hooks-"));
      try {
        const codexHome = await seedForeign(home);
        expectSuccess(await runCodex(home));
        const first = await readFile(join(codexHome, "hooks.json"), "utf8");
        expectSuccess(await runCodex(home));
        expect(await readFile(join(codexHome, "hooks.json"), "utf8")).toBe(first);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("a reinstall picks up changed hook content in place", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-own-hooks-"));
      try {
        const source = await copySourceFixture(home);
        const codexHome = await seedForeign(home);
        expectSuccess(await runCodex(home, [], "codex", {}, source));
        const first = await readFile(join(codexHome, "hooks.json"), "utf8");
        await retimeoutHook(source);
        expectSuccess(await runCodex(home, [], "codex", {}, source));
        const second = await readFile(join(codexHome, "hooks.json"), "utf8");
        expect(second).not.toBe(first);
        expect(second).toContain('"timeout": 6');
        expect(ownedCount(JSON.parse(second))).toBe(ownedCount(JSON.parse(first)));
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("uninstall and the light profile remove only our groups and keep the foreign file", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-remove-hooks-"));
      try {
        const original = programaFile();
        const codexHome = await seedForeign(home, original);
        const hooksPath = join(codexHome, "hooks.json");
        expectSuccess(await runCodex(home));
        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual(original);

        expectSuccess(await runCodex(home));
        expectSuccess(await runCodex(home, ["--light"]));
        expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual(original);
        expect((await sentinelOf(codexHome)).managed_hook_entries_hash).toBeUndefined();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("near-miss foreign handlers survive install and uninstall", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-nearmiss-hooks-"));
      try {
        const runner = join(
          home,
          ".codex",
          "darkroom",
          "source",
          "src",
          "scripts",
          "codex-hook.ts",
        );
        const handler = (extra: Record<string, string>) => ({
          hooks: [{ type: "command", command: "", ...extra }],
        });
        const original = {
          hooks: {
            Stop: [
              handler({ command: `my-wrapper "${runner}"` }),
              handler({ command: `bun "${runner}.backup" x` }),
              handler({ command: "echo mine", commandWindows: `bun --no-env-file "${runner}" x` }),
              handler({ command: `bun --no-env-file "${runner}" x`, commandWindows: "echo mine" }),
            ],
          },
        };
        const codexHome = await seedForeign(home, original);
        expectSuccess(await runCodex(home));
        const merged = await readDoc(codexHome);
        expect(merged.hooks.Stop?.slice(0, 4)).toEqual(original.hooks.Stop);
        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(JSON.parse(await readFile(join(codexHome, "hooks.json"), "utf8"))).toEqual(original);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("light install and uninstall never read an unmergeable hooks.json", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-light-hooks-"));
      try {
        const codexHome = join(home, ".codex");
        await mkdir(codexHome, { recursive: true });
        await writeFile(join(codexHome, "hooks.json"), "{nope");
        expectSuccess(await runCodex(home, ["--light"]));
        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(await readFile(join(codexHome, "hooks.json"), "utf8")).toBe("{nope");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("a light-profile rollback never reads an unmergeable hooks.json", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-light-rollback-hooks-"));
      try {
        const codexHome = join(home, ".codex");
        expectSuccess(await runCodex(home, ["--light"]));
        expectSuccess(await runCodex(home, ["--light"]));
        await writeFile(join(codexHome, "hooks.json"), "{nope");
        expectSuccess(await runCodex(home, ["--rollback"]));
        expect(await readFile(join(codexHome, "hooks.json"), "utf8")).toBe("{nope");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("with no hooks file, install creates it and uninstall deletes it", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-own-file-hooks-"));
      try {
        const hooksPath = join(home, ".codex", "hooks.json");
        expectSuccess(await runCodex(home));
        expect(existsSync(hooksPath)).toBe(true);
        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(existsSync(hooksPath)).toBe(false);

        expectSuccess(await runCodex(home));
        expectSuccess(await runCodex(home, ["--light"]));
        expect(existsSync(hooksPath)).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("a hooks.json it cannot merge into stops the install before any write", async () => {
      const cases: Array<[string, (codexHome: string) => Promise<void>]> = [
        ["invalid JSON", (c) => writeFile(join(c, "hooks.json"), "{nope")],
        ["array root", (c) => writeFile(join(c, "hooks.json"), "[]")],
        ["hooks not an object", (c) => writeFile(join(c, "hooks.json"), '{"hooks":[]}')],
        ["event not an array", (c) => writeFile(join(c, "hooks.json"), '{"hooks":{"Stop":{}}}')],
        ["group without hooks", (c) => writeFile(join(c, "hooks.json"), '{"hooks":{"Stop":[{}]}}')],
        [
          "mixed group",
          (c) =>
            writeFile(
              join(c, "hooks.json"),
              JSON.stringify({
                hooks: {
                  Stop: [
                    {
                      hooks: [
                        { type: "command", command: "echo hi" },
                        {
                          type: "command",
                          command: `bun --no-env-file "${join(c, "darkroom", "source", "src", "scripts", "codex-hook.ts")}" x`,
                        },
                      ],
                    },
                  ],
                },
              }),
            ),
        ],
        [
          "symlink",
          async (c) => {
            await writeFile(join(c, "real.json"), "{}");
            await symlink(join(c, "real.json"), join(c, "hooks.json"));
          },
        ],
      ];
      for (const [label, setup] of cases) {
        const home = await mkdtemp(join(tmpdir(), "cc-codex-badhooks-"));
        try {
          const codexHome = join(home, ".codex");
          await mkdir(codexHome, { recursive: true });
          await setup(codexHome);
          const before = new Set(await readdir(codexHome));
          const result = await runCodex(home);
          expect(result.exitCode, label).not.toBe(0);
          expect(`${result.stdout}\n${result.stderr}`, label).toContain(
            join(codexHome, "hooks.json"),
          );
          expect(new Set(await readdir(codexHome)), label).toEqual(before);
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      }
    });

    test("a sentinel that still carries a hook hash loads, and a reinstall drops the key", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-upgrade-hooks-"));
      try {
        const codexHome = join(home, ".codex");
        expectSuccess(await runCodex(home));
        const current = await readFile(join(codexHome, "hooks.json"), "utf8");
        const sentinelPath = join(codexHome, ".cc-settings-version");
        const sentinel = JSON.parse(await readFile(sentinelPath, "utf8"));
        await writeFile(
          sentinelPath,
          `${JSON.stringify({ ...sentinel, managed_hook_entries_hash: sha("entries"), managed_hooks_hash: sha(current) }, null, 2)}\n`,
        );
        expectSuccess(await runCodex(home));
        expect(await readFile(join(codexHome, "hooks.json"), "utf8")).toBe(current);
        const upgraded = await sentinelOf(codexHome);
        expect(upgraded.managed_hook_entries_hash).toBeUndefined();
        expect(upgraded.managed_hooks_hash).toBeUndefined();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("groups written under another CODEX_HOME are replaced on install and removed on uninstall", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-moved-hooks-"));
      try {
        const oldGroup = (runner: string) => ({
          hooks: [
            {
              type: "command",
              command: `bun --no-env-file "${runner}" "src/hooks/safety-net.ts"`,
              commandWindows: `bun --no-env-file "${runner}" "src/hooks/safety-net.ts"`,
            },
          ],
        });
        const configured = (root: string) => ({
          hooks: [
            {
              type: "command",
              command: `bun --no-env-file --config="${root}/src/bunfig.toml" "${root}/src/scripts/codex-hook.ts" "src/hooks/safety-net.ts"`,
            },
          ],
        });
        const foreign = { hooks: [{ type: "command", command: "echo mine" }] };
        const seed = {
          hooks: {
            PreToolUse: [
              foreign,
              oldGroup("/old/home/.codex/darkroom/source/src/scripts/codex-hook.ts"),
              oldGroup("C:\\old\\.codex\\darkroom\\source/src/scripts/codex-hook.ts"),
              configured("/older/home/.codex/darkroom/source"),
            ],
          },
        };
        const codexHome = await seedForeign(home, seed);
        expectSuccess(await runCodex(home));
        const merged = await readDoc(codexHome);
        const text = JSON.stringify(merged);
        expect(text).not.toContain("/old/home");
        expect(text).not.toContain("/older/home");
        expect(text).not.toContain("C:\\\\old");
        expect(merged.hooks.PreToolUse?.[0]).toEqual(foreign);
        const template = JSON.parse(
          await readFile(join(REPO, "codex", "hooks.json"), "utf8"),
        ) as HooksDoc;
        expect(ownedCount(merged)).toBe(Object.values(template.hooks).flat().length);

        expectSuccess(await runCodex(home, ["--uninstall"]));
        expect(JSON.parse(await readFile(join(codexHome, "hooks.json"), "utf8"))).toEqual({
          hooks: { PreToolUse: [foreign] },
        });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test.each([
      ["invalid JSON", "{nope"],
      [
        "a mixed group",
        JSON.stringify({
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: "command", command: "echo hi" },
                  {
                    type: "command",
                    command: 'bun --no-env-file "/x/darkroom/source/src/scripts/codex-hook.ts" x',
                  },
                ],
              },
            ],
          },
        }),
      ],
    ])(
      "restoring a backup over %s in hooks.json throws before any write",
      async (_label, bad) => {
        const home = await mkdtemp(join(tmpdir(), "cc-codex-restore-guard-"));
        try {
          const codexHome = join(home, ".codex");
          expectSuccess(await runCodex(home));
          expectSuccess(await runCodex(home));
          const backups = (await readdir(join(codexHome, "backups", "cc-settings"))).sort();
          const backup = backups[backups.length - 1] as string;
          await writeFile(join(codexHome, "hooks.json"), bad);
          const tracked = [
            join(codexHome, "hooks.json"),
            join(codexHome, ".cc-settings-version"),
            join(codexHome, "AGENTS.md"),
            join(codexHome, "darkroom", "source", "src", "scripts", "codex-hook.ts"),
          ];
          const before = await snapshotPaths(tracked);
          const sourceListing = await readdir(join(codexHome, "darkroom", "source"));
          const pluginState = await readdir(join(codexHome, "plugins"), { recursive: true }).catch(
            () => [],
          );

          const { restoreCodexCompensation } = await import("../src/lib/codex-install.ts");
          await expect(restoreCodexCompensation(backup, { homeDir: home })).rejects.toThrow(
            join(codexHome, "hooks.json"),
          );

          await expectPathsExact(before);
          expect(await readdir(join(codexHome, "darkroom", "source"))).toEqual(sourceListing);
          expect(
            await readdir(join(codexHome, "plugins"), { recursive: true }).catch(() => []),
          ).toEqual(pluginState);
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      },
      240_000,
    );

    test("config.toml with only Codex hook trust records draws no [hooks] warning", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-toml-state-"));
      try {
        const codexHome = join(home, ".codex");
        await mkdir(codexHome, { recursive: true });
        await writeFile(
          join(codexHome, "config.toml"),
          '[hooks.state."/x/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:abc"\n',
        );
        const result = await runCodex(home);
        expectSuccess(result);
        expect(`${result.stdout}\n${result.stderr}`).not.toContain("[hooks] table");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("config.toml hook definitions draw a [hooks] warning", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-toml-defs-"));
      try {
        const codexHome = join(home, ".codex");
        await mkdir(codexHome, { recursive: true });
        await writeFile(
          join(codexHome, "config.toml"),
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo hi"\n',
        );
        const result = await runCodex(home);
        expectSuccess(result);
        expect(`${result.stdout}\n${result.stderr}`).toContain("[hooks] table");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("rollback keeps foreign groups and restores our previous groups", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-rollback-hooks-"));
      try {
        const source = await copySourceFixture(home);
        const original = programaFile();
        const codexHome = await seedForeign(home, original);
        const hooksPath = join(codexHome, "hooks.json");
        expectSuccess(await runCodex(home, [], "codex", {}, source));
        const first = await readFile(hooksPath, "utf8");
        await retimeoutHook(source);
        expectSuccess(await runCodex(home, [], "codex", {}, source));
        expect(await readFile(hooksPath, "utf8")).not.toBe(first);

        expectSuccess(await runCodex(home, ["--rollback"], "codex", {}, source));
        expect(await readFile(hooksPath, "utf8")).toBe(first);
        expect((await sentinelOf(codexHome)).managed_hook_entries_hash).toBeUndefined();

        // Rolling back to the snapshot taken before the first install.
        const backups = (await readdir(join(codexHome, "backups", "cc-settings"))).sort();
        expectSuccess(await runCodex(home, [`--rollback=${backups[0]}`], "codex", {}, source));
        expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual(original);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }, 240_000);

    test("rollback to before the first install removes a hooks file we created", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-codex-rollback-none-hooks-"));
      try {
        const source = await copySourceFixture(home);
        const codexHome = join(home, ".codex");
        expectSuccess(await runCodex(home, [], "codex", {}, source));
        await retimeoutHook(source);
        expectSuccess(await runCodex(home, [], "codex", {}, source));
        const backups = (await readdir(join(codexHome, "backups", "cc-settings"))).sort();
        expectSuccess(await runCodex(home, [`--rollback=${backups[0]}`], "codex", {}, source));
        expect(existsSync(join(codexHome, "hooks.json"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }, 240_000);
  });
});

describe.skipIf(process.platform === "win32")("codexCliAvailable — shim detection", () => {
  test("PATH entry named 'codex' that exits non-zero is treated as unavailable", async () => {
    // Simulates the cmux CLI shim case: a binary named `codex` is on PATH,
    // but invocation fails. Bun.which passes; the version probe must not.
    const { codexCliAvailable, resetCodexCliAvailabilityMemoForTests } = await import(
      "../src/lib/codex-install.ts"
    );
    const shimDir = await mkdtemp(join(tmpdir(), "cc-codex-shim-"));
    try {
      const shim = join(shimDir, "codex");
      // POSIX shim that mimics the cmux behavior: exits non-zero with a
      // "codex not found" stderr message on every invocation.
      await writeFile(shim, "#!/bin/sh\necho 'Error: codex not found in PATH' >&2\nexit 1\n");
      await chmod(shim, 0o755);

      const originalPath = process.env.PATH;
      process.env.PATH = prependTestPath(shimDir);
      resetCodexCliAvailabilityMemoForTests();
      try {
        expect(codexCliAvailable()).toBe(false);
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        resetCodexCliAvailabilityMemoForTests();
      }
    } finally {
      await rm(shimDir, { recursive: true, force: true });
    }
  });

  test("shim that exits 0 with a bogus stdout is treated as unavailable", async () => {
    // Real cmux shim behavior observed on macOS: `codex --version` prints
    // "Error: codex not found in PATH" to STDOUT and exits 0. Exit code alone
    // said "installed", the version-shape check now catches it.
    const { codexCliAvailable, resetCodexCliAvailabilityMemoForTests } = await import(
      "../src/lib/codex-install.ts"
    );
    const shimDir = await mkdtemp(join(tmpdir(), "cc-codex-shim-exit0-"));
    try {
      const shim = join(shimDir, "codex");
      await writeFile(shim, "#!/bin/sh\necho 'Error: codex not found in PATH'\nexit 0\n");
      await chmod(shim, 0o755);

      const originalPath = process.env.PATH;
      process.env.PATH = prependTestPath(shimDir);
      resetCodexCliAvailabilityMemoForTests();
      try {
        expect(codexCliAvailable()).toBe(false);
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        resetCodexCliAvailabilityMemoForTests();
      }
    } finally {
      await rm(shimDir, { recursive: true, force: true });
    }
  });

  // Direct pure-function coverage for the version-shape check, because the
  // enclosing spawn+Bun.which path reads PATH from a boot-time snapshot that
  // tests cannot repoint at a fixture stub. Without this, no test would
  // catch a future over-tightening of the regex that rejects real versions.
  test("looksLikeCodexVersion accepts real banners, rejects shim errors", async () => {
    const { looksLikeCodexVersion } = await import("../src/lib/codex-install.ts");
    // Real banner shapes seen in the wild.
    expect(looksLikeCodexVersion("codex-cli 0.15.2\n")).toBe(true);
    expect(looksLikeCodexVersion("codex 0.16.0")).toBe(true);
    expect(looksLikeCodexVersion("codex 0.16.0 (release build)\n")).toBe(true);
    // The cmux shim behavior: prints an error to stdout and exits 0.
    expect(looksLikeCodexVersion("Error: codex not found in PATH\n")).toBe(false);
    // Empty / unrelated output.
    expect(looksLikeCodexVersion("")).toBe(false);
    expect(looksLikeCodexVersion("bash: codex: command not found\n")).toBe(false);
  });

  test("no codex on PATH → unavailable (fast path, no spawn)", async () => {
    const { codexCliAvailable, resetCodexCliAvailabilityMemoForTests } = await import(
      "../src/lib/codex-install.ts"
    );
    const emptyDir = await mkdtemp(join(tmpdir(), "cc-codex-empty-"));
    try {
      const originalPath = process.env.PATH;
      process.env.PATH = emptyDir;
      resetCodexCliAvailabilityMemoForTests();
      try {
        expect(codexCliAvailable()).toBe(false);
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        resetCodexCliAvailabilityMemoForTests();
      }
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});
