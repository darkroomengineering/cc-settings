#!/usr/bin/env bun
// Upstream-sync scanner (dry-run detector). Two different kinds of check,
// only one of which touches anything external:
//   (a) LIVE — the scanner's only network calls:
//       - npm's latest @anthropic-ai/claude-code and @openai/codex versions,
//         diffed against claudeCodeVersion and codexVersion in the manifests.
//       - The Codex app and IDE extension changelog RSS feed (no npm
//         package): entries dated after appChangelogLastScan count as drift.
//         `--codex-app-entries` prints them verbatim for /cc sync to triage.
//       - GitHub, for every outside project in upstream/sources.json: commits
//         on its default branch after lastReviewed.commit (or from the start
//         of lastReviewed.date when that commit is not in the page) and
//         releases from that date on count as drift. `--sources [owner/name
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

// An outside GitHub project cc-settings installs or calls ("tool") or adapted
// content from ("idea"). `where` lists the repo paths that cite or use it.
export const Source = z.looseObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  kind: z.enum(["tool", "idea"]),
  took: z.string().min(1),
  where: z.array(z.string().min(1)).min(1),
  lastReviewed: z.object({
    date: z.iso.date(),
    commit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional(),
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
});

export interface SourceCommit {
  date: string; // YYYY-MM-DD
  sha: string;
  subject: string;
}

export interface SourceRelease {
  date: string; // YYYY-MM-DD
  tag: string;
  name: string;
  body: string;
}

export interface SourceDrift {
  commits: SourceCommit[];
  releases: SourceRelease[];
  // A response filled a whole page with new items, so there may be more.
  moreCommits: boolean;
  moreReleases: boolean;
}

// Pure: turns the GitHub commits (newest first, from the start of the review
// day) and releases responses into what changed since the last review. The
// review day counts as new unless the reviewed commit is in the list, so a
// commit pushed later that day is never missed; over-reporting that day is the
// accepted cost. Throws on a response that is not the expected shape; the
// caller reports it as unknown.
export function summarizeSourceDrift(
  lastReviewed: Source["lastReviewed"],
  commitsJson: unknown,
  releasesJson: unknown,
): SourceDrift {
  const since = lastReviewed.date;
  const rawCommits = z.array(GithubCommit).parse(commitsJson);
  const rawReleases = z.array(GithubRelease).parse(releasesJson);
  const reviewedAt = lastReviewed.commit
    ? rawCommits.findIndex((c) => c.sha === lastReviewed.commit)
    : -1;
  const commits = (reviewedAt >= 0 ? rawCommits.slice(0, reviewedAt) : rawCommits)
    .map((c) => ({
      date: (c.commit.committer?.date ?? "").slice(0, 10),
      sha: c.sha,
      subject: c.commit.message.split("\n")[0] ?? "",
    }))
    .filter((c) => c.date >= since);
  // Oldest first; the full ISO timestamp orders releases published the same day.
  const releases = rawReleases
    .flatMap((r) =>
      r.draft || r.published_at === null || r.published_at.slice(0, 10) < since
        ? []
        : [{ ...r, published_at: r.published_at }],
    )
    .sort((a, b) => a.published_at.localeCompare(b.published_at))
    .map((r) => ({
      date: r.published_at.slice(0, 10),
      tag: r.tag_name,
      name: r.name?.trim() || r.tag_name,
      body: r.body?.trim() ?? "",
    }));
  return {
    commits,
    releases,
    moreCommits: rawCommits.length >= SOURCE_PAGE_SIZE && commits.length === rawCommits.length,
    moreReleases: rawReleases.length >= SOURCE_PAGE_SIZE && releases.length === rawReleases.length,
  };
}

export function hasSourceDrift(drift: SourceDrift): boolean {
  return drift.commits.length > 0 || drift.releases.length > 0;
}

function countOf(n: number, more: boolean, noun: string): string {
  return `${n}${more ? "+" : ""} ${noun}${n === 1 && !more ? "" : "s"}`;
}

// One line per changed source. Up to three release tags are listed; past
// that, only the newest, so a monorepo that tags every package stays on one line.
export function formatSourceDrift(source: Source, drift: SourceDrift): string {
  const parts: string[] = [];
  if (drift.commits.length) {
    parts.push(countOf(drift.commits.length, drift.moreCommits, "new commit"));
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
  if (code !== 0) throw new Error(err.trim() || `gh api exited ${code}`);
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
    throw new Error(`HTTP ${res.status}${limited ? ", rate limited" : ""}`);
  }
  return res.json();
}

async function checkSource(source: Source, get: GithubGet): Promise<SourceCheck> {
  const { lastReviewed } = source;
  try {
    const [commits, releases] = await Promise.all([
      get(
        `repos/${source.repo}/commits?since=${lastReviewed.date}T00:00:00Z&per_page=${SOURCE_PAGE_SIZE}`,
      ),
      get(`repos/${source.repo}/releases?per_page=${SOURCE_PAGE_SIZE}`),
    ]);
    return { status: "ok", source, drift: summarizeSourceDrift(lastReviewed, commits, releases) };
  } catch (err) {
    return { status: "unknown", source, reason: errorReason(err) };
  }
}

async function checkSources(sources: Source[]): Promise<SourceCheck[]> {
  const get = (await ghSignedIn()) ? ghApiGet : fetchGet;
  return Promise.all(sources.map((s) => checkSource(s, get)));
}

// Caps that keep the whole `--sources` report readable in one pass; the
// truncation notes name the command that prints the rest.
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
  const older = drift.releases.slice(0, -DETAIL_RELEASE_BODIES);
  if (older.length) {
    lines.push(
      `--- ${countOf(older.length, drift.moreReleases, "older release")}: ${older.map((r) => r.tag).join(", ")}`,
    );
  }
  for (const r of drift.releases.slice(-DETAIL_RELEASE_BODIES)) {
    lines.push(`--- release ${r.tag} (${r.date})${r.name === r.tag ? "" : ` ${r.name}`}`);
    if (r.body.length > DETAIL_BODY_CHARS) {
      lines.push(
        `${r.body.slice(0, DETAIL_BODY_CHARS)}… (truncated; gh release view ${r.tag} -R ${source.repo})`,
      );
    } else if (r.body) {
      lines.push(r.body);
    }
  }
  if (drift.commits.length) {
    lines.push(
      `--- ${countOf(drift.commits.length, drift.moreCommits, "commit")} on the default branch since ${date}, newest first`,
      ...drift.commits
        .slice(0, DETAIL_COMMITS)
        .map((c) => `  ${c.date} ${c.sha.slice(0, 7)} ${c.subject}`),
    );
    const rest = drift.commits.length - DETAIL_COMMITS;
    if (rest > 0) lines.push(`  (${rest}${drift.moreCommits ? "+" : ""} more)`);
  }
  return lines;
}

function printSourceDetails(checks: SourceCheck[]): void {
  let printed = 0;
  for (const check of checks) {
    if (check.status === "unknown") {
      console.log(`=== ${check.source.repo} <unknown — ${check.reason}>\n`);
      printed++;
    } else if (hasSourceDrift(check.drift)) {
      console.log(`${formatSourceDetails(check.source, check.drift).join("\n")}\n`);
      printed++;
    }
  }
  if (printed === 0) console.log("no outside source changed since its last review.");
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
  const sources = await loadSources();
  const [liveVersion, liveCodexVersion, codexAppEntries, sourceChecks] = await Promise.all([
    fetchLatestNpmVersion("@anthropic-ai/claude-code"),
    fetchLatestNpmVersion("@openai/codex"),
    fetchCodexAppEntries(codexManifest.appChangelogLastScan),
    checkSources(sources),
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
  const unknownSources = sourceChecks.filter((c) => c.status === "unknown").length;
  console.log(
    `  outside sources (upstream/sources.json): ${sources.length} tracked, ${changedSources.length} changed since their last review${unknownSources ? `, ${unknownSources} unknown` : ""}`,
  );
  for (const c of sourceChecks) {
    if (c.status === "unknown") console.log(`    ${c.source.repo}: <unknown — ${c.reason}>`);
  }
  console.log(
    "  reference-only (not diffed — no local schema source of truth; see manifest notes): knownEnvVars, knownBuiltinTools, codex knownConfigSurfaces",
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

  if (findings.length === 0) {
    console.log("\nno drift detected.");
    return;
  }

  console.log("\ndrift detected:");
  for (const line of findings) console.log(line);
  console.log("\nrun `/cc sync` to triage the changelogs and land the bumps.");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
