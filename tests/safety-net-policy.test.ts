import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each case spawns git several times; Windows runners need well over the 5 s default.
setDefaultTimeout(30_000);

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
    ["npx -p other-package expo", "bunx"],
    ["npx --package expo other-command", "bunx"],
    ["npm exec expo --package other-package", "bunx"],
    ["npm x -p expo --package=other-package expo", "bunx"],
    ["npm --package=other-package exec expo", "bunx"],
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
    "npx --package=expo expo start",
    "npx -p expo expo start",
    "npm exec --package expo -- expo start",
    "npm exec expo -- --package=x",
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
    "git commit --no-edit -m 'update'",
    "git commit --message=update --no-edit",
    "git commit --no-edit -m $'\\n  \\nupdate\\nfix: body only'",
  ])("blocks %s", (cmd) => denied(cmd, "conventional prefix"));

  test.each([
    "git commit -m 'fix: handle errors'",
    "git commit -m 'feat(parser)!: change output'",
    "git commit --message='perf: reduce allocations'",
    "git commit -m 'Merge branch feature'",
    "git commit --amend --no-edit",
    "git commit --no-edit -m $'\\n  \\nfix: handle errors'",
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

  test("checks an explicit message file with --no-edit and leading blank lines", async () => {
    const cwd = fixture();
    const file = join(cwd, "message");
    writeFileSync(file, "\n \t\r\nupdate\nfix: body only\n");
    await denied("git commit --no-edit -F message", "conventional prefix", cwd);
    writeFileSync(file, "\n \t\r\nfix: update\n");
    await allowed("git commit --file=message --no-edit", cwd);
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
    "git add ./",
    "git add -- .//",
    "git add :/",
    "git add ':(top)'",
    "git add :/.",
  ])("blocks %s", (cmd) => denied(cmd, "Stage specific paths"));

  test.each([
    "git add -u",
    "git add src/file.ts README.md",
    "git add ./src/a.ts",
    "git add ':(top)src/a.ts'",
    "git add -- -A --all",
    "echo git add -A",
  ])("allows %s", (cmd) => allowed(cmd));
});

describe("Staged secrets", () => {
  const sampleToken = `ghp_${"0".repeat(36)}`;

  function repoWithStagedFile(name: string, contents: string): string {
    const cwd = fixture();
    git(cwd, "init", "--quiet");
    writeFileSync(join(cwd, name), contents);
    git(cwd, "add", "-f", "--", name);
    return cwd;
  }

  function repoWithTrackedFile(name: string, contents: string): string {
    const cwd = repoWithStagedFile(name, contents);
    git(
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      "initial",
    );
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

  test("allows a staged .env.op of 1Password references, but still scans its content", async () => {
    const cwd = repoWithStagedFile(".env.op", "API_KEY=op://Client/app-production-envs/API_KEY\n");
    await allowed("git commit -m 'chore: add env references'", cwd);
    writeFileSync(join(cwd, ".env.op"), `API_KEY=sk-${"0".repeat(20)}\n`);
    git(cwd, "add", "--", ".env.op");
    await denied("git commit -m 'chore: add env references'", "sk- API key", cwd);
  });

  test("fails open when Git cannot read an index", () => allowed("git commit -m 'fix: example'"));

  test("checks staged dotenv filenames even when the patch exceeds 1 MiB", async () => {
    const cwd = repoWithStagedFile("bun.lock", `${sampleToken}\n${"entry\n".repeat(200_000)}`);
    await allowed("git commit -m 'chore: update lockfile'", cwd);
    const name = `.env.${sampleToken}`;
    writeFileSync(join(cwd, name), "");
    git(cwd, "add", "--", name);
    const output = await denied("git commit", "Staged dotenv file [redacted path]", cwd);
    expect(output).not.toContain(sampleToken);
  });

  test("blocks when Git cannot list staged filenames in a known repository", async () => {
    const cwd = repoWithStagedFile("safe.txt", "clean\n");
    writeFileSync(join(cwd, ".git", "index"), "invalid index");
    await denied("git commit", "Unable to verify filenames", cwd);
  });

  test.each([
    "git commit -a -m 'fix: update'",
    "git commit --all --message='fix: update'",
    "git commit -am'fix: update'",
    "git commit -m 'fix: update' payload.txt",
    "git commit --only -m 'fix: update' -- payload.txt",
    "git commit --include -m 'fix: update' payload.txt",
  ])("checks tracked changes for %s", async (command) => {
    const cwd = repoWithTrackedFile("payload.txt", "clean\n");
    writeFileSync(join(cwd, "payload.txt"), `value=${sampleToken}\n`);
    await denied(command, "Staged GitHub token", cwd);
  });

  test("checks tracked dotenv changes and permits deletions", async () => {
    const cwd = repoWithTrackedFile(".env.local", "EXAMPLE=old\n");
    writeFileSync(join(cwd, ".env.local"), "EXAMPLE=new\n");
    await denied("git commit -a", "Staged dotenv file", cwd);
    rmSync(join(cwd, ".env.local"));
    await allowed("git commit -a", cwd);
  });

  test("does not read changes outside the commit pathspec", async () => {
    const cwd = repoWithTrackedFile("payload.txt", "clean\n");
    writeFileSync(join(cwd, "safe.txt"), "initial\n");
    git(cwd, "add", "safe.txt");
    writeFileSync(join(cwd, "safe.txt"), "updated\n");
    writeFileSync(join(cwd, "payload.txt"), `value=${sampleToken}\n`);
    await allowed("git commit -m 'fix: update' -- safe.txt", cwd);
  });

  test("checks a tracked file added earlier from a different directory in the same repo", async () => {
    const cwd = repoWithTrackedFile("payload.txt", "clean\n");
    mkdirSync(join(cwd, "sub"));
    writeFileSync(join(cwd, "payload.txt"), `value=${sampleToken}\n`);
    await denied(
      "git -C sub add -- ../payload.txt && git commit -m 'fix: update'",
      "Staged GitHub token",
      cwd,
    );
  });

  test("checks untracked paths added earlier in the same command in an unborn repo", async () => {
    const cwd = fixture();
    git(cwd, "init", "--quiet");
    const name = `payload-${sampleToken}.txt`;
    writeFileSync(join(cwd, name), `value=${sampleToken}\n`);
    const output = await denied(
      "git add -- 'payload-*.txt' && git commit -m 'fix: add'",
      "Staged GitHub token detected in [redacted path]",
      cwd,
    );
    expect(output).not.toContain(sampleToken);
  });

  test("checks untracked dotenv filenames from an earlier add even for a large file", async () => {
    const cwd = fixture();
    git(cwd, "init", "--quiet");
    writeFileSync(join(cwd, "a.ts"), "export {};\n");
    writeFileSync(join(cwd, ".env"), "entry\n".repeat(200_000));
    await denied("git add a.ts .env && git commit -m 'fix: x'", "Staged dotenv file", cwd);
  });

  test("allows ignored files and oversized content from an earlier add", async () => {
    const cwd = repoWithTrackedFile(".gitignore", ".env\n");
    writeFileSync(join(cwd, ".env"), `value=${sampleToken}\n`);
    writeFileSync(join(cwd, "bun.lock"), `entry\n${sampleToken}\n${"entry\n".repeat(200_000)}`);
    await allowed("git add -- '*' && git commit -m 'fix: update'", cwd);
    await denied("git add -f .env && git commit -m 'fix: update'", "Staged dotenv file", cwd);
  });

  test("does not scan untracked contents when the earlier add leaves them unstaged", async () => {
    const cwd = repoWithTrackedFile("safe.txt", "clean\n");
    writeFileSync(join(cwd, ".env"), `value=${sampleToken}\n`);
    await allowed("git add -u -- '*' && git commit -m 'fix: update'", cwd);
    await allowed("git add --dry-run .env && git commit -m 'fix: update'", cwd);
  });

  test("does not scan an earlier add to a different index", async () => {
    const cwd = fixture();
    git(cwd, "init", "--quiet");
    writeFileSync(join(cwd, ".env"), "");
    await allowed("GIT_INDEX_FILE=other-index git add .env && git commit -m 'fix: update'", cwd);
  });
});
