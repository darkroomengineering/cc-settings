import { afterAll, beforeAll, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { envWithoutPath, prependTestPath } from "./support/portable-process.ts";

const CLI = resolve(import.meta.dir, "../src/scripts/independent-review.ts");
const traceEntry = z.object({
  name: z.string(),
  args: z.array(z.string()),
  input: z.string(),
  cwd: z.string(),
  nested: z.literal("1"),
});
type TraceEntry = z.infer<typeof traceEntry>;

function firstCall(trace: TraceEntry[]): TraceEntry {
  const call = trace.at(0);
  if (!call) throw new Error("Expected a provider invocation.");
  return call;
}

// Windows batch wrappers cannot carry the bridge's JSON arguments verbatim.
let bin: string;
beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "cc-review-providers-"));
  const source = join(bin, "model.js");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const executable = join(bin, "agy" + suffix);
  await writeFile(
    source,
    `import { appendFileSync } from "node:fs";
import { basename } from "node:path";
const name = basename(process.execPath, ".exe");
const args = process.argv.slice(2);
if (name === "codex" && args[0] === "login") process.exit(0);
const input = await Bun.stdin.text();
appendFileSync(process.env.REVIEW_TRACE, JSON.stringify({
  name, args, input, cwd: process.cwd(), nested: process.env.CC_SETTINGS_INDEPENDENT_REVIEW,
}) + "\\n");
console.log(name === "agy" ? process.env.GEMINI_REPLY : \`Opinion from \${name}\`);
`,
  );
  const build = Bun.spawn(
    [process.execPath, "build", "--compile", source, "--outfile", executable],
    {
      stderr: "inherit",
    },
  );
  if ((await build.exited) !== 0) throw new Error("Failed to build review fixture");
  for (const name of ["claude", "codex"]) await link(executable, join(bin, name + suffix));
}, 30_000);

afterAll(async () => {
  if (bin) await rm(bin, { recursive: true, force: true });
});

async function fixture(
  args: string[],
  options: {
    geminiReply?: string;
    repo?: boolean;
    nested?: boolean;
    host?: "claude" | "codex";
    dotenv?: "staged" | "unstaged" | "committed" | "renamed" | "example";
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "cc-independent-review-"));
  try {
    const traceFile = join(dir, "trace.jsonl");
    const env = {
      ...envWithoutPath(),
      PATH: prependTestPath(bin),
      HOME: dir,
      USERPROFILE: dir,
      CLAUDECODE: options.host === "claude" ? "1" : undefined,
      CODEX_SANDBOX: undefined,
      CODEX_THREAD_ID: options.host === "codex" ? "fixture" : undefined,
      CODEX_SANDBOX_NETWORK_DISABLED: undefined,
      CC_SETTINGS_HOME: dir,
      CC_SETTINGS_INDEPENDENT_REVIEW: options.nested ? "1" : undefined,
      REVIEW_TRACE: traceFile,
      AGY_REVIEW_MODEL: undefined,
      GEMINI_REPLY:
        options.geminiReply ??
        [
          JSON.stringify({
            event: "init",
            init: { model: "gemini-4-hydrogen-medium", permission_mode: "strict" },
          }),
          JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: "Gemini reply" },
          }),
        ].join("\n"),
    };
    async function git(...command: string[]) {
      const proc = Bun.spawn(["git", ...command], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if ((await proc.exited) !== 0) throw new Error(stderr);
      return stdout.trim();
    }
    if (options.repo) {
      await git("init", "-q");
      await writeFile(join(dir, "tracked.txt"), "staged example\n");
      await git("add", "--", "tracked.txt");
      const blob = await git("hash-object", "tracked.txt");
      await git("update-ref", "refs/tags/blob-ref", blob);
      await writeFile(join(dir, "tracked.txt"), "unstaged example\n");
      await writeFile(join(dir, "untracked.txt"), "private untracked example\n");
      if (options.dotenv) {
        const commit = (subject: string) =>
          git(
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.org",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            subject,
          );
        await commit("base");
        await git("branch", "base-ref");
        const folder = "nested config";
        await mkdir(join(dir, folder));
        const name = options.dotenv === "example" ? ".env.example" : ".env.local";
        const path = `${folder}/${name}`;
        await writeFile(
          join(dir, path),
          "DATABASE_URL=postgres://fixture:fake@localhost/synthetic\n",
        );
        await git("add", "-f", "--", path);
        if (options.dotenv === "unstaged" || options.dotenv === "renamed") {
          await commit("fixture dotenv");
          if (options.dotenv === "renamed") {
            await git("mv", "--", path, "ordinary.txt");
          } else {
            await writeFile(join(dir, path), "CONFIG=fixture update\n");
          }
        } else if (options.dotenv === "committed") {
          await commit("fixture dotenv");
        }
      }
    }
    const proc = Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const trace = await readFile(traceFile, "utf8").catch(() => "");
    return {
      stdout,
      stderr,
      exit,
      dir,
      trace: trace
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((entry) => traceEntry.parse(JSON.parse(entry))),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an OpenAI author's advisor is Claude and a Claude author's advisor is read-only Codex", async () => {
  const [claude, codex] = await Promise.all([
    fixture(["ask", "--author", "codex", "--", "question"], { host: "claude" }),
    fixture(["ask", "--author", "claude", "--", "question"], { host: "codex" }),
  ]);
  expect(claude.exit, claude.stderr).toBe(0);
  expect(claude.stdout).toContain("Provider: claude");
  expect(firstCall(claude.trace).args).toEqual(
    expect.arrayContaining(["--permission-mode", "dontAsk", "--tools", "", "--safe-mode"]),
  );
  expect(codex.exit, codex.stderr).toBe(0);
  expect(codex.stdout).toContain("Provider: codex");
  expect(firstCall(codex.trace).args).toEqual(
    expect.arrayContaining([
      "--sandbox",
      "read-only",
      "--ignore-user-config",
      "features.shell_tool=false",
      "gpt-6.2-sol",
    ]),
  );
}, 30_000);

test("an OpenAI author's Gemini review uses an isolated workspace and only sends the selected patch", async () => {
  const result = await fixture(["review", "--author", "codex", "--staged"], { repo: true });
  expect(result.exit, result.stderr).toBe(0);
  expect(result.stdout).toContain("Provider: gemini");
  expect(result.trace).toHaveLength(1);
  const call = firstCall(result.trace);
  expect(call.cwd).not.toBe(result.dir);
  expect(call.args).toEqual(
    expect.arrayContaining(["--model", "gemini-4-hydrogen-medium", "--disable-slash-commands"]),
  );
  const settingsFlag = call.args[call.args.indexOf("--settings") + 1];
  if (!settingsFlag) throw new Error("Expected Antigravity session settings.");
  const settings = JSON.parse(settingsFlag);
  expect(settings.toolPermission).toBe("strict");
  expect(settings.permissions.deny).toEqual(
    expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "mcp(*)"]),
  );
  expect(call.input).toContain("+staged example");
  expect(call.input).not.toContain("unstaged example");
  expect(call.input).not.toContain("private untracked");
  expect(call.args.join(" ")).not.toContain("staged example");
}, 30_000);

test("an invalid answer falls back once, but an explicit provider failure stays explicit", async () => {
  const [fallback, explicit] = await Promise.all([
    fixture(["review", "--author", "codex"], { geminiReply: "bad event", repo: true }),
    fixture(["review", "--author", "codex", "--provider", "gemini"], {
      geminiReply: "bad event",
      repo: true,
    }),
  ]);
  expect(fallback.exit, fallback.stderr).toBe(0);
  expect(fallback.stdout).toContain("Provider: claude");
  expect(fallback.trace.map(({ name }) => name)).toEqual(["agy", "claude"]);
  const geminiPrompt = JSON.parse(firstCall(fallback.trace).input).message.content;
  expect(fallback.trace.at(1)?.input).toBe(geminiPrompt);
  expect(explicit.exit).toBe(1);
  expect(explicit.trace.map(({ name }) => name)).toEqual(["agy"]);
}, 30_000);

test("excludes co-authors and refuses to call a model bridge recursively", async () => {
  const [excluded, nested] = await Promise.all([
    fixture(["ask", "--author", "gemini", "--exclude", "codex", "--", "question"]),
    fixture(["ask", "--author", "gemini", "--", "question"], { nested: true }),
  ]);
  expect(excluded.exit, excluded.stderr).toBe(0);
  expect(excluded.trace.map(({ name }) => name)).toEqual(["claude"]);
  expect(nested.exit).toBe(2);
  expect(nested.trace).toEqual([]);
}, 30_000);

test("redacts recognized credentials before the evidence reaches a model", async () => {
  const syntheticApiKey = ["sk", "test", "fake", "credential"].join("-");
  const syntheticSlackToken = ["xoxb", "FAKE", "SLACK", "TOKEN"].join("-");
  const result = await fixture([
    "ask",
    "--author",
    "codex",
    "--provider",
    "claude",
    "--",
    [
      `Synthetic credentials: API_KEY=${syntheticApiKey} and ${syntheticSlackToken}`,
      "AWS_SECRET_ACCESS_KEY=fake-cloud-credential",
      '{"password": "fake-json-password"}',
    ].join("\n"),
  ]);
  expect(result.exit, result.stderr).toBe(0);
  expect(result.stderr).toContain("Recognized secret patterns were redacted");
  expect(firstCall(result.trace).input).toContain("API_KEY=[redacted]");
  expect(firstCall(result.trace).input).not.toContain(syntheticApiKey);
  expect(firstCall(result.trace).input).not.toContain(syntheticSlackToken);
  expect(firstCall(result.trace).input).toContain("AWS_SECRET_ACCESS_KEY=[redacted]");
  expect(firstCall(result.trace).input).not.toContain("fake-cloud-credential");
  expect(firstCall(result.trace).input).toContain('"password": "[redacted]"');
  expect(firstCall(result.trace).input).not.toContain("fake-json-password");
}, 30_000);

test("blocks the request before launching any model if it contains a private key header", async () => {
  const syntheticKeyHeader = ["-----BEGIN", "EXAMPLE", "PRIVATE KEY-----"].join(" ");
  const result = await fixture([
    "ask",
    "--author",
    "codex",
    "--",
    `Synthetic marker: ${syntheticKeyHeader}`,
  ]);
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("No provider was called.");
  expect(result.stderr).not.toContain(syntheticKeyHeader);
  expect(result.trace).toEqual([]);
}, 30_000);

test("rejects a Git ref to a blob in commit review scope", async () => {
  const result = await fixture(["review", "--author", "codex", "--commit", "blob-ref"], {
    repo: true,
  });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("git rev-parse exited");
  expect(result.trace).toEqual([]);
}, 30_000);

test.each([
  ["staged", ["--staged"]],
  ["unstaged", []],
  ["committed", ["--base", "base-ref"]],
  ["committed", ["--commit", "HEAD"]],
  ["renamed", ["--staged"]],
] as const)("blocks %s dotenv changes before contacting a provider", async (dotenv, scope) => {
  const result = await fixture(["review", "--author", "codex", ...scope], { repo: true, dotenv });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("dotenv file");
  expect(result.stderr).not.toContain("postgres://");
  expect(result.trace).toEqual([]);
});

test("allows dotenv templates and redacts recognized credential fields in review input", async () => {
  const result = await fixture(["review", "--author", "codex", "--staged"], {
    repo: true,
    dotenv: "example",
  });
  expect(result.exit, result.stderr).toBe(0);
  expect(firstCall(result.trace).input).toContain("DATABASE_URL=[redacted]");
  expect(firstCall(result.trace).input).not.toContain("postgres://");
});
