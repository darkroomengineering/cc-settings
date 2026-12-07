import { z } from "zod";
import { KEBAB_CASE_RE } from "../lib/frontmatter.ts";

// Skill frontmatter lives at the top of each skills/<name>/SKILL.md file.
// The content between the `---` delimiters is YAML, parsed separately (Phase 3
// adds `yaml` runtime dep). This schema validates the parsed object.

// `context` semantics per Darkroom convention:
//   "fork" — skill runs in a forked subagent (independent context)
//   "main" — skill executes inline in the main agent's context
export const SkillContext = z.enum(["fork", "main"]);

// External prerequisites (CLIs, MCP servers) that a skill needs to function.
// Validated at install: the installer warns the user about missing prereqs
// before they invoke a skill that would runtime-fail. Each entry declares
// exactly one of `command` (CLI on PATH) or `mcp` (MCP server name as
// configured in ~/.claude.json, or a list of names of which any one will do).
// `optional: true` marks a prerequisite the skill degrades without; the
// installer never warns about those, the skill body says what happens instead.
// Cross-shape guard (issue #83): each branch below is a plain (non-strict)
// z.object. An entry declaring BOTH `command` and `mcp` used to parse
// successfully as command-only (the first union member to match), silently
// discarding `mcp` — so the skill's MCP prerequisite was never checked. This
// guard runs on the raw input before the union tries either branch, so it
// catches the conflict without stricting the individual branches (which
// would risk rejecting a future, currently-unmodeled field on either shape).
const SkillRequirementShapeGuard = z
  .record(z.string(), z.unknown())
  .refine((entry) => !("command" in entry && "mcp" in entry), {
    message: "requires entry must declare exactly one of `command` or `mcp`, not both",
  });

export const SkillRequirement = SkillRequirementShapeGuard.pipe(
  z.union([
    z.object({
      command: z.string().min(1),
      install: z.string().optional(),
      optional: z.boolean().optional(),
    }),
    z.object({
      // A list means any-of: the skill works with whichever of these servers
      // is registered (e.g. chrome-devtools or aside-devtools, which run the
      // same package under different names).
      mcp: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
      install: z.string().optional(),
      optional: z.boolean().optional(),
    }),
  ]),
);

// Tools list reuses the same permission-rule strings as settings.json.permissions.
// We keep it as a string array here; the actual allow/deny check happens when
// Claude Code evaluates the skill.
// Claude Code accepts yes/no/on/off/1/0 in any case for boolean frontmatter
// fields, so a strict z.boolean() would reject skills that work.
const FrontmatterBoolean = z.preprocess((value) => {
  if (value === 1 || value === 0) return value === 1;
  if (typeof value !== "string") return value;
  const word = value.toLowerCase();
  if (["true", "yes", "on", "1"].includes(word)) return true;
  if (["false", "no", "off", "0"].includes(word)) return false;
  return value;
}, z.boolean());

export const SkillFrontmatter = z.looseObject({
  name: z
    .string()
    .min(1)
    .regex(KEBAB_CASE_RE, "name must be kebab-case (a-z, 0-9, single hyphens)"),
  description: z.string().min(1),
  context: SkillContext.optional(),
  background: FrontmatterBoolean.optional(),
  agent: z.string().optional(), // delegates to an agent type by name
  "allowed-tools": z.array(z.string()).optional(),
  requires: z.array(SkillRequirement).optional(),

  // Allow unknown keys — the skills ecosystem is fast-moving and we'd rather
  // accept an unrecognized field than reject a skill that works in newer CC.
  // Same loose-by-design policy as settings.ts: unknown keys from newer
  // Claude Code versions must parse; typo protection comes from the key-name
  // guard test in tests/schemas.test.ts, not from schema strictness.
});

export type SkillFrontmatter = z.infer<typeof SkillFrontmatter>;
export type SkillContext = z.infer<typeof SkillContext>;
export type SkillRequirement = z.infer<typeof SkillRequirement>;
