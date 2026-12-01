import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type PersonalOverrides, PersonalOverridesSchema } from "../schemas/personal-overrides.ts";
import { SAFETY_NET_ALLOW_IDS } from "./hook-command.ts";
import { claudePath } from "./platform.ts";

export function readPersonalOverrides(claudeDir?: string): PersonalOverrides {
  const path = claudeDir
    ? join(claudeDir, "personal-overrides.json")
    : claudePath("personal-overrides.json");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024) {
      throw new Error("Personal overrides must be a regular file of at most 64 KiB");
    }
    return PersonalOverridesSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      console.error(
        "⚠ cc-settings: personal-overrides.json is unreadable or invalid; ignoring all personal overrides.",
      );
    }
    return {};
  }
}

const sortedUnique = (values: string[] = []): string[] => [...new Set(values)].sort();

/** The overrides an install applies: known safety-net ids and the requested
 *  rule drops, deduplicated and sorted. Setup records this set and compares the
 *  next install's set against it. */
export function appliedOverrides(overrides: PersonalOverrides): {
  safetyNet: { allow: string[] };
  permissions: { dropAsk: string[]; dropDeny: string[] };
} {
  return {
    safetyNet: {
      allow: sortedUnique(overrides.safetyNet?.allow?.filter((id) => SAFETY_NET_ALLOW_IDS.has(id))),
    },
    permissions: {
      dropAsk: sortedUnique(overrides.permissions?.dropAsk),
      dropDeny: sortedUnique(overrides.permissions?.dropDeny),
    },
  };
}

/** One line per entry added (`+`) or removed (`-`) since the recorded set.
 *  No record counts as an empty set. */
export function overrideChanges(
  recorded: PersonalOverrides | undefined,
  current: PersonalOverrides,
): string[] {
  const before = appliedOverrides(recorded ?? {});
  const after = appliedOverrides(current);
  const lists: [string, string[], string[], (v: string) => string][] = [
    ["safety-net allow", before.safetyNet.allow, after.safetyNet.allow, (v) => v],
    ["dropAsk", before.permissions.dropAsk, after.permissions.dropAsk, (v) => JSON.stringify(v)],
    ["dropDeny", before.permissions.dropDeny, after.permissions.dropDeny, (v) => JSON.stringify(v)],
  ];
  return lists.flatMap(([label, was, now, show]) => [
    ...now.filter((v) => !was.includes(v)).map((v) => `+ ${label} ${show(v)}`),
    ...was.filter((v) => !now.includes(v)).map((v) => `- ${label} ${show(v)}`),
  ]);
}

export type OverrideDecision =
  | { kind: "unchanged" }
  | { kind: "accepted"; by: "flag" | "prompt"; changes: string[] }
  | { kind: "refused"; reason: "declined" | "non-interactive"; changes: string[] };

/** An agent can write personal-overrides.json and run setup itself, and setup
 *  then refreshes the hooks fingerprint. So a changed set applies only after a
 *  person confirms on a terminal or passes --accept-overrides. */
export async function decideOverrideChange(
  recorded: PersonalOverrides | undefined,
  current: PersonalOverrides,
  opts: {
    accept: boolean;
    interactive: boolean;
    confirm: (changes: string[]) => Promise<boolean>;
  },
): Promise<OverrideDecision> {
  const changes = overrideChanges(recorded, current);
  if (changes.length === 0) return { kind: "unchanged" };
  if (opts.accept) return { kind: "accepted", by: "flag", changes };
  if (!opts.interactive) return { kind: "refused", reason: "non-interactive", changes };
  return (await opts.confirm(changes))
    ? { kind: "accepted", by: "prompt", changes }
    : { kind: "refused", reason: "declined", changes };
}
