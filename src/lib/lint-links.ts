// Markdown link validator. Docs are the discovery surface — a link that 404s or
// jumps nowhere is a tax paid by exactly the person who was trying to learn the
// thing. This catches both failures before they ship.
//
// Intra-repo checks (external URLs are never fetched):
//   - relative link targets and inline repo paths must exist on disk
//   - an `#anchor` must resolve to a heading in the target markdown file
//   - line references must fall within the target file
//
// The anchor half exists because section renames are silent: moving MANUAL.md's
// "## Light vs Full" to "## Install Tiers (Light vs Full)" broke a link in
// docs/install.md with no error anywhere, and a `#whats-on` link had never
// matched its heading at all.
//
// Imported by:
//   - src/scripts/lint-links.ts  — CLI (`bun run lint:links`)
//   - tests/lint-links.test.ts

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { formatLintFindings, hasLintErrors, type LintSeverity } from "./lint-frontmatter.ts";
import { walkFiles } from "./platform.ts";

export type LinkSeverity = LintSeverity;

export interface LinkFinding {
  file: string;
  severity: LinkSeverity;
  rule: string;
  message: string;
}

export interface LinkResult {
  findings: LinkFinding[];
  fileCount: number;
  linkCount: number;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"]);
const REPO_DIRS = [
  "src",
  "docs",
  "rules",
  "skills",
  "agents",
  "config",
  "tests",
  "profiles",
  "codex",
  "schemas",
];
const ROOT_DOCS = new Set([
  "AGENTS.md",
  "CHANGELOG.md",
  "CLAUDE-FULL.md",
  "MANUAL.md",
  "README.md",
  "SECURITY.md",
]);
// A code span never crosses a blank line, and a backtick after an odd run of
// backslashes is escaped text, not a span opener.
const INLINE_CODE =
  /(?<!`)(?<!(?:^|[^\\])(?:\\\\)*\\)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?)(?<!`)\1(?!`)/g;
const REPO_PATH = /^([\w.-]+(?:\/[\w.-]+)*\/?)(?::(\d+)(?:-(\d+))?)?$/;
const PLACEHOLDER_SEGMENT = /^[A-Z][A-Z0-9_-]*$/;

// Schemes we never resolve. Anything with a scheme that isn't a relative path.
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** GitHub's heading-slug algorithm: lowercase, drop punctuation, spaces to
 *  hyphens. Backticks, em dashes, apostrophes, and parentheses all vanish, which
 *  is why `## What's on — and how to turn it off` becomes a double hyphen. */
export function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s/g, "-");
}

/** Blank every character of a matched region except newlines, so offsets and
 *  line structure survive the substitution. */
function blank(match: string): string {
  return match.replace(/[^\n]/g, " ");
}

/** Strip fenced code blocks AND inline code spans, so neither headings nor links
 *  inside them count. A doc showing `# Example` in a bash block must not mint a
 *  phantom anchor, and prose that *quotes* a link as an example — `[a](./b.md)`
 *  in backticks — must not be validated as a real one.
 *
 *  Both halves are load-bearing. Skipping the inline half made this linter report
 *  two false positives on its first run: a CHANGELOG entry describing a past
 *  URL-matching bug, and a skill-authoring doc showing how to write a relative
 *  link. Neither was a link; both were backticked examples. */
function stripCode(text: string): string {
  return stripInline(stripFences(text));
}

/** Inline spans: a run of N backticks, minimal content, the same run again. */
function stripInline(text: string): string {
  return text.replace(INLINE_CODE, blank);
}

function stripFences(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const open = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence === null && open?.[1] !== undefined) {
      fence = open[1][0] as string;
      out.push("");
      continue;
    }
    if (fence !== null) {
      // A closing fence uses the same character; length need not match exactly.
      if (open?.[1] !== undefined && open[1][0] === fence) fence = null;
      out.push("");
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Every anchor a markdown file offers: heading slugs plus explicit HTML ids.
 *  Duplicate headings get GitHub's `-1`, `-2` … suffixes. */
export function anchorsOf(text: string): Set<string> {
  const body = stripCode(text);
  const anchors = new Set<string>();
  const seen = new Map<string, number>();

  // Inline code in a heading is part of its text: GitHub slugs
  // "### `idleCompaction`" to "idlecompaction", so strip fences only.
  for (const line of stripFences(text).split(/\r?\n/)) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (heading?.[1] === undefined) continue;
    const base = slugify(heading[1]);
    if (base === "") continue;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }

  // Hand-written targets: <a id="x"> / <a name="x">.
  for (const m of body.matchAll(/<a\s[^>]*\b(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
    if (m[1] !== undefined) anchors.add(m[1]);
  }

  return anchors;
}

interface Link {
  label: string;
  target: string;
}

function linksOf(body: string): Link[] {
  // Inline links only: [label](target). Reference-style links resolve through a
  // definition list and are not used anywhere in this repo.
  return [...body.matchAll(/\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g)].map((m) => ({
    label: m[1] ?? "",
    target: m[2] ?? "",
  }));
}

/** Validate intra-repo Markdown links and inline path references under `root`. */
export async function lintLinksDir(root: string): Promise<LinkResult> {
  root = resolve(root);
  const paths = await walkFiles(root, {
    skipDirs: SKIP_DIRS,
    keep: (name) => name.toLowerCase().endsWith(".md"),
  });
  if (paths.length === 0) return { findings: [], fileCount: 0, linkCount: 0 };
  paths.sort();

  const repoDirs = new Set(REPO_DIRS);
  // SHORTCUT: root files come from the checkout, so deleting one also stops checks
  // of references to it.
  // ceiling: stale references to a deleted root file pass.
  // upgrade: read the base branch tree, when a deleted root file leaves a stale reference.
  const rootFiles = new Set(ROOT_DOCS);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
      repoDirs.add(entry.name);
    }
    if (entry.isFile()) rootFiles.add(entry.name);
  }

  // Anchor sets are computed once per file and reused across every inbound link.
  const anchorCache = new Map<string, Set<string>>();
  const lineCounts = new Map<string, number>();
  const findings: LinkFinding[] = [];
  let linkCount = 0;

  for (const path of paths) {
    const text = await readFile(path, "utf8");
    anchorCache.set(path, anchorsOf(text));
  }

  for (const path of paths) {
    const rel = relative(root, path);
    const body = stripFences(await readFile(path, "utf8"));

    for (const { label, target } of linksOf(stripInline(body))) {
      if (EXTERNAL.test(target)) continue;
      linkCount++;

      const [rawPath = "", ...fragParts] = target.split("#");
      const fragment = decodeURIComponent(fragParts.join("#"));
      const filePart = decodeURIComponent(rawPath);

      // Resolve the file half. An empty path means "this file".
      const targetPath = filePart === "" ? path : resolve(dirname(path), filePart);

      // Never look outside the tree being linted.
      if (!normalize(targetPath).startsWith(normalize(root))) continue;

      if (filePart !== "" && !existsSync(targetPath)) {
        findings.push({
          file: rel,
          severity: "error",
          rule: "missing-file",
          message: `[${label}](${target}) — ${relative(root, targetPath)} does not exist`,
        });
        continue;
      }

      if (fragment === "") continue;

      const anchors = anchorCache.get(targetPath);
      // Fragments into non-markdown files (e.g. a line ref) aren't ours to check.
      if (anchors === undefined) continue;

      if (!anchors.has(fragment)) {
        const where = filePart === "" ? "this file" : relative(root, targetPath);
        findings.push({
          file: rel,
          severity: "error",
          rule: "missing-anchor",
          message: `[${label}](${target}) — no heading in ${where} slugs to "${fragment}"`,
        });
      }
    }

    if (rel === "CHANGELOG.md") continue;
    if (
      dirname(rel) !== "." &&
      !rel.startsWith(`docs${sep}`) &&
      rel !== join(".claude", "AGENTS.md")
    ) {
      continue;
    }

    for (const span of body.matchAll(INLINE_CODE)) {
      const reference = span[2]?.trim() ?? "";
      const [, repoPath, start, end] = reference.match(REPO_PATH) ?? [];
      if (repoPath === undefined || repoPath.includes("YYYY")) continue;
      const parts = repoPath.split("/");
      const first = parts[0] ?? "";
      if (first === ".claude" || first === ".context") continue;
      if (parts.some((part) => PLACEHOLDER_SEGMENT.test(part))) continue;
      if (parts.includes(".") || parts.includes("..")) continue;
      if (parts.length > 1 ? !repoDirs.has(first) : !rootFiles.has(first)) continue;

      const targetPath = resolve(root, repoPath);
      if (!existsSync(targetPath)) {
        findings.push({
          file: rel,
          severity: "error",
          rule: "missing-file",
          message: `\`${reference}\` does not exist`,
        });
        continue;
      }

      if (start === undefined) continue;
      let lineCount = lineCounts.get(targetPath);
      if (lineCount === undefined) {
        const contents = (await stat(targetPath)).isFile()
          ? await readFile(targetPath, "utf8")
          : "";
        lineCount =
          contents === "" ? 0 : contents.split("\n").length - Number(contents.endsWith("\n"));
        lineCounts.set(targetPath, lineCount);
      }
      const firstLine = Number(start);
      const lastLine = Number(end ?? start);
      if (firstLine < 1 || lastLine < firstLine || lastLine > lineCount) {
        findings.push({
          file: rel,
          severity: "error",
          rule: "invalid-line",
          message: `\`${reference}\` is outside the valid line range (${lineCount} line(s) in ${repoPath})`,
        });
      }
    }
  }

  return { findings, fileCount: paths.length, linkCount };
}

export function formatFindings(result: LinkResult): string {
  return formatLintFindings(result.findings, result.fileCount, {
    noun: "markdown file",
    getItem: (f) => f.file,
  });
}

export function hasErrors(result: LinkResult): boolean {
  return hasLintErrors(result.findings);
}
