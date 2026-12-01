import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { liftedSafetyNetChecks } from "../src/lib/hook-command.ts";
import {
  appliedOverrides,
  decideOverrideChange,
  overrideChanges,
} from "../src/lib/personal-overrides.ts";
import type { PersonalOverrides } from "../src/schemas/personal-overrides.ts";

const allow = (...ids: string[]) => ({ safetyNet: { allow: ids } });
const team = {
  permissions: {
    ask: ["Bash(a)", "Bash(b)", "Bash(git push:*)", "Edit(**/.claude/settings.json)"],
    deny: ["Bash(c)", "Bash(curl * | sh)"],
  },
};
const applied = (overrides: PersonalOverrides) => appliedOverrides(overrides, team);

describe("applied personal overrides", () => {
  test("keep known safety-net ids and droppable shipped rules, deduplicated and sorted", () => {
    expect(
      applied({
        safetyNet: { allow: ["git-stash-clear", "made-up", "git-push-main", "git-stash-clear"] },
        permissions: {
          dropAsk: ["Bash(b)", "Bash(a)", "Bash(b)", "Bash(not shipped)"],
          dropDeny: ["Bash(c)", "Bash(curl * | sh)"],
        },
      }),
    ).toEqual({
      safetyNet: { allow: ["git-push-main", "git-stash-clear"] },
      permissions: { dropAsk: ["Bash(a)", "Bash(b)"], dropDeny: ["Bash(c)"] },
    });
  });

  test("an empty or missing file applies nothing", () => {
    expect(applied({})).toEqual({
      safetyNet: { allow: [] },
      permissions: { dropAsk: [], dropDeny: [] },
    });
  });

  test("protected rules are never applied drops", () => {
    expect(
      applied({ permissions: { dropAsk: ["Edit(**/.claude/settings.json)"] } }).permissions,
    ).toEqual({ dropAsk: [], dropDeny: [] });
  });
});

describe("override changes since the last install", () => {
  test("no record and no overrides is no change", () => {
    expect(overrideChanges(undefined, applied({}))).toEqual([]);
  });

  test("a first install with overrides lists every entry as added", () => {
    expect(
      overrideChanges(
        undefined,
        applied({ ...allow("git-push-main"), permissions: { dropAsk: ["Bash(git push:*)"] } }),
      ),
    ).toEqual(["+ safety-net allow git-push-main", '+ dropAsk "Bash(git push:*)"']);
  });

  test("the same overrides in another order and with unknown ids is no change", () => {
    expect(
      overrideChanges(
        applied(allow("git-push-main", "git-stash-clear")),
        applied(allow("git-stash-clear", "made-up", "git-push-main")),
      ),
    ).toEqual([]);
  });

  test("additions and removals are both changes", () => {
    expect(
      overrideChanges(
        applied({ ...allow("git-stash-clear"), permissions: { dropDeny: ["Bash(c)"] } }),
        applied(allow("git-push-main")),
      ),
    ).toEqual([
      "+ safety-net allow git-push-main",
      "- safety-net allow git-stash-clear",
      '- dropDeny "Bash(c)"',
    ]);
  });

  test("a drop that starts matching a newly shipped rule is a change", () => {
    const file = { permissions: { dropDeny: ["Bash(rm -rf build)"] } };
    const recorded = applied(file);
    expect(recorded.permissions.dropDeny).toEqual([]);
    const shipsIt = { permissions: { deny: [...team.permissions.deny, "Bash(rm -rf build)"] } };
    expect(overrideChanges(recorded, appliedOverrides(file, shipsIt))).toEqual([
      '+ dropDeny "Bash(rm -rf build)"',
    ]);
  });
});

describe("confirming changed overrides", () => {
  const never = async (): Promise<boolean> => {
    throw new Error("must not prompt");
  };

  test("removals alone apply without a prompt, since they only restore protection", async () => {
    const prior = applied({ ...allow("git-push-main"), permissions: { dropDeny: ["Bash(c)"] } });
    for (const interactive of [false, true]) {
      expect(
        await decideOverrideChange(prior, applied({}), {
          accept: false,
          interactive,
          confirm: never,
        }),
      ).toEqual({
        kind: "accepted",
        by: "removal",
        changes: ["- safety-net allow git-push-main", '- dropDeny "Bash(c)"'],
      });
    }
  });

  test("a removal beside an addition still needs confirmation", async () => {
    const prior = applied(allow("git-push-main"));
    expect(
      await decideOverrideChange(prior, applied(allow("git-stash-clear")), {
        accept: false,
        interactive: false,
        confirm: never,
      }),
    ).toEqual({
      kind: "refused",
      reason: "non-interactive",
      changes: ["+ safety-net allow git-stash-clear", "- safety-net allow git-push-main"],
    });
  });

  test("unchanged overrides never prompt", async () => {
    const prior = applied(allow("git-push-main"));
    expect(
      await decideOverrideChange(prior, applied(allow("git-push-main")), {
        accept: false,
        interactive: false,
        confirm: never,
      }),
    ).toEqual({ kind: "unchanged" });
  });

  test("non-interactive without the flag refuses and names the change", async () => {
    expect(
      await decideOverrideChange(undefined, applied(allow("git-push-main")), {
        accept: false,
        interactive: false,
        confirm: never,
      }),
    ).toEqual({
      kind: "refused",
      reason: "non-interactive",
      changes: ["+ safety-net allow git-push-main"],
    });
  });

  test("the flag accepts without prompting, on a terminal or not", async () => {
    for (const interactive of [false, true]) {
      expect(
        await decideOverrideChange(undefined, applied(allow("git-push-main")), {
          accept: true,
          interactive,
          confirm: never,
        }),
      ).toEqual({ kind: "accepted", by: "flag", changes: ["+ safety-net allow git-push-main"] });
    }
  });

  test("a terminal prompt shows the changes and follows the answer", async () => {
    for (const answer of [true, false]) {
      const shown: string[][] = [];
      const decision = await decideOverrideChange(undefined, applied(allow("git-push-main")), {
        accept: false,
        interactive: true,
        confirm: async (changes) => {
          shown.push(changes);
          return answer;
        },
      });
      expect(shown).toEqual([["+ safety-net allow git-push-main"]]);
      expect(decision).toEqual(
        answer
          ? { kind: "accepted", by: "prompt", changes: ["+ safety-net allow git-push-main"] }
          : { kind: "refused", reason: "declined", changes: ["+ safety-net allow git-push-main"] },
      );
    }
  });
});

describe("the recorded set is what the merge applied", () => {
  const REPO = resolve(import.meta.dir, "..");
  const lib = (name: string) => JSON.stringify(join(REPO, "src/lib", name));

  test("a declined hook group records no lifted check", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-overrides-declined-"));
    try {
      await mkdir(join(home, ".claude"));
      const script = join(home, "install.ts");
      // An interactive merge whose answers come from DECLINE.
      await writeFile(
        script,
        `import { mock } from "bun:test";
import * as prompts from ${lib("prompts.ts")};
mock.module(${lib("prompts.ts")}, () => ({
  ...prompts,
  promptYn: async () => process.env.DECLINE !== "1",
}));
const { installSettings } = await import(${lib("claude-install-settings.ts")});
const { getEngine } = await import(${lib("code-intel-engine.ts")});
const { CLAUDE_DIR } = await import(${lib("platform.ts")});
await installSettings(${JSON.stringify(REPO)}, "0.0.0-test", true, "full",
  getEngine("native-ts", CLAUDE_DIR), null, null, JSON.parse(process.env.OVERRIDES ?? "{}"));
`,
      );
      const run = async (decline: boolean, overrides: unknown) => {
        const proc = Bun.spawn([process.execPath, script], {
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            NODE_ENV: "test",
            CC_SKIP_DEPS: "1",
            CC_SETTINGS_SKIP_PLUGIN_INSTALL: "1",
            NO_COLOR: "1",
            DECLINE: decline ? "1" : "0",
            OVERRIDES: JSON.stringify(overrides),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(code, `${out}\n${err}`).toBe(0);
      };
      await run(false, {});
      await run(true, { safetyNet: { allow: ["git-push-main"] } });
      const claude = join(home, ".claude");
      const settings = JSON.parse(await readFile(join(claude, "settings.json"), "utf8"));
      const baseline = JSON.parse(
        await readFile(join(claude, ".cc-settings-baseline.json"), "utf8"),
      ) as { personal_overrides?: { safetyNet?: { allow?: string[] } } };
      expect(baseline.personal_overrides?.safetyNet?.allow).toEqual(
        liftedSafetyNetChecks(settings),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
