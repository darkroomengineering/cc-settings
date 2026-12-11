import { expect, test } from "bun:test";
import { AuditRouteInput, resolveAuditRoute } from "../src/lib/audit-routing.ts";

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

async function preview(input: unknown) {
  const proc = Bun.spawn([process.execPath, "src/scripts/audit-route.ts"], {
    cwd: `${import.meta.dir}/..`,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: "" },
  });
  return Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
}

test("preview requires no installed CLI and does not echo invalid metadata", async () => {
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
