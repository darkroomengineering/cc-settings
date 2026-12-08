import { z } from "zod";

const line = z
  .string()
  .trim()
  .regex(/^[^\r\n]+$/);
const globs = z
  .array(z.string().regex(/^(?![/\\]|[A-Za-z]:)(?!.*(?:^|\/)\.\.(?:\/|$))[^\r\n]+$/))
  .min(1);

const SyncTargetSchema = z.strictObject({
  name: line,
  sources: globs,
  target: globs,
  when: line,
  how: line,
});

export const SyncTargetsSchema = z.strictObject({
  targets: z.array(SyncTargetSchema),
});

export type SyncTarget = z.infer<typeof SyncTargetSchema>;
