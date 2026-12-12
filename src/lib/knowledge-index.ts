// TTL-cached index of the shared team-knowledge corpus, parsed from INDEX.md
// in the corpus repo (fetched via `gh api ... contents/INDEX.md`). The cache
// lives in ~/.claude/tmp/knowledge-index.json and is warmed by
// refresh-knowledge-index.ts (spawned detached at SessionStart).
//
// Hooks consume only fresh entries from the configured GitHub host and repo.
// A failed refresh leaves the file untouched and returns no expired data.

import type { KnowledgeIndex, KnowledgeNote, LinearMap } from "../schemas/knowledge-index.ts";
import { readState, writeState } from "./hook-runtime.ts";
import { hasCommand } from "./platform.ts";
import { collectText, settlesWithin } from "./process-tree.ts";

export type { KnowledgeIndex, KnowledgeNote, LinearMap } from "../schemas/knowledge-index.ts";

// Generated/meta files in the corpus that are not knowledge notes. Defined here
// (the lower-level lib) so team-knowledge.ts and lint-knowledge.ts can import it
// without a circular dependency.
export const NON_NOTE_FILES = new Set(["README.md", "INDEX.md", "CONTRIBUTING.md"]);

const KNOWLEDGE_INDEX_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const CACHE_FILE = "knowledge-index.json";
const KNOWLEDGE_REPO = process.env.KNOWLEDGE_REPO ?? "darkroomengineering/team-knowledge";

export const KNOWLEDGE_HOST = process.env.GH_HOST || "github.com";
const SOURCE = `${KNOWLEDGE_HOST}/${KNOWLEDGE_REPO}`.toLowerCase();

async function readCorpusCache(file: string): Promise<unknown> {
  const raw = await readState<unknown>(file, null);
  if (!raw || typeof raw !== "object" || !("source" in raw) || raw.source !== SOURCE) return null;
  return raw;
}

// ── Pure helpers ───────────────────────────────────────────────────────────────

// One INDEX.md line:
//   `- [<kind>: <name>](<name>.md) — <hook> · stack: x · scope: x, y · tags: a, b, c`
// Each ` · <field>: ...` suffix is optional (omitted when the note has no
// value). Suffixes are stripped right to left, and a newer field sits further
// left, so an older parser keeps it as hook text instead of losing a field.
// — is U+2014, · is U+00B7.
const INDEX_LINE = /^-\s*\[([^:\]]+):\s*([^\]]+)\]\([^)]+\)\s*—\s*(.*)$/;

/** Split a trailing ` · <field>: a, b` suffix off `rest`. Returns the list and
 *  the remaining text, or null when the last `·` segment is not that field. */
function takeListSuffix(rest: string, field: string): { list: string[]; rest: string } | null {
  const sep = rest.lastIndexOf("·");
  if (sep === -1) return null;
  const match = new RegExp(`^${field}:\\s*(.+)$`).exec(rest.slice(sep + 1).trim());
  if (!match) return null;
  const list = (match[1] ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  return { list, rest: rest.slice(0, sep).trim() };
}

/** Parse the team-knowledge corpus's INDEX.md into structured notes. Tolerates
 *  lines without the trailing stack, scope and tags suffixes (tags = [], no
 *  scope, no stack)
 *  and skips lines that don't match the documented format (headers, blank
 *  lines, etc). */
export function parseIndexMarkdown(md: string): KnowledgeNote[] {
  const notes: KnowledgeNote[] = [];
  for (const line of md.split(/\r?\n/)) {
    const match = INDEX_LINE.exec(line.trim());
    if (!match) continue;
    const kind = (match[1] ?? "").trim();
    const name = (match[2] ?? "").trim();
    let rest = (match[3] ?? "").trim();
    if (!kind || !name) continue;

    let tags: string[] = [];
    const tagsPart = takeListSuffix(rest, "tags");
    if (tagsPart) {
      tags = tagsPart.list;
      rest = tagsPart.rest;
    }

    const note: KnowledgeNote = { name, kind, tags, hook: rest };
    const scopePart = takeListSuffix(note.hook, "scope");
    if (scopePart && scopePart.list.length > 0) {
      note.scope = scopePart.list;
      note.hook = scopePart.rest;
    }
    const stackPart = takeListSuffix(note.hook, "stack");
    if (stackPart && stackPart.list.length > 0) {
      note.stack = stackPart.list;
      note.hook = stackPart.rest;
    }
    notes.push(note);
  }
  return notes;
}

/** True when the cache is missing or older than the TTL. */
export function isStale(checkedAt: string | undefined): boolean {
  if (checkedAt === undefined) return true;
  const t = Date.parse(checkedAt);
  const age = Date.now() - t;
  return !(age >= 0 && age < KNOWLEDGE_INDEX_TTL_MS);
}

// ── Cache I/O ──────────────────────────────────────────────────────────────────

/** Read the on-disk cache. Returns null on any error or schema mismatch — an
 *  older cache shaped `{ notes: string[] }` fails safeParse and is treated as
 *  absent, so the next refresh re-fetches from INDEX.md. */
export async function readKnowledgeIndex(): Promise<KnowledgeIndex | null> {
  const raw = await readCorpusCache(CACHE_FILE);
  if (raw === null) return null;
  const { KnowledgeIndexSchema } = await import("../schemas/knowledge-index.ts");
  const parsed = KnowledgeIndexSchema.safeParse(raw);
  return parsed.success && !isStale(parsed.data.checkedAt) ? parsed.data : null;
}

// ── Refresh (TTL-gated, fail-open) ─────────────────────────────────────────────

/** Fetch one file from the corpus repo via `gh api` and return its decoded text.
 *  Null on a non-zero exit (404, no access, network). Throws on spawn errors and
 *  timeouts; callers wrap it in try/catch. */
async function fetchCorpusFile(path: string, timeout = 10_000): Promise<string | null> {
  const proc = Bun.spawn(
    [
      "gh",
      "api",
      "--hostname",
      KNOWLEDGE_HOST,
      `repos/${KNOWLEDGE_REPO}/contents/${path}`,
      "--jq",
      ".content",
    ],
    {
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout,
      killSignal: "SIGKILL",
    },
  );
  // A wrapper can exit successfully while its descendants still hold stdout.
  const output = collectText(proc.stdout);
  const finished = Promise.all([proc.exited, output.done]);
  if (!(await settlesWithin(finished, timeout))) {
    output.cancel();
    return null;
  }
  const [exit] = await finished;
  if (exit !== 0) return null;
  return Buffer.from(output.text().replace(/\s/g, ""), "base64").toString("utf8");
}

export async function refreshKnowledgeIndex(): Promise<KnowledgeIndex | null> {
  const existing = await readKnowledgeIndex();
  if (existing || !hasCommand("gh")) return existing;

  try {
    const md = await fetchCorpusFile("INDEX.md");
    if (md === null) return null;

    const notes = parseIndexMarkdown(md);
    if (notes.length === 0) {
      // Empty/unparseable result — never clobber a good cache with nothing.
      return null;
    }

    const index: KnowledgeIndex = {
      notes,
      checkedAt: new Date().toISOString(),
    };
    await writeState(CACHE_FILE, { ...index, source: SOURCE });
    return index;
  } catch {
    return null;
  }
}

// ── Linear map ─────────────────────────────────────────────────────────────────

/** Shared project names are private. The contents request checks the current
 *  account and returns its data in one step, even on a shared workstation. */
export async function readLinearMap(): Promise<LinearMap | null> {
  if (!hasCommand("gh")) return null;
  try {
    const text = await fetchCorpusFile("linear-map.json", 1_500);
    if (text === null) return null;
    const { LinearMapSchema } = await import("../schemas/knowledge-index.ts");
    const parsed = LinearMapSchema.safeParse(JSON.parse(text));
    return parsed.success && Object.keys(parsed.data).length > 0 ? parsed.data : null;
  } catch {
    return null;
  }
}
