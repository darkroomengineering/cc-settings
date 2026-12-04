import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bodyProof,
  editTarget,
  FILLER_PHRASES,
  flagValue,
  ghBodyCommands,
  main,
} from "../src/hooks/visual-proof.ts";
import { captureIO, HookBlocked } from "../src/lib/hook-runtime.ts";

let root: string;
/** Branch adds src/Button.tsx and src/util.ts on top of origin/main. */
let designRepo: string;
/** Branch changes only src/util.ts. */
let logicRepo: string;
/** Branch adds src/Button.tsx on top of origin/release; origin/main is HEAD. */
let baseRepo: string;
let notARepo: string;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(
    [
      "git",
      "-C",
      cwd,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

async function commitFile(repo: string, path: string, content: string): Promise<void> {
  await mkdir(join(repo, path, ".."), { recursive: true });
  await writeFile(join(repo, path), content);
  git(repo, "add", "--", path);
  git(repo, "commit", "-q", "-m", `add ${path}`);
}

async function makeRepo(name: string, branchFiles: string[], baseRef: string): Promise<string> {
  const repo = join(root, name);
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  await commitFile(repo, "README.md", "base\n");
  git(repo, "update-ref", `refs/remotes/origin/${baseRef}`, "HEAD");
  for (const file of branchFiles) await commitFile(repo, file, `${file}\n`);
  return repo;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "visual-proof-"));
  designRepo = await makeRepo("design", ["src/Button.tsx", "src/util.ts"], "main");
  logicRepo = await makeRepo("logic", ["src/util.ts"], "main");
  baseRepo = await makeRepo("base", ["src/Button.tsx"], "release");
  git(baseRepo, "update-ref", "refs/remotes/origin/main", "HEAD");
  notARepo = join(root, "plain");
  await mkdir(notARepo, { recursive: true });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The block reason, or null when the call is allowed silently. */
async function run(command: string, cwd: string, tool = "Bash"): Promise<string | null> {
  const io = captureIO(JSON.stringify({ tool_name: tool, cwd, tool_input: { command } }));
  try {
    await main(io);
  } catch (err) {
    if (err instanceof HookBlocked) return err.reason;
    throw err;
  }
  expect(io.asks).toEqual([]);
  expect(io.contexts).toEqual([]);
  return null;
}

async function bodyFile(name: string, content: string): Promise<string> {
  const path = join(root, name);
  await writeFile(path, content);
  return path;
}

describe("visual-proof", () => {
  test("blocks a design change whose body has no proof, listing the design files only", async () => {
    const file = await bodyFile("button.md", "Adds a button.");
    const reason = await run(`gh pr create --title "Button" --body-file "${file}"`, designRepo);
    expect(reason?.startsWith("[Visual Proof]")).toBe(true);
    expect(reason).toContain("src/Button.tsx");
    expect(reason).not.toContain("src/util.ts");
    expect(reason).toContain("Screenshots: before/after needed");
  });

  test("passes a body with a markdown image", async () => {
    const body = "Adds a button.\n\n![after](https://github.com/user-attachments/assets/abc.png)";
    const file = await bodyFile("markdown-image.md", body);
    expect(await run(`gh pr create --title x --body-file "${file}"`, designRepo)).toBeNull();
  });

  test("passes a body with an <img> tag", async () => {
    const file = await bodyFile("img.md", '<img src="https://example.com/after.png" width="400">');
    expect(await run(`gh pr create --title x --body-file "${file}"`, designRepo)).toBeNull();
  });

  test.each([
    "Screenshots: before/after needed",
    "- **Screenshots: before/after needed**",
    "**Screenshots:** before/after needed",
    "screenshots: Before/After needed for the hero",
  ])("passes a body carrying %p", async (line) => {
    const file = await bodyFile("line.md", `## What this does\n\nStuff.\n\n${line}\n`);
    expect(await run(`gh pr create -t x -F "${file}"`, designRepo)).toBeNull();
  });

  test("a raw.githubusercontent.com image does not count as proof", async () => {
    const file = await bodyFile(
      "raw.md",
      "![after](https://raw.githubusercontent.com/o/r/branch/after.png)\n",
    );
    const reason = await run(`gh pr create --title x --body-file "${file}"`, designRepo);
    expect(reason?.startsWith("[Visual Proof]")).toBe(true);
    expect(reason).toContain("raw.githubusercontent.com");
  });

  test("a raw.githubusercontent.com image passes next to the screenshots line", async () => {
    const file = await bodyFile(
      "raw-line.md",
      "![a](https://raw.githubusercontent.com/o/r/b/a.png)\nScreenshots: before/after needed\n",
    );
    expect(await run(`gh pr create --title x --body-file "${file}"`, designRepo)).toBeNull();
  });

  test("a branch without design files is silent", async () => {
    const file = await bodyFile("logic.md", "Logic only.");
    expect(await run(`gh pr create --title x --body-file "${file}"`, logicRepo)).toBeNull();
  });

  test.each([
    "gh pr create --fill",
    "gh pr create --fill-first",
    "gh pr create --web",
    "gh pr create -w",
    "gh pr create --title x --editor",
    "gh pr create --title x",
  ])("a command without an explicit body is silent: %s", async (command) => {
    expect(await run(command, designRepo)).toBeNull();
  });

  test.each(['echo gh pr create --body "x"', 'git commit -m "gh pr create --body x"'])(
    "a command that does not write a GitHub body is silent: %s",
    async (command) => {
      expect(await run(command, designRepo)).toBeNull();
    },
  );

  test("gh pr edit without a body flag is silent", async () => {
    expect(await run("gh pr edit 12 --add-label design", designRepo)).toBeNull();
  });

  test("gh pr edit with a body is checked", async () => {
    const file = await bodyFile("edit.md", "New body.");
    const reason = await run(`gh pr edit --body-file "${file}"`, designRepo);
    expect(reason?.startsWith("[Visual Proof]")).toBe(true);
  });

  test("gh pr edit naming another PR is silent, since the local diff is not that PR's", async () => {
    const file = await bodyFile("other-pr.md", "New body.");
    expect(await run(`gh pr edit 12 --body-file "${file}"`, designRepo)).toBeNull();
    expect(await run(`gh pr edit --body-file "${file}" feat/other`, designRepo)).toBeNull();
  });

  test("a missing --body-file is silent", async () => {
    expect(await run("gh pr create --title x --body-file missing.md", designRepo)).toBeNull();
  });

  test("--body-file resolves against the payload cwd and a literal cd", async () => {
    await writeFile(join(designRepo, "body.md"), "No images here.\n");
    expect(await run("gh pr create --title x --body-file body.md", designRepo)).not.toBeNull();
    expect(
      await run(`cd "${designRepo}" && gh pr create --title x --body-file body.md`, root),
    ).not.toBeNull();
  });

  test("a git failure is silent", async () => {
    const file = await bodyFile("outside-git.md", "x");
    expect(await run(`gh pr create --title x --body-file "${file}"`, notARepo)).toBeNull();
  });

  test("a non-Bash tool is ignored", async () => {
    expect(await run(`gh pr create --title x --body "x"`, designRepo, "Edit")).toBeNull();
  });

  test("--base is honored", async () => {
    // origin/main is HEAD, so the default base sees no change.
    const file = await bodyFile("base.md", "x");
    expect(await run(`gh pr create --title x --body-file "${file}"`, baseRepo)).toBeNull();
    for (const flag of [
      "--base release",
      "--base=release",
      "-B release",
      "--base origin/release",
    ]) {
      const reason = await run(`gh pr create --title x ${flag} --body-file "${file}"`, baseRepo);
      expect(reason).toContain("src/Button.tsx");
    }
  });

  test("an unknown --base is silent", async () => {
    const file = await bodyFile("unknown-base.md", "x");
    expect(
      await run(`gh pr create --base nope --title x --body-file "${file}"`, designRepo),
    ).toBeNull();
  });
});

describe("GitHub bodies", () => {
  const fileInstruction = "Write the body to a file and pass --body-file";

  test.each([
    'gh pr create --title x --body "Adds a button."',
    'gh pr edit 12 -b "New body."',
    'gh issue create --title x --body="New issue."',
    'gh issue edit 12 -b"New body."',
    'gh pr create --fill --body "$BODY"',
    'gh pr create --title x --body "$(cat notes.md)"',
    "gh pr create --title x --body-file -",
    "gh pr create --title x --body-file <(echo hi)",
    "gh issue comment 12 -F- <<'EOF'\nThanks.\nEOF",
    "gh pr comment 12 <<'EOF'\nThanks.\nEOF",
    'gh pr review 12 --approve --body "$(cat notes.md)"',
    "gh pr review 12 -aF=-",
    "gh pr create -dbx",
    'cd "$DIR" && gh issue edit 12 -b "New body."',
  ])("requires a body file for %s", async (command) => {
    expect(await run(command, logicRepo)).toContain(fileInstruction);
  });

  test.each(["gh issue comment 12", "gh pr comment 12", "gh pr review 12 -a"])(
    "%s accepts only short, single-line inline bodies",
    async (command) => {
      expect(await run(`${command} -b '${"x".repeat(199)}'`, designRepo)).toBeNull();
      expect(await run(`${command} -b '${"x".repeat(200)}'`, designRepo)).toContain(
        fileInstruction,
      );
      expect(await run(`${command} -b 'First\nsecond'`, designRepo)).toContain(fileInstruction);
      expect(await run(`${command} -b $'First\\nsecond'`, designRepo)).toContain(fileInstruction);
      expect(await run(`${command} -b 'Thanks \u2014 this works.'`, designRepo)).toContain(
        "em dash on line 1",
      );
      expect(await run(`${command} -b 'Delve into this.'`, designRepo)).toContain(
        'filler phrase "Delve" on line 1',
      );
    },
  );

  test.each([
    "gh pr create",
    "gh pr edit 12",
    "gh issue create",
    "gh issue edit 12",
    "gh issue comment 12",
    "gh pr comment 12",
    "gh pr review 12 -a",
  ])("%s checks a readable body file and reports the line", async (command) => {
    const file = await bodyFile(
      "wording.md",
      "First line.\r\n\r\nSecond paragraph \u2014 with a dash.",
    );
    expect(await run(`${command} -F"${file}"`, notARepo)).toContain("em dash on line 3");
  });

  test("checks wrapped, case-insensitive phrases in a body file relative to cd", async () => {
    const file = await bodyFile("wording space.md", "First line.\nIn TODAY’S fast-paced\nworld.");
    expect(
      await run(
        `cd "${root}" && gh issue create --body-file="${file.slice(root.length + 1)}"`,
        logicRepo,
      ),
    ).toContain('filler phrase "In TODAY’S fast-paced world" on line 2');
  });

  test("allows common words and words that only contain a filler term", async () => {
    const file = await bodyFile(
      "plain.md",
      "Use the npm ecosystem and a robust retry policy. The Delver type stores results.",
    );
    expect(await run(`gh issue create --body-file="${file}"`, logicRepo)).toBeNull();
  });

  test.each([
    "gh pr review 12 --approve",
    "gh issue comment 12 --editor",
    "gh issue edit 12 --title --body --add-label design",
    "gh pr comment 12 -- --body-file=-",
  ])("allows a command without a body: %s", async (command) => {
    expect(await run(command, designRepo)).toBeNull();
  });

  test("every enforced filler phrase appears in the writing rule", async () => {
    const writing = await readFile(new URL("../rules/writing.md", import.meta.url), "utf8");
    for (const phrase of FILLER_PHRASES) expect(writing.toLowerCase()).toContain(phrase);
  });
});

describe("flagValue", () => {
  test.each([
    [["--body", "a"], "a"],
    [["--body=a"], "a"],
    [["-b", "a"], "a"],
    [["-ba"], "a"],
    [["--body-file", "f"], undefined],
    [["--body", "a", "--body", "b"], "b"],
  ])("%p reads %p", (args, expected) => {
    expect(flagValue(args, "--body", "-b")).toBe(expected);
  });
});

describe("editTarget", () => {
  test.each([
    [["pr", "edit"], false],
    [["pr", "edit", "--body-file", "b.md"], false],
    [["pr", "edit", "-R", "o/r", "--title", "t", "--add-label", "x"], false],
    [["pr", "edit", "12"], true],
    [["pr", "edit", "--body", "x", "https://github.com/o/r/pull/3"], true],
    [["pr", "edit", "--", "feat/x"], true],
  ])("%j → %p", (args, expected) => {
    expect(editTarget(args)).toBe(expected);
  });
});

describe("bodyProof", () => {
  test.each(["![]()", "![]( )", "![](<>)", '<img src="">', "<img>", "![x](shot.png)"])(
    "an empty or relative image source is not proof: %s",
    (body) => {
      expect(bodyProof(body).ok).toBe(false);
    },
  );

  test("text that merely mentions an image is not proof", () => {
    expect(bodyProof("Fix the img alt text and the ![ parser").ok).toBe(false);
  });

  test("a mix of raw and hosted images is proof", () => {
    const body =
      "![a](https://raw.githubusercontent.com/o/r/b/a.png) ![b](https://i.imgur.com/b.png)";
    expect(bodyProof(body)).toEqual({ ok: true, committedOnly: false });
  });
});

// A `<<` inside `(( ))` may shift bits or open a heredoc, so the command has
// two readings. Each is walked on its own: a `cd` moves only the commands that
// follow it in the same reading.
describe("ghBodyCommands across the two readings of a <<", () => {
  const PR = "gh pr create --title x --body y";
  const args = ["pr", "create", "--title", "x", "--body", "y"];

  test("a cd after the PR command does not move it", () => {
    expect(ghBodyCommands(`(( x = 1 << 2 ))\n${PR}\n2\ncd /tmp`, "/repo")).toEqual([
      { args, cwd: "/repo", stdinBody: false },
    ]);
  });

  test("a cd before the PR command moves it", () => {
    expect(ghBodyCommands(`(( x = 1 << 2 ))\ncd sub\n${PR}`, "/repo")).toEqual([
      { args, cwd: resolve("/repo", "sub"), stdinBody: false },
    ]);
  });

  test("a PR command both readings hold is found once", () => {
    expect(ghBodyCommands(`${PR}\n(( x = 1 << 2 ))\necho done`, "/repo")).toEqual([
      { args, cwd: "/repo", stdinBody: false },
    ]);
  });

  test("the same PR command written twice is still found twice", () => {
    expect(ghBodyCommands(`${PR}; ${PR}`, "/repo")).toHaveLength(2);
  });
});
