// Behavioral tests for the statusline hook under `--host=antigravity`
// (src/hooks/statusline.ts).

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HOOK = resolve(import.meta.dir, "../src/hooks/statusline.ts");

setDefaultTimeout(30_000);

type Payload = Record<string, unknown>;

async function runStatusline(
  input: Payload | string,
  setupHome?: (home: string) => Promise<void>,
): Promise<{ out: string; home: string; cleanup: () => Promise<void> }> {
  const home = await mkdtemp(join(tmpdir(), "cc-statusline-agy-"));
  if (setupHome) await setupHome(home);
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, HOME: home, USERPROFILE: home })) {
    if (v !== undefined) childEnv[k] = v;
  }
  const proc = Bun.spawn(["bun", HOOK, "--host=antigravity"], {
    env: childEnv,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(typeof input === "string" ? input : JSON.stringify(input));
  proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return {
    out,
    home,
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

describe("statusline --host=antigravity", () => {
  test("renders model, cwd basename, context bar, and turn cache hit ratio", async () => {
    const run = await runStatusline({
      conversation_id: "conv-1234",
      cwd: "/tmp/my-project",
      model: { id: "gemini-4-neon", display_name: "Gemini 4 Neon (Medium)" },
      context_window: {
        used_percentage: 22.4,
        remaining_percentage: 77.6,
        total_input_tokens: 235_000,
        context_window_size: 1_048_576,
        current_usage: {
          input_tokens: 2_000,
          output_tokens: 500,
          cache_read_input_tokens: 18_000,
          cache_creation_input_tokens: 0,
        },
      },
    });
    try {
      expect(run.out).toContain("Gemini 4 Neon (Medium)");
      expect(run.out).toContain("my-project");
      expect(run.out).toContain("██░░░░░░░░ 22% (235k/1.0M)");
      expect(run.out).toContain("♻90%");
    } finally {
      await run.cleanup();
    }
  });

  test("falls back to model.id and suppresses cache chip when current_usage is null", async () => {
    const run = await runStatusline({
      cwd: "/tmp/demo",
      model: { id: "gemini-4-hydrogen" },
      context_window: {
        used_percentage: 105,
        current_usage: null,
      },
    });
    try {
      expect(run.out).toContain("gemini-4-hydrogen");
      expect(run.out).toContain("██████████ 105%");
      expect(run.out).not.toContain("♻");
    } finally {
      await run.cleanup();
    }
  });

  test("surfaces Antigravity cc-settings drift and restart-pending without touching ~/.claude/tmp", async () => {
    let repoDir = "";
    const run = await runStatusline(
      {
        conversation_id: "agy-session-1",
        cwd: "/tmp",
        model: { display_name: "Gemini 4 Neon (Medium)" },
        rate_limits: { five_hour: { used_percentage: 85 } },
      },
      async (home) => {
        repoDir = join(home, "repo");
        await mkdir(join(repoDir, ".claude-plugin"), { recursive: true });
        await writeFile(
          join(repoDir, ".claude-plugin", "plugin.json"),
          JSON.stringify({ version: "16.11.0" }),
        );
        await mkdir(join(home, ".gemini", "cc-settings"), { recursive: true });
        await writeFile(
          join(home, ".gemini", "cc-settings", "installed.json"),
          JSON.stringify({
            id: "20261209-120000-abcdef01",
            version: "16.10.0",
            repo_path: repoDir,
            files: {},
            hooks: { values: {}, createdFile: false, createdContainer: false },
            mcp: { values: {}, createdFile: false, createdContainer: false },
            permissions: { values: {}, createdFile: false, createdContainer: false },
          }),
        );
        // Seed Claude-only review queue to confirm Antigravity ignores it.
        await mkdir(join(home, ".claude", "tmp"), { recursive: true });
        await writeFile(
          join(home, ".claude", "tmp", "review-queue.json"),
          JSON.stringify({ awaiting: 4, first_at: Date.now() }),
        );
      },
    );
    try {
      expect(run.out).toContain("⬆ cc v16.10.0");
      expect(run.out).toContain("stale");
      expect(run.out).not.toContain("⚡");
      expect(run.out).not.toContain("review");
      expect(existsSync(join(run.home, ".claude", "tmp", "session-model.json"))).toBe(false);
      expect(
        existsSync(join(run.home, ".gemini", "cc-settings", "session-install-version.json")),
      ).toBe(true);

      // Simulate an upgrade mid-session → restart-pending banner appears.
      await writeFile(
        join(run.home, ".gemini", "cc-settings", "installed.json"),
        JSON.stringify({
          id: "20261209-120500-abcdef02",
          version: "16.11.0",
          repo_path: repoDir,
          files: {},
          hooks: { values: {}, createdFile: false, createdContainer: false },
          mcp: { values: {}, createdFile: false, createdContainer: false },
          permissions: { values: {}, createdFile: false, createdContainer: false },
        }),
      );
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries({
        ...process.env,
        HOME: run.home,
        USERPROFILE: run.home,
      })) {
        if (v !== undefined) childEnv[k] = v;
      }
      const proc = Bun.spawn(["bun", HOOK, "--host=antigravity"], {
        env: childEnv,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      proc.stdin.write(
        JSON.stringify({
          conversation_id: "agy-session-1",
          cwd: "/tmp",
          model: { display_name: "Gemini 4 Neon (Medium)" },
        }),
      );
      proc.stdin.end();
      const secondOut = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(secondOut).toContain("⟳ v16.11.0 installed — restart Antigravity to apply");
      expect(secondOut).not.toContain("stale");
    } finally {
      await run.cleanup();
    }
  });

  test("exits cleanly on malformed payload", async () => {
    const run = await runStatusline("not json");
    try {
      expect(run.out.endsWith("\n")).toBe(true);
    } finally {
      await run.cleanup();
    }
  });
});
