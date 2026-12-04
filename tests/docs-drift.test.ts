import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../src/lib/frontmatter.ts";
import { HooksBlock } from "../src/schemas/hooks.ts";

const root = join(import.meta.dir, "..");

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function filesIn(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => entry.name);
}

const agentFiles = filesIn("agents").filter((file) => file.endsWith(".md"));

function agentModel(path: string): [string, string] {
  const frontmatter = parseFrontmatter(read(path));
  if (
    !frontmatter ||
    typeof frontmatter !== "object" ||
    !("name" in frontmatter) ||
    typeof frontmatter.name !== "string" ||
    !("model" in frontmatter) ||
    typeof frontmatter.model !== "string"
  ) {
    throw new Error(`${path} needs name and model in its frontmatter`);
  }
  return [frontmatter.name, frontmatter.model];
}

function documentedCount(value: string | undefined): number {
  if (!value) return Number.NaN;
  if (/^\d+$/.test(value)) return Number(value);

  const smallNumbers =
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
      " ",
    );
  const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
  const [first = "", units = "zero"] = value.toLowerCase().split(/[ -]/);
  const small = smallNumbers.indexOf(first);
  if (small >= 0 && units === "zero") return small;
  const ten = tens.indexOf(first);
  const unit = smallNumbers.indexOf(units);
  return ten >= 2 && unit >= 0 && unit < 10 ? ten * 10 + unit : Number.NaN;
}

test("README.md counts match the files and configured hooks", () => {
  const readme = read("README.md");
  const hooks = HooksBlock.parse(JSON.parse(read("config/40-hooks.json")).hooks);
  const events = Object.values(hooks).filter((groups) => groups.length > 0);
  const commands = events.flatMap((groups) => groups.flatMap((group) => group.hooks));
  const count = String.raw`\b(\d+|[a-z]+(?:-[a-z]+)?)`;
  const hookClaim = readme.match(new RegExp(`${count} hooks on ${count} lifecycle events`, "i"));

  expect(
    documentedCount(readme.match(new RegExp(`${count} role agents`, "i"))?.[1]),
    "role agents",
  ).toBe(agentFiles.length);
  expect(
    documentedCount(readme.match(new RegExp(`${count} topic rules`, "i"))?.[1]),
    "topic rules",
  ).toBe(filesIn("rules").filter((file) => file.endsWith(".md")).length);
  expect(
    documentedCount(readme.match(new RegExp(`${count} stack profiles`, "i"))?.[1]),
    "stack profiles",
  ).toBe(filesIn("profiles").length);
  expect(documentedCount(hookClaim?.[1]), "hooks").toBe(commands.length);
  expect(documentedCount(hookClaim?.[2]), "lifecycle events").toBe(events.length);
});

test("the All Agents table lists every agent with its exact frontmatter model", () => {
  const reference = read("docs/frontmatter-reference.md");
  const table = reference.match(/^### All Agents[^\n]*\n([\s\S]*?)(?=^---$)/m)?.[1] ?? "";
  const rows = [...table.matchAll(/^\| `([\w-]+)`[^|]*\|\s*([^|]+?)\s*\|/gm)];
  const documented = rows.map(([, name, model]) => [name, model]).sort();
  const expected = [
    ...agentFiles.map((file) => agentModel(`agents/${file}`)),
    agentModel("codex/agents/claude-verifier.md"),
  ].sort();

  expect(documented).toEqual(expected);
});

test("Claude model routing matches agent frontmatter", () => {
  const routing =
    read("CLAUDE-FULL.md").match(/^## Claude and Codex routing\n([\s\S]*?)(?=^## )/m)?.[1] ?? "";
  const bullets = routing.matchAll(
    /^- \*\*(Session model|[A-Z][a-z]+ \d+(?:\.\d+)+):\*\* (.*(?:\n {2}.*)*)/gm,
  );
  const documented = [...bullets].flatMap(([, label, body]) => {
    if (!label || !body) throw new Error("Expected a model label and routing text");
    const model =
      label === "Session model" ? "inherit" : `claude-${label.toLowerCase().replace(/[ .]/g, "-")}`;
    return [...body.matchAll(/`([\w-]+)`/g)].map(([, name]) => [name, model]);
  });

  expect(documented.sort()).toEqual(agentFiles.map((file) => agentModel(`agents/${file}`)).sort());
});

function agentRoutes(markdown: string): Map<string, string | null> {
  const table = markdown.match(/^ *\| Work \| Route \|\n((?: *\|[^\n]*\n)+)/m)?.[1] ?? "";
  const routes = new Map<string, string | null>();
  for (const [, work, route] of table.matchAll(/^ *\| ([^|]+?) \| ([^|]+)\|/gm)) {
    if (work && route) routes.set(work, route.match(/^`([\w-]+)`(?! skill)/)?.[1] ?? null);
  }
  return routes;
}

test("Claude and Codex name the same agents for shared delegation routes", () => {
  const claude = agentRoutes(read("CLAUDE-FULL.md"));
  const codex = agentRoutes(read("codex/AGENTS.append.md"));
  expect(codex.size).toBeGreaterThan(0);
  const security = "auth, payments, crypto, input validation";
  expect(claude.get(security), security).toBe("security-reviewer");
  expect(codex.get(security), security).toBe("security-reviewer");
  for (const [work, agent] of codex) {
    expect(claude.get(work), work).toBe(agent);
  }
});
