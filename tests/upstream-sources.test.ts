// upstream/sources.json and the pure parts of the outside-source scan. No
// network: the GitHub responses are inline fixtures.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AntigravityManifest,
  commitDriftFromCompare,
  commitDriftFromList,
  DETAIL_BODY_CHARS,
  DETAIL_COMMITS,
  DETAIL_RELEASE_BODIES,
  filterAntigravityChangelogEntries,
  formatSourceDetails,
  formatSourceDrift,
  hasSourceDrift,
  parseAntigravityChangelog,
  releaseDrift,
  SOURCE_PAGE_SIZE,
  type Source,
  type SourceDrift,
  SourcesFile,
  safeReleaseUrl,
  scanVerdict,
} from "../src/upstream/scan.ts";

const REPO = resolve(import.meta.dir, "..");
const raw: unknown = JSON.parse(readFileSync(resolve(REPO, "upstream", "sources.json"), "utf8"));

describe("upstream/sources.json", () => {
  const { sources } = SourcesFile.parse(raw);

  test("parses against the schema and is not empty", () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  test("every where path exists in the repo", () => {
    const missing = sources.flatMap((s) =>
      s.where.filter((p) => !existsSync(resolve(REPO, p))).map((p) => `${s.repo}: ${p}`),
    );
    expect(missing).toEqual([]);
  });

  test("no repo is listed twice", () => {
    const seen = sources.map((s) => s.repo.toLowerCase());
    expect(seen.filter((r, i) => seen.indexOf(r) !== i)).toEqual([]);
  });

  test("the schema rejects a malformed entry", () => {
    const bad = {
      repo: "no-slash",
      kind: "library",
      took: "",
      where: [],
      lastReviewed: { date: "2026-13-01", commit: "abc" },
    };
    expect(SourcesFile.safeParse({ sources: [bad] }).success).toBe(false);
  });
});

const REVIEW_DAY = { date: "2026-11-01" };

// The date-query path: the commits list plus releases.
function summarize(
  lastReviewed: Source["lastReviewed"],
  commitsJson: unknown,
  releasesJson: unknown,
): SourceDrift {
  return {
    ...commitDriftFromList(lastReviewed, commitsJson),
    ...releaseDrift("owner/name", lastReviewed, releasesJson),
  };
}

const source: Source = {
  repo: "owner/name",
  kind: "idea",
  took: "One idea.",
  where: ["CHANGELOG.md"],
  lastReviewed: REVIEW_DAY,
};

const sha = (n: number) => n.toString(16).padStart(40, "0");

function commit(id: string, date: string, message: string) {
  return { sha: id, commit: { message, committer: { date: `${date}T12:00:00Z` } } };
}

function release(tag: string, publishedAt: string | null, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    name: null,
    body: null,
    draft: false,
    published_at: publishedAt,
    ...extra,
  };
}

describe("commitDriftFromCompare", () => {
  function compare(status: string, aheadBy: number, commitsOldestFirst: unknown[], base = sha(0)) {
    return {
      status,
      ahead_by: aheadBy,
      behind_by: 0,
      total_commits: aheadBy,
      commits: commitsOldestFirst,
      merge_base_commit: { sha: base },
    };
  }

  test("counts a fast-forward to commits dated before the review", () => {
    const drift = commitDriftFromCompare(
      compare("ahead", 2, [
        commit(sha(1), "2026-10-20", "authored before the review, merged after"),
        commit(sha(2), "2026-10-25", "also older than the review day"),
      ]),
    );
    expect(drift.commitCount).toBe(2);
    expect(drift.commits.map((c) => c.sha)).toEqual([sha(2), sha(1)]);
    expect(drift.head).toBe(sha(2));
    expect(drift.rewritten).toBeNull();
  });

  test("identical means no new commits and the head is the reviewed commit", () => {
    const drift = commitDriftFromCompare(compare("identical", 0, [], sha(7)));
    expect(drift.commitCount).toBe(0);
    expect(drift.head).toBe(sha(7));
  });

  test("a range longer than the compare page takes the head and subjects from the newest page", () => {
    const oldestPage = Array.from({ length: 3 }, (_, i) =>
      commit(sha(i + 1), "2026-11-02", `old ${i}`),
    );
    const newestPage = [
      commit(sha(900), "2026-11-30", "newest"),
      commit(sha(899), "2026-11-29", "next"),
    ];
    const drift = commitDriftFromCompare(compare("ahead", 250, oldestPage), newestPage);
    expect(drift.commitCount).toBe(250);
    expect(drift.moreCommits).toBe(false);
    expect(drift.head).toBe(sha(900));
    expect(drift.commits[0]?.subject).toBe("newest");
  });

  for (const status of ["diverged", "behind"]) {
    test(`${status} reports rewritten history as a change`, () => {
      const drift = {
        ...commitDriftFromCompare(compare(status, 0, [], sha(3))),
        ...releaseDrift("owner/name", REVIEW_DAY, []),
      };
      expect(drift.rewritten).toContain(`compare status ${status}`);
      expect(hasSourceDrift(drift)).toBe(true);
      expect(formatSourceDrift(source, drift)).toBe(
        "owner/name: history rewritten since 2026-11-01",
      );
    });
  }

  test("throws on a response that is not a compare", () => {
    expect(() => commitDriftFromCompare({ message: "Not Found" })).toThrow();
  });
});

describe("date-query fallback and releases", () => {
  test("without a review commit, the review day counts as new", () => {
    const drift = summarize(
      REVIEW_DAY,
      [
        commit(sha(2), "2026-11-05", "feat: second\n\nbody text"),
        commit(sha(1), "2026-11-01", "chore: later on the review day"),
        commit(sha(0), "2026-10-31", "chore: before the review day"),
      ],
      [
        release("v2.0.0", "2026-11-04T09:00:00Z", { name: " Two ", body: " notes \n" }),
        release("v1.9.1", "2026-11-01T20:00:00Z"),
        release("v1.9.0", "2026-10-30T09:00:00Z"),
        release("v2.1.0-draft", null, { draft: true }),
      ],
    );
    expect(drift.commits).toEqual([
      { date: "2026-11-05", sha: sha(2), subject: "feat: second" },
      { date: "2026-11-01", sha: sha(1), subject: "chore: later on the review day" },
    ]);
    expect(drift.releases).toEqual([
      {
        publishedAt: "2026-11-01T20:00:00Z",
        date: "2026-11-01",
        tag: "v1.9.1",
        name: "v1.9.1",
        body: "",
        url: null,
      },
      {
        publishedAt: "2026-11-04T09:00:00Z",
        date: "2026-11-04",
        tag: "v2.0.0",
        name: "Two",
        body: "notes",
        url: null,
      },
    ]);
    expect(drift.moreCommits).toBe(false);
    expect(drift.moreReleases).toBe(false);
    expect(hasSourceDrift(drift)).toBe(true);
  });

  test("when the review commit is mid-list, only the commits before it are new", () => {
    const drift = summarize(
      { date: "2026-11-01", commit: sha(2) },
      [
        commit(sha(4), "2026-11-03", "after the review"),
        commit(sha(3), "2026-11-01", "pushed later on the review day"),
        commit(sha(2), "2026-11-01", "the reviewed head"),
        commit(sha(1), "2026-11-01", "earlier on the review day"),
      ],
      [],
    );
    expect(drift.commits.map((c) => c.subject)).toEqual([
      "after the review",
      "pushed later on the review day",
    ]);
  });

  test("a review commit absent from the list falls back to the date", () => {
    const drift = summarize(
      { date: "2026-11-01", commit: sha(99) },
      [commit(sha(1), "2026-11-01", "same day"), commit(sha(0), "2026-10-31", "old")],
      [],
    );
    expect(drift.commits.map((c) => c.subject)).toEqual(["same day"]);
  });

  test("orders releases oldest first by full timestamp", () => {
    const drift = summarize(
      REVIEW_DAY,
      [],
      [
        release("pkg-b@1.0.1", "2026-11-03T18:00:00Z"),
        release("pkg-a@1.0.1", "2026-11-03T08:00:00Z"),
        release("pkg-a@1.0.0", "2026-11-02T08:00:00Z"),
      ],
    );
    expect(drift.releases.map((r) => r.tag)).toEqual(["pkg-a@1.0.0", "pkg-a@1.0.1", "pkg-b@1.0.1"]);
  });

  test("nothing since the review is no drift", () => {
    const drift = summarize(
      { date: "2026-11-01", commit: sha(1) },
      [commit(sha(1), "2026-11-01", "the reviewed head")],
      [release("v1.0.0", "2026-10-31T23:59:59Z")],
    );
    expect(hasSourceDrift(drift)).toBe(false);
  });

  test("a full page of new commits means there may be more", () => {
    const page = Array.from({ length: SOURCE_PAGE_SIZE }, (_, i) =>
      commit(sha(i), "2026-11-20", `commit ${i}`),
    );
    const drift = summarize(REVIEW_DAY, page, []);
    expect(drift.moreCommits).toBe(true);
    expect(formatSourceDrift(source, drift)).toBe(
      `owner/name: ${SOURCE_PAGE_SIZE}+ new commits since 2026-11-01`,
    );
  });

  test("throws on a response that is not a list, such as a GitHub error body", () => {
    expect(() => summarize(REVIEW_DAY, { message: "Not Found" }, [])).toThrow();
    expect(() => summarize(REVIEW_DAY, [], { message: "rate limited" })).toThrow();
  });
});

describe("formatSourceDrift", () => {
  test("lists up to three release tags", () => {
    const drift = summarize(
      REVIEW_DAY,
      [commit(sha(1), "2026-11-02", "one")],
      [release("v1.1.0", "2026-11-02T00:00:00Z"), release("v1.2.0", "2026-11-03T00:00:00Z")],
    );
    expect(formatSourceDrift(source, drift)).toBe(
      "owner/name: 1 new commit, releases v1.1.0, v1.2.0 since 2026-11-01",
    );
  });

  test("past three releases shows the count and the newest tag", () => {
    const releases = ["v1", "v2", "v3", "v4"].map((tag, i) =>
      release(tag, `2026-11-0${i + 2}T00:00:00Z`),
    );
    const drift = summarize(REVIEW_DAY, [], releases);
    expect(formatSourceDrift(source, drift)).toBe(
      "owner/name: 4 releases (newest v4) since 2026-11-01",
    );
  });
});

describe("releaseDrift with lastReviewed.releasedAt", () => {
  const sameDay = [
    release("v1.0.0", "2026-11-01T08:00:00Z"),
    release("v1.0.1", "2026-11-01T18:00:00Z"),
    release("v1.1.0", "2026-11-02T09:00:00Z"),
  ];

  test("a release reviewed on the review day does not show again", () => {
    const { releases } = releaseDrift(
      "owner/name",
      { date: "2026-11-01", releasedAt: "2026-11-01T08:00:00Z" },
      sameDay,
    );
    expect(releases.map((r) => r.tag)).toEqual(["v1.0.1", "v1.1.0"]);
  });

  test("without it, every release from the review day on counts", () => {
    const { releases } = releaseDrift("owner/name", REVIEW_DAY, sameDay);
    expect(releases.map((r) => r.tag)).toEqual(["v1.0.0", "v1.0.1", "v1.1.0"]);
  });

  test("the details print the newest release's timestamp to record", () => {
    const drift = summarize(REVIEW_DAY, [], sameDay);
    expect(formatSourceDetails(source, drift)).toContain("releasedAt: 2026-11-02T09:00:00Z");
  });

  test("the schema accepts an ISO timestamp and rejects a bare date", () => {
    const entry = (releasedAt: string) => ({
      repo: "owner/name",
      kind: "tool",
      took: "x",
      where: ["CHANGELOG.md"],
      lastReviewed: { date: "2026-11-01", releasedAt },
    });
    expect(SourcesFile.safeParse({ sources: [entry("2026-11-01T08:00:00Z")] }).success).toBe(true);
    expect(SourcesFile.safeParse({ sources: [entry("2026-11-01")] }).success).toBe(false);
  });
});

describe("safeReleaseUrl", () => {
  test("keeps a release URL on the repo's releases path, including an encoded tag", () => {
    const url = "https://github.com/millionco/react-doctor/releases/tag/react-doctor%400.9.23";
    expect(safeReleaseUrl("millionco/react-doctor", url)).toBe(url);
    expect(safeReleaseUrl("Owner/Name", "https://github.com/owner/name/releases/tag/v1")).toBe(
      "https://github.com/owner/name/releases/tag/v1",
    );
  });

  test("drops a URL off the repo, with shell characters, or missing", () => {
    expect(
      safeReleaseUrl("owner/name", "https://evil.example/owner/name/releases/tag/v1"),
    ).toBeNull();
    expect(
      safeReleaseUrl("owner/name", "https://github.com/other/repo/releases/tag/v1"),
    ).toBeNull();
    expect(
      safeReleaseUrl("owner/name", "https://github.com/owner/name/releases/tag/v1 && rm"),
    ).toBeNull();
    expect(
      safeReleaseUrl("owner/name", "https://github.com/owner/name/releases/tag/`id`"),
    ).toBeNull();
    expect(safeReleaseUrl("owner/name", null)).toBeNull();
    expect(safeReleaseUrl("owner/name", undefined)).toBeNull();
  });
});

describe("formatSourceDetails", () => {
  const releaseCount = DETAIL_RELEASE_BODIES + 2;
  const releases = Array.from({ length: releaseCount }, (_, i) =>
    release(`v${i}`, `2026-11-${String(i + 2).padStart(2, "0")}T00:00:00Z`, {
      body: i === releaseCount - 1 ? "x".repeat(DETAIL_BODY_CHARS + 10) : `notes ${i}`,
      html_url: `https://github.com/owner/name/releases/tag/v${i}`,
    }),
  );
  const commits = Array.from({ length: DETAIL_COMMITS + 5 }, (_, i) =>
    commit(sha(i), "2026-11-20", `commit ${i}`),
  );
  const text = formatSourceDetails(source, summarize(REVIEW_DAY, commits, releases)).join("\n");

  test("bodies only for the newest releases; older ones as tags on one line", () => {
    expect(text).toContain("--- 2 older releases: v0, v1\n");
    expect(text).not.toContain("notes 0");
    expect(text).not.toContain("notes 1");
    expect(text).toContain("notes 2");
  });

  test("truncates a long body and links the release page for the rest", () => {
    expect(text).toContain(
      `${"x".repeat(DETAIL_BODY_CHARS)}… (truncated; full notes: https://github.com/owner/name/releases/tag/v${releaseCount - 1})`,
    );
    expect(text).not.toContain("x".repeat(DETAIL_BODY_CHARS + 1));
    expect(text).not.toContain("gh release view");
  });

  test("a truncated body with an unsafe release URL prints no link", () => {
    const hostile = release("v9", "2026-11-10T00:00:00Z", {
      body: "y".repeat(DETAIL_BODY_CHARS + 1),
      html_url: "https://github.com/owner/name/releases/tag/v9;$(touch pwned)",
    });
    const out = formatSourceDetails(source, summarize(REVIEW_DAY, [], [hostile])).join("\n");
    expect(out).toContain(`${"y".repeat(DETAIL_BODY_CHARS)}… (truncated)`);
    expect(out).not.toContain("pwned");
  });

  test("caps commit subjects and counts the rest", () => {
    expect(text).toContain(`commit ${DETAIL_COMMITS - 1}\n`);
    expect(text).not.toContain(`commit ${DETAIL_COMMITS}\n`);
    expect(text).toContain("  (5 more)");
  });

  test("prints the scanned head and links every truncated range", () => {
    expect(text).toContain(`head: ${sha(0)}\n`);
    expect(text).toContain("all releases: https://github.com/owner/name/releases\n");
    // No reviewed commit, so the commits page stands in for a compare range.
    expect(text).toContain("  (5 more) full range: https://github.com/owner/name/commits");
  });

  test("with a reviewed commit, the full range is a compare link to the scanned head", () => {
    const reviewed = { date: "2026-11-01", commit: sha(500) };
    const page = Array.from({ length: 3 }, (_, i) => commit(sha(i + 1), "2026-11-02", `old ${i}`));
    const newest = [commit(sha(999), "2026-11-30", "newest")];
    const drift = {
      ...commitDriftFromCompare(
        {
          status: "ahead",
          ahead_by: DETAIL_COMMITS + 10,
          commits: page,
          merge_base_commit: { sha: sha(500) },
        },
        newest,
      ),
      ...releaseDrift("owner/name", reviewed, []),
    };
    const out = formatSourceDetails({ ...source, lastReviewed: reviewed }, drift).join("\n");
    expect(out).toContain(`head: ${sha(999)}\n`);
    expect(out).toContain(
      `(${DETAIL_COMMITS + 9} more) full range: https://github.com/owner/name/compare/${sha(500)}...${sha(999)}`,
    );
  });

  test("a head the responses do not name prints as unknown", () => {
    const drift = summarize(REVIEW_DAY, [], [release("v1", "2026-11-02T00:00:00Z")]);
    expect(formatSourceDetails(source, drift)).toContain("head: unknown");
  });
});

describe("scanVerdict", () => {
  test("no drift needs every lookup to have answered", () => {
    expect(scanVerdict([], [])).toEqual(["\nno drift detected."]);
  });

  test("an unreachable source makes an otherwise clean scan incomplete, not in sync", () => {
    const out = scanVerdict([], ["owner/name", "codex npm"]).join("\n");
    expect(out).not.toContain("no drift detected");
    expect(out).toContain("incomplete: 2 sources unreachable (owner/name, codex npm)");
  });

  test("drift still lists its findings and flags the gaps", () => {
    const out = scanVerdict(["  outside sources: 1 changed"], ["owner/name"]).join("\n");
    expect(out).toContain("drift detected:");
    expect(out).toContain("  outside sources: 1 changed");
    expect(out).toContain("incomplete: 1 source unreachable (owner/name)");
  });
});

describe("upstream/antigravity-manifest.json", () => {
  const manifest = AntigravityManifest.parse(
    JSON.parse(readFileSync(resolve(REPO, "upstream", "antigravity-manifest.json"), "utf8")),
  );

  test("parses against the schema with knownConfigSurfaces", () => {
    expect(manifest.cliVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.knownConfigSurfaces.length).toBeGreaterThan(0);
  });
});

describe("parseAntigravityChangelog", () => {
  const html = `
    <h2 class="rn-panel-heading">Antigravity App</h2>
    <article class="rn-row release-entry" id="rel-hub-2.39.0" data-release-time="1796688000000">
      <a href="/releases?tab=hub&amp;version=2.39.0" class="rn-version-tag">v2.39.0</a>
      <h3 class="rn-headline">Plugin &amp; hooks update</h3>
      <div class="rn-summary"><p>Adds <code>Agent Plugins 1.1.0</code>.</p></div>
      <ul class="rn-list"><li class="rn-item">First improvement.</li><li class="rn-item">Second fix.</li></ul>
    </article>
    <h2 class="rn-panel-heading">Antigravity CLI</h2>
    <article class="rn-row release-entry" id="rel-cli-1.5.16" data-release-time="1795478400000">
      <a class="rn-version-tag">v1.5.16</a>
      <h3 class="rn-headline">CLI entry tracked via GitHub instead</h3>
    </article>
    <h2 class="rn-panel-heading">Antigravity IDE</h2>
    <article class="rn-row release-entry" id="rel-ide-2.10.0" data-release-time="1796342400000">
      <a class="rn-version-tag">v2.10.0</a>
      <h3 class="rn-headline">IDE release</h3>
      <div class="rn-summary"><p>IDE summary.</p></div>
      <ul class="rn-list"><li class="rn-item">IDE item.</li></ul>
    </article>
  `;

  test("extracts App and IDE entries and skips CLI panel", () => {
    const entries = parseAntigravityChangelog(html);
    expect(entries).toEqual([
      {
        panel: "Antigravity App",
        date: "2026-12-08",
        id: "rel-hub-2.39.0",
        version: "v2.39.0",
        headline: "Plugin & hooks update",
        summary: "Adds Agent Plugins 1.1.0 .",
        items: ["First improvement.", "Second fix."],
      },
      {
        panel: "Antigravity IDE",
        date: "2026-12-04",
        id: "rel-ide-2.10.0",
        version: "v2.10.0",
        headline: "IDE release",
        summary: "IDE summary.",
        items: ["IDE item."],
      },
    ]);
  });

  test("returns null when a tracked panel is missing so markup drift is reported incomplete", () => {
    const entries = parseAntigravityChangelog(html);
    expect(filterAntigravityChangelogEntries(entries, "2026-12-08")).toEqual([]);
    expect(filterAntigravityChangelogEntries(entries.slice(0, 1), "2026-12-08")).toBeNull();
    expect(filterAntigravityChangelogEntries([], "2026-12-08")).toBeNull();
  });
});
