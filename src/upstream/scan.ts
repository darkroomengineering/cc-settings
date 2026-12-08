#!/usr/bin/env bun
// Upstream-sync scanner (dry-run detector). Two different kinds of check,
// only one of which touches anything external:
//   (a) LIVE — the scanner's only network calls:
//       - npm's latest @anthropic-ai/claude-code and @openai/codex versions,
//         diffed against claudeCodeVersion and codexVersion in the manifests.
//       - The Codex app and IDE extension changelog RSS feed (no npm
//         package): entries dated after appChangelogLastScan count as drift.
//         `--codex-app-entries` prints them verbatim for /cc sync to triage.
//       - Antigravity CLI's latest GitHub release (`google-antigravity/antigravity-cli`)
//         diffed against cliVersion in upstream/antigravity-manifest.json, plus
//         the Antigravity App and Antigravity IDE panels on
//         https://antigravity.google/docs/changelog/ dated after changelogLastScan.
//         `--antigravity-entries` prints them for /cc sync to triage.
//       - GitHub, for every outside project in upstream/sources.json: commits
//         on its default branch after lastReviewed.commit (the compare API;
//         a date query from the start of lastReviewed.date when there is no
//         commit or GitHub no longer has it) and releases from that date on
//         count as drift. `--sources [owner/name
//         ...]` prints capped release notes and commit subjects for /cc sync
//         to triage. It uses `gh api`
//         when gh is installed and signed in, else unauthenticated fetch
//         (GITHUB_TOKEN as a bearer token when set). A source GitHub cannot
//         answer for prints `<unknown — reason>` and never fails the scan.
//   (b) LOCAL-ONLY — diffs upstream/claude-code-manifest.json against the
//       zod schemas' enumerated values (src/schemas/*.ts). Both files are
//       hand-maintained by cc-settings authors (updated via `/cc sync` after
//       a human reads the Claude Code changelog), so this only catches
//       disagreement BETWEEN those two local files — it is not checked
//       against any live Anthropic source of truth. A field Anthropic has
//       shipped but nobody has yet transcribed into either file is invisible
//       to this scanner regardless of how long it's been out.
//
// The scanner never writes. The actual sync — changelog triage
// (ADOPT/DEDUPE/SKIP), schema + doc edits, and the manifest, sources and
// CHANGELOG bumps — is the human-reviewed `/cc sync` skill, run on demand. No
// scheduled job bumps the manifests: a version number alone says nothing about
// what changed, so a person reads the changelogs first.
//
// Every manifest list that has a local schema source of truth is diffed below
// as the local-only check (b). Two lists (knownEnvVars, knownBuiltinTools)
// have no local schema to diff against — see the "reference-only" log line
// and the manifest's `notes` for why — and are updated by hand via `/cc sync`
// instead.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { AgentIsolation, AgentMemory } from "../schemas/agent.ts";
import {
  AgentHook,
  CommandHook,
  HookEvent,
  HttpHook,
  McpToolHook,
  PromptHook,
} from "../schemas/hooks.ts";
import { McpHttpServer, McpSseServer, McpStdioServer } from "../schemas/mcp.ts";
import { PermissionMode } from "../schemas/permissions.ts";
import { Settings } from "../schemas/settings.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const MANIFEST = resolve(ROOT, "upstream", "claude-code-manifest.json");
const CODEX_MANIFEST = resolve(ROOT, "upstream", "codex-manifest.json");
const CODEX_APP_FEED = "https://learn.chatgpt.com/codex/changelog/rss.xml";
const ANTIGRAVITY_MANIFEST = resolve(ROOT, "upstream", "antigravity-manifest.json");
const ANTIGRAVITY_CLI_REPO = "google-antigravity/antigravity-cli";
const ANTIGRAVITY_CHANGELOG_URL = "https://antigravity.google/docs/changelog/";
const SOURCES = resolve(ROOT, "upstream", "sources.json");
const GITHUB_API = "https://api.github.com";
const GITHUB_TIMEOUT_MS = 15_000;
export const SOURCE_PAGE_SIZE = 100;

const Manifest = z.looseObject({
  lastScan: z.string(),
  claudeCodeVersion: z.string(),
  knownSettingsKeys: z.array(z.string()),
  knownHookEvents: z.array(z.string()),
  knownHookTypes: z.array(z.string()),
  knownEnvVars: z.array(z.string()),
  knownBuiltinTools: z.array(z.string()),
  knownPermissionModes: z.array(z.string()),
  knownMcpTransports: z.array(z.string()),
  knownAgentIsolation: z.array(z.string()),
  knownAgentMemory: z.array(z.string()),
});

type Manifest = z.infer<typeof Manifest>;

// Codex has no local schema source of truth (config.toml, agents/*.toml and
// .rules files are written by the installer, not validated by zod), so the
// Codex manifest carries only a version to diff plus reference lists.
const CodexManifest = z.looseObject({
  lastScan: z.string(),
  codexVersion: z.string(),
  appChangelogLastScan: z.iso.date(),
  knownConfigSurfaces: z.array(z.string()),
});

type CodexManifest = z.infer<typeof CodexManifest>;

export const AntigravityManifest = z.looseObject({
  lastScan: z.string(),
  cliVersion: z.string(),
  changelogLastScan: z.iso.date(),
  knownConfigSurfaces: z.array(z.string()),
});

export type AntigravityManifest = z.infer<typeof AntigravityManifest>;

const SHA_RE = /^[0-9a-f]{40}$/;

// An outside GitHub project cc-settings installs or calls ("tool") or adapted
// content from ("idea"). `where` lists the repo paths that cite or use it.
export const Source = z.looseObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  kind: z.enum(["tool", "idea"]),
  took: z.string().min(1),
  where: z.array(z.string().min(1)).min(1),
  lastReviewed: z.object({
    date: z.iso.date(),
    commit: z.string().regex(SHA_RE).optional(),
    // published_at of the newest release reviewed; later releases count as new.
    releasedAt: z.iso.datetime({ offset: true }).optional(),
  }),
});

export type Source = z.infer<typeof Source>;

export const SourcesFile = z.looseObject({ sources: z.array(Source) });

async function loadManifest(): Promise<Manifest> {
  const raw = JSON.parse(await readFile(MANIFEST, "utf8"));
  return Manifest.parse(raw);
}

async function loadCodexManifest(): Promise<CodexManifest> {
  const raw = JSON.parse(await readFile(CODEX_MANIFEST, "utf8"));
  return CodexManifest.parse(raw);
}

async function loadAntigravityManifest(): Promise<AntigravityManifest> {
  const raw = JSON.parse(await readFile(ANTIGRAVITY_MANIFEST, "utf8"));
  return AntigravityManifest.parse(raw);
}

async function loadSources(): Promise<Source[]> {
  const raw = JSON.parse(await readFile(SOURCES, "utf8"));
  return SourcesFile.parse(raw).sources;
}

// Enumerate the top-level keys from the Settings schema. zod 4 exposes the
// object shape at runtime via `.shape` on ZodObject — no cast needed.
function settingsKeysFromSchema(): string[] {
  return Object.keys(Settings.shape).sort();
}

function hookEventsFromSchema(): string[] {
  return [...HookEvent.options].sort();
}

// Hook is a discriminated union on `type`; each member is a plain ZodObject
// with a required `type: z.literal(...)` field. `.value` is zod 4's public
// (if `@legacy`-flagged) single-value accessor on ZodLiteral.
function hookTypesFromSchema(): string[] {
  return [
    CommandHook.shape.type.value,
    HttpHook.shape.type.value,
    PromptHook.shape.type.value,
    AgentHook.shape.type.value,
    McpToolHook.shape.type.value,
  ].sort();
}

function permissionModesFromSchema(): string[] {
  return [...PermissionMode.options].sort();
}

// McpStdioServer's `type` is optional (bare stdio entries omit it), so its
// shape is `ZodOptional<ZodLiteral<"stdio">>` — unwrap before reading `.value`.
// McpHttpServer/McpSseServer's `type` is required.
function mcpTransportsFromSchema(): string[] {
  return [
    McpStdioServer.shape.type.unwrap().value,
    McpHttpServer.shape.type.value,
    McpSseServer.shape.type.value,
  ].sort();
}

function agentIsolationFromSchema(): string[] {
  return [...AgentIsolation.options].sort();
}

function agentMemoryFromSchema(): string[] {
  return [...AgentMemory.options].sort();
}

interface CodexAppEntry {
  date: string; // YYYY-MM-DD
  id: string; // guid fragment, e.g. codex-2026-10-07-mobile
  title: string;
  body: string;
}

function decodeXml(text: string): string {
  return text
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseCodexAppFeed(xml: string): CodexAppEntry[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].flatMap(([, item = ""]) => {
    const tag = (name: string) =>
      item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "";
    const published = new Date(tag("pubDate"));
    if (Number.isNaN(published.getTime())) return [];
    return [
      {
        date: published.toISOString().slice(0, 10),
        id: tag("guid").split("#").pop() ?? "",
        title: decodeXml(tag("title")),
        body: decodeXml(tag("content:encoded")),
      },
    ];
  });
}

// Entries after the last triage date, minus the ChatGPT iOS releases
// (guid ends in -mobile), which touch no surface a Codex install writes.
async function fetchCodexAppEntries(since: string): Promise<CodexAppEntry[] | null> {
  try {
    const res = await fetch(CODEX_APP_FEED, { headers: { accept: "application/rss+xml" } });
    if (!res.ok) return null;
    return parseCodexAppFeed(await res.text())
      .filter((e) => e.date > since && !e.id.endsWith("-mobile"))
      .sort((a, b) => a.date.localeCompare(b.date));
  } catch {
    return null;
  }
}

export interface AntigravityChangelogEntry {
  panel: "Antigravity App" | "Antigravity IDE";
  date: string; // YYYY-MM-DD
  id: string;
  version: string;
  headline: string;
  summary: string;
  items: string[];
}

const ANTIGRAVITY_TRACKED_PANELS = new Set<AntigravityChangelogEntry["panel"]>([
  "Antigravity App",
  "Antigravity IDE",
]);

function stripHtml(text: string): string {
  return decodeXml(text.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'"))
    .replace(/\s+/g, " ")
    .trim();
}

export function parseAntigravityChangelog(html: string): AntigravityChangelogEntry[] {
  const parts = html.split(/<h2 class="rn-panel-heading">([^<]+)<\/h2>/);
  const entries: AntigravityChangelogEntry[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const panel = parts[i]?.trim() ?? "";
    if (!ANTIGRAVITY_TRACKED_PANELS.has(panel as AntigravityChangelogEntry["panel"])) continue;
    const body = parts[i + 1] ?? "";
    for (const [, attrs = "", article = ""] of body.matchAll(
      /<article([^>]*)>([\s\S]*?)<\/article>/g,
    )) {
      const id = attrs.match(/\bid="([^"]+)"/)?.[1] ?? "";
      const timeStr = attrs.match(/\bdata-release-time="(\d+)"/)?.[1];
      if (!timeStr) continue;
      const published = new Date(Number(timeStr));
      if (Number.isNaN(published.getTime())) continue;
      const version =
        stripHtml(article.match(/class="rn-version-tag"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? "") ||
        id.replace(/^rel-(?:hub|ide)-/, "");
      const headline = stripHtml(
        article.match(/<h3 class="rn-headline[^"]*">([\s\S]*?)<\/h3>/)?.[1] ?? "",
      );
      if (!headline) continue;
      const summary = stripHtml(
        article.match(/<div class="rn-summary">([\s\S]*?)<\/div>/)?.[1] ?? "",
      );
      const items = [...article.matchAll(/<li class="rn-item">([\s\S]*?)<\/li>/g)]
        .map(([, item = ""]) => stripHtml(item))
        .filter(Boolean);
      entries.push({
        panel: panel as AntigravityChangelogEntry["panel"],
        date: published.toISOString().slice(0, 10),
        id,
        version,
        headline,
        summary,
        items,
      });
    }
  }
  return entries;
}

export function filterAntigravityChangelogEntries(
  entries: AntigravityChangelogEntry[],
  since: string,
): AntigravityChangelogEntry[] | null {
  const seenPanels = new Set(entries.map((e) => e.panel));
  for (const panel of ANTIGRAVITY_TRACKED_PANELS) {
    if (!seenPanels.has(panel)) return null;
  }
  return entries
    .filter((e) => e.date > since)
    .sort((a, b) => a.date.localeCompare(b.date) || a.panel.localeCompare(b.panel));
}

async function fetchAntigravityChangelogEntries(
  since: string,
): Promise<AntigravityChangelogEntry[] | null> {
  try {
    const res = await fetch(ANTIGRAVITY_CHANGELOG_URL, {
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return filterAntigravityChangelogEntries(parseAntigravityChangelog(await res.text()), since);
  } catch {
    return null;
  }
}

async function fetchLatestAntigravityCliVersion(get: GithubGet): Promise<string | null> {
  try {
    const raw = await get(`repos/${ANTIGRAVITY_CLI_REPO}/releases/latest`);
    const parsed = z.looseObject({ tag_name: z.string() }).safeParse(raw);
    if (!parsed.success) return null;
    return parsed.data.tag_name.replace(/^v/, "");
  } catch {
    return null;
  }
}

async function fetchLatestNpmVersion(pkg: string): Promise<string | null> {
  // Try `bun pm view` first (works offline in CI cache, no fetch dep).
  try {
    const proc = Bun.spawn(["bun", "pm", "view", pkg, "version"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    if ((await proc.exited) === 0 && /^\d+\.\d+\.\d+/.test(out)) return out;
  } catch {
    // fall through to fetch
  }
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg}/latest`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const parsed = z.object({ version: z.string() }).safeParse(await res.json());
    return parsed.success ? parsed.data.version : null;
  } catch {
    return null;
  }
}

const GithubCommit = z.looseObject({
  sha: z.string(),
  commit: z.looseObject({
    message: z.string(),
    committer: z.looseObject({ date: z.string() }).nullable(),
  }),
});

const GithubRelease = z.looseObject({
  tag_name: z.string(),
  name: z.string().nullable(),
  body: z.string().nullable(),
  draft: z.boolean(),
  published_at: z.string().nullable(),
  html_url: z.string().nullable().optional(),
});

export interface SourceCommit {
  date: string; // YYYY-MM-DD
  sha: string;
  subject: string;
}

export interface SourceRelease {
  publishedAt: string; // ISO timestamp, the value for lastReviewed.releasedAt
  date: string; // YYYY-MM-DD
  tag: string;
  name: string;
  body: string;
  // The release page, or null when GitHub's html_url is not a plain URL on
  // this repo's releases path.
  url: string | null;
}

// The tag in a release URL is chosen upstream, so a URL is printed only when it
// is on this repo's releases path and holds no character a shell or terminal
// treats specially; GitHub percent-encodes the rest.
export function safeReleaseUrl(repo: string, url: string | null | undefined): string | null {
  if (!url) return null;
  const prefix = `https://github.com/${repo}/releases/`.toLowerCase();
  if (!url.toLowerCase().startsWith(prefix)) return null;
  return /^[A-Za-z0-9._~%/:@+-]+$/.test(url) ? url : null;
}

const GithubCompare = z.looseObject({
  status: z.enum(["ahead", "behind", "diverged", "identical"]),
  ahead_by: z.number(),
  commits: z.array(GithubCommit),
  merge_base_commit: z.looseObject({ sha: z.string() }),
});

export interface CommitDrift {
  // Newest first; at most one page.
  commits: SourceCommit[];
  commitCount: number;
  // commitCount is a lower bound: the date query filled a whole page.
  moreCommits: boolean;
  // Default-branch head the scan saw, when the responses name it.
  head: string | null;
  // Set when the reviewed commit is no longer on the default branch.
  rewritten: string | null;
}

export interface ReleaseDrift {
  releases: SourceRelease[];
  // The releases response filled a whole page with new items, so there may be more.
  moreReleases: boolean;
}

export type SourceDrift = CommitDrift & ReleaseDrift;

function toSourceCommit(c: z.infer<typeof GithubCommit>): SourceCommit {
  return {
    date: (c.commit.committer?.date ?? "").slice(0, 10),
    sha: c.sha,
    subject: c.commit.message.split("\n")[0] ?? "",
  };
}

// Pure: the compare response for `<lastReviewed.commit>...HEAD` lists the
// oldest page of new commits, so `newestJson` (the default branch's newest
// commits) supplies the head and the subjects to show when the range is
// longer than that page. A `behind` or `diverged` status means upstream
// rewrote history past the reviewed commit. Throws on an unexpected shape.
export function commitDriftFromCompare(compareJson: unknown, newestJson?: unknown): CommitDrift {
  const compare = GithubCompare.parse(compareJson);
  const newest =
    newestJson === undefined
      ? [...compare.commits].reverse()
      : z.array(GithubCommit).parse(newestJson);
  const commits = newest.slice(0, compare.ahead_by).map(toSourceCommit);
  const rewritten =
    compare.status === "behind" || compare.status === "diverged"
      ? `history rewritten upstream (compare status ${compare.status}): the reviewed commit is not on the default branch`
      : null;
  return {
    commits,
    commitCount: compare.ahead_by,
    moreCommits: false,
    head: newest[0]?.sha ?? compare.merge_base_commit.sha,
    rewritten,
  };
}

// Pure: fallback for a source with no reviewed commit, or one whose commit
// GitHub no longer knows. The list is the default branch from the start of
// the review day, newest first. The review day counts as new unless the
// reviewed commit is in the list, so a commit pushed later that day is never
// missed; over-reporting that day is the accepted cost.
export function commitDriftFromList(
  lastReviewed: Source["lastReviewed"],
  listJson: unknown,
): CommitDrift {
  const raw = z.array(GithubCommit).parse(listJson);
  const reviewedAt = lastReviewed.commit ? raw.findIndex((c) => c.sha === lastReviewed.commit) : -1;
  const commits = (reviewedAt >= 0 ? raw.slice(0, reviewedAt) : raw)
    .map(toSourceCommit)
    .filter((c) => c.date >= lastReviewed.date);
  return {
    commits,
    commitCount: commits.length,
    moreCommits: raw.length >= SOURCE_PAGE_SIZE && commits.length === raw.length,
    head: raw[0]?.sha ?? null,
    rewritten: null,
  };
}

// Pure: releases published since the last review, oldest first. Throws on an
// unexpected shape.
export function releaseDrift(
  repo: string,
  lastReviewed: Source["lastReviewed"],
  releasesJson: unknown,
): ReleaseDrift {
  const rawReleases = z.array(GithubRelease).parse(releasesJson);
  // After the newest reviewed release when it is recorded; otherwise from the
  // start of the review day, so a release that day shows again.
  const reviewedRelease = lastReviewed.releasedAt ? Date.parse(lastReviewed.releasedAt) : null;
  const isNew = (publishedAt: string) =>
    reviewedRelease === null
      ? publishedAt.slice(0, 10) >= lastReviewed.date
      : Date.parse(publishedAt) > reviewedRelease;
  // Oldest first; the full ISO timestamp orders releases published the same day.
  const releases = rawReleases
    .flatMap((r) =>
      r.draft || r.published_at === null || !isNew(r.published_at)
        ? []
        : [{ ...r, published_at: r.published_at }],
    )
    .sort((a, b) => a.published_at.localeCompare(b.published_at))
    .map((r) => ({
      publishedAt: r.published_at,
      date: r.published_at.slice(0, 10),
      tag: r.tag_name,
      name: r.name?.trim() || r.tag_name,
      body: r.body?.trim() ?? "",
      url: safeReleaseUrl(repo, r.html_url),
    }));
  return {
    releases,
    moreReleases: rawReleases.length >= SOURCE_PAGE_SIZE && releases.length === rawReleases.length,
  };
}

export function hasSourceDrift(drift: SourceDrift): boolean {
  return drift.commitCount > 0 || drift.releases.length > 0 || drift.rewritten !== null;
}

function countOf(n: number, more: boolean, noun: string): string {
  return `${n}${more ? "+" : ""} ${noun}${n === 1 && !more ? "" : "s"}`;
}

// One line per changed source. Up to three release tags are listed; past
// that, only the newest, so a monorepo that tags every package stays on one line.
export function formatSourceDrift(source: Source, drift: SourceDrift): string {
  const parts: string[] = [];
  if (drift.rewritten) parts.push("history rewritten");
  if (drift.commitCount) {
    parts.push(countOf(drift.commitCount, drift.moreCommits, "new commit"));
  }
  const tags = drift.releases.map((r) => r.tag);
  if (tags.length > 3 || drift.moreReleases) {
    parts.push(
      `${countOf(tags.length, drift.moreReleases, "release")} (newest ${tags.at(-1) ?? "?"})`,
    );
  } else if (tags.length) {
    parts.push(`${tags.length === 1 ? "release" : "releases"} ${tags.join(", ")}`);
  }
  return `${source.repo}: ${parts.join(", ")} since ${source.lastReviewed.date}`;
}

type SourceCheck =
  | { status: "ok"; source: Source; drift: SourceDrift }
  | { status: "unknown"; source: Source; reason: string };

type GithubGet = (path: string) => Promise<unknown>;

class GithubError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

function errorReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.split("\n")[0]?.trim() || "request failed";
}

async function ghSignedIn(): Promise<boolean> {
  if (!Bun.which("gh")) return false;
  try {
    const proc = Bun.spawn(["gh", "auth", "status"], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: GITHUB_TIMEOUT_MS,
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

async function ghApiGet(path: string): Promise<unknown> {
  const proc = Bun.spawn(["gh", "api", path], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: GITHUB_TIMEOUT_MS,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    const status = err.match(/HTTP (\d{3})/)?.[1];
    throw new GithubError(err.trim() || `gh api exited ${code}`, status ? Number(status) : null);
  }
  return JSON.parse(out);
}

async function fetchGet(path: string): Promise<unknown> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "cc-settings-upstream-scan",
  };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${GITHUB_API}/${path}`, {
    headers,
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!res.ok) {
    const limited = res.headers.get("x-ratelimit-remaining") === "0";
    throw new GithubError(`HTTP ${res.status}${limited ? ", rate limited" : ""}`, res.status);
  }
  return res.json();
}

// The compare API counts every commit since the reviewed one, including a
// fast-forward to commits dated before the review, which a date query misses.
// A 404 means GitHub no longer has that commit (force-pushed history), so the
// date query is the fallback.
async function fetchCommitDrift(source: Source, get: GithubGet): Promise<CommitDrift> {
  const { repo, lastReviewed } = source;
  const newestPath = `repos/${repo}/commits?per_page=${SOURCE_PAGE_SIZE}`;
  if (lastReviewed.commit) {
    try {
      const compare = await get(
        `repos/${repo}/compare/${lastReviewed.commit}...HEAD?per_page=${SOURCE_PAGE_SIZE}`,
      );
      const { commits, ahead_by } = GithubCompare.parse(compare);
      const newest = commits.length < ahead_by ? await get(newestPath) : undefined;
      return commitDriftFromCompare(compare, newest);
    } catch (err) {
      if (!(err instanceof GithubError && err.status === 404)) throw err;
    }
  }
  return commitDriftFromList(
    lastReviewed,
    await get(`${newestPath}&since=${lastReviewed.date}T00:00:00Z`),
  );
}

async function checkSource(source: Source, get: GithubGet): Promise<SourceCheck> {
  try {
    const [commits, releases] = await Promise.all([
      fetchCommitDrift(source, get),
      get(`repos/${source.repo}/releases?per_page=${SOURCE_PAGE_SIZE}`),
    ]);
    return {
      status: "ok",
      source,
      drift: { ...commits, ...releaseDrift(source.repo, source.lastReviewed, releases) },
    };
  } catch (err) {
    return { status: "unknown", source, reason: errorReason(err) };
  }
}

async function checkSources(sources: Source[], get?: GithubGet): Promise<SourceCheck[]> {
  const api = get ?? ((await ghSignedIn()) ? ghApiGet : fetchGet);
  return Promise.all(sources.map((s) => checkSource(s, api)));
}

// Caps that keep the whole `--sources` report readable in one pass; the
// truncation notes link to the rest.
export const DETAIL_RELEASE_BODIES = 5;
export const DETAIL_BODY_CHARS = 1500;
export const DETAIL_COMMITS = 30;

export function formatSourceDetails(source: Source, drift: SourceDrift): string[] {
  const { date, commit } = source.lastReviewed;
  const lines = [
    `=== ${source.repo} (${source.kind}, last reviewed ${date}${commit ? ` at ${commit.slice(0, 7)}` : ""})`,
    `took: ${source.took}`,
    `where: ${source.where.join(", ")}`,
  ];
  // The checkpoint /cc sync records: the head this scan saw, not whatever the
  // branch points at when the entry is written, so nothing lands unseen.
  const head = drift.head && SHA_RE.test(drift.head) ? drift.head : null;
  lines.push(`head: ${head ?? "unknown"}`);
  const newestRelease = drift.releases.at(-1);
  if (newestRelease) lines.push(`releasedAt: ${newestRelease.publishedAt}`);
  const older = drift.releases.slice(0, -DETAIL_RELEASE_BODIES);
  if (older.length) {
    lines.push(
      `--- ${countOf(older.length, drift.moreReleases, "older release")}: ${older.map((r) => r.tag).join(", ")}`,
    );
  }
  if (older.length || drift.moreReleases) {
    lines.push(`all releases: https://github.com/${source.repo}/releases`);
  }
  for (const r of drift.releases.slice(-DETAIL_RELEASE_BODIES)) {
    lines.push(`--- release ${r.tag} (${r.date})${r.name === r.tag ? "" : ` ${r.name}`}`);
    if (r.body.length > DETAIL_BODY_CHARS) {
      lines.push(
        `${r.body.slice(0, DETAIL_BODY_CHARS)}… (truncated${r.url ? `; full notes: ${r.url}` : ""})`,
      );
    } else if (r.body) {
      lines.push(r.body);
    }
  }
  if (drift.rewritten) lines.push(`--- ${drift.rewritten}`);
  if (drift.commitCount) {
    const shown = drift.commits.slice(0, DETAIL_COMMITS);
    lines.push(
      `--- ${countOf(drift.commitCount, drift.moreCommits, "commit")} on the default branch since the last review, newest first`,
      ...shown.map((c) => `  ${c.date} ${c.sha.slice(0, 7)} ${c.subject}`),
    );
    const rest = drift.commitCount - shown.length;
    if (rest > 0 || drift.moreCommits) {
      lines.push(
        `  (${Math.max(rest, 0)}${drift.moreCommits ? "+" : ""} more) full range: ${
          commit && head
            ? `https://github.com/${source.repo}/compare/${commit}...${head}`
            : `https://github.com/${source.repo}/commits`
        }`,
      );
    }
  }
  return lines;
}

function printSourceDetails(checks: SourceCheck[]): void {
  const unknown: string[] = [];
  let changed = 0;
  for (const check of checks) {
    if (check.status === "unknown") {
      console.log(`=== ${check.source.repo} <unknown — ${check.reason}>\n`);
      unknown.push(check.source.repo);
    } else if (hasSourceDrift(check.drift)) {
      console.log(`${formatSourceDetails(check.source, check.drift).join("\n")}\n`);
      changed++;
    }
  }
  if (unknown.length) {
    console.log(
      `incomplete: ${unknown.length} source${unknown.length === 1 ? "" : "s"} unreachable (${unknown.join(", ")}).`,
    );
  } else if (changed === 0) {
    console.log("no outside source changed since its last review.");
  }
}

function diffSets(label: string, manifest: string[], live: string[]): string[] {
  const ms = new Set(manifest);
  const ls = new Set(live);
  const missing = live.filter((k) => !ms.has(k));
  const extra = manifest.filter((k) => !ls.has(k));
  const out: string[] = [];
  if (missing.length) out.push(`  ${label}: in schema but NOT in manifest → ${missing.join(", ")}`);
  if (extra.length) out.push(`  ${label}: in manifest but NOT in schema → ${extra.join(", ")}`);
  return out;
}

async function main() {
  if (process.argv.includes("--codex-app-entries")) {
    const { appChangelogLastScan } = await loadCodexManifest();
    const entries = await fetchCodexAppEntries(appChangelogLastScan);
    if (entries === null) throw new Error(`could not read ${CODEX_APP_FEED}`);
    if (entries.length === 0) console.log(`no Codex app entries after ${appChangelogLastScan}.`);
    for (const e of entries) console.log(`=== ${e.date} ${e.id}\n${e.body.trim()}\n`);
    return;
  }
  if (process.argv.includes("--antigravity-entries")) {
    const { changelogLastScan } = await loadAntigravityManifest();
    const entries = await fetchAntigravityChangelogEntries(changelogLastScan);
    if (entries === null) throw new Error(`could not read ${ANTIGRAVITY_CHANGELOG_URL}`);
    if (entries.length === 0) {
      console.log(`no Antigravity app/IDE entries after ${changelogLastScan}.`);
    }
    for (const e of entries) {
      console.log(`=== ${e.date} [${e.panel}] ${e.version} — ${e.headline}`);
      if (e.summary) console.log(e.summary);
      for (const item of e.items) console.log(`- ${item}`);
      console.log("");
    }
    return;
  }
  const sourcesFlag = process.argv.indexOf("--sources");
  if (sourcesFlag !== -1) {
    // `--sources` alone covers every source; `--sources owner/name ...` only those.
    const repos = process.argv.slice(sourcesFlag + 1).filter((a) => !a.startsWith("--"));
    const all = await loadSources();
    const wanted = new Set(repos.map((r) => r.toLowerCase()));
    const tracked = new Set(all.map((s) => s.repo.toLowerCase()));
    for (const r of repos) {
      if (!tracked.has(r.toLowerCase())) console.log(`${r} is not in upstream/sources.json.\n`);
    }
    const picked = wanted.size ? all.filter((s) => wanted.has(s.repo.toLowerCase())) : all;
    printSourceDetails(await checkSources(picked));
    return;
  }
  const manifest = await loadManifest();
  const liveSettingsKeys = settingsKeysFromSchema();
  const liveHookEvents = hookEventsFromSchema();
  const liveHookTypes = hookTypesFromSchema();
  const livePermissionModes = permissionModesFromSchema();
  const liveMcpTransports = mcpTransportsFromSchema();
  const liveAgentIsolation = agentIsolationFromSchema();
  const liveAgentMemory = agentMemoryFromSchema();
  const codexManifest = await loadCodexManifest();
  const antigravityManifest = await loadAntigravityManifest();
  const sources = await loadSources();
  const githubGet = (await ghSignedIn()) ? ghApiGet : fetchGet;
  const [
    liveVersion,
    liveCodexVersion,
    codexAppEntries,
    liveAntigravityCliVersion,
    antigravityEntries,
    sourceChecks,
  ] = await Promise.all([
    fetchLatestNpmVersion("@anthropic-ai/claude-code"),
    fetchLatestNpmVersion("@openai/codex"),
    fetchCodexAppEntries(codexManifest.appChangelogLastScan),
    fetchLatestAntigravityCliVersion(githubGet),
    fetchAntigravityChangelogEntries(antigravityManifest.changelogLastScan),
    checkSources(sources, githubGet),
  ]);
  const changedSources = sourceChecks.flatMap((c) =>
    c.status === "ok" && hasSourceDrift(c.drift) ? [formatSourceDrift(c.source, c.drift)] : [],
  );

  console.log("cc-settings upstream scan");
  console.log("  claude-code");
  console.log(`    manifest version: ${manifest.claudeCodeVersion} (scanned ${manifest.lastScan})`);
  console.log(`    live version:     ${liveVersion ?? "<unknown — network offline>"}`);
  console.log("  codex");
  console.log(
    `    manifest version: ${codexManifest.codexVersion} (scanned ${codexManifest.lastScan})`,
  );
  console.log(`    live version:     ${liveCodexVersion ?? "<unknown — network offline>"}`);
  console.log(
    `    app/IDE changelog: triaged through ${codexManifest.appChangelogLastScan}, ${codexAppEntries === null ? "<unknown — feed unreachable>" : `${codexAppEntries.length} newer entries`}`,
  );
  console.log("  antigravity");
  console.log(
    `    manifest version: ${antigravityManifest.cliVersion} (scanned ${antigravityManifest.lastScan})`,
  );
  console.log(
    `    live version:     ${liveAntigravityCliVersion ?? "<unknown — GitHub unreachable>"}`,
  );
  console.log(
    `    app/IDE changelog: triaged through ${antigravityManifest.changelogLastScan}, ${antigravityEntries === null ? "<unknown — page unreachable>" : `${antigravityEntries.length} newer entries`}`,
  );
  const unknownSources = sourceChecks.filter((c) => c.status === "unknown").length;
  console.log(
    `  outside sources (upstream/sources.json): ${sources.length} tracked, ${changedSources.length} changed since their last review${unknownSources ? `, ${unknownSources} unknown` : ""}`,
  );
  for (const c of sourceChecks) {
    if (c.status === "unknown") console.log(`    ${c.source.repo}: <unknown — ${c.reason}>`);
  }
  console.log(
    "  reference-only (not diffed — no local schema source of truth; see manifest notes): knownEnvVars, knownBuiltinTools, codex knownConfigSurfaces, antigravity knownConfigSurfaces",
  );

  const findings: string[] = [];
  const versionDrift =
    liveVersion !== null && liveVersion !== manifest.claudeCodeVersion ? liveVersion : null;
  if (versionDrift) {
    findings.push(
      `  claude-code version drift: manifest=${manifest.claudeCodeVersion} → live=${versionDrift}`,
    );
  }
  const codexDrift =
    liveCodexVersion !== null && liveCodexVersion !== codexManifest.codexVersion
      ? liveCodexVersion
      : null;
  if (codexDrift) {
    findings.push(
      `  codex version drift: manifest=${codexManifest.codexVersion} → live=${codexDrift}`,
    );
  }
  if (codexAppEntries?.length) {
    findings.push(
      `  codex app changelog: ${codexAppEntries.length} entries after ${codexManifest.appChangelogLastScan} (read them with \`bun src/upstream/scan.ts --codex-app-entries\`)`,
      ...codexAppEntries.map((e) => `    ${e.date} ${e.title}`),
    );
  }
  const antigravityCliDrift =
    liveAntigravityCliVersion !== null &&
    liveAntigravityCliVersion !== antigravityManifest.cliVersion
      ? liveAntigravityCliVersion
      : null;
  if (antigravityCliDrift) {
    findings.push(
      `  antigravity cli version drift: manifest=${antigravityManifest.cliVersion} → live=${antigravityCliDrift}`,
    );
  }
  if (antigravityEntries?.length) {
    findings.push(
      `  antigravity changelog: ${antigravityEntries.length} entries after ${antigravityManifest.changelogLastScan} (read them with \`bun src/upstream/scan.ts --antigravity-entries\`)`,
      ...antigravityEntries.map((e) => `    ${e.date} [${e.panel}] ${e.version} — ${e.headline}`),
    );
  }
  if (changedSources.length) {
    findings.push(
      `  outside sources: ${changedSources.length} changed since their last review (read them with \`bun src/upstream/scan.ts --sources\`)`,
      ...changedSources.map((line) => `    ${line}`),
    );
  }
  findings.push(...diffSets("settings keys", manifest.knownSettingsKeys, liveSettingsKeys));
  findings.push(...diffSets("hook events", manifest.knownHookEvents, liveHookEvents));
  findings.push(...diffSets("hook types", manifest.knownHookTypes, liveHookTypes));
  findings.push(
    ...diffSets("permission modes", manifest.knownPermissionModes, livePermissionModes),
  );
  findings.push(...diffSets("mcp transports", manifest.knownMcpTransports, liveMcpTransports));
  findings.push(...diffSets("agent isolation", manifest.knownAgentIsolation, liveAgentIsolation));
  findings.push(...diffSets("agent memory", manifest.knownAgentMemory, liveAgentMemory));

  const unreachable = [
    ...(liveVersion === null ? ["claude-code npm"] : []),
    ...(liveCodexVersion === null ? ["codex npm"] : []),
    ...(codexAppEntries === null ? ["codex app changelog feed"] : []),
    ...(liveAntigravityCliVersion === null ? ["antigravity cli github"] : []),
    ...(antigravityEntries === null ? ["antigravity changelog page"] : []),
    ...sourceChecks.flatMap((c) => (c.status === "unknown" ? [c.source.repo] : [])),
  ];
  for (const line of scanVerdict(findings, unreachable)) console.log(line);
}

// Pure: the closing lines of the default scan. "no drift detected" needs every
// lookup to have answered; an unreachable one makes the result incomplete.
export function scanVerdict(findings: string[], unreachable: string[]): string[] {
  const incomplete = unreachable.length
    ? [
        `\nincomplete: ${unreachable.length} source${unreachable.length === 1 ? "" : "s"} unreachable (${unreachable.join(", ")}); rerun before treating anything as in sync.`,
      ]
    : [];
  if (findings.length === 0) return incomplete.length ? incomplete : ["\nno drift detected."];
  return [
    "\ndrift detected:",
    ...findings,
    ...incomplete,
    "\nrun `/cc sync` to triage the changelogs and land the bumps.",
  ];
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
