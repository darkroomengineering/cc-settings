// Single source of truth for "is this string a cc-settings-managed hook command?"
//
// Consolidated from three prior implementations that disagreed on lib/:
//   - settings-merge.ts:262-282 (accepted ~/.claude/src/)
//   - light-profile.ts:169 (accepted /.claude/src/hooks/ | /.claude/src/scripts/)
//   - audit-hooks.ts:100 (accepted scripts|hooks|lib)
//
// The canonical definition is (scripts|hooks) ONLY. lib/ files are support
// modules, not hooks — tightened to reduce the trusted surface.

import { basename } from "node:path";
import { HooksBlock } from "../schemas/hooks.ts";

export const SAFETY_NET_ALLOW_IDS = new Set([
  "process-search-kill",
  "git-discard-worktree",
  "git-stash-clear",
  "git-force-push",
  "git-push-main",
  "rm-repo-target",
  "xargs-shell",
  "gh-pr-create-unknown-owner",
]);

/** Known ids only, deduplicated and sorted: the list setup bakes into the hook command. */
export function knownSafetyNetIds(ids: string[] = []): string[] {
  return [...new Set(ids.filter((id) => SAFETY_NET_ALLOW_IDS.has(id)))].sort();
}

export function safetyNetAllow(value: string | undefined): string[] {
  if (!value || /^[a-z-]+(,[a-z-]+)*$/.exec(value)?.[0] !== value) return [];
  return value.split(",").filter((id) => SAFETY_NET_ALLOW_IDS.has(id));
}

/** The known ids on every `--safety-net-allow=` word of every hook command. A hook
 *  can reach dispatch.ts or safety-net.ts by more paths than one pattern lists
 *  (`hooks/./dispatch.ts`, `cd` first), so every such word is named. A word whose
 *  value is not a plain id list (`$X`), or a flag name built at run time
 *  (`--safety-net-al$Y=`), is named as `unreadable "<word>"`: it may lift anything. */
export function liftedSafetyNetChecks(settings: unknown): string[] {
  const ids = new Set<string>();
  const unreadable = new Set<string>();
  for (const { command } of iterCommandHooks(settings)) {
    // Split at operators first, so `--safety-net-allow=x; next` ends at the `;`.
    const scan = scanShell(command);
    const stages = scan.unterminated ? [command] : scan.segments.map((s) => s.clean);
    for (const word of stages.flatMap((stage) => shellWords(stage))) {
      if (word.startsWith("--safety-net-allow=")) {
        const value = word.slice("--safety-net-allow=".length);
        if (/^[a-z-]+(?:,[a-z-]+)*$/.test(value)) {
          for (const id of safetyNetAllow(value)) ids.add(id);
        } else {
          unreadable.add(word);
        }
      } else if (word.startsWith("--safety-net") && /[$`]/.test(word)) {
        unreadable.add(word);
      }
    }
  }
  return [
    ...[...ids].sort(),
    ...[...unreadable].sort().map((word) => `unreadable ${JSON.stringify(word)}`),
  ];
}

export function validSafetyNetSuffix(command: string): boolean {
  if (!command.includes("--safety-net-allow")) return true;
  if (/[\r\n\u2028\u2029]/.test(command)) return false;
  const match =
    /\/hooks\/dispatch\.ts"?[ \t]+PreToolUse[ \t]+--safety-net-allow=([a-z-]+(?:,[a-z-]+)*)$/.exec(
      command,
    );
  return Boolean(match?.[1]?.split(",").every((id) => SAFETY_NET_ALLOW_IDS.has(id)));
}

// `bun [--no-env-file] "$HOME/.claude/src/<dir>/<name>.ts"` — accept quoted and unquoted
// `$HOME` and `${HOME}` forms. Allow an optional trailing arg list (some
// hooks invoke a script with positional args, e.g. `handoff.ts create`),
// but ONLY simple word-like tokens separated by [ \t] (spaces/tabs): shell
// metacharacters (`;`, `|`, `&`, `$(`, backticks, redirects) are rejected,
// and so are newlines — `\s` would treat `\n` as an arg separator while the
// shell treats it as a command separator, letting a payload on the next line
// (`bun .../x.ts\n/path/to/evilbin`) ride the shipped-pattern match.
// NOTE: [ \t] (not \s) arg-separation is a deliberate security property —
// do NOT widen to \s; that would allow newline-chained payloads to match.
// The shipped form carries --no-env-file so a project's .env cannot inject
// variables into the hook, and `--config="$HOME/.claude/src/bunfig.toml"` (a
// comment-only file we ship) so a project's bunfig.toml `preload` cannot run
// code inside it. The file sits under src/ so the install manifest hashes it.
// `--config` is as powerful as `--preload`, so only that exact path is accepted,
// and only after --no-env-file. The flagless form is what older installs wrote.
// Group `rel` is the script path relative to ~/.claude/src and `config` marks
// the bunfig flag; both are install-manifest keys the auditor must verify.
export const MANAGED_HOOK_CMD: RegExp =
  /^bun(?:[ \t]+--no-env-file(?<config>[ \t]+--config="?\$\{?HOME\}?\/\.claude\/src\/bunfig\.toml"?)?)?[ \t]+"?\$\{?HOME\}?\/\.claude\/src\/(?<rel>(?:scripts|hooks)\/[a-zA-Z0-9_-]+\.ts)"?(?:[ \t]+[A-Za-z0-9_.:=/-]+)*[ \t]*$/;

/** Install-manifest key of the bunfig every shipped hook command passes. */
export const MANAGED_BUNFIG_REL = "bunfig.toml";

/** The runtime prefix every shipped hook command starts with. */
export const MANAGED_BUN_PREFIX = 'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" ';

// Shell-segment separator: splits a compound command on ; && || and newline
// variants including U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR.
// The \uNNNN escapes stay as explicit codepoints in the source text rather
// than invisible literal characters (encoding-safe).
// Used by audit-hooks.ts's compound-command classifier. safety-net.ts has its own
// quote-aware scanner (scanShell, below) because it must not split inside
// quotes, substitutions, or heredocs.
export const SHELL_SEGMENT_SEP_RE = /\s*(?:;|&&|\|\||\r?\n|\r|\u2028|\u2029)\s*/;

export interface ParsedHookCommand {
  raw: string;
  /** true iff a bun invocation of ~/.claude/src/{scripts,hooks}/<name>.ts */
  managed: boolean;
  dir: "scripts" | "hooks" | null;
  /** e.g. "hooks/safety-net.ts", or null when not managed */
  relPath: string | null;
  /** true when the command passes the managed bunfig with --config */
  usesConfig: boolean;
}

/** Parse a hook command string against the managed pattern. */
export function parseHookCommand(command: string): ParsedHookCommand {
  const m = validSafetyNetSuffix(command)
    ? command.replace(/[ \t]+--safety-net-allow=[a-z,-]+$/, "").match(MANAGED_HOOK_CMD)
    : null;
  const relPath = m?.groups?.rel;
  if (!relPath) {
    return { raw: command, managed: false, dir: null, relPath: null, usesConfig: false };
  }
  const dir = relPath.startsWith("scripts/") ? "scripts" : "hooks";
  return { raw: command, managed: true, dir, relPath, usesConfig: Boolean(m.groups?.config) };
}

/** Shorthand predicate — equivalent to parseHookCommand(command).managed */
export function isManagedHookCommand(command: string): boolean {
  return parseHookCommand(command).managed;
}

// ---------------------------------------------------------------------------
// Schema-driven hook traversal — replaces three hand-rolled walks
// ---------------------------------------------------------------------------

/** Result of unwrapping + schema-validating a settings-or-hooks-block input.
 *  Exported so callers that need the schema-success/failure SIGNAL (not just
 *  the traversal) — e.g. audit-hooks.ts's schema-validation pseudo-finding —
 *  can share the exact same parse `iterCommandHooks` performs, rather than
 *  hand-rolling a second call to `HooksBlock.safeParse` that could silently
 *  drift from what the iterator tolerates. */
export interface HooksParseResult {
  /** True iff `settingsOrHooks` had an own `hooks` property that was unwrapped.
   *  False means `settingsOrHooks` itself was treated as the hooks candidate
   *  (bare-hooks-block callers, or a non-object/hooks-less input). */
  hadHooksKey: boolean;
  /** The value actually validated: `settingsOrHooks.hooks` when present, else
   *  `settingsOrHooks` itself. */
  hooksCandidate: unknown;
  /** safeParse result of `hooksCandidate` against the HooksBlock schema. */
  result: ReturnType<typeof HooksBlock.safeParse>;
}

/** Unwrap the `hooks` sub-key (if the input is a full settings object) and
 *  safeParse the result against HooksBlock. Single source of truth for
 *  "what does a hooks block look like" — shared by `iterCommandHooks`
 *  (traversal) and any caller that needs the raw schema-success/failure
 *  signal instead of (or in addition to) the traversal. */
export function parseHooksBlock(settingsOrHooks: unknown): HooksParseResult {
  const isObj = !!settingsOrHooks && typeof settingsOrHooks === "object";
  const hadHooksKey = isObj && "hooks" in (settingsOrHooks as Record<string, unknown>);
  const hooksCandidate = hadHooksKey
    ? (settingsOrHooks as Record<string, unknown>).hooks
    : settingsOrHooks;
  return { hadHooksKey, hooksCandidate, result: HooksBlock.safeParse(hooksCandidate) };
}

/**
 * Tolerantly iterate every command-hook in a settings object or a hooks block.
 *
 * Uses the HooksBlock zod schema: safeParse on success → iterate the typed
 * result. On schema failure falls back to a defensive walk (fail-open — this
 * runs in tamper-detection code and must never throw).
 *
 * The input may be a full settings object (with a `.hooks` sub-key) or a
 * bare hooks block. Both shapes are handled.
 */
export function* iterCommandHooks(
  settingsOrHooks: unknown,
): Generator<
  { event: string; groupIndex: number; hookIndex: number; command: string },
  void,
  unknown
> {
  const { hooksCandidate, result: parsed } = parseHooksBlock(settingsOrHooks);

  // --- Schema-driven path ---
  if (parsed.success) {
    for (const [event, groups] of Object.entries(parsed.data)) {
      if (!Array.isArray(groups)) continue;
      for (const [groupIndex, group] of groups.entries()) {
        for (const [hookIndex, hook] of group.hooks.entries()) {
          if (hook.type === "command") {
            yield { event, groupIndex, hookIndex, command: hook.command };
          }
        }
      }
    }
    return;
  }

  // --- Defensive fallback (fail-open) ---
  // Schema parse failed — walk the raw object defensively so we still surface
  // hooks from settings that use a newer (forward-compat) shape.
  if (!hooksCandidate || typeof hooksCandidate !== "object") return;
  for (const [event, groups] of Object.entries(hooksCandidate as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const [groupIndex, group] of groups.entries()) {
      if (!group || typeof group !== "object") continue;
      const hooks = (group as Record<string, unknown>).hooks;
      if (!Array.isArray(hooks)) continue;
      for (const [hookIndex, hook] of hooks.entries()) {
        if (!hook || typeof hook !== "object") continue;
        const h = hook as Record<string, unknown>;
        if (h.type === "command" && typeof h.command === "string") {
          yield { event, groupIndex, hookIndex, command: h.command };
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Quote-aware view of a shell command line (used by safety-net.ts)
//
// Not a shell parser: it knows enough to split a command into simple commands
// without splitting inside quotes, `$(...)`, backticks, or heredoc bodies, to
// skip comments, to keep track of subshell scopes, and to read one simple
// command into env assignments, a command word, arguments, and redirections.
// Where it cannot tell (an unterminated quote), it says so and the caller
// treats the command as unknown.
// ---------------------------------------------------------------------------

/** Stands in for a `$(...)` or backtick substitution inside a segment. It keeps
 *  a `$` so rules that refuse unresolved expansions still see one. */
export const SUBSTITUTION = "$(SUB)";

// A substitution that only looks a command up (`which git`, `command -v git`,
// `type -p git`, `whence -p git`) expands to that command's path.
const COMMAND_LOOKUP_RE =
  /^\s*(?:(?:\S*\/)?which|command\s+-v|type\s+-[pP]|whence\s+-p)\s+([A-Za-z0-9_.+-]+)\s*$/;

/** Stands in for a `<(...)` / `>(...)` process substitution; the digits index
 *  into the segment's `subs`. */
export const PROCESS_SUBSTITUTION_RE = /^\$\(PSUB(\d+)\)$/;

export interface ShellSegment {
  /** The simple command text: quotes kept, substitutions replaced by
   *  SUBSTITUTION, heredoc bodies removed. */
  clean: string;
  /** Raw text of the `$(...)` / backtick / `<(...)` substitutions in this
   *  segment, in the order their placeholders appear. */
  subs: string[];
  /** Heredocs whose `<<WORD` marker is in this segment, with their bodies. */
  heredocs: Array<{ word: string; body: string }>;
  /** Subshell scope the segment runs in; 0 is the top level. */
  scope: number;
  /** Operator following this segment; null at a scope boundary or end of input. */
  joiner: "&&" | "||" | ";" | "&" | "\n" | "|" | null;
}

export interface ShellScan {
  /** Every simple command, substitution bodies included, in source order.
   *  When `readings` is set, the commands of the first reading followed by
   *  those only the second one has, in a scope of their own: enough for a rule
   *  that judges one command at a time, and meaningless as a sequence. */
  segments: ShellSegment[];
  /** `scopeParents[s]` is the scope that contains scope `s` (-1 for 0). */
  scopeParents: number[];
  /** A quote or substitution never closed. */
  unterminated: boolean;
  /** Set when a `<<` sits where it may shift bits (`(( ))`, `$[ ]`, `${ }`,
   *  an array index or literal): the scan with every such `<<` as a heredoc, then the scan
   *  with every one as a shift. Neither is trusted alone: a shift read as a
   *  heredoc swallows the lines after it, and a heredoc read as a shift has its
   *  body scanned as commands, where a quote can swallow them too. A rule that
   *  follows state from one command to the next reads each of them. The same
   *  holds for a command with a quoted heredoc that has a backslash-newline
   *  in its body (continuationReadings): one reading for each way to read it. */
  readings?: ShellScan[];
}

interface Heredoc {
  word: string;
  strip: boolean;
  expand: boolean;
  owner?: ShellSegment;
}

interface Shared {
  segments: ShellSegment[];
  scopeParents: number[];
  unterminated: boolean;
  /** Read a `<<` in an arithmetic-looking place as a shift, not a heredoc. */
  shifts: boolean;
  /** The command holds such a `<<`. */
  ambiguous: boolean;
}

/** Bash deletes a backslash-newline pair before it splits words. */
function joinContinuations(text: string): string {
  return text.replace(/\\\r?\n/g, "");
}

// The text with each backslash-newline pair kept literal in the bodies of
// heredocs whose delimiter is quoted (bash joins it everywhere else). The
// heredocs are found by a loose scan of the text for `<<WORD`, so a `<<` in a
// quote, a comment or an arithmetic shift can pass for one: `all` reads every
// `<<WORD`, and without it only the quoted ones, which a shift cannot be.
function keepQuotedHeredocLines(text: string, all: boolean): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let k = 0;
  const logicalLine = (): string => {
    let line = lines[k++] as string;
    while (k < lines.length && /\\\r?$/.test(line)) {
      line = line.replace(/\\\r?$/, "") + (lines[k++] as string);
    }
    return line;
  };
  while (k < lines.length) {
    const line = logicalLine();
    out.push(line);
    const pending: Array<{ word: string; strip: boolean; quoted: boolean }> = [];
    for (let at = line.indexOf("<<"); at >= 0; at = line.indexOf("<<", at + 2)) {
      if (line[at + 2] === "<") {
        at++;
        continue;
      }
      const strip = line[at + 2] === "-";
      let j = at + (strip ? 3 : 2);
      while (line[j] === " " || line[j] === "\t") j++;
      const marker = readHeredocWord(line, j);
      if (marker === null) continue;
      if (all || marker.quoted) pending.push({ word: marker.word, strip, quoted: marker.quoted });
      at = marker.end - 2;
    }
    for (const { word, strip, quoted } of pending) {
      while (k < lines.length) {
        const body = quoted ? (lines[k++] as string) : logicalLine();
        out.push(body);
        if ((strip ? body.replace(/^\t+/, "") : body).replace(/\r$/, "") === word) break;
      }
    }
  }
  return out.join("\n");
}

/** The readings of `cmd` with its line continuations joined: the text bash
 *  reads, and a text for each guess at which heredocs have a quoted delimiter,
 *  whose bodies keep a backslash-newline literal. A guess can be wrong, so a
 *  caller reads them all. The joined text comes first. */
export function continuationReadings(cmd: string): string[] {
  const joined = joinContinuations(cmd);
  // `<<` can itself be split by a backslash-newline, so look in the joined text.
  if (joined === cmd || !joined.includes("<<")) return [joined];
  return [
    ...new Set([joined, keepQuotedHeredocLines(cmd, false), keepQuotedHeredocLines(cmd, true)]),
  ];
}

/** Whether the `{` at `at` opens a `${` the shell expands: the `$` before it
 *  neither is escaped nor is the second half of a `$$`. */
export function opensExpansion(text: string, at: number): boolean {
  let dollars = 0;
  while (text[at - 1 - dollars] === "$") dollars++;
  let slashes = 0;
  while (text[at - 1 - dollars - slashes] === "\\") slashes++;
  return (dollars - (slashes % 2)) % 2 === 1;
}

function read(text: string, shifts: boolean): Shared {
  const shared: Shared = {
    segments: [],
    scopeParents: [-1],
    unterminated: false,
    shifts,
    ambiguous: false,
  };
  run(text, shared, 0);
  return shared;
}

function toScan({ segments, scopeParents, unterminated }: Shared): ShellScan {
  return { segments, scopeParents, unterminated };
}

export function scanShell(cmd: string): ShellScan {
  const [scan, ...others] = continuationReadings(cmd).map(scanJoined) as [
    ShellScan,
    ...ShellScan[],
  ];
  if (others.length === 0) return scan;
  // The commands another reading finds that the first does not get a scope of
  // their own, as in scanJoined.
  const known = new Set(scan.segments.map((s) => s.clean));
  const scopeParents = [...scan.scopeParents];
  const segments = [...scan.segments];
  for (const other of others) {
    const scope = scopeParents.length;
    scopeParents.push(0);
    for (const seg of other.segments) {
      if (known.has(seg.clean)) continue;
      known.add(seg.clean);
      segments.push({ ...seg, scope, joiner: "\n" });
    }
  }
  return {
    unterminated: scan.unterminated || others.some((o) => o.unterminated),
    scopeParents,
    segments,
    readings: [...(scan.readings ?? [scan]), ...others.flatMap((o) => o.readings ?? [o])],
  };
}

function scanJoined(text: string): ShellScan {
  const shifted = read(text, true);
  if (!shifted.ambiguous) return toScan(shifted);
  const heredoc = read(text, false);
  const known = new Set(heredoc.segments.map((s) => s.clean));
  // The second reading's commands get a scope of their own, so that a
  // consumer following `cd` or assignments in scope 0 does not carry state
  // from them into the first reading's commands.
  const scope = heredoc.scopeParents.length;
  const extra = shifted.segments
    .filter((s) => !known.has(s.clean))
    .map((s): ShellSegment => ({ ...s, scope, joiner: "\n" }));
  return {
    unterminated: heredoc.unterminated,
    scopeParents: [...heredoc.scopeParents, 0],
    segments: [...heredoc.segments, ...extra],
    readings: [toScan(heredoc), toScan(shifted)],
  };
}

/** Reads the delimiter word after `<<` / `<<-` starting at `j`. Bash removes
 *  quotes and backslashes from it, as shellWords does for `heredocWords`, and
 *  any quoting at all (`'EOF'`, `"E"OF`, `E\OF`) leaves the body unexpanded.
 *  Null when a quote in it never closes, or there is no word. */
export function readHeredocWord(
  cmd: string,
  j: number,
): { word: string; quoted: boolean; end: number } | null {
  const n = cmd.length;
  let word = "";
  let quoted = false;
  while (j < n) {
    const c = cmd[j] as string;
    if (c === "'" || (c === "$" && cmd[j + 1] === "'")) {
      const ansi = c === "$";
      const start = j + (ansi ? 2 : 1);
      let k = start;
      while (k < n && cmd[k] !== "'") k += ansi && cmd[k] === "\\" ? 2 : 1;
      if (k >= n) return null;
      const body = cmd.slice(start, k);
      word += ansi ? decodeAnsiC(body) : body;
      quoted = true;
      j = k + 1;
    } else if (c === '"') {
      let k = j + 1;
      while (k < n && cmd[k] !== '"') {
        if (cmd[k] === "\\" && /["\\$`]/.test(cmd[k + 1] ?? "")) k++;
        word += cmd[k] ?? "";
        k++;
      }
      if (k >= n) return null;
      quoted = true;
      j = k + 1;
    } else if (c === "\\") {
      word += cmd[j + 1] ?? "";
      quoted = true;
      j += 2;
    } else if (/[\s;&|()<>]/.test(c)) {
      break;
    } else {
      word += c;
      j++;
    }
  }
  return word === "" && !quoted ? null : { word, quoted, end: j };
}

// Scans `cmd` into shared.segments, starting in scope `startScope`.
function run(cmd: string, shared: Shared, startScope: number): void {
  let i = 0;
  const n = cmd.length;
  let curScope = startScope;

  const enterScope = (): void => {
    shared.scopeParents.push(curScope);
    curScope = shared.scopeParents.length - 1;
  };
  const leaveScope = (): void => {
    curScope = shared.scopeParents[curScope] as number;
  };

  // Reads a `$(...)` / `<(...)` starting at its first character; returns the
  // raw inner text.
  function readSubstitution(): string {
    i += 2;
    const start = i;
    enterScope();
    const end = scan(true);
    leaveScope();
    return cmd.slice(start, end);
  }

  // Reads a backtick substitution starting at the opening backtick.
  function readBacktick(): string {
    const start = i + 1;
    let j = start;
    while (j < n && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
    if (j >= n) shared.unterminated = true;
    const inner = cmd.slice(start, Math.min(j, n)).replace(/\\`/g, "`");
    i = Math.min(j + 1, n);
    enterScope();
    run(inner, shared, curScope);
    leaveScope();
    return inner;
  }

  // Whether the `$((` at `i` is arithmetic. Bash and zsh read it as a command
  // substitution holding a subshell when the `)` that closes the inner `(` is
  // not the `))` (`$((x) ; git stash clear)` runs the second command). Quoted
  // parentheses are not delimiters, and an unbalanced one reads as a command so
  // its contents still reach the rules.
  function isArithmetic(): boolean {
    let depth = 0;
    for (let j = i + 2; j < n; j++) {
      const c = cmd[j];
      if (c === "\\") j++;
      else if (c === "'") {
        j++;
        while (j < n && cmd[j] !== "'") j++;
      } else if (c === '"') {
        j++;
        while (j < n && cmd[j] !== '"') j += cmd[j] === "\\" ? 2 : 1;
      } else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return cmd[j + 1] === ")";
    }
    return false;
  }

  // `$((...))` is arithmetic, not a command.
  function skipArithmetic(): string {
    let depth = 0;
    const start = i;
    while (i < n) {
      if (cmd[i] === "(") depth++;
      else if (cmd[i] === ")" && --depth === 0) {
        i++;
        break;
      }
      i++;
    }
    return cmd.slice(start, i);
  }

  // `$'...'`: backslash escapes can include `\'`.
  function readAnsiC(): string {
    const start = i;
    i += 2;
    while (i < n && cmd[i] !== "'") i += cmd[i] === "\\" ? 2 : 1;
    if (i >= n) shared.unterminated = true;
    i = Math.min(i + 1, n);
    return cmd.slice(start, i);
  }

  // The body of an unquoted-delimiter heredoc is expanded by the shell, so a
  // `$(...)` in it runs. Scan it as the inside of a double-quoted string.
  function expansionsIn(body: string): void {
    if (!body.includes("$(") && !body.includes("`")) return;
    const quoted = `"${body.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    run(quoted, shared, curScope);
    shared.segments.pop(); // the wrapper itself, not a command
  }

  function readHeredocBodies(pending: Heredoc[]): void {
    for (const { word, strip, expand, owner } of pending) {
      let body = "";
      while (i < n) {
        let end = cmd.indexOf("\n", i);
        if (end < 0) end = n;
        const line = cmd.slice(i, end).replace(/\r$/, "");
        i = Math.min(end + 1, n);
        if ((strip ? line.replace(/^\t+/, "") : line) === word) break;
        body += `${line}\n`;
      }
      owner?.heredocs.push({ word, body });
      if (expand) expansionsIn(body);
    }
  }

  // Scans simple commands until the end of input or, when `nested`, the `)`
  // closing a `$(`. Returns the index of that `)` (or the end of input).
  function scan(nested: boolean): number {
    let cur = "";
    let subs: string[] = [];
    let depth = 0; // bare `(` groups opened in this scan
    // Where a `<<` may shift bits: inside `(( ))`, `$[ ]`, `${ }`, an array
    // index and an array literal, whose subscripts are arithmetic
    // (`a=([1<<2]=x)`). `arith` is the depth a `((` or `=(` opened at, and
    // `expr` counts the open `${`, `$[` and `name[` of the current command.
    // These only
    // look like arithmetic (`cat x[ <<EOF` is a heredoc), so scanShell reads
    // the command both ways.
    let arith: number | null = null;
    let expr = 0;
    // Open `${`: a `#` inside is text, never a comment, as long as a `}` can
    // still close it (bash rejects a `${` that never closes).
    let braces = 0;
    const shiftHere = (): boolean => {
      if (arith === null && expr === 0) return false;
      shared.ambiguous = true;
      return shared.shifts;
    };
    // Index just past the last backslash escape: `\ ` is part of a word, so a
    // `#` right after it does not start a comment.
    let escapedUntil = -1;
    const heredocs: Heredoc[] = [];
    // `$(which git) push`: a lookup in command position names the command.
    const substitute = (inner: string): void => {
      const lookup = /^\s*$|\|\s*$/.test(cur) ? inner.match(COMMAND_LOOKUP_RE) : null;
      if (lookup) {
        cur += lookup[1];
      } else {
        cur += SUBSTITUTION;
        subs.push(inner);
      }
    };
    const flush = (joiner: ShellSegment["joiner"] = null): void => {
      const clean = cur.trim();
      if (clean) {
        const seg: ShellSegment = { clean, subs, heredocs: [], scope: curScope, joiner };
        shared.segments.push(seg);
        for (const h of heredocs) h.owner ??= seg;
      } else if (joiner !== null) {
        const previous = shared.segments.at(-1);
        if (previous && previous.joiner === null) previous.joiner = joiner;
      }
      cur = "";
      subs = [];
      if (joiner !== null) expr = 0;
    };

    while (i < n) {
      const ch = cmd[i] as string;

      if (ch === "\\") {
        cur += cmd.slice(i, i + 2);
        i += 2;
        escapedUntil = i;
      } else if (ch === "'") {
        const end = cmd.indexOf("'", i + 1);
        if (end < 0) {
          shared.unterminated = true;
          cur += cmd.slice(i);
          i = n;
        } else {
          cur += cmd.slice(i, end + 1);
          i = end + 1;
        }
      } else if (ch === '"') {
        cur += ch;
        i++;
        let closed = false;
        while (i < n) {
          const c = cmd[i] as string;
          if (c === "\\") {
            cur += cmd.slice(i, i + 2);
            i += 2;
          } else if (c === '"') {
            cur += c;
            i++;
            closed = true;
            break;
          } else if (c === "$" && cmd[i + 1] === "(" && cmd[i + 2] === "(" && isArithmetic()) {
            cur += skipArithmetic();
          } else if (c === "$" && cmd[i + 1] === "(") {
            cur += SUBSTITUTION;
            subs.push(readSubstitution());
          } else if (c === "`") {
            cur += SUBSTITUTION;
            subs.push(readBacktick());
          } else {
            cur += c;
            i++;
          }
        }
        if (!closed) shared.unterminated = true;
      } else if (ch === "$" && cmd[i + 1] === "'") {
        cur += readAnsiC();
      } else if (ch === "$" && cmd[i + 1] === "(" && cmd[i + 2] === "(" && isArithmetic()) {
        cur += skipArithmetic();
      } else if (ch === "$" && cmd[i + 1] === "(") {
        substitute(readSubstitution());
      } else if ((ch === "<" || ch === ">") && cmd[i + 1] === "(") {
        cur += `$(PSUB${subs.length})`;
        subs.push(readSubstitution());
      } else if (ch === "`") {
        substitute(readBacktick());
      } else if (
        ch === "#" &&
        escapedUntil !== i &&
        !(braces > 0 && cmd.includes("}", i)) &&
        (cur === "" || /\s$/.test(cur))
      ) {
        // A comment runs to the end of the line.
        while (i < n && cmd[i] !== "\n" && cmd[i] !== "\r") i++;
      } else if (ch === "<" && cmd[i + 1] === "<" && cmd[i + 2] === "<") {
        // A here-string, read whole so its last two `<` do not open a heredoc.
        cur += "<<<";
        i += 3;
      } else if (ch === "<" && cmd[i + 1] === "<" && !shiftHere()) {
        const strip = cmd[i + 2] === "-";
        let j = i + (strip ? 3 : 2);
        while (cmd[j] === " " || cmd[j] === "\t") j++;
        const marker = readHeredocWord(cmd, j);
        if (marker) {
          heredocs.push({ word: marker.word, strip, expand: !marker.quoted });
          cur += cmd.slice(i, marker.end);
          i = marker.end;
        } else {
          cur += "<<";
          i += 2;
        }
      } else if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        flush("\n");
        i += ch === "\r" && cmd[i + 1] === "\n" ? 2 : 1;
        if (heredocs.length > 0) readHeredocBodies(heredocs.splice(0));
      } else if (ch === ";") {
        flush(";");
        i++;
      } else if (ch === "&") {
        // `&&` and a lone `&` separate commands; `>&`, `<&`, `&>` do not.
        if (cmd[i + 1] === "&") {
          flush("&&");
          i += 2;
        } else if (cmd[i - 1] === ">" || cmd[i - 1] === "<" || cmd[i + 1] === ">") {
          cur += ch;
          i++;
        } else {
          flush("&");
          i++;
        }
      } else if (ch === "|" && cmd[i + 1] === "|") {
        flush("||");
        i += 2;
      } else if (ch === "|" && cmd[i - 1] !== ">") {
        flush("|");
        i++;
      } else if (ch === "(") {
        if ((cmd[i + 1] === "(" || cmd[i - 1] === "=") && arith === null) arith = depth;
        flush();
        depth++;
        enterScope();
        i++;
      } else if (ch === ")") {
        flush();
        if (depth > 0) {
          depth--;
          leaveScope();
          if (arith !== null && depth <= arith) arith = null;
        } else if (nested) {
          const close = i;
          i++;
          return close;
        }
        i++;
      } else {
        if (ch === "{" && cmd[i - 1] === "$") {
          expr++;
          if (opensExpansion(cmd, i)) braces++;
        } else if (ch === "[" && /[\w$]/.test(cmd[i - 1] ?? "")) expr++;
        else if ((ch === "}" || ch === "]") && expr > 0) expr--;
        if (ch === "}" && braces > 0) braces--;
        cur += ch;
        i++;
      }
    }
    flush();
    while (depth-- > 0) leaveScope();
    if (nested) shared.unterminated = true;
    return n;
  }

  scan(false);
}

/** Splits one segment on unquoted `|`. */
export function splitPipes(clean: string): string[] {
  const stages: string[] = [];
  let cur = "";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i] as string;
    if (ch === "\\") {
      cur += clean.slice(i, i + 2);
      i++;
    } else if (ch === "'" || ch === '"') {
      // In `$'...'` a backslash can escape the closing quote.
      const escapes = ch === '"' || clean[i - 1] === "$";
      let j = i + 1;
      while (j < clean.length && clean[j] !== ch) j += escapes && clean[j] === "\\" ? 2 : 1;
      cur += clean.slice(i, j + 1);
      i = j;
    } else if (ch === "|") {
      stages.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  stages.push(cur);
  return stages.map((s) => s.trim()).filter(Boolean);
}

/** Marks a redirection operator among the words (so a quoted "<" is not one). */
export const OP = "\u0000";

const ANSI_C_SIMPLE: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\u0007",
  b: "\b",
  e: "\u001b",
  E: "\u001b",
  f: "\f",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

// Decodes the inside of `$'...'`.
function decodeAnsiC(body: string): string {
  return body.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|(.))/gs,
    (_m, hex, u4, u8, oct, simple) => {
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      if (u4 || u8) return String.fromCodePoint(Number.parseInt(u4 ?? u8, 16));
      if (oct) return String.fromCharCode(Number.parseInt(oct, 8));
      return ANSI_C_SIMPLE[simple] ?? simple;
    },
  );
}

/** Splits a simple command into words: quotes removed, redirection operators
 *  separated and prefixed with OP. `quoted`, when given, gets one entry per
 *  word: whether a quote or a backslash was in it. */
export function shellWords(stage: string, quoted?: boolean[]): string[] {
  const text = joinContinuations(stage);
  const words: string[] = [];
  let cur = "";
  let active = false; // a word is in progress (an empty quoted word counts)
  let quoting = false;
  // Where in `cur` a `$` the shell expands sits, and whether a quote or a
  // backslash has come since the last character. The quotes are removed, so
  // a name they ended (`$S'ash'`, `"$S"ash`) is braced to keep it apart from
  // the text after it: `${S}ash`, not the variable `Sash`.
  let live = -1;
  let cut = false;
  let braces = 0; // open `${`: a `#` inside is text, not a comment
  const add = (s: string, expands = false): void => {
    if (cut && /^\w/.test(s)) {
      const name = /\$([A-Za-z_]\w*)$/.exec(cur);
      if (name && name.index === live) cur = `${cur.slice(0, live)}\${${name[1]}}`;
    }
    if (s) cut = false;
    if (expands) live = cur.length;
    cur += s;
    active = true;
  };
  const push = (): void => {
    if (active) {
      words.push(cur);
      quoted?.push(quoting);
    }
    cur = "";
    active = false;
    quoting = false;
    live = -1;
    cut = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (/\s/.test(ch)) {
      push();
    } else if (ch === "#" && !active && !(braces > 0 && text.includes("}", i))) {
      break; // a comment: the rest of the line is not part of the command
    } else if (ch === "\\") {
      cut = true;
      quoting = true;
      add(text[i + 1] ?? "");
      i++;
    } else if (ch === "$" && text[i + 1] === "'") {
      let j = i + 2;
      while (j < text.length && text[j] !== "'") j += text[j] === "\\" ? 2 : 1;
      cut = true;
      quoting = true;
      add(decodeAnsiC(text.slice(i + 2, j)));
      i = j;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      cut = true;
      quoting = true;
      add(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end;
    } else if (ch === '"' || (ch === "$" && text[i + 1] === '"')) {
      // `$"..."` is a locale-translated string, which reads as its text.
      if (ch === "$") i++;
      active = true;
      cut = true;
      quoting = true;
      i++;
      while (i < text.length && text[i] !== '"') {
        const escaped = text[i] === "\\" && /["\\$`]/.test(text[i + 1] ?? "");
        if (escaped) i++;
        add(text[i] ?? "", !escaped && text[i] === "$");
        i++;
      }
      cut = true;
    } else if (ch === "<" || ch === ">") {
      // A leading fd (`2>`) or `&` (`&>`) belongs to the operator.
      const prefix = /^(?:\d+|&)$/.test(cur) ? cur : "";
      if (prefix) {
        cur = "";
        active = false;
      } else {
        push();
      }
      const op = text.slice(i).match(/^(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/)?.[0] ?? ch;
      words.push(`${OP}${prefix}${op}`);
      quoted?.push(false);
      i += op.length - 1;
    } else {
      if (ch === "{" && opensExpansion(text, i)) braces++;
      else if (ch === "}" && braces > 0) braces--;
      add(ch, ch === "$");
    }
  }
  push();
  return words;
}

export interface ParsedShellCommand {
  /** Leading `NAME=value` assignments, also through env/sudo/etc. */
  env: Record<string, string>;
  /** Basename of the command word; "" when the stage is only assignments. */
  word: string;
  args: string[];
  /** Operands of input redirections (`< file`). */
  reads: string[];
  /** Delimiter words of heredocs (`<<WORD`) attached to this command. */
  heredocWords: string[];
  /** Operands of here-strings (`<<< text`). */
  hereStrings: string[];
  /** The command runs under `xargs`, so stdin can add arguments. */
  viaXargs: boolean;
  /** `xargs` is told to split or place its input its own way (`-0`, `-d`,
   *  `-I`, `-a`, `-E`), so the added arguments are not the piped words. */
  xargsReshapes: boolean;
  /** How many input words (`-n`) or lines (`-L`, `-l`) `xargs` passes to each
   *  command it runs; null when one command gets them all. The size is NaN
   *  when it cannot be read (`-n $N`). */
  xargsBatch: { by: "words" | "lines"; size: number } | null;
  /** Directories a wrapper moves into first (`env -C DIR`, `sudo -D DIR`), in order. */
  chdirs: string[];
  /** `env -S` split one word of the text into several of the command's, so a
   *  rule that reads the text does not see the command. */
  resplit: boolean;
  /** The first word the shell looks up as an alias, past keywords and
   *  assignments and before any wrapper is removed (`sudo ls`): the words from
   *  it on, the assignments in front of it, and whether it was quoted or
   *  escaped, which keeps the shell from looking it up. */
  lead: { words: string[]; env: Record<string, string>; quoted: boolean };
}

const KEYWORDS = new Set([
  "!",
  "{",
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "coproc",
]);
// Wrapper commands and the options of theirs that take a separate value. The
// names are matched in lower case: macOS and Windows resolve `SUDO` to sudo.
const WRAPPER_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--chdir"],
  // env reads its value flags in clusters; parseShellCommand handles them.
  env: [],
  // The shell keyword (`time -p`) and /usr/bin/time.
  time: ["-o", "-f", "--output", "--format"],
  caffeinate: ["-t", "-w"],
  command: [],
  exec: ["-a"],
  builtin: [],
  nohup: [],
  nice: ["-n"],
  ionice: ["-c", "-n", "-p"],
  stdbuf: ["-i", "-o", "-e"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  gtimeout: ["-s", "-k", "--signal", "--kill-after"],
  unbuffer: [],
  setsid: [],
  "sandbox-exec": ["-f", "-n", "-p", "-D"],
  // macOS `script [-q] [-t time] FILE COMMAND...` and Linux `script -c COMMAND FILE`.
  script: [
    "-t",
    "-T",
    "-B",
    "-E",
    "-I",
    "-O",
    "-o",
    "-m",
    "--log-io",
    "--echo",
    "--log-in",
    "--log-out",
    "--log-timing",
    "--output-limit",
    "--logging-format",
  ],
  // `flock FILE COMMAND...` and `flock FILE -c COMMAND`.
  flock: ["-w", "-E", "--wait", "--timeout", "--conflict-exit-code", "--start", "--length"],
  // watch runs its words through `sh -c`; `-x` runs them as they are.
  watch: ["-n", "-q", "-s", "--interval", "--equexit", "--shotsdir"],
  xargs: [
    "-I",
    "-n",
    "-P",
    "-L",
    "-d",
    "-a",
    "-E",
    "-s",
    "-J",
    "-R",
    "-S",
    "--max-args",
    "--max-procs",
    "--max-chars",
    "--delimiter",
    "--arg-file",
  ],
  xcrun: ["--sdk", "-sdk", "--toolchain", "-toolchain"],
  arch: ["-arch", "-d", "-e"],
};

// A replace string (`-I`, `-J`, `-i`), a NUL or custom delimiter (`-0`, `-d`),
// an input file (`-a`) or an end-of-input word (`-E`, `-e`).
function xargsReshapes(flag: string): boolean {
  if (flag.startsWith("--")) {
    return /^--(?:null|replace|arg-file|delimiter|eof)(?:=|$)/.test(flag);
  }
  for (const ch of flag.slice(1)) {
    if ("0IJadEei".includes(ch)) return true;
    if ("LnPRsS".includes(ch)) return false; // the rest of the word is its value
  }
  return false;
}

// The batch an xargs flag sets: `-n N`, `--max-args=N`, `-L N`, `-l[N]` and
// `--max-lines[=N]`, also inside a cluster (`-tn1`). Undefined for any other flag.
function xargsBatchFlag(
  flag: string,
  next: string | undefined,
): ParsedShellCommand["xargsBatch"] | undefined {
  const size = (value: string | undefined): number =>
    value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
  const long = flag.match(/^--max-(args|lines)(?:=(.*))?$/s);
  if (long) {
    if (long[1] === "args") return { by: "words", size: size(long[2] ?? next) };
    return { by: "lines", size: long[2] === undefined ? 1 : size(long[2]) };
  }
  if (flag.startsWith("--")) return undefined;
  for (let k = 1; k < flag.length; k++) {
    const ch = flag[k] as string;
    const rest = flag.slice(k + 1);
    if (ch === "n") return { by: "words", size: size(rest || next) };
    if (ch === "L") return { by: "lines", size: size(rest || next) };
    if (ch === "l") return { by: "lines", size: rest ? size(rest) : 1 };
    if ("IPRsSdaEJei".includes(ch)) return undefined; // the rest is its value
  }
  return undefined;
}

// Wrappers whose short options group in one word (`watch -bn 2`, `xargs -tI {}`):
// the first one that takes a value ends the group, with the value attached
// or in the next word.
const CLUSTER_WRAPPERS = new Set([
  "watch",
  "flock",
  "script",
  "setsid",
  "unbuffer",
  "gtimeout",
  "sandbox-exec",
  "xargs",
]);

function clusterWidth(wrapper: string, flag: string, valueFlags: string[]): number {
  if (!CLUSTER_WRAPPERS.has(wrapper) || !/^-[A-Za-z]{2}/.test(flag)) return 1;
  for (let k = 1; k < flag.length; k++) {
    const ch = flag[k] as string;
    if (!/[A-Za-z]/.test(ch)) return 1;
    if (valueFlags.includes(`-${ch}`)) return k === flag.length - 1 ? 2 : 1;
  }
  return 1;
}

// `script -c CMD` and `flock -c CMD` run CMD through `sh -c`. Short options
// without a value may share the word (`script -qc CMD`, `flock -xc CMD`).
const COMMAND_FLAG_RE: Record<string, RegExp> = {
  script: /^-[aeFfkqrdp]*c(.*)$/s,
  flock: /^-[sexnouF]*c(.*)$/s,
};

// The command `script -c` or `flock -c` runs, and how many words the flag
// takes; null for any other flag.
function commandFlag(
  wrapper: string,
  flag: string,
  next: string | undefined,
): { command: string | undefined; width: number } | null {
  const re = COMMAND_FLAG_RE[wrapper];
  const m = re ? (flag.match(re) ?? flag.match(/^--command(?:=(.*))?$/s)) : null;
  if (!m) return null;
  return m[1] ? { command: m[1], width: 1 } : { command: next, width: 2 };
}

// Wrappers with one operand before the command: timeout's duration, the file
// script logs to and the file flock locks.
const OPERAND_WRAPPERS = new Set(["timeout", "gtimeout", "script", "flock"]);
const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Reads one pipeline stage: assignments, wrappers and shell keywords in front
 *  of the command are skipped, and redirections can sit anywhere. */
// The command word without its directory. A `/` inside a `{a,b}` list belongs
// to one of the words the list expands to (`{git,push,origin,fix/x}`), not to
// the path of the command.
function commandBasename(word: string): string {
  if (!word.includes("{")) return basename(word);
  let depth = 0;
  let cut = 0;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    else if (ch === "/" && depth === 0) cut = i + 1;
  }
  return word.slice(cut);
}

export function parseShellCommand(stage: string): ParsedShellCommand {
  const words: string[] = [];
  const reads: string[] = [];
  const heredocWords: string[] = [];
  const hereStrings: string[] = [];
  const rawQuoted: boolean[] = [];
  const quoted: boolean[] = [];
  const raw = shellWords(stage, rawQuoted);
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i] as string;
    if (!w.startsWith(OP)) {
      words.push(w);
      quoted.push(rawQuoted[i] ?? false);
      continue;
    }
    const op = w.slice(1).replace(/^(?:\d+|&)/, "");
    const operand = raw[i + 1];
    const plain = operand !== undefined && !operand.startsWith(OP) ? operand : undefined;
    if (op === "<") {
      i++;
      if (plain !== undefined) reads.push(plain);
    } else if (op === "<<" || op === "<<-") {
      i++;
      if (plain !== undefined) heredocWords.push(plain);
    } else if (op === "<<<") {
      i++;
      if (plain !== undefined) hereStrings.push(plain);
    } else if (op !== "<>") {
      i++; // output redirection: not an argument
    }
  }

  const env: Record<string, string> = {};
  let viaXargs = false;
  let reshapes = false;
  let batch: ParsedShellCommand["xargsBatch"] = null;
  let resplit = false;
  const chdirs: string[] = [];
  let lead: ParsedShellCommand["lead"] | null = null;
  let i = 0;
  while (i < words.length) {
    const t = words[i] as string;
    if (KEYWORDS.has(t)) {
      i++;
      continue;
    }
    const assignment = t.match(ASSIGNMENT_RE);
    if (assignment) {
      env[assignment[1] as string] = assignment[2] ?? "";
      i++;
      continue;
    }
    lead ??= { words: words.slice(i), env: { ...env }, quoted: quoted[i] ?? false };
    const wrapper = basename(t).toLowerCase();
    const valueFlags = WRAPPER_VALUE_FLAGS[wrapper];
    if (!valueFlags) break;
    if (wrapper === "xargs") viaXargs = true;
    i++;
    // timeout's duration, script's log file and flock's lock file follow the
    // options; script and flock read options after it too (`flock FILE -c CMD`).
    let operand = OPERAND_WRAPPERS.has(wrapper);
    let script: string | undefined;
    let direct = false;
    while (i < words.length) {
      const flag = words[i] as string;
      if (!flag.startsWith("-")) {
        if (!operand) break;
        operand = false;
        i++;
        if (wrapper === "timeout" || wrapper === "gtimeout") break;
        continue;
      }
      if (flag === "--") {
        i += operand ? 2 : 1;
        break;
      }
      if (wrapper === "xargs" && xargsReshapes(flag)) reshapes = true;
      if (wrapper === "xargs") batch = xargsBatchFlag(flag, words[i + 1]) ?? batch;
      const command = commandFlag(wrapper, flag, words[i + 1]);
      if (command) {
        script = command.command;
        i += command.width;
        continue;
      }
      if (wrapper === "watch" && /^(?:-[bcCegprtw]*x|--exec)$/.test(flag)) direct = true;
      // env reads its short flags in clusters (`-iC DIR`, `-vu NAME`, `-vS 'cmd'`):
      // the first one that takes a value ends the cluster, with the value
      // attached to it or in the next word.
      const valued =
        wrapper === "env"
          ? (flag.match(/^-[iv0]*([uCSP])(.*)$/s) ??
            flag.match(/^--(split-string|chdir|unset)(?:=(.*))?$/s))
          : null;
      if (valued) {
        const separate = valued[2] === undefined || (valued[2] === "" && !flag.includes("="));
        const value = separate ? words[i + 1] : valued[2];
        const kind = valued[1] as string;
        // `env -S 'git push'` splits its value into words that env reads again.
        if ((kind === "S" || kind === "split-string") && value !== undefined) {
          const parts = shellWords(value.replaceAll("\\_", " ")).filter((w) => !w.startsWith(OP));
          words.splice(i, separate ? 2 : 1, ...parts);
          resplit = true;
          continue;
        }
        // `env -C DIR` runs the command in DIR.
        if ((kind === "C" || kind === "chdir") && value !== undefined) chdirs.push(value);
        i += separate ? 2 : 1;
        continue;
      }
      // `sudo -D DIR` / `sudo --chdir=DIR` run the command in DIR.
      const chdir =
        wrapper !== "sudo"
          ? undefined
          : flag === "-D" || flag === "--chdir"
            ? words[i + 1]
            : flag.match(/^--chdir=(.*)$/s)?.[1];
      if (chdir !== undefined) chdirs.push(chdir);
      // Linux script's `-t` takes its value only in the same word (`-tFILE`).
      const optional = wrapper === "script" && flag === "-t" && words[i + 1]?.startsWith("-");
      i += valueFlags.includes(flag) ? (optional ? 1 : 2) : clusterWidth(wrapper, flag, valueFlags);
    }
    if (wrapper === "watch" && !direct && i < words.length) script = words.slice(i).join(" ");
    // The command string runs as a script of its own, the way `sh -c` runs one.
    if (script !== undefined) words.splice(i, words.length - i, "sh", "-c", script);
  }
  return {
    env,
    word: i < words.length ? commandBasename(words[i] as string) : "",
    args: words.slice(i + 1),
    reads,
    heredocWords,
    hereStrings,
    viaXargs,
    xargsReshapes: reshapes,
    xargsBatch: batch,
    chdirs,
    resplit,
    lead: lead ?? { words: [], env: { ...env }, quoted: false },
  };
}
