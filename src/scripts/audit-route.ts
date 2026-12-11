import { resolveAuditRoute } from "../lib/audit-routing.ts";

try {
  const route = resolveAuditRoute(await Bun.stdin.json());
  console.log(JSON.stringify(route));
  if (!route.director) {
    console.error("No eligible audit route.");
    process.exitCode = 2;
  }
} catch {
  console.error(
    "Expected audit metadata on stdin: performance, allowed, available, optional exhausted.",
  );
  process.exitCode = 1;
}
