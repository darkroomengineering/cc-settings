import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuditRouteInput,
  ProjectAuditInput,
  resolveAuditRoute,
  resolveProjectAuditRoute,
} from "../src/lib/audit-routing.ts";
import { readSettings, runPublicAudit } from "../src/scripts/audit-route.ts";

const full = AuditRouteInput.parse({
  performance: true,
  allowed: ["claude", "codex", "agy"],
  available: ["claude", "codex", "agy"],
});

test.each([
  [[], null, null],
  [["claude"], "claude-opus-5-5", "claude-sonnet-5-5"],
  [["codex"], "gpt-6.3-astra", "gpt-6.2-sol"],
  [["agy"], "gemini-4-hydrogen-medium", "gemini-4-neon-high"],
  [["claude", "codex"], "gpt-6.3-astra", "gpt-6.2-sol"],
  [["claude", "agy"], "claude-opus-5-5", "gemini-4-neon-high"],
  [["agy", "codex"], "gpt-6.3-astra", "gemini-4-neon-high"],
  [["claude", "codex", "agy"], "gpt-6.3-astra", "gemini-4-neon-high"],
] as const)("routes audit stages with %j available", (harnesses, director, performance) => {
  const route = resolveAuditRoute({ ...full, available: [...harnesses] });
  expect(route.director?.model ?? null).toBe(director);
  expect(route.synthesis).toEqual(route.director);
  expect(route.performance?.model ?? null).toBe(performance);
});

test("policy, availability and exhaustion each veto a route", () => {
  const route = resolveAuditRoute({
    ...full,
    allowed: ["agy", "claude"],
    available: ["codex", "claude"],
    exhausted: ["claude"],
  });
  expect(route).toEqual({ director: null, performance: null, synthesis: null });
  const fallback = resolveAuditRoute({ ...full, exhausted: ["codex", "agy"] });
  expect(fallback.director?.harness).toBe("claude");
  expect(fallback.performance?.harness).toBe("claude");
});

test("Neon only investigates performance when the mode includes it", () => {
  expect(resolveAuditRoute({ ...full, performance: false }).performance).toBeNull();
  expect(resolveAuditRoute(full).performance?.model).toBe("gemini-4-neon-high");
});

async function preview(input: unknown, args: string[] = [], home?: string) {
  const script = join(import.meta.dir, "..", "src", "scripts", "audit-route.ts");
  const proc = Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    cwd: home ?? join(import.meta.dir, ".."),
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: "", HOME: home, USERPROFILE: home },
  });
  return Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
}

test("preview requires no installed CLI and does not echo invalid metadata", async () => {
  expect((await preview(full, ["--preview-public", "", "r7"]))[0]).toBe(1);
  expect((await preview(full, ["--preview-public", "demo", ""]))[0]).toBe(1);
  const [code, output] = await preview(full);
  expect(code).toBe(0);
  expect(JSON.parse(output)).toEqual(resolveAuditRoute(full));
  const [blocked, empty] = await preview({ ...full, allowed: [] });
  expect(blocked).toBe(2);
  expect(JSON.parse(empty).director).toBeNull();
  const [invalid, stdout, stderr] = await preview({ ...full, privateCanary: "secret" });
  expect(invalid).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).not.toMatch(/privateCanary|secret/);
});

test("malformed inputs cannot authorize a route", () => {
  for (const override of [
    { allowed: undefined },
    { allowed: "codex" },
    { available: ["unknown"] },
    { exhausted: null },
    { performance: "false" },
    { mode: "bogus" },
    { force: true },
  ]) {
    expect(AuditRouteInput.safeParse({ ...full, ...override }).success).toBe(false);
  }
});

const now = 1_800_000_000_000;
const available = [
  { harness: "claude", account: "studio", models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
  { harness: "codex", account: "studio", models: ["gpt-6.3-astra", "gpt-6.2-sol"] },
  {
    harness: "agy",
    account: "studio",
    models: [
      "gemini-4-hydrogen-medium",
      "gemini-4-neon-high",
      "claude-opus-5-5-medium",
      "claude-sonnet-5-5-medium",
    ],
  },
];
const policy = {
  project: "demo",
  revision: "r7",
  profile: "approved-cloud",
  effectiveAt: now,
  expiresAt: now + 1_000,
  allowed: available,
};
const project = { project: policy.project, now, policy, available, performance: true };

test.each([
  [[], null, null],
  [["claude"], "claude", "claude"],
  [["codex"], "codex", "codex"],
  [["agy"], "agy", "agy"],
  [["claude", "codex"], "codex", "codex"],
  [["claude", "agy"], "claude", "agy"],
  [["codex", "agy"], "codex", "agy"],
  [["claude", "codex", "agy"], "codex", "agy"],
] as const)("project routing with %j installed", (harnesses, director, performance) => {
  const installed: readonly string[] = harnesses;
  const route = resolveProjectAuditRoute({
    ...project,
    available: available.filter(({ harness }) => installed.includes(harness)),
  });
  expect(route.director?.harness ?? null).toBe(director);
  expect(route.performance?.harness ?? null).toBe(performance);
  expect(route.synthesis).toEqual(route.director);
  expect(route.revision).toBe(policy.revision);
});

test.each([
  [{ policy: undefined }, "missing-policy"],
  [{ project: "other" }, "project-mismatch"],
  [{ expectedRevision: "r6" }, "revision-changed"],
  [{ now: now - 1 }, "policy-not-effective"],
  [{ now: policy.expiresAt }, "expired-policy"],
  [{ policy: { ...policy, profile: "disabled" } }, "ai-disabled"],
  [{ policy: { ...policy, profile: "local-only" } }, "no-local-planner"],
  [{ policy: { ...policy, allowed: [] } }, "denied"],
] as const)("blocks every stage for %j", (override, reason) => {
  const result = resolveProjectAuditRoute({ ...project, ...override });
  expect(result.director).toBeNull();
  expect(result.performance).toBeNull();
  expect(result.synthesis).toBeNull();
  expect(result.blocked.length).toBeGreaterThan(0);
  expect(result.blocked.every((entry) => entry.reason === reason)).toBe(true);
});

test("explicit model selection cannot widen account or model permissions", () => {
  const input = {
    ...project,
    requested: { director: "gpt-6.3-astra", performance: "gemini-4-neon-high" },
    policy: {
      ...policy,
      profile: "restricted",
      allowed: [
        { harness: "codex", account: "personal", models: ["gpt-6.3-astra"] },
        { harness: "codex", account: "studio", models: ["gpt-6.2-sol"] },
        { harness: "agy", account: "studio", models: ["gemini-4-hydrogen-medium"] },
      ],
    },
  };
  const result = resolveProjectAuditRoute(input);
  expect(result.director).toBeNull();
  expect(result.performance).toBeNull();
  expect(result.blocked).toEqual([
    { stage: "director", model: "gpt-6.3-astra", reason: "unavailable" },
    { stage: "performance", model: "gemini-4-neon-high", reason: "denied" },
  ]);
});

test("Neon cannot direct an audit or run outside performance scope", () => {
  const result = resolveProjectAuditRoute({
    ...project,
    performance: false,
    requested: { director: "gemini-4-neon-high", performance: "gemini-4-neon-high" },
  });
  expect(result.director).toBeNull();
  expect(result.performance).toBeNull();
  expect(result.blocked).toEqual([
    { stage: "director", model: "gemini-4-neon-high", reason: "unsupported" },
  ]);
});

const reading = { account: "studio", observedAt: now, pool: "codex", remaining: 0 };

test("fresh exhaustion vetoes explicit models, stale and future data cannot", () => {
  const request = { ...project, requested: { director: "gpt-6.3-astra" } };
  const stale = { ...reading, observedAt: now - 600_001 };
  const future = { ...reading, observedAt: now + 1, remaining: 100 };
  const fresh = { ...reading, observedAt: now - 600_000 };
  const current = resolveProjectAuditRoute({
    ...request,
    capacity: [future, fresh, { ...fresh, remaining: 100 }],
  });
  expect(current.director).toBeNull();
  expect(current.blocked).toContainEqual({
    stage: "director",
    model: "gpt-6.3-astra",
    reason: "exhausted",
  });
  expect(resolveProjectAuditRoute({ ...request, capacity: [stale] }).director?.capacity).toBe(
    "stale",
  );
  expect(resolveProjectAuditRoute({ ...request, capacity: [future] }).director?.capacity).toBe(
    "unknown",
  );
});

test("prefer confirmed capacity, scope observations to the account and honor eligible pins", () => {
  const input = {
    ...project,
    capacity: [
      { ...reading, account: "other" },
      { ...reading, pool: "claude", remaining: 20 },
    ],
  };
  expect(resolveProjectAuditRoute(input).director?.harness).toBe("claude");
  const pinned = resolveProjectAuditRoute({ ...input, requested: { director: "gpt-6.3-astra" } });
  expect(pinned.director?.harness).toBe("codex");
  expect(pinned.director?.capacity).toBe("unknown");
});

test("Claude hosted on AGY retains independent quota and Claude authorship", () => {
  const result = resolveProjectAuditRoute({
    ...project,
    capacity: [
      reading,
      { ...reading, pool: "claude" },
      { ...reading, pool: "agy-gemini" },
      { ...reading, pool: "agy-claude", remaining: 90 },
    ],
  });
  for (const stage of [result.director, result.synthesis, result.performance]) {
    expect(stage).toMatchObject({
      family: "claude",
      harness: "agy",
      pool: "agy-claude",
      capacity: "fresh",
    });
  }
});

test("the project-only resolver rejects legacy previews and malformed metadata", () => {
  for (const invalid of [
    full,
    { ...project, now: "today" },
    { ...project, policy: { ...policy, allowed: ["codex"] } },
    { ...project, policy: { ...policy, bypass: true } },
    { ...project, capacity: [{ ...reading, remaining: 101 }] },
    { ...project, available: [{ harness: "agy", account: "", models: ["x"] }] },
    { ...project, text: "client prompt" },
  ]) {
    expect(ProjectAuditInput.safeParse(invalid).success).toBe(false);
    expect(() => resolveProjectAuditRoute(invalid)).toThrow();
  }
});

test("project previews run offline and preserve the revision", async () => {
  const [code, output] = await preview({ ...project, expectedRevision: policy.revision });
  expect(code).toBe(0);
  expect(JSON.parse(output)).toEqual(resolveProjectAuditRoute(project));
  const [blocked, result] = await preview({ ...project, expectedRevision: "old" });
  expect(blocked).toBe(2);
  expect(JSON.parse(result).director).toBeNull();
  const [partial] = await preview({ ...project, requested: { performance: "forbidden" } });
  expect(partial).toBe(2);
});

const seats = available.map((entry) => ({ ...entry, account: "current" }));
const approved = {
  evidenceSha256: Bun.SHA256.hash("fixture", "hex"),
  project: "demo",
  performance: true,
  available: seats,
  policy: { ...policy, effectiveAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, allowed: seats },
};

test("Programa and stdin previews agree on fresh and stale Gemini exhaustion", async () => {
  const home = await mkdtemp(join(tmpdir(), "engine-preview-"));
  const dir = join(home, ".engine");
  const { evidenceSha256, ...metadata } = approved;
  try {
    await Bun.write(
      join(dir, "public-audit.json"),
      JSON.stringify({ ...approved, capacitySource: "programa" }),
    );
    const clock = Date.now();
    for (const [observedAt, model] of [
      [clock - 60_000, "gpt-6.2-sol"],
      [clock - 3_600_000, "gemini-4-neon-high"],
    ] as const) {
      const capacity = [{ account: "current", pool: "agy-gemini", observedAt, remaining: 0 }];
      await Bun.write(join(dir, "programa-capacity.json"), JSON.stringify({ capacity }));
      const input = { ...metadata, capacity, now: clock, expectedRevision: "r7" };
      const [direct, saved] = await Promise.all([
        preview(input, [], home),
        preview("private-canary", ["--preview-public", "demo", "r7"], home),
      ]);
      expect(direct[0]).toBe(0);
      expect(saved[0]).toBe(direct[0]);
      const route = JSON.parse(saved[1]);
      expect(route).toEqual(JSON.parse(direct[1]));
      expect(route.director.model).toBe("gpt-6.3-astra");
      expect(route.performance.model).toBe(model);
      expect(saved[1] + saved[2]).not.toContain(evidenceSha256);
      expect(saved[1] + saved[2]).not.toContain("private-canary");
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Programa can affect capacity only and cannot redirect an in-flight investigation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-usage-"));
  const file = join(dir, "programa-capacity.json");
  const settings = () => readSettings(dir);
  try {
    await Bun.write(
      join(dir, "public-audit.json"),
      JSON.stringify({ ...approved, capacitySource: "programa" }),
    );
    await expect(settings()).rejects.toThrow();
    for (const invalid of [{ capacity: [], policy: {} }, { capacity: [reading] }]) {
      await Bun.write(file, JSON.stringify(invalid));
      await expect(settings()).rejects.toThrow();
    }
    await Bun.write(file, JSON.stringify({ capacity: [] }));
    let calls = 0;
    await expect(
      runPublicAudit(
        "demo",
        "r7",
        settings,
        async () => "fixture",
        async () => {
          calls++;
          await Bun.write(
            file,
            JSON.stringify({
              capacity: [{ ...reading, account: "current", observedAt: Date.now() }],
            }),
          );
          return "brief";
        },
      ),
    ).rejects.toThrow("Route changed");
    expect(calls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("revalidate before each public stage and synthesize on the director", async () => {
  const calls: string[] = [];
  let reads = 0;
  const result = await runPublicAudit(
    "demo",
    "r7",
    async () => {
      reads++;
      return approved;
    },
    async () => "fixture",
    async (_, model, prompt) => {
      expect(prompt).toContain("fixture");
      calls.push(model);
      return "report";
    },
  );
  expect(reads).toBe(4);
  expect(calls).toEqual(["gpt-6.3-astra", "gemini-4-neon-high", "gpt-6.3-astra"]);
  expect(result.report).toBe("report");
});

test("no evidence read or provider call on an ineligible public route", async () => {
  for (const input of [
    ...["restricted", "disabled", "local-only"].map((profile) => ({
      ...approved,
      policy: { ...approved.policy, profile },
    })),
    { ...approved, policy: { ...approved.policy, revision: "other" } },
    { ...approved, available },
    { ...approved, requested: { performance: "forbidden" } },
    { ...approved, project: "other" },
    full,
  ]) {
    let touched = false;
    const touch = async () => {
      touched = true;
      return "fixture";
    };
    await expect(runPublicAudit("demo", "r7", async () => input, touch, touch)).rejects.toThrow();
    expect(touched).toBe(false);
  }
});

test("reject a different public packet before any provider call", async () => {
  const large = "é".repeat(32001);
  await expect(
    runPublicAudit(
      "demo",
      "r7",
      async () => ({ ...approved, evidenceSha256: Bun.SHA256.hash(large, "hex") }),
      async () => large,
      async () => "unexpected",
    ),
  ).rejects.toThrow("Invalid evidence");
  let calls = 0;
  await expect(
    runPublicAudit(
      "demo",
      "r7",
      async () => approved,
      async () => "fixture changed",
      async () => {
        calls++;
        return "brief";
      },
    ),
  ).rejects.toThrow("Invalid evidence");
  expect(calls).toBe(0);
});

test("a change after direction stops handoff without fallback", async () => {
  for (const changed of [
    { ...approved, evidenceSha256: "0".repeat(64) },
    { ...approved, policy: { ...approved.policy, revision: "r8" } },
    {
      ...approved,
      capacity: [{ account: "current", pool: "agy-gemini", remaining: 0, observedAt: Date.now() }],
    },
  ]) {
    let calls = 0;
    await expect(
      runPublicAudit(
        "demo",
        "r7",
        async () => (calls ? changed : approved),
        async () => "fixture",
        async () => {
          calls++;
          return "brief";
        },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  }
});
