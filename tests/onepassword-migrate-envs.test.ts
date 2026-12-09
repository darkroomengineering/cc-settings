import { describe, expect, test } from "bun:test";
import {
  extract,
  migrate,
  type OpItem,
  parseArgs,
  parseEnvText,
  parseSource,
  type Runner,
} from "../skills/1password/scripts/migrate-envs.ts";

const SECRET = "sk-live-0123456789";

const note = (body: string, fields: OpItem["fields"] = []): OpItem => ({
  fields: [{ id: "notesPlain", purpose: "NOTES", label: "notesPlain", value: body }, ...fields],
});

describe("parseArgs", () => {
  test("requires a hyphenated -envs target", () => {
    expect(() =>
      parseArgs(["--vault", "X", "--to", "Lightfield - Production envs", "--from", "a"]),
    ).toThrow("lowercase");
  });
  test("reads repeated --from", () => {
    const o = parseArgs(["--vault=X", "--to", "x-production-envs", "--from", "a", "--from=b=KEY"]);
    expect(o.sources).toEqual([{ title: "a" }, { title: "b", key: "KEY" }]);
  });
  test("a title with = and no key stays a title", () => {
    expect(parseSource("token (a=b c)")).toEqual({ title: "token (a=b c)" });
  });
});

describe("parseEnvText", () => {
  test("parses comments, export, quotes and inline comments", () => {
    const { entries, problems } = parseEnvText(
      `# c\nexport A=1\nB="two words"\nC=3 # note\nD=x=y\n`,
    );
    expect(problems).toEqual([]);
    expect([...entries]).toEqual([
      ["A", "1"],
      ["B", "two words"],
      ["C", "3"],
      ["D", "x=y"],
    ]);
  });
  test("a repeated key with the same value is not a problem", () => {
    expect(parseEnvText("A=1\nA=1").problems).toEqual([]);
  });
  test("a repeated key with another value is, without the values", () => {
    const { problems } = parseEnvText(`A=${SECRET}\nA=other`);
    expect(problems).toEqual(["line 2: A appears twice with different values; keep one"]);
  });
  test("free text and open quotes are reported by line only", () => {
    const { problems } = parseEnvText(`token is ${SECRET}\nB="${SECRET}`);
    expect(problems.join(" ")).not.toContain(SECRET);
    expect(problems).toHaveLength(2);
  });
});

describe("extract", () => {
  test("takes upper-case fields and leaves metadata out", () => {
    const r = extract(
      note("A=1", [
        { label: "B_KEY", value: "2" },
        { label: "Owner", value: "x" },
      ]),
      {
        title: "t",
      },
    );
    expect([...r.entries.keys()]).toEqual(["A", "B_KEY"]);
    expect(r.skipped).toEqual(["Owner"]);
  });
  test("a single-value note becomes the named key", () => {
    expect(extract(note(SECRET), { title: "t", key: "TOKEN" }).entries.get("TOKEN")).toBe(SECRET);
  });
  test("a single concealed field becomes the named key", () => {
    const item = note("", [{ type: "CONCEALED", label: "credential", value: SECRET }]);
    expect(extract(item, { title: "t", key: "TOKEN" }).entries.get("TOKEN")).toBe(SECRET);
  });
  test("an ambiguous single-value item is a problem", () => {
    const r = extract(note("a\nb"), { title: "t", key: "TOKEN" });
    expect(r.entries.size).toBe(0);
    expect(r.problems[0]).toContain("move it by hand");
  });
});

describe("migrate", () => {
  const fake = (items: Record<string, OpItem>) => {
    const calls: string[][] = [];
    const run: Runner = async (argv, input) => {
      calls.push(argv);
      if (argv[2] === "list") {
        return { code: 0, stdout: JSON.stringify(Object.keys(items).map((title) => ({ title }))) };
      }
      if (argv[2] === "create") {
        const created = JSON.parse(input ?? "{}") as OpItem;
        items[created.title as string] = created;
        return { code: 0, stdout: input ?? "" };
      }
      const item = items[argv[3] as string];
      return item ? { code: 0, stdout: JSON.stringify(item) } : { code: 1, stdout: "" };
    };
    return { run, calls };
  };
  const options = (apply: boolean) =>
    parseArgs([
      "--vault",
      "V",
      "--to",
      "p-production-envs",
      "--from",
      "old",
      ...(apply ? ["--apply"] : []),
    ]);

  test("a dry run creates nothing and prints no value", async () => {
    const { run, calls } = fake({ old: note(`A=${SECRET}`) });
    const lines: string[] = [];
    expect(await migrate(options(false), run, (l) => lines.push(l))).toBe(0);
    expect(calls.some((c) => c[2] === "create")).toBe(false);
    expect(lines.join("\n")).not.toContain(SECRET);
  });
  test("apply creates concealed fields from stdin and verifies them", async () => {
    const items: Record<string, OpItem> = { old: note(`A=${SECRET}`) };
    const { run, calls } = fake(items);
    const lines: string[] = [];
    expect(await migrate(options(true), run, (l) => lines.push(l))).toBe(0);
    const create = calls.find((c) => c[2] === "create") as string[];
    expect(create.join(" ")).not.toContain(SECRET);
    expect(items["p-production-envs"]?.fields?.find((f) => f.label === "A")).toMatchObject({
      type: "CONCEALED",
      value: SECRET,
    });
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.at(-2)).toContain("match the source");
  });
  test("an existing target is never overwritten", async () => {
    const { run, calls } = fake({ old: note("A=1"), "p-production-envs": note("") });
    expect(await migrate(options(true), run, () => {})).toBe(1);
    expect(calls.some((c) => c[2] === "create")).toBe(false);
  });
});
