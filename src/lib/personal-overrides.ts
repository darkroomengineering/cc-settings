import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type PersonalOverrides, PersonalOverridesSchema } from "../schemas/personal-overrides.ts";
import { knownSafetyNetIds } from "./hook-command.ts";
import { liftedSafetyNetChecks } from "./hooks-block.ts";
import { claudePath } from "./platform.ts";
import { effectiveDrops } from "./settings-merge.ts";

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

export interface AppliedOverrides {
  safetyNet: { allow: string[] };
  permissions: { dropAsk: string[]; dropDeny: string[] };
}

/** The overrides an install applies against these team settings: known
 *  safety-net ids, and the drops that remove a shipped rule, deduplicated and
 *  sorted. A drop that matches nothing today is left out, so it counts as a
 *  change on the install where a shipped rule starts to match it. */
export function appliedOverrides(
  overrides: PersonalOverrides,
  teamSettings: Record<string, unknown>,
): AppliedOverrides {
  const drops = effectiveDrops(overrides, teamSettings);
  return {
    safetyNet: { allow: knownSafetyNetIds(overrides.safetyNet?.allow) },
    permissions: { dropAsk: sortedUnique(drops.dropAsk), dropDeny: sortedUnique(drops.dropDeny) },
  };
}

/** The part of `applied` the merged settings carry. An interactive merge can
 *  decline the hook group that holds the allow flag, or a team ask rule, so the
 *  record follows what landed in settings.json, not what was requested. */
export function appliedByMerge(applied: AppliedOverrides, merged: unknown): AppliedOverrides {
  const wired = new Set(liftedSafetyNetChecks(merged));
  const permissions = (merged as { permissions?: Record<string, unknown> } | null)?.permissions;
  const present = (key: string): string[] => {
    const rules = permissions?.[key];
    return Array.isArray(rules) ? rules.filter((r): r is string => typeof r === "string") : [];
  };
  const ask = new Set(present("ask"));
  const deny = new Set(present("deny"));
  return {
    safetyNet: { allow: applied.safetyNet.allow.filter((id) => wired.has(id)) },
    permissions: {
      dropAsk: applied.permissions.dropAsk.filter((rule) => !ask.has(rule)),
      dropDeny: applied.permissions.dropDeny.filter((rule) => !deny.has(rule)),
    },
  };
}

/** One line per entry added (`+`) or removed (`-`) since the recorded set.
 *  No record counts as an empty set. */
export function overrideChanges(
  recorded: PersonalOverrides | undefined,
  after: AppliedOverrides,
): string[] {
  const before = {
    safetyNet: { allow: sortedUnique(recorded?.safetyNet?.allow) },
    permissions: {
      dropAsk: sortedUnique(recorded?.permissions?.dropAsk),
      dropDeny: sortedUnique(recorded?.permissions?.dropDeny),
    },
  };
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
  | { kind: "accepted"; by: "flag" | "prompt" | "removal"; changes: string[] }
  | { kind: "refused"; reason: "declined" | "non-interactive"; changes: string[] };

/** An agent can write personal-overrides.json and run setup itself, and setup
 *  then refreshes the hooks fingerprint. So a set that lifts or drops anything new
 *  applies only after a person confirms on a terminal or passes --accept-overrides.
 *  Removals alone apply unattended: they only restore protection, and the
 *  scheduled auto-update must not stop when upstream stops shipping a dropped rule. */
export async function decideOverrideChange(
  recorded: PersonalOverrides | undefined,
  current: AppliedOverrides,
  opts: {
    accept: boolean;
    interactive: boolean;
    confirm: (changes: string[]) => Promise<boolean>;
  },
): Promise<OverrideDecision> {
  const changes = overrideChanges(recorded, current);
  if (changes.length === 0) return { kind: "unchanged" };
  if (changes.every((line) => line.startsWith("- "))) {
    return { kind: "accepted", by: "removal", changes };
  }
  if (opts.accept) return { kind: "accepted", by: "flag", changes };
  if (!opts.interactive) return { kind: "refused", reason: "non-interactive", changes };
  return (await opts.confirm(changes))
    ? { kind: "accepted", by: "prompt", changes }
    : { kind: "refused", reason: "declined", changes };
}
