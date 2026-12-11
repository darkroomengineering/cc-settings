import { z } from "zod";
import { CACHE_STALE_MS } from "./quota.ts";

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

const Id = z.string().min(1).max(256).regex(/^\S+$/);
const Timestamp = z.int().nonnegative();
const Destination = z.strictObject({
  harness: Harness,
  account: Id,
  models: z.array(Id),
});
const Reading = z.strictObject({
  pool: z.enum(["codex", "claude", "agy-gemini", "agy-claude"]),
  account: Id,
  observedAt: Timestamp,
  remaining: z.number().min(0).max(100),
});

export const ProjectAuditInput = z.strictObject({
  project: Id,
  now: Timestamp,
  performance: z.boolean(),
  available: z.array(Destination),
  capacity: z.array(Reading).optional(),
  expectedRevision: Id.optional(),
  policy: z
    .strictObject({
      project: Id,
      revision: Id,
      profile: z.enum(["approved-cloud", "restricted", "local-only", "disabled"]),
      effectiveAt: Timestamp.optional(),
      expiresAt: Timestamp,
      allowed: z.array(Destination),
    })
    .optional(),
  requested: z.strictObject({ director: Id.optional(), performance: Id.optional() }).optional(),
});

type ProjectInput = z.infer<typeof ProjectAuditInput>;
type Pool = z.infer<typeof Reading>["pool"];
type Stage = "director" | "performance";

interface Selection extends Candidate {
  account: string;
  family: "claude" | "codex" | "gemini";
  pool: Pool;
  capacity: "fresh" | "stale" | "unknown";
}

const projectCandidates: Record<Stage, Candidate[]> = {
  director: [
    ...directors,
    { harness: "agy", model: "claude-opus-5-5-medium", reason: "Claude hosted by Antigravity" },
  ],
  performance: [
    ...investigators,
    { harness: "agy", model: "claude-sonnet-5-5-medium", reason: "Claude hosted by Antigravity" },
  ],
};

function policyBlock({ project, now, policy, expectedRevision }: ProjectInput) {
  if (!policy) return "missing-policy";
  if (policy.project !== project) return "project-mismatch";
  if (expectedRevision !== undefined && policy.revision !== expectedRevision)
    return "revision-changed";
  if (policy.effectiveAt !== undefined && policy.effectiveAt > now) return "policy-not-effective";
  if (policy.expiresAt <= now) return "expired-policy";
  if (policy.profile === "disabled") return "ai-disabled";
  if (policy.profile === "local-only") return "no-local-planner";
  return null;
}

function capacityFor(
  input: ProjectInput,
  account: string,
  pool: Pool,
): Selection["capacity"] | "exhausted" {
  // Use the newest observation per account and pool. A tied exhaustion wins.
  let latest: z.infer<typeof Reading> | undefined;
  for (const reading of input.capacity ?? []) {
    if (reading.account !== account || reading.pool !== pool || reading.observedAt > input.now) {
      continue;
    }
    if (
      !latest ||
      reading.observedAt > latest.observedAt ||
      (reading.observedAt === latest.observedAt && reading.remaining < latest.remaining)
    ) {
      latest = reading;
    }
  }
  if (!latest) return "unknown";
  if (input.now - latest.observedAt > CACHE_STALE_MS) return "stale";
  return latest.remaining === 0 ? "exhausted" : "fresh";
}

interface Blocked {
  stage: Stage;
  model: string;
  reason:
    | NonNullable<ReturnType<typeof policyBlock>>
    | "unsupported"
    | "denied"
    | "unavailable"
    | "exhausted";
}

export function resolveProjectAuditRoute(raw: unknown) {
  const input = ProjectAuditInput.parse(raw);
  const policyReason = policyBlock(input);
  const blocked: Blocked[] = [];

  function select(stage: Stage): Selection | null {
    const requested = input.requested?.[stage];
    const candidates = projectCandidates[stage].filter(
      ({ model }) => requested === undefined || model === requested,
    );
    if (requested && !candidates.length) {
      blocked.push({ stage, model: requested, reason: policyReason ?? "unsupported" });
      return null;
    }
    const eligible: Selection[] = [];
    for (const { harness, model } of candidates) {
      if (policyReason) {
        blocked.push({ stage, model, reason: policyReason });
        continue;
      }
      const allowed = input.policy?.allowed.filter(
        (entry) => entry.harness === harness && entry.models.includes(model),
      );
      if (!allowed?.length) {
        blocked.push({ stage, model, reason: "denied" });
        continue;
      }
      const available = allowed.filter(({ account }) =>
        input.available.some(
          (entry) =>
            entry.harness === harness && entry.account === account && entry.models.includes(model),
        ),
      );
      if (!available.length) {
        blocked.push({ stage, model, reason: "unavailable" });
        continue;
      }
      const family =
        harness === "agy" ? (model.startsWith("claude-") ? "claude" : "gemini") : harness;
      const pool =
        harness === "agy" ? (family === "claude" ? "agy-claude" : "agy-gemini") : harness;
      const accounts = available.map(({ account }) => ({
        account,
        capacity: capacityFor(input, account, pool),
      }));
      if (accounts.every(({ capacity }) => capacity === "exhausted")) {
        blocked.push({ stage, model, reason: "exhausted" });
        continue;
      }
      const reason = requested ? "Explicit model" : "Highest ranked eligible model";
      for (const { account, capacity } of accounts) {
        if (capacity === "exhausted") continue;
        eligible.push({ harness, model, account, family, pool, capacity, reason });
      }
    }
    return eligible.find(({ capacity }) => capacity === "fresh") ?? eligible[0] ?? null;
  }

  const director = select("director");
  return {
    project: input.project,
    revision: input.policy?.revision ?? null,
    director,
    performance: input.performance ? select("performance") : null,
    synthesis: director ? { ...director } : null,
    blocked,
  };
}

export function resolveAuditRoute(input: unknown) {
  if (typeof input === "object" && input !== null && "project" in input) {
    return resolveProjectAuditRoute(input);
  }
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
