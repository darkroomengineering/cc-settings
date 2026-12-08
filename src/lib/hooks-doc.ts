// Builds the hook wiring tables in docs/hooks-reference.md. Matching AUTOGEN
// markers keep regeneration from overwriting the prose between tables.

import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type DispatchEvent, HANDLER_META, type HandlerMeta } from "../hooks/dispatch-handlers.ts";
import { flattenHooks, type HookEntry } from "./hook-frequency.ts";

const begin = (spec: string) => `<!-- BEGIN AUTOGEN:hooks ${spec} -->`;
const end = (spec: string) => `<!-- END AUTOGEN:hooks ${spec} -->`;
const MARKER = /<!-- (BEGIN|END) AUTOGEN:hooks(?: (.*?))? -->/g;

interface Region {
  spec: string;
  /** Offset just past the BEGIN marker. */
  from: number;
  /** Offset of the END marker. */
  to: number;
}

/** The marked regions of `doc`, or the reasons its markers do not pair up. */
function findRegions(doc: string): { regions: Region[]; problems: string[] } {
  const regions: Region[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  let open: { spec: string; from: number; line: number } | undefined;
  const lineAt = (offset: number) => doc.slice(0, offset).split("\n").length;
  for (const m of doc.matchAll(MARKER)) {
    const spec = (m[2] ?? "").trim();
    const at = m.index;
    const line = lineAt(at);
    if (spec === "") {
      problems.push(`line ${line}: ${m[1]} marker names no selectors`);
    } else if (m[1] === "BEGIN") {
      if (open)
        problems.push(`line ${line}: BEGIN "${spec}" inside "${open.spec}" (line ${open.line})`);
      else if (seen.has(spec)) problems.push(`line ${line}: a second region "${spec}"`);
      else open = { spec, from: at + m[0].length, line };
      seen.add(spec);
    } else if (!open) {
      problems.push(`line ${line}: END "${spec}" with no open region`);
    } else if (spec !== open.spec) {
      problems.push(`line ${line}: END "${spec}" closes "${open.spec}" (line ${open.line})`);
      open = undefined;
    } else {
      regions.push({ spec, from: open.from, to: at });
      open = undefined;
    }
  }
  if (open) problems.push(`line ${open.line}: region "${open.spec}" has no END marker`);
  return { regions, problems };
}

interface HandlerRow {
  id: string;
  event: string;
  matcher: string | null;
  source: string;
}

interface CommandRow extends HookEntry {
  source: string;
}

export function loadHookConfig(repoRoot: string): HookEntry[] {
  const path = resolve(repoRoot, "config", "40-hooks.json");
  return flattenHooks(JSON.parse(readFileSync(path, "utf8")));
}

const isDispatch = (e: HookEntry) => e.id === "dispatch" || e.id.startsWith("dispatch ");

function filterTools(filter: string | null): string | null {
  if (filter === null) return null;
  const tools = [...new Set([...filter.matchAll(/(\w+)\(/g)].map((m) => m[1]))];
  return tools.length > 0 ? tools.join("|") : null;
}

function handlersOf(event: string): readonly HandlerMeta[] {
  if (!Object.hasOwn(HANDLER_META, event)) {
    throw new Error(`config wires dispatch.ts for ${event}, which has no HANDLER_META entry`);
  }
  return HANDLER_META[event as DispatchEvent];
}

function commandRow(entry: HookEntry): CommandRow {
  const source = entry.command.match(/(?:^|[\s"/])(src\/[\w/-]+\.ts)"?(?:\s|$)/)?.[1] ?? "";
  return { ...entry, source };
}

function handlerRows(entries: readonly CommandRow[]): HandlerRow[] {
  const events = new Set(entries.map((entry) => entry.event));
  return [...events].flatMap((event) =>
    handlersOf(event).map((handler) => ({
      event,
      matcher: handler.matcher ?? null,
      id: handler.name,
      // The dispatcher loads most handlers from src/hooks and a few from src/scripts.
      source:
        [`src/hooks/${handler.name}.ts`, `src/scripts/${handler.name}.ts`].find((path) =>
          existsSync(resolve(import.meta.dir, "../..", path)),
        ) ?? "",
    })),
  );
}

function selectorOf(row: HandlerRow | CommandRow): string {
  const matcher = row.matcher ?? ("filter" in row ? filterTools(row.filter) : null);
  return matcher === null ? row.event : `${row.event}:${matcher}`;
}

const keyOf = (r: HandlerRow | CommandRow) => `${r.event} ${r.id}`;
const cell = (s: string) => s.replaceAll("|", "\\|");
const code = (s: string) => `\`${cell(s)}\``;
const optionalCode = (s: string | null) => (s === null ? "None" : code(s));

function commandTable(rows: CommandRow[], descriptions: Record<string, string>): string {
  const lines = [
    "| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const args = row.id.split(" ").slice(1).join(" ");
    const source = args ? `${code(row.source)} ${code(args)}` : code(row.source);
    const timeout = row.timeout === null ? "Default" : `${row.timeout} s`;
    const purpose = cell(descriptions[keyOf(row)] ?? "");
    lines.push(
      `| ${code(row.event)} | ${optionalCode(row.matcher)} | ${optionalCode(row.filter)} | ${row.async ? "Yes" : "No"} | ${timeout} | ${source} | ${optionalCode(row.onFailure)} | ${purpose} |`,
    );
  }
  return lines.join("\n");
}

function dispatcherTable(rows: CommandRow[], descriptions: Record<string, string>): string {
  const events = new Set(rows.map((row) => row.event));
  const order = ["| Event | Handlers, in order |", "|---|---|"];
  for (const event of events) {
    const handlers = handlersOf(event)
      .map((handler) => code(handler.name))
      .join(", ");
    order.push(`| ${code(event)} | ${handlers} |`);
  }
  return `${commandTable(rows, descriptions)}\n\n${order.join("\n")}`;
}

function handlerTable(rows: HandlerRow[], descriptions: Record<string, string>): string {
  const lines = ["| Event | Handler matcher | Handler source | Purpose |", "|---|---|---|---|"];
  for (const row of rows) {
    lines.push(
      `| ${code(row.event)} | ${optionalCode(row.matcher)} | ${code(row.source)} | ${cell(descriptions[keyOf(row)] ?? "")} |`,
    );
  }
  return lines.join("\n");
}

export interface RenderResult {
  text: string;
  /** Wiring the doc cannot show as configured; any entry fails the check. */
  problems: string[];
}

/** Regenerate every AUTOGEN:hooks region of `doc` from the config entries. When
 *  the markers do not pair up, `text` is `doc` unchanged. */
export function renderHooksDoc(
  doc: string,
  entries: readonly HookEntry[],
  descriptions: Record<string, string> = HOOK_DESCRIPTIONS,
): RenderResult {
  const { regions, problems } = findRegions(doc);
  if (problems.length > 0) return { text: doc, problems };
  const commands = entries.map(commandRow);
  const dispatcher = commands.filter(isDispatch);
  const handlers = handlerRows(dispatcher);
  const direct = commands.filter((row) => !isDispatch(row));
  const rows = [...direct, ...handlers];
  const dispatcherRegions = regions.filter((r) => r.spec === "dispatcher").length;
  if (dispatcher.length > 0 && dispatcherRegions !== 1) {
    problems.push(
      `the config routes hooks through dispatch.ts, so the doc needs exactly one "dispatcher" region; found ${dispatcherRegions}`,
    );
  }
  const placed = new Map<HandlerRow | CommandRow, string>();
  let text = "";
  let last = 0;
  for (const { spec, from, to } of regions) {
    const selectors = spec.split(/\s+/);
    let table: string;
    if (selectors.length === 1 && selectors[0] === "dispatcher") {
      table = dispatcherTable(dispatcher, descriptions);
    } else {
      const matches = (row: HandlerRow | CommandRow) => selectors.includes(selectorOf(row));
      const chosenCommands = direct.filter(matches);
      const chosenHandlers = handlers.filter(matches);
      const chosen = [...chosenCommands, ...chosenHandlers];
      for (const s of selectors) {
        if (!chosen.some((r) => selectorOf(r) === s)) {
          problems.push(`region "${spec}": selector ${s} matches no wired hook`);
        }
      }
      for (const r of chosen) {
        const prior = placed.get(r);
        if (prior !== undefined)
          problems.push(`${keyOf(r)} is in two regions: "${prior}" and "${spec}"`);
        placed.set(r, spec);
      }
      const tables: string[] = [];
      if (chosenCommands.length > 0) tables.push(commandTable(chosenCommands, descriptions));
      if (chosenHandlers.length > 0) tables.push(handlerTable(chosenHandlers, descriptions));
      table = tables.join("\n\n");
    }
    text += `${doc.slice(last, from)}\n\n${table}\n\n`;
    last = to;
  }
  text += doc.slice(last);
  for (const r of rows) {
    if (!placed.has(r)) {
      const s = selectorOf(r);
      problems.push(
        `${keyOf(r)} (selector ${s}) is in no region; add \`${begin(s)}\` … \`${end(s)}\``,
      );
    }
  }
  const described = [...commands, ...handlers];
  for (const r of described) {
    if (!r.source) problems.push(`${keyOf(r)} has no TypeScript source path in its command`);
    const purpose = descriptions[keyOf(r)];
    if (!purpose?.trim()) {
      problems.push(`${keyOf(r)} has no description in HOOK_DESCRIPTIONS (src/lib/hooks-doc.ts)`);
    } else if (/[\r\n]/.test(purpose)) {
      problems.push(`${keyOf(r)} must have a one-line description in HOOK_DESCRIPTIONS`);
    }
  }
  const wired = new Set(described.map(keyOf));
  for (const key of Object.keys(descriptions)) {
    if (!wired.has(key)) problems.push(`HOOK_DESCRIPTIONS["${key}"] names no wired hook`);
  }
  return { text, problems };
}

export interface DocUpdate {
  problems: string[];
  /** The file differs from what the config renders. */
  stale: boolean;
  wrote: boolean;
}

/** Render `docPath` and, unless `check` is set, write it back. Every check runs
 *  first: with any problem the file is left byte for byte as it was. */
export async function updateHooksDoc(
  docPath: string,
  entries: readonly HookEntry[],
  opts: { check: boolean; extraProblems?: readonly string[] },
): Promise<DocUpdate> {
  const original = await readFile(docPath, "utf8");
  const { text, problems } = renderHooksDoc(original, entries);
  problems.push(...(opts.extraProblems ?? []));
  const stale = text !== original;
  const wrote = !opts.check && stale && problems.length === 0;
  if (wrote) await writeFile(docPath, text, "utf8");
  return { problems, stale, wrote };
}

// One sentence per event and script ID.
export const HOOK_DESCRIPTIONS: Record<string, string> = {
  "UserPromptSubmit dispatch UserPromptSubmit": "Runs the prompt handlers in one process.",
  "PreToolUse dispatch PreToolUse": "Runs the matching tool guards and advisory handlers.",
  "PreToolUse agent-priority cap": "Waits for a build slot before a matching Bash command.",
  "PostToolUse dispatch PostToolUse": "Runs the matching handlers after a successful tool call.",
  "SessionStart verify-hooks":
    "Checks the installed hook fingerprint and reports safety-net overrides.",
  "SessionStart session-start": "Reports memory and Git push setup and warms the TLDR index.",
  "SessionStart worktrees-stale --session-start":
    "Hints when stale worktrees exceed 5 GiB apparent size.",
  "SessionStart agent-priority priority": "Sets the Claude Code process nice value to at least 10.",
  "SessionStart codex-verify": "Checks Codex CLI login for the statusline badge.",
  "SessionStart cache-cold": "Warns of a large cache write when a session resumes or forks.",
  "UserPromptSubmit cache-cold": "Warns before a prompt resends a large, uncached context.",
  "UserPromptSubmit delegation-detector": "Flags prompts likely to need delegation.",
  "UserPromptSubmit quota-steer": "Suggests model routing based on rate-limit usage.",
  "UserPromptSubmit escalate-model":
    "Suggests switching to a Fable subagent after repeated failures.",
  "PreModelSwitch model-switch-guard":
    "Asks for confirmation on Fable or Mythos switches near the quota limit.",
  "PreToolUse safety-net": "Guards destructive commands, secret reads, and GitHub writes.",
  "PreToolUse visual-proof":
    "Requires visual proof in PR bodies when the branch changes design files.",
  "PreToolUse config-guard": "Asks before shell writes to MCP and plugin configuration.",
  "PreToolUse linear-gate": "Requires a Linear issue ID for PRs in mapped repositories.",
  "PreToolUse sync-reminder": "Reminds the agent about mapped targets missing from a commit.",
  "PreToolUse check-docs-before-install":
    "Reminds the agent to fetch docs before installing packages.",
  "PreToolUse pre-edit-validate":
    "Checks that a file was read and the edit is appropriately sized.",
  "PreToolUse freeze-guard": "Blocks edits outside the session's active freeze boundary.",
  "PreToolUse test-protect": "Asks before recognized ways of disabling or deleting tests.",
  "PreToolUse knowledge-hint": "Shows cached team-knowledge notes relevant to the tool call.",
  "PreToolUse spawn-cap": "Asks for confirmation when a session makes many Agent tool calls.",
  "PostToolUse post-edit":
    "Formats edited files with Biome and reports SwiftLint violations in edited Swift files.",
  "PostToolUse post-edit-tsc": "Runs TypeScript checks after edits.",
  "PostToolUse promote-memory": "Suggests sharing team-relevant project or feedback memory.",
  "PostToolUse escalate-acted": "Records when an agent acts on a model-escalation suggestion.",
  "PostToolUse log-bash":
    "Writes a daily log of Bash commands with best-effort credential redaction.",
  "PostToolUse tool-cadence": "Reminds the agent to review queued subagent results.",
  "PostToolUse session-worktrees": "Tracks worktrees created by the session for cleanup.",
  "PostToolBatch ledger-record":
    "Records file paths read or changed by the batch in the session ledger.",
  "PostToolUseFailure post-failure": "Logs tool failures and updates the escalation tallies.",
  "PreCompact handoff create --from-hook": "Saves task state before compaction.",
  "PostCompact post-compact": "Attaches the native compaction summary to the session's handoff.",
  "WorktreeCreate worktree-cow create": "Creates a copy-on-write worktree.",
  "WorktreeRemove worktree-cow remove": "Removes a discarded worktree.",
  "Stop ask-gate": "Blocks a turn ending in a prose question that should use AskUserQuestion.",
  "SubagentStart swarm-log start": "Logs the subagent spawn.",
  "SubagentStop swarm-log stop": "Logs the subagent stop.",
  "TaskCreated swarm-log task": "Logs the task creation.",
  "TaskCompleted swarm-log complete": "Logs the task completion.",
  "Notification notify": "Sends desktop notifications.",
  "SessionEnd handoff create --from-hook": "Saves task state at session end.",
  "SessionEnd session-worktrees":
    "Asks Programa to remove eligible worktrees created in this session.",
};
