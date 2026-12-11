import { z } from "zod";

const Harness = z.enum(["claude", "codex", "agy"]);
const Harnesses = z.array(Harness);

export const AuditRouteInput = z.strictObject({
  performance: z.boolean(),
  allowed: Harnesses,
  available: Harnesses,
  exhausted: Harnesses.optional(),
});

interface Candidate {
  harness: z.infer<typeof Harness>;
  model: string;
  reason: string;
}

const directors: Candidate[] = [
  { harness: "codex", model: "gpt-6.3-astra", reason: "Preferred audit director and synthesizer" },
  { harness: "claude", model: "claude-opus-5-5", reason: "Director when Codex is ineligible" },
  { harness: "agy", model: "gemini-4-hydrogen-medium", reason: "Only eligible director" },
];

const investigators: Candidate[] = [
  { harness: "agy", model: "gemini-4-neon-high", reason: "Preferred performance specialist" },
  { harness: "codex", model: "gpt-6.2-sol", reason: "Performance fallback when AGY is ineligible" },
  { harness: "claude", model: "claude-sonnet-5-5", reason: "Only eligible investigator" },
];

export function resolveAuditRoute(input: unknown) {
  const { performance, allowed, available, exhausted } = AuditRouteInput.parse(input);
  const eligible = ({ harness }: Candidate) =>
    allowed.includes(harness) && available.includes(harness) && !exhausted?.includes(harness);

  const director = directors.find(eligible);
  const investigator = performance && investigators.find(eligible);
  return {
    director: director ? { ...director } : null,
    performance: investigator ? { ...investigator } : null,
    synthesis: director ? { ...director } : null,
  };
}
