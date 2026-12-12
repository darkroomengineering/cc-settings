// A private repository map is only available to the account that can fetch it
// now. The offline note index has its own independent refresh and expiry.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { githubSlugFrom, linearLines, linearMapAwareness } from "../src/lib/team-knowledge.ts";
import { GIT_ISOLATION_ENV, git, makeRepo } from "./support/git.ts";
import { gitBashPath, prependTestPath } from "./support/portable-process.ts";
import { spawnCapture } from "./support/proc.ts";
import { sandbox } from "./support/tmp.ts";

// Git and bun subprocesses can exceed Bun's five-second default on a loaded Windows runner.
setDefaultTimeout(30_000);

const SESSION_START = resolve(import.meta.dir, "..", "src", "scripts", "session-start.ts");
const REFRESH = resolve(import.meta.dir, "..", "src", "scripts", "refresh-knowledge-index.ts");

const MAP = {
  "darkroomengineering/example-site": { team: "DR", project: "P-DR-1" },
  "darkroomengineering/named": { team: "OSS", project: "P-OSS-1", projectName: "Open Source" },
  "darkroomengineering/no-linear": null,
};

// --- Pure -------------------------------------------------------------------

describe("githubSlugFrom", () => {
  test.each([
    ["https://github.com/darkroomengineering/example-site.git", "darkroomengineering/example-site"],
    ["https://github.com/darkroomengineering/example-site", "darkroomengineering/example-site"],
    ["git@github.com:darkroomengineering/example-site.git", "darkroomengineering/example-site"],
    [
      "ssh://git@github.com/darkroomengineering/example-site.git",
      "darkroomengineering/example-site",
    ],
    ["https://x-access-token:abc@github.com/owner/repo.git/", "owner/repo"],
  ])("%s", (url, slug) => {
    expect(githubSlugFrom(url)).toBe(slug);
  });

  test.each([
    "",
    "https://gitlab.com/darkroomengineering/example-site.git",
    "/local/path/website.git",
    "https://notgithub.com/owner/repo.git",
    "https://example.com/github.com/owner/repo.git",
    "git@notgithub.com:owner/repo.git",
    "https://github.com@example.com/owner/repo.git",
  ])("returns null for %p", (url) => {
    expect(githubSlugFrom(url)).toBeNull();
  });
});

describe("linearLines", () => {
  test("mapped repo prints team and project id", () => {
    expect(linearLines("darkroomengineering/example-site", MAP)).toEqual([
      'Linear: team DR, project "P-DR-1"',
    ]);
  });

  test("project name replaces the id when the map has one", () => {
    expect(linearLines("darkroomengineering/named", MAP)).toEqual([
      'Linear: team OSS, project "Open Source"',
    ]);
  });

  test("repo match ignores case", () => {
    expect(linearLines("DarkroomEngineering/Example-Site", MAP)).toEqual([
      'Linear: team DR, project "P-DR-1"',
    ]);
  });

  test("unmapped org repo asks for an entry", () => {
    const [line, ...rest] = linearLines("darkroomengineering/new-thing", MAP);
    expect(rest).toEqual([]);
    expect(line).toContain("darkroomengineering/new-thing has no entry in linear-map.json");
    expect(line).toContain("by PR");
  });

  test("repo outside the org prints nothing, mapped or not", () => {
    expect(linearLines("someone/personal-repo", MAP)).toEqual([]);
    expect(linearLines("lenis-fork/lenis", { "lenis-fork/lenis": null })).toEqual([]);
  });

  test("a repo mapped to null prints nothing", () => {
    expect(linearLines("darkroomengineering/no-linear", MAP)).toEqual([]);
  });
});

describe("linearMapAwareness", () => {
  const origin = (url: string) => async () => url;

  test("invalid origins never fetch the private map", async () => {
    const reads: string[] = [];
    for (const remote of ["", "file:///example", "https://other.example/project/site.git"]) {
      const lines = await linearMapAwareness(origin(remote), async () => {
        reads.push(remote);
        return MAP;
      });
      expect(lines).toEqual([]);
    }
    expect(reads).toEqual([]);
  });

  test("mapped repo", async () => {
    const lines = await linearMapAwareness(
      origin("git@github.com:darkroomengineering/example-site.git"),
      async () => MAP,
      async () => null,
    );
    expect(lines).toEqual(['Linear: team DR, project "P-DR-1"']);
  });

  test("a throwing reader or git never escapes", async () => {
    expect(
      await linearMapAwareness(
        origin("https://github.com/darkroomengineering/example-site.git"),
        async () => {
          throw new Error("boom");
        },
        async () => null,
      ),
    ).toEqual([]);
    expect(
      await linearMapAwareness(
        async () => {
          throw new Error("boom");
        },
        async () => MAP,
      ),
    ).toEqual([]);
  });
});

// --- Process-level fixtures -------------------------------------------------

const cleanups: string[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(removeFixture));
});

// Windows can keep the launcher's cwd locked until the delayed command exits.
// Only retry cleanup. The hook still has to reject the first late response.
async function removeFixture(dir: string): Promise<void> {
  const deadline = performance.now() + 4_000;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EBUSY") ||
        performance.now() >= deadline
      ) {
        throw error;
      }
      await Bun.sleep(100);
    }
  }
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await sandbox(prefix);
  cleanups.push(dir);
  return dir;
}

function cachePath(home: string): string {
  return join(home, ".claude", "tmp", "linear-map.json");
}

async function writeCache(
  home: string,
  checkedAt: Date,
  map: unknown = MAP,
  source = "github.com/darkroomengineering/team-knowledge",
): Promise<string> {
  await mkdir(join(home, ".claude", "tmp"), { recursive: true });
  const text = JSON.stringify({ map, source, checkedAt: checkedAt.toISOString() });
  await writeFile(cachePath(home), text);
  return text;
}

const ORIGIN = "https://github.com/darkroomengineering/example-site.git";
const CORPUS = "darkroomengineering/team-knowledge";
const LIVE = JSON.stringify(MAP);

interface Reply {
  body?: string | null;
  host?: string;
  repo?: string;
  response?: "late" | "failed" | "held";
  account?: string;
}

function isolatedEnv(home: string) {
  return {
    ...GIT_ISOLATION_ENV,
    HOME: home,
    USERPROFILE: home,
    SSH_AUTH_SOCK: undefined,
    GH_TOKEN: undefined,
    GH_ENTERPRISE_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GITHUB_ENTERPRISE_TOKEN: undefined,
    GH_CONFIG_DIR: join(home, "gh"),
    GH_PROMPT_DISABLED: undefined,
    KNOWLEDGE_REPO_PATH: undefined,
    CC_SETTINGS_HOME: join(home, ".claude"),
    GH_HOST: "github.com",
    KNOWLEDGE_REPO: CORPUS,
  };
}

async function fakeGh(home: string, reply: Reply = {}) {
  const bin = await tempDir("cc-linear-gh");
  const log = join(bin, "calls.log");
  await writeFile(log, "");
  await writeFile(
    join(bin, "gh"),
    [
      "#!/usr/bin/env bash",
      '[ "$1" = api ] || exit 1',
      'echo "$*" >> "$FAKE_GH_LOG"',
      'case "$*" in',
      '  *contents/INDEX.md*) echo "$FAKE_INDEX" ;;',
      "  *contents/linear-map.json*)",
      '    [ "$GH_PROMPT_DISABLED" = 1 ] || exit 1',
      '    [ -n "$FAKE_MAP" ] || exit 1',
      // Delayed children outlive the hook and would lock the temporary repo on Windows.
      "    cd / || exit 1",
      '    if [ "$FAKE_RESPONSE" = late ]; then',
      "      exec bun --no-env-file -e 'await Bun.sleep(2500); console.log(process.env.FAKE_MAP)'",
      "    fi",
      '    if [ "$FAKE_RESPONSE" = held ]; then',
      "      bun --no-env-file -e 'await Bun.sleep(2800)' &",
      "    fi",
      '    echo "$FAKE_MAP"',
      '    [ "$FAKE_RESPONSE" != failed ] ;;',
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const note = "- [gotcha: example](example.md) — Keep the example synthetic.";
  return {
    env: {
      ...isolatedEnv(home),
      PATH: prependTestPath(bin),
      GH_CONFIG_DIR: join(home, reply.account ?? "a"),
      GH_HOST: reply.host ?? "github.com",
      KNOWLEDGE_REPO: reply.repo ?? CORPUS,
      FAKE_GH_LOG: gitBashPath(log),
      FAKE_MAP: reply.body === null ? "" : Buffer.from(reply.body ?? LIVE).toString("base64"),
      FAKE_INDEX: Buffer.from(note).toString("base64"),
      FAKE_RESPONSE: reply.response,
    },
    calls: async () => (await readFile(log, "utf8")).split(/\r?\n/).filter(Boolean),
  };
}

async function sessionStart(home: string, reply: Reply = {}, originUrl = ORIGIN) {
  const repo = await makeRepo("cc-linear-repo");
  cleanups.push(repo);
  await git(repo, ["remote", "add", "origin", originUrl]);
  const { env, calls } = await fakeGh(home, reply);
  const { stdout, exit } = await spawnCapture(["bun", "--no-env-file", SESSION_START], {
    cwd: repo,
    env,
    stdin: JSON.stringify({ session_id: "sess-linear", source: "startup" }),
  });
  expect(exit).toBe(0);
  const requests = (await calls()).filter((line) => line.includes("linear-map"));
  return { stdout, requests };
}

async function expectNoWrite(home: string) {
  expect(await Bun.file(cachePath(home)).exists()).toBe(false);
}

describe("session-start Linear access", () => {
  test("rechecks access after logout, account switch and withdrawal in one HOME", async () => {
    const home = await tempDir("cc-linear-home");
    const first = await sessionStart(home);
    expect(first.stdout).toContain('Linear: team DR, project "P-DR-1"');
    expect(first.requests).toEqual([
      `api --hostname github.com repos/${CORPUS}/contents/linear-map.json --jq .content`,
    ]);
    await expectNoWrite(home);

    await writeCache(home, new Date());
    const loggedOut = await sessionStart(home, { body: null });
    expect(loggedOut.stdout).not.toContain("Linear:");
    expect(loggedOut.requests).toEqual(first.requests);

    await expectNoWrite(home);
    const denied = await sessionStart(home, { account: "b", response: "failed" });
    expect(denied.stdout).not.toContain("Linear:");
    expect(denied.requests).toEqual(first.requests);
    const next = JSON.stringify({
      "darkroomengineering/example-site": { team: "B", project: "P-B-2" },
    });
    const authorized = await sessionStart(home, { account: "b", body: next });
    expect(authorized.stdout).toContain('Linear: team B, project "P-B-2"');
    expect(authorized.stdout).not.toContain("P-DR-1");
    expect(authorized.requests).toEqual(first.requests);
    const revoked = await sessionStart(home, { account: "b", body: null });
    expect(revoked.stdout).not.toContain("Linear:");
    expect(revoked.requests).toEqual(first.requests);
    await expectNoWrite(home);
  });

  test("uses only the configured host and source even when the previous map is fresh", async () => {
    const home = await tempDir("cc-linear-home");
    await writeCache(home, new Date());
    const { stdout, requests } = await sessionStart(
      home,
      { host: "git.example.org", repo: "studio/notes" },
      "ssh://git@git.example.org/darkroomengineering/named.git",
    );
    expect(requests).toEqual([
      "api --hostname git.example.org repos/studio/notes/contents/linear-map.json --jq .content",
    ]);
    expect(stdout).toContain('Linear: team OSS, project "Open Source"');
    await expectNoWrite(home);
  });

  test("an authorized unmapped org repo gets an entry request", async () => {
    const home = await tempDir("cc-linear-home");
    const { stdout } = await sessionStart(
      home,
      {},
      "git@github.com:darkroomengineering/brand-new-repo.git",
    );
    expect(stdout).toContain("darkroomengineering/brand-new-repo has no entry in linear-map.json");
  });

  test.each(["darkroomengineering/no-linear", "someone/personal-repo"])(
    "a deliberate opt-out or unknown external repo %s is silent",
    async (slug) => {
      const home = await tempDir("cc-linear-home");
      const { stdout, requests } = await sessionStart(home, {}, `https://github.com/${slug}.git`);
      expect(requests).toHaveLength(1);
      expect(stdout).not.toContain("Linear:");
    },
  );

  test.each([
    [null, undefined],
    [{ team: "ME", project: "my-project" }, 'Linear: team ME, project "my-project"'],
    [{ team: "ME" }, "Linear: team ME"],
    [{ team: "ME", project: "" }, "Linear: team ME"],
  ] as const)("local mapping %j skips the shared read", async (entry, line) => {
    const home = await tempDir("cc-linear-home");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude", "linear-teams.json"),
      JSON.stringify({
        "DARKROOMENGINEERING/Example-Site": entry,
        "fixture/legacy": { team: "ABC", project: "" },
        "fixture/invalid": { team: "BAD\nTEAM" },
      }),
    );
    const { requests, stdout } = await sessionStart(home);
    expect(requests).toEqual([]);
    if (line) expect(stdout).toContain(line);
    else expect(stdout).not.toContain("Linear:");
    expect(stdout).not.toContain("P-DR-1");
  });

  test("honors explicit external mappings", async () => {
    const home = await tempDir("cc-linear-home");
    const body = JSON.stringify({ "example/demo": { team: "OSS", project: "OSS-1" } });
    const { stdout } = await sessionStart(home, { body }, "https://github.com/example/demo.git");
    expect(stdout).toContain('Linear: team OSS, project "OSS-1"');
  });

  test("a mismatched remote never requests the map", async () => {
    const home = await tempDir("cc-linear-home");
    const { stdout, requests } = await sessionStart(home, { host: "git.example.org" });
    expect(requests).toEqual([]);
    expect(stdout).not.toContain("Linear:");
  });

  test("gh missing is silent even with a fresh cached map", async () => {
    const home = await tempDir("cc-linear-home");
    const previous = await writeCache(home, new Date());
    const { stdout, exit } = await spawnCapture(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'import { readLinearMap } from "./src/lib/knowledge-index.ts"; console.log(JSON.stringify(await readLinearMap()));',
      ],
      { cwd: resolve(import.meta.dir, ".."), env: { ...isolatedEnv(home), PATH: home } },
    );
    expect(exit).toBe(0);
    expect(stdout.trim()).toBe("null");
    expect(await Bun.file(cachePath(home)).text()).toBe(previous);
  });

  test.each(["held", "late"] as const)(
    "discards a response past the hook budget with %s stdout without retrying",
    async (response) => {
      const home = await tempDir("cc-linear-home");
      const { requests, stdout } = await sessionStart(home, { response });
      expect(requests).toHaveLength(1);
      expect(stdout).not.toContain("Linear:");
      await expectNoWrite(home);
    },
  );

  test.each([
    ["fresh", 1, "github.com/darkroomengineering/team-knowledge"],
    ["expired", 7, "github.com/darkroomengineering/team-knowledge"],
    ["older than a week", 24 * 8, "github.com/darkroomengineering/team-knowledge"],
    ["future", -1, "github.com/darkroomengineering/team-knowledge"],
    ["other repo", 1, "github.com/synthetic/other"],
    ["other host", 1, "example.org/darkroomengineering/team-knowledge"],
  ] as const)("unavailable map never falls back to %s cache", async (_, age, source) => {
    const home = await tempDir("cc-linear-home");
    await writeCache(home, new Date(Date.now() - age * 3_600_000), MAP, source);
    const { stdout, requests } = await sessionStart(home, { body: null });
    expect(stdout).not.toContain("Linear:");
    expect(requests).toHaveLength(1);
    await expectNoWrite(home);
  });

  test("a corrupt cache cannot suppress an authorized live mapping", async () => {
    const home = await tempDir("cc-linear-home");
    await mkdir(join(home, ".claude", "tmp"), { recursive: true });
    await writeFile(cachePath(home), "{bad json");
    const { stdout } = await sessionStart(home);
    expect(stdout).toContain('Linear: team DR, project "P-DR-1"');
    await expectNoWrite(home);
  });

  test.each([
    ["not JSON", "this is not json"],
    ["wrong shape", JSON.stringify({ "darkroomengineering/x": { team: "DR" } })],
    ["bad repo key", JSON.stringify({ x: { team: "DR", project: "P-DR-1" } })],
    [
      "newline in a value",
      JSON.stringify({ "o/r": { team: "DR", project: "P-1", projectName: "a\nb" } }),
    ],
    ["empty map", "{}"],
    ["array", "[]"],
  ])("%s cannot expose a private map or an unmapped-project hint", async (_label, body) => {
    const home = await tempDir("cc-linear-home");
    await writeCache(home, new Date());
    const { requests, stdout } = await sessionStart(home, { body });
    expect(stdout).not.toContain("Linear:");
    expect(requests).toHaveLength(1);
    await expectNoWrite(home);
  });
});

test("detached refresh warms offline notes without fetching or persisting the map", async () => {
  const home = await tempDir("cc-linear-home");
  const { env, calls } = await fakeGh(home);
  for (let i = 0; i < 2; i++) {
    const { exit } = await spawnCapture(["bun", "--no-env-file", REFRESH], { env });
    expect(exit).toBe(0);
  }
  expect(await calls()).toEqual([
    `api --hostname github.com repos/${CORPUS}/contents/INDEX.md --jq .content`,
  ]);
  await expectNoWrite(home);
  const { stdout } = await sessionStart(home, { body: null });
  expect(stdout).toContain("team-knowledge: 1 shared note");
  expect(stdout).not.toContain("Linear:");
});
