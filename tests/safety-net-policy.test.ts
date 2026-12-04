import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hook = join(import.meta.dir, "../src/hooks/safety-net.ts");
const fixtures: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-safety-policy-"));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

async function run(command: string, cwd = fixture()): Promise<{ exit: number; output: string }> {
  const subprocess = Bun.spawn([process.execPath, hook], {
    cwd: tmpdir(),
    stdin: new Blob([JSON.stringify({ cwd, tool_name: "Bash", tool_input: { command } })]),
    stdout: "pipe",
    stderr: "inherit",
  });
  return { output: await new Response(subprocess.stdout).text(), exit: await subprocess.exited };
}

async function denied(command: string, reason: string, cwd?: string): Promise<string> {
  const { exit, output } = await run(command, cwd);
  expect(exit).toBe(2);
  expect(JSON.parse(output)).toMatchObject({
    decision: "block",
    reason: expect.stringContaining(reason),
  });
  return output;
}

async function allowed(command: string, cwd?: string): Promise<void> {
  expect(await run(command, cwd)).toEqual({ exit: 0, output: "" });
}

describe("Bun package manager policy", () => {
  test.each([
    ["npm install", "bun install"],
    ["npm --prefix app i some-package", "bun install"],
    ["npm add some-package", "bun add"],
    ["npm ci", "bun install --frozen-lockfile"],
    ["cd app && pnpm install", "bun install"],
    ["pnpm -r add some-package", "bun add"],
    ["pnpm i", "bun install"],
    ["yarn", "bun install"],
    ["yarn install --immutable", "bun install"],
    ["yarn workspace app add some-package", "bun add"],
    ["npx some-package", "bunx"],
    ["npx -y expo@latest start", "bunx"],
    ["npx --package=some-package expo start", "bunx"],
    ["npm exec some-package", "bunx"],
    ["npm x -y some-package", "bunx"],
    ["npm --prefix app exec -c 'some-tool'", "bunx"],
  ])("blocks %s", (cmd, reason) => denied(cmd, reason));

  test.each([
    "npm run build",
    "npm view some-package",
    "npm info some-package",
    "pnpm run install",
    "yarn --version",
    "yarn run add",
    "bun install",
    "npx expo start",
    "npx react-doctor --diff",
    "cd app && npx deslop --json",
    "npx --yes expo start",
    "npm exec expo start",
    "echo 'npm install'",
  ])("allows %s", (cmd) => allowed(cmd));
});

describe("Conventional commit subjects", () => {
  test.each([
    "git commit -m 'update'",
    "git commit -am'fix:no space'",
    "git commit --message='Fix: wrong case'",
    "cd app && git commit -m 'feat(): empty scope'",
    "git commit -m 'bad subject' -m 'fix: body only'",
    "git commit -m $'bad subject\\nfix: body only'",
  ])("blocks %s", (cmd) => denied(cmd, "conventional prefix"));

  test.each([
    "git commit -m 'fix: handle errors'",
    "git commit -m 'feat(parser)!: change output'",
    "git commit --message='perf: reduce allocations'",
    "git commit -m 'Merge branch feature'",
    "git commit --amend --no-edit",
    "git commit",
    "git commit -- -m",
    `echo "git commit -m 'bad subject'"`,
  ])("allows %s", (cmd) => allowed(cmd));

  test("uses the first line of the message file in the command directory", async () => {
    const cwd = fixture();
    const app = join(cwd, "app");
    mkdirSync(app);
    writeFileSync(join(app, "message file"), "update\n\nfix: body only\n");
    await denied("cd app && git commit -F 'message file'", "conventional prefix", cwd);
    writeFileSync(join(app, "message file"), `revert: restore default\n\n${"x".repeat(5000)}`);
    await allowed("git -C app commit --file='message file'", cwd);
  });
});

describe("Explicit staging paths", () => {
  test.each([
    "git add -A",
    "git add --all",
    "git add .",
    "git add -A .",
    "cd x && git add -A",
    "git -C x add -- .",
    "git add -vA",
  ])("blocks %s", (cmd) => denied(cmd, "Stage specific paths"));

  test.each([
    "git add -u",
    "git add src/file.ts README.md",
    "git add -- -A --all",
    "echo git add -A",
  ])("allows %s", (cmd) => allowed(cmd));
});

describe("Staged secrets", () => {
  function repoWithStagedFile(name: string, contents: string): string {
    const cwd = fixture();
    git(cwd, "init", "--quiet");
    writeFileSync(join(cwd, name), contents);
    git(cwd, "add", "-f", "--", name);
    return cwd;
  }

  test.each([
    ["AWS access key ID", `AKIA${"0".repeat(16)}`],
    ["GitHub token", `ghp_${"0".repeat(36)}`],
    ["Slack token", `xoxb-${"0".repeat(10)}-${"0".repeat(20)}`],
    ["private key header", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["sk- API key", `sk-${"0".repeat(20)}`],
    ["sk- API key", `sk-ant-${"0".repeat(16)}`],
  ])("blocks and redacts %s", async (pattern, secret) => {
    const cwd = repoWithStagedFile("payload sample.txt", `value=${secret}\n`);
    writeFileSync(join(cwd, "earlier.txt"), "clean content\n");
    git(cwd, "add", "--", "earlier.txt");
    const output = await denied("git commit -m 'chore: add sample'", pattern, cwd);
    expect(JSON.parse(output).reason).toContain("payload sample.txt");
    expect(output).not.toContain(secret);
    await allowed("git status --short", cwd);
  });

  test.each([".env", ".env.local", ".envrc"])("blocks staged %s", async (name) => {
    const cwd = repoWithStagedFile(name, "");
    await denied("git commit --no-edit", "Staged dotenv file", cwd);
  });

  test("scans the index reached through cd or git -C", async () => {
    const cwd = fixture();
    const app = join(cwd, "repo");
    mkdirSync(app);
    git(app, "init", "--quiet");
    writeFileSync(join(app, ".env.test"), "EXAMPLE=value\n");
    git(app, "add", "-f", "--", ".env.test");
    await denied("cd repo && git commit", ".env.test", cwd);
    await denied("git -C repo commit", ".env.test", cwd);
  });

  test("allows dotenv examples, placeholders, and secrets outside the index", async () => {
    const cwd = repoWithStagedFile(".env.example", "TOKEN=sk-example\n");
    writeFileSync(join(cwd, ".env.example"), `TOKEN=sk-${"0".repeat(20)}\n`);
    writeFileSync(join(cwd, ".env"), "TOKEN=unstaged\n");
    await allowed("git commit -m 'docs: add example'", cwd);
  });

  test("fails open when Git cannot read an index", () => allowed("git commit -m 'fix: example'"));
});
