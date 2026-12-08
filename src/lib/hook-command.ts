// Single source of truth for "is this string a cc-settings-managed hook command?"
//
// Consolidated from three prior implementations that disagreed on lib/:
//   - settings-merge.ts:262-282 (accepted ~/.claude/src/)
//   - light-profile.ts:169 (accepted /.claude/src/hooks/ | /.claude/src/scripts/)
//   - audit-hooks.ts:100 (accepted scripts|hooks|lib)
//
// The canonical definition is (scripts|hooks) ONLY. lib/ files are support
// modules, not hooks — tightened to reduce the trusted surface.

import { isUtf8 } from "node:buffer";
import { basename } from "node:path";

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
export const SHELL_SEGMENT_SEP_RE = /[ \t]*(?:;|&&|\|\||\r?\n|\r|\u2028|\u2029)[ \t]*/;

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
  /^[ \t\n]*(?:(?:[^ \t\n]*\/)?which|command[ \t]+-v|type[ \t]+-[pP]|whence[ \t]+-p)[ \t]+([A-Za-z0-9_.+-]+)[ \t\n]*$/;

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
  /** The `( )` or `{ }` group piped into this command, or into the group it
   *  runs in (`(a; b) | c`, `(a) | { b; c; }`), also past a stage between: the
   *  segments from index `from` up to, not including, `to` of the same
   *  ShellScan.segments, substitution bodies included. Unset in the combined
   *  segments of a scan with `readings`; read each reading. */
  feed?: SegmentRange;
  /** This segment starts a stage fed by a group in the same scope. */
  pipedIn?: true;
  /** Array literals selected by the caller, kept as data in the parent stage. */
  arrays?: Array<{ name: string; text: string }>;
  /** The command runs inside a `$(...)` or backtick substitution, so its
   *  stdout becomes text of the enclosing command instead of output. */
  captured?: true;
}

export interface SegmentRange {
  from: number;
  to: number;
}

interface SubshellBoundary extends SegmentRange {
  scope: number;
  joiner: NonNullable<ShellSegment["joiner"]>;
}

export interface ShellScan {
  /** Every simple command, substitution bodies included, in source order.
   *  When `readings` is set, the commands of the first reading followed by
   *  those only the second one has, in a scope of their own: enough for a rule
   *  that judges one command at a time, and meaningless as a sequence. */
  segments: ShellSegment[];
  /** `scopeParents[s]` is the scope that contains scope `s` (-1 for 0). */
  scopeParents: number[];
  /** Operators following closed subshells, at the enclosing list level. */
  subshellBoundaries: SubshellBoundary[];
  /** A quote or substitution never closed. */
  unterminated: boolean;
  /** An ANSI-C control escape, a NUL, or a CR-sensitive heredoc delimiter. */
  ambiguousForm: boolean;
  /** The caller's maximum nesting was reached before the scan finished. */
  nestingExceeded?: true;
  /** The command with each line continuation this reading removed: the text
   *  the shell parses, as far as the scan can tell. */
  text: string;
  /** Set when a `<<` sits where it may shift bits (`(( ))`, `$[ ]`, `${ }`,
   *  an array index or literal): the scan with every such `<<` as a heredoc, then the scan
   *  with every one as a shift. Neither is trusted alone: a shift read as a
   *  heredoc swallows the lines after it, and a heredoc read as a shift has its
   *  body scanned as commands, where a quote can swallow them too. A `$((`
   *  whose `))` is split by a line continuation is read the same two ways: as
   *  a command substitution in the first scan, as arithmetic in the second. A
   *  rule that follows state from one command to the next reads each of them. */
  readings?: [ShellScan, ShellScan];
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
  subshellBoundaries: SubshellBoundary[];
  unterminated: boolean;
  ambiguousForm: boolean;
  resolveCommandLookups: boolean;
  arrayAssignment?: (prefix: string) => string | undefined;
  maxNesting?: number;
  nestingExceeded?: true;
  nesting: number;
  /** How many `$(...)` / backtick substitutions enclose the text being read. */
  capturing: number;
  /** Read a `<<` in an arithmetic-looking place as a shift, not a heredoc,
   *  and a `$((` whose `))` is split by a line continuation as arithmetic. */
  shifts: boolean;
  /** The command holds such a `<<` or `$((`. */
  ambiguous: boolean;
  /** See ShellScan.text. */
  text: string;
}

/** `text` as bash reads it before it splits words: a line continuation (an
 *  unescaped backslash, then a newline) is removed outside single quotes, in
 *  double quotes included, and kept as text inside `'...'`, `$'...'` and
 *  comments. `\\` before a newline is an escaped backslash, so the newline
 *  stays and ends the command. */
export function joinContinuations(text: string): string {
  if (!text.includes("\\")) return text;
  const n = text.length;
  let out = "";
  let from = 0;
  let quote = "";
  for (let i = 0; i < n; ) {
    const c = text[i] as string;
    if (quote === "'") {
      if (c === "'") quote = "";
      i++;
    } else if (c === "\\") {
      const k = quote === "$'" ? 0 : continuationAt(text, i);
      if (k > 0) {
        out += text.slice(from, i);
        i += k;
        from = i;
      } else {
        i += 2;
      }
    } else if (quote === "$'") {
      if (c === "'") quote = "";
      i++;
    } else if (quote === '"') {
      if (c === '"') quote = "";
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
      i++;
    } else if (c === "$" && text[i + 1] === "'") {
      quote = "$'";
      i += 2;
    } else if (c === "#" && (i === 0 || /[ \t\n;&|()<>]/.test(text[i - 1] as string))) {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? n : nl;
    } else {
      i++;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

/** The length of the line continuation at `p` (a backslash, then a newline
 *  or CRLF), or 0. */
export function continuationAt(text: string, p: number): number {
  return text[p] === "\\" && text[p + 1] === "\n" ? 2 : 0;
}

/** The heredoc body line that starts at `from`, without its line break, the
 *  index past that break, and where each line continuation it removed starts.
 *  In the body of an unquoted delimiter a backslash-newline joins two lines,
 *  as it does outside quotes (`\\` before the newline is an escaped backslash,
 *  not a join); a quoted delimiter keeps every line as it is. */
export function heredocLine(
  text: string,
  from: number,
  joins: boolean,
): { line: string; next: number; joined: number[] } {
  let line = "";
  let p = from;
  const joined: number[] = [];
  for (;;) {
    const nl = text.indexOf("\n", p);
    const piece = text.slice(p, nl < 0 ? text.length : nl);
    p = nl < 0 ? text.length : nl + 1;
    if (joins && nl >= 0 && /(?<!\\)(?:\\\\)*\\$/.test(piece)) {
      joined.push(nl - 1);
      line += piece.slice(0, -1);
      continue;
    }
    return { line: line + piece, next: p, joined };
  }
}

export function isHeredocEnd(line: string, word: string, strip: boolean): boolean {
  return (strip ? line.replace(/^\t+/, "") : line) === word;
}

/** The inside of a backtick substitution as the shell runs it. Before the
 *  inner text's own quotes and comments are read, a backslash before another
 *  backslash, a backtick or `$` quotes that character, and a line
 *  continuation is removed, inside inner single quotes too. */
export function decodeBacktick(raw: string): string {
  return raw.replace(/\\(\n|[\\`$])/g, (_m, c: string) => (c === "\n" ? "" : c));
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

type ScanOptions = Partial<
  Pick<Shared, "resolveCommandLookups" | "arrayAssignment" | "maxNesting">
>;
const NESTING_LIMIT = Symbol();

function read(text: string, shifts: boolean, options: ScanOptions): Shared {
  const shared: Shared = {
    ...options,
    segments: [],
    scopeParents: [-1],
    subshellBoundaries: [],
    unterminated: false,
    ambiguousForm: text.includes("\0"),
    resolveCommandLookups: options.resolveCommandLookups ?? true,
    nesting: 0,
    capturing: 0,
    shifts,
    ambiguous: false,
    text,
  };
  try {
    shared.text = run(text, shared, 0);
  } catch (err) {
    if (err !== NESTING_LIMIT) throw err;
    shared.nestingExceeded = true;
  }
  return shared;
}

// A `{` or `}` that starts a command is a group's reserved word.
const BLOCK_OPEN = /^(?:\{(?:[ \t]+|$))+/;
const BLOCK_CLOSE = /^\}(?:[ \t]|$)/;

function toScan({
  segments,
  scopeParents,
  subshellBoundaries,
  unterminated,
  ambiguousForm,
  nestingExceeded,
  text,
}: Shared): ShellScan {
  if (nestingExceeded)
    return {
      segments: [],
      scopeParents: [-1],
      subshellBoundaries: [],
      unterminated: true,
      ambiguousForm,
      nestingExceeded,
      text,
    };
  return { segments, scopeParents, subshellBoundaries, unterminated, ambiguousForm, text };
}

export function scanShell(cmd: string, options: ScanOptions = {}): ShellScan {
  const shifted = read(cmd, true, options);
  if (!shifted.ambiguous || shifted.nestingExceeded) return toScan(shifted);
  const heredoc = read(cmd, false, options);
  if (heredoc.nestingExceeded) return toScan(heredoc);
  const known = new Set(heredoc.segments.map((s) => s.clean));
  // The second reading's commands get a scope of their own, so that a
  // consumer following `cd` or assignments in scope 0 does not carry state
  // from them into the first reading's commands.
  const scope = heredoc.scopeParents.length;
  const extra = shifted.segments
    .filter((s) => !known.has(s.clean))
    .map(
      ({ feed: _feed, pipedIn: _pipedIn, ...s }): ShellSegment => ({ ...s, scope, joiner: "\n" }),
    );
  return {
    unterminated: heredoc.unterminated,
    ambiguousForm: heredoc.ambiguousForm || shifted.ambiguousForm,
    text: heredoc.text,
    scopeParents: [...heredoc.scopeParents, 0],
    subshellBoundaries: heredoc.subshellBoundaries,
    segments: [...heredoc.segments, ...extra],
    readings: [toScan(heredoc), toScan(shifted)],
  };
}

/** Reads the delimiter word after `<<` / `<<-` starting at `j`. Bash removes
 *  quotes and backslashes from it, as shellWords does for `heredocWords`, and
 *  any quoting at all (`'EOF'`, `"E"OF`, `E\OF`) leaves the body unexpanded.
 *  A backslash-newline outside single quotes is removed and quotes nothing;
 *  `joins` holds where each one starts. Null when a quote in it never closes,
 *  or there is no word. */
export function readHeredocWord(
  cmd: string,
  j: number,
): { word: string; quoted: boolean; end: number; joins: number[]; ambiguousForm: boolean } | null {
  const n = cmd.length;
  let word = "";
  let quoted = false;
  let ambiguousForm = false;
  const joins: number[] = [];
  // The index past the line continuations from `p` on, each one recorded.
  const pass = (p: number): number => {
    let q = p;
    for (let k = continuationAt(cmd, q); k > 0; k = continuationAt(cmd, q)) {
      joins.push(q);
      q += k;
    }
    return q;
  };
  while (j < n) {
    const c = cmd[j] as string;
    // `$\<newline>'EOF'` is `$'EOF'`: bash removes the continuation first.
    let next = j + 1;
    while (c === "$" && continuationAt(cmd, next) > 0) next += continuationAt(cmd, next);
    const ansi = c === "$" && cmd[next] === "'";
    if (c === "'" || ansi) {
      const start = ansi ? pass(j + 1) + 1 : j + 1;
      let k = start;
      while (k < n && cmd[k] !== "'") k += ansi && cmd[k] === "\\" ? 2 : 1;
      if (k >= n) return null;
      const body = cmd.slice(start, k);
      ambiguousForm ||= ansi && hasAnsiControlEscape(body);
      word += ansi ? decodeAnsiC(body) : body;
      quoted = true;
      j = k + 1;
    } else if (c === '"') {
      let k = j + 1;
      while (k < n && cmd[k] !== '"') {
        if (continuationAt(cmd, k) > 0) {
          k = pass(k);
          continue;
        }
        if (cmd[k] === "\\" && /["\\$`]/.test(cmd[k + 1] ?? "")) k++;
        word += cmd[k] ?? "";
        k++;
      }
      if (k >= n) return null;
      quoted = true;
      j = k + 1;
    } else if (continuationAt(cmd, j) > 0) {
      j = pass(j);
    } else if (c === "\\") {
      word += cmd[j + 1] ?? "";
      quoted = true;
      j += 2;
    } else if (/[ \t\n;&|()<>]/.test(c)) {
      break;
    } else {
      word += c;
      j++;
    }
  }
  return word === "" && !quoted
    ? null
    : { word, quoted, end: j, joins, ambiguousForm: ambiguousForm || /[\r\0]/.test(word) };
}

// The characters whose scanner branches look past a line continuation after them.
const OPERATOR_START = new Set(["$", "<", ">", "&", "|", "(", "{"]);
// Word characters that every scanner branch but the last passes over.
const PLAIN_RUN = /[\w./:@%+,=-]+/y;

// Scans `text` into shared.segments, starting in scope `startScope`. Returns
// `text` with the line continuations it stepped over removed.
function run(text: string, shared: Shared, startScope: number, heredocBody = false): string {
  // Bash removes a backslash-newline (a line continuation) where it reads it:
  // outside single quotes, comments and quoted heredoc bodies. The scanner
  // steps over each one it reaches and records it, and reads the characters
  // on either side through `skip` and `back`. Removing them from `cmd` instead
  // would copy the text once per continuation.
  const cmd = text;
  const n = cmd.length;
  // Whether a `}` can still close an open `${` is `i <= lastBrace`: searching
  // the rest of the text at each operator would make the scan quadratic.
  const lastBrace = cmd.lastIndexOf("}");
  let i = 0;
  let curScope = startScope;
  // The line continuations stepped over, by the index just past each one, and
  // their starts in increasing order.
  const joins = new Map<number, number>();
  const starts: number[] = [];
  let joinCount = 0; // joins.size, read once per character
  const join = (start: number): void => {
    const end = start + continuationAt(cmd, start);
    if (joins.has(end)) return;
    joinCount++;
    joins.set(end, start);
    starts.push(start);
    // The scan records them in order; keep textOf's search sound if not.
    if (start < (starts.at(-2) ?? -1)) starts.sort((a, b) => a - b);
  };
  // The first index from `p` on that is not a line continuation. Only for a
  // `p` that starts a character in unquoted or double-quoted text.
  const skip = (p: number): number => {
    if (cmd[p] !== "\\") return p;
    let q = p;
    while (continuationAt(cmd, q) > 0) {
      join(q);
      q += continuationAt(cmd, q);
    }
    return q;
  };
  // The character before `p`, past the line continuations stepped over.
  const back = (p: number): number => {
    if (joinCount === 0) return p - 1;
    let q = p;
    for (let start = joins.get(q); start !== undefined; start = joins.get(q)) q = start;
    return q - 1;
  };
  const before = (p: number): string | undefined => cmd[back(p)];
  // `cmd` from `from` to `to` without the line continuations stepped over.
  const textOf = (from: number, to: number): string => {
    let out = "";
    let last = from;
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((starts[mid] as number) < from) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < starts.length && (starts[k] as number) < to; k++) {
      const start = starts[k] as number;
      out += cmd.slice(last, start);
      last = start + continuationAt(cmd, start);
    }
    return out + cmd.slice(last, Math.max(last, to));
  };
  // Whether the `{` at `p` opens a `${` (opensExpansion, past continuations).
  const opens = (p: number): boolean => {
    if (joinCount === 0) return opensExpansion(cmd, p);
    let prefix = "";
    for (let q = back(p); cmd[q] === "$" || cmd[q] === "\\"; q = back(q)) prefix = cmd[q] + prefix;
    return opensExpansion(`${prefix}{`, prefix.length);
  };

  const enterScope = (): void => {
    if (shared.maxNesting !== undefined && ++shared.nesting > shared.maxNesting)
      throw NESTING_LIMIT;
    shared.scopeParents.push(curScope);
    curScope = shared.scopeParents.length - 1;
  };
  const leaveScope = (): void => {
    if (shared.maxNesting !== undefined) shared.nesting--;
    curScope = shared.scopeParents[curScope] as number;
  };

  // Reads a `$(...)` / `<(...)` whose `(` is at `open`; returns the inner text.
  // `capture` is false for `<(...)`, whose output a command reads as a file.
  function readSubstitution(open: number, capture = true): string {
    i = open + 1;
    const start = i;
    enterScope();
    if (capture) shared.capturing++;
    const end = scan(true);
    if (capture) shared.capturing--;
    leaveScope();
    return textOf(start, end);
  }

  // Reads a backtick substitution starting at the opening backtick; returns
  // the inner text as its own scan joins it.
  function readBacktick(): string {
    const start = i + 1;
    let j = start;
    while (j < n && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
    if (j >= n) shared.unterminated = true;
    const inner = decodeBacktick(cmd.slice(start, Math.min(j, n)));
    i = Math.min(j + 1, n);
    enterScope();
    shared.capturing++;
    const joined = run(inner, shared, curScope);
    shared.capturing--;
    leaveScope();
    return joined;
  }

  // Whether the `$((` whose second `(` is at `from` is arithmetic. Bash and zsh
  // read it as a command substitution holding a subshell when the `)` that
  // closes the inner `(` is not the `))` (`$((x) ; git stash clear)` runs the
  // second command). Quoted parentheses are not delimiters, and an unbalanced
  // one reads as a command so its contents still reach the rules.
  function isArithmetic(from: number): boolean {
    let depth = 0;
    for (let j = from; j < n; j++) {
      const c = cmd[j];
      if (c === "\\") j++;
      else if (c === "'") {
        j++;
        while (j < n && cmd[j] !== "'") j++;
      } else if (c === '"') {
        j++;
        while (j < n && cmd[j] !== '"') j += cmd[j] === "\\" ? 2 : 1;
      } else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) {
        if (cmd[j + 1] === ")") return true;
        // `)\<newline>)` closes arithmetic in bash, unless `j` sits in a
        // heredoc body, where the continuation is text: read it both ways.
        let q = j + 1;
        while (continuationAt(cmd, q) > 0) q += continuationAt(cmd, q);
        if (q === j + 1 || cmd[q] !== ")") return false;
        shared.ambiguous = true;
        return shared.shifts;
      }
    }
    return false;
  }

  // `$((...))` is arithmetic, not a command.
  function skipArithmetic(): string {
    let depth = 0;
    const start = i;
    while (i < n) {
      if (continuationAt(cmd, i) > 0) {
        i = skip(i);
        continue;
      }
      if (cmd[i] === "(") depth++;
      else if (cmd[i] === ")" && --depth === 0) {
        i++;
        break;
      }
      i++;
    }
    return textOf(start, i);
  }

  // `$'...'` whose quote is at `quote`: backslash escapes can include `\'`.
  function readAnsiC(quote: number): string {
    const start = i;
    i = quote + 1;
    while (i < n && cmd[i] !== "'") i += cmd[i] === "\\" ? 2 : 1;
    if (!shared.ambiguousForm) {
      const body = cmd.slice(quote + 1, i);
      shared.ambiguousForm = hasAnsiControlEscape(body) || decodeAnsiC(body).includes("\0");
    }
    if (i >= n) shared.unterminated = true;
    i = Math.min(i + 1, n);
    return textOf(start, i);
  }

  // The body of an unquoted-delimiter heredoc is expanded by the shell, so a
  // `$(...)` in it runs. Scan it as the inside of a double-quoted string.
  function expansionsIn(body: string): void {
    if (!body.includes("$(") && !body.includes("`")) return;
    run(body, shared, curScope, true);
  }

  function readExpandedText(subs: string[], heredoc: boolean): string {
    let cur = heredoc ? "" : '"';
    if (!heredoc) i++;
    while (i < n) {
      if (cmd[i] === "\\") i = skip(i);
      if (i >= n) break;
      const c = cmd[i] as string;
      const next = c === "$" ? skip(i + 1) : i + 1;
      if (c === "\\" && (!heredoc || /[\\$`]/.test(cmd[i + 1] ?? ""))) {
        cur += cmd.slice(i, i + 2);
        i += 2;
      } else if (c === '"' && !heredoc) {
        i++;
        return cur + c;
      } else if (c === "$" && cmd[next] === "(") {
        const inner = skip(next + 1);
        if (cmd[inner] === "(" && isArithmetic(inner)) cur += skipArithmetic();
        else {
          cur += SUBSTITUTION;
          subs.push(readSubstitution(next));
        }
      } else if (c === "`") {
        cur += SUBSTITUTION;
        subs.push(readBacktick());
      } else {
        cur += c;
        i++;
      }
    }
    if (!heredoc) shared.unterminated = true;
    return cur;
  }

  function readHeredocBodies(pending: Heredoc[]): void {
    for (const { word, strip, expand, owner } of pending) {
      let body = "";
      while (i < n) {
        const { line, next, joined } = heredocLine(cmd, i, expand);
        for (const start of joined) join(start);
        i = next;
        if (isHeredocEnd(line, word, strip)) break;
        shared.ambiguousForm ||=
          line.includes("\r") && isHeredocEnd(line.replaceAll("\r", ""), word, strip);
        body += `${line}\n`;
      }
      owner?.heredocs.push({ word, body });
      if (expand) expansionsIn(body);
    }
  }

  // Scans simple commands until the end of input or, when `nested`, the `)`
  // closing a `$(`. Returns the index of that `)` (or the end of input).
  function scan(nested: boolean, arrayBody = false): number {
    let cur = "";
    let subs: string[] = [];
    let arrays: ShellSegment["arrays"];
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
    // Open `${`, innermost last: a `#` inside is text, never a comment, as
    // long as a `}` can still close it (bash rejects a `${` that never closes).
    // `true` marks bash 5.3's `${ cmd; }` and `${|cmd;}`, which hold commands.
    const braces: boolean[] = [];
    const inWordBraces = (): boolean => braces.at(-1) === false && i <= lastBrace;
    const shiftHere = (): boolean => {
      if (arith === null && expr === 0) return false;
      shared.ambiguous = true;
      return shared.shifts;
    };
    // Index just past the last backslash escape: `\ ` is part of a word, so a
    // `#` right after it does not start a comment.
    let escapedUntil = -1;
    // The index of the character after `i`, past line continuations. Only where
    // the character at `i` is unquoted or double-quoted text, not a backslash.
    const after = (): number => (cmd[i + 1] === "\\" ? skip(i + 1) : i + 1);
    const heredocs: Heredoc[] = [];
    // `$(which git) push`: a lookup in command position names the command.
    const substitute = (inner: string): void => {
      const lookup =
        shared.resolveCommandLookups && /^[ \t]*$|\|[ \t]*$/.test(cur)
          ? inner.match(COMMAND_LOOKUP_RE)
          : null;
      if (lookup) {
        cur += lookup[1];
      } else {
        cur += SUBSTITUTION;
        subs.push(inner);
      }
    };
    // Where the segments of the command in progress start; each open `(` and
    // `{` group, with the group piped into it; the group `)` just closed; and
    // the group piped into the command being read.
    let from = shared.segments.length;
    const groups: Array<{ from: number; feed: SegmentRange | null }> = [];
    let closed: { range: SegmentRange; scope: number } | null = null;
    let pending: SegmentRange | null = null;
    let continuesSubshell = false;
    const feedHere = (): SegmentRange | null => pending ?? groups.at(-1)?.feed ?? null;
    const flush = (joiner: ShellSegment["joiner"] = null, continues = false): void => {
      const clean = cur.replace(/^[ \t]+|[ \t]+$/g, "");
      let piped: SegmentRange | null = null;
      if (closed && joiner !== null && !arrayBody) {
        shared.subshellBoundaries.push({ ...closed.range, scope: closed.scope, joiner });
      }
      if (clean && (!arrayBody || depth > 0)) {
        const feed = feedHere();
        const seg: ShellSegment = { clean, subs, heredocs: [], scope: curScope, joiner };
        if (arrays !== undefined) seg.arrays = arrays;
        if (feed) seg.feed = feed;
        if (shared.capturing > 0) seg.captured = true;
        if (pending) seg.pipedIn = true;
        shared.segments.push(seg);
        for (const h of heredocs) h.owner ??= seg;
        const open = BLOCK_OPEN.exec(clean)?.[0];
        if (open) {
          for (const brace of open) if (brace === "{") groups.push({ from, feed });
        } else if (BLOCK_CLOSE.test(clean)) {
          const top = groups.pop();
          if (top) piped = { from: top.from, to: shared.segments.length };
        }
        piped ??= closed?.range ?? feed;
      } else if (joiner !== null && !arrayBody) {
        const previous = shared.segments.at(-1);
        if (!closed && previous?.scope === curScope && previous.joiner === null) {
          previous.joiner = joiner;
        }
        piped = closed?.range ?? null;
      }
      if (clean || joiner !== null) {
        pending = joiner === "|" ? piped : null;
        closed = null;
      }
      from = shared.segments.length;
      cur = "";
      subs = [];
      arrays = undefined;
      continuesSubshell = continues;
      if (joiner !== null) expr = 0;
    };
    const linebreak = /(?:[ \t]|\\\r?\n)*(?:#[^\n]*)?\r?\n/y;
    const flushListOperator = (joiner: "|" | "&&" | "||", end: number, pipeAndEnd = end): void => {
      linebreak.lastIndex = pipeAndEnd;
      // An empty newline flush would clear the feed from the closed subshell.
      const continues = closed !== null && linebreak.test(cmd);
      flush(joiner, continues);
      i = continues ? pipeAndEnd : end;
    };

    while (i < n) {
      // Checked inline: this runs once per character.
      if (cmd[i] === "\\") {
        const from = i;
        i = skip(i);
        if (escapedUntil === from) escapedUntil = i;
        if (i >= n) break;
      }
      // A run of characters that no branch below treats specially joins the
      // word whole, so the scan takes one step per run, not per character.
      PLAIN_RUN.lastIndex = i;
      if (PLAIN_RUN.test(cmd)) {
        cur += cmd.slice(i, PLAIN_RUN.lastIndex);
        i = PLAIN_RUN.lastIndex;
        continue;
      }
      const ch = cmd[i] as string;
      // The characters on either side, past line continuations, for the
      // branches that look at them. Computed once: this runs per character.
      const next = cmd[i + 1] === "\\" && OPERATOR_START.has(ch) ? after() : i + 1;
      const prev = joinCount === 0 ? cmd[i - 1] : before(i);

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
        cur += readExpandedText(subs, false);
      } else if (ch === "$" && cmd[next] === "'") {
        cur += readAnsiC(next);
      } else if (
        ch === "$" &&
        cmd[next] === "(" &&
        cmd[skip(next + 1)] === "(" &&
        isArithmetic(skip(next + 1))
      ) {
        cur += skipArithmetic();
      } else if (ch === "$" && cmd[next] === "(") {
        substitute(readSubstitution(next));
      } else if ((ch === "<" || ch === ">") && cmd[next] === "(") {
        cur += `$(PSUB${subs.length})`;
        subs.push(readSubstitution(next, false));
      } else if (ch === "`") {
        substitute(readBacktick());
      } else if (
        ch === "#" &&
        escapedUntil !== i &&
        !(braces.length > 0 && i <= lastBrace) &&
        (cur === "" || /[ \t]$/.test(cur))
      ) {
        // A comment runs to the end of the line.
        while (i < n && cmd[i] !== "\n" && !(cmd[i] === "\r" && cmd[i + 1] === "\n")) i++;
      } else if (ch === "<" && cmd[next] === "<" && cmd[skip(next + 1)] === "<") {
        // A here-string, read whole so its last two `<` do not open a heredoc.
        cur += "<<<";
        i = skip(next + 1) + 1;
      } else if (ch === "<" && cmd[next] === "<" && !shiftHere()) {
        const second = next;
        const strip = cmd[skip(second + 1)] === "-";
        let j = skip(strip ? skip(second + 1) + 1 : second + 1);
        while (cmd[j] === " " || cmd[j] === "\t") j = skip(j + 1);
        const marker = readHeredocWord(cmd, j);
        if (marker) {
          shared.ambiguousForm ||= marker.ambiguousForm;
          for (const start of marker.joins) join(start);
          heredocs.push({ word: marker.word, strip, expand: !marker.quoted });
          cur += textOf(i, marker.end);
          i = marker.end;
        } else {
          cur += "<<";
          i = second + 1;
        }
      } else if (ch === "\n" || (ch === "\r" && cmd[i + 1] === "\n")) {
        if (continuesSubshell && !/[^ \t]/.test(cur)) cur = "";
        else flush("\n");
        i += ch === "\r" ? 2 : 1;
        if (heredocs.length > 0) readHeredocBodies(heredocs.splice(0));
      } else if ((ch === ";" || ch === "&" || ch === "|") && inWordBraces()) {
        // `${x:-a;b}`: inside a `${` an operator is part of the word.
        cur += ch;
        i++;
      } else if (ch === ";") {
        flush(";");
        i++;
      } else if (ch === "&") {
        // `&&` and a lone `&` separate commands; `>&`, `<&`, `&>` do not.
        if (cmd[next] === "&") {
          flushListOperator("&&", next + 1);
        } else if (prev === ">" || prev === "<" || cmd[next] === ">") {
          cur += ch;
          i++;
        } else {
          flush("&");
          i++;
        }
      } else if (ch === "|" && cmd[next] === "|") {
        flushListOperator("||", next + 1);
      } else if (ch === "|" && prev !== ">") {
        flushListOperator("|", i + 1, cmd[next] === "&" ? next + 1 : i + 1);
      } else if (ch === "(") {
        const name = prev === "=" ? shared.arrayAssignment?.(cur) : undefined;
        if (name !== undefined) {
          const start = ++i;
          enterScope();
          const end = scan(true, true);
          leaveScope();
          arrays ??= [];
          arrays.push({ name, text: textOf(start, end) });
          continue;
        }
        if ((cmd[next] === "(" || prev === "=") && arith === null) arith = depth;
        const feed = feedHere();
        flush();
        depth++;
        groups.push({ from: shared.segments.length, feed });
        pending = null;
        enterScope();
        i++;
      } else if (ch === ")") {
        flush();
        if (depth > 0) {
          depth--;
          closed = {
            range: { from: groups.pop()?.from ?? 0, to: shared.segments.length },
            scope: curScope,
          };
          leaveScope();
          if (arith !== null && depth <= arith) arith = null;
        } else if (nested) {
          const close = i;
          i++;
          return close;
        }
        i++;
      } else {
        if (ch === "{" && prev === "$") {
          expr++;
          if (joinCount === 0 ? opensExpansion(cmd, i) : opens(i)) {
            braces.push(/[ \t\n|]/.test(cmd[next] ?? ""));
          }
        } else if (ch === "[" && /[\w$]/.test(prev ?? "")) expr++;
        else if ((ch === "}" || ch === "]") && expr > 0) expr--;
        if (ch === "}") braces.pop();
        cur += ch;
        i++;
      }
    }
    flush();
    while (depth-- > 0) leaveScope();
    if (nested) shared.unterminated = true;
    return n;
  }

  if (heredocBody) readExpandedText([], true);
  else scan(false);
  return textOf(0, n);
}

/** Splits one segment on unquoted `|`. */
export function splitPipes(clean: string): string[] {
  const stages: string[] = [];
  let cur = "";
  // Open `${`, innermost last, as the scanner keeps them: a `|` inside one is
  // part of the word, except in bash 5.3's `${ cmd; }` and `${|cmd;}` (true).
  const braces: boolean[] = [];
  const lastBrace = clean.lastIndexOf("}");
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
    } else if (ch === "|" && !(braces.at(-1) === false && i <= lastBrace)) {
      stages.push(cur);
      cur = "";
    } else {
      if (ch === "{" && clean[i - 1] === "$" && opensExpansion(clean, i)) {
        braces.push(/[ \t\n|]/.test(clean[i + 1] ?? ""));
      } else if (ch === "}") braces.pop();
      cur += ch;
    }
  }
  stages.push(cur);
  return stages.map((s) => s.replace(/^[ \t]+|[ \t]+$/g, "")).filter(Boolean);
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
function hasAnsiControlEscape(body: string): boolean {
  return /(?:^|[^\\])(?:\\\\)*\\c/.test(body);
}

function decodeAnsiC(body: string): string {
  return body.replace(
    /((?:\\(?:x[0-9a-fA-F]{1,2}|[0-7]{1,3}))+)|\\(?:u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|(.))/gs,
    (_m, bytes: string | undefined, u4, u8, simple) => {
      if (bytes) {
        const legacy = bytes.replace(/\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (_b, hex, oct) =>
          String.fromCharCode(hex ? Number.parseInt(hex, 16) : Number.parseInt(oct, 8) & 0xff),
        );
        return legacy.replace(
          /[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}/g,
          (utf8) => {
            const buffer = Buffer.from(utf8, "latin1");
            return isUtf8(buffer) ? buffer.toString("utf8") : utf8;
          },
        );
      }
      if (u4 || u8) return String.fromCodePoint(Number.parseInt(u4 ?? u8, 16));
      return ANSI_C_SIMPLE[simple] ?? simple;
    },
  );
}

/** Splits a simple command into words: quotes removed, redirection operators
 *  separated and prefixed with OP. `quoted`, when given, gets one entry per
 *  word: whether a quote or a backslash was in it. `expanded` records whether
 *  the word contains a shell expansion beginning with a dollar sign.
 *  `offsets` locates those expansions and an unquoted leading tilde.
 *  `expansionQuotes` records whether each expansion is double-quoted.
 *  `spans` marks each word in the text after line continuations are joined. */
export function shellWords(
  stage: string,
  quoted?: boolean[],
  expanded?: boolean[],
  offsets?: number[][],
  expansionQuotes?: (Map<number, boolean> | undefined)[],
  spans?: Array<{ start: number; end: number }>,
): string[] {
  const text = joinContinuations(stage);
  const words: string[] = [];
  let cur = "";
  let active = false; // a word is in progress (an empty quoted word counts)
  let quoting = false;
  let expansion = false;
  let positions: number[] | undefined;
  let quotes: Map<number, boolean> | undefined;
  // Where in `cur` a `$` the shell expands sits, and whether a quote or a
  // backslash has come since the last character. The quotes are removed, so
  // a name they ended (`$S'ash'`, `"$S"ash`) is braced to keep it apart from
  // the text after it: `${S}ash`, not the variable `Sash`.
  let live = -1;
  let cut = false;
  let braces = 0; // open `${`: a `#` inside is text, not a comment
  let start = 0;
  const lastBrace = text.lastIndexOf("}");
  const add = (s: string, expands = false, next = "", doubleQuoted = false): void => {
    if (cut && /^\w/.test(s)) {
      const name = /\$([A-Za-z_]\w*)$/.exec(cur);
      if (name && name.index === live) cur = `${cur.slice(0, live)}\${${name[1]}}`;
    }
    if (s) cut = false;
    if (expands) {
      live = cur.length;
      if ((expanded || offsets || expansionQuotes) && /[\w{([*@$?!#-]/.test(next)) {
        expansion = true;
        if (offsets) {
          positions ??= [];
          positions.push(live);
        }
        if (expansionQuotes) {
          quotes ??= new Map();
          quotes.set(live, doubleQuoted);
        }
      }
    }
    cur += s;
    active = true;
  };
  const push = (end: number): void => {
    if (active) {
      words.push(cur);
      quoted?.push(quoting);
      expanded?.push(expansion);
      offsets?.push(positions ?? []);
      expansionQuotes?.push(quotes);
      spans?.push({ start, end });
    }
    cur = "";
    active = false;
    quoting = false;
    expansion = false;
    positions = undefined;
    quotes = undefined;
    live = -1;
    cut = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (!active) start = i;
    if (/[ \t\n]/.test(ch)) {
      push(i);
    } else if (ch === "#" && !active && !(braces > 0 && i <= lastBrace)) {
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
        add(text[i] ?? "", !escaped && text[i] === "$", text[i + 1], true);
        i++;
      }
      cut = true;
    } else if (ch === "<" || ch === ">") {
      // A leading fd (`2>`) or `&` (`&>`) belongs to the operator.
      const prefix = /^(?:\d+|&)$/.test(cur) ? cur : "";
      if (prefix) {
        active = false;
      }
      push(i);
      const op = text.slice(i).match(/^(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/)?.[0] ?? ch;
      words.push(`${OP}${prefix}${op}`);
      quoted?.push(false);
      expanded?.push(false);
      offsets?.push([]);
      expansionQuotes?.push(undefined);
      spans?.push({ start: i - prefix.length, end: i + op.length });
      i += op.length - 1;
    } else {
      if (offsets && !active && ch === "~" && /[/ \t\n]|^$/.test(text[i + 1] ?? ""))
        positions = [0];
      if (ch === "{" && opensExpansion(text, i)) braces++;
      else if (ch === "}" && braces > 0) braces--;
      add(ch, ch === "$", text[i + 1]);
    }
  }
  push(text.length);
  return words;
}

export interface ParsedShellCommand {
  /** Leading `NAME=value` assignments, also through env/sudo/etc. */
  env: Record<string, string>;
  /** Basename of the command word; "" when the stage is only assignments. */
  word: string;
  args: string[];
  /** Whether each argument contains a shell expansion beginning with a dollar sign. */
  expandedArgs: boolean[];
  /** Operands of input redirections (`< file`). */
  reads: string[];
  /** File operands of output redirections (`> file`, `>> file`, etc.). */
  writes: string[];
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

// 1Password CLI options that take a value and may come before the subcommand.
const OP_GLOBAL_VALUE_FLAGS = new Set([
  "--account",
  "--config",
  "--encoding",
  "--format",
  "--session",
]);

/** For `op [flags] run [flags] -- CMD...` starting at `words[at]`, the index of
 *  CMD; -1 when the words are not an `op run` that runs a command. */
export function opRunCommandStart(words: string[], at: number): number {
  const dash = words.indexOf("--", at + 1);
  if (dash === -1) return -1;
  for (let k = at + 1; k < dash; k++) {
    const w = words[k] as string;
    if (OP_GLOBAL_VALUE_FLAGS.has(w)) k++;
    else if (!w.startsWith("-")) return w.toLowerCase() === "run" ? dash + 1 : -1;
  }
  return -1;
}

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

export function parseShellCommand(
  stage: string,
  offsets?: { args: number[][]; writes: number[][]; rawArgs?: (string | undefined)[] },
  expansions?: { args: (Map<number, boolean> | undefined)[]; commandQuoted?: boolean },
): ParsedShellCommand {
  const words: string[] = [];
  const reads: string[] = [];
  const writes: string[] = [];
  const heredocWords: string[] = [];
  const hereStrings: string[] = [];
  const rawQuoted: boolean[] = [];
  const rawExpanded: boolean[] = [];
  const quoted: boolean[] = [];
  const expanded: boolean[] = [];
  const rawOffsets = offsets && [];
  const wordOffsets: number[][] = [];
  const rawQuotes = expansions && [];
  const wordQuotes: (Map<number, boolean> | undefined)[] = [];
  const spans: { start: number; end: number }[] | undefined = offsets?.rawArgs && [];
  const rawArgs: (string | undefined)[] = [];
  const raw = shellWords(stage, rawQuoted, rawExpanded, rawOffsets, rawQuotes, spans);
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i] as string;
    if (!w.startsWith(OP)) {
      words.push(w);
      quoted.push(rawQuoted[i] ?? false);
      expanded.push(rawExpanded[i] ?? false);
      if (offsets) wordOffsets.push(rawOffsets?.[i] ?? []);
      const span = spans?.[i];
      if (span) rawArgs.push(stage.slice(span.start, span.end));
      if (expansions) wordQuotes.push(rawQuotes?.[i]);
      continue;
    }
    const op = w.slice(1).replace(/^(?:\d+|&)/, "");
    const operand = raw[i + 1];
    const operandOffsets = rawOffsets?.[i + 1];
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
    } else {
      if (op !== "<>") i++; // output redirection: not an argument
      if (
        plain !== undefined &&
        (op === ">" ||
          op === ">>" ||
          op === ">|" ||
          op === "<>" ||
          (w === `${OP}>&` && !/^(?:\d+-?|-)$/.test(plain)))
      ) {
        writes.push(plain);
        offsets?.writes.push(operandOffsets ?? []);
      }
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
    if (wrapper === "op" || wrapper === "op.exe") {
      const start = opRunCommandStart(words, i);
      if (start === -1) break;
      i = start;
      continue;
    }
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
          if (spans) rawArgs.splice(i, separate ? 2 : 1, ...parts.map(() => undefined));
          if (expansions) quoted.splice(i, separate ? 2 : 1, ...parts.map(() => false));
          expanded.splice(
            i,
            separate ? 2 : 1,
            ...parts.map(() => expanded[i] || (separate && expanded[i + 1]) || false),
          );
          if (offsets) wordOffsets.splice(i, separate ? 2 : 1, ...parts.map(() => []));
          if (expansions) wordQuotes.splice(i, separate ? 2 : 1, ...parts.map(() => undefined));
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
    if (script !== undefined) {
      words.splice(i, words.length - i, "sh", "-c", script);
      if (spans) rawArgs.splice(i, rawArgs.length - i, undefined, undefined, undefined);
      if (expansions) quoted.splice(i, quoted.length - i, false, false, false);
      expanded.splice(i, expanded.length - i, false, false, false);
      if (offsets) wordOffsets.splice(i, wordOffsets.length - i, [], [], []);
      if (expansions) wordQuotes.splice(i, wordQuotes.length - i, undefined, undefined, undefined);
    }
  }
  if (offsets) offsets.args = wordOffsets.slice(i + 1, words.length);
  if (offsets?.rawArgs) offsets.rawArgs = rawArgs.slice(i + 1);
  if (expansions) {
    expansions.args = wordQuotes.slice(i + 1, words.length);
    expansions.commandQuoted = quoted[i] ?? false;
  }
  return {
    env,
    word: i < words.length ? commandBasename(words[i] as string) : "",
    args: words.slice(i + 1),
    expandedArgs: expanded.slice(i + 1, words.length),
    reads,
    writes,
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

export function expandShellParameter(
  word: string,
  lookup: (name: string, assignsDefault: boolean) => string | undefined | null,
  onExpansion?: (value: string, start: number, end: number) => void,
): string | null {
  const reference = /\$\{([A-Za-z_]\w*)([^{}]*)\}|\$([A-Za-z_]\w*)/g;
  if (/[$`]/.test(word.replace(reference, ""))) return null;
  let unresolved = false;
  const out = word.replace(reference, (raw, braced, modifier = "", bare, start: number) => {
    const value = lookup(braced ?? bare, modifier.startsWith(":="));
    const defaultWord = /^:[-=]([^$`]*)$/.exec(modifier)?.[1];
    let expanded: string | undefined;
    if (value !== null) {
      if (defaultWord !== undefined) expanded = value || defaultWord;
      else if (modifier === "") expanded = value ?? "";
      else if (value !== undefined) {
        const removal = /^([#%])([A-Za-z0-9_./-]*)$/.exec(modifier);
        const slice = /^:([0-9]+):([0-9]+)$/.exec(modifier);
        if (removal) {
          const literal = removal[2] ?? "";
          expanded =
            removal[1] === "#" && value.startsWith(literal)
              ? value.slice(literal.length)
              : removal[1] === "%" && value.endsWith(literal)
                ? value.slice(0, value.length - literal.length)
                : value;
        } else if (slice) {
          const offset = Number(slice[1]);
          expanded = value.slice(offset, offset + Number(slice[2]));
        }
      }
    }
    if (expanded === undefined) unresolved = true;
    else onExpansion?.(expanded, start, start + raw.length);
    return expanded ?? raw;
  });
  return unresolved ? null : out;
}

export const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "csh", "tcsh", "fish"]);

// The script a shell's `-c` runs: the first operand after the options, as in
// `bash -c -- '...'`, `bash -c -e '...'`, `bash -c -o pipefail '...'`.
export function shellCommandString(
  c: Pick<ParsedShellCommand, "word" | "args">,
): string | undefined {
  if (!SHELLS.has(c.word)) return undefined;
  const at = c.args.findIndex((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
  if (at < 0) return undefined;
  let j = at + 1;
  while (j < c.args.length && /^[-+]/.test(c.args[j] as string)) {
    const t = c.args[j] as string;
    j += /^[-+][oO]$/.test(t) ? 2 : 1;
    if (t === "--") break;
  }
  return c.args[j];
}
