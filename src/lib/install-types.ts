import type { Profile } from "./light-profile.ts";

// --- Arg parsing ---------------------------------------------------------

export type InstallArgs = {
  rollback: string | true | null;
  uninstall: boolean;
  dryRun: boolean;
  status: boolean;
  help: boolean;
  sourceDir: string;
  interactive: boolean;
  migrateOnly: boolean;
  profile: Profile;
  autoUpdate: "on" | "off" | null;
  target: InstallTarget;
  fresh: boolean;
  /** TypeSafe API key from --typesafe-key=<key>; stored through the
   *  fast-jev-compaction plugin's sensitive option, never in a managed file. */
  typesafeKey: string | null;
  /** --accept-overrides: apply changed personal overrides without a prompt. */
  acceptOverrides: boolean;
  errors: string[];
};

export const INSTALL_TARGETS = [
  "auto",
  "claude",
  "codex",
  "antigravity",
  "both",
  "claude-antigravity",
  "all",
] as const;
export type InstallTarget = (typeof INSTALL_TARGETS)[number];
export type ResolvedInstallTarget = Exclude<InstallTarget, "auto">;

export function isInstallTarget(value: string): value is InstallTarget {
  return INSTALL_TARGETS.some((target) => target === value);
}

export function isCombinedTarget(target: ResolvedInstallTarget): boolean {
  return target === "both" || target === "all" || target === "claude-antigravity";
}

export function includesTarget(
  target: ResolvedInstallTarget,
  candidate: "claude" | "codex" | "antigravity",
): boolean {
  return (
    target === candidate ||
    target === "all" ||
    (target === "both" && candidate !== "antigravity") ||
    (target === "claude-antigravity" && candidate !== "codex")
  );
}
