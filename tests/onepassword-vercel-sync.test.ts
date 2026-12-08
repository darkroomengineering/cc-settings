import { describe, expect, test } from "bun:test";
import {
  type Options,
  parseArgs,
  parseEnvOp,
  type Runner,
  type RunResult,
  redact,
  sync,
} from "../skills/1password/scripts/vercel-sync.ts";

const SECRET = "sk-live-0123456789";
const encoder = new TextEncoder();

describe("parseArgs", () => {
  test("reads both flag spellings and defaults to a dry run", () => {
    expect(parseArgs(["--env-file", ".env.op", "--environment", "production"])).toEqual({
      envFile: ".env.op",
      environment: "production",
      apply: false,
    });
    expect(parseArgs(["--env-file=x", "--environment=preview", "--apply"]).apply).toBe(true);
  });

  test("rejects a missing file, an unknown environment and stray arguments", () => {
    expect(() => parseArgs(["--environment", "production"])).toThrow("--env-file is required");
    expect(() => parseArgs(["--env-file", "x", "--environment", "staging"])).toThrow(
      "--environment must be",
    );
    expect(() => parseArgs(["--env-file", "x", "--environment", "preview", "extra"])).toThrow(
      "unknown argument extra",
    );
  });
});

describe("parseEnvOp", () => {
  test("reads references, quoted or not, and skips comments and blanks", () => {
    const text = [
      "# app-production-envs",
      "",
      "API_KEY=op://Client/app-production-envs/API_KEY",
      'export DB_URL="op://Client/app-production-envs/DB_URL"',
      "TOKEN = 'op://Client/App/TOKEN'",
    ].join("\n");
    expect(parseEnvOp(text)).toEqual([
      { key: "API_KEY", ref: "op://Client/app-production-envs/API_KEY" },
      { key: "DB_URL", ref: "op://Client/app-production-envs/DB_URL" },
      { key: "TOKEN", ref: "op://Client/App/TOKEN" },
    ]);
  });

  test("a plain value fails naming the line and key, never the value", () => {
    let message = "";
    try {
      parseEnvOp(`A=op://v/i/A\nSTRIPE_KEY=${SECRET}`);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("line 2 (STRIPE_KEY)");
    expect(message).not.toContain(SECRET);
  });

  test("a line that is not KEY=value fails", () => {
    expect(() => parseEnvOp("not a variable")).toThrow("line 1");
  });
});

test("redact replaces every occurrence", () => {
  expect(redact(`a ${SECRET} b ${SECRET}`, SECRET)).toBe("a [redacted] b [redacted]");
  expect(redact("text", "")).toBe("text");
});

describe("sync", () => {
  const refs = [
    { key: "API_KEY", ref: "op://Client/App/API_KEY" },
    { key: "DB_URL", ref: "op://Client/App/DB_URL" },
  ];
  const options = (over: Partial<Options> = {}): Options => ({
    envFile: ".env.op",
    environment: "production",
    apply: true,
    ...over,
  });

  function fakeRunner(respond: (argv: string[], input?: string) => Partial<RunResult>) {
    const calls: Array<{ argv: string[]; input?: string }> = [];
    const run: Runner = async (argv, input) => {
      const text = input ? new TextDecoder().decode(input) : undefined;
      calls.push({ argv, input: text });
      return { code: 0, stdout: new Uint8Array(), stderr: "", ...respond(argv, text) };
    };
    return { run, calls };
  }

  test("dry run lists key names only and runs nothing", async () => {
    const { run, calls } = fakeRunner(() => ({}));
    const out: string[] = [];
    expect(await sync(refs, options({ apply: false }), run, (l) => out.push(l))).toBe(0);
    expect(calls).toEqual([]);
    expect(out).toEqual([
      "would push API_KEY",
      "would push DB_URL",
      "Dry run: 2 variable(s) for production. Add --apply to push them.",
    ]);
  });

  test("apply pipes each op read value into vercel env add and never logs it", async () => {
    const { run, calls } = fakeRunner((argv) =>
      argv[0] === "op" ? { stdout: encoder.encode(`${SECRET}-${argv[3]?.slice(-6)}`) } : {},
    );
    const out: string[] = [];
    expect(await sync(refs, options({ environment: "preview" }), run, (l) => out.push(l))).toBe(0);
    expect(calls).toEqual([
      { argv: ["op", "read", "--no-newline", "op://Client/App/API_KEY"], input: undefined },
      {
        argv: ["vercel", "env", "add", "API_KEY", "preview", "--force"],
        input: `${SECRET}-PI_KEY`,
      },
      { argv: ["op", "read", "--no-newline", "op://Client/App/DB_URL"], input: undefined },
      { argv: ["vercel", "env", "add", "DB_URL", "preview", "--force"], input: `${SECRET}-DB_URL` },
    ]);
    expect(out.join("\n")).not.toContain(SECRET);
    expect(out.at(-1)).toBe("2 of 2 variable(s) pushed to preview.");
  });

  test("a failed op read skips vercel for that key and exits 1", async () => {
    const { run, calls } = fakeRunner((argv) =>
      argv[0] === "op" && argv[3]?.endsWith("API_KEY") ? { code: 1 } : {},
    );
    const out: string[] = [];
    expect(await sync(refs, options(), run, (l) => out.push(l))).toBe(1);
    expect(calls.map((c) => c.argv[0])).toEqual(["op", "op", "vercel"]);
    expect(out[0]).toBe("API_KEY: op read failed (exit 1); nothing pushed");
  });

  test("a failed vercel env add shows its output with the value redacted", async () => {
    const { run } = fakeRunner((argv) =>
      argv[0] === "op"
        ? { stdout: encoder.encode(SECRET) }
        : { code: 1, stdout: encoder.encode(`bad value ${SECRET}`), stderr: "Error: not linked" },
    );
    const out: string[] = [];
    expect(await sync(refs.slice(0, 1), options(), run, (l) => out.push(l))).toBe(1);
    expect(out.join("\n")).not.toContain(SECRET);
    expect(out[0]).toContain("API_KEY: vercel env add failed (exit 1)");
    expect(out[0]).toContain("bad value [redacted]");
    expect(out[0]).toContain("Error: not linked");
  });
});
