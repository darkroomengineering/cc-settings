import { HooksBlock } from "../schemas/hooks.ts";
import { safetyNetAllow, scanShell, shellWords } from "./hook-command.ts";

/** Result of unwrapping + schema-validating a settings-or-hooks-block input.
 *  Exported so callers that need the schema-success/failure SIGNAL (not just
 *  the traversal) — e.g. audit-hooks.ts's schema-validation pseudo-finding —
 *  can share the exact same parse `iterCommandHooks` performs, rather than
 *  hand-rolling a second call to `HooksBlock.safeParse` that could silently
 *  drift from what the iterator tolerates. */
export interface HooksParseResult {
  /** True iff `settingsOrHooks` had an own `hooks` property that was unwrapped.
   *  False means `settingsOrHooks` itself was treated as the hooks candidate
   *  (bare-hooks-block callers, or a non-object/hooks-less input). */
  hadHooksKey: boolean;
  /** The value actually validated: `settingsOrHooks.hooks` when present, else
   *  `settingsOrHooks` itself. */
  hooksCandidate: unknown;
  /** safeParse result of `hooksCandidate` against the HooksBlock schema. */
  result: ReturnType<typeof HooksBlock.safeParse>;
}

/** Unwrap the `hooks` sub-key (if the input is a full settings object) and
 *  safeParse the result against HooksBlock. Single source of truth for
 *  "what does a hooks block look like" — shared by `iterCommandHooks`
 *  (traversal) and any caller that needs the raw schema-success/failure
 *  signal instead of (or in addition to) the traversal. */
export function parseHooksBlock(settingsOrHooks: unknown): HooksParseResult {
  const isObj = !!settingsOrHooks && typeof settingsOrHooks === "object";
  const hadHooksKey = isObj && "hooks" in (settingsOrHooks as Record<string, unknown>);
  const hooksCandidate = hadHooksKey
    ? (settingsOrHooks as Record<string, unknown>).hooks
    : settingsOrHooks;
  return { hadHooksKey, hooksCandidate, result: HooksBlock.safeParse(hooksCandidate) };
}

/**
 * Tolerantly iterate every command-hook in a settings object or a hooks block.
 *
 * Uses the HooksBlock zod schema: safeParse on success → iterate the typed
 * result. On schema failure falls back to a defensive walk (fail-open — this
 * runs in tamper-detection code and must never throw).
 *
 * The input may be a full settings object (with a `.hooks` sub-key) or a
 * bare hooks block. Both shapes are handled.
 */
export function* iterCommandHooks(
  settingsOrHooks: unknown,
): Generator<
  { event: string; groupIndex: number; hookIndex: number; command: string },
  void,
  unknown
> {
  const { hooksCandidate, result: parsed } = parseHooksBlock(settingsOrHooks);

  // --- Schema-driven path ---
  if (parsed.success) {
    for (const [event, groups] of Object.entries(parsed.data)) {
      if (!Array.isArray(groups)) continue;
      for (const [groupIndex, group] of groups.entries()) {
        for (const [hookIndex, hook] of group.hooks.entries()) {
          if (hook.type === "command") {
            yield { event, groupIndex, hookIndex, command: hook.command };
          }
        }
      }
    }
    return;
  }

  // --- Defensive fallback (fail-open) ---
  // Schema parse failed — walk the raw object defensively so we still surface
  // hooks from settings that use a newer (forward-compat) shape.
  if (!hooksCandidate || typeof hooksCandidate !== "object") return;
  for (const [event, groups] of Object.entries(hooksCandidate as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const [groupIndex, group] of groups.entries()) {
      if (!group || typeof group !== "object") continue;
      const hooks = (group as Record<string, unknown>).hooks;
      if (!Array.isArray(hooks)) continue;
      for (const [hookIndex, hook] of hooks.entries()) {
        if (!hook || typeof hook !== "object") continue;
        const h = hook as Record<string, unknown>;
        if (h.type === "command" && typeof h.command === "string") {
          yield { event, groupIndex, hookIndex, command: h.command };
        }
      }
    }
  }
}

/** The known ids on every `--safety-net-allow=` word of every hook command. A hook
 *  can reach dispatch.ts or safety-net.ts by more paths than one pattern lists
 *  (`hooks/./dispatch.ts`, `cd` first), so every such word is named. A word whose
 *  value is not a plain id list (`$X`), or a flag name built at run time
 *  (`--safety-net-al$Y=`), is named as `unreadable "<word>"`: it may lift anything. */
export function liftedSafetyNetChecks(settings: unknown): string[] {
  const ids = new Set<string>();
  const unreadable = new Set<string>();
  for (const { command } of iterCommandHooks(settings)) {
    // Split at operators first, so `--safety-net-allow=x; next` ends at the `;`.
    const scan = scanShell(command);
    const stages = scan.unterminated ? [command] : scan.segments.map((s) => s.clean);
    for (const word of stages.flatMap((stage) => shellWords(stage))) {
      if (word.startsWith("--safety-net-allow=")) {
        const value = word.slice("--safety-net-allow=".length);
        if (/^[a-z-]+(?:,[a-z-]+)*$/.test(value)) {
          for (const id of safetyNetAllow(value)) ids.add(id);
        } else {
          unreadable.add(word);
        }
      } else if (word.startsWith("--safety-net") && /[$`]/.test(word)) {
        unreadable.add(word);
      }
    }
  }
  return [
    ...[...ids].sort(),
    ...[...unreadable].sort().map((word) => `unreadable ${JSON.stringify(word)}`),
  ];
}
