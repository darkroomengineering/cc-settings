import { z } from "zod";

export const KnowledgeNoteSchema = z.object({
  name: z.string(),
  kind: z.string(),
  tags: z.array(z.string()),
  // Optional so a cache written before scope existed still parses.
  scope: z.array(z.string()).optional(),
  // Frameworks the rule depends on; hidden in Nulla projects.
  stack: z.array(z.string()).optional(),
  hook: z.string(),
});

export type KnowledgeNote = z.infer<typeof KnowledgeNoteSchema>;

export const KnowledgeIndexSchema = z.object({
  notes: z.array(KnowledgeNoteSchema),
  checkedAt: z.string(),
});

export type KnowledgeIndex = z.infer<typeof KnowledgeIndexSchema>;

// A map entry is validated tightly because its values reach the model through
// the SessionStart line: no newlines, no free text beyond a short project name.
export const LinearEntrySchema = z.object({
  team: z.string().regex(/^[A-Za-z0-9]{1,16}$/),
  project: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  projectName: z
    .string()
    .regex(/^[^\r\n]{1,80}$/)
    .optional(),
});

export type LinearEntry = z.infer<typeof LinearEntrySchema>;

// A personal override may name a team without a project.
export const LinearOverrideSchema = z
  .object({
    team: LinearEntrySchema.shape.team,
    project: LinearEntrySchema.shape.projectName.or(z.literal("")),
  })
  .nullable();

/** `owner/repo` -> Linear entry, or null for a repo that deliberately has no Linear. */
export const LinearMapSchema = z.record(
  z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
  LinearEntrySchema.nullable(),
);

export type LinearMap = z.infer<typeof LinearMapSchema>;
