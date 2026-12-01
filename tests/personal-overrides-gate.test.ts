import { describe, expect, test } from "bun:test";
import {
  appliedOverrides,
  decideOverrideChange,
  overrideChanges,
} from "../src/lib/personal-overrides.ts";

const allow = (...ids: string[]) => ({ safetyNet: { allow: ids } });

describe("applied personal overrides", () => {
  test("keep known safety-net ids and exact rules, deduplicated and sorted", () => {
    expect(
      appliedOverrides({
        safetyNet: { allow: ["git-stash-clear", "made-up", "git-push-main", "git-stash-clear"] },
        permissions: { dropAsk: ["Bash(b)", "Bash(a)", "Bash(b)"], dropDeny: ["Bash(c)"] },
      }),
    ).toEqual({
      safetyNet: { allow: ["git-push-main", "git-stash-clear"] },
      permissions: { dropAsk: ["Bash(a)", "Bash(b)"], dropDeny: ["Bash(c)"] },
    });
  });

  test("an empty or missing file applies nothing", () => {
    expect(appliedOverrides({})).toEqual({
      safetyNet: { allow: [] },
      permissions: { dropAsk: [], dropDeny: [] },
    });
  });
});

describe("override changes since the last install", () => {
  test("no record and no overrides is no change", () => {
    expect(overrideChanges(undefined, {})).toEqual([]);
  });

  test("a first install with overrides lists every entry as added", () => {
    expect(
      overrideChanges(undefined, {
        ...allow("git-push-main"),
        permissions: { dropAsk: ["Bash(git push:*)"] },
      }),
    ).toEqual(["+ safety-net allow git-push-main", '+ dropAsk "Bash(git push:*)"']);
  });

  test("the same overrides in another order and with unknown ids is no change", () => {
    expect(
      overrideChanges(
        appliedOverrides(allow("git-push-main", "git-stash-clear")),
        allow("git-stash-clear", "made-up", "git-push-main"),
      ),
    ).toEqual([]);
  });

  test("additions and removals are both changes", () => {
    expect(
      overrideChanges(
        appliedOverrides({ ...allow("git-stash-clear"), permissions: { dropDeny: ["Bash(x)"] } }),
        allow("git-push-main"),
      ),
    ).toEqual([
      "+ safety-net allow git-push-main",
      "- safety-net allow git-stash-clear",
      '- dropDeny "Bash(x)"',
    ]);
  });
});

describe("confirming changed overrides", () => {
  const never = async (): Promise<boolean> => {
    throw new Error("must not prompt");
  };

  test("unchanged overrides never prompt", async () => {
    const prior = appliedOverrides(allow("git-push-main"));
    expect(
      await decideOverrideChange(prior, allow("git-push-main"), {
        accept: false,
        interactive: false,
        confirm: never,
      }),
    ).toEqual({ kind: "unchanged" });
  });

  test("non-interactive without the flag refuses and names the change", async () => {
    expect(
      await decideOverrideChange(undefined, allow("git-push-main"), {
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
        await decideOverrideChange(undefined, allow("git-push-main"), {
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
      const decision = await decideOverrideChange(undefined, allow("git-push-main"), {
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
