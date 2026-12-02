// The tester agent shares browser-guard.ts and browser-close.ts with the browser
// agent so its browser checks fall back to browsee on a Mac without Chrome.
// Fail-open modes covered:
//  - the tester's frontmatter drifts from the guard's allowlist or loses a hook
//  - the guard's matcher reaches the tester's Read, Write, Bash or Chrome tools,
//    which only the browser agent confines
//  - a tester run acts on a tab another run opened
//  - a browsee tool passes while Chrome is installed
//  - a blocked browsee tool tells the tester it is the browser agent
//  - a tester run opens a public host without the user being asked, or the
//    browser agent starts asking

import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AGENT_CHROME_MAC,
  ALLOWED_BROWSEE_TOOLS,
  browseeOffReason,
  decide,
  ownsTab,
  recordTab,
  runTabsDir,
} from "../src/hooks/browser-guard.ts";
import { parseFrontmatterStrict } from "../src/lib/frontmatter.ts";

const ROOT = resolve(import.meta.dir, "..");
const HOME = resolve("/fake/home");
const browsee = (tool: string) => `mcp__browsee__${tool}`;

interface HookGroup {
  matcher?: string;
  hooks: Array<{ command: string; timeout?: number; onFailure?: string }>;
}
interface AgentFrontmatter {
  tools: string[];
  mcpServers: unknown[];
  hooks: { PreToolUse: HookGroup[]; PostToolUse: HookGroup[]; Stop: HookGroup[] };
}

async function testerFrontmatter(): Promise<AgentFrontmatter> {
  const md = await Bun.file(join(ROOT, "agents", "tester.md")).text();
  return parseFrontmatterStrict(md).data as unknown as AgentFrontmatter;
}

describe("agents/tester.md", () => {
  test("allows exactly the browsee tools the guard allows, and keeps its Chrome tools", async () => {
    const fm = await testerFrontmatter();
    const listed = fm.tools
      .filter((t) => t.startsWith("mcp__browsee__"))
      .map((t) => t.slice("mcp__browsee__".length));
    expect(listed.sort()).toEqual([...ALLOWED_BROWSEE_TOOLS].sort());
    for (const tool of [
      "navigate_page",
      "take_snapshot",
      "take_screenshot",
      "click",
      "fill",
      "press_key",
    ]) {
      expect(fm.tools).toContain(`mcp__chrome-devtools__${tool}`);
    }
  });

  test("keeps the inline isolated Chrome server first and references browsee", async () => {
    const { mcpServers } = await testerFrontmatter();
    const [first, ...rest] = mcpServers;
    expect(Object.keys(first as object)).toEqual(["chrome-devtools"]);
    expect(JSON.stringify(first)).toContain("--isolated");
    expect(rest).toEqual(["browsee"]);
  });

  test("the guard gates browsee tools only, fail-closed, and tab records follow tab_open and tab_close", async () => {
    const { hooks } = await testerFrontmatter();
    const pre = hooks.PreToolUse[0];
    const preRe = new RegExp(`^(?:${pre?.matcher})$`);
    expect(preRe.test(browsee("login"))).toBe(true);
    expect(preRe.test(browsee("navigate"))).toBe(true);
    for (const tool of ["Read", "Write", "Edit", "Bash", "mcp__chrome-devtools__navigate_page"]) {
      expect(preRe.test(tool)).toBe(false);
    }
    expect(pre?.hooks[0]?.command).toContain("browser-guard.ts");
    expect(pre?.hooks[0]?.onFailure).toBe("block");

    const post = hooks.PostToolUse[0];
    const postRe = new RegExp(`^(?:${post?.matcher})$`);
    expect(postRe.test(browsee("tab_open"))).toBe(true);
    expect(postRe.test(browsee("tab_close"))).toBe(true);
    expect(postRe.test(browsee("navigate"))).toBe(false);
    expect(post?.hooks[0]?.command).toContain("browser-guard.ts");
  });

  test("the description tells callers not to name the spawn, which would skip the hooks", async () => {
    const md = await Bun.file(join(ROOT, "agents", "tester.md")).text();
    const description = (parseFrontmatterStrict(md).data as { description: string }).description;
    expect(description).toContain("without the Agent tool's `name`");
  });

  test("a Stop hook forgets the run's tab records", async () => {
    const { hooks } = await testerFrontmatter();
    const stop = hooks.Stop.flatMap((group) => group.hooks);
    expect(stop.some((h) => h.command.includes("/.claude/src/hooks/browser-close.ts"))).toBe(true);
  });

  // The close decision picks the only chrome-devtools server under the session.
  // When the tester's server has already exited, that server is a concurrent
  // browser run's, so the tester's Stop hook must never signal Chrome.
  test("the Stop hook only forgets tab records and never quits Chrome", async () => {
    const { hooks } = await testerFrontmatter();
    const stop = hooks.Stop.flatMap((group) => group.hooks);
    expect(stop.length).toBeGreaterThan(0);
    for (const h of stop) expect(h.command).toMatch(/browser-close\.ts" --tabs-only$/);
  });

  test("the browser agent's Stop hook still quits its Chrome", async () => {
    const raw = await Bun.file(join(ROOT, "agents/browser.md")).text();
    expect(raw).toContain("browser-close.ts");
    expect(raw).not.toContain("--tabs-only");
  });
});

describe("tester mode", () => {
  const OPEN = { browseeOff: undefined, ownsTab: () => true };
  const TESTER = { ...OPEN, askRemote: true };
  const calls: Array<[string, Record<string, unknown>]> = [
    ["tab_open", { url: "https://example.com/page" }],
    ["navigate", { tab: 5, url: "https://example.com/page" }],
    ["fetch_url", { url: "https://example.com/page" }],
  ];

  test("asks before a public host, naming it, on every tool that takes a url", () => {
    for (const [tool, input] of calls) {
      const d = decide(browsee(tool), input, HOME, TESTER);
      expect(d.kind).toBe("ask");
      if (d.kind === "ask") {
        expect(d.reason.startsWith("[Browser] ")).toBe(true);
        expect(d.reason).toContain("example.com");
      }
    }
  });

  test("the browser agent still opens the same hosts without asking", () => {
    for (const [tool, input] of calls) {
      expect(decide(browsee(tool), input, HOME, OPEN)).toEqual({ kind: "allow" });
    }
  });

  test("local hosts decide as they do for the browser agent, and metadata hosts still block", () => {
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1/",
      "http://[::1]/",
      "http://app.localhost/",
    ]) {
      const input = { url };
      expect(decide(browsee("tab_open"), input, HOME, TESTER)).toEqual(
        decide(browsee("tab_open"), input, HOME, OPEN),
      );
    }
    const metadata = { url: "http://169.254.169.254/" };
    expect(decide(browsee("tab_open"), metadata, HOME, TESTER).kind).toBe("block");
  });

  test("a tool without a url does not ask", () => {
    expect(decide(browsee("snapshot"), { tab: 5 }, HOME, TESTER)).toEqual({ kind: "allow" });
  });

  test("only the tester's guard command passes the mode", async () => {
    const command = async (agent: string) => {
      const md = await Bun.file(join(ROOT, "agents", `${agent}.md`)).text();
      const fm = parseFrontmatterStrict(md).data as unknown as AgentFrontmatter;
      return fm.hooks.PreToolUse[0]?.hooks[0]?.command ?? "";
    };
    expect(await command("tester")).toMatch(/browser-guard\.ts" tester$/);
    expect(await command("browser")).toMatch(/browser-guard\.ts"$/);
  });
});

describe("a tester run on the guard", () => {
  const first = { session_id: "sess-1", agent_id: "tester-a", agent_type: "tester" };
  const second = { session_id: "sess-1", agent_id: "tester-b", agent_type: "tester" };

  test("owns only the tabs it opened", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "cc-tester-tabs-")));
    try {
      const mine = runTabsDir(base, first);
      const theirs = runTabsDir(base, second);
      expect(mine).toBeDefined();
      expect(theirs).toBeDefined();
      expect(mine).not.toBe(theirs);
      recordTab(browsee("tab_open"), { url: "https://example.com" }, '{"tab":5}', mine as string);

      const on = (dir: string | undefined) => ({
        browseeOff: browseeOffReason("darwin", () => false),
        ownsTab: (tab: number) => ownsTab(dir, tab),
      });
      const input = { tab: 5, url: "https://example.com/next" };
      expect(decide(browsee("navigate"), input, base, on(mine))).toEqual({ kind: "allow" });
      expect(decide(browsee("navigate"), input, base, on(theirs)).kind).toBe("block");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("every browsee tool it lists blocks while Chrome is installed", async () => {
    const { tools } = await testerFrontmatter();
    const chromeHere = browseeOffReason("darwin", (p) => p === AGENT_CHROME_MAC);
    for (const tool of tools.filter((t) => t.startsWith("mcp__browsee__"))) {
      const d = decide(tool, { tab: 5, url: "https://example.com" }, HOME, {
        browseeOff: chromeHere,
        ownsTab: () => true,
      });
      expect(d.kind).toBe("block");
    }
  });

  test("a blocked browsee tool does not call the tester the browser agent", () => {
    const d = decide(browsee("login"), { tab: 5 }, HOME, {
      browseeOff: undefined,
      ownsTab: () => true,
    });
    expect(d.kind).toBe("block");
    if (d.kind === "block") expect(d.reason).not.toContain("browser agent");
  });
});
