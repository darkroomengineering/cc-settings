// agents/linear.md is a prompt, so these tests pin the rules that keep a merged
// issue out of Done while "Verified by logic, not live" items are open. The
// GitHub integration sets Done on merge before the agent runs; each rule below
// is one the agent needs to undo that.
//
// Failure modes covered:
//  - the `merged` row lets an integration-set Done stand
//  - the `merged` steps skip reading the current status
//  - the steps never move Done back to In Review, or drop the comment format
//  - the Idempotence rule forbids the revert ("Done stays Done" with no exception)
//  - the agent fights a person who set Done after an earlier revert
//  - `reconcile` re-applies Done to a held issue

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const md = await readFile(join(ROOT, "agents", "linear.md"), "utf8");

function tableRow(event: string): string {
  const row = md.split("\n").find((line) => line.startsWith(`| \`${event}\` |`));
  expect(row).toBeDefined();
  return row ?? "";
}

function mergedSteps(): string {
  const start = md.indexOf("For `merged`,");
  const end = md.indexOf("For `review-ready`,");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return md.slice(start, end);
}

describe("agents/linear.md merged event", () => {
  test("the merged row holds open items even when GitHub already set Done", () => {
    const row = tableRow("merged");
    expect(row).toContain("Verified by logic, not live");
    expect(row).toMatch(/even when the GitHub integration already set Done/);
  });

  test("the steps read the current status before deciding", () => {
    const steps = mergedSteps();
    const read = steps.indexOf("current status with `get_issue`");
    const guard = steps.indexOf("a person set Done after that revert");
    const revert = steps.indexOf("set it to the hold state, In Review");
    expect(read).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(read);
    expect(revert).toBeGreaterThan(guard);
  });

  test("an automatic Done with open items goes back to In Review with the revert comment", () => {
    const steps = mergedSteps();
    expect(steps).toMatch(
      /Open items and the status is Done, with no such revert comment: set it to the hold state, In Review/,
    );
    expect(steps).toContain(
      "`Merged: <url>. Still open before Done: <the items>. Reverted the GitHub integration's automatic Done.`",
    );
  });

  test("open items with any other status move to the hold state with the hold comment", () => {
    const steps = mergedSteps();
    expect(steps).toMatch(
      /Open items and any other status except Canceled or Duplicate: set it to the hold state when it is not there already/,
    );
    expect(steps).toContain("`Merged: <url>. Still open before Done: <the items>`");
    expect(steps).toMatch(
      /re-read the status once after commenting; if it is Done now, apply step 5/,
    );
  });

  test("a person's Done after a revert in this review cycle is left alone", () => {
    expect(mergedSteps()).toMatch(
      /a comment after the latest closing comment already says `Reverted the GitHub integration's automatic Done`: a person set Done after that revert\. Leave it Done/,
    );
  });

  test("Idempotence allows the merged revert as its one backward move", () => {
    const line = md.split("\n").find((l) => l.startsWith("**Idempotence.**"));
    expect(line).toBeDefined();
    expect(line).toMatch(/Done stays Done, except the `merged` revert of an automatic Done/);
  });

  test("reconcile follows the merged hold", () => {
    expect(tableRow("reconcile")).toContain("follows the `merged` hold");
  });
});
