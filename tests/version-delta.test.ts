// Version delta helper — pure parsing/formatting tests. The only IO is
// reading the sentinel file, covered with a tmp dir.

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildVersionDelta,
  type ChangelogEntry,
  compareVersion,
  entriesBetween,
  formatVersionDelta,
  type Ownership,
  parseChangelogEntries,
  readDestructiveSentinel,
  readInstalledVersion,
  readSentinel,
  sentinelOwnership,
  stripInlineMarkdown,
  writeSentinel,
} from "../src/lib/version-delta.ts";

async function sandbox(): Promise<string> {
  return mkdtemp(join(tmpdir(), "cc-vd-"));
}

describe("compareVersion", () => {
  test("equal", () => expect(compareVersion("10.5.1", "10.5.1")).toBe(0));
  test("major bump", () => expect(compareVersion("11.0.0", "10.99.99")).toBeGreaterThan(0));
  test("minor bump", () => expect(compareVersion("10.5.0", "10.4.99")).toBeGreaterThan(0));
  test("patch bump", () => expect(compareVersion("10.5.1", "10.5.0")).toBeGreaterThan(0));
  test("downgrade returns negative", () =>
    expect(compareVersion("10.4.1", "10.5.0")).toBeLessThan(0));
  test("does NOT do lex compare (10 > 9)", () =>
    expect(compareVersion("10.0.0", "9.99.99")).toBeGreaterThan(0));
});

describe("readInstalledVersion", () => {
  test("returns null when version field is missing", async () => {
    const dir = await sandbox();
    try {
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({ installed_at: "2026-05-04T00:00:00Z" }),
      );
      expect(await readInstalledVersion(dir)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const HASH = "a".repeat(64);

describe("sentinel ownership", () => {
  test("a sentinel without managed_files or a state marker is legacy", () => {
    expect(sentinelOwnership({ version: "15.0.0" })).toEqual({ kind: "legacy" });
    expect(sentinelOwnership({ managed_files_manifest_version: 2 })).toEqual({ kind: "legacy" });
  });

  test("managed_files is owned, with or without a manifest version", () => {
    expect(
      sentinelOwnership({
        managed_files: { "CLAUDE.md": HASH },
        managed_files_manifest_version: 2,
      }),
    ).toEqual({ kind: "owned", files: { "CLAUDE.md": HASH }, manifestVersion: 2 });
    expect(sentinelOwnership({ managed_files: {} })).toEqual({
      kind: "owned",
      files: {},
      manifestVersion: undefined,
    });
  });

  test("the managed-absent marker is managed-absent", () => {
    expect(sentinelOwnership({ managed_files_state: "managed-absent" })).toEqual({
      kind: "managed-absent",
    });
  });

  test("managed-absent beside managed_files: lenient reader claims nothing, strict reader rejects", async () => {
    const payload = {
      version: "15.0.0",
      managed_files: { "CLAUDE.md": HASH },
      managed_files_manifest_version: 2,
      managed_files_state: "managed-absent" as const,
    };
    // @ts-expect-error Raw ownership fields cannot be supplied to the writer.
    const rejected: Parameters<typeof writeSentinel>[1] = payload;
    void rejected;
    const dir = await sandbox();
    try {
      await writeFile(join(dir, ".cc-settings-version"), JSON.stringify(payload));
      expect((await readSentinel(dir)).ownership).toEqual({ kind: "managed-absent" });
      await expect(readDestructiveSentinel(dir)).rejects.toThrow(
        "managed-absent sentinel cannot claim managed file ownership",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("writer serializes versionless and managed-absent ownership", async () => {
    const dir = await sandbox();
    try {
      const files = { "CLAUDE.md": HASH };
      const absentWithFiles = { kind: "managed-absent" as const, files };
      // @ts-expect-error Managed absence cannot retain an ownership map.
      const rejected: Ownership = absentWithFiles;
      void rejected;
      await writeSentinel(dir, { ownership: { kind: "owned", files, manifestVersion: undefined } });
      expect(await Bun.file(join(dir, ".cc-settings-version")).json()).toEqual({
        managed_files: files,
      });
      await writeSentinel(dir, { ownership: { kind: "managed-absent" } });
      expect(await Bun.file(join(dir, ".cc-settings-version")).json()).toEqual({
        managed_files_state: "managed-absent",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("both readers attach the parsed ownership; a missing file is legacy to the lenient reader and null to the strict one", async () => {
    const dir = await sandbox();
    try {
      expect((await readSentinel(dir)).ownership).toEqual({ kind: "legacy" });
      expect(await readDestructiveSentinel(dir)).toBeNull();
      await writeFile(
        join(dir, ".cc-settings-version"),
        JSON.stringify({ version: "15.0.0", managed_files: { "CLAUDE.md": HASH } }),
      );
      const expected: Ownership = {
        kind: "owned",
        files: { "CLAUDE.md": HASH },
        manifestVersion: undefined,
      };
      expect((await readSentinel(dir)).ownership).toEqual(expected);
      expect((await readDestructiveSentinel(dir))?.ownership).toEqual(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseChangelogEntries", () => {
  test("extracts version + date + title from h2 + h3 pattern", () => {
    const text = `# Changelog

## [10.5.1] — 2026-05-04

### docs: MANUAL.md Day-1 Quickstart

Replaced the install-only header...

## [10.5.0] — 2026-05-04

### IDE IntelliSense — published JSON schemas at GitHub raw

Body text.

## [10.4.1] — 2026-05-04

### Fix: statusline missing for pre-v10 upgraders

Some users were...
`;
    const entries = parseChangelogEntries(text);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toEqual({
      version: "10.5.1",
      date: "2026-05-04",
      title: "docs: MANUAL.md Day-1 Quickstart",
    });
    expect(entries[1]?.title).toBe("IDE IntelliSense — published JSON schemas at GitHub raw");
    expect(entries[2]?.title).toBe("Fix: statusline missing for pre-v10 upgraders");
  });

  test("handles version heading without h3 — uses next non-empty line as title", () => {
    const text = `## [9.0.0] — 2026-01-01

Plain paragraph title here.

More body.

## [8.0.0] — 2025-12-01

Another title.`;
    const entries = parseChangelogEntries(text);
    expect(entries[0]).toEqual({
      version: "9.0.0",
      date: "2026-01-01",
      title: "Plain paragraph title here.",
    });
    expect(entries[1]?.title).toBe("Another title.");
  });

  test("empty changelog → no entries", () => {
    expect(parseChangelogEntries("# Changelog\n\nNothing yet.")).toEqual([]);
  });

  // Regression: v12.16.3's entry opened with a markdown link, and the install
  // summary printed it as literal `[ARC-AGI-3 writeup](https://openai.com/...)`.
  test("flattens inline markdown in the title", () => {
    const text = `## [12.16.3] — 2026-07-30

Two rules from [the writeup](https://example.com/x): \`SendMessage\` resumes, **respawn** does not.
`;
    expect(parseChangelogEntries(text)[0]?.title).toBe(
      "Two rules from the writeup: SendMessage resumes, respawn does not.",
    );
  });
});

describe("stripInlineMarkdown", () => {
  test("links and images collapse to their text", () => {
    expect(stripInlineMarkdown("see [the docs](https://a.b/c) now")).toBe("see the docs now");
    expect(stripInlineMarkdown("![a badge](https://a.b/i.png) here")).toBe("a badge here");
  });

  // Caught by cross-model review: a flat `[^)]*` URL matcher stopped at the
  // inner `)` and left `function)` behind.
  test("URL with balanced parens strips cleanly", () => {
    expect(
      stripInlineMarkdown(
        "see [function](https://en.wikipedia.org/wiki/Function_(mathematics)) now",
      ),
    ).toBe("see function now");
  });

  test("bold and inline code unwrap", () => {
    expect(stripInlineMarkdown("**loud** and `code` and __also loud__")).toBe(
      "loud and code and also loud",
    );
  });

  // The reason the stripper stops where it does — changelog prose is full of
  // globs and snake_case, and an emphasis pass would eat them.
  test("leaves globs, snake_case, and bare URLs intact", () => {
    expect(stripInlineMarkdown("prune *.md and mcp_written under snake_case")).toBe(
      "prune *.md and mcp_written under snake_case",
    );
    expect(stripInlineMarkdown("see https://example.com/a_b_c")).toBe(
      "see https://example.com/a_b_c",
    );
  });

  test("plain prose is unchanged", () => {
    expect(stripInlineMarkdown("Nothing to strip here.")).toBe("Nothing to strip here.");
  });
});

describe("entriesBetween", () => {
  const fixture: ChangelogEntry[] = [
    { version: "10.5.1", date: "", title: "C" },
    { version: "10.5.0", date: "", title: "B" },
    { version: "10.4.1", date: "", title: "A" },
    { version: "10.4.0", date: "", title: "Z" },
  ];

  test("from exclusive, to inclusive", () => {
    const got = entriesBetween(fixture, "10.4.1", "10.5.1");
    expect(got.map((e) => e.version)).toEqual(["10.5.1", "10.5.0"]);
  });

  test("same from/to → empty", () => {
    expect(entriesBetween(fixture, "10.4.1", "10.4.1")).toEqual([]);
  });

  test("from above all → empty", () => {
    expect(entriesBetween(fixture, "11.0.0", "12.0.0")).toEqual([]);
  });
});

describe("formatVersionDelta", () => {
  test("first install (prev null)", () => {
    const out = formatVersionDelta({ prev: null, current: "10.5.1", entries: [] });
    expect(out).toBe("cc-settings: first install at v10.5.1");
  });

  test("same version → null", () => {
    expect(formatVersionDelta({ prev: "10.5.1", current: "10.5.1", entries: [] })).toBeNull();
  });

  test("downgrade (rollback) — flagged in message", () => {
    expect(formatVersionDelta({ prev: "10.5.1", current: "10.4.1", entries: [] })).toContain(
      "downgrade",
    );
  });

  test("forward delta with entries — header + bullet per version", () => {
    const out = formatVersionDelta({
      prev: "10.4.1",
      current: "10.5.1",
      entries: [
        { version: "10.5.1", date: "", title: "Quickstart" },
        { version: "10.5.0", date: "", title: "Schemas published" },
      ],
    });
    expect(out).toContain("v10.4.1 → v10.5.1");
    expect(out).toContain("2 version(s) since last install");
    expect(out).toContain("• v10.5.1: Quickstart");
    expect(out).toContain("• v10.5.0: Schemas published");
  });

  test("forward delta with no entries (CHANGELOG out of date) — still prints header", () => {
    const out = formatVersionDelta({
      prev: "10.4.1",
      current: "10.5.1",
      entries: [],
    });
    expect(out).toContain("v10.4.1 → v10.5.1");
    expect(out).toContain("0 version(s)");
  });
});

describe("buildVersionDelta — end-to-end", () => {
  test("real CHANGELOG.md parses cleanly when prev=10.4.1, current=10.5.1", async () => {
    const repoChangelog = join(import.meta.dir, "..", "CHANGELOG.md");
    const out = await buildVersionDelta("10.4.1", "10.5.1", repoChangelog);
    expect(out).toContain("v10.4.1 → v10.5.1");
    // Should pick up the recently-shipped versions.
    expect(out).toContain("v10.5.1");
    expect(out).toContain("v10.5.0");
  });

  test("first install (prev null) returns first-install message", async () => {
    const out = await buildVersionDelta(null, "10.5.1", "/nonexistent/CHANGELOG.md");
    expect(out).toBe("cc-settings: first install at v10.5.1");
  });

  test("missing CHANGELOG → still produces forward-delta header without entries", async () => {
    const out = await buildVersionDelta("10.4.1", "10.5.1", "/nonexistent/CHANGELOG.md");
    expect(out).toContain("v10.4.1 → v10.5.1");
    expect(out).toContain("0 version(s)");
  });
});
