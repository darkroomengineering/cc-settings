// SessionStart awareness for the shared team-knowledge corpus (the read
// counterpart to the /share-learning write path). The corpus was write-only:
// /share-learning posts notes, but nothing surfaced them at the moment an agent
// would use them, so they rarely got consulted. This emits a one-line ping when
// a local clone is configured and non-empty — or from a TTL-cached remote index
// when no local clone is available.
//
// Note hints read local data only. Linear lookups require the current account
// to fetch the private map and stay silent if GitHub is unavailable.
// Priority:
//   1. Explicit repoPath (local clone) — used by tests and $KNOWLEDGE_REPO_PATH.
//   2. TTL cache written by refresh-knowledge-index.ts (no local clone needed).
//   3. No output.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "./git.ts";
import {
  KNOWLEDGE_HOST,
  type KnowledgeIndex,
  type LinearMap,
  NON_NOTE_FILES,
  readKnowledgeIndex,
  readLinearMap,
} from "./knowledge-index.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { CLAUDE_DIR } from "./platform.ts";

const LINEAR_ORG = "darkroomengineering";

const KNOWLEDGE_REPO = process.env.KNOWLEDGE_REPO ?? "darkroomengineering/team-knowledge";

/** Lines to print at session start advertising the shared corpus, or [] when
 *  there's nothing to surface (no clone configured, empty, or unreadable).
 *  `repoPath` defaults to $KNOWLEDGE_REPO_PATH. `readIndex` defaults to the
 *  real TTL-cache reader and exists as a test seam — injecting it isolates the
 *  Branch-B path from the developer machine's real `~/.claude/tmp` cache.
 *  Never throws. */
export async function teamKnowledgeAwareness(
  repoPath: string | undefined = process.env.KNOWLEDGE_REPO_PATH,
  readIndex: () => Promise<KnowledgeIndex | null> = readKnowledgeIndex,
): Promise<string[]> {
  // Branch A: explicit repoPath — use the local clone directly (existing behavior,
  // preserves all current tests). Cache is bypassed in this branch.
  if (repoPath) {
    try {
      const entries = await readdir(repoPath);
      const notes = entries.filter((n) => n.endsWith(".md") && !NON_NOTE_FILES.has(n));
      if (notes.length === 0) return [];
      const label = notes.length === 1 ? "note" : "notes";
      return [
        "",
        `team-knowledge: ${notes.length} shared ${label} at ${repoPath}`,
        `  consult before architecture / convention / gotcha calls — rg "<topic>" "${repoPath}"`,
      ];
    } catch {
      // missing dir, permission error, etc. — stay silent, never disrupt startup.
      return [];
    }
  }

  // Branch B: no local clone — try the TTL cache written by refresh-knowledge-index.ts.
  try {
    const index = await readIndex();
    if (index && index.notes.length > 0) {
      const count = index.notes.length;
      const label = count === 1 ? "note" : "notes";
      return [
        "",
        `team-knowledge: ${count} shared ${label} — matching notes surface before Bash/Edit calls; ` +
          `read one with: gh api repos/${KNOWLEDGE_REPO}/contents/<name>.md --jq .content | base64 -d`,
      ];
    }
  } catch {
    // cache unreadable — fall through silently
  }

  return [];
}

/** `owner/repo` of a GitHub remote URL (https, ssh, scp-like), or null. */
export function githubSlugFrom(originUrl: string): string | null {
  const remote = originUrl.trim();
  const scp = /^(?:[^@/:\s]+@)?([A-Za-z0-9.-]+):([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/?$/.exec(
    remote,
  );
  try {
    if (!scp && !/^(?:https|ssh|git):\/\//i.test(remote)) return null;
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
    if (url.hostname.toLowerCase() !== KNOWLEDGE_HOST.toLowerCase()) return null;
    const path = /^\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)\/?$/.exec(url.pathname);
    return path?.[1]?.replace(/\.git$/i, "") ?? null;
  } catch {
    return null;
  }
}

export interface LinearTarget {
  team: string;
  project?: string;
}

/** The mapping for `slug`: an entry, null for "no Linear here", undefined when unlisted. */
export function lookup(
  slug: string,
  teams: Record<string, LinearTarget | null> | null,
  map: LinearMap | null,
): LinearTarget | null | undefined {
  const key = slug.toLowerCase();
  for (const source of [teams, map]) {
    if (!source) continue;
    const hit = Object.entries(source).find(([k]) => k.toLowerCase() === key);
    if (hit) return hit[1] ? { team: hit[1].team, project: hit[1].project } : null;
  }
  return undefined;
}

export async function readTeamsFile(): Promise<Record<string, LinearTarget | null> | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(CLAUDE_DIR, "linear-teams.json"), "utf8"));
    if (!isPlainObject(raw)) return null;
    const { LinearOverrideSchema } = await import("../schemas/knowledge-index.ts");
    // A malformed override must not erase an unrelated repo's opt-out.
    const entries: [string, LinearTarget | null][] = [];
    for (const [slug, value] of Object.entries(raw)) {
      const parsed = LinearOverrideSchema.safeParse(value);
      if (parsed.success) entries.push([slug, parsed.data]);
    }
    return Object.fromEntries(entries);
  } catch {
    return null;
  }
}

/** The session line for a repo and a Linear map. A mapped repo gets its team
 *  and project; an unmapped repo in the org gets a request to add it; a repo
 *  mapped to null, or outside the org, gets nothing. */
export function linearLines(slug: string, map: LinearMap): string[] {
  const key = slug.toLowerCase();
  const found = Object.entries(map).find(([k]) => k.toLowerCase() === key);
  if (found) {
    const entry = found[1];
    return entry
      ? [`Linear: team ${entry.team}, project "${entry.projectName ?? entry.project}"`]
      : [];
  }
  if (!key.startsWith(`${LINEAR_ORG}/`)) return [];
  return [
    `Linear: ${slug} has no entry in linear-map.json (${KNOWLEDGE_REPO}); ask the user to add its team and project by PR.`,
  ];
}

/** Resolve the GitHub origin before requesting project data. */
export async function linearMapAwareness(
  getOrigin: () => Promise<string> = () => runGit(["remote", "get-url", "origin"]),
  readMap: () => Promise<LinearMap | null> = readLinearMap,
  readTeams = readTeamsFile,
): Promise<string[]> {
  try {
    const slug = githubSlugFrom(await getOrigin());
    if (!slug) return [];
    const local = lookup(slug, await readTeams(), null);
    if (local === null) return [];
    if (local) {
      const project = local.project ? `, project "${local.project}"` : "";
      return [`Linear: team ${local.team}${project}`];
    }
    const map = await readMap();
    return map ? linearLines(slug, map) : [];
  } catch {
    return [];
  }
}
