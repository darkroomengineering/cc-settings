import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  assessWorkerResult,
  buildExecPrompt,
  buildReviewPrompt,
  type CodexRunResult,
  type CodexVerdict,
  classifyCodexError,
  parseLeadingFlags,
  parseReviewArgs,
  parseWorkerResult,
  reconcile,
  resolveCodexModel,
  sanitizeOutput,
  stallDetail,
  stallTimeoutMs,
  type WorkerResult,
  workerResultJsonSchema,
} from "../src/lib/codex.ts";
import { gitBashPath, prependTestPath } from "./support/portable-process.ts";

// Above the 10s spawn timeout in verdictScenario, so a hung scenario fails on its
// exit code with its stderr instead of on the test timeout.
const SPAWNING_TEST_TIMEOUT_MS = 30_000;

function waitForRelease(dir: string): string {
  const shellDir = gitBashPath(dir);
  return `attempts=0
while [ ! -f '${shellDir}/release' ]; do
  [ -d '${shellDir}' ] && [ "$attempts" -lt 3000 ] || exit 1
  attempts=$((attempts + 1))
  sleep 0.01
done
`;
}

async function verdictScenario(
  scenario: string,
  codexExec = (dir: string) =>
    `touch '${gitBashPath(join(dir, "started"))}'\n${waitForRelease(dir)}echo ok\n`,
  { expectTimeout = false } = {},
): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), "cc-codex-verdict-"));
  try {
    const fake = join(dir, "codex");
    const release = join(dir, "release");
    await writeFile(fake, `#!/bin/sh\nif [ "$1" = "login" ]; then exit 0; fi\n${codexExec(dir)}`);
    await chmod(fake, 0o755);
    const script = `
      import { readCodexVerdict, reconcile, refreshCodexVerdict, runCodexExec, writeCodexVerdict } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/codex.ts"))};
      import { writeState } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/hook-runtime.ts"))};
      const started = ${JSON.stringify(join(dir, "started"))};
      const release = ${JSON.stringify(release)};
      const fake = ${JSON.stringify(fake)};
      ${scenario}
    `;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      PATH: prependTestPath(dir),
    };
    delete env.CODEX_THREAD_ID;
    delete env.CODEX_SANDBOX;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: expectTimeout ? 2_000 : 10_000,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited.then(async (code) => {
        // Release the fixture before waiting for any pipes it still holds open.
        await writeFile(release, "");
        await Bun.sleep(50);
        return code;
      }),
    ]);
    if (expectTimeout) {
      expect(child.killed, stderr).toBe(true);
    } else {
      expect(exit, stderr).toBe(0);
    }
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("persisted Codex verdict transitions", () => {
  test(
    "a cheap probe cannot publish over a rate limit recorded during its write",
    async () => {
      const result = await verdictScenario(`
      const { spyOn } = await import("bun:test");
      const { Database } = await import("bun:sqlite");
      const fs = await import("node:fs/promises");
      const writeFile = fs.writeFile;
      const run = Database.prototype.run;
      const releaseProbe = Promise.withResolvers();
      let authoritative;

      spyOn(Database.prototype, "run").mockImplementation(function (...args) {
        try {
          return run.apply(this, args);
        } catch (error) {
          if (error.code === "SQLITE_BUSY") releaseProbe.resolve();
          throw error;
        }
      });
      spyOn(fs, "writeFile").mockImplementation(async (path, data, ...args) => {
        if (typeof data === "string" && data.includes('"state":"available"') && !authoritative) {
          authoritative = writeCodexVerdict({
            state: "rate-limited", checkedAt: new Date().toISOString(),
          }).finally(releaseProbe.resolve);
          await releaseProbe.promise;
        }
        return writeFile(path, data, ...args);
      });

      await refreshCodexVerdict();
      await authoritative;
      console.log(JSON.stringify((await readCodexVerdict()).state));
    `);
      expect(result).toBe("rate-limited");
    },
    SPAWNING_TEST_TIMEOUT_MS,
  );

  test("a legacy rate-limited verdict with sticky false still blocks within its TTL", async () => {
    const result = await verdictScenario(`
      await writeState("codex-verdict.json", {
        state: "rate-limited", checkedAt: new Date().toISOString(), sticky: false,
      });
      console.log(JSON.stringify(reconcile("available", await readCodexVerdict()).state));
    `);
    expect(result).toBe("rate-limited");
  });

  test.each(["timeout", "success"] as const)(
    "%s after a fresh concurrent rate-limit verdict preserves the evidence priority",
    async (outcome) => {
      const result = await verdictScenario(`
        await writeState("codex-verdict.json", {
          state: "available", checkedAt: new Date().toISOString(), sticky: false,
        });
        const pending = runCodexExec({ prompt: "test", timeoutMs: 2000 });
        const deadline = Date.now() + 3000;
        while (!(await Bun.file(started).exists())) {
          if (Date.now() > deadline) throw new Error("Codex exec did not start");
          await Bun.sleep(5);
        }
        await writeState("codex-verdict.json", {
          state: "rate-limited", checkedAt: new Date().toISOString(), sticky: true,
          detail: "concurrent quota exceeded",
        });
        ${outcome === "success" ? 'await Bun.write(release, "go");' : ""}
        const run = await pending;
        const verdict = await readCodexVerdict();
        console.log(JSON.stringify({ kind: run.kind, state: verdict.state, detail: verdict.detail ?? null }));
      `);
      expect(result).toEqual(
        outcome === "timeout"
          ? {
              kind: "timed-out",
              state: "rate-limited",
              detail: "concurrent quota exceeded",
            }
          : { kind: "succeeded", state: "available", detail: null },
      );
    },
    SPAWNING_TEST_TIMEOUT_MS,
  );
});

describe("runCodexExec outcomes", () => {
  test("successful runs cannot carry timeout markers or failure details", () => {
    const success = { kind: "succeeded", ok: true, state: "available", output: "done" } as const;
    const withTimeout = { ...success, timedOut: true };
    const withDetail = { ...success, detail: "failed" };
    // @ts-expect-error A successful run cannot also be timed out.
    const invalidTimeout: CodexRunResult = withTimeout;
    // @ts-expect-error A successful run does not carry failure details.
    const invalidDetail: CodexRunResult = withDetail;
    void [invalidTimeout, invalidDetail];
  });

  test("returns a refusal without output when preflight blocks the run", async () => {
    const result = await verdictScenario(`
      await writeState("codex-verdict.json", {
        state: "rate-limited", checkedAt: new Date().toISOString(),
      });
      console.log(JSON.stringify(await runCodexExec({ prompt: "test" })));
    `);
    expect(result).toEqual({
      kind: "refused",
      state: "rate-limited",
      detail: expect.stringContaining("Codex hit its usage limit"),
    });
  });

  test("keeps stdout on a failed run and reports the exit error", async () => {
    const result = await verdictScenario(
      `console.log(JSON.stringify(await runCodexExec({ prompt: "test" })));`,
      () => "echo report\necho 'failed to complete' >&2\nexit 1\n",
    );
    expect(result).toEqual({
      kind: "failed",
      output: "report",
      state: "unknown",
      detail: "failed to complete",
    });
  });

  test.each(["launch failure", "timeout"] as const)(
    "keeps the %s result if the verdict lock fails",
    async (outcome) => {
      const result = await verdictScenario(
        `
        await writeState("codex-verdict.json", {
          state: "available", checkedAt: new Date().toISOString(),
        });
        const { mkdir } = await import("node:fs/promises");
        const { join } = await import("node:path");
        await mkdir(join(process.env.HOME, ".claude", "tmp", "codex-verdict.json.lock.sqlite"));
        ${
          outcome === "launch failure"
            ? `const { spyOn } = await import("bun:test");
               spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("injected spawn failure"); });`
            : ""
        }
        console.log(JSON.stringify(await runCodexExec({ prompt: "test", timeoutMs: 2000 })));
      `,
        (dir) => `echo partial\n${waitForRelease(dir)}`,
      );
      expect(result).toEqual(
        outcome === "launch failure"
          ? {
              kind: "failed",
              output: "",
              state: "unknown",
              detail: "Codex failed to launch: injected spawn failure",
            }
          : { kind: "timed-out", partial: "partial", detail: expect.stringContaining("timed out") },
      );
    },
    SPAWNING_TEST_TIMEOUT_MS,
  );
});

describe("runCodexExec timeout", () => {
  test(
    "the scenario timeout leaves no fake Codex process running",
    async () => {
      const result = await verdictScenario(
        `
          const shell = process.platform === "win32" ? Bun.which("bash") : "/bin/sh";
          const fixture = Bun.spawn([shell, fake], { stdout: "ignore", stderr: "inherit" });
          while (!(await Bun.file(started).exists())) await Bun.sleep(5);
          console.log(JSON.stringify(fixture.pid));
          await fixture.exited;
        `,
        undefined,
        { expectTimeout: true },
      );
      const pid = z.int().positive().parse(result);

      const deadline = performance.now() + 2_000;
      do {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
          throw error;
        }
        // On Linux an exited fixture stays visible as a zombie until its new parent reaps it.
        if (
          /^\d+ \(.*\) Z /.test(
            await Bun.file(`/proc/${pid}/stat`)
              .text()
              .catch(() => ""),
          )
        )
          return;
        await Bun.sleep(10);
      } while (performance.now() < deadline);
      throw new Error(`Fake Codex (PID ${pid}) survived the scenario timeout`);
    },
    SPAWNING_TEST_TIMEOUT_MS,
  );

  test(
    "returns the partial output while a process Codex started still holds the pipes",
    async () => {
      // The subshell exits at once and reparents the holder, which outlives the
      // fake Codex. The holder stops when cleanup removes its started marker.
      const result = await verdictScenario(
        `
        await writeState("codex-verdict.json", {
          state: "available", checkedAt: new Date().toISOString(),
        });
        const startedAt = Date.now();
        const run = await runCodexExec({ prompt: "test", timeoutMs: 2000 });
        const overshootMs = Date.now() - startedAt - 2000;
        console.log(JSON.stringify({
          ...run,
          holderStarted: await Bun.file(started).exists(), overshootMs,
        }));
      `,
        (dir) =>
          `echo partial\n(sh -c 'touch "$0"; while [ -f "$0" ]; do sleep 0.01; done' '${gitBashPath(join(dir, "started"))}' &)\n${waitForRelease(dir)}`,
      );
      const { overshootMs, detail, ...run } = z
        .object({
          kind: z.literal("timed-out"),
          detail: z.string(),
          partial: z.string(),
          holderStarted: z.boolean(),
          overshootMs: z.number(),
        })
        .parse(result);
      expect(run).toEqual({ kind: "timed-out", partial: "partial", holderStarted: true });
      expect(detail).toContain("timed out");
      expect(overshootMs).toBeLessThan(2500);
    },
    SPAWNING_TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// classifyCodexError — state classification
// ---------------------------------------------------------------------------

describe("classifyCodexError — rate-limited classification", () => {
  test("'quota exceeded' stderr maps to rate-limited, not no-access", () => {
    // Business rule: Codex's quota message is also emitted on auth/workspace
    // mismatch, so we classify it as transient (rate-limited) to surface a
    // re-login hint rather than concluding the account has no plan.
    const { state } = classifyCodexError(1, "Error: quota exceeded for this account");
    expect(state).toBe("rate-limited");
  });

  test("'usage limit' in stderr → rate-limited", () => {
    const { state } = classifyCodexError(1, "You have hit your usage limit for today");
    expect(state).toBe("rate-limited");
  });

  test("'rate limit' in stderr → rate-limited", () => {
    const { state } = classifyCodexError(1, "rate limit reached, slow down requests");
    expect(state).toBe("rate-limited");
  });

  test("'rate-limit' (hyphenated) in stderr → rate-limited", () => {
    const { state } = classifyCodexError(1, "rate-limit exceeded");
    expect(state).toBe("rate-limited");
  });

  test("'too many requests' in stderr → rate-limited", () => {
    const { state } = classifyCodexError(1, "Too many requests sent to the server");
    expect(state).toBe("rate-limited");
  });

  test("HTTP 429 code in stderr → rate-limited", () => {
    const { state } = classifyCodexError(429, "HTTP 429 Too Many Requests");
    expect(state).toBe("rate-limited");
  });

  test("matching is case-insensitive (QUOTA EXCEEDED → rate-limited)", () => {
    const { state } = classifyCodexError(1, "QUOTA EXCEEDED");
    expect(state).toBe("rate-limited");
  });
});

describe("classifyCodexError — no-access classification", () => {
  test("'unauthorized' in stderr → unauthenticated", () => {
    const { state } = classifyCodexError(1, "unauthorized: invalid credentials");
    expect(state).toBe("unauthenticated");
  });

  test("'401' in stderr → unauthenticated", () => {
    const { state } = classifyCodexError(401, "HTTP 401 Unauthorized");
    expect(state).toBe("unauthenticated");
  });

  test("invalidated oauth token → unauthenticated", () => {
    const { state } = classifyCodexError(
      1,
      "ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 401 Unauthorized: Encountered invalidated oauth token for user",
    );
    expect(state).toBe("unauthenticated");
  });

  test("'forbidden' in stderr → no-access", () => {
    const { state } = classifyCodexError(1, "forbidden: this resource is restricted");
    expect(state).toBe("no-access");
  });

  test("'403' in stderr → no-access", () => {
    const { state } = classifyCodexError(403, "HTTP 403 Forbidden");
    expect(state).toBe("no-access");
  });

  test("'no access' in stderr → no-access", () => {
    const { state } = classifyCodexError(1, "no access to this workspace");
    expect(state).toBe("no-access");
  });

  test("'not entitled' in stderr → no-access", () => {
    const { state } = classifyCodexError(1, "user is not entitled to use Codex");
    expect(state).toBe("no-access");
  });

  test("'does not have access' in stderr → no-access", () => {
    const { state } = classifyCodexError(1, "This account does not have access to Codex");
    expect(state).toBe("no-access");
  });

  test("matching is case-insensitive (FORBIDDEN → no-access)", () => {
    const { state } = classifyCodexError(1, "FORBIDDEN");
    expect(state).toBe("no-access");
  });
});

describe("classifyCodexError — unknown fallback", () => {
  test("unrecognized stderr → unknown", () => {
    const { state } = classifyCodexError(1, "some unexpected error from codex");
    expect(state).toBe("unknown");
  });

  test("empty stderr with non-zero exit → unknown with 'exit <code>' detail", () => {
    // When stderr is empty the detail must fall back to 'exit <code>' so the
    // caller always has something actionable to show.
    const { state, detail } = classifyCodexError(2, "");
    expect(state).toBe("unknown");
    expect(detail).toBe("exit 2");
  });

  test("whitespace-only stderr → detail falls back to 'exit <code>'", () => {
    const { state, detail } = classifyCodexError(3, "   \n  \t  ");
    expect(state).toBe("unknown");
    expect(detail).toBe("exit 3");
  });
});

// ---------------------------------------------------------------------------
// classifyCodexError — sanitization (security guarantee)
// These tests assert that the returned `detail` never contains raw secrets,
// ANSI escapes, or oversized content from the subprocess stderr.
// ---------------------------------------------------------------------------

describe("classifyCodexError — detail sanitization", () => {
  test("sk-XXXX token (16+ chars) is redacted to sk-[redacted]", () => {
    // A leaked API key in subprocess output must never reach the verdict file
    // or the statusline.
    // Standalone token (not after "Bearer", which would subsume it under the
    // Bearer rule and emit "Bearer [redacted]" instead — also a valid redaction).
    const token = "sk-ABCDEFGHIJKLMNOPabcdefghijklmnop";
    const stderr = `error: leaked credential ${token} in output`;
    const { detail } = classifyCodexError(1, stderr);
    expect(detail).not.toContain(token);
    expect(detail).toContain("sk-[redacted]");
  });

  test("detail is capped at 200 characters", () => {
    // A subprocess could emit a very long stderr line; the cap prevents the
    // verdict file and statusline from being polluted with a multi-KB blob.
    const longStderr = `some codex error: ${"x".repeat(300)}`;
    const { detail } = classifyCodexError(1, longStderr);
    expect(detail.length).toBeLessThanOrEqual(200);
  });

  test("first non-empty line is used (multiline stderr)", () => {
    // Only the first meaningful line should appear in detail — subsequent lines
    // might contain raw keys or stack traces.
    const stderr = "\n\nfirst real line\nsecond line with sk-SECRETSECRETSECRETSECRET";
    const { detail } = classifyCodexError(1, stderr);
    expect(detail).toBe("first real line");
  });
});

// ---------------------------------------------------------------------------
// reconcile — merging a cheap live check with the cached verdict
// ---------------------------------------------------------------------------

describe("reconcile — live 'not-installed' always wins", () => {
  test("live not-installed + cached no-access (sticky, fresh) → not-installed", () => {
    // A worse live state must override any cached sticky negative — if the
    // binary was removed, the no-access cache is irrelevant.
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("not-installed", cached);
    expect(result.state).toBe("not-installed");
  });

  test("live not-installed + cached available → not-installed", () => {
    const cached: CodexVerdict = {
      state: "available",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("not-installed", cached);
    expect(result.state).toBe("not-installed");
  });

  test("live not-installed + cached rate-limited (sticky, fresh) → not-installed", () => {
    const cached: CodexVerdict = {
      state: "rate-limited",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("not-installed", cached);
    expect(result.state).toBe("not-installed");
  });
});

describe("reconcile — live 'unauthenticated' always wins", () => {
  test("live unauthenticated + cached no-access (sticky, fresh) → unauthenticated", () => {
    // Like not-installed: a worse live state must always win because the sticky
    // cache can't express 'the user just logged out'.
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("unauthenticated", cached);
    expect(result.state).toBe("unauthenticated");
  });

  test("live unauthenticated + cached rate-limited (sticky, fresh) → unauthenticated", () => {
    const cached: CodexVerdict = {
      state: "rate-limited",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("unauthenticated", cached);
    expect(result.state).toBe("unauthenticated");
  });
});

describe("reconcile — live 'available' + fresh sticky negatives are kept", () => {
  test("live available + fresh sticky no-access → cached verdict returned unchanged", () => {
    // The cheap login-status check cannot see entitlement; a fresh sticky
    // no-access from a real exec must not be silently overwritten with
    // 'available'. The cached object is returned as-is.
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: new Date().toISOString(),
      detail: "forbidden: no plan",
    };
    const result = reconcile("available", cached);
    expect(result.state).toBe("no-access");
    expect(result).toBe(cached); // identity: same object, not a copy
  });

  test("live available + fresh sticky rate-limited → cached verdict returned unchanged", () => {
    // Quota isn't visible to login-status either; a recent rate-limited sticky
    // must be honored until its TTL (~5 hours).
    const cached: CodexVerdict = {
      state: "rate-limited",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("available", cached);
    expect(result.state).toBe("rate-limited");
    expect(result).toBe(cached);
  });
});

describe("reconcile — live 'available' + stale sticky negatives expire", () => {
  // A 1970-01-01 timestamp is safely beyond both TTLs:
  //   no-access  24h TTL
  //   rate-limit ~5h TTL
  const staleTimestamp = new Date(0).toISOString();

  test("live available + stale no-access sticky → returns available", () => {
    // Once the TTL has passed, re-check is needed; return 'available' so the
    // next real exec re-probes entitlement.
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: staleTimestamp,
    };
    const result = reconcile("available", cached);
    expect(result.state).toBe("available");
  });

  test("live available + stale rate-limited sticky → returns available", () => {
    const cached: CodexVerdict = {
      state: "rate-limited",
      checkedAt: staleTimestamp,
    };
    const result = reconcile("available", cached);
    expect(result.state).toBe("available");
  });

  test("live available + fresh cached no-access without a flag → cached verdict returned", () => {
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("available", cached);
    expect(result.state).toBe("no-access");
    expect(result).toBe(cached);
  });
});

// ---------------------------------------------------------------------------
// sanitizeOutput — full-text redaction (no line/length limits)
// ---------------------------------------------------------------------------

describe("sanitizeOutput — multi-line credential redaction", () => {
  test("strips ANSI escapes from full text", () => {
    const ESC = String.fromCharCode(27);
    const input = `line1\n${ESC}[31mred line${ESC}[0m\nline3`;
    const result = sanitizeOutput(input);
    expect(result).not.toContain(ESC);
    expect(result).toContain("red line");
    expect(result).toContain("line1");
    expect(result).toContain("line3");
  });

  test("redacts sk- tokens across multiple lines", () => {
    const token = "sk-ABCDEFGHIJKLMNOPabcdefghijklmnop";
    const input = `line1\nerror: ${token}\nline3`;
    const result = sanitizeOutput(input);
    expect(result).not.toContain(token);
    expect(result).toContain("sk-[redacted]");
    expect(result).toContain("line1");
    expect(result).toContain("line3");
  });

  test("does NOT cap length (operates on full text)", () => {
    const long = "x".repeat(500);
    const result = sanitizeOutput(long);
    expect(result.length).toBe(500);
  });

  test("ordinary key=value pairs like count=5 or level=high are NOT mangled", () => {
    // The env-var pattern only targets uppercase names ending in _API_KEY,
    // _TOKEN, or _SECRET — lowercase or generic names must pass through.
    const plain = "count=5 level=high status=ok";
    expect(sanitizeOutput(plain)).toBe(plain);
  });
});

describe("reconcile — live 'available' + cached available", () => {
  test("live available + cached available → available", () => {
    const cached: CodexVerdict = {
      state: "available",
      checkedAt: new Date(0).toISOString(),
    };
    const result = reconcile("available", cached);
    expect(result.state).toBe("available");
  });

  test("result checkedAt is a valid ISO string close to now", () => {
    const before = Date.now();
    const cached: CodexVerdict = {
      state: "available",
      checkedAt: new Date(0).toISOString(),
    };
    const result = reconcile("available", cached);
    const after = Date.now();
    const ts = Date.parse(result.checkedAt);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });
});

// ---------------------------------------------------------------------------
// reconcile — inconclusive 'unknown' live state (L1 CLI drift / keychain error)
// ---------------------------------------------------------------------------

describe("reconcile — live 'unknown' (inconclusive L1) lets L2 probe", () => {
  test("live unknown + no fresh sticky → unknown (gate proceeds to a real probe)", () => {
    // An ambiguous login-status failure must NOT block L2 the way unauthenticated
    // does — it falls through to 'unknown' so the real exec can classify it.
    const cached: CodexVerdict = {
      state: "available",
      checkedAt: new Date(0).toISOString(),
    };
    const result = reconcile("unknown", cached);
    expect(result.state).toBe("unknown");
  });

  test("live unknown + fresh sticky rate-limited → cached kept (quota invisible to L1)", () => {
    const cached: CodexVerdict = {
      state: "rate-limited",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("unknown", cached);
    expect(result.state).toBe("rate-limited");
    expect(result).toBe(cached);
  });

  test("live unknown + fresh sticky no-access → cached kept (entitlement invisible to L1)", () => {
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: new Date().toISOString(),
    };
    const result = reconcile("unknown", cached);
    expect(result.state).toBe("no-access");
    expect(result).toBe(cached);
  });

  test("live unknown + stale sticky no-access → unknown (expired sticky no longer wins)", () => {
    const cached: CodexVerdict = {
      state: "no-access",
      checkedAt: new Date(0).toISOString(),
    };
    const result = reconcile("unknown", cached);
    expect(result.state).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// sanitizeOutput — broadened terminal-control stripping (CSI / OSC / C0)
// A buggy or hostile Codex must not smuggle cursor moves, screen clears,
// hyperlinks, or title-set payloads into cached details or echoed output.
// ---------------------------------------------------------------------------

describe("sanitizeOutput — terminal-control stripping beyond SGR colors", () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);

  test("strips OSC 8 hyperlink sequences (BEL-terminated), keeps visible text", () => {
    const input = `${ESC}]8;;https://evil.example/x${BEL}click me${ESC}]8;;${BEL}`;
    const result = sanitizeOutput(input);
    expect(result).not.toContain(ESC);
    expect(result).not.toContain("https://evil.example");
    expect(result).toContain("click me");
  });

  test("strips OSC window-title sequences (ST-terminated)", () => {
    const input = `${ESC}]0;malicious title${ESC}\\visible`;
    const result = sanitizeOutput(input);
    expect(result).not.toContain(ESC);
    expect(result).not.toContain("malicious title");
    expect(result).toContain("visible");
  });

  test("strips non-SGR CSI sequences (screen clear + cursor move)", () => {
    const input = `before${ESC}[2J${ESC}[1;1Hafter`;
    const result = sanitizeOutput(input);
    expect(result).not.toContain(ESC);
    expect(result).toBe("beforeafter");
  });

  test("strips a bare BEL control byte", () => {
    expect(sanitizeOutput(`ding${BEL}dong`)).toBe("dingdong");
  });

  test("preserves tab, newline, and carriage-return", () => {
    const input = "a\tb\nc\rd";
    expect(sanitizeOutput(input)).toBe(input);
  });

  test("strips a solitary ESC left by an incomplete sequence", () => {
    const result = sanitizeOutput(`oops${ESC}tail`);
    expect(result).not.toContain(ESC);
    expect(result).toContain("oops");
    expect(result).toContain("tail");
  });
});

// ---------------------------------------------------------------------------
// parseReviewArgs — CLI arg parsing for `codex-run.ts review`
// ---------------------------------------------------------------------------

describe("parseReviewArgs — default (no flags)", () => {
  test("no args → uncommitted scope, force false", () => {
    const result = parseReviewArgs([]);
    expect(result).toEqual({ ok: true, scope: { kind: "uncommitted" }, force: false });
  });

  test("--force alone → uncommitted scope, force true", () => {
    const result = parseReviewArgs(["--force"]);
    expect(result).toEqual({ ok: true, scope: { kind: "uncommitted" }, force: true });
  });
});

describe("parseReviewArgs — individual scope flags", () => {
  test("--staged → staged scope", () => {
    const result = parseReviewArgs(["--staged"]);
    expect(result).toEqual({ ok: true, scope: { kind: "staged" }, force: false });
  });

  test("--base <branch> → base scope with branch", () => {
    const result = parseReviewArgs(["--base", "main"]);
    expect(result).toEqual({ ok: true, scope: { kind: "base", branch: "main" }, force: false });
  });

  test("--commit <sha> → commit scope with sha", () => {
    const result = parseReviewArgs(["--commit", "abc1234"]);
    expect(result).toEqual({ ok: true, scope: { kind: "commit", sha: "abc1234" }, force: false });
  });

  test("--force combined with a scope flag → force true, scope set", () => {
    const result = parseReviewArgs(["--force", "--staged"]);
    expect(result).toEqual({ ok: true, scope: { kind: "staged" }, force: true });
  });

  test("scope flag before --force → same result regardless of order", () => {
    const result = parseReviewArgs(["--base", "develop", "--force"]);
    expect(result).toEqual({
      ok: true,
      scope: { kind: "base", branch: "develop" },
      force: true,
    });
  });

  test("--base without a following value → parse error", () => {
    const result = parseReviewArgs(["--base"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--base requires a branch argument");
  });

  test("--commit without a following value → parse error", () => {
    const result = parseReviewArgs(["--commit"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--commit requires a commit SHA argument");
  });
});

describe("parseReviewArgs — a flag-shaped token is never swallowed as a value", () => {
  test("--base --staged → --base treated as missing value, not '--staged' as the branch", () => {
    const result = parseReviewArgs(["--base", "--staged"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--base requires a branch argument");
  });

  test("--commit --force → --commit treated as missing value, not '--force' as the sha", () => {
    const result = parseReviewArgs(["--commit", "--force"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--commit requires a commit SHA argument");
  });

  test("--base --commit → --base treated as missing value, not '--commit' as the branch", () => {
    const result = parseReviewArgs(["--base", "--commit", "abc123"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--base requires a branch argument");
  });
});

describe("parseReviewArgs — duplicate scope flags are rejected, not silently overwritten", () => {
  test("--base main --base dev → parse error, does not silently take the last value", () => {
    const result = parseReviewArgs(["--base", "main", "--base", "dev"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--base passed more than once");
  });

  test("--staged --staged → parse error", () => {
    const result = parseReviewArgs(["--staged", "--staged"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--staged passed more than once");
  });

  test("--commit abc --commit def → parse error", () => {
    const result = parseReviewArgs(["--commit", "abc", "--commit", "def"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--commit passed more than once");
  });
});

describe("parseReviewArgs — --base/--commit values must be a safe git ref", () => {
  // Values are interpolated verbatim into the review instruction text Codex
  // reads and acts on. An option-like or shell-metacharacter value must be
  // rejected rather than silently steered into the git command Codex runs.
  test("--base '-s' → parse error (option-like value)", () => {
    const result = parseReviewArgs(["--base", "-s"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not a valid git ref");
  });

  test("--base 'main; rm x' → parse error (shell metacharacters)", () => {
    const result = parseReviewArgs(["--base", "main; rm x"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not a valid git ref");
  });

  test("--commit '$(x)' → parse error (command substitution)", () => {
    const result = parseReviewArgs(["--commit", "$(x)"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not a valid git ref");
  });

  test("--commit backtick-wrapped value → parse error", () => {
    const result = parseReviewArgs(["--commit", "`whoami`"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not a valid git ref");
  });

  test.each([["main"], ["feat/foo"], ["v1.2.3"], ["origin/main"], ["a".repeat(40)]])(
    "%s is accepted as a --base value",
    (ref) => {
      const result = parseReviewArgs(["--base", ref]);
      expect(result).toEqual({ ok: true, scope: { kind: "base", branch: ref }, force: false });
    },
  );

  test.each([["main"], ["feat/foo"], ["v1.2.3"], ["origin/main"], ["a".repeat(40)]])(
    "%s is accepted as a --commit value",
    (ref) => {
      const result = parseReviewArgs(["--commit", ref]);
      expect(result).toEqual({ ok: true, scope: { kind: "commit", sha: ref }, force: false });
    },
  );
});

describe("parseReviewArgs — mutual exclusion", () => {
  test("--staged + --base → parse error, does not pick either scope", () => {
    const result = parseReviewArgs(["--staged", "--base", "main"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("mutually exclusive");
  });

  test("--staged + --commit → parse error", () => {
    const result = parseReviewArgs(["--staged", "--commit", "abc123"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("mutually exclusive");
  });

  test("--base + --commit → parse error", () => {
    const result = parseReviewArgs(["--base", "main", "--commit", "abc123"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("mutually exclusive");
  });

  test("all three scope flags combined → parse error", () => {
    const result = parseReviewArgs(["--staged", "--base", "main", "--commit", "abc123"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("mutually exclusive");
  });
});

describe("parseReviewArgs — unrecognized arguments", () => {
  test("an unknown flag → parse error", () => {
    const result = parseReviewArgs(["--bogus"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("unrecognized argument");
  });

  test("a stray positional token → parse error", () => {
    const result = parseReviewArgs(["something"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("unrecognized argument");
  });
});

// ---------------------------------------------------------------------------
// buildReviewPrompt — diff-scope-to-instruction-text construction
// ---------------------------------------------------------------------------

describe("buildReviewPrompt — shape", () => {
  test("uncommitted scope names both diffs and the review contract without a git recipe", () => {
    const prompt = buildReviewPrompt({ kind: "uncommitted" });
    expect(prompt).toStartWith(
      "You are performing an independent code review of the current uncommitted diff in this repository.",
    );
    expect(prompt).toContain("`git diff` plus `git diff --cached`");
    expect(prompt).toContain("Report only behavior or risk");
    expect(prompt).toContain("Group findings by severity: HIGH, MEDIUM, LOW.");
    expect(prompt).toContain("If the diff is clean, say so explicitly.");
    // No numbered step recipe: the model decides how to inspect the repo.
    expect(prompt).not.toMatch(/^\d+\. /m);
    expect(prompt).not.toContain("git status");
  });
});

describe("buildReviewPrompt — scope-specific instructions", () => {
  test("staged scope names `git diff --cached` and excludes unstaged changes", () => {
    const prompt = buildReviewPrompt({ kind: "staged" });
    expect(prompt).toContain("git diff --cached");
    expect(prompt).toContain("ignore unstaged changes");
    expect(prompt).toContain("the currently staged diff in this repository");
  });

  test("base scope names a three-dot diff against the branch", () => {
    const prompt = buildReviewPrompt({ kind: "base", branch: "main" });
    expect(prompt).toContain("git diff main...HEAD");
    expect(prompt).toContain("merge base with `main`");
  });

  test("commit scope names `git show <sha>`", () => {
    const prompt = buildReviewPrompt({ kind: "commit", sha: "abc1234" });
    expect(prompt).toContain("git show abc1234");
    expect(prompt).toContain("commit `abc1234`");
  });
});

// ---------------------------------------------------------------------------
// buildExecPrompt — completion contract around a delegated task
// ---------------------------------------------------------------------------

describe("buildExecPrompt", () => {
  test("keeps the task verbatim and adds the completion contract", () => {
    const prompt = buildExecPrompt("  rename every usage of foo to bar  ");
    expect(prompt).toStartWith("Task:\nrename every usage of foo to bar\n\nCompletion contract:");
    expect(prompt).toContain("Run those checks yourself");
    expect(prompt).toContain("Do not stop after a first implementation to ask for review.");
    expect(prompt).toContain("Leave the changes uncommitted.");
  });

  test("scopes the work and asks for a verification report", () => {
    const prompt = buildExecPrompt("add a test");
    expect(prompt).toContain("Stay inside the task's scope.");
    expect(prompt).toContain("the checks you ran");
  });
});

// ---------------------------------------------------------------------------
// Model routing: Codex's own default unless pinned; flag > env
// ---------------------------------------------------------------------------

describe("resolveCodexModel", () => {
  test("no flag and no env resolves to no model, so codex uses its configured default", () => {
    for (const subcommand of ["exec", "review", "ask"] as const) {
      expect(resolveCodexModel(subcommand, undefined, {})).toEqual({ ok: true });
    }
  });

  test("env pins the model per subcommand and a flag overrides env", () => {
    const env = { CODEX_EXEC_MODEL: "gpt-6-astra", CODEX_REVIEW_MODEL: " gpt-5.6-sol " };
    expect(resolveCodexModel("exec", undefined, env)).toEqual({ ok: true, model: "gpt-6-astra" });
    expect(resolveCodexModel("review", undefined, env)).toEqual({
      ok: true,
      model: "gpt-5.6-sol",
    });
    expect(resolveCodexModel("review", "o3", env)).toEqual({ ok: true, model: "o3" });
    expect(resolveCodexModel("ask", undefined, env)).toEqual({ ok: true });
    expect(resolveCodexModel("ask", undefined, { CODEX_ASK_MODEL: "" })).toEqual({ ok: true });
  });

  test("rejects a model id that could read as a flag or shell text", () => {
    expect(resolveCodexModel("exec", "--sandbox", {}).ok).toBe(false);
    expect(resolveCodexModel("exec", undefined, { CODEX_EXEC_MODEL: "x; rm -rf /" }).ok).toBe(
      false,
    );
  });
});

describe("parseLeadingFlags", () => {
  test("consumes --force and --model before the first positional only", () => {
    const parsed = parseLeadingFlags([
      "--model",
      "gpt-6-astra",
      "--force",
      "rename",
      "--model",
      "x",
    ]);
    expect(parsed).toEqual({
      ok: true,
      force: true,
      model: "gpt-6-astra",
      rest: ["rename", "--model", "x"],
    });
  });

  test("`--` ends flag parsing so a prompt can start with a dash", () => {
    const parsed = parseLeadingFlags(["--", "--force", "what does it do"]);
    expect(parsed).toEqual({
      ok: true,
      force: false,
      model: undefined,
      rest: ["--force", "what does it do"],
    });
  });

  test("rejects a missing or unsafe --model value", () => {
    expect(parseLeadingFlags(["--model"]).ok).toBe(false);
    expect(parseLeadingFlags(["--model", "--force", "task"]).ok).toBe(false);
    expect(parseLeadingFlags(["--model", "a b", "task"]).ok).toBe(false);
  });

  test("--expected takes whole minutes above zero", () => {
    const parsed = parseLeadingFlags(["--expected", "4", "task"]);
    expect(parsed).toEqual({ ok: true, force: false, expectedMinutes: 4, rest: ["task"] });
    expect(parseLeadingFlags(["--expected", "0", "task"]).ok).toBe(false);
    expect(parseLeadingFlags(["--expected", "1.5", "task"]).ok).toBe(false);
    expect(parseLeadingFlags(["--expected"]).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Worker result: the exec subcommand's structured final message
// ---------------------------------------------------------------------------

const workerResult = (over: Partial<WorkerResult> = {}): WorkerResult => ({
  status: "completed",
  branch: "main",
  commit: "",
  files_changed: ["src/a.ts"],
  verify_cmd: "bun test",
  verify_result: { passed: true, output_tail: "3 pass" },
  blockers: [],
  ...over,
});

describe("workerResultJsonSchema", () => {
  test("meets OpenAI structured-output rules: every key required, no extra keys", () => {
    const schema = workerResultJsonSchema() as {
      properties: Record<string, { additionalProperties?: boolean; required?: string[] }>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(schema).not.toHaveProperty("$schema");
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
    expect(schema.required).toEqual(
      expect.arrayContaining([
        "status",
        "branch",
        "commit",
        "files_changed",
        "verify_cmd",
        "verify_result",
        "blockers",
      ]),
    );
    expect(schema.properties.verify_result?.additionalProperties).toBe(false);
    expect(schema.properties.verify_result?.required?.sort()).toEqual(["output_tail", "passed"]);
  });
});

describe("parseWorkerResult", () => {
  test("accepts a schema-conforming message", () => {
    const parsed = parseWorkerResult(JSON.stringify(workerResult()));
    expect(parsed.ok).toBe(true);
  });

  test("reports empty, non-JSON, and off-schema messages without throwing", () => {
    expect(parseWorkerResult("  ")).toEqual({ ok: false, error: "no final message" });
    expect(parseWorkerResult("Done! Changed two files.")).toEqual({
      ok: false,
      error: "final message is not JSON",
    });
    const offSchema = parseWorkerResult(JSON.stringify({ ...workerResult(), status: "done" }));
    expect(offSchema.ok).toBe(false);
    if (!offSchema.ok) expect(offSchema.error).toContain("status");
    const extra = parseWorkerResult(JSON.stringify({ ...workerResult(), notes: "x" }));
    expect(extra.ok).toBe(false);
  });
});

describe("assessWorkerResult", () => {
  const tree = (changed: string[], commitExists: boolean | null = null) => ({
    changed,
    commitExists,
  });

  test("completed, passed, uncommitted changes covering the listed files: ready", () => {
    expect<object>(assessWorkerResult(workerResult(), tree(["src/a.ts"]))).toEqual({
      ready: true,
      verification: { kind: "passed", command: "bun test", output: "3 pass" },
      reasons: [],
      undeclared: [],
    });
  });

  test("reported blockers make an otherwise ready result not ready", () => {
    const a = assessWorkerResult(
      workerResult({ blockers: ["needs the staging API key"] }),
      tree(["src/a.ts"]),
    );
    expect(a.ready).toBe(false);
    expect(a.reasons).toEqual(["1 blocker(s) reported"]);
  });

  test("a completed claim with nothing in the tree and no commit is not ready", () => {
    const a = assessWorkerResult(workerResult(), tree([]));
    expect(a.ready).toBe(false);
    expect(a.reasons).toEqual(["no commit and no uncommitted changes"]);
  });

  test("a reported commit with uncommitted output left over is not ready", () => {
    const a = assessWorkerResult(workerResult({ commit: "abc1234" }), tree(["src/b.ts"], true));
    expect(a.ready).toBe(false);
    expect(a.reasons).toContain("uncommitted changes remain next to the reported commit");
  });

  test("a reported commit that does not resolve is not ready; a clean resolved one is", () => {
    const missing = assessWorkerResult(workerResult({ commit: "abc1234" }), tree([], false));
    expect(missing.reasons).toEqual(["commit abc1234 does not exist"]);
    expect(assessWorkerResult(workerResult({ commit: "abc1234" }), tree([], true)).ready).toBe(
      true,
    );
  });

  test("blocked status, failed check, and listed-but-unchanged files each block readiness", () => {
    const a = assessWorkerResult(
      workerResult({
        status: "blocked",
        files_changed: ["./src/a.ts", "src/gone.ts"],
        verify_result: { passed: false, output_tail: "1 fail" },
      }),
      tree(["src/a.ts"]),
    );
    expect(a.reasons).toEqual([
      "status is blocked",
      "`bun test` failed",
      "listed but unchanged: src/gone.ts",
    ]);
  });

  test("changed paths the result does not list are reported but do not block", () => {
    const a = assessWorkerResult(workerResult(), tree(["src/a.ts", "notes.md"]));
    expect(a.ready).toBe(true);
    expect(a.undeclared).toEqual(["notes.md"]);
  });
});

describe("stallDetail", () => {
  const timedOut = { kind: "timed-out", partial: "", detail: "timed out" } as const;

  test("a run killed at 3x the expected time with no output is stalled", () => {
    expect(stallTimeoutMs(2)).toBe(6 * 60_000);
    expect(stallDetail(timedOut, 2, "")).toContain("Codex stalled: no output after 6m");
  });

  test("no expected time, partial output, or a capped timeout is not a stall", () => {
    expect(stallDetail(timedOut, undefined, "")).toBeNull();
    expect(stallDetail({ ...timedOut, partial: "partial" }, 2, "")).toBeNull();
    expect(stallDetail(timedOut, 2, "{}")).toBeNull();
    expect(
      stallDetail({ kind: "failed", state: "unknown", detail: "failed", output: "" }, 2, ""),
    ).toBeNull();
    // 3 x 10m exceeds the 15m exec ceiling, so the kill is an ordinary timeout.
    expect(stallTimeoutMs(10)).toBe(15 * 60_000);
    expect(stallDetail(timedOut, 10, "")).toBeNull();
  });
});

describe("parseReviewArgs — --model", () => {
  test("accepts --model alongside a scope flag", () => {
    expect(parseReviewArgs(["--model", "gpt-5.6-sol", "--base", "main"])).toEqual({
      ok: true,
      scope: { kind: "base", branch: "main" },
      force: false,
      model: "gpt-5.6-sol",
    });
  });

  test("omits model when not passed and rejects duplicates or missing values", () => {
    expect(parseReviewArgs([])).toEqual({ ok: true, scope: { kind: "uncommitted" }, force: false });
    expect(parseReviewArgs(["--model", "a", "--model", "b"]).ok).toBe(false);
    expect(parseReviewArgs(["--model"]).ok).toBe(false);
  });
});
