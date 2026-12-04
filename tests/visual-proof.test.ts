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
import { scanShell, shellWords } from "../src/lib/hook-command.ts";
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

  test("gh pr new requires screenshot proof for design changes", async () => {
    const file = await bodyFile("new-pr.md", "Adds a button.");
    const reason = await run(`gh pr new -F "${file}"`, designRepo);
    expect(reason).toContain("[Visual Proof]");
    expect(reason).toContain("src/Button.tsx");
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
    "printf '%s' Draft > b.md && gh issue create -F b.md",
    "printf '%s' Draft >> ./b.md && gh issue create --body-file=b.md",
    "printf '%s' Draft | tee -a other.md b.md >/dev/null && gh pr create -F b.md",
    "cat > b.md <<'EOF'\nDraft\nEOF\ngh pr create --body-file b.md",
    "printf '%s' Draft > plain/b.md && cd plain && gh issue create -F ./b.md",
    "cp draft.md b.md && gh issue create -F b.md",
    "mv draft.md b.md && gh issue create -F b.md",
    "sed -i 's/a/b/' b.md && gh issue create -F b.md",
    "sed -i '' 's/a/b/' b.md && gh issue create -F b.md",
    "sed -i '' -e 's/a/b/' other.md b.md && gh issue create -F b.md",
    "install -m 600 draft.md b.md && gh issue create -F b.md",
    "cp b.md plain && gh issue create -F plain/b.md",
    "cp --target-directory=plain b.md && gh issue create -F plain/b.md",
    "bash -c 'cp draft.md b.md' && gh issue create -F b.md",
    "cp draft.md b.md && sh -c 'gh issue create -F b.md'",
  ])("requires a separate Bash call to write the submitted file: %s", async (command) => {
    expect(await run(command, root)).toContain(
      "Write the body file in a separate Bash call, then submit",
    );
  });

  test("allows a clean body when its file is written after the submission", async () => {
    await bodyFile("write-after.md", "Uses the existing body.");
    expect(
      await run("gh issue create -F write-after.md && echo done >> write-after.md", root),
    ).toBeNull();
  });

  test("uses the local cwd in subshells and the outer cwd after them", async () => {
    await mkdir(join(notARepo, "docs"));
    await writeFile(join(notARepo, "scoped.md"), "Clean.");
    await writeFile(join(notARepo, "docs/scoped.md"), "Prose — with a dash.");
    const gh = "gh issue create -F scoped.md";
    expect(await run(`(cd docs && ${gh})`, notARepo)).toContain("em dash");
    expect(await run(`cd docs && ${gh}`, notARepo)).toContain("em dash");
    expect(await run(`cd docs && ( ${gh} )`, notARepo)).toContain("em dash");
    expect(await run(`(cd docs && true); ${gh}`, notARepo)).toBeNull();
    expect(await run(`cd docs | ${gh}`, notARepo)).toBeNull();
    expect(await run(`echo x | cd docs && ${gh}`, notARepo)).toBeNull();
    expect(await run(`(echo x) | (cd docs && ${gh})`, notARepo)).toContain("em dash");
  });

  test("keeps cwd changes inside piped brace groups", async () => {
    const docs = join(notARepo, "brace-docs");
    await mkdir(docs);
    await writeFile(join(docs, "draft.md"), "Delve into details.");
    const gh = "gh issue create -F draft.md";
    expect(await run(`echo x | { cd brace-docs; ${gh}; }`, notARepo)).toContain('"Delve"');
    expect(await run(`{ cd brace-docs; ${gh}; } | cat`, notARepo)).toContain('"Delve"');
    expect(await run(`echo x | { cd brace-docs; }; ${gh}`, notARepo)).toBeNull();
    expect(await run(`{ cd brace-docs; } | cat; ${gh}`, notARepo)).toBeNull();
    expect(await run(`echo x | { cd brace-docs | cat; ${gh}; }`, notARepo)).toBeNull();
    expect(await run(`echo x | { { cd brace-docs; }; (${gh}); }`, notARepo)).toContain('"Delve"');
    expect(await run(`{ cd brace-docs; }; ${gh}`, notARepo)).toContain('"Delve"');
  });

  test("keeps cwd changes inside a piped brace group after heredoc substitutions", async () => {
    const docs = join(notARepo, "heredoc-docs");
    await mkdir(docs);
    await writeFile(join(docs, "heredoc-draft.md"), "Clean.");
    await writeFile(join(notARepo, "heredoc-draft.md"), "Prose — with a dash.");
    const command =
      "(cat <<EOF) |\n$(echo x)\nEOF\n{ cd heredoc-docs; cat; }; gh issue create -F heredoc-draft.md";
    expect(await run(command, notARepo)).toContain("em dash");
  });

  test.each([
    ["|", "\n", "|", "body.md"],
    ["|&", " # continue\n\n", "|", "body.md"],
    ["&&", "\n", "&&", "sub/body.md"],
    ["||", "\n\r\n", "||", "sub/body.md"],
  ] as const)(
    "continues a subshell list after %s and a newline",
    (operator, linebreak, joiner, file) => {
      const command = `(echo x; ) ${operator}${linebreak}{ cd sub; cat body.md; }; gh pr create -F body.md`;
      const scan = scanShell(command);
      expect(scan.segments[0]?.joiner).toBe(";");
      expect(scan.subshellBoundaries[0]?.joiner).toBe(joiner);
      expect(ghBodyCommands(command, notARepo).map((entry) => entry.bodyFilePath)).toEqual([
        join(notARepo, file),
      ]);
    },
  );

  test("tracks copies and moves into directories created in the same call", async () => {
    await writeFile(join(notARepo, "draft.md"), "Clean.");
    const separateWrite = "Write the body file in a separate Bash call";
    expect(
      await run("mkdir out && cp draft.md out && gh pr create -F out/draft.md", notARepo),
    ).toContain(separateWrite);
    expect(
      await run("mkdir -p out/nested && mv draft.md out && gh pr create -F out/draft.md", notARepo),
    ).toContain(separateWrite);
    expect(
      await run(
        "sh -c 'mkdir -p out/nested' && cp draft.md out/nested && gh pr create -F out/nested/draft.md",
        notARepo,
      ),
    ).toContain(separateWrite);
  });

  test("resolves body files and wrapped scripts from wrapper directories", async () => {
    const docs = join(notARepo, "wrapper-docs");
    await mkdir(docs);
    await mkdir(join(docs, "nested"));
    await writeFile(join(docs, "wrapped.md"), "Delve into details.");
    const gh = "gh issue create -F wrapped.md";
    expect(await run(`env -C wrapper-docs ${gh}`, notARepo)).toContain('"Delve"');
    expect(
      await run(`env -C wrapper-docs env -C nested sh -c 'cd .. && ${gh}'`, notARepo),
    ).toContain('"Delve"');
    expect(await run(`env -C wrapper-docs true; ${gh}`, notARepo)).toBeNull();
    expect(
      await run(
        "env -C wrapper-docs cp wrapped.md new.md && gh issue create -F wrapper-docs/new.md",
        notARepo,
      ),
    ).toContain("Write the body file in a separate Bash call");
  });

  test("allows reading an existing body and writing to a different path", async () => {
    await bodyFile("read-only.md", "Uses the existing body.");
    expect(
      await run(
        "cat < read-only.md > copy.md && cd plain && gh issue create -F ../read-only.md",
        root,
      ),
    ).toBeNull();
  });

  test("blocks overwriting an already valid body at the resolved absolute path", async () => {
    const file = await bodyFile("existing.md", "Uses the existing body.");
    expect(
      await run(
        `printf '%s' Draft >| "${file}" && cd plain && gh issue create -F ../existing.md`,
        root,
      ),
    ).toContain("Write the body file in a separate Bash call, then submit");
  });

  test.each([
    'gh pr create --title x --body "Adds a button."',
    'gh pr new -db"Adds a button."',
    'gh pr edit 12 -b "New body."',
    'gh issue create --title x --body="New issue."',
    'gh issue new -b "New issue."',
    'gh issue edit 12 -b"New body."',
    'gh pr create --fill --body "$BODY"',
    'gh pr create --title x --body "$(cat notes.md)"',
    "gh pr create --title x --body-file -",
    'gh pr create --body-file "$f"',
    'gh issue create -F "$1"',
    'gh issue create -F "$(mktemp)"',
    'gh issue create --body-file="$TMPDIR/b.md"',
    "gh issue create -F /dev/stdin",
    "gh issue create -F /dev/fd/0",
    "gh issue create -F /proc/self/fd/0",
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

  test.each(["~/b.md", "$HOME/b.md", `\${HOME}/b.md`, '"$HOME/b.md"', `"\${HOME}/b.md"`])(
    "checks wording in a home-relative body file at %s",
    async (path) => {
      await bodyFile("b.md", "Delve into the details.");
      const proc = Bun.spawnSync([process.execPath, "src/hooks/visual-proof.ts"], {
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, HOME: root, USERPROFILE: root },
        stdin: Buffer.from(
          JSON.stringify({
            tool_name: "Bash",
            cwd: notARepo,
            tool_input: { command: `gh issue create -F ${path}` },
          }),
        ),
      });
      expect(proc.exitCode).toBe(2);
      expect(JSON.parse(proc.stdout.toString()).reason).toContain(
        'filler phrase "Delve" on line 1',
      );
    },
  );

  test.each(["$HOME", `\${HOME}`, "~"])(
    "reads a single-quoted %s path literally",
    async (prefix) => {
      await mkdir(join(notARepo, prefix), { recursive: true });
      const path = `${prefix}/literal.md`;
      await writeFile(join(notARepo, path), "Clean.");
      expect(await run(`gh issue create -F '${path}'`, notARepo)).toBeNull();
      await writeFile(join(notARepo, path), "Prose — with a dash.");
      expect(await run(`gh issue create --body-file='${path}'`, notARepo)).toContain("em dash");
    },
  );

  test("skips a directory supplied as a body file", async () => {
    expect(await run("gh issue create -F .", notARepo)).toBeNull();
  });

  test("checks a 1 MiB body file and skips it above the limit", async () => {
    const prefix = "Delve into the details.\n";
    const body = prefix.padEnd(1024 * 1024, "x");
    const file = await bodyFile("size-limit.md", body);
    const command = `gh issue create -F "${file}"`;
    expect(await run(command, notARepo)).toContain('filler phrase "Delve" on line 1');
    await writeFile(file, `${body}x`);
    expect(await run(command, notARepo)).toBeNull();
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
    "gh pr new",
    "gh pr edit 12",
    "gh issue create",
    "gh issue new",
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

  test.each([
    "gh issue comment 12 -b 'Please check $PATH.'",
    "gh issue comment 12 --body='Please check $PATH.'",
    'gh issue comment 12 -b "Please check \\$PATH."',
  ])("allows literal dollar signs in %s", async (command) => {
    expect(await run(command, notARepo)).toBeNull();
  });

  test.each([
    'gh issue comment 12 -b "Please check $PATH."',
    'gh issue comment 12 --body="$PATH"',
    "gh issue comment 12 -b'Please check '$PATH",
    "gh issue comment 12 -b $PATH",
  ])("requires a body file for expansions in %s", async (command) => {
    expect(await run(command, notARepo)).toContain(fileInstruction);
  });

  test.each([
    "Call `Delve` and check ``a `quoted` name — Delve``.",
    "```text\nDelve — cutting-edge\n```",
    "~~~~text\nDelve — cutting-edge\n~~~\nDelve\n~~~~",
    "Summary.\n\n    Delve — cutting-edge\n\tAnother — line",
    "Summary.\r\n\r\n\tDelve — cutting-edge",
    "> ````text\n> Delve — cutting-edge\n> ````",
    "> > ~~~\n> > Delve — cutting-edge\n> > ~~~",
    "```\n> Delve — cutting-edge\n```",
  ])("ignores wording in Markdown code: %s", async (body) => {
    const file = await bodyFile("code.md", body);
    expect(await run(`gh issue create -F "${file}"`, notARepo)).toBeNull();
  });

  test("checks indented list continuations and masks indented code", async () => {
    const file = await bodyFile("list-continuation.md", "1. Summary.\n\n    Delve into details.");
    const command = `gh issue create -F "${file}"`;
    expect(await run(command, notARepo)).toContain('the filler phrase "Delve" on line 3');
    await writeFile(file, "1. Summary.\n\n       Delve into details.");
    expect(await run(command, notARepo)).toBeNull();
    await writeFile(file, "1. Summary.\n\nOutside the list.\n\n    Delve into details.");
    expect(await run(command, notARepo)).toBeNull();
    await writeFile(file, "* * *\n\n    Delve into details.");
    expect(await run(command, notARepo)).toBeNull();
    await writeFile(file, "- 1. Summary.\n\n       Delve into details.");
    expect(await run(command, notARepo)).toContain('the filler phrase "Delve" on line 3');
  });

  test.each([
    ["Summary.\n    Prose — continued.", 2],
    ["Summary.\n\n    Code — here.\n\nProse — here.", 5],
    ["> ```\n> Code — here.\n\nProse — here.", 4],
  ])("checks prose around Markdown code: %s", async (body, line) => {
    const file = await bodyFile("code-boundaries.md", body);
    expect(await run(`gh issue create -F "${file}"`, notARepo)).toContain(
      `em dash on line ${line}`,
    );
  });

  test.each([String.raw`\xe2\x80\x94`, String.raw`\342\200\224`, String.raw`\xe2\200\x94`])(
    "checks wording encoded as ANSI-C bytes: %s",
    async (bytes) => {
      expect(await run(`gh issue comment 12 -b $'a ${bytes} b'`, notARepo)).toContain("em dash");
    },
  );

  test("preserves ANSI-C escapes outside valid UTF-8 byte sequences", () => {
    expect(shellWords(String.raw`$'\xff\xe2\x80\x94\300\200\777\u00e2\n\\xe2'`)).toEqual([
      "ÿ—À\u0080ÿâ\n\\xe2",
    ]);
  });

  test.each(["bash -c 'gh pr create -b Draft'", "BASH -c 'gh pr create -b Draft'"])(
    "checks a PR body submitted through %s",
    async (command) => {
      expect(await run(command, root)).toContain("Write the body to a file");
    },
  );

  test.each([
    "bash -c 'gh issue create -F wrapped.md'",
    "sh -c 'gh issue create -F wrapped.md'",
    "zsh -c 'gh issue create -F wrapped.md'",
    "flock /tmp/lock -c 'gh issue create -F wrapped.md'",
    "flock /tmp/lock gh issue create -F wrapped.md",
    "script -c 'gh issue create -F wrapped.md' /dev/null",
    "script -q /dev/null gh issue create -F wrapped.md",
  ])("checks a body file submitted by %s", async (command) => {
    await bodyFile("wrapped.md", "Prose — with a dash.");
    expect(await run(command, root)).toContain("em dash");
  });

  test("reports the original prose line after a fenced block", async () => {
    const file = await bodyFile(
      "code-and-prose.md",
      "Summary.\r\n\r\n```text\r\nDelve — cutting-edge\r\n```\r\n\r\nDelve into the details.",
    );
    expect(await run(`gh issue create -F "${file}"`, notARepo)).toContain(
      'filler phrase "Delve" on line 7',
    );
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
  const entry = {
    args: ["pr", "create", "--title", "x", "--body", "y"],
    cwd: "/repo",
    stdinBody: false,
    expandedArgs: Array<boolean>(6).fill(false),
    bodyFileWritten: false,
  };

  test("a cd after the PR command does not move it", () => {
    expect(ghBodyCommands(`(( x = 1 << 2 ))\n${PR}\n2\ncd /tmp`, "/repo")).toEqual([entry]);
  });

  test("a cd before the PR command moves it", () => {
    expect(ghBodyCommands(`(( x = 1 << 2 ))\ncd sub\n${PR}`, "/repo")).toEqual([
      { ...entry, cwd: resolve("/repo", "sub") },
    ]);
  });

  test("a PR command both readings hold is found once", () => {
    expect(ghBodyCommands(`${PR}\n(( x = 1 << 2 ))\necho done`, "/repo")).toEqual([entry]);
  });

  test("the same PR command written twice is still found twice", () => {
    expect(ghBodyCommands(`${PR}; ${PR}`, "/repo")).toHaveLength(2);
  });
});
