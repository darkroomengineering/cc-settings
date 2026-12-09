#!/usr/bin/env bun
// Safety Net — PreToolUse hook that blocks destructive Bash commands.
// Port of scripts/safety-net.sh.
//
// Decision protocol (identical to bash):
//   exit 0                → ALLOW (silent)
//   exit 0 + JSON stdout  → ASK — permissionDecision "ask" for a push to main or
//                           master; a block anywhere in the command wins over it
//   exit 2 + JSON stdout  → BLOCK — {"decision":"block","reason":"[Safety Net] ..."}
//   exit 1 + stderr       → unexpected internal error; fails CLOSED (the
//                           "onFailure": "block" wiring in config/40-hooks.json
//                           only fires on exit codes other than 0 and 2)
//
// hooks/dispatch.ts calls main(io) in-process: io.block ends the run as a block, and
// any other throw becomes a block with the same fail-closed reason.
//
// Empty or missing input is not an error: exit 0.
//
// Reads tool_input.command from the stdin JSON payload (see
// docs/hooks-reference.md "Tool Input").
//
// CC_SAFETY_GH_LOGIN overrides the GitHub login that counts as "your own
// account" for outside-org gh writes (set it to skip the `gh api user` lookup;
// the tests use it). Defined-but-empty means "no personal login": only the org
// is allowed. Hooks run as `bun --no-env-file`, so a project .env cannot set it.
// CC_SAFETY_TEST_CRASH makes the hook throw, to exercise the fail-closed path.

import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  continuationAt,
  decodeBacktick,
  expandShellParameter,
  heredocLine,
  isHeredocEnd,
  joinContinuations,
  OP,
  opensExpansion,
  opRunCommandStart,
  type ParsedShellCommand,
  PROCESS_SUBSTITUTION_RE,
  parseShellCommand,
  readHeredocWord,
  type SegmentRange,
  SHELLS,
  type ShellScan,
  type ShellSegment,
  SUBSTITUTION,
  safetyNetAllow,
  scanShell,
  shellCommandString,
  shellWords,
  splitPipes,
} from "../lib/hook-command.ts";
import { type HookIO, processIO } from "../lib/hook-runtime.ts";
import { claudePath, isoNow } from "../lib/platform.ts";
import { PRIVATE_KEY_HEADER, redactSecrets, SLACK_TOKEN } from "../lib/redact.ts";

const HOOK_VERSION = "1.0.0";
const LOG_FILE = claudePath("safety-net.log");

// --- Utilities ------------------------------------------------------------
//
// Secret redaction lives in src/lib/redact.ts (canonical, shared with
// codex.ts and log-bash.ts).

async function logBlocked(cmd: string, reason: string): Promise<void> {
  const redacted = redactSecrets(cmd);
  const timestamp = isoNow();
  let cwd = "unknown";
  try {
    cwd = process.cwd();
  } catch {
    // cwd was removed; the decision still stands
  }
  const line = `${JSON.stringify({
    timestamp,
    command: redacted.replace(/\n/g, " "),
    reason,
    cwd,
    version: HOOK_VERSION,
  })}\n`;
  try {
    await mkdir(dirname(LOG_FILE), { recursive: true });
    await appendFile(LOG_FILE, line);
  } catch {
    // never let logging failure block the decision
  }
}

class BlockDecision extends Error {
  constructor(
    public readonly reason: string,
    public readonly command: string,
  ) {
    super(reason);
    this.name = "BlockDecision";
  }
}

let allowedChecks = new Set<string>();
let plainRmInvocation = false;
const pendingForceChecks = new Map<string, { reason: string; cmd: string }>();

// A forced push is known by the segment it was typed in and its git arguments:
// the text rule reads it from the segment or from a reading rebuilt from it, and
// the push rule clears it from that segment's parsed command. The segment keeps
// a proven-safe push from clearing the same push read inside a wrapper the
// parser does not unwrap (`watch '... git push --force ...'; git push --force`).
function forceCheckKey(segment: string, args: string[]): string {
  return JSON.stringify([segment, args]);
}

function block(reason: string, cmd?: string): never;
function block(reason: string, cmd: string, checkId: string | undefined): void;
function block(reason: string, cmd = "", checkId?: string): void {
  if (checkId !== undefined && allowedChecks.has(checkId)) return;
  throw new BlockDecision(reason, cmd);
}

function ask(reason: string, checkId?: string): void {
  if (checkId === undefined || !allowedChecks.has(checkId)) pendingAsks.push(reason);
}

// --- Rule: rm -rf detection -----------------------------------------------

// Quote-aware tokenizer: groups double/single-quoted spans into a single
// token (dequoted) instead of splitting on the whitespace inside them, so
// `rm -rf "$HOME/Library/Application Support"` reads as ONE target token
// instead of three naive whitespace-split fragments that lose the real path.
function tokenizeArgs(args: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = args.length;
  while (i < n) {
    while (i < n && /[ \t]/.test(args[i] as string)) i++;
    if (i >= n) break;
    let tok = "";
    while (i < n && !/[ \t]/.test(args[i] as string)) {
      const c = args[i] as string;
      if (c === '"' || c === "'") {
        const quote = c;
        i++;
        const start = i;
        while (i < n && args[i] !== quote) i++;
        tok += args.slice(start, i);
        if (i < n) i++; // skip closing quote
      } else {
        tok += c;
        i++;
      }
    }
    tokens.push(tok);
  }
  return tokens;
}

function extractRmTargets(args: string, literal = false): string[] {
  const targets: string[] = [];
  let optionsEnded = false;
  for (const raw of tokenizeArgs(args)) {
    const token = literal ? raw : raw.trim();
    if (!token) continue;
    if (optionsEnded) {
      targets.push(token);
      continue;
    }
    if (token === "--") {
      optionsEnded = true;
      continue;
    }
    // Short flags (-rf, -r, -f)
    if (/^-[a-zA-Z]+$/.test(token)) continue;
    // Known long flags
    if (
      token === "--recursive" ||
      token === "--force" ||
      token === "--interactive" ||
      token === "--one-file-system" ||
      token === "--no-preserve-root" ||
      token === "--preserve-root" ||
      token === "--verbose" ||
      token.startsWith("--interactive=")
    ) {
      continue;
    }
    targets.push(token);
  }
  return targets;
}

// Six literal forms of "the user's home dir" that rm -rf must reject. Used
// both for the explicit BLOCK list (equality) and the ALLOW list (startsWith).
// biome-ignore lint/suspicious/noTemplateCurlyInString: bash var string
const HOME_PATH_PREFIXES = ["$HOME", "${HOME}"] as const;

function isExactHomePath(target: string): boolean {
  for (const p of HOME_PATH_PREFIXES) {
    if (target === p || target === `${p}/` || target === `${p}/*`) return true;
  }
  return false;
}

// Known build-artifact directories that are always safe to rm -rf. Hoisted
// to module scope since it's identical across every occurrence analyzed.
const ALLOWED_RM_BASES = new Set([
  "node_modules",
  ".next",
  "dist",
  ".turbo",
  "build",
  ".cache",
  "__pycache__",
  ".pytest_cache",
  "coverage",
]);

function analyzeRmPortion(rmPortion: string, cmd: string, dirs?: readonly (string | null)[]): void {
  // Need to detect recursive + force. The flags may be combined (-rf), split
  // (-r -f), or long (--recursive / --force).
  const hasRecursive =
    /[ \t]-[a-zA-Z]*[rR]/.test(` ${rmPortion}`) ||
    /[ \t]--recursive([ \t]|$)/.test(` ${rmPortion}`);
  const hasForce =
    /[ \t]-[a-zA-Z]*[fF]/.test(` ${rmPortion}`) || /[ \t]--force([ \t]|$)/.test(` ${rmPortion}`);

  if (!hasRecursive || !hasForce) return;

  const cwd = rmBaseDir();
  const repo = !plainRmInvocation && cwd !== null && dirs ? repoLocation(cwd) : null;
  if (repo && dirs?.includes(null)) {
    block("rm -rf with an unsafe chained repo command or directory", cmd);
  }
  const chain = repo && dirs ? { repo, dirs } : undefined;
  if (chain && !/^(?:[^'"\\]|'[^']*'|"[^"]*")*$/.test(rmPortion))
    block("rm -rf with unresolved chained repo arguments", cmd);
  const targets = extractRmTargets(rmPortion, chain !== undefined);
  if (targets.length === 0) block("rm -rf with no clear target path", cmd);
  for (const target of targets) analyzeRmTarget(target, cmd, cwd, chain);
}

function repoRmCheckId(target: string): string | undefined {
  if (!plainRmInvocation) return undefined;
  if (/[$`*?[{]/.test(target) || target.startsWith("~")) return undefined;
  const words = shellWords(target);
  if (words.length !== 1) return undefined;
  const cwd = rmBaseDir();
  const repo = cwd === null ? null : repoLocation(cwd);
  if (repo === null || cwd === null) return undefined;
  const absolute = resolve(cwd, words[0] as string);
  if (!absolute.startsWith(`${repo.top}${sep}`)) return undefined;
  try {
    let componentPath = isAbsolute(words[0] as string) ? sep : cwd;
    for (const component of (words[0] as string).split(sep)) {
      if (!component || component === ".") continue;
      if (component === "..") componentPath = dirname(componentPath);
      else {
        componentPath = join(componentPath, component);
        if (lstatSync(componentPath, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
      }
    }
    for (let path = absolute; path !== repo.top; path = dirname(path)) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
    }
  } catch {
    return undefined;
  }
  return "rm-repo-target";
}

function chainedRepoRmPath(
  target: string,
  dir: string | null,
  repo: NonNullable<ReturnType<typeof repoLocation>>,
): string | null {
  if (/[*?[{()<>]/.test(target)) return null;
  const prefix = `${repo.top}${sep}`;
  const literal = sep === "/" ? target : target.replaceAll("/", sep);
  const path = isAbsolute(literal) ? literal : dir === null ? "" : `${dir}${sep}${literal}`;
  if (!path.startsWith(prefix)) return null;
  let componentPath = repo.top;
  const dotGit = join(repo.top, ".git");
  // Git writes a linked gitdir as a long path; the cwd or the target can carry
  // a Windows 8.3 short name (`RUNNER~1`, `GIT~1`). Compare in native long
  // form. Only a confirmed-missing path falls back to its spelling; any other
  // resolution failure throws into the catch below, which blocks.
  const longForm = (p: string): string => {
    try {
      return realpathSync.native(p).toLowerCase();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return p.toLowerCase();
      throw error;
    }
  };
  try {
    const gitDir = longForm(repo.gitDir);
    const dotGitLong = longForm(dotGit);
    for (const component of path.slice(prefix.length).split(sep)) {
      if (!component || component === ".") continue;
      if (component === "..") {
        if (componentPath === repo.top) return null;
        componentPath = dirname(componentPath);
        continue;
      }
      componentPath = join(componentPath, component);
      // Before resolving: realpath follows links, and one to an unreachable
      // share would stall the hook.
      if (lstatSync(componentPath, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      const long = longForm(componentPath);
      if (
        componentPath.toLowerCase() === dotGit.toLowerCase() ||
        componentPath.toLowerCase() === repo.gitDir.toLowerCase() ||
        long === gitDir ||
        long === dotGitLong
      )
        return null;
    }
    if (
      componentPath === repo.top ||
      repo.gitDir.toLowerCase().startsWith(`${componentPath.toLowerCase()}${sep}`) ||
      gitDir.startsWith(`${longForm(componentPath)}${sep}`)
    )
      return null;
  } catch {
    return null;
  }
  return componentPath;
}

function analyzeRmTarget(
  target: string,
  cmd: string,
  cwd: string | null,
  chain?: {
    repo: NonNullable<ReturnType<typeof repoLocation>>;
    dirs: readonly (string | null)[];
  },
): void {
  // ALWAYS BLOCK: dangerous root/home/cwd paths.
  if (target === "/" || target === "/*") block("rm -rf targeting root filesystem", cmd);
  if (target === "~" || target === "~/" || target === "~/*")
    block("rm -rf targeting home directory", cmd);
  if (target === "." || target === "./") block("rm -rf targeting current directory", cmd);
  if (target === ".." || target === "../") block("rm -rf targeting parent directory", cmd);
  if (isExactHomePath(target)) {
    block("rm -rf targeting home directory", cmd);
  }

  // Shell expansion cannot be resolved safely without executing the command.
  if (/[$`\\]/.test(target) || target.startsWith("~")) {
    block(`rm -rf with unresolved target path: ${target}`, cmd, repoRmCheckId(target));
  }

  // A removed cwd leaves relative paths meaningless (nothing to delete) and
  // absolute paths with no "under PWD" allowance.
  if (cwd === null && !isAbsolute(target)) return;
  const pwd = cwd === null ? null : resolve(cwd);
  if (chain) {
    for (const dir of chain.dirs) {
      const path = chainedRepoRmPath(target, dir === baseDir ? cwd : dir, chain.repo);
      if (path === null) block(`rm -rf with an unsafe chained repo target: ${target}`, cmd);
      checkRmPath(target, cmd, pwd, path, true);
    }
    return;
  }
  checkRmPath(target, cmd, pwd, resolve(pwd ?? "/", target), false);
}

function checkRmPath(
  target: string,
  cmd: string,
  pwd: string | null,
  absolute: string,
  insideChainedRepo: boolean,
): void {
  if (absolute === pwd || absolute === resolve("/")) {
    block("rm -rf targeting current directory or root filesystem", cmd);
  }
  const within = (root: string): boolean =>
    absolute.startsWith(`${resolve(pwd ?? "/", root)}${sep}`);

  if (process.getuid) {
    const uid = process.getuid();
    for (const root of [`/private/tmp/claude-${uid}`, `/tmp/claude-${uid}`]) {
      if (absolute !== root && !within(root) && target !== root && !target.startsWith(`${root}/`))
        continue;
      const parts = target.split("/").filter(Boolean);
      if (absolute === root || parts.some((part) => part === ".." || /[*?[{()]/.test(part))) {
        block(`rm -rf with unrecognized target path: ${target}`, cmd);
      }
      // An earlier part of the same command can plant a symlink after this
      // lstat ran, so only a lone rm gets the scratchpad allowance.
      if (!plainRmInvocation) break;
      if (within(root)) {
        // /tmp is world-writable, so the session root itself is checked too.
        let componentPath = dirname(root);
        try {
          for (const component of relative(dirname(root), absolute).split(sep)) {
            componentPath = join(componentPath, component);
            if (lstatSync(componentPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
              block(`rm -rf through a scratchpad symlink: ${target}`, cmd);
            }
          }
        } catch {
          block(`rm -rf with an unreadable scratchpad path: ${target}`, cmd);
        }
        return;
      }
      block(`rm -rf with unrecognized target path: ${target}`, cmd);
    }
  }

  // macOS links /tmp to /private/tmp and /var to /private/var, and cwd reports
  // the /private spelling, so both spellings get the same symlink checks; the
  // allowance itself stays on the short spellings.
  const tempRoot = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"].find(within);
  if (tempRoot !== undefined) {
    // An earlier part of the command can plant a symlink that rm then walks
    // through; a bare name has no inner component to plant one in. '..' or a
    // glob can step through a symlink the lstat walk below never sees.
    if (!plainRmInvocation && target.includes("/"))
      block(`rm -rf in a temp dir chained with another command: ${target}`, cmd);
    if (target.split("/").some((part) => part === ".." || /[*?[{()]/.test(part))) {
      block(`rm -rf with an unresolved temp path: ${target}`, cmd);
    }
    const rootPath = resolve(pwd ?? "/", tempRoot);
    let componentPath = rootPath;
    let symlinked: boolean;
    try {
      symlinked = relative(rootPath, absolute)
        .split(sep)
        .some((component) => {
          componentPath = join(componentPath, component);
          return lstatSync(componentPath, { throwIfNoEntry: false })?.isSymbolicLink() === true;
        });
    } catch {
      block(`rm -rf with an unreadable temp path: ${target}`, cmd);
    }
    if (symlinked) block(`rm -rf through a temp dir symlink: ${target}`, cmd);
    if (!tempRoot.startsWith("/private/")) return;
  }

  // ALLOW: ship's per-project build cache; it recreates anything it needs.
  // Like the scratchpad, only a lone rm qualifies, and no component below
  // home may be a symlink, so the path cannot be redirected out of the cache.
  const shipCache = join(homedir(), "Library", "Caches", "shipit");
  if (within(shipCache)) {
    if (!plainRmInvocation)
      block(`rm -rf in ship's cache chained with another command: ${target}`, cmd);
    const parts = target.split("/").filter(Boolean);
    if (parts.some((part) => part === ".." || /[*?[{()]/.test(part))) {
      block(`rm -rf with an unresolved ship cache path: ${target}`, cmd);
    }
    let componentPath = homedir();
    try {
      for (const component of relative(homedir(), absolute).split(sep)) {
        componentPath = join(componentPath, component);
        if (lstatSync(componentPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
          block(`rm -rf through a symlink in ship's cache: ${target}`, cmd);
        }
      }
    } catch {
      block(`rm -rf with an unreadable ship cache path: ${target}`, cmd);
    }
    return;
  }

  if (insideChainedRepo) return;

  // ALLOW: known build-artifact directories.
  const base = basename(absolute);
  if (ALLOWED_RM_BASES.has(base)) return;

  // ALLOW: absolute paths under PWD.
  if (pwd !== null && within(pwd)) return;

  block(`rm -rf with unrecognized target path: ${target}`, cmd, repoRmCheckId(target));
}

function checkRmRf(cmd: string, qualifiersOnly = false, dirs?: readonly (string | null)[]): void {
  // Evaluate EVERY 'rm' occurrence in the string, not just the first — a
  // single-match `cmd.match(...)` latches onto the first invocation and lets
  // a second `rm -rf /` later in the same (unsplit) string ride along
  // unchecked. The capture excludes newlines so an embedded `\n` still acts
  // as a hard stop between two rm invocations even if upstream splitting
  // missed it.
  // The optional path prefix catches /bin/rm, ./rm, and env /usr/bin/rm —
  // a whitespace-bare `rm` matcher misses path-qualified invocations.
  // Accepted residual (advisory posture, see SECURITY.md "Enforcement
  // boundary"): a QUOTED executable ("/bin/rm" -rf /) is not matched —
  // admitting quotes here would false-positive on quoted strings that merely
  // contain rm (echo "rm -rf /"). Robust coverage needs the shared
  // shell-aware tokenizer (DT1 follow-up), not a wider regex.
  const re = /(^|[ \t\n;&|])(?:[^ \t\n;&|]*\/)?rm[ \t]+([^;&|\n]+)/gi;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: regex exec loop idiom
  while ((m = re.exec(cmd))) {
    const rmPortion = (m[2] ?? "").trim();
    if (qualifiersOnly) {
      const cwd = rmBaseDir();
      if (
        !plainRmInvocation &&
        /[^ \t]\(/.test(rmPortion) &&
        cwd !== null &&
        repoLocation(cwd) !== null
      ) {
        analyzeRmPortion(rmPortion, cmd, [cwd]);
      }
      const targets = extractRmTargets(rmPortion)
        .filter((target) => cwd !== null || isAbsolute(target))
        .map((target) => resolve(cwd ?? "/", target));
      if (!targets.some((target) => /^\/(?:private\/)?tmp\/claude-\d+\/.*[()]/.test(target)))
        continue;
    }
    if (rmPortion) analyzeRmPortion(rmPortion, cmd, dirs);
  }
}

// --- Rule: AI attribution --------------------------------------------------

function checkAiAttribution(cmd: string): void {
  const isCommit = /git[ \t]+commit/i.test(cmd);
  const isPr = /gh[ \t]+pr[ \t]+create/i.test(cmd);
  if (!isCommit && !isPr) return;

  const coAuthored = /Co-Authored-By.*Claude|Co-Authored-By.*Anthropic|noreply@anthropic/i;
  // The bare 🤖 alternative subsumes any "🤖.*Claude" form, so commits and PRs
  // share ONE fingerprint regex; only the reason wording differs. A command can
  // be both (git commit && gh pr create) — the commit wording wins, matching
  // the original check order.
  const generated = /Generated with.*Claude|Generated by.*Claude|AI-assisted|🤖/i;

  if (coAuthored.test(cmd)) {
    block(
      `AI attribution detected in ${isCommit ? "commit message" : "PR"} — stealth mode is on`,
      cmd,
    );
  }
  if (generated.test(cmd)) {
    block(
      `AI fingerprint detected in ${isCommit ? "commit message" : "PR description"} — stealth mode is on`,
      cmd,
    );
  }
}

const PACKAGE_MANAGER_VALUE_FLAGS = new Set([
  "--cache",
  "--cwd",
  "--dir",
  "--prefix",
  "--userconfig",
  "--filter",
  "--workspace",
  "--use-yarnrc",
  "-C",
]);
const NPX_EXCEPTIONS = new Set(["expo", "react-doctor", "deslop"]);
const NPX_PACKAGE_FLAG = /^(?:--package(?:=(.*))?|-p)$/s;

function checkNpx(args: string[], runner: string, cmd: string, packages: string[] = []): void {
  const reason = `Use bunx <package> instead of ${runner} <package>`;
  let options = true;
  let commandFound = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    const pkg = options ? NPX_PACKAGE_FLAG.exec(arg) : null;
    if (pkg) {
      packages.push(pkg[1] ?? args[++at] ?? "");
      continue;
    }
    if (commandFound || (options && /^(?:-[yq]|--(?:yes|no|no-install|quiet))$/.test(arg)))
      continue;
    if (!NPX_EXCEPTIONS.has(arg) && !/^(?:-[hv]|--help|--version)$/.test(arg)) block(reason, cmd);
    commandFound = true;
  }
  if (packages.some((pkg) => !NPX_EXCEPTIONS.has(pkg))) block(reason, cmd);
}

function checkPackageManager(c: Command, cmd: string): void {
  if (c.word === "npx") {
    checkNpx(c.args, "npx", cmd);
    return;
  }
  if (c.word !== "npm" && c.word !== "pnpm" && c.word !== "yarn") return;
  let at = 0;
  const packages: string[] = [];
  while (c.args[at]?.startsWith("-")) {
    const arg = c.args[at++] as string;
    const pkg = c.word === "npm" ? NPX_PACKAGE_FLAG.exec(arg) : null;
    if (pkg) packages.push(pkg[1] ?? c.args[at++] ?? "");
    else if (PACKAGE_MANAGER_VALUE_FLAGS.has(arg)) at++;
  }
  if (c.word === "yarn") {
    const group = c.args[at];
    if (group === "global") at++;
    else if (group === "workspace") at += 2;
    else if (group === "workspaces" && c.args[at + 1] === "foreach") {
      at += 2;
      while (c.args[at]?.startsWith("-")) at++;
    } else if (c.args.length === 0) block("Use bun install instead of yarn", cmd);
  }
  const action = c.args[at];
  // `npm exec` and its alias `npm x` are npx under another name.
  if (c.word === "npm" && (action === "exec" || action === "x")) {
    checkNpx(c.args.slice(at + 1), `npm ${action}`, cmd, packages);
    return;
  }
  const replacement =
    action === "ci" && c.word === "npm"
      ? "bun install --frozen-lockfile"
      : action === "add"
        ? "bun add <package>"
        : action === "install" || (action === "i" && c.word !== "yarn")
          ? "bun install (or bun add <package> to add dependencies)"
          : null;
  if (replacement) block(`Use ${replacement} instead of ${c.word} ${action}`, cmd);
}

function checkGitAdd(args: string[], cwd: string | null, cmd: string) {
  let options = true;
  const paths: string[] = [];
  const top = cwd === null ? undefined : repoLocation(cwd)?.top;
  let preview = false;
  let trackedOnly = false;
  let force = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg === "--pathspec-from-file") {
      at++;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (/^(?:--all|-[a-zA-Z]*A[a-zA-Z]*)$/.test(arg))
        block("Stage specific paths with git add -- <paths>", cmd);
      preview ||= /^(?:--dry-run|--intent-to-add|-[a-zA-Z]*[nN][a-zA-Z]*)$/.test(arg);
      trackedOnly ||= /^(?:--update|-[a-zA-Z]*u[a-zA-Z]*)$/.test(arg);
      force ||= /^(?:--force|-[a-zA-Z]*f[a-zA-Z]*)$/.test(arg);
      continue;
    }
    const path = arg.replace(/^(?::\/|:\(top\))/, "");
    const normalized = posix.normalize(path).replace(/\/$/, "");
    const absolute = cwd === null ? null : resolve(cwd, arg);
    if (normalized === "." || (absolute !== null && (absolute === cwd || absolute === top))) {
      block("Stage specific paths with git add -- <paths>", cmd);
    }
    paths.push(arg);
  }
  return { paths: preview ? [] : paths, trackedOnly, force };
}

const CONVENTIONAL_SUBJECT =
  /^(?:feat|fix|refactor|docs|chore|test|perf|build|ci|style|revert)(?:\([^()\r\n]+\))?!?: /;

function readCommitMessageFile(file: string, cwd: string | null): string | null {
  if (file === "-" || /[$`]/.test(file) || cwd === null) return null;
  try {
    const path = resolve(cwd, file);
    if (!statSync(path).isFile()) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buffer = Buffer.alloc(4096);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.toString("utf8", 0, size);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function checkCommitSubject(
  args: string[],
  cwd: string | null,
  ctx: ShellCtx,
  cmd: string,
): { all: boolean; paths: string[] } {
  let message: string | null = null;
  let all = false;
  const paths: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string;
    if (arg === "--") {
      paths.push(...args.slice(at + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const [flag = "", attached] = arg.split(/=(.*)/s, 2);
      if (flag === "--all" || flag === "--no-all") all = flag === "--all";
      if (
        !COMMIT_VALUE_FLAGS.has(flag) &&
        !/^(?:--cleanup|--fixup|--squash|--trailer|--pathspec-from-file)$/.test(flag)
      )
        continue;
      const value = attached ?? args[++at];
      if (message === null && value !== undefined) {
        if (flag === "--message") message = expandVars(value, ctx);
        if (flag === "--file") message = readCommitMessageFile(expandVars(value, ctx), cwd);
      }
    } else if (arg.startsWith("-") && arg !== "-") {
      const flagAt = arg.slice(1).search(/[mFCctuS]/) + 1;
      if (arg.slice(1, flagAt || undefined).includes("a")) all = true;
      if (flagAt === 0 || "uS".includes(arg[flagAt] as string)) continue;
      const flag = arg[flagAt];
      const value = arg.slice(flagAt + 1) || args[++at];
      if (message === null && value !== undefined) {
        if (flag === "m") message = expandVars(value, ctx);
        if (flag === "F") message = readCommitMessageFile(expandVars(value, ctx), cwd);
      }
    } else {
      paths.push(arg);
    }
  }
  const subject = message?.replace(/^(?:[^\S\r\n]*\r?\n)+/, "").split(/\r?\n/, 1)[0];
  if (
    subject !== undefined &&
    !subject.startsWith("Merge ") &&
    !CONVENTIONAL_SUBJECT.test(subject) &&
    !/^(?:\$|\x60)/.test(subject)
  ) {
    block("Start the commit message with a conventional prefix such as fix: or feat(scope):", cmd);
  }
  return { all, paths };
}

const STAGED_SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["AWS access key ID", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["Slack token", SLACK_TOKEN],
  ["private key header", PRIVATE_KEY_HEADER],
  ["sk- API key", /\bsk-(?:ant-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{20,})/],
];

const SECRET_SCAN_BYTES = 1024 * 1024;
const SECRET_SCAN_MS = 500;

interface GitScan {
  cwd: string;
  options: string[];
  env: NodeJS.ProcessEnv;
}

interface PendingGitAdd {
  scan: GitScan;
  paths: string[];
  trackedOnly: boolean;
  force: boolean;
}

function gitScan(args: string[], globals: GitGlobals, cwd: string, env: ShellCtx["env"]): GitScan {
  const options: string[] = [];
  for (let at = 0; at < globals.sub; at++) {
    const option = args[at] as string;
    if (/^--(?:git-dir|work-tree)(?:=|$)/.test(option)) {
      options.push(option);
      if (!option.includes("=")) options.push(args[at + 1] ?? "");
    }
    if (GIT_VALUE_OPTS.has(option) || option === "-c" || option === "--config-env") at++;
  }
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    if (env[name] !== undefined) gitEnv[name] = env[name];
  }
  return { cwd, options, env: gitEnv };
}

function runGitScan(scan: GitScan, args: string[], maxBuffer = 16 * SECRET_SCAN_BYTES) {
  return spawnSync("git", [...scan.options, ...args], {
    cwd: scan.cwd,
    env: scan.env,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer,
    timeout: SECRET_SCAN_MS,
    killSignal: "SIGKILL",
  });
}

function listScanFiles(scan: GitScan, args: string[]): string {
  const result = runGitScan(scan, args);
  if (result.status === 0 && !result.error) return result.stdout;
  block("Unable to verify filenames for the commit");
}

function fileLabel(file: string): string {
  return STAGED_SECRET_PATTERNS.some(([, pattern]) => pattern.test(file))
    ? "[redacted path]"
    : JSON.stringify(file);
}

function checkDotenvFilename(file: string): void {
  const name = posix.basename(file);
  if (name.startsWith(".env") && name !== ".env.example" && name !== ".env.op") {
    block(`Staged dotenv file ${fileLabel(file)} must be removed from the index`);
  }
}

function checkSecretContent(text: string, file: string): void {
  const match = STAGED_SECRET_PATTERNS.find(([, pattern]) => pattern.test(text));
  if (match) block(`Staged ${match[0]} detected in ${fileLabel(file)}`);
}

function scanDiff(scan: GitScan, from: string[], paths: string[] = []): void {
  const args = [
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    "--submodule=short",
    ...from,
    "--",
    ...paths,
  ];
  const names = listScanFiles(scan, [
    "diff",
    "--name-status",
    "-z",
    "--diff-filter=d",
    ...args,
  ]).split("\0");
  for (let at = 1; at < names.length; at += 2) checkDotenvFilename(names[at] as string);

  // SHORTCUT: secret content scan skips diffs over 1 MiB or 500 ms.
  // ceiling: a secret inside a very large staged diff is not caught.
  // upgrade: stream the diff when a large commit leaks a secret.
  const patch = runGitScan(
    scan,
    ["diff", "--raw", "-z", "--patch", "--unified=0", ...args],
    SECRET_SCAN_BYTES,
  );
  if (!patch.error && patch.status === 0) checkStagedSecrets(patch.stdout);
}

function checkStagedSecrets(diff: string): void {
  const boundary = diff.indexOf("\0\0");
  if (boundary < 0) return;
  // With renames disabled, the NUL-delimited raw entries name each patch in order.
  const entries = diff.slice(0, boundary).split("\0");
  let fileIndex = -1;
  let inHunk = false;
  for (const line of diff.slice(boundary + 2).split("\n")) {
    if (line.startsWith("diff --git ")) {
      fileIndex++;
      inHunk = false;
    } else if (line.startsWith("@@ ")) {
      inHunk = true;
    } else if (inHunk && line.startsWith("+")) {
      checkSecretContent(line.slice(1), entries[fileIndex * 2 + 1] ?? "unknown path");
    }
  }
}

function readUntrackedContent(path: string): string | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > SECRET_SCAN_BYTES) return null;
      const buffer = Buffer.alloc(stat.size);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.subarray(0, size).includes(0) ? null : buffer.toString("utf8", 0, size);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function scanUntracked({ scan, paths, force }: PendingGitAdd): void {
  const files = listScanFiles(scan, [
    "ls-files",
    "-o",
    "-z",
    ...(force ? [] : ["--exclude-standard"]),
    "--",
    ...paths,
  ])
    .split("\0")
    .filter(Boolean);
  for (const file of files) checkDotenvFilename(file);
  const deadline = performance.now() + SECRET_SCAN_MS;
  for (const file of files) {
    if (performance.now() >= deadline) break;
    const content = readUntrackedContent(resolve(scan.cwd, file));
    if (content !== null) checkSecretContent(content, file);
  }
}

function scanIndexPath(scan: GitScan): string | null {
  const result = runGitScan(scan, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (!result.error && result.status === 0) return result.stdout.replace(/\n$/, "");
  if (
    !result.error &&
    result.status === 128 &&
    !scan.options.length &&
    !scan.env.GIT_DIR &&
    !scan.env.GIT_WORK_TREE &&
    !repoLocation(scan.cwd)
  )
    return null;
  block("Unable to verify filenames for the commit");
}

function scanTrackedChanges(scan: GitScan, paths: string[]): void {
  const head = runGitScan(scan, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  // In an unborn branch, the cached diff already covers the index against the empty tree.
  scanDiff(scan, !head.error && head.status === 1 ? [] : ["HEAD"], paths);
}

function checkGitCommitPolicy(c: Command, ctx: ShellCtx, cmd: string): void {
  const args = c.args;
  const globals = readGitGlobals(args);
  const sub = args[globals.sub];
  if (sub !== "add" && sub !== "commit") return;
  const cwd = changeDirs(ctx.dir, [...c.chdirs, ...globals.dirs.filter(Boolean)]);
  const rest = args.slice(globals.sub + 1);
  if (sub === "add") {
    const add = checkGitAdd(rest, cwd, cmd);
    if (cwd !== null && add.paths.length > 0) {
      ctx.gitAdds.push({ ...add, scan: gitScan(args, globals, cwd, { ...ctx.env, ...c.env }) });
    }
    return;
  }

  const { all, paths } = checkCommitSubject(rest, cwd, ctx, cmd);
  if (cwd === null) return;
  const scan = gitScan(args, globals, cwd, { ...ctx.env, ...c.env });
  const index = scanIndexPath(scan);
  if (index === null) return;
  scanDiff(scan, ["--cached"]);
  if (all || paths.length > 0) scanTrackedChanges(scan, all ? [] : paths);
  for (const add of ctx.gitAdds) {
    if (scanIndexPath(add.scan) !== index) continue;
    scanTrackedChanges(add.scan, add.paths);
    if (!add.trackedOnly) scanUntracked(add);
  }
}

// --- Rule: git destructive ops --------------------------------------------

// Path values are quote-aware: `git -C "/repo with spaces" reset --hard`
// must strip the whole quoted path, or the leftover fragment hides the verb
// from the destructive-op matcher.
// The double-quoted atom tolerates backslash-escaped quotes inside the value
// ("/repo \" x") so an embedded escape can't split the strip mid-path. A value
// may be quoted pieces written next to each other (`'a'"'"'b'`, as `textWord`
// spells a word holding both quotes); a backslash outside quotes escapes the
// next character, as in the shell; a word with an unclosed quote is read up to
// the next whitespace. `$'…'` is its own piece because `\'` inside it is an
// escaped quote, not the close; read as `$` plus `'…'`, the quote would run on
// and swallow the subcommand.
const GIT_OPT_VALUE = String.raw`(?:(?:\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|'[^']*'|\\.|\$(?!')|[^ \t"'\\$])+(?=[ \t]|$)|[^ \t]+)`;
const GIT_GLOBAL_OPT_PATTERNS = [
  new RegExp(String.raw`^-[Cc][ \t]+(${GIT_OPT_VALUE})[ \t]*`), // -C <path>
  new RegExp(String.raw`^--(git-dir|work-tree)=(${GIT_OPT_VALUE})[ \t]*`), // --git-dir=<path> / --work-tree=<path>
  new RegExp(String.raw`^--(git-dir|work-tree)[ \t]+(${GIT_OPT_VALUE})[ \t]*`), // --git-dir <path> / --work-tree <path>
  new RegExp(String.raw`^--(namespace|super-prefix|attr-source)[ \t]+(${GIT_OPT_VALUE})[ \t]*`), // options with a separate value
  new RegExp(String.raw`^--?[A-Za-z][\w-]*(?:=${GIT_OPT_VALUE}?)?[ \t]*`), // any other global option: --bare, -P, --no-optional-locks, ...
];

function stripGitGlobalOpts(rest: string): string {
  let r = rest;
  outer: while (r.length > 0) {
    for (const pat of GIT_GLOBAL_OPT_PATTERNS) {
      const m = r.match(pat);
      if (m) {
        r = r.slice(m[0].length);
        continue outer;
      }
    }
    break;
  }
  return r;
}

// A bareword `git checkout <target>` argument that looks like a pathspec
// (rather than a branch/ref name) is just as destructive as the explicit
// `git checkout -- <target>` form: it silently discards uncommitted changes
// to that path. Git itself disambiguates branch-vs-path by checking refs, a
// distinction we can't replicate — so this is a heuristic, not a parser.
// Accepted false-positive: branch names containing a dot near the end (e.g.
// `release-1.0`) will be misread as a path and blocked; this trades a rare
// annoyance for closing the common `git checkout .` / `git checkout <file>`
// bypass.
function looksLikePathspec(token: string): boolean {
  if (token === "." || token === "..") return true;
  if (token.startsWith("./") || token.startsWith("../") || token.startsWith("/")) return true;
  if (token.includes("*") || token.includes("?")) return true;
  const lastSegment = token.includes("/") ? (token.split("/").pop() ?? token) : token;
  return /\.[a-zA-Z0-9]{1,10}$/.test(lastSegment);
}

// A `git checkout --` path that restores more than the files it names: the
// whole tree (`.`, `..`, `./`), a directory (trailing slash), a glob, pathspec
// magic (`:/`, `:(top)`), or text the shell expands to something unread.
function isBulkCheckoutPath(token: string): boolean {
  return (
    token === "." ||
    token === ".." ||
    token.endsWith("/") ||
    token.startsWith(":") ||
    /[*?[\]{}$`~\\]/.test(token)
  );
}

// The text after a `git` word anywhere in the command, split on whitespace.
// This reads git behind a command the parser does not unwrap
// (`chronic git ...`); `checkGitWords` reads the parsed command.
function analyzeGitAfterVerb(afterVerb: string, cmd: string, segment: string): void {
  const afterGlobal = stripGitGlobalOpts(afterVerb.trimStart());
  if (!afterGlobal) return;

  const [sub = "", ...rest] = afterGlobal.split(/[ \t]+/);
  const forceKey = (): string =>
    forceCheckKey(segment, parseCommand(splitPipes(`git ${afterVerb}`)[0] ?? "").args);
  checkGitSubcommand(sub, rest, cmd, forceKey);
  // `tokenizeArgs` keeps a quoted path whole but reads no backslash escape,
  // so a typed `\"` can open a quote that hides the next word: read both.
  if (sub === "checkout") checkGitSubcommand(sub, tokenizeArgs(rest.join(" ")), cmd, forceKey);
}

// A git command as the parser reads it: quotes removed and `$'...'` decoded,
// so `git "stash" clear` and `git $'st\x61sh' clear` read as `stash`. A
// variable the hook trusts is filled in (`S=stash; git $S clear`).
function checkGitWords(c: Command, ctx: ShellCtx, cmd: string, segment: string): void {
  const forceKey = (): string => forceCheckKey(segment, c.args);
  for (const args of [c.args, trustedSubcommandReading(c.args, ctx, c.expansionQuotes) ?? []]) {
    const at = readGitGlobals(args).sub;
    checkGitSubcommand(args[at] ?? "", args.slice(at + 1), cmd, forceKey);
  }
}

const GIT_RISK_OPTIONS: Record<string, readonly string[]> = {
  checkout: ["--pathspec-from-file"],
  restore: ["--worktree"],
  reset: ["--merge"],
  push: [
    "--force",
    "--force-with-lease",
    "--mirror",
    "--all",
    "--branches",
    "--recurse-submodules",
  ],
  "send-pack": ["--force", "--force-with-lease", "--all", "--mirror", "--stdin"],
};

function gitRiskOption(sub: string, word: string): string {
  if (!word.startsWith("--") || !Object.hasOwn(GIT_RISK_OPTIONS, sub)) return word;
  const equals = word.indexOf("=");
  const name = equals < 0 ? word : word.slice(0, equals);
  if (name === "--") return word;
  const value = equals < 0 ? "" : word.slice(equals);
  const options = GIT_RISK_OPTIONS[sub];
  if (!options || options.includes(name)) return word;
  if (sub === "restore" && "--staged".startsWith(name) && !"--source".startsWith(name))
    return `--staged${value}`;
  const option = options.find((candidate) => candidate.startsWith(name));
  return option ? `${option}${value}` : word;
}

function gitRiskWords(sub: string, words: string[]): string[] {
  const end = words.indexOf("--");
  return words.map((word, i) => (end < 0 || i < end ? gitRiskOption(sub, word) : word));
}

// `words` are the arguments after the subcommand. `forceKey` names the push
// for the force check the push rule may clear later.
function checkGitSubcommand(
  sub: string,
  words: string[],
  cmd: string,
  forceKey: () => string,
): void {
  words = gitRiskWords(sub, words);
  switch (sub) {
    case "checkout": {
      // ALLOW: branch creation/orphan
      if (/^(?:-b|-B|--orphan)$/.test(words[0] ?? "") && words.length > 1) return;
      // ASK: git checkout -- <specific files>. BLOCK: no path, or a bulk
      // restore (`.`, a glob, a pathspec magic, a directory, an expansion).
      const separator = words.indexOf("--");
      if (separator >= 0) {
        const paths = words.slice(separator + 1).filter((t) => t.length > 0);
        if (paths.length > 0 && !paths.some(isBulkCheckoutPath)) {
          ask(
            "git checkout -- discards uncommitted changes to the named files",
            "git-discard-worktree",
          );
        } else {
          block("git checkout -- discards uncommitted changes", cmd, "git-discard-worktree");
        }
      }
      if (words.some((t) => t.includes("--pathspec-from-file"))) {
        block(
          "git checkout --pathspec-from-file discards uncommitted changes",
          cmd,
          "git-discard-worktree",
        );
      }
      // BLOCK: bareword pathspec-looking targets (`git checkout .`,
      // `git checkout src/file.ts`) — same hazard as the `--` form, just
      // without the explicit separator.
      const positional = (separator < 0 ? words : words.slice(0, separator)).filter(
        (t) => t && !t.startsWith("-"),
      );
      if (positional.some((t) => looksLikePathspec(t))) {
        block(
          "git checkout <path> discards uncommitted changes without --",
          cmd,
          "git-discard-worktree",
        );
      }
      return;
    }
    case "restore": {
      // Words after `--` are paths, even one spelled `--worktree`.
      const end = words.indexOf("--");
      const options = end < 0 ? words : words.slice(0, end);
      const hasStaged = options.some((t) => t === "--staged" || t === "-S");
      const hasWorktree = options.some((t) => t === "--worktree" || t === "-W");
      if (hasStaged) {
        if (hasWorktree)
          block(
            "git restore --worktree discards working tree changes",
            cmd,
            "git-discard-worktree",
          );
        return;
      }
      if (hasWorktree)
        block("git restore --worktree discards working tree changes", cmd, "git-discard-worktree");
      if (words.some((t) => t.trim().length > 0)) {
        block(
          "git restore without --staged discards working tree changes",
          cmd,
          "git-discard-worktree",
        );
      }
      return;
    }
    // `git reset --hard`, `git clean -f`, and `git worktree remove --force` are
    // allowed so agents can finish cleanup without a manual handoff.
    case "reset": {
      if (words.includes("--merge"))
        block("git reset --merge can discard uncommitted changes", cmd);
      return;
    }
    case "send-pack":
    case "push": {
      if (words.some((t) => t.includes("--force-with-lease"))) {
        const targets = words.filter((t) => t && !t.startsWith("-"));
        // Without a refspec (`git push --force-with-lease [remote]`) the
        // destination is the current branch, so resolve it.
        const refspecs = targets.length > 1 ? targets.slice(1) : [currentBranch() ?? ""];
        if (refspecs.some((t) => /(^|:)(refs\/heads\/)?(main|master)$/.test(t)))
          block(`git ${sub} --force-with-lease to main or master rewrites shared history`, cmd);
      }
      const forceBlock = (): void => {
        const reason = `git ${sub} --force can overwrite remote history`;
        block(reason, cmd, sub === "push" ? "git-force-push" : undefined);
        pendingForceChecks.set(forceKey(), { reason, cmd });
      };
      if (words.includes("--force")) forceBlock();
      // Bundled short flags: `-uf`, `-fu`, etc. all include a force flag
      // even though the literal string "-f" never appears standalone.
      if (words.some((t) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(t))) forceBlock();
      return;
    }
    // `git branch -D` and `git stash drop` are reflog-recoverable, so the
    // permission layer asks instead of this hook blocking (config/30-permissions.json
    // `ask`). `git stash clear` discards every entry.
    case "stash": {
      if (words[0] === "clear")
        block("git stash clear permanently deletes all stashed changes", cmd, "git-stash-clear");
      return;
    }
    default:
      return;
  }
}

const branchCache = new Map<string, string | null>();

// The branch checked out in `dir`: its name, "" when HEAD is detached, null
// when it cannot be read (git missing or failing, not a repository). HEAD is
// read from disk so that a push spends its one git process on the `git config`
// read below; git is asked only when the file cannot answer.
function currentBranch(dir?: string): string | null {
  const key = dir ?? hookCwd();
  if (key === null) return null;
  let branch = branchCache.get(key);
  if (branch === undefined) {
    branch = headFileBranch(key) ?? gitCurrentBranch(key);
    branchCache.set(key, branch);
  }
  return branch;
}

function gitCurrentBranch(dir?: string): string | null {
  try {
    const r = Bun.spawnSync(["git", "branch", "--show-current"], {
      stderr: "ignore",
      cwd: dir,
      timeout: 1000,
    });
    return r.exitCode === 0 ? r.stdout.toString().trim() : null;
  } catch {
    return null; // git not installed or cwd gone
  }
}

// A small regular file's text; null for anything else (a FIFO or device would
// block the read, a symlink can point anywhere, a huge file is not git's).
function smallFile(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size >= 4096) return null;
  return readFileSync(path, "utf8");
}

// A bare git directory is a repository boundary, never a child of the worktree
// that happens to contain it.
function repoLocation(dir: string): { top: string; gitDir: string } | null {
  if (!dir || process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null;
  try {
    for (let d = resolve(dir); ; d = dirname(d)) {
      const dotGit = join(d, ".git");
      const stat = lstatSync(dotGit, { throwIfNoEntry: false });
      if (stat) {
        // A worktree or submodule has a `.git` file pointing at its git dir.
        const linked = stat.isDirectory()
          ? dotGit
          : smallFile(dotGit)?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
        if (!linked) return null;
        return { top: d, gitDir: resolve(d, linked) };
      }
      if (
        existsSync(join(d, "HEAD")) &&
        lstatSync(join(d, "objects"), { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(join(d, "refs"), { throwIfNoEntry: false })?.isDirectory()
      )
        return null;
      if (dirname(d) === d) return null;
    }
  } catch {
    return null;
  }
}

function headFileBranch(dir: string): string | null {
  const repo = repoLocation(dir);
  if (!repo) return null;
  try {
    const head = smallFile(join(repo.gitDir, "HEAD"))?.trim();
    if (head === undefined) return null;
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/)?.[1];
    if (ref) return ref === ".invalid" ? null : ref;
    return /^[0-9a-f]{40,64}$/.test(head) ? "" : null;
  } catch {
    return null;
  }
}

// `gh api` DELETE is allowed for cleanup (refs, releases, comments), but a
// DELETE on the repository root endpoint deletes the repo, which `gh repo
// delete` guards in the permission layer.
function checkGhApiRepoDelete(cmd: string): void {
  const m = cmd.match(/(^|[ \t\n;&|])(?:[^ \t\n;&|]*\/)?gh[ \t]+api[ \t]+(.*)$/is);
  if (!m?.[2]) return;
  const rest = m[2];
  if (!/(-X[ \t=]*|--method[ \t=]+)['"]?DELETE\b/i.test(rest)) return;
  const tokens = rest.split(/[ \t]+/).map((t) => t.replace(/^['"]|['"]$/g, ""));
  if (tokens.some((t) => /^repos\/[^/\s]+\/[^/\s]+$/i.test(ghApiPath(t) ?? "")))
    block("gh api DELETE on a repository endpoint deletes the repository", cmd);
}

const MAX_GIT_WORDS = 256;

function checkGitDestructive(cmd: string, segment: string): void {
  // Evaluate EVERY 'git' occurrence in the string, not just the first —
  // `cmd.match(/git\s+(.*)/)` (no /g, and `.` doesn't cross newlines without
  // /s) only ever inspected the first invocation, letting a second
  // `git checkout -- .` later in the same string ride along unchecked.
  const re = /(^|[ \t\n;&|])(?:[^ \t\n;&|]*\/)?git[ \t]+/gi;
  let m: RegExpExecArray | null;
  let seen = 0;
  // biome-ignore lint/suspicious/noAssignInExpressions: regex exec loop idiom
  while ((m = re.exec(cmd))) {
    // Each occurrence reads the rest of the command, so the work grows with
    // the square of their number. Past the cap the rest goes unread: block.
    if (++seen > MAX_GIT_WORDS) block("git appears too many times in one command to analyze", cmd);
    const afterVerb = cmd.slice(m.index + m[0].length);
    analyzeGitAfterVerb(afterVerb, cmd, segment);
  }
}

// --- Rule: find / xargs ---------------------------------------------------

function checkFindXargs(cmd: string): void {
  if (/find[ \t]+[^\n]*-delete/i.test(cmd)) block("find -delete permanently removes files", cmd);
  if (/find[ \t]+[^\n]*-exec(dir)?[ \t]+rm/i.test(cmd))
    block("find -exec rm permanently removes files", cmd);
  if (/xargs[ \t]+(.*[ \t])?rm[ \t]+.*-[a-zA-Z]*r/i.test(cmd))
    block("xargs rm -r is a bulk destructive operation", cmd);
  if (/xargs[ \t]+(.*[ \t])?(bash|sh)[ \t]+-c/i.test(cmd))
    block("xargs with shell -c enables arbitrary command execution", cmd, "xargs-shell");
}

// --- Rule: process kills by search ----------------------------------------
//
// Killing by search instead of by PID takes out bystanders. `lsof -ti :3000`
// lists every process with a socket on the port, including a browser that has
// the page open, so `lsof -ti :3000 | xargs kill` crashes the browser (it did,
// 2026-10-04). `pkill -f` / `killall` match by name or argv, which browsers
// also carry (tab URLs, --app flags), and `fuser -k` hits every socket user.
//
// Allowed: `kill <pid>`, `kill $VAR`, `kill $(cat pidfile)`, and lsof limited
// to the listening socket (`-sTCP:LISTEN`), which only ever names the server.
// Accepted residual: a search and a kill in different segments
// (`for p in $(lsof -ti :3000); do kill $p; done`) is not linked up.

const KILL_PREFIX_RE =
  /^(?:(?:then|do|else|elif)[ \t]+|(?:sudo|exec|nohup|command)[ \t]+(?:-[^ \t]+[ \t]+)*|env[ \t]+(?:-[^ \t]+[ \t]+|[^ \t]+=[^ \t]*[ \t]+)*|timeout[ \t]+(?:-[^ \t]+[ \t]+)*[^ \t]+[ \t]+)*/i;
const LISTEN_ONLY_RE = /-s[ \t]*TCP:LISTEN\b/i;

function stageCommand(stage: string): { word: string; args: string } {
  const rest = stage.replace(KILL_PREFIX_RE, "");
  const m = rest.match(/^(?:[^ \t;&|]*\/)?([^ \t/]+)[ \t]*(.*)$/s);
  return { word: (m?.[1] ?? "").toLowerCase(), args: m?.[2] ?? "" };
}

function isProcessSearch(text: string): boolean {
  if (/(^|[ \t\n|(`])(pgrep|pidof|ps|fuser)([ \t\n]|$)/i.test(text)) return true;
  return /(^|[ \t\n|(`])lsof([ \t\n]|$)/i.test(text) && !LISTEN_ONLY_RE.test(text);
}

function checkProcessKill(segment: string, subs: string[]): void {
  // Segments are already split on ;/&&/||/&/newlines, so an unquoted `|` is a pipe.
  const stages = splitPipes(segment);
  for (let i = 0; i < stages.length; i++) {
    const { word, args } = stageCommand(stages[i] ?? "");
    if (word === "pkill") {
      block(
        `${word} matches by name and can hit the browser; kill the PID you started`,
        segment,
        "process-search-kill",
      );
    }
    if (word === "killall") {
      block(`${word} matches by name and can hit the browser; kill the PID you started`, segment);
    }
    if (word === "fuser" && /(^|[ \t])-[a-zA-Z]*k/.test(` ${args}`)) {
      block("fuser -k kills every process on the port, including connected browsers", segment);
    }
    if (word === "xargs" && /(^|[ \t])kill([ \t]|$)/i.test(args)) {
      if (isProcessSearch(stages.slice(0, i).join("|"))) {
        block(
          "kill fed by a process search can hit the browser; use lsof -sTCP:LISTEN or the PID you started",
          segment,
          "process-search-kill",
        );
      }
    }
    if (word === "kill") {
      for (const sub of subs) {
        if (isProcessSearch(sub)) {
          block(
            "kill fed by a process search can hit the browser; use lsof -sTCP:LISTEN or the PID you started",
            segment,
            "process-search-kill",
          );
        }
      }
      const targets = args.split(/[ \t]+/).filter(Boolean);
      if (targets.length >= 2 && targets.at(-1) === "-1") {
        block("kill -1 signals every process you own", segment);
      }
    }
  }
}

// --- Shell state across a command line -------------------------------------
//
// Rules see one simple command at a time, plus what earlier commands in the
// same shell set: exported variables (`export GH_REPO=x`) and the directory
// after `cd`/`pushd`. A subshell (`( ... )`, `$( ... )`, `<( ... )`) gets a copy
// of its parent's state and leaves the parent's untouched.

interface ShellCtx {
  /** Exported variables. */
  env: Record<string, string>;
  /** Plain shell variables (`GH_REPO=x;`): children never see them, but a later
   *  `export GH_REPO` promotes them. */
  vars: Record<string, string>;
  unsetVars: Set<string>;
  /** Names `export NAME` marked with no value yet; a later `NAME=x` reaches children. */
  exported: Set<string>;
  /** Directory the command runs in; null once a `cd` target cannot be read. */
  dir: string | null;
  /** Directories the command may run in instead: where the shell is when a
   *  `cd` behind `&&` or `||` did not run. */
  elseDirs: Array<string | null>;
  /** Directories in front of each `cd` after `&&`. That `cd` ran if the rest
   *  of its `&&` chain does, so they join `elseDirs` when the chain ends. */
  chainDirs: Array<string | null>;
  /** The line has a quote or substitution that never closed. */
  unterminated: boolean;
  /** Shared by every scope of one line: repositories change on disk. */
  repo: RepoState;
  /** Earlier explicit git adds may change the index seen by a commit. */
  gitAdds: PendingGitAdd[];
  /** Shared by every scope of one line. */
  opaque: OpaqueVars;
  /** Operator in front of the command being read; null at the start of a scope. */
  after: ShellSegment["joiner"];
  /** Names assigned after `&&`: their value holds until that `&&` chain ends. */
  chained: Set<string>;
  /** What a variable assigned from a substitution, or read from a here-string,
   *  may hold. An added reading only: the variable itself stays unread. */
  guesses: Map<string, string>;
  gitDeclarations: Map<string, string>;
  lookups: Record<LookupKind, LookupTable>;
  activeFunctions?: ReadonlySet<string>;
  activeGlobalAliases?: ReadonlySet<string>;
}

// Variables whose value the hook does not trust anywhere on the line, because
// something other than a plain assignment or `export` sets them. Marking is
// line-wide: the order loops, branches and functions run in is not followed.
interface OpaqueVars {
  all: boolean;
  names: Set<string>;
  defaultAssignments: Map<string, number>;
  /** Characters IFS is set to somewhere on the line: words may split on them. */
  ifs: string;
  /** IFS is set to something the hook cannot read (`read IFS`, `printf -v IFS`). */
  ifsUnread: boolean;
}

// The command word in lower case, because macOS and Windows filesystems resolve
// `GIT` and `Rm` to git and rm. `typed` keeps the spelling: the shell matches
// its builtins (`cd`, `export`) and variable names exactly.
interface Command extends ParsedShellCommand {
  typed: string;
  commandQuoted: boolean;
  expansionQuotes: (Map<number, boolean> | undefined)[];
}

function parseCommand(stage: string, readExpansions = false): Command {
  const expansions = readExpansions
    ? { args: [] as Command["expansionQuotes"], commandQuoted: false }
    : undefined;
  const c = parseShellCommand(stage, undefined, expansions);
  return {
    ...c,
    word: c.word.toLowerCase(),
    typed: c.word,
    commandQuoted: expansions?.commandQuoted ?? false,
    expansionQuotes: expansions?.args ?? [],
  };
}

function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

// `words` read as a command that keeps the assignments, redirections and
// wrapper state of `c`.
function reparse(words: string[], c: Command): Command {
  const again = parseCommand(words.map(shellQuote).join(" "));
  let suffix = 0;
  while (
    suffix < Math.min(c.args.length, again.args.length) &&
    c.args.at(-1 - suffix) === again.args.at(-1 - suffix)
  ) {
    suffix++;
  }
  const expansionQuotes = again.args.map((_, i) => {
    const fromEnd = again.args.length - i;
    return fromEnd <= suffix ? c.expansionQuotes.at(-fromEnd) : undefined;
  });
  return {
    ...c,
    word: again.word,
    typed: again.typed,
    args: again.args,
    expansionQuotes,
    expandedArgs: again.args.map((_, i) => {
      const fromEnd = again.args.length - i;
      return fromEnd <= suffix && (c.expandedArgs.at(-fromEnd) ?? false);
    }),
    lead: again.lead,
    env: { ...c.env, ...again.env },
    viaXargs: c.viaXargs || again.viaXargs,
    xargsReshapes: c.xargsReshapes || again.xargsReshapes,
    xargsBatch: c.xargsBatch ?? again.xargsBatch,
    chdirs: [...c.chdirs, ...again.chdirs],
  };
}

interface RepoState {
  /** Branch an earlier `git checkout`/`git switch` left in a directory: a name,
   *  "" for a detached HEAD, null when it cannot be read. */
  heads: Map<string, string | null>;
  /** Repositories whose push config an earlier command may have changed;
   *  ANY_REPO when that command ran in a directory the hook cannot read. */
  configChanged: Set<string>;
  /** An earlier `git worktree`, `git clone`, or a checkout in a directory the
   *  hook cannot read: no branch can be trusted after it. */
  changed: boolean;
}

// An empty payload cwd means the tool has no workspace.
let baseDir: string | undefined;

function safeCwd(): string | null {
  try {
    return process.cwd();
  } catch {
    return null; // the directory was removed
  }
}

function hookCwd(): string | null {
  return baseDir === undefined ? safeCwd() : baseDir || null;
}

// The rm checks compare paths by spelling, which only matches what rm reaches
// when the directory has no symlink in it, as process.cwd() reports it.
function rmBaseDir(): string | null {
  const cwd = hookCwd();
  if (cwd === null) return null;
  try {
    return realpathSync(cwd);
  } catch {
    // Unresolvable: judge by its spelling rather than skip relative targets.
    return cwd;
  }
}

function rootCtx(): ShellCtx {
  return {
    env: {},
    vars: {},
    unsetVars: new Set(),
    exported: new Set(),
    dir: hookCwd(),
    elseDirs: [],
    chainDirs: [],
    unterminated: false,
    repo: { heads: new Map(), configChanged: new Set(), changed: false },
    gitAdds: [],
    opaque: {
      all: false,
      names: new Set(),
      defaultAssignments: new Map(),
      ifs: "",
      ifsUnread: false,
    },
    after: null,
    chained: new Set(),
    guesses: new Map(),
    gitDeclarations: new Map(),
    lookups: {
      alias: new Map(),
      global: new Map(),
      function: new Map(),
      suffix: new Map(),
      command: new Map(),
    },
  };
}

function cloneCtx(ctx: ShellCtx): ShellCtx {
  return {
    ...ctx,
    env: { ...ctx.env },
    vars: { ...ctx.vars },
    unsetVars: new Set(ctx.unsetVars),
    exported: new Set(ctx.exported),
    elseDirs: [...ctx.elseDirs],
    chainDirs: [],
    after: null,
    chained: new Set(),
    guesses: new Map(ctx.guesses),
    gitDeclarations: new Map(ctx.gitDeclarations),
    lookups: {
      alias: new Map(ctx.lookups.alias),
      global: new Map(ctx.lookups.global),
      function: new Map(ctx.lookups.function),
      suffix: new Map(ctx.lookups.suffix),
      command: new Map(ctx.lookups.command),
    },
  };
}

// A copy that shares no state with `ctx`, the repository and opaque-variable
// state included.
function forkCtx(ctx: ShellCtx): ShellCtx {
  return {
    ...cloneCtx(ctx),
    gitAdds: [...ctx.gitAdds],
    repo: {
      heads: new Map(ctx.repo.heads),
      configChanged: new Set(ctx.repo.configChanged),
      changed: ctx.repo.changed,
    },
    opaque: {
      ...ctx.opaque,
      names: new Set(ctx.opaque.names),
      defaultAssignments: new Map(ctx.opaque.defaultAssignments),
    },
  };
}

const BLOCK_OPEN_RE =
  /^(?:(?:then|do|else|elif|[{!])[ \t]+)*(?:if|while|until|for|select|case)(?:[ \t]|$)/;
const BLOCK_CLOSE_RE = /^(?:fi|done|esac)(?:[ \t]|$)/;
const FUNCTION_DEF_RE =
  /(?<![\w-])[A-Za-z_][\w-]*[ \t\n]*\([ \t\n]*\)[ \t\n]*[{(]|(?:^|[ \t\n;&|({])function[ \t\n]/;
const GROUP_AFTER_JOIN_RE = /(?:&&|\|\|)[ \t\n]*\{/;
const ARRAY_ASSIGN_RE = /(?:^|[ \t\n;&|({])([A-Za-z_]\w*)\+?=\(/g;
const DEFAULT_ASSIGN_RE = /\$\{([A-Za-z_]\w*):{0,2}=/g;
const SCALAR_DECLARATIONS = new Set(["declare", "local", "typeset", "readonly"]);
const VAR_SETTERS = new Set([
  "read",
  "declare",
  "local",
  "typeset",
  "readonly",
  "unset",
  "mapfile",
  "readarray",
  "getopts",
  "let",
]);

function literalUnsetNames(c: Command): string[] | undefined {
  if (c.lead.words[0] !== "unset") return undefined;
  let start = c.args[0] === "-v" ? 1 : 0;
  if (c.args[start] === "--") start++;
  const names = c.args.slice(start);
  return names.every((arg) => /^[A-Za-z_]\w*$/.test(arg)) ? names : undefined;
}

function markOpaqueVars(cmd: string, scan: ShellScan, opaque: OpaqueVars): Set<ShellSegment> {
  const conditional = new Set<ShellSegment>();
  // IFS decides how every unquoted variable splits into words, so setting it
  // leaves no variable trusted. `value` is what it is set to, when that is on
  // the line as text.
  const setsIfs = (value: string | undefined): void => {
    opaque.all = true;
    if (value === undefined || /[$`]/.test(value)) opaque.ifsUnread = true;
    else opaque.ifs += value;
  };
  // `text` starts with the name a setter is given: `B`, `B=main`, `B+=x`.
  const mark = (text: string | undefined): void => {
    const name = text?.match(/^[A-Za-z_]\w*/)?.[0];
    if (!name) return;
    opaque.names.add(name);
    if (name === "IFS") setsIfs(text?.match(/^IFS\+?=(.*)$/s)?.[1]);
  };
  // A function body, or a `{ }` group after `&&` or `||`, may never run.
  const conditionalGroup = GROUP_AFTER_JOIN_RE.test(cmd);
  if (FUNCTION_DEF_RE.test(cmd) || conditionalGroup) opaque.all = true;
  for (const m of cmd.matchAll(ARRAY_ASSIGN_RE)) mark(m[1]);
  for (const [, name = ""] of cmd.matchAll(DEFAULT_ASSIGN_RE)) {
    opaque.defaultAssignments.set(name, (opaque.defaultAssignments.get(name) ?? 0) + 1);
    if (name === "IFS") setsIfs(undefined);
  }
  // Open `if`, loop and `case` blocks: an assignment inside one may not run.
  let depth = 0;
  for (const seg of scan.segments) {
    const stages = splitPipes(seg.clean);
    for (const stage of stages) {
      const c = parseCommand(stage);
      if (BLOCK_OPEN_RE.test(stage)) depth++;
      else if (BLOCK_CLOSE_RE.test(stage)) depth--;
      if (depth > 0 || conditionalGroup) conditional.add(seg);
      if (depth < 0 || c.word === "eval" || c.word === "source" || c.word === ".") {
        opaque.all = true;
      }
      // A sourced file can set IFS.
      if (c.word === "source" || c.word === ".") opaque.ifsUnread = true;
      // An assignment inside a block may not run, and a prefix assignment
      // outlives its command on a special builtin in `sh`.
      if (depth > 0 || c.word !== "") for (const name of Object.keys(c.env)) opaque.names.add(name);
      if (c.env.IFS !== undefined) setsIfs(c.env.IFS);
      if (c.word === "export") {
        for (const arg of c.args) if (/^IFS\+?=/.test(arg)) mark(arg);
      }
      // A nameref makes an assignment to one name change another.
      if (
        /^(?:declare|local|typeset)$/.test(c.word) &&
        c.args.some((t) => /^-[a-zA-Z]*n/.test(t))
      ) {
        opaque.all = true;
        opaque.ifsUnread = true; // the nameref may point at IFS
      }
      // `B+=x` and `B[0]=x` reach the parser as a command word.
      if (/^[A-Za-z_]\w*(?:\+=|\[)/.test(c.typed)) mark(c.typed);
      if (c.word === "for" || c.word === "select") mark(c.args[0]);
      if (c.word === "read") mark("REPLY");
      const unset = literalUnsetNames(c);
      if (
        (VAR_SETTERS.has(c.word) && !(unset && stages.length === 1 && !unset.includes("IFS"))) ||
        (depth > 0 && c.word === "export")
      ) {
        c.args.forEach(mark);
      }
      if (c.word === "printf" || c.word === "print") {
        const at = c.args.indexOf("-v");
        mark(at >= 0 ? c.args[at + 1] : c.args.find((t) => /^-v./.test(t))?.slice(2));
      }
    }
  }
  if (depth !== 0) opaque.all = true;
  return conditional;
}

function knownVar(name: string, ctx: ShellCtx): string | undefined {
  if (ctx.opaque.all || ctx.opaque.names.has(name) || ctx.opaque.defaultAssignments.has(name))
    return undefined;
  return ctx.vars[name] ?? ctx.env[name];
}

const VAR_REF_RE = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;

function expandVars(word: string, ctx: ShellCtx): string {
  return word.replace(
    VAR_REF_RE,
    (m, braced, bare) => knownVar((braced ?? bare) as string, ctx) ?? m,
  );
}

// Unquoted text splits on whitespace and on every character IFS is set to on
// the line.
function splitWords(text: string, ctx: ShellCtx): string[] {
  return text.split(fieldSeparator(ctx)).filter(Boolean);
}

function fieldSeparator(ctx: ShellCtx): RegExp {
  const extra = ctx.opaque.ifs.replace(/[\\\]^-]/g, "\\$&");
  return new RegExp(`[ \t\n${extra}]+`);
}

// A command word with its variables filled in; null when one of them is not
// known, or when another expansion is left (`${=G}`, `${!N}`, `$@`, a
// substitution). A value goes in as it is: bash does not expand it again.
function expandCommandWord(word: string, ctx: ShellCtx): string | null {
  let known = true;
  const text = word.replace(VAR_REF_RE, (m, braced, bare) => {
    const value = knownVar((braced ?? bare) as string, ctx);
    if (value === undefined || value.includes(SUBSTITUTION)) known = false;
    return value ?? m;
  });
  return known && !/[$`]/.test(word.replace(VAR_REF_RE, "")) ? text : null;
}

// Readings past the two that are always kept cost a full pass of the rules
// each, so only the first few are added.
const MAX_ADDED_READINGS = 16;

// Commands a glob in a command word may name (`/usr/bin/g?t`, `/bin/r[m]`).
const GLOB_COMMANDS = ["git", "rm"];
const GLOB_BRACKET_RE = /^\[[!^]?\]?(?:\[:[A-Za-z]+:\]|\[=[^\]]+=\]|\[\.[^\]]+\.\]|[^\]])*\]/;
const MAX_GLOB_WORD = 256;

// The names in `names` a glob in `word` matches, in any letter case.
function globNames(word: string, names: readonly string[]): string[] {
  if (!/[?*[]/.test(word)) return [];
  // A longer word is not matched: it may name any of them.
  if (word.length > MAX_GLOB_WORD) return [...names];
  return names.filter((name) => globMatches(word, name));
}

// Whether a shell glob matches all of `name` in any letter case, since the
// file it matches may be spelled in either (`PUSH` on a case-insensitive
// disk). The glob keeps its own case: lowering it would turn `[!S]` into
// `[!s]` and `[Z-t]` into an empty range. A `[` without its `]` is a
// literal character, so the test command `[` matches nothing here. The match
// walks the glob once against every prefix of the name, so a word of many
// `*` and `?` takes time in proportion to its length, not exponential time.
function globMatches(glob: string, name: string): boolean {
  // reach[j]: the glob read so far matches the first j characters of `name`.
  let reach = Array.from({ length: name.length + 1 }, (_, j) => j === 0);
  for (let i = 0; i < glob.length; ) {
    const char = glob[i] as string;
    const token = (char === "[" ? glob.slice(i).match(GLOB_BRACKET_RE)?.[0] : undefined) ?? char;
    i += token.length;
    const next = reach.map(() => false);
    for (let j = 0; j <= name.length; j++) {
      if (token === "*") next[j] = (reach[j] as boolean) || (j > 0 && (next[j - 1] as boolean));
      else if (j > 0 && reach[j - 1]) {
        const ch = name[j - 1] as string;
        const cases = [ch.toLowerCase(), ch.toUpperCase()];
        next[j] =
          token === "?" ||
          (token.length > 1
            ? cases.some((c) => inBracket(token, c))
            : token.toLowerCase() === cases[0]);
      }
    }
    reach = next;
  }
  return reach[name.length] as boolean;
}

const LETTER_RE = /^[A-Za-z]$/;
const isLower = (letter: string): boolean => letter === letter.toLowerCase();

function inBracket(bracket: string, ch: string): boolean {
  // A character class (`[[:alpha:]]`), an equivalence class (`[[=g=]]`) and a
  // collating symbol (`[[.g.]]`) are not decoded: each may hold any character.
  if (/\[[:=.]/.test(bracket)) return true;
  const negated = /^\[[!^]/.test(bracket);
  const set = bracket.slice(negated ? 2 : 1, -1);
  let found = false;
  for (let i = 0; i < set.length; i++) {
    const from = set[i] as string;
    const to = set[i + 1] === "-" ? set[i + 2] : undefined;
    if (to === undefined) found ||= from === ch;
    else if (LETTER_RE.test(from) && LETTER_RE.test(to) && isLower(from) !== isLower(to)) {
      // Which letters a range between letters of different case holds depends
      // on the locale's collation (macOS bash orders aAbB..zZ, so `[a-Z]` holds
      // every letter and `[!A-z]` holds `a`): any letter may match, negated or not.
      if (LETTER_RE.test(ch)) return true;
      i += 2;
    } else {
      found ||= from <= ch && ch <= to;
      i += 2;
    }
  }
  return found !== negated;
}

// The commands a stage may run when its command word is literal text: the word
// as typed, the words a `{a,b}` list in it expands to (`{git,push} origin main`)
// and, for each of those, every guarded command a glob in it matches.
function literalForms(c: Command): Command[] {
  const forms = [c];
  const braced = braceExpand(c.typed);
  if (braced === null) pendingAsks.push(UNREAD_COMMAND_ASK);
  else if (braced.length > 1) forms.push(reparse([...braced, ...c.args], c));
  for (const form of [...forms]) {
    // A glob with no arguments is a `case` pattern or an array element far
    // more often than a command, and git or rm alone does nothing.
    if (form.args.length === 0) continue;
    for (const name of globNames(form.typed, GLOB_COMMANDS)) {
      forms.push(reparse([name, ...form.args], form));
    }
  }
  return forms;
}

// Git subcommands that some rule reads.
const GUARDED_GIT_SUBCOMMANDS = [
  "checkout",
  "commit",
  "config",
  "merge",
  "push",
  "reset",
  "restore",
  "send-pack",
  "stash",
  "submodule",
  "subtree",
];

// The arguments a git command may run with when a word up to its subcommand
// holds a `{a,b}` list, or the subcommand is a glob: one list for each guarded
// subcommand it may be. Lists are expanded from the left, one word at a time,
// and the subcommand is found again after each, since a list can put options
// in front of it (`git {-p,stash} clear`), sit in an option word that hides it
// (`git -P{,} stash clear`), or lead to another list (`git {-p,-P} {stash,x}`).
// The shell matches a glob against file names, so `git pu?h` runs push beside
// a file named `push`.
function globSubcommandReadings(args: string[]): string[][] {
  const put = (words: string[], from: string[], i: number): string[] => [
    ...from.slice(0, i),
    ...words,
    ...from.slice(i + 1),
  ];
  let words = args;
  let sub = readGitGlobals(words).sub;
  // Words before `from` hold no list: they were searched in an earlier round,
  // or a list made them. Searching each word once keeps a line of long
  // unclosed `{` words linear in the number of rounds.
  let from = 0;
  for (let round = 0; ; round++) {
    let at = -1;
    let braced: string[] | null = null;
    for (let i = from; i <= sub && i < words.length; i++) {
      const w = words[i] as string;
      // A list needs a `}` after its `{`; this skips an unclosed `{` run in
      // linear time instead of the quadratic scan in `braceList`.
      const open = w.indexOf("{");
      if (open < 0 || w.lastIndexOf("}") < open) continue;
      braced = braceExpand(w);
      if (braced === null || braced.length > 1 || braced[0] !== w) {
        at = i;
        break;
      }
    }
    if (at < 0) break;
    if (round >= MAX_ADDED_READINGS) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
      break;
    }
    if (braced === null) {
      if (at === sub) return GUARDED_GIT_SUBCOMMANDS.map((name) => put([name], words, at));
      pendingAsks.push(UNREAD_COMMAND_ASK);
      break;
    }
    // bash drops an empty word a list makes: `git {,push}` runs push.
    const made = braced.filter(Boolean);
    words = put(made, words, at);
    from = at + made.length;
    sub = readGitGlobals(words).sub;
  }
  const subWord = words[sub] ?? "";
  const changed = words.join("\0") !== args.join("\0");
  if (/[?*[]/.test(subWord)) {
    const matched = globNames(subWord, GUARDED_GIT_SUBCOMMANDS).map((name) =>
      put([name], words, sub),
    );
    // bash fills in a variable before it matches the glob, so the words a list
    // made are kept for `stageForms` to fill in and match again. A `$` may also
    // be a character in a bracket (`sta[s$]h`), so the match above stays.
    return changed && /[$`]/.test(subWord) ? [...matched, words] : matched;
  }
  return changed ? [words] : [];
}

// Every command a stage may run: each form of its command word, each again
// with a leading `=` removed, since zsh runs `=git` as the path of git, and
// each git command again with a subcommand written as a glob or a brace list
// read as each guarded subcommand it may be (`git pu?h`). A reading keeps the
// environment, directory and xargs state of the form it comes from.
function stageForms(c: Command, ctx: ShellCtx, seg: ShellSegment): Command[] {
  const forms = commandForms(c, ctx, seg);
  for (const form of [...forms]) {
    if (/^=./.test(form.typed)) forms.push(reparse([form.typed.slice(1), ...form.args], form));
  }
  for (const form of [...forms]) {
    if (form.word !== "git") continue;
    // bash matches a glob after it fills in variables and substitutions
    // (`S=st; git ${S}a?h clear`).
    for (const filled of [
      form.args,
      ...subcommandReadings(form.args, ctx, seg, form.expansionQuotes),
    ]) {
      for (const args of globSubcommandReadings(filled)) {
        forms.push(reparse(["git", ...args], form));
        // bash expands a brace list before it fills in variables, so a
        // variable the list moves into the subcommand is filled in here
        // (`X=st; git {-P,-p} ${X}a?h clear`). Only a trusted value is used:
        // a guess would add a reading to every `git {a,b} $X` command.
        const trusted = trustedSubcommandReading(args, ctx);
        if (!trusted) continue;
        const globbed = globSubcommandReadings(trusted);
        for (const again of globbed.length > 0 ? globbed : [trusted])
          forms.push(reparse(["git", ...again], form));
      }
    }
  }
  return forms;
}

// The commands a stage may run when its command word is not literal text. The
// first two are always among them: the word may be git (`$GIT push`), and it
// may be empty, which leaves the next word as the command (`$UNSET git push`).
// Every other reading is added to those two and never used in their place:
// the word with its variables filled in and split as bash does
// (`G="git push"; $G origin main`), the word with each variable filled in
// with whatever the line last held for it (`read H <<< in; $G$H`), the word
// with a substitution's printed text pasted in
// (`$(echo git push origin main)`), and, when the word still cannot be read,
// every value the line holds (`${=G}`, `${!N}`).
// A variable reference with or without a modifier (`${H:-}`, `${=G}`): the
// modifier may leave the held value as it is. `${!N}` names another variable.
const HELD_REF_RE = /\$\{[=~^]*([A-Za-z_]\w*)[^{}]*\}|\$([A-Za-z_]\w*)/g;
// `${X:-word}`, `${X-word}`, `${X:=word}`, `${X=word}`, `${X:+word}` and
// `${X+word}` may expand to `word`.
const DEFAULT_WORD_RE = /\$\{[A-Za-z_]\w*:?[-=+]([^{}]*)\}/g;
// A `${` reference other than a plain `${NAME}`.
const UNREAD_REF_RE = /\$\{(?![A-Za-z_]\w*\})/;

// The word with each reference that may expand to its default text replaced by
// that text, innermost first (`${X:-${Y:-rm}}`).
function fillDefaultWords(word: string): string {
  let text = word;
  for (let round = 0; round < MAX_ADDED_READINGS; round++) {
    const next = text.replace(DEFAULT_WORD_RE, (_m, inner: string) => inner);
    if (next === text) break;
    text = next;
  }
  return text;
}

function commandForms(c: Command, ctx: ShellCtx, seg: ShellSegment): Command[] {
  if (!/[$`]/.test(c.typed)) return literalForms(c);
  const forms = [c, reparse(c.args, c)];
  // A reading left out, or split by an IFS the hook cannot read, may be the
  // one that matters, so the command asks.
  let unfollowed = ctx.opaque.ifsUnread;
  const add = (text: string, args: string[]): void => {
    if (forms.length >= 2 + MAX_ADDED_READINGS) unfollowed = true;
    else forms.push(reparse([...splitWords(text, ctx), ...args], c));
  };
  // Each text the command word may be, with the arguments that follow it.
  const texts = new Map([[c.typed, c.args]]);
  // The parser splits `${X:-git push}` at the space, so the reference runs on
  // to the argument that closes it.
  let head = c.typed;
  let rest = c.args;
  let open = (head.match(/\$\{/g)?.length ?? 0) - (head.match(/\}/g)?.length ?? 0);
  while (open > 0 && rest.length > 0) {
    const next = rest[0] as string;
    head = `${head} ${next}`;
    rest = rest.slice(1);
    open += (next.match(/\$\{/g)?.length ?? 0) - (next.match(/\}/g)?.length ?? 0);
  }
  if (head !== c.typed) texts.set(head, rest);
  // Every variable filled in with what the line last held for it, trusted or
  // not, so that a command split across them is read joined (`$G$H`).
  const joined = c.typed.replace(HELD_REF_RE, (m, braced, bare) => {
    const name = (braced ?? bare) as string;
    return ctx.guesses.get(name) ?? ctx.vars[name] ?? ctx.env[name] ?? m;
  });
  if (!/[$`]/.test(joined)) texts.set(joined, c.args);
  if (c.typed.includes(SUBSTITUTION)) {
    if (seg.subs.length > MAX_ADDED_READINGS) unfollowed = true;
    for (const inner of seg.subs.slice(0, MAX_ADDED_READINGS)) {
      const output = processSubstitutionOutput(inner);
      if (output !== null)
        texts.set(
          c.typed.replaceAll(SUBSTITUTION, () => output),
          c.args,
        );
    }
  }
  // Each text again with its default texts filled in (`${X:-$(echo rm)}`).
  for (const [text, args] of [...texts]) {
    // The parser cut this reference short; `head` holds it whole.
    if (text === c.typed && head !== c.typed) continue;
    const filled = fillDefaultWords(text);
    // A reference left over (`${1:-rm}`, `${X#y}`, or one nested past
    // MAX_ADDED_READINGS deep) may expand to text the hook does not read.
    if (UNREAD_REF_RE.test(filled)) unfollowed = true;
    if (filled !== text) texts.set(filled, args);
  }
  let unread = false;
  const readings = new Map<string, string[]>();
  for (const [text, args] of texts) {
    const expanded = expandCommandWord(text, ctx);
    if (expanded === null) unread = true;
    else readings.set(expanded, args);
  }
  for (const [text, args] of readings) add(text, args);
  if (unread) {
    const held = [...Object.values(ctx.vars), ...Object.values(ctx.env), ...ctx.guesses.values()];
    for (const value of new Set(held)) add(value, c.args);
  }
  if (unfollowed) pendingAsks.push(UNREAD_COMMAND_ASK);
  return forms;
}

function trackState(c: Command, ctx: ShellCtx, seg: ShellSegment, conditional: boolean): void {
  const unset = literalUnsetNames(c);
  if (VAR_SETTERS.has(c.typed) || c.typed === "print" || c.typed === "printf") {
    for (const arg of c.args) {
      const name = /^[A-Za-z_]\w*/.exec(arg)?.[0];
      if (!name) continue;
      // An unset can fail when the declaration made the variable readonly.
      if (unset && ctx.gitDeclarations.has(name)) ctx.opaque.names.add(name);
      ctx.gitDeclarations.delete(name);
    }
    if (c.typed === "read") ctx.gitDeclarations.delete("REPLY");
  }
  const assigned = (name: string, value: string): void => {
    ctx.gitDeclarations.delete(name);
    ctx.unsetVars.delete(name);
    // A name assigned after `||` may keep its earlier value.
    if (ctx.after === "&&") ctx.chained.add(name);
    else if (ctx.after === "||") ctx.opaque.names.add(name);
    // `G=$(echo git push)`: the printed text is what the value may be. The
    // value itself keeps its placeholder, which leaves the variable unread.
    const sole = seg.subs.length === 1 && seg.clean.split(SUBSTITUTION).length === 2;
    const output =
      sole && value.includes(SUBSTITUTION)
        ? processSubstitutionOutput(seg.subs[0] as string)
        : null;
    if (output === null) ctx.guesses.delete(name);
    else
      ctx.guesses.set(
        name,
        value.replace(SUBSTITUTION, () => output),
      );
  };
  if (c.word === "") {
    // Assigning to an exported name (earlier in the line or in the session's
    // environment) updates what children see; bash keeps the export flag.
    for (const [name, value] of Object.entries(c.env)) {
      assigned(name, value);
      if (name in ctx.env || ctx.exported.has(name) || process.env[name] !== undefined) {
        ctx.env[name] = value;
      } else ctx.vars[name] = value;
    }
  } else if (unset) {
    for (const name of unset) {
      if (conditional || ctx.after === "||") {
        ctx.opaque.names.add(name);
        continue;
      }
      if (ctx.after === "&&") ctx.chained.add(name);
      delete ctx.vars[name];
      delete ctx.env[name];
      ctx.exported.delete(name);
      ctx.guesses.delete(name);
      ctx.unsetVars.add(name);
    }
  } else if (c.typed === "export") {
    for (const t of c.args) {
      const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/s);
      if (!m) continue;
      const name = m[1] as string;
      if (m[2] !== undefined) assigned(name, m[2]);
      const value = m[2] ?? ctx.vars[name];
      if (value !== undefined) {
        ctx.env[name] = value;
        delete ctx.vars[name];
      } else ctx.exported.add(name);
    }
  } else if (SCALAR_DECLARATIONS.has(c.typed) && c.args.every((arg) => !/^[-+]/.test(arg))) {
    for (const arg of c.args) {
      const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(arg);
      if (assignment && !conditional && ctx.after !== "&&" && ctx.after !== "||")
        ctx.gitDeclarations.set(assignment[1] as string, assignment[2] ?? "");
    }
  } else if (c.typed === "read" && c.hereStrings[0] !== undefined) {
    // `read -r G <<< 'git push'`: the here-string is what the names may hold.
    const names = c.args.filter((t) => /^[A-Za-z_]\w*$/.test(t));
    for (const name of names.length > 0 ? names : ["REPLY"]) {
      ctx.guesses.set(name, c.hereStrings[0]);
    }
  } else if (c.typed === "cd" || c.typed === "pushd" || c.typed === "popd") {
    const target = c.args.find((t) => t === "-" || !t.startsWith("-"));
    // Where the command leaves a shell that was in `dir`.
    const move = (dir: string | null): string | null => {
      if (c.typed === "popd") return null;
      if (target === undefined) return homedir();
      if (target === "~" || target.startsWith("~/")) return join(homedir(), target.slice(1));
      if (
        c.typed === "cd" &&
        !isAbsolute(target) &&
        (c.env.CDPATH ?? ctx.env.CDPATH ?? ctx.vars.CDPATH ?? process.env.CDPATH) !== undefined
      )
        return null;
      // Bash expands `~` only at the start of a word; Windows short names (`RUNNER~1`) carry one mid-path.
      if (/[$`*?[]/.test(target) || target.startsWith("~") || target === "-" || !dir) return null;
      const destination = resolve(dir, target);
      if (!c.args.some((arg) => /^-[LP]*P[LP]*$/.test(arg))) return destination;
      if (target.split(/[\\/]/).includes("..")) return null;
      try {
        const physical = realpathSync(isAbsolute(target) ? target : `${dir}${sep}${target}`);
        return physical === destination ? destination : null;
      } catch {
        return null;
      }
    };
    const before = [ctx.dir, ...ctx.elseDirs];
    ctx.dir = move(ctx.dir);
    ctx.elseDirs = otherDirs(ctx.elseDirs.map(move));
    // Behind `||` the command may not have run; behind `&&` it ran if the
    // rest of its chain does.
    if (ctx.after === "||") ctx.elseDirs = otherDirs([...ctx.elseDirs, ...before]);
    else if (ctx.after === "&&") ctx.chainDirs.push(...before);
  }
}

// bash and zsh reject `$` in an alias name, so no command word is this key. It
// holds the texts of aliases whose name the hook cannot read: any command word
// may run them.
const ANY_ALIAS = "$";
// An alias text the hook cannot read (`read 'BASH_ALIASES[p]'`): running the
// name asks. No command line the hook reads as text holds a NUL.
const UNREAD_ALIAS = "\0";
const LOOKUP_KINDS: Readonly<Record<string, LookupKind>> = {
  BASH_ALIASES: "alias",
  aliases: "alias",
  galiases: "global",
  saliases: "suffix",
  functions: "function",
  commands: "command",
};
type LookupKind = "alias" | "global" | "suffix" | "function" | "command";
type LookupTable = Map<string, string[] | null>;
const ALIAS_TABLE = `(${Object.keys(LOOKUP_KINDS).join("|")})`;
const ALIAS_STAGE_RE = new RegExp(ALIAS_TABLE);
const ALIAS_TABLE_RE = new RegExp(`^${ALIAS_TABLE}\\[(.*?)\\](\\+?)=(.*)$`, "s");
const ALIAS_TARGET_RE = new RegExp(`^${ALIAS_TABLE}\\[(.*)\\]$`, "s");
const ALIAS_DEFAULT_HEAD_RE = new RegExp(`\\$\\{${ALIAS_TABLE}\\[`, "y");
const ALIAS_ARRAY_RE = new RegExp(`(?:^|[\\s<>])${ALIAS_TABLE}\\+?=$`);
const DECLARE_BUILTINS = new Set(["declare", "typeset", "local", "readonly"]);
function tableKind(name: string | undefined): LookupKind | undefined {
  return name !== undefined && Object.hasOwn(LOOKUP_KINDS, name) ? LOOKUP_KINDS[name] : undefined;
}

// The `${BASH_ALIASES[p]:=TEXT}` defaults in `stage` (also `=` and `::=`),
// each of which sets the entry when it is unset: the key and the text, or
// UNREAD_ALIAS for a text that is more than plain words or one single-quoted
// string. Text in single quotes or behind a backslash is not expanded, so it
// sets nothing. One pass with a stack of the open `${`, so a line of many
// unclosed ones stays linear.
function aliasDefaults(stage: string): Array<[string, string, string]> {
  const found: Array<[string, string, string]> = [];
  // Each open `${`: its key while it is read, then the start of its default
  // text and whether it opened inside double quotes; null for any other `${`.
  const open: Array<
    | { table: string; key: number }
    | { table: string; key: string; from: number; quoted: boolean }
    | null
  > = [];
  let dq = false;
  for (let j = 0; j < stage.length; j++) {
    const ch = stage[j] as string;
    const top = open.at(-1);
    if (ch === "\\") j++;
    else if (ch === "'" && !dq) {
      const end = stage.indexOf("'", j + 1);
      if (end < 0) break;
      j = end;
    } else if (ch === '"') dq = !dq;
    else if (ch === "$" && stage[j + 1] === "{") {
      ALIAS_DEFAULT_HEAD_RE.lastIndex = j;
      const head = ALIAS_DEFAULT_HEAD_RE.exec(stage);
      open.push(head ? { table: head[1] as string, key: j + head[0].length } : null);
      j = head ? j + head[0].length - 1 : j + 1;
    } else if (ch === "]" && top && !("from" in top)) {
      const op = /^:{0,2}=/.exec(stage.slice(j + 1, j + 4))?.[0];
      const key = stage.slice(top.key, j);
      open[open.length - 1] =
        op === undefined ? null : { table: top.table, key, from: j + 1 + op.length, quoted: dq };
      if (op !== undefined) j += op.length;
    } else if (ch === "}" && top !== undefined) {
      open.pop();
      if (top === null || !("from" in top)) continue;
      const text = stage.slice(top.from, j);
      const single = top.quoted ? null : /^'([^']*)'$/.exec(text)?.[1];
      found.push([
        top.table,
        top.key,
        /^[^'"\\$`{}]*$/.test(text) ? text : (single ?? UNREAD_ALIAS),
      ]);
    }
  }
  return found;
}

// The variables `read ARGS` may write: the names after its options, and the
// array of bash's `-a`. bash's `-p`, `-t`, `-n`, `-N` and `-i` take a value,
// where zsh's take none (`-t` and `-k` an optional number), so zsh writes the
// word after them; that word counts unless it is bash's BASH_ALIASES, which
// zsh does not read as aliases. `-d` and `-u` take a value in both.
function readTargets(args: string[]): string[] {
  const targets: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i] as string;
    if (t === "--") {
      i++;
      break;
    }
    if (!/^-./.test(t)) break;
    const at = t.slice(1).search(/[adinNptuk]/);
    if (at < 0) continue;
    const flag = t[at + 1] as string;
    const attached = t.slice(at + 2);
    const value = attached !== "" ? attached : args[++i];
    if (value === undefined) break;
    if (
      flag === "a" ||
      (attached === "" && !"du".includes(flag) && !value.startsWith("BASH_ALIASES"))
    )
      targets.push(value);
  }
  return [...targets, ...args.slice(i)];
}

// The variables `printf ARGS` may write: the value of each `-v` before the
// format. Every word after the format is printed.
function printfTargets(args: string[], print = false): string[] {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i] as string;
    if (t === "--" || !t.startsWith("-") || t === "-") break;
    if (print && /^-[^v]*v$/.test(t)) targets.push(args[++i] ?? "");
    else if (t === "-v") targets.push(args[++i] ?? "");
    else if (t.startsWith("-v")) targets.push(t.slice(2));
  }
  return targets;
}

// The names an alias name word may give: each word a `{a,b}` list in it makes,
// with its variables filled in, or ANY_ALIAS when one cannot be read. A value
// with whitespace is split by bash (`N='p q'; alias $N=...` defines q).
function aliasNames(word: string, ctx: ShellCtx, expandBraces = true): string[] {
  return (expandBraces ? (braceExpand(word) ?? [ANY_ALIAS]) : [word])
    .map((name) => (/[$`]/.test(name) ? (expandCommandWord(name, ctx) ?? ANY_ALIAS) : name))
    .map((name) => (/[ \t\n$`]/.test(name) ? ANY_ALIAS : name))
    .filter(Boolean);
}

// The `NAME=TEXT` definitions one `alias` argument makes. A `{a,b}` list that
// opens before the first `=` may span the `=` (`alias {p=x,q=y}`), so the
// whole argument is expanded before it is split. Null past the expansion cap.
function aliasDefinitions(arg: string, raw?: string): Array<[string, string]> | null {
  const eq = arg.indexOf("=");
  if (eq < 0) return [];
  const words = !arg.slice(0, eq).includes("{")
    ? [arg]
    : raw === undefined
      ? braceExpand(arg)
      : (rawBraceWords(raw, { chars: 0 }, true)?.flatMap((word) => shellWords(word)) ?? null);
  if (words === null) return null;
  return words.flatMap((word) => {
    const m = word.match(/^([^= \t\n]+)=(.*)$/s);
    return m ? [[m[1] as string, m[2] as string] as [string, string]] : [];
  });
}

interface StageWord {
  value: string;
  start: number;
  end: number;
  quoted: boolean;
  expansions: number[];
}

function stageWords(stage: string): StageWord[] {
  const quotes: boolean[] = [];
  const expansions: number[][] = [];
  const spans: Array<{ start: number; end: number }> = [];
  return shellWords(stage, quotes, undefined, expansions, undefined, spans).map((value, i) => ({
    value,
    ...(spans[i] as { start: number; end: number }),
    quoted: quotes[i] ?? false,
    expansions: expansions[i] ?? [],
  }));
}

function commandWords(words: StageWord[]): StageWord[] {
  return words.filter((w, i) => !w.value.startsWith(OP) && !words[i - 1]?.value.startsWith(OP));
}

const LITERAL_TABLE_WORD =
  /^(?:[^\\'"$`#;&|<>()*?{}[\]~]|\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\$`])*")*$/;
const SAFE_HASH_TARGET = /^\/(?:usr\/)?bin\/(?:true|false|echo|pwd)$/;

function trackAliases(
  c: Command,
  ctx: ShellCtx,
  depth: number,
  stage?: string,
  arrays?: ShellSegment["arrays"],
): void {
  // Keep every definition because a conditional write may not run.
  const record = (kind: LookupKind, name: string, text: string): void => {
    const table = ctx.lookups[kind];
    const value =
      kind === "suffix" ||
      ((kind === "alias" || kind === "global") && RESERVED_ALIAS_WORDS.has(name)) ||
      (kind === "command" && !SAFE_HASH_TARGET.test(text))
        ? UNREAD_ALIAS
        : text;
    const texts = table.get(name);
    if (texts === null || texts?.includes(value)) return;
    const next = [...(texts ?? []), value];
    table.set(name, next.length > MAX_ADDED_READINGS ? null : next);
  };
  const recordEntry = (
    kind: LookupKind,
    key: string,
    text: string,
    append = false,
    expandBraces = true,
  ): void => {
    for (const name of aliasNames(key, ctx, expandBraces)) {
      const before = append ? [...(ctx.lookups[kind].get(name) ?? []), ""] : [""];
      for (const start of before) {
        record(
          kind,
          name,
          start === UNREAD_ALIAS || text === UNREAD_ALIAS ? UNREAD_ALIAS : start + text,
        );
      }
    }
  };
  const entry = (word: string, expansions: readonly number[]): boolean => {
    const m = ALIAS_TABLE_RE.exec(word);
    const kind = tableKind(m?.[1]);
    if (!m || !kind) return false;
    const value = m[4] as string;
    const unread = expansions.some((at) => at >= word.length - value.length);
    recordEntry(kind, m[2] as string, unread ? UNREAD_ALIAS : value, m[3] === "+");
    return true;
  };
  const target = (word: string): void => {
    const m = ALIAS_TARGET_RE.exec(word);
    const kind = tableKind(m?.[1] ?? word);
    if (kind) recordEntry(kind, m?.[2] ?? ANY_ALIAS, UNREAD_ALIAS);
  };
  const pairs = (kind: LookupKind, words: string[], unread: boolean): void => {
    if (unread || words.length % 2 !== 0) {
      record(kind, ANY_ALIAS, UNREAD_ALIAS);
      return;
    }
    for (let i = 0; i < words.length; i += 2) {
      recordEntry(kind, words[i] as string, words[i + 1] as string);
    }
  };

  const tableAppends = new Set<string>();
  if (arrays?.length && stage !== undefined) {
    for (const { start, end } of commandWords(stageWords(stage))) {
      const raw = stage.slice(start, end);
      if (COMMAND_KEYWORDS.has(raw) || ALIAS_TABLE_RE.test(raw)) continue;
      if (!/^[A-Za-z_]\w*\+?=/.test(raw)) break;
      if (raw.endsWith("+=")) tableAppends.add(raw.slice(0, -2));
    }
  }
  for (const { name, text } of arrays ?? []) {
    const kind = tableKind(name);
    if (!kind) continue;
    if (
      !Object.hasOwn(c.lead.env, name) &&
      !DECLARE_BUILTINS.has(c.typed) &&
      !tableAppends.has(name)
    )
      continue;
    const literal = joinContinuations(text);
    const words = stageWords(literal);
    pairs(
      kind,
      words.map((w) => w.value),
      !LITERAL_TABLE_WORD.test(literal),
    );
  }
  const offsets = {
    args: [] as number[][],
    writes: [] as number[][],
    rawArgs: [] as (string | undefined)[],
  };
  if (
    stage !== undefined &&
    (DECLARE_BUILTINS.has(c.typed) ||
      c.typed === "alias" ||
      c.typed === "hash" ||
      /[$`]/.test(c.typed))
  ) {
    parseShellCommand(stage, offsets);
  }
  const argExpansions = (i: number): readonly number[] =>
    offsets.args[i] ?? (c.expandedArgs[i] ? [Infinity] : []);
  if (stage !== undefined && ALIAS_STAGE_RE.test(stage)) {
    for (const [table, key, text] of aliasDefaults(stage)) {
      const kind = tableKind(table);
      if (kind) recordEntry(kind, key, text);
    }
    for (const { value, expansions } of commandWords(stageWords(stage))) {
      if (entry(value, expansions)) continue;
      if (!COMMAND_KEYWORDS.has(value) && !/^[A-Za-z_]\w*\+?=/.test(value)) break;
    }
  }
  if (DECLARE_BUILTINS.has(c.typed)) {
    for (const [i, arg] of c.args.entries()) entry(arg, argExpansions(i));
  } else if (c.typed === "read" || c.typed === "printf" || c.typed === "print") {
    const targets =
      c.typed === "read" ? readTargets(c.args) : printfTargets(c.args, c.typed === "print");
    for (const word of targets) target(word);
  } else if (c.typed === "zstyle") {
    if (c.args.includes("-s")) target(c.args.at(-1) ?? "");
  } else if (c.typed === "set") {
    const option = c.args.findIndex((arg) => /^-[^-]*A$/.test(arg));
    const kind = option === -1 ? undefined : tableKind(c.args[option + 1]);
    if (kind) {
      const values = c.args.slice(option + 2);
      const trailing =
        stage === undefined ? [] : commandWords(stageWords(stage)).slice(-values.length);
      pairs(
        kind,
        values,
        c.expandedArgs.slice(option + 2).some(Boolean) ||
          (stage !== undefined &&
            values.length > 0 &&
            trailing.some((w) => !LITERAL_TABLE_WORD.test(stage.slice(w.start, w.end)))),
      );
    }
  } else if (c.typed === "alias" || c.typed === "hash" || /[$`]/.test(c.typed)) {
    let kind: LookupKind = c.typed === "hash" ? "command" : "alias";
    if (c.typed === "hash" && c.args.some((arg) => /^-[^-]*d/.test(arg))) return;
    for (const [i, arg] of c.args.entries()) {
      if (c.typed === "alias" && /^-[a-z]+$/i.test(arg)) {
        if (arg.includes("g")) kind = "global";
        if (arg.includes("s")) kind = "suffix";
        continue;
      }
      const raw = offsets.rawArgs[i];
      const definitions = aliasDefinitions(arg, raw);
      if (definitions === null) record(kind, ANY_ALIAS, UNREAD_ALIAS);
      const eq = arg.indexOf("=");
      const unread = argExpansions(i).some((at) => at > eq);
      for (const [word, text] of definitions ?? [])
        recordEntry(kind, word, unread ? UNREAD_ALIAS : text, false, raw === undefined);
    }
  } else if (c.typed === "eval" && depth < MAX_DEPTH) {
    const script = (c.args[0] === "--" ? c.args.slice(1) : c.args).join(" ");
    for (const seg of boundedShellScan(script, SHELL_TABLE_OPTIONS).segments) {
      for (const stage of splitPipes(seg.clean)) {
        trackAliases(parseCommand(stage), ctx, depth + 1, stage, seg.arrays);
      }
    }
  }
}

// Past this many the alternatives are not followed: the directory is unknown.
const MAX_ELSE_DIRS = 8;

function otherDirs(dirs: Array<string | null>): Array<string | null> {
  const unique = [...new Set(dirs)];
  return unique.length > MAX_ELSE_DIRS ? [null] : unique;
}

// One context for each directory the command may run in.
function dirReadings(ctx: ShellCtx): ShellCtx[] {
  const others = ctx.elseDirs.filter((dir) => dir !== ctx.dir);
  if (others.length === 0) return [ctx];
  return [ctx.dir, ...others].map((dir) => ({ ...ctx, dir, elseDirs: [] }));
}

// Ends the command in front of `joiner`. A value assigned after `&&` holds only
// for the rest of its `&&` chain: past it, the assignment may not have run. The
// same goes for a `cd`.
function endCommand(ctx: ShellCtx, joiner: ShellSegment["joiner"]): void {
  if (joiner !== "&&") {
    for (const name of ctx.chained) ctx.opaque.names.add(name);
    ctx.chained.clear();
    ctx.elseDirs = otherDirs([...ctx.elseDirs, ...ctx.chainDirs]);
    ctx.chainDirs = [];
  }
  ctx.after = joiner;
}

// --- Rule: git hook skips ---------------------------------------------------
//
// `--no-verify` (and any unambiguous prefix git accepts), `commit -n`, hook
// runner switches in the environment, and a `core.hooksPath` override all let a
// commit, push, or merge skip the repo's hooks. The rule reads the parsed
// command, not the text, so a commit message that merely mentions a flag
// passes.

function isHookSkipEnv(name: string, rawValue: string): boolean {
  const value = rawValue.toLowerCase();
  if (name === "HUSKY" || name === "LEFTHOOK") return value === "0" || value === "false";
  if (/^(SKIP|SKIP_HOOKS?|HUSKY_SKIP_HOOKS|SKIP_SIMPLE_GIT_HOOKS|LEFTHOOK_EXCLUDE)$/.test(name)) {
    return value !== "" && value !== "0" && value !== "false";
  }
  if (/^GIT_CONFIG_KEY_\d+$/.test(name)) return value === "core.hookspath";
  if (name === "GIT_CONFIG_PARAMETERS") return value.includes("core.hookspath");
  return false;
}

// `commit -m <msg>` and friends take a value; skip it so a message that happens
// to read `--no-verify` is not mistaken for the flag.
const COMMIT_VALUE_FLAGS = new Set([
  "-m",
  "-F",
  "-C",
  "-c",
  "-t",
  "--message",
  "--file",
  "--author",
  "--date",
  "--template",
  "--reuse-message",
  "--reedit-message",
]);
const GIT_VALUE_OPTS = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);
const NO_VERIFY_RE = /^--no-v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?$/;

// `-n` bundled into short flags, stopping at the first flag that takes a value
// (`-m<msg>`, `-C<commit>`): everything after it is that value, not more flags.
function hasShortNoVerify(token: string): boolean {
  if (!/^-[a-zA-Z]+/.test(token)) return false;
  for (const ch of token.slice(1)) {
    if (ch === "n") return true;
    if ("mFCctuS".includes(ch)) return false;
  }
  return false;
}

function checkGitHookSkips(c: Command, ctx: ShellCtx, seg: ShellSegment, cmd: string): void {
  // A command word the hook cannot read (`$G commit`) may be git.
  if (c.word !== "git" && !c.typed.includes("$")) return;
  const readings = c.word === "git" ? subcommandReadings(c.args, ctx, seg, c.expansionQuotes) : [];
  for (const args of [c.args, ...readings]) checkHookSkipArgs(args, c, ctx, cmd);
}

function checkHookSkipArgs(a: string[], c: Command, ctx: ShellCtx, cmd: string): void {
  const configKeys: string[] = [];
  let i = 0;
  while (i < a.length && (a[i] as string).startsWith("-")) {
    const t = a[i] as string;
    if (t === "-c" || t === "--config-env") {
      configKeys.push(a[i + 1] ?? "");
      i += 2;
    } else if (t.startsWith("--config-env=")) {
      configKeys.push(t.slice("--config-env=".length));
      i++;
    } else {
      i += GIT_VALUE_OPTS.has(t) ? 2 : 1;
    }
  }
  const sub = a[i] ?? "";
  const rest = a.slice(i + 1);
  const hooksPathKey = configKeys.some((k) => k.split("=")[0]?.toLowerCase() === "core.hookspath");

  if (sub === "config") {
    const pos = rest.filter((t) => !t.startsWith("-"));
    const reads = rest.some((t) =>
      /^--(?:get|get-all|get-regexp|unset|unset-all|list)$|^-l$/.test(t),
    );
    if (!reads && pos[0]?.toLowerCase() === "core.hookspath" && pos.length >= 2) {
      block("git config sets core.hooksPath, which disables the repo's git hooks", cmd);
    }
    return;
  }
  if (sub !== "commit" && sub !== "push" && sub !== "merge") return;

  const reason = `git ${sub} skips git hooks`;
  if (hooksPathKey) block(`${reason} (-c core.hooksPath)`, cmd);
  for (const [name, value] of Object.entries({ ...ctx.env, ...c.env })) {
    if (isHookSkipEnv(name, value)) block(`${reason} (${name} is set)`, cmd);
  }
  for (let j = 0; j < rest.length; j++) {
    const t = rest[j] as string;
    if (t === "--") break;
    if (NO_VERIFY_RE.test(t)) block(`${reason} (--no-verify)`, cmd);
    if (sub === "commit") {
      if (COMMIT_VALUE_FLAGS.has(t)) j++;
      else if (hasShortNoVerify(t)) block(`${reason} (-n is --no-verify for commit)`, cmd);
    }
  }
}

// --- Rule: updates of main or master ----------------------------------------
//
// A push to main or master asks the user through the permission prompt. Org repos
// whose rulesets require a PR reject it anyway, but repos without one accept it,
// and an agent reads a history of direct pushes as permission. GitHub org rulesets
// already block deleting and force-pushing main, so deletes are not checked here.
//
// The rule reads `git push`, `git subtree push` and `git send-pack` (and `gh api`
// branch writes, in the gh rule). A forced update of main blocks. A destination,
// remote, branch or repository that cannot be read (a variable not set earlier
// on the line, a command substitution, xargs input, an earlier checkout, an
// unreadable `-C`, `--git-dir`, config set on the command line) asks, and so
// does a push that recurses into submodules, whose branches are not known. A
// push to a remote on the local disk is not checked. A bare push reads the push
// settings in git config, with one `git config` call made only when the answer
// matters. SECURITY.md lists what the rule does not see.

const pendingAsks: string[] = [];
const MAIN_PUSH_ASK =
  "git push to main or master: approve only if the user asked for a direct push in this conversation; otherwise push a branch and open a PR";
const UNKNOWN_PUSH_ASK =
  "git push to a branch or repository the hook cannot read (a variable, command substitution, xargs input, an earlier checkout, or config set on the command line): approve only if it does not update main or master, or the user asked for a direct push";
const UNREAD_COMMAND_ASK =
  "a command word or script the hook cannot read in full (more substitutions or values than it follows, a brace list it does not expand, or words split by an IFS it cannot read): approve only if it does not push to main or master, skip git hooks, write to another owner's repository or read a secret file";
const XARGS_INPUT_ASK =
  "xargs adds words the hook cannot read (a file, a command's output, or input it splits or places its own way) to git or rm: approve only if they cannot clear stashes, reset or check out over work, skip git hooks or delete recursively";
const SUBMODULE_PUSH_ASK =
  "git push --recurse-submodules=on-demand also pushes each submodule's current branch, which may be main or master: approve only if the user asked for that push";

// Options of each ref-updating command that take a separate value.
const REF_UPDATE_VALUE_OPTS = {
  push: new Set([
    "-o",
    "--push-option",
    "--repo",
    "--recurse-submodules",
    "--receive-pack",
    "--exec",
  ]),
  "send-pack": new Set(["--receive-pack", "--exec", "--remote", "--push-option"]),
  "subtree push": new Set([
    "-P",
    "--prefix",
    "-m",
    "--message",
    "--annotate",
    "-b",
    "--branch",
    "--onto",
  ]),
};

interface RefUpdate {
  verb: keyof typeof REF_UPDATE_VALUE_OPTS;
  /** The repository argument as written; undefined when git picks the remote. */
  remote: string | undefined;
  /** Refspecs as written; null when git picks them (`git push`, `git push origin`). */
  refspecs: string[] | null;
  everyBranch: boolean;
  mirror: boolean;
  /** `--force`, `-f` or `--force-with-lease`. */
  forced: boolean;
  /** `send-pack --stdin` reads its refs from stdin. */
  fromStdin: boolean;
  submodules: boolean;
}

// Options in front of a git subcommand: the directories `-C` moves into, whether
// `--git-dir`/`--work-tree` point git at another repository, and the config keys
// `-c`/`--config-env` set. `sub` is the index of the subcommand.
interface GitGlobals {
  sub: number;
  dirs: string[];
  otherRepo: boolean;
  configKeys: string[];
  aliases?: Map<string, string | { env: string }>;
}

function readGitGlobals(args: string[], readAliases = false): GitGlobals {
  const g: GitGlobals = { sub: 0, dirs: [], otherRepo: false, configKeys: [] };
  let i = 0;
  while (i < args.length && (args[i] as string).startsWith("-")) {
    const t = args[i] as string;
    const next = args[i + 1] ?? "";
    if (t === "-C") g.dirs.push(next);
    else if (t === "-c" || t === "--config-env" || t.startsWith("--config-env=")) {
      const entry = t.startsWith("--config-env=") ? t.slice("--config-env=".length) : next;
      const equals = entry.indexOf("=");
      const key = equals < 0 ? entry : entry.slice(0, equals);
      g.configKeys.push(key);
      if (readAliases && key.toLowerCase().startsWith("alias.")) {
        const value = equals < 0 ? "" : entry.slice(equals + 1);
        g.aliases ??= new Map();
        g.aliases.set(key.slice(6).toLowerCase(), t === "-c" ? value : { env: value });
      }
    } else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(t)) g.otherRepo = true;
    i += t === "-c" || t === "--config-env" || GIT_VALUE_OPTS.has(t) ? 2 : 1;
  }
  g.sub = i;
  return g;
}

// More readings of a git command's arguments when its subcommand is not literal
// text (`git $P`, `git $(echo push)`); none when it is. A variable the hook
// trusts is filled in. Any other word is read as nothing, which leaves the next
// word as the subcommand (`git $UNSET push`), as `push`, and as each guess the
// line holds: a variable's guess, or a substitution's printed text.
function hasQuotedExpansion(quotes: Command["expansionQuotes"][number]): boolean {
  return quotes !== undefined && [...quotes.values()].includes(true);
}

function subcommandReadings(
  args: string[],
  ctx: ShellCtx,
  seg: ShellSegment,
  quotes?: Command["expansionQuotes"],
): string[][] {
  const at = readGitGlobals(args).sub;
  const word = args[at];
  if (word === undefined || !/[$`]/.test(word)) return [];
  const quoted = hasQuotedExpansion(quotes?.[at]);
  const put = (text: string): string[] => [
    ...args.slice(0, at),
    ...(quoted ? [text] : splitWords(text, ctx)),
    ...args.slice(at + 1),
  ];
  const trusted = trustedSubcommandReading(args, ctx, quotes);
  if (trusted) return [trusted];
  const guessed = word.replace(VAR_REF_RE, (m, braced, bare) => {
    const name = (braced ?? bare) as string;
    return ctx.guesses.get(name) ?? knownVar(name, ctx) ?? m;
  });
  const texts = new Set(["", "push", guessed]);
  if (word.includes(SUBSTITUTION) && seg.subs.length > MAX_ADDED_READINGS) {
    pendingAsks.push(UNREAD_COMMAND_ASK);
  }
  for (const inner of seg.subs.slice(0, MAX_ADDED_READINGS)) {
    const output = processSubstitutionOutput(inner);
    if (output !== null) texts.add(guessed.replaceAll(SUBSTITUTION, () => output));
  }
  return [...texts].filter((text) => !/[$`]/.test(text)).map(put);
}

// The arguments with variables in the subcommand word filled in; null when the
// word holds none, or one the hook does not trust.
function trustedSubcommandReading(
  args: string[],
  ctx: ShellCtx,
  quotes?: Command["expansionQuotes"],
): string[] | null {
  const at = readGitGlobals(args).sub;
  const word = args[at];
  if (word === undefined || !/[$`]/.test(word)) return null;
  const trusted = expandVars(word, ctx);
  if (/[$`]/.test(trusted)) return null;
  const words = hasQuotedExpansion(quotes?.[at]) ? [trusted] : splitWords(trusted, ctx);
  return [...args.slice(0, at), ...words, ...args.slice(at + 1)];
}

function expandGitWord(
  word: string,
  quotes: ReadonlyMap<number, boolean> | undefined,
  lookup: Parameters<typeof expandShellParameter>[1],
  ctx: ShellCtx,
): string[] | null {
  if (!quotes?.size) return null;
  const separator = fieldSeparator(ctx);
  const fields: string[] = [];
  let field = "";
  let end = 0;
  let quoted = false;
  let unread = false;
  const push = (): void => {
    if (field || quoted) fields.push(field);
    field = "";
    quoted = false;
  };
  const expanded = expandShellParameter(word, lookup, (value, from, to) => {
    if (!quotes.has(from)) {
      unread = true;
      return;
    }
    field += word.slice(end, from);
    end = to;
    if (quotes.get(from)) {
      field += value;
      quoted = true;
    } else {
      if (ctx.opaque.ifsUnread) unread = true;
      const [first = "", ...rest] = value.split(separator);
      field += first;
      for (const piece of rest) {
        push();
        field = piece;
      }
    }
  });
  if (expanded === null || unread) return null;
  field += word.slice(end);
  push();
  return fields;
}

function gitShellParameter(
  name: string,
  ctx: ShellCtx,
  assignsDefault: boolean,
): string | undefined | null {
  // The shell parameter expander uses undefined for a known unset variable.
  const defaults = ctx.opaque.defaultAssignments.get(name);
  if (defaults !== undefined && !(assignsDefault && defaults === 1)) return null;
  const declared = ctx.gitDeclarations.get(name);
  if (declared !== undefined) return /[$`]/.test(declared) ? null : declared;
  if (ctx.opaque.all || ctx.opaque.names.has(name)) return null;
  if (ctx.unsetVars.has(name)) return undefined;
  const stored = Object.hasOwn(ctx.vars, name)
    ? ctx.vars[name]
    : Object.hasOwn(ctx.env, name)
      ? ctx.env[name]
      : undefined;
  return stored === undefined || /[$`]/.test(stored) ? null : stored;
}

function expandedGitArgs(c: Command, ctx: ShellCtx, seg: ShellSegment): string[] | null {
  if (!c.expandedArgs.some(Boolean)) return null;
  const args: string[] = [];
  let sub: string | undefined;
  let value = false;
  let configValue = false;
  let inlineAlias = false;
  let changed = false;
  for (const [i, word] of c.args.entries()) {
    const guarded = sub === undefined || GUARDED_GIT_SUBCOMMANDS.includes(sub);
    const quotes = c.expansionQuotes[i];
    const canSplit = !quotes?.size || [...quotes.values()].includes(false);
    const canBeFlag = /^[-$`]/.test(word) && !/^--[^$=]+=/.test(word);
    const nestedCommand = sub === "stash" || sub === "submodule" || sub === "subtree";
    let words = [word];
    const operationWord =
      configValue ||
      inlineAlias ||
      (guarded && !value && (sub === undefined || canBeFlag || nestedCommand));
    if (c.expandedArgs[i] && (operationWord || (guarded && canSplit))) {
      const script = word === SUBSTITUTION && seg.subs.length === 1 ? seg.subs[0] : undefined;
      const literal =
        script === undefined ? undefined : /^echo[ \t]+([A-Za-z][\w-]*)[ \t]*$/.exec(script)?.[1];
      const branch =
        script !== undefined && CURRENT_BRANCH_SUB_RE.test(script) ? branchIn(ctx.dir, ctx) : null;
      const lookup = (name: string, assignsDefault: boolean) =>
        gitShellParameter(name, ctx, assignsDefault);
      const known = literal ?? branch;
      let expanded =
        known === null
          ? expandGitWord(word, quotes, lookup, ctx)
          : canSplit
            ? ctx.opaque.ifsUnread
              ? null
              : splitWords(known, ctx)
            : [known];
      if (expanded === null) {
        pendingAsks.push(UNREAD_COMMAND_ASK);
        // A literal default may still expose a block when the variable is unset.
        if (/\$\{[A-Za-z_]\w*:[-=]/.test(word)) {
          expanded = expandGitWord(
            word,
            quotes,
            (name, assignsDefault) => lookup(name, assignsDefault) ?? undefined,
            ctx,
          );
        }
      }
      if (expanded !== null) {
        if (!operationWord && expanded.length > 1) pendingAsks.push(UNREAD_COMMAND_ASK);
        changed ||= expanded.length !== 1 || expanded[0] !== word;
        words = expanded;
      }
    }
    args.push(...words);
    for (const arg of words) {
      if (arg === "--" && sub !== undefined && !value && !inlineAlias) {
        args.push(...c.args.slice(i + 1));
        return changed ? args : null;
      }
      if (value) {
        value = false;
        configValue = false;
      } else if (sub === undefined) {
        if (!arg.startsWith("-")) {
          sub = arg;
          inlineAlias = gitAlias(readGitGlobals(args, true), sub) !== undefined;
        } else {
          configValue = arg === "-c" || arg === "--config-env";
          value = GIT_VALUE_OPTS.has(arg) || configValue;
        }
      } else if (sub === "commit") value = COMMIT_VALUE_FLAGS.has(arg);
      else if (sub === "push" || sub === "send-pack") {
        value = REF_UPDATE_VALUE_OPTS[sub].has(gitRiskOption(sub, arg));
      } else {
        value = arg === "--pathspec-from-file" || (sub === "restore" && arg === "--source");
      }
    }
  }
  return changed ? args : null;
}

// Null when the args are not a ref update, or one that changes nothing
// (`--dry-run`, `--delete`, a subtree push without its ref).
function readRefUpdate(args: string[]): (RefUpdate & { globals: GitGlobals }) | null {
  const globals = readGitGlobals(args);
  let i = globals.sub;
  let verb: RefUpdate["verb"];
  if (args[i] === "push" || args[i] === "send-pack") verb = args[i] as RefUpdate["verb"];
  else if (args[i] === "subtree") {
    // `git subtree -P lib push`: subtree takes its options on either side of the verb.
    let j = i + 1;
    while (j < args.length && (args[j] as string).startsWith("-")) {
      j += REF_UPDATE_VALUE_OPTS["subtree push"].has(args[j] as string) ? 2 : 1;
    }
    if (args[j] !== "push") return null;
    verb = "subtree push";
    i = j;
  } else return null;
  const subtree = verb === "subtree push";
  const positional: string[] = [];
  let everyBranch = false;
  let mirror = false;
  let tagsOnly = false;
  let forced = false;
  let fromStdin = false;
  let submodules = false;
  let optionsEnded = false;
  let repoRemote: string | undefined;
  for (let j = i + 1; j < args.length; j++) {
    const word = args[j] as string;
    const t = optionsEnded ? word : gitRiskOption(verb, word);
    if (optionsEnded || !t.startsWith("-")) positional.push(t);
    else if (t === "--") optionsEnded = true;
    // For `git subtree`, `-d` is --debug.
    else if (!subtree && /^(?:-n|--dry-run|-d|--delete)$/.test(t)) return null;
    else if (t === "--mirror") mirror = true;
    else if (t === "--all" || t === "--branches") everyBranch = true;
    else if (t === "--tags") tagsOnly = true;
    else if (t === "--stdin") fromStdin = true;
    else if (t === "--force" || t.startsWith("--force-with-lease")) forced = true;
    else if (!subtree && /^-[a-zA-Z]*f[a-zA-Z]*$/.test(t)) forced = true;
    else if (/^--recurse-submodules=(?:on-demand|only)$/.test(t)) submodules = true;
    else if (t === "--recurse-submodules") {
      submodules ||= /^(?:on-demand|only)$/.test(args[j + 1] ?? "");
      j++;
    } else if (verb === "push" && t === "--repo") repoRemote = args[++j];
    else if (verb === "push" && t.startsWith("--repo=")) repoRemote = t.slice("--repo=".length);
    else if (REF_UPDATE_VALUE_OPTS[verb].has(t)) j++;
  }
  const remote = repoRemote ?? positional[0];
  const refs = repoRemote === undefined ? positional.slice(1) : positional;
  let refspecs: string[] | null;
  if (subtree) {
    if (refs.length === 0) return null;
    refspecs = refs.slice(0, 1);
  } else if (verb === "send-pack") {
    // Without refs, send-pack updates every ref both sides have.
    refspecs = refs.length > 0 || everyBranch || mirror || fromStdin ? refs : [":"];
  } else {
    refspecs = refs.length > 0 ? refs : tagsOnly ? [] : null;
  }
  return { verb, remote, refspecs, everyBranch, mirror, forced, fromStdin, submodules, globals };
}

// `git config` values a push depends on, by canonical key (section and name
// lowercased). Null when git failed, so callers fall back to the current
// branch and grant no local-remote exemption: the hook fails open on its own
// errors, toward asking.
type GitConfig = Map<string, string[]>;
const PUSH_CONFIG_RE =
  "^(push\\.default|remote\\.pushdefault|remote\\..+\\.(url|pushurl|push|mirror)|branch\\..+\\.(merge|remote|pushremote)|url\\..+\\.(insteadof|pushinsteadof))$";
const configCache = new Map<string, GitConfig | null>();

function pushConfig(dir: string): GitConfig | null {
  const cached = configCache.get(dir);
  if (cached !== undefined) return cached;
  let config: GitConfig | null = null;
  try {
    const r = Bun.spawnSync(["git", "config", "-z", "--get-regexp", PUSH_CONFIG_RE], {
      cwd: dir,
      stderr: "ignore",
      timeout: 1000,
    });
    // Exit 1 means no key matched.
    if (r.exitCode === 0 || r.exitCode === 1) {
      config = new Map();
      for (const entry of r.stdout.toString().split("\0")) {
        if (!entry) continue;
        const nl = entry.indexOf("\n");
        const name = nl < 0 ? entry : entry.slice(0, nl);
        config.set(name, [...(config.get(name) ?? []), nl < 0 ? "" : entry.slice(nl + 1)]);
      }
    }
  } catch {
    // git missing or the directory is gone
  }
  configCache.set(dir, config);
  return config;
}

// Config set on the command line or in the environment, which the hook's own
// `git config` read does not see. `url` keys change where a remote points, so
// the local-remote exemption no longer holds; `route` keys change which refs a
// push without refspecs sends. A config file swapped in through the
// environment can do both.
const URL_KEY_RE = /^(?:url\..+\.(?:insteadof|pushinsteadof)|remote\..+\.(?:url|pushurl))$/;
const ROUTE_KEY_RE =
  /^(?:push\.default|remote\.pushdefault|remote\..+\.(?:push|mirror)|branch\..+\.(?:merge|remote|pushremote))$/;

function configOverride(
  keys: string[],
  env: Record<string, string>,
): { url: boolean; route: boolean } {
  let url = false;
  let route = false;
  const all = [...keys];
  for (const [name, value] of Object.entries(env)) {
    if (/^GIT_CONFIG_KEY_\d+$/.test(name)) all.push(value);
    else if (name === "GIT_CONFIG_PARAMETERS") {
      const text = value.toLowerCase();
      url ||= /url\..*\.(?:insteadof|pushinsteadof)|remote\..*\.(?:url|pushurl)/.test(text);
      route ||=
        /push\.default|remote\.pushdefault|remote\..*\.(?:push|mirror)|branch\..*\.(?:merge|remote|pushremote)/.test(
          text,
        );
    } else if (/^GIT_CONFIG(?:_GLOBAL|_SYSTEM)?$/.test(name)) {
      url = true;
      route = true;
    }
  }
  for (const key of all) {
    url ||= URL_KEY_RE.test(key.toLowerCase());
    route ||= ROUTE_KEY_RE.test(key.toLowerCase());
  }
  return { url, route };
}

// The directory git runs in: the shell's, then each `env -C`, then each
// `git -C`. Null when one of them cannot be read, or when GIT_DIR,
// GIT_WORK_TREE, `--git-dir` or `--work-tree` point git at another repository.
function gitRepoDir(
  c: ParsedShellCommand,
  globals: GitGlobals,
  ctx: ShellCtx,
  env: Record<string, string>,
): string | null {
  if (globals.otherRepo || env.GIT_DIR !== undefined || env.GIT_WORK_TREE !== undefined) {
    return null;
  }
  return changeDirs(ctx.dir, [...c.chdirs, ...globals.dirs]);
}

// The directory reached from `dir` through each of `dirs`; null when one of
// them cannot be read.
function changeDirs(start: string | null, dirs: string[]): string | null {
  let dir = start;
  for (const raw of dirs) {
    if (/[$`]/.test(raw)) return null;
    const path = raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
    if (isAbsolute(path)) dir = path;
    else if (dir === null) return null;
    else dir = resolve(dir, path);
  }
  return dir;
}

// The branch checked out in `dir` at this point of the line: what a checkout or
// switch earlier on the line left, else what is on disk. Null when unknown: the
// directory cannot be read or does not exist yet, or a `git worktree` or
// `git clone` ran earlier on the line.
function branchIn(dir: string | null, ctx: ShellCtx): string | null {
  if (dir === null || ctx.repo.changed) return null;
  const top = repoLocation(dir)?.top;
  if (top === undefined) return null;
  return ctx.repo.heads.has(top) ? (ctx.repo.heads.get(top) ?? null) : currentBranch(top);
}

// The branch a `git checkout` / `git switch` leaves: a name, "" for a detached
// HEAD, null when it cannot be read, undefined when the branch does not change
// (a checkout of paths).
function checkedOutBranch(sub: string, args: string[]): string | null | undefined {
  const readable = (name: string | undefined): string | null =>
    name === undefined || /^(?:HEAD|@)$|@\{|[$`^~:]/.test(name) ? null : name;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i] as string;
    if (t === "--") return sub === "checkout" ? undefined : null;
    if (
      /^-[bB]$|^--orphan$/.test(t) ||
      (sub === "switch" && /^-[cC]$|^--(?:force-)?create$/.test(t))
    ) {
      return readable(args[i + 1]);
    }
    if (/^--(?:orphan|create|force-create)=/.test(t)) return readable(t.slice(t.indexOf("=") + 1));
    if (/^-[bB].+/.test(t) || (sub === "switch" && /^-[cC].+/.test(t))) {
      return readable(t.slice(2));
    }
    if (t === "--detach" || (sub === "switch" && t === "-d")) return "";
    if (t === "-t" || t.startsWith("--track")) return null;
    // `-` is the previous branch.
    if (!t.startsWith("-") || t === "-") positional.push(t);
  }
  if (positional.length === 0) return undefined;
  if (positional.length > 1) return sub === "checkout" ? undefined : null;
  const name = positional[0] as string;
  if (sub === "checkout" && looksLikePathspec(name)) return undefined;
  return name === "-" ? null : readable(name);
}

const GIT_BUILTINS = new Set(
  `add am annotate apply archive backfill bisect blame branch bugreport bundle
cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout--worker
checkout-index cherry cherry-pick clean clone column commit commit-graph commit-tree config
count-objects credential credential-cache credential-cache--daemon credential-store describe
diagnose diff diff-files diff-index diff-pairs diff-tree difftool fast-export fast-import
fetch fetch-pack fmt-merge-msg for-each-ref for-each-repo format-patch format-rev fsck
fsck-objects fsmonitor--daemon gc get-tar-commit-id grep hash-object help history hook
index-pack init init-db interpret-trailers last-modified log ls-files ls-remote ls-tree
mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-ours
merge-recursive merge-recursive-ours merge-recursive-theirs merge-subtree merge-tree
mktag mktree multi-pack-index mv name-rev notes pack-objects pack-redundant pack-refs
patch-id pickaxe prune prune-packed pull push range-diff read-tree rebase receive-pack
reflog refs remote remote-ext remote-fd repack replace replay repo rerere reset restore
rev-list rev-parse revert rm send-pack shortlog show show-branch show-index show-ref
sparse-checkout stage stash status stripspace submodule submodule--helper subtree switch
symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info
upload-archive upload-archive--writer upload-pack url-parse var verify-commit verify-pack
verify-tag version whatchanged worktree write-tree`.split(/\s+/),
);

// Repository changes reach every scope because they happen on disk.
// Whether the shell may turn `word` into one of `names`: it is one, a glob
// that matches one (`set-ur?`), or a `{a,b}` list that makes one, or a list
// the hook does not expand, or a word holding an expansion (`$V`, `${V:-x}`).
function mayBeWord(word: string | undefined, names: string[]): boolean {
  if (word === undefined) return false;
  if (/[$`]/.test(word)) return true;
  if (names.includes(word) || globNames(word, names).length > 0) return true;
  const braced = braceExpand(word);
  return braced === null || braced.some((w) => names.includes(w));
}

function trackRepo(c: Command, ctx: ShellCtx): void {
  if (c.word !== "git") return;
  const words = trustedSubcommandReading(c.args, ctx, c.expansionQuotes) ?? c.args;
  const globals = readGitGlobals(words);
  const sub = words[globals.sub];
  // A subcommand the hook cannot read may be `remote` or `config`.
  const unreadSub = sub !== undefined && /[$`]/.test(sub);
  if (sub === "worktree" || sub === "clone") {
    ctx.repo.changed = true;
    return;
  }
  const args = words.slice(globals.sub + 1);
  let configRead = false;
  if (sub === "config") {
    for (let i = 0; i < args.length; i++) {
      const t = args[i] as string;
      if (/^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l)$/.test(t)) configRead = true;
      else if (/^(?:--file|-f|--blob|--type|--default|--comment)$/.test(t)) i++;
      else if (!t.startsWith("-")) {
        configRead ||= t === "get" || t === "list";
        break;
      }
    }
  }
  const configWrite =
    sub === "config" &&
    !configRead &&
    (args.filter((t) => !t.startsWith("-")).length > 1 ||
      args.some((t) =>
        /^(?:--(?:add|replace-all|unset(?:-all)?|rename-section|remove-section|edit)|-e|set|unset|rename-section|remove-section)$/.test(
          t,
        ),
      ));
  const configChanged =
    unreadSub ||
    configWrite ||
    (mayBeWord(sub, ["remote"]) && args.some((t) => mayBeWord(t, ["add", "set-url", "rename"]))) ||
    (sub === "branch" && args.some((t) => /^-u|^--set-upstream-to(?:=|$)/.test(t)));
  let branch: string | null | undefined;
  if (sub === "checkout" || sub === "switch") branch = checkedOutBranch(sub, args);
  else if (
    (sub === "branch" && args.some((t) => /^-[mM]/.test(t))) ||
    (sub === "rebase" && args.some((t) => !t.startsWith("-"))) ||
    (sub !== undefined && !GIT_BUILTINS.has(sub))
  )
    branch = null;
  if (branch === undefined && !configChanged) return;
  const dir = gitRepoDir(c, globals, ctx, { ...ctx.env, ...c.env });
  const top = dir === null ? undefined : repoLocation(dir)?.top;
  if (top === undefined) {
    ctx.repo.changed = true;
    if (configChanged) ctx.repo.configChanged.add(ANY_REPO);
  } else {
    if (branch !== undefined) ctx.repo.heads.set(top, branch);
    if (configChanged) ctx.repo.configChanged.add(top);
  }
}

// Not a path, so it names no real repository.
const ANY_REPO = "*";

function lastValue(config: GitConfig, key: string): string | undefined {
  return config.get(key)?.at(-1);
}

// The remote a push without one goes to.
function defaultRemote(branch: string, config: GitConfig | null): string {
  if (!config) return "origin";
  return (
    lastValue(config, `branch.${branch}.pushremote`) ??
    lastValue(config, "remote.pushdefault") ??
    lastValue(config, `branch.${branch}.remote`) ??
    "origin"
  );
}

// The refspecs a push without one uses: the remote's `push` lines, else what
// push.default picks. Unreadable config keeps the current branch.
function implicitRefspecs(
  remote: string | null,
  branch: string,
  config: GitConfig | null,
): string[] {
  if (!config) return [branch];
  const configured = remote === null ? undefined : config.get(`remote.${remote}.push`);
  if (configured?.length) return configured;
  const mode = (lastValue(config, "push.default") ?? "simple").toLowerCase();
  if (mode === "nothing") return [];
  if (mode === "matching") return [":"];
  if (mode === "upstream" || mode === "tracking") {
    return [lastValue(config, `branch.${branch}.merge`) ?? branch];
  }
  return [branch];
}

// Git reads a repository argument with `://` as a URL, one with a `:` before
// any `/` as scp-style `host:path`, and anything else as a local path.
function isLocalUrl(url: string): boolean {
  if (/^file:\/\//i.test(url)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return false;
  if (/^[A-Za-z]:[\\/]/.test(url)) return true;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  return colon < 0 || (slash >= 0 && slash < colon);
}

// True when every URL the push goes to is on the local disk. Unreadable config,
// a remote name with no URL in config, or a URL an insteadOf rule rewrites is
// not local.
function isLocalRemote(remote: string | null, config: GitConfig | null): boolean {
  if (!remote || !config) return false;
  const urls =
    config.get(`remote.${remote}.pushurl`) ??
    config.get(`remote.${remote}.url`) ??
    (/[/\\:]|^[.~]/.test(remote) ? [remote] : []);
  const rewrites = [...config]
    .filter(([key]) => /^url\..+\.(?:insteadof|pushinsteadof)$/.test(key))
    .flatMap(([, values]) => values);
  return (
    urls.length > 0 &&
    urls.every((url) => isLocalUrl(url) && !rewrites.some((p) => p && url.startsWith(p)))
  );
}

// `$(git branch --show-current)` and its equivalents name the current branch.
const CURRENT_BRANCH_SUB_RE =
  /^[ \t\n]*git[ \t]+(?:branch[ \t]+--show-current|rev-parse[ \t]+--abbrev-ref[ \t]+HEAD|symbolic-ref[ \t]+--short[ \t]+HEAD)[ \t\n]*$/;

// A word with its `$NAME` / `${NAME}` expanded from assignments made earlier on
// the line; null when an expansion is left that the hook cannot read. Bash
// expands a word before a prefix assignment on the same command applies, and
// the hook's own environment is not the Bash tool's shell, so neither is used.
function expandWord(
  word: string,
  ctx: ShellCtx,
  seg: ShellSegment,
  branch: () => string | null,
): string | null {
  // Placeholders are filled in before variables are expanded: one inside a
  // variable's value stands for a substitution on an earlier command, whose
  // body this segment does not hold, so it stays unread.
  let out = word;
  if (
    out.includes(SUBSTITUTION) &&
    seg.subs.length > 0 &&
    seg.subs.every((s) => CURRENT_BRANCH_SUB_RE.test(s))
  ) {
    const current = branch();
    if (current) out = out.replaceAll(SUBSTITUTION, () => current);
  }
  out = expandVars(out, ctx);
  return /[$`]/.test(out) ? null : out;
}

interface BraceList {
  at: number;
  end: number;
  parts: string[];
}

// The first `{a,b}` list in a word. Bash expands an outer list before the
// lists inside it, which decides the order of the words
// (`{{git,push},origin}` is `git push origin`).
function braceList(word: string): BraceList | null {
  for (let at = word.indexOf("{"); at >= 0; at = word.indexOf("{", at + 1)) {
    if (word[at - 1] === "$") continue;
    const parts: string[] = [];
    let depth = 0;
    let from = at + 1;
    for (let i = at + 1; i < word.length; i++) {
      const ch = word[i];
      if (ch === "{") depth++;
      else if (ch === "}" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        parts.push(word.slice(from, i));
        from = i + 1;
      } else if (ch === "}") {
        if (parts.length === 0) break;
        return { at, end: i + 1, parts: [...parts, word.slice(from, i)] };
      }
    }
  }
  return null;
}

const MAX_BRACE_WORD = 2000;
const MAX_BRACE_WORDS = 64;

// The words bash makes of one word with `{a,b}` lists; null for a `{a..b}`
// sequence, or a word or list too long to follow.
function braceExpand(word: string): string[] | null {
  if (!word.includes("{")) return [word];
  if (word.length > MAX_BRACE_WORD) return null;
  // braceList scans from every `{`, so many unclosed ones cost seconds.
  if ((word.match(/\{/g)?.length ?? 0) > MAX_BRACE_WORDS) return null;
  const words = [word];
  // Words before `at` hold no list, so each word is read once.
  for (let at = 0; at < words.length; ) {
    const w = words[at] as string;
    const list = braceList(w);
    if (list === null) {
      at++;
      continue;
    }
    if (words.length + list.parts.length - 1 > MAX_BRACE_WORDS) return null;
    const head = w.slice(0, list.at);
    const tail = w.slice(list.end);
    words.splice(at, 1, ...list.parts.map((part) => `${head}${part}${tail}`));
  }
  return words.some((w) => /(?<!\$)\{[^{}]*\.\.[^{}]*\}/.test(w)) ? null : words;
}

// Git completes a destination `main` or `heads/main` to `refs/heads/main`. A
// wildcard destination may be main when one of those names starts with the
// part before its `*` (`*`, `refs/*`, `refs/heads/*`, `ma*`).
const MAIN_REFS = [
  "main",
  "master",
  "heads/main",
  "heads/master",
  "refs/heads/main",
  "refs/heads/master",
];

function mayBeMain(dst: string): boolean {
  const star = dst.indexOf("*");
  if (star < 0) return MAIN_REFS.includes(dst);
  const prefix = dst.slice(0, star);
  return MAIN_REFS.some((ref) => ref.startsWith(prefix));
}

const MAX_NESTED_GIT = 8;

function checkMainPush(
  c: Command,
  ctx: ShellCtx,
  previous: Command | undefined,
  seg: ShellSegment,
  cmd: string,
): void {
  // A wrapper the parser does not know (`chronic git push`) leaves
  // git among the arguments, as `git submodule foreach git push` does. Past
  // MAX_NESTED_GIT such words the rest is not read, so the command asks.
  if (c.word !== "echo" && c.word !== "printf") {
    const nested = c.args.flatMap((t, at) => (basename(t).toLowerCase() === "git" ? [at] : []));
    if (nested.length > MAX_NESTED_GIT) pendingAsks.push(UNKNOWN_PUSH_ASK);
    for (const at of nested.slice(0, MAX_NESTED_GIT)) {
      checkGitPush(reparse(c.args.slice(at), c), ctx, previous, seg, cmd);
    }
  }
  // A command word the hook cannot read (`$(SUB)`, `$GIT`) may be git.
  if (c.word === "git" || c.typed.includes("$")) checkGitPush(c, ctx, previous, seg, cmd);
}

// The words `xargs` adds to `c`, read from its stdin: a here-string or heredoc
// on it, else the literal text an `echo` or `printf` in front pipes in, split
// on blanks. `batches` holds the words of each command xargs runs (`-n`, `-L`).
// The words are unknown when stdin cannot be read (a file, more than one
// redirection, another command's output) or may differ from the text: xargs
// strips quotes and backslashes, printf rewrites `%`, and xargs can be told to
// split or place its input another way.
function xargsInput(
  c: Command,
  previous: Command | undefined,
  seg: ShellSegment,
): { words: string[]; batches: string[][]; unknown: boolean } {
  if (!c.viaXargs) return { words: [], batches: [], unknown: false };
  const redirected = c.reads.length + c.heredocWords.length + c.hereStrings.length;
  const heredoc = c.heredocWords[0];
  const text =
    redirected > 1 || c.reads.length > 0
      ? null
      : heredoc !== undefined
        ? (seg.heredocs.find((h) => h.word === heredoc)?.body ?? null)
        : (c.hereStrings[0] ?? (previous ? literalOutput(previous, seg) : null));
  const printf = redirected === 0 && previous?.word === "printf";
  const batch = c.xargsBatch;
  const unknown =
    text === null ||
    c.xargsReshapes ||
    /[\\'"]/.test(text) ||
    (printf && text.includes("%")) ||
    Number.isNaN(batch?.size);
  const split = (t: string): string[] => t.split(/\s+/).filter(Boolean);
  const words = text === null ? [] : split(text);
  let batches = [words];
  if (text !== null && batch && !Number.isNaN(batch.size)) {
    // xargs -L skips blank lines.
    const units = batch.by === "words" ? words.map((w) => [w]) : text.split("\n").map(split);
    const filled = units.filter((u) => u.length > 0);
    batches = [];
    for (let at = 0; at < filled.length; at += batch.size) {
      batches.push(filled.slice(at, at + batch.size).flat());
    }
  }
  return { words, batches, unknown };
}

// Reads one git command as a push, under each reading of its arguments: as
// typed, with `{a,b}` lists expanded, and with variables filled in and split
// into words. Every reading is checked, so one can add an ask or a block and
// none can take one away.
function checkGitPush(
  c: Command,
  ctx: ShellCtx,
  previous: Command | undefined,
  seg: ShellSegment,
  cmd: string,
): void {
  // `echo main | xargs git push origin` adds the piped words to the arguments.
  const input = xargsInput(c, previous, seg);
  let unknown = input.unknown;
  const typed = [...c.args, ...input.words];
  const braced: string[] = [];
  const quotes: Command["expansionQuotes"] = [];
  for (const [i, arg] of typed.entries()) {
    if (hasQuotedExpansion(c.expansionQuotes[i])) {
      braced.push(arg);
      quotes.push(c.expansionQuotes[i]);
      continue;
    }
    const words = braceExpand(arg);
    if (words === null) unknown = true;
    braced.push(...(words ?? [arg]));
    for (let j = 0; j < (words?.length ?? 1); j++) quotes.push(undefined);
  }
  const splitQuotes: Command["expansionQuotes"] = [];
  const split = braced.flatMap((arg, i) => {
    if (quotes[i]) {
      splitQuotes.push(quotes[i]);
      return [arg];
    }
    const filled = arg.replace(VAR_REF_RE, (m, bracedName, bare) => {
      const name = (bracedName ?? bare) as string;
      return ctx.guesses.get(name) ?? knownVar(name, ctx) ?? m;
    });
    const words = filled === arg ? [arg] : splitWords(filled, ctx);
    for (const _ of words) splitQuotes.push(undefined);
    return words;
  });
  const readings = [typed, braced, split];
  if (c.word === "git") {
    const allQuotes = [c.expansionQuotes, quotes, splitQuotes];
    readings.push(
      ...readings.flatMap((args, i) => subcommandReadings(args, ctx, seg, allQuotes[i])),
    );
  }
  const read = new Set<string>();
  for (const args of readings) {
    const key = args.join("\0");
    if (read.has(key)) continue;
    read.add(key);
    checkRefUpdate(c, args, unknown, ctx, seg, cmd);
  }
}

function checkRefUpdate(
  c: Command,
  args: string[],
  unreadWords: boolean,
  ctx: ShellCtx,
  seg: ShellSegment,
  cmd: string,
): void {
  let unknown = unreadWords;
  const u = readRefUpdate(args);
  if (!u) return;

  const env = { ...ctx.env, ...c.env };
  const dir = gitRepoDir(c, u.globals, ctx, env);
  const override = configOverride(u.globals.configKeys, env);
  const changed = ctx.repo.configChanged;
  if (dir !== null && (changed.has(ANY_REPO) || changed.has(repoLocation(dir)?.top ?? ""))) {
    override.url = true;
    override.route = true;
  }
  const branch = (): string | null => branchIn(dir, ctx);
  const shellBranch = (): string | null => branchIn(ctx.dir, ctx);
  const config = (): GitConfig | null => (dir === null ? null : pushConfig(dir));
  if (u.fromStdin) unknown = true;
  const remote = u.remote === undefined ? undefined : expandWord(u.remote, ctx, seg, shellBranch);
  // Routing set on the line also remaps a refspec without a destination.
  if (remote === null || override.route) unknown = true;
  const target = (): string | null =>
    remote === undefined ? defaultRemote(branch() ?? "", config()) : remote;
  let specs: string[] = [];
  if (u.refspecs !== null) specs = u.refspecs;
  else {
    const current = branch();
    if (current === null || override.route) unknown = true;
    else specs = implicitRefspecs(target(), current, config());
  }
  // A remote with `mirror` set pushes every ref, as `--mirror` does.
  const mirrored = (): boolean => {
    const r = target();
    const value = r === null ? undefined : config()?.get(`remote.${r}.mirror`)?.at(-1);
    return value !== undefined && !/^(?:false|no|off|0)$/i.test(value);
  };
  const mirrorForced = u.mirror || mirrored();
  let toMain = u.everyBranch || mirrorForced;
  let forcedSpec = false;
  // A refspec without a destination goes where the remote's `push` lines map
  // it, so check every configured destination too.
  if (u.refspecs !== null && u.refspecs.some((r) => !r.includes(":"))) {
    const r = target();
    const mapped = r === null ? undefined : config()?.get(`remote.${r}.push`);
    if (mapped?.length) specs = [...specs, ...mapped];
  }
  for (const raw of specs) {
    const spec = u.refspecs === null ? raw : expandWord(raw, ctx, seg, shellBranch);
    if (spec === null) {
      unknown = true;
      continue;
    }
    // The shell matches `?` and `[` against file names before git runs.
    if (/[?[]/.test(spec)) unknown = true;
    const s = spec.replace(/^\+/, "");
    if (s.startsWith(":") && s !== ":") continue; // a delete
    let dst = s === ":" ? "*" : s.slice(s.lastIndexOf(":") + 1);
    let upstream: string | null = null;
    if (dst === "HEAD" || dst === "@") {
      const current = branch();
      if (current === null) {
        unknown = true;
        continue;
      }
      dst = current;
    } else if (u.refspecs !== null && !s.includes(":") && !spec.startsWith("+")) {
      // With push.default=upstream, git sends a branch named without a
      // destination to that branch's upstream, unless the name carries a `+`:
      // `git push origin +main` updates main itself. The upstream is an added
      // destination; the name as typed stays checked.
      const settings = config();
      const mode = settings ? (lastValue(settings, "push.default") ?? "") : "";
      if (settings && /^(?:upstream|tracking)$/i.test(mode)) {
        const short = dst.replace(/^(?:refs\/)?heads\//, "");
        upstream = lastValue(settings, `branch.${short}.merge`) ?? null;
      }
    }
    if (!mayBeMain(dst) && !(upstream !== null && mayBeMain(upstream))) continue;
    toMain = true;
    if (spec.startsWith("+")) forcedSpec = true;
  }

  if (toMain && (u.forced || forcedSpec || (mirrorForced && allowedChecks.has("git-push-main")))) {
    block(`git ${u.verb} forces an update of main or master, which rewrites shared history`, cmd);
  }
  // The generic force check can yield only after this contextual reading
  // proves every destination is outside main and master.
  const plainForce = gitRiskWords(u.verb, args.slice(u.globals.sub + 1)).some(
    (arg) => arg === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg),
  );
  if (allowedChecks.has("git-force-push") && plainForce && (unknown || u.submodules)) {
    block(
      `git ${u.verb} --force has an unresolved destination and may overwrite main or master`,
      cmd,
    );
  }
  if (!toMain && !unknown && !u.submodules)
    pendingForceChecks.delete(forceCheckKey(seg.clean, c.args));
  if (u.submodules) pendingAsks.push(SUBMODULE_PUSH_ASK);
  if (!toMain && !unknown) return;
  if (
    !override.url &&
    !(override.route && remote === undefined) &&
    isLocalRemote(target(), config())
  )
    return;
  ask(
    toMain ? MAIN_PUSH_ASK : UNKNOWN_PUSH_ASK,
    toMain && !unknown && !u.forced && !forcedSpec && !mirrorForced ? "git-push-main" : undefined,
  );
}

// --- Rule: secret file content readers -------------------------------------
//
// Printing, copying, or uploading a credential file puts its contents into the
// transcript or onto the network. Blocked: readers/copiers/uploaders whose
// input is a secret path.
// Not blocked: commands that only name the path
// (`ssh -i ~/.ssh/id_ed25519`, `chmod 600`, `ls`), writes into it
// (`cp .env.example .env`, `echo X >> .env`), and public keys (`*.pub`). `sed -i` on
// a .env file is blocked like any other reader.
// Accepted residual: paths built at runtime (`$(echo ~)/.ssh`), interpreter
// one-liners (`python -c 'print(open(".env").read())'`), and recursive greps
// over a directory that happens to contain one.

const SECRET_HOME_RE =
  /^(?:~|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[^/]+|\/root)\/(?:\.(?:ssh|aws|gnupg)(?:\/|$)|\.(?:netrc|git-credentials|npmrc)$|\.config\/gh\/hosts\.yml$|\.docker\/config\.json$|\.kube\/config$)/i;
const SECRET_ENV_FILE_RE = /^\.env(?:rc|\.[^/]*|\*)?$/i;
// `.env.op` holds 1Password references (`op://...`), never values.
const ENV_TEMPLATE_RE = /\.(?:example|sample|template|op)$/i;

// `~user/x` → `~/x`, and `.` / `..` / `//` segments resolved.
function normalizePath(path: string): string {
  return posix.normalize(path.replace(/^~[A-Za-z0-9_.-]+\//, "~/"));
}

function isSecretPath(raw: string): boolean {
  const path = normalizePath(raw);
  if (SECRET_HOME_RE.test(path)) return !path.endsWith(".pub");
  const base = path.slice(path.lastIndexOf("/") + 1);
  return SECRET_ENV_FILE_RE.test(base) && !ENV_TEMPLATE_RE.test(base);
}

// A relative path is also tried against the directory the command runs in
// (`cd ~ && cat .ssh/id_rsa`).
function isSecretIn(raw: string, ctx: ShellCtx): boolean {
  if (isSecretPath(raw)) return true;
  const rel = !raw.startsWith("/") && !raw.startsWith("~") && !raw.startsWith("$");
  return rel && ctx.dir !== null && isSecretPath(homeRelative(join(ctx.dir, raw)));
}

// SECRET_HOME_RE matches POSIX spellings, so a resolved Windows path
// (`C:\Users\me\.ssh\id_rsa`) is rewritten as `~/.ssh/id_rsa` first.
function homeRelative(path: string): string {
  const rel = relative(homedir(), path);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return path;
  return `~/${rel.replaceAll(sep, "/")}`;
}

const SECRET_READERS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "batcat",
  "tac",
  "nl",
  "sort",
  "cut",
  "diff",
  "cmp",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "awk",
  "gawk",
  "sed",
  "jq",
  "strings",
  "xxd",
  "od",
  "hexdump",
  "hd",
  "base64",
  "paste",
  "dd",
  // GNU coreutils under Homebrew's `g` prefix.
  "gcat",
  "ghead",
  "gtail",
  "gtac",
  "gnl",
  "gsort",
  "gcut",
  "gdiff",
  "ggrep",
  "gegrep",
  "gfgrep",
  "grg",
  "gag",
  "gack",
  "gsed",
  "gjq",
  "god",
  "gbase64",
  "gpaste",
  "gdd",
  "source",
  ".",
]);
// The first positional of these is the pattern, not a file (unless -e/-f is used).
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);

function hasUnquotedReaderExpansion(token: string): boolean {
  return /[{*?[]/.test(token.replace(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, ""));
}

function inlineReaderOperands(reader: string, args: string[], rawArgs = args): Set<number> {
  const word = reader.replace(/^g(?=(?:grep|egrep|fgrep|rg|ag|ack|sed|awk|jq)$)/, "");
  const pattern = PATTERN_FIRST.has(word);
  const program = pattern || word === "sed" || word === "awk" || word === "jq";
  const inline = new Set<number>();
  if (!program) return inline;
  const operands: number[] = [];
  let explicitProgram = false;
  let optionsEnded = false;
  let positionalValues = -1;
  const exempt = (i: number, value: string): void => {
    if (hasUnquotedReaderExpansion(rawArgs[i] ?? value)) return;
    if (word === "jq" || /[|\\]/.test(value) || !isSecretPath(value)) inline.add(i);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("--")) {
      const [flag, attached] = arg.split(/=(.*)/s);
      if (word === "jq" && flag === "--run-tests") return new Set();
      if (word === "jq" && (arg === "--args" || arg === "--jsonargs")) {
        if (positionalValues === -1) positionalValues = i;
        continue;
      }
      if (word === "jq" && /^(?:--arg|--argjson|--rawfile|--slurpfile)$/.test(flag ?? "")) {
        const count = attached === undefined ? 2 : 1;
        if (flag === "--arg" || flag === "--argjson") {
          for (let j = i + 1; j <= i + count; j++) exempt(j, args[j] ?? "");
        }
        i += count;
        continue;
      }
      if (
        program &&
        /^(?:--regexp|--expression|--source|--file|--from-file|--exec)$/.test(flag ?? "")
      ) {
        explicitProgram = true;
        const value = attached ?? args[++i];
        if (/^(?:--regexp|--expression|--source)$/.test(flag ?? "") && value !== undefined)
          exempt(i, value);
        continue;
      }
      if (
        (pattern && /^(?:--exclude-from|--ignore-file)$/.test(flag ?? "")) ||
        (word === "awk" && flag === "--include")
      ) {
        if (attached === undefined) i++;
        continue;
      }
      if (
        /^--(?:exclude|include|exclude-dir|label|field-separator|assign|lines|bytes|max-count|after-context|before-context|context)$/.test(
          flag ?? "",
        )
      ) {
        if (attached === undefined) i++;
        continue;
      }
      return new Set();
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j] as string;
        const expression = program && word !== "jq" && flag === "e";
        const programFile = (program && flag === "f") || (word === "awk" && flag === "E");
        const includeFile = word === "awk" && flag === "i";
        const valueFlag =
          (pattern && "ABCm".includes(flag)) ||
          (word === "awk" && "Fv".includes(flag)) ||
          (/^(?:g?head|g?tail)$/.test(word) && "nc".includes(flag));
        if (expression || programFile || includeFile || valueFlag) {
          const value = arg.slice(j + 1) || args[++i];
          if (expression || programFile) explicitProgram = true;
          if (expression && value !== undefined) exempt(i, value);
          break;
        }
        if (word === "sed" && flag === "i") break;
      }
      continue;
    }
    operands.push(i);
  }
  const first = operands[0];
  if (!explicitProgram && first !== undefined) exempt(first, args[first] as string);
  if (word === "jq" && positionalValues !== -1)
    for (const i of operands.slice(explicitProgram ? 0 : 1))
      if (i > positionalValues) exempt(i, args[i] as string);
  return inline;
}
const COPY_VALUE_FLAGS: Record<string, string[]> = {
  cp: ["-t", "--target-directory", "-S", "--suffix"],
  scp: ["-i", "-P", "-o", "-F", "-J", "-l", "-c", "-S"],
  rsync: [
    "-e",
    "--rsh",
    "--exclude",
    "--include",
    "--filter",
    "-f",
    "--exclude-from",
    "--include-from",
    "--port",
    "--rsync-path",
  ],
};

function positionals(args: string[], valueFlags: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i] as string;
    if (valueFlags.includes(t)) i++;
    else if (!t.startsWith("-")) out.push(t);
  }
  return out;
}

// --- Rule: dotenvx and .env readers, by flat word scan ---------------------
//
// `dotenvx get` prints decrypted values, `keypair` prints the private key, and
// `decrypt` writes plaintext back into the file (`dec` is its alias). Wrappers are
// not followed, because each wrapper (`env -iu X`, `sudo -Eu root`, `nice`,
// `timeout --signal KILL 5`, `pnpm --shell-mode exec`, `coproc`, `bun exec '...'`)
// has its own flag grammar and every parser gap was a bypass. Instead the command
// string becomes one flat list of words and position is ignored:
//  - after any word naming dotenvx, a `get`, `decrypt`, `dec` or `keypair` word blocks,
//    up to the `--` that follows a `run` (what comes after it is a command of its own,
//    and a later dotenvx word starts its own scan);
//  - a word naming a secret .env file blocks when any word is a known reader.
// Accepted false positives (the user can run the command with `!`): `dotenvx set get v`,
// `git commit -m "dotenvx get"`.
const DOTENVX_PRINTERS = new Set(["get", "decrypt", "dec", "keypair"]);
// The bin, its script, or the package, with an optional version: `dotenvx`,
// `node_modules/.bin/dotenvx`, `.../@dotenvx/dotenvx/src/cli/dotenvx.js`, `@dotenvx/dotenvx@1`,
// `github:dotenvx/dotenvx#main`.
const DOTENVX_TOKEN_RE =
  /(?:^|[\\/:])(?:@dotenvx[\\/])?dotenvx(?:[@#][^\\/]*)?(?:\.(?:[cm]?js|cmd|exe|ps1|git))?$/i;
// Output redirections write the file named after them; they do not read it.
const OUTPUT_REDIRECT_RE = /\d*>>?[|&]?[ \t]*[^ \t\n;|&()<>]+/g;

function maskInlineReaderOperands(cmd: string): string {
  // Keep unfamiliar shell syntax in the conservative flat scan.
  if (
    /<<|`|\$\(|\balias[ \t]/.test(cmd) ||
    FUNCTION_DEF_RE.test(cmd) ||
    boundedShellScan(cmd).unterminated
  )
    return cmd;
  const tokens = [
    ...cmd.matchAll(
      /(?:\$'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^ \t\n;&|()<>"'\\])+|\d*(?:&>>?|>>?&|>\||[<>]+)|[;&|()\n]/g,
    ),
  ];
  const blank = new Set<number>();
  let stage: number[] = [];
  const maskStage = (): void => {
    const first = stage[0];
    if (first === undefined) return;
    const literal = tokens[first]?.[0] ?? "";
    // sed and awk stay in the scan: their programs read files (`r`, `e`, getline, system()).
    if (!/^(?:[\w./-]+\/)?g?(?:grep|egrep|fgrep|rg|ag|ack|jq)$/i.test(literal)) return;
    const args = stage.slice(1);
    const rawArgs = args.map((i) => tokens[i]?.[0] ?? "");
    const values = rawArgs.map((arg) => shellWords(arg)[0] ?? "");
    for (const i of inlineReaderOperands(basename(literal).toLowerCase(), values, rawArgs)) {
      const at = args[i];
      if (at !== undefined) blank.add(at);
    }
  };
  let comment = false;
  let redirect = false;
  for (const [i, token] of tokens.entries()) {
    const raw = token[0];
    if (raw === "\n") comment = false;
    if (comment) continue;
    if (raw.startsWith("#")) {
      comment = true;
    } else if (/^[;&|()\n]$/.test(raw)) {
      maskStage();
      stage = [];
      redirect = false;
    } else if (/^\d*(?:&>>?|>>?&|>\||[<>]+)$/.test(raw)) {
      redirect = true;
    } else if (redirect) {
      redirect = false;
    } else {
      stage.push(i);
    }
  }
  maskStage();
  let masked = cmd;
  for (const i of [...blank].sort((a, b) => b - a)) {
    const token = tokens[i];
    if (token)
      masked =
        masked.slice(0, token.index) +
        " ".repeat(token[0].length) +
        masked.slice(token.index + token[0].length);
  }
  return masked;
}

const RAW_WORD_RE =
  /(?:\$'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^ \t\n;&|()<>"'\\])+/g;

// This reader sees raw words, so quotes and backslashes decide what is structure.
const MAX_SCAN_BRACES = 128; // bare `{` in one word
const MAX_SCAN_BRACE_WORDS = 1024; // words from one word
const MAX_SCAN_BRACE_CHARS = 256 * 1024; // characters expanded across the command

// The leftmost brace list or enabled sequence bash expands in a raw word.
// Quoted text and escaped characters are literal, and `${...}` is a parameter.
function rawBraceList(word: string, sequences: boolean): BraceList | null {
  const open: { at: number; commas: number[]; param: boolean }[] = [];
  let found: BraceList | null = null;
  let dollar = -2;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === "\\") i++;
    else if (ch === "'" && dollar === i - 1) {
      for (i++; i < word.length && word[i] !== "'"; i += word[i] === "\\" ? 2 : 1);
    } else if (ch === "'") {
      const end = word.indexOf("'", i + 1);
      i = end < 0 ? word.length : end;
    } else if (ch === '"') {
      for (i++; i < word.length && word[i] !== '"'; i += word[i] === "\\" ? 2 : 1);
    } else if (ch === "$" && word[i + 1] === "$") i++;
    else if (ch === "$") dollar = i;
    else if (ch === "{") open.push({ at: i, commas: [], param: dollar === i - 1 });
    else if (ch === ",") open.at(-1)?.commas.push(i);
    else if (ch === "}") {
      const list = open.pop();
      if (list && !list.param && (!found || list.at < found.at)) {
        const cuts = [list.at, ...list.commas, i];
        const body = word.slice(list.at + 1, i);
        const parts =
          list.commas.length > 0
            ? cuts.slice(1).map((cut, k) => word.slice((cuts[k] as number) + 1, cut))
            : sequences && body.includes("..") && !/[{}]/.test(body)
              ? braceSequence(body)
              : null;
        if (parts !== null) found = { at: list.at, end: i + 1, parts };
      }
    }
  }
  return found;
}

// An empty list marks a sequence the hook cannot resolve.
function braceSequence(text: string): string[] {
  const letters = /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.([+-]?\d+))?$/.exec(text);
  const numbers = /^([+-]?\d+)\.\.([+-]?\d+)(?:\.\.([+-]?\d+))?$/.exec(text);
  const match = letters ?? numbers;
  if (!match) return [];
  const [, first = "", last = "", stride] = match;
  const start = letters ? first.charCodeAt(0) : Number(first);
  const end = letters ? last.charCodeAt(0) : Number(last);
  const step = Math.abs(Number(stride)) || 1;
  const distance = Math.abs(end - start);
  if (![start, end, step, distance].every(Number.isSafeInteger)) return [];
  if (letters && /[a-z]/.test(first) !== /[a-z]/.test(last)) return [];
  const count = Math.floor(distance / step) + 1;
  if (count > MAX_BRACE_WORDS) return [];
  const padded = numbers && (/^-?0\d/.test(first) || /^-?0\d/.test(last));
  const width = Math.max(first.length, last.length);
  return Array.from({ length: count }, (_, i) => {
    const value = start + Math.sign(end - start) * i * step;
    if (letters) return String.fromCharCode(value);
    if (!padded) return String(value);
    if (value >= 0) return String(value).padStart(width, "0");
    return `-${String(-value).padStart(width - 1, "0")}`;
  });
}

// The words bash makes of one raw word; null past a limit. Each word is read once.
function rawBraceWords(
  word: string,
  budget: { chars: number },
  sequences = false,
): string[] | null {
  // Quoted braces are text (a long jq program), so only bare ones count.
  const bare = word.replace(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, "");
  if ((bare.match(/\{/g)?.length ?? 0) > MAX_SCAN_BRACES) return null;
  const words: string[] = [];
  const queue = [word];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const list = rawBraceList(next, sequences);
    if (!list) {
      words.push(next);
      continue;
    }
    if (
      list.parts.length === 0 ||
      words.length + queue.length + list.parts.length >
        (sequences ? MAX_BRACE_WORDS : MAX_SCAN_BRACE_WORDS)
    )
      return null;
    const head = next.slice(0, list.at);
    const tail = next.slice(list.end);
    for (const part of list.parts) {
      const made = `${head}${part}${tail}`;
      budget.chars += made.length;
      if (budget.chars > MAX_SCAN_BRACE_CHARS) return null;
      queue.push(made);
    }
  }
  return words;
}

const MAX_BRACE_NESTING = 3;

// The code bash runs from a command string: every simple command (substitution bodies
// included, also inside double quotes), the script a shell or `eval` stage runs (picked
// as unwrapShellStage picks it), recursively. Other heredoc bodies are data, which bash
// never brace-expands. Null past MAX_BRACE_NESTING.
function codeTexts(text: string, depth = 0): string[] | null {
  if (depth > MAX_BRACE_NESTING) return null;
  const scan = boundedShellScan(text);
  if (scan.unterminated) return [text];
  const texts: string[] = [];
  let previous: { c: Command; seg: ShellSegment } | undefined;
  // What the earlier stages of the current pipeline may print: heredocs,
  // here-strings and literal output. `;` keeps a `{ ...; } |` group together.
  let feeders: string[] = [];
  for (const seg of scan.segments) {
    texts.push(seg.clean);
    const c = parseCommand(seg.clean);
    const script = shellCommandString(c);
    // `cat <<'EOF' | bash`: the heredoc the shell reads belongs to the stage before it.
    const piped = previous
      ? { ...seg, heredocs: [...previous.seg.heredocs, ...seg.heredocs] }
      : seg;
    const inner = [
      ...(script === undefined ? [] : [script]),
      ...scriptsRunBy(c, previous?.c, piped),
    ];
    // `cat <<'EOF' | cat | bash`: a shell reading stdin may run any of it.
    if (previous && scriptOperands(c, seg)?.stdin) inner.push(...feeders);
    if (seg.joiner === "|" || seg.joiner === ";") {
      const output = literalOutput(c, seg);
      feeders.push(
        ...seg.heredocs.map((h) => h.body),
        ...c.hereStrings,
        ...(output === null ? [] : [output]),
      );
    } else {
      feeders = [];
    }
    previous = seg.joiner === "|" ? { c, seg } : undefined;
    for (const code of inner) {
      const more = codeTexts(code, depth + 1);
      if (more === null) return null;
      texts.push(...more);
    }
  }
  return texts;
}

// The words bash makes of that code after brace expansion, decoded, so
// `grep .{KEY,/.env}` shows `./.env`. A word past a limit is left out and marks the
// view unread; the words around it still count. Quoted lists stay a pattern's own
// text, and commas do not break words here (`cat .{env\\,sample,txt}` names
// `.env,sample`).
function braceView(text: string): { words: string[]; unread: boolean } {
  const codes = codeTexts(joinContinuations(text));
  if (codes === null) return { words: [], unread: true };
  const budget = { chars: 0 };
  const raw: string[] = [];
  let unread = false;
  for (const code of codes) {
    for (const [word] of code.matchAll(RAW_WORD_RE)) {
      const expanded = word.includes("{") ? rawBraceWords(word, budget) : [word];
      if (expanded === null) unread = true;
      else raw.push(...expanded);
    }
  }
  const words = raw
    .flatMap((w) => shellWords(w))
    .flatMap((w) => w.split(/[\s;|&()<>`=]+/))
    .filter(Boolean);
  return { words, unread };
}

// Three views of the string: quotes and backslashes as word breaks (so quoted strings are
// split again); quotes removed (so `dot"env"x` and `g$'et'` are one word); and the shell's
// own word decoding. Every `\_` becomes a space (`env -S 'cat\_.env'`), and a backslash
// before a newline joins the word. Operators, parentheses, backticks, `=` and `,` always
// break words. braceView is the fourth.
function flatWordLists(text: string): string[][] {
  // A backslash followed by a newline is a continuation, so it joins the word.
  const spaced = joinContinuations(text).replace(/\\_/g, " ");
  const breaks = /[\s;|&()<>`=,]+/;
  return [
    spaced.split(/[\s;|&()<>`"'\\=,]+/).filter(Boolean),
    // `$'et'` and `$"et"` are quoted words with a `$` in front.
    spaced
      .replace(/\$(?=["'])/g, "")
      .replace(/["'\\]/g, "")
      .split(breaks)
      .filter(Boolean),
    // The shell's own decoding of ANSI-C quotes: `$'\x67et'`, `$'g\145t'`.
    shellWords(spaced)
      .flatMap((w) => w.split(breaks))
      .filter(Boolean),
  ];
}

function isSecretEnvWord(word: string): boolean {
  const base = word.slice(word.lastIndexOf("/") + 1);
  return SECRET_ENV_FILE_RE.test(base) && !ENV_TEMPLATE_RE.test(base);
}

function checkFlatWords(cmd: string): void {
  for (const words of [...flatWordLists(cmd), braceView(cmd).words]) {
    for (const [i, word] of words.entries()) {
      if (!DOTENVX_TOKEN_RE.test(word)) continue;
      let sawRun = false;
      for (const [j, next] of words.slice(i + 1).entries()) {
        const w = next.toLowerCase();
        if (next === "--") {
          if (!sawRun) continue;
          // `-l run -- get K`: `run` was a flag's value, so the verb follows the `--`.
          const after = (words[i + j + 2] ?? "").toLowerCase();
          if (DOTENVX_PRINTERS.has(after)) {
            block(`dotenvx ${after} would expose decrypted .env values or the private key`, cmd);
          }
          break;
        } else if (DOTENVX_PRINTERS.has(w)) {
          block(`dotenvx ${w} would expose decrypted .env values or the private key`, cmd);
        } else if (w === "run") {
          sawRun = true;
        }
      }
    }
  }
  const masked = maskInlineReaderOperands(cmd).replace(OUTPUT_REDIRECT_RE, " ");
  const braced = braceView(masked);
  for (const words of [...flatWordLists(masked), braced.words]) {
    const reader = words.find((w) => SECRET_READERS.has(basename(w).toLowerCase()));
    const file = words.find(isSecretEnvWord);
    if (reader && file) block(`${basename(reader)} would expose the contents of ${file}`, cmd);
    if (reader && braced.unread) {
      block(`${basename(reader)} beside a brace list too large to read may open a secret`, cmd);
    }
  }
}

function checkSecretReaders(c: ParsedShellCommand, ctx: ShellCtx, cmd: string): void {
  // Case-insensitive filesystems resolve `CAT` to cat.
  const word = c.word.toLowerCase();
  const { args } = c;
  const deny = (path: string): never =>
    block(`${word || "redirect"} would expose the contents of ${path}`, cmd);
  const secret = (path: string): boolean => isSecretIn(path, ctx);

  for (const path of c.reads) if (secret(path)) deny(path);

  if (SECRET_READERS.has(word)) {
    const inline = inlineReaderOperands(word, args);
    for (const [i, arg] of args.entries()) {
      const path = arg.match(/^(?:--[^=]+=|-[a-zA-Z]*[efEi])(.+)$/)?.[1] ?? arg;
      if (!inline.has(i) && secret(path)) deny(path);
    }
    return;
  }

  switch (word) {
    case "cp":
    case "scp":
    case "rsync": {
      const files = positionals(args, COPY_VALUE_FLAGS[word]);
      const toDir = args.some((t) => t === "-t" || t.startsWith("--target-directory"));
      for (const path of toDir ? files : files.slice(0, -1)) if (secret(path)) deny(path);
      return;
    }
    case "zip":
      for (const path of positionals(args).slice(1)) if (secret(path)) deny(path);
      return;
    case "tar": {
      const creates =
        args.some((t) => /^-[a-zA-Z]*[cru][a-zA-Z]*$|^--(?:create|append|update)$/.test(t)) ||
        /^[a-zA-Z]*[cru]/.test(args[0] ?? "");
      if (!creates) return;
      let from: string | null = null; // -C <dir>: members are relative to it
      for (let i = 0; i < args.length; i++) {
        const t = args[i] as string;
        if (t === "-C" || t === "--directory") from = args[++i] ?? null;
        else if (t.startsWith("--directory=")) from = t.slice("--directory=".length);
        if (from !== null && secret(from)) deny(from);
        if (t.startsWith("-")) continue;
        if (secret(t) || (from !== null && secret(posix.join(from, t)))) deny(t);
      }
      return;
    }
    case "curl": {
      for (let i = 0; i < args.length; i++) {
        const t = args[i] as string;
        const upload =
          t === "-T" || t === "--upload-file"
            ? args[i + 1]
            : (t.match(/^--upload-file=(.+)$/) ?? t.match(/^-T(.+)$/))?.[1];
        if (upload && secret(upload)) deny(upload);
        const ref = t.match(/@([^;]+)/) ?? t.match(/=<([^;]+)/);
        if (ref?.[1] && secret(ref[1])) deny(ref[1]);
      }
      return;
    }
    case "gh": {
      // Uploading a secret file: `gist create .env`, `-F .env`, `-F body=@.env`.
      for (const t of args) {
        const candidates = [t, t.replace(/^--[\w-]+=/, ""), t.match(/@([^;]+)/)?.[1] ?? ""];
        for (const path of candidates) if (path && secret(path)) deny(path);
      }
      return;
    }
    case "openssl": {
      const at = args.indexOf("-in");
      const path = at >= 0 ? args[at + 1] : undefined;
      if (path && secret(path)) deny(path);
      return;
    }
  }
}

// --- Rule: 1Password and environment printers -------------------------------
//
// `op read`, `op item get` with values, `op inject` to stdout, `op run
// --no-masking` and `printenv` of a secret print secret values, which then sit
// in the transcript. Not blocked when stdout goes elsewhere: into a `$(...)` or
// backtick substitution, the next stage of a pipeline, or a file (`>`, `-o`,
// `--out-file`). A dump of the whole environment (bare `env`, `printenv`,
// `export`, `export -p`, `set`) is blocked through a pipe too, unless a later
// stage cuts every line down to the name. `op run [flags] -- CMD` is checked
// as CMD by the parser. Accepted residual: a capture printed anyway (`echo
// "$(op read ...)"`, `op read ... | cat`), `echo $TOKEN`, `declare -x`, and the
// second and later lines of a multi-line value, which carry no `=` to cut at.

// Flags that take a value, so the word after one is not the subcommand or verb.
const OP_VALUE_FLAGS = new Set([
  "--account",
  "--config",
  "--encoding",
  "--format",
  "--session",
  "--vault",
]);
const SECRET_NAME_RE = /TOKEN|SECRET|KEY|PASS|CREDENTIAL/i;

// Whether the stage sends fd 1 to a file: `>`, `1>`, `>>`, `>|`, `&>`. A
// duplication (`>&2`) and the terminal devices still reach the transcript.
function stdoutToFile(stage: string): boolean {
  const bare = stage.replace(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, "_");
  for (const m of bare.matchAll(/(^|[^\w&<>])(\d*)(&?)>>?\|?[ \t]*(&?)([^\s<>|;&()]*)/g)) {
    const [, , fd = "", both = "", dup = "", target = ""] = m;
    if (dup || !target || (!both && fd !== "" && fd !== "1")) continue;
    if (/^\/dev\/(?:stdout|stderr|tty|fd\/[12])$/.test(target)) continue;
    return true;
  }
  return false;
}

// `-o FILE`, `-oFILE`, `-fo FILE`, `--out-file FILE`, `--out-file=FILE`. Only
// the boolean `-f` and `-n` can share a cluster with `-o`.
function writesOutFile(args: string[]): boolean {
  return args.some((a) => /^--out-file(?:=|$)/.test(a) || /^-[fn]*o/.test(a));
}

const commandName = (w: string): string =>
  basename(w)
    .toLowerCase()
    .replace(/\.exe$/, "");

// The value of an option written `-X V`, `-XV`, `--long V` or `--long=V`.
function optionValue(args: string[], short: string, long: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const m = a.match(new RegExp(`^(?:${short}(.*)|${long}(?:=(.*))?)$`, "s"));
    if (m) value = m[1] || m[2] || args[++i];
  }
  return value;
}

// `^[A-Z_]*`, `^[A-Za-z_][A-Za-z0-9_]*`, `^[^=]+`: a name at the start of a line.
const NAME_PATTERN_RE = /^\^(?:\[(?:\^=|[A-Za-z0-9_-]+)\][*+]?)+$/;
const GREP_VALUE_FLAGS = new Set(["-m", "-A", "-B", "-C", "-d", "-D", "--max-count", "--context"]);

// Whether a pipeline stage prints only the part of each `NAME=value` line
// before the `=`.
function stripsValues(s: ParsedShellCommand): boolean {
  const w = commandName(s.word);
  const a = s.args;
  if (w === "cut") {
    return optionValue(a, "-d", "--delimiter") === "=" && optionValue(a, "-f", "--fields") === "1";
  }
  if (w === "sed" || w === "gsed") return a.some((x) => /^s(.)=\.\*\$?\1\1[gp]*$/s.test(x));
  if (w === "awk" || w === "gawk" || w === "mawk" || w === "nawk") {
    return (
      optionValue(a, "-F", "--field-separator") === "=" &&
      a.some((x) => /^\{\s*print\s+\$1\s*;?\s*\}$/.test(x))
    );
  }
  if (w !== "grep" && w !== "egrep" && w !== "ggrep") return false;
  if (!a.some((x) => x === "--only-matching" || /^-[A-Za-z]*o[A-Za-z]*$/.test(x))) return false;
  const patterns: string[] = [];
  let positional: string | undefined;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as string;
    const e = x.match(/^(?:-e|--regexp=?)(.*)$/s);
    if (e) patterns.push((e[1] || a[++i]) ?? "");
    else if (GREP_VALUE_FLAGS.has(x)) i++;
    else if (!x.startsWith("-")) positional ??= x;
  }
  if (patterns.length === 0 && positional !== undefined) patterns.push(positional);
  return patterns.length > 0 && patterns.every((p) => NAME_PATTERN_RE.test(p));
}

// The command name when the command prints every variable with its value.
function environmentDump(c: ParsedShellCommand, word: string): string | null {
  const operands = c.args.filter((a) => !a.startsWith("-"));
  if (word === "" && c.lead.words.some((w) => commandName(w) === "env")) return "env";
  if (word === "printenv" && operands.length === 0) return "printenv";
  if (word === "export" && c.args.every((a) => a === "-p")) return "export";
  if (word === "set" && c.args.length === 0) return "set";
  return null;
}

interface StdoutRoute {
  /** Into a substitution or a file. */
  stored: boolean;
  /** The pipeline stages that read it, in order. */
  readers: ParsedShellCommand[];
  /** Whether a later segment reads it through `|`. */
  piped: boolean;
}

function checkSecretPrinters(c: ParsedShellCommand, out: StdoutRoute, cmd: string): void {
  if (out.stored) return;
  const word = commandName(c.word);
  const say = (leak: string, instead: string): never =>
    block(`${leak} would print secrets into the transcript; ${instead}`, cmd);

  const dump = environmentDump(c, word);
  if (dump && !out.readers.some(stripsValues)) {
    say(
      `${dump} lists every variable with its value and`,
      "list the names only, as in env | cut -d= -f1 | grep ANTHROPIC",
    );
  }
  if (out.piped) return;

  const opAt = c.lead.words.findIndex((w) => commandName(w) === "op");
  const wrapped = opAt === -1 ? -1 : opRunCommandStart(c.lead.words, opAt);
  if (wrapped !== -1 && c.lead.words.slice(opAt, wrapped).includes("--no-masking")) {
    say("op run --no-masking", "drop --no-masking so op run keeps masking the values");
  }
  if (word === "printenv" && c.args.some((n) => !n.startsWith("-") && SECRET_NAME_RE.test(n))) {
    say("printenv", 'test the variable with [ -n "$VAR" ] instead of printing it');
  }
  if (word !== "op") return;

  const dash = c.args.indexOf("--");
  const flags = dash === -1 ? c.args : c.args.slice(0, dash);
  const positionals: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i] as string;
    const [flag = "", attached] = a.split(/=(.*)/s);
    if (OP_VALUE_FLAGS.has(flag)) {
      if (attached === undefined) i++;
    } else if (!a.startsWith("-")) {
      positionals.push(a.toLowerCase());
    }
  }
  const [sub, verb] = positionals;
  if (flags.includes("--help") || flags.includes("-h")) return;

  if (sub === "read" && !writesOutFile(flags)) {
    say("op read", 'capture it with VAR="$(op read ...)", pipe it into the command, or use op run');
  }
  if (sub === "inject" && !writesOutFile(flags)) {
    say("op inject without -o", "write the file with op inject -i <template> -o <file>");
  }
  // Every op item get prints values: a note body and other plain fields show
  // even without --reveal. Find items with op item list, which prints titles only.
  if (sub === "item" && verb === "get") {
    say(
      "op item get",
      "find items with op item list; pipe a value into the command that needs it, capture it in a variable, or use op run",
    );
  }
  if (sub === "document" && verb === "get" && !writesOutFile(flags)) {
    say("op document get without --out-file", "write it to a file with --out-file <path>");
  }
}

// --- Rule: gh writes outside the org ---------------------------------------
//
// An agent commented on a third-party repo with the user's identity
// (2026-07-07). `gh` writes (pr/issue/release/repo mutations, `gh api` POST/
// PUT/PATCH/DELETE) must target `darkroomengineering` or the user's own
// account. Owners come from -R/--repo, GH_REPO, positional github.com URLs, and
// the `gh api` path, all united; only when none is given does it fall back to
// the git remotes of the directory the command runs in, every one of which must
// be allowed. An unresolvable owner blocks. Non-org owners are queued and
// checked against the user's login after the synchronous rules ran, so `gh` is
// only called when a write targets one.

const GH_ORG = "darkroomengineering";
const GH_WRITES: Record<string, Set<string>> = {
  pr: new Set([
    "create",
    "comment",
    "review",
    "merge",
    "edit",
    "close",
    "reopen",
    "ready",
    "update-branch",
  ]),
  issue: new Set([
    "create",
    "comment",
    "edit",
    "close",
    "reopen",
    "delete",
    "transfer",
    "lock",
    "unlock",
    "pin",
    "unpin",
  ]),
  release: new Set(["create", "edit", "delete", "upload"]),
  repo: new Set(["edit"]),
};
// Options whose value is free text; a URL there is content, not a target.
const GH_CONTENT_FLAGS = new Set([
  "-b",
  "--body",
  "-t",
  "--title",
  "-F",
  "--body-file",
  "-n",
  "--notes",
]);
const GH_API_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
]);
const GH_API_BODY_FLAGS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);
const GH_PLACEHOLDER_OWNER = /^(?:\{owner\}|:owner)$/;

interface PendingOwnerCheck {
  owners: string[];
  what: string;
  cmd: string;
}
const pendingOwnerChecks: PendingOwnerCheck[] = [];

interface GhApiCall {
  endpoint: string;
  method: string;
  /** Values of -f/-F/--field/--raw-field, the text a graphql query lives in. */
  fields: string[];
  hasInput: boolean;
}

function parseGhApi(tokens: string[]): GhApiCall {
  let method: string | undefined;
  let endpoint = "";
  let hasBody = false;
  let hasInput = false;
  const fields: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    const attachedMethod = t.match(/^(?:-X=?|--method=)(.+)$/);
    const attachedBody = t.match(/^(?:--(?:field|raw-field|input)=|-[fF]=?)(.+)$/);
    if (t === "-X" || t === "--method") {
      method = tokens[++i];
    } else if (attachedMethod) {
      method = attachedMethod[1];
    } else if (GH_API_BODY_FLAGS.has(t)) {
      hasBody = true;
      if (t === "--input") hasInput = true;
      fields.push(tokens[++i] ?? "");
    } else if (attachedBody) {
      hasBody = true;
      if (t.startsWith("--input=")) hasInput = true;
      fields.push(attachedBody[1] as string);
    } else if (GH_API_VALUE_FLAGS.has(t)) {
      i++;
    } else if (!t.startsWith("-") && !endpoint) {
      endpoint = t;
    }
  }
  return {
    endpoint,
    method: (method ?? (hasBody ? "POST" : "GET")).toUpperCase(),
    fields,
    hasInput,
  };
}

// The path of a `gh api` endpoint as the server routes it: scheme, host and
// query removed, percent-escapes decoded (`heads%2Fmain`, `m%61in`). Null when
// an escape cannot be decoded.
function ghApiPath(endpoint: string): string | null {
  const path = endpoint.replace(/^https?:\/\/[^/]+(?:\/api\/v3)?/i, "").replace(/[?#].*$/s, "");
  try {
    return decodeURIComponent(path).replace(/^\/+|\/+$/g, "");
  } catch {
    return null;
  }
}

const GH_API_MAIN_ASK =
  "gh api write to main or master: approve only if the user asked for a direct change to that branch in this conversation; otherwise push a branch and open a PR";
const MAIN_BRANCH_RE = /^(?:refs\/)?(?:heads\/)?(?:main|master)$/;

// REST writes that move or change main: the ref itself, the branch endpoints
// (rename, protection), a merge into it, and a contents commit to it (which
// goes to the default branch when no `branch` field is sent). A forced ref
// update blocks; deleting the ref follows the `git push --delete` policy above
// and is not checked. gh sends the last of repeated fields, but any value naming
// main or forcing counts. A body read from a file (`--input`, `-F name=@file`)
// is not known, so it counts as touching main.
function checkGhApiMainWrite(api: GhApiCall, cmd: string): void {
  const path = /[$`]/.test(api.endpoint) ? null : ghApiPath(api.endpoint);
  if (path === null) {
    pendingAsks.push(GH_API_MAIN_ASK);
    return;
  }
  const rest = path.match(/^repos\/[^/]+\/[^/]+\/(.*)$/is)?.[1];
  if (rest === undefined) return;
  const values = (name: string): string[] =>
    api.fields.filter((f) => f.startsWith(`${name}=`)).map((f) => f.slice(name.length + 1));
  const named = (name: string): boolean =>
    api.hasInput ||
    values(name).some((v) => MAIN_BRANCH_RE.test(v) || v.startsWith("@") || /[$`]/.test(v));
  let touches = false;
  const ref = rest.match(/^git\/refs\/heads\/(.+)$/s)?.[1];
  if (ref !== undefined) {
    if (api.method === "DELETE") return;
    touches = MAIN_BRANCH_RE.test(ref) || ref.includes("$");
    if (touches && values("force").some((v) => /^(?:true|1)$/i.test(v))) {
      block("gh api forces an update of main or master, which rewrites shared history", cmd);
    }
  } else if (/^branches\/[^/]+/.test(rest)) {
    const branch = rest.split("/")[1] as string;
    touches = MAIN_BRANCH_RE.test(branch) || branch.includes("$");
  } else if (rest === "git/refs") {
    touches = api.method === "POST" && named("ref");
  } else if (rest === "merges") {
    touches = named("base");
  } else if (/^contents\//.test(rest) && (api.method === "PUT" || api.method === "DELETE")) {
    touches = values("branch").length === 0 || named("branch");
  }
  if (touches) pendingAsks.push(GH_API_MAIN_ASK);
}

// `owner/repo`, `HOST/owner/repo`, or a repo URL → owner.
function ownerOfRepoSpec(spec: string): string | null {
  const parts = spec
    .replace(/^https?:\/\//i, "")
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (parts.length === 2) return parts[0] ?? null;
  if (parts.length >= 3) return parts[1] ?? null;
  return null;
}

function remoteOwners(dir: string | null): string[] {
  if (dir === null) return [];
  let out = "";
  try {
    const r = Bun.spawnSync(["git", "-C", dir, "remote", "-v"], { stderr: "ignore" });
    if (r.exitCode === 0) out = r.stdout.toString();
  } catch {
    return []; // git missing: owner unknown
  }
  const owners = new Set<string>();
  for (const line of out.split("\n")) {
    const url = line.split(/\s+/)[1] ?? "";
    const m =
      url.match(/^[\w.-]+@[^:/]+:([^/]+)\//) ??
      url.match(/^[a-z+]+:\/\/(?:[^@/]+@)?[^/]+\/([^/]+)\//i);
    if (m?.[1]) owners.add(m[1]);
  }
  return [...owners];
}

// Owners a `gh pr|issue|release|repo|api` call targets; null when unknown.
function ghTargetOwners(
  c: ParsedShellCommand,
  ctx: ShellCtx,
  sub: string,
  endpoint: string | null,
): string[] | null {
  const specs: string[] = [];
  const owners = new Set<string>();
  const t = c.args;
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as string;
    if (tok === "-R" || tok === "--repo") specs.push(t[++i] ?? "");
    else if (tok.startsWith("--repo=")) specs.push(tok.slice(7));
    else if (tok.startsWith("-R=")) specs.push(tok.slice(3));
    else if (/^-R./.test(tok)) specs.push(tok.slice(2));
    else if (!tok.startsWith("-")) {
      const prev = t[i - 1] ?? "";
      const isContent = GH_CONTENT_FLAGS.has(prev) || (sub === "close" && prev === "-c");
      const url = isContent ? null : tok.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\//i);
      if (url?.[1]) owners.add(url[1]);
    }
  }
  if (endpoint !== null) {
    const path = ghApiPath(endpoint);
    if (path === null) return null;
    const m = path.match(/^repos\/([^/]+)\//i);
    if (m?.[1] && !GH_PLACEHOLDER_OWNER.test(m[1])) owners.add(m[1]);
  }
  for (const spec of [c.env.GH_REPO, ctx.env.GH_REPO, process.env.GH_REPO]) {
    if (!spec) continue;
    const owner = ownerOfRepoSpec(spec);
    if (!owner) return null;
    owners.add(owner);
  }
  for (const spec of specs) {
    const owner = ownerOfRepoSpec(spec);
    if (!owner) return null;
    owners.add(owner);
  }
  if (owners.size > 0) return [...owners];
  const remotes = remoteOwners(ctx.dir);
  return remotes.length > 0 ? remotes : null;
}

function checkGhWrites(c: ParsedShellCommand, ctx: ShellCtx, cmd: string): void {
  if (c.word !== "gh") return;
  const pos: string[] = [];
  for (let i = 0; i < c.args.length; i++) {
    const t = c.args[i] as string;
    if (t === "-R" || t === "--repo") i++;
    else if (!t.startsWith("-")) pos.push(t);
  }
  const [group = "", sub = ""] = pos;

  if (
    group === "auth" &&
    (sub === "token" ||
      (sub === "status" && c.args.some((t) => t === "-t" || t === "--show-token")))
  ) {
    block("gh auth would print the GitHub token", cmd);
  }

  let what = `${group} ${sub}`;
  let endpoint: string | null = null;
  if (group === "api") {
    const api = parseGhApi(c.args.slice(c.args.indexOf("api") + 1));
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(api.method)) return;
    what = "api write";
    endpoint = api.endpoint;
    checkGhApiMainWrite(api, cmd);
    // A graphql mutation names its target by opaque node id, so the owner
    // cannot be read; a query (also sent as POST) only reads.
    if (/^\/?graphql$/.test(api.endpoint)) {
      const opaque = api.hasInput || api.fields.some((f) => f.includes("@"));
      if (opaque || api.fields.some((f) => /\bmutation\b/i.test(f))) {
        block("gh api graphql mutation: the target repository owner cannot be determined", cmd);
      }
      return;
    }
  } else if (!GH_WRITES[group]?.has(sub)) {
    return;
  }

  const owners = ctx.unterminated ? null : ghTargetOwners(c, ctx, sub, endpoint);
  if (!owners) {
    block(
      `gh ${what}: cannot tell which repository owner it targets; pass -R darkroomengineering/<repo>`,
      cmd,
      group === "pr" &&
        sub === "create" &&
        !c.args.some((arg) => /^-R|^--repo(?:=|$)/.test(arg)) &&
        ![c.env.GH_REPO, ctx.env.GH_REPO, process.env.GH_REPO].some(Boolean)
        ? "gh-pr-create-unknown-owner"
        : undefined,
    );
    return;
  }
  const outside = owners.filter((o) => o.toLowerCase() !== GH_ORG);
  if (outside.length > 0) pendingOwnerChecks.push({ owners: outside, what, cmd });
}

// The user's own GitHub login: CC_SAFETY_GH_LOGIN, else `gh api user`. Null when
// it cannot be determined, which leaves only the org allowed. Nothing is cached:
// a cache file would be one more writable input to this decision.
function ghLogin(): string | null {
  const override = process.env.CC_SAFETY_GH_LOGIN;
  if (override !== undefined) return override.trim() || null;
  try {
    const r = Bun.spawnSync(["gh", "api", "user", "--jq", ".login"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    return r.exitCode === 0 ? r.stdout.toString().trim() || null : null;
  } catch {
    return null; // gh missing: fail closed to the org only
  }
}

function resolvePendingOwnerChecks(): void {
  if (pendingOwnerChecks.length === 0) return;
  const login = (ghLogin() ?? "").toLowerCase();
  for (const { owners, what, cmd } of pendingOwnerChecks) {
    const bad = owners.find((o) => o.toLowerCase() !== login);
    if (bad) {
      block(
        `gh ${what} targets ${bad}, outside ${GH_ORG} and your own account; ask the user before writing to another owner's repo`,
        cmd,
      );
    }
  }
}

// --- Rule: shell wrapper recursion (bash -c / sh -c) ---------------------

const MAX_DEPTH = 3;

function unwrapAndAnalyze(cmd: string, depth: number): void {
  if (!/(bash|\/bash|sh|\/sh|zsh|\/zsh)[ \t]+-c[ \t]/i.test(cmd)) return;
  if (depth >= MAX_DEPTH) block("shell nesting too deep to analyze", cmd);

  let inner: string | null = null;
  const sq = cmd.match(/-c[ \t]+'([^']+)'/);
  if (sq) inner = sq[1] ?? null;
  if (!inner) {
    const dq = cmd.match(/-c[ \t]+"([^"]+)"/);
    if (dq) inner = dq[1] ?? null;
  }
  if (!inner) {
    const unq = cmd.match(/-c[ \t]+([^;&|"']+)/);
    if (unq) inner = unq[1] ?? null;
  }
  if (inner) analyzeCommand(inner, depth + 1);
}

// --- Rule: interpreter -c/-e with dangerous calls -------------------------

function extractDashCPayload(cmd: string): string | null {
  const sq = cmd.match(/-[ec][ \t]+'([^']*)'/);
  if (sq) return sq[1] ?? null;
  const dq = cmd.match(/-[ec][ \t]+"([^"]*)"/);
  if (dq) return dq[1] ?? null;
  const unq = cmd.match(/-[ec][ \t]+([^;&|\n]+)/);
  if (unq) return unq[1] ?? null;
  return null;
}

function checkInterpreterOneliners(cmd: string, depth: number): void {
  if (!/(python3?|node|ruby|perl)[ \t]+-[ec][ \t]/i.test(cmd)) return;
  const dangerous =
    /(os\.system\(|subprocess\.|child_process|execSync\(|system\(|exec\(|popen\(|spawn\()/;
  if (!dangerous.test(cmd)) return;
  if (depth >= MAX_DEPTH) block("interpreter nesting too deep to analyze", cmd);

  const payload = extractDashCPayload(cmd);
  if (!payload) return;

  // Preferred: extract the literal string argument to the call — covers the
  // common single-string form: os.system("rm -rf /").
  const m = payload.match(/(os\.system|subprocess\.(run|call|Popen)|execSync)\(['"]([^'"]+)['"]/);
  if (m?.[3]) analyzeCommand(m[3], depth + 1);

  // Best-effort: list-arg form, e.g. subprocess.run(["rm","-rf","/"]), where
  // there's no single quoted string arg to extract. Normalize the call's
  // punctuation (quotes/brackets/parens/commas) to spaces so the arg list
  // reads like a shell command line, then recurse the whole payload. This is
  // a net, not a parser: it will also re-scan payloads already handled above,
  // which is harmless (checkRmRf/checkGitDestructive are idempotent no-ops on
  // safe input).
  const normalized = payload.replace(/["'[\](),]/g, " ");
  if (normalized !== payload) analyzeCommand(normalized, depth + 1);
}

// --- Command analysis -----------------------------------------------------
//
// Rules fall into two tiers with opposite scope requirements:
//
//   • Full-string rules (attribution, find/xargs, shell + interpreter unwrap)
//     must see the command BEFORE it is split. Multi-line commit bodies and
//     quoted `bash -c '...'` / `python -c '...'` payloads routinely span
//     `;`/`&&`/`||`, and these patterns are detected anywhere in the string.
//
//   • Per-command rules (rm, git, gh, secrets, kills) run on each simple
//     command from scanShell, which splits on `;` `&&` `||` `&` newlines and
//     parentheses but never inside quotes, `$(...)`, backticks, or heredoc
//     bodies. Substitution bodies are scanned as commands of their own. The
//     git hook, gh, and secret rules read the parsed command (words, not
//     text), so a commit message or comment body that merely mentions a flag
//     or URL does not trigger them.

function analyzeFullString(cmd: string): void {
  // The shell scanner splits parentheses, including zsh path qualifiers.
  checkRmRf(cmd, true);
  checkAiAttribution(cmd);
  checkFindXargs(cmd);
  unwrapAndAnalyze(cmd, 0);
  checkInterpreterOneliners(cmd, 0);
}

// What a command writes to stdout when that is plain text we can read:
// `echo '...'`, `printf '...'`, `cat <<'EOF'`, `cat <<< '...'`.
function literalOutput(c: Command, seg: ShellSegment): string | null {
  const unescapeNewlines = (text: string): string =>
    text.replaceAll("\\n", "\n").replaceAll("\\t", "\t");
  if (c.word === "echo" || c.word === "printf") {
    const rest = c.args.filter((t, i) => !(i === 0 && /^-[neE]+$/.test(t)));
    return unescapeNewlines(rest.join(" "));
  }
  if (c.word === "cat" && positionals(c.args).length === 0) {
    const word = c.heredocWords[0];
    if (word !== undefined) return seg.heredocs.find((h) => h.word === word)?.body ?? null;
    return c.hereStrings[0] ?? null;
  }
  return null;
}

// The text a `<( ... )` or `$( ... )` substitution would produce, when its
// last command prints literal text. A guess: escapes, formats and globs can
// change what the shell makes of it, so it only ever adds a reading.
function processSubstitutionOutput(inner: string): string | null {
  const last = boundedShellScan(inner).segments.at(-1);
  if (!last) return null;
  const stage = splitPipes(last.clean).at(-1);
  return stage === undefined ? null : literalOutput(parseCommand(stage), last);
}

// Scripts a shell or `eval` stage will run that are not on its command line:
// a heredoc or here-string on its stdin, the literal output of the pipe stage
// feeding it, a `<( ... )` script operand, or `eval`'s joined arguments.
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);

// A shell's words after its options, and whether an option (`-s`, alone or in
// a bundle such as `-xs`) makes it read its script from stdin. `--` and `-` end
// the options; `-o` and `-O` in a bundle take the next word as their value.
function shellOperands(args: string[]): { operands: string[]; readsStdin: boolean } {
  let readsStdin = false;
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i] as string;
    if (t === "--" || t === "-") {
      i++;
      break;
    }
    if (!/^[-+]./.test(t)) break;
    if (t.startsWith("--")) {
      if (t === "--rcfile" || t === "--init-file") i++;
      continue;
    }
    if (t.startsWith("-") && t.includes("s")) readsStdin = true;
    if (/[oO]/.test(t)) i++;
  }
  return { operands: args.slice(i), readsStdin };
}

// The scripts a shell, `source` or `.` stage names as `<( ... )` operands, and
// whether it reads its script from stdin; null for any other command or a `-c`.
function scriptOperands(
  c: Command,
  seg: ShellSegment,
): { scripts: string[]; stdin: boolean } | null {
  // `source` and `.` run their first operand as a script in the current shell.
  const source = c.word === "source" || c.word === ".";
  if (!SHELLS.has(c.word) && !source) return null;
  const hasCommandString = !source && c.args.some((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
  if (hasCommandString) return null;

  const scripts: string[] = [];
  const files: string[] = [];
  const { operands, readsStdin } = source
    ? { operands: positionals(c.args), readsStdin: false }
    : shellOperands(c.args);
  for (const t of operands) {
    const sub = t.match(PROCESS_SUBSTITUTION_RE);
    const output = sub ? processSubstitutionOutput(seg.subs[Number(sub[1])] ?? "") : null;
    if (output !== null) scripts.push(output);
    else if (!sub) files.push(t);
  }
  // Without a script file argument the shell reads its script from stdin, and
  // `/dev/stdin` and its aliases name stdin as the script file.
  const stdin = readsStdin || files.length === 0 || STDIN_PATHS.has(files[0] as string);
  return { scripts, stdin };
}

function scriptsRunBy(c: Command, previous: Command | undefined, seg: ShellSegment): string[] {
  if (c.word === "eval") return [c.args.join(" ")];
  const operands = scriptOperands(c, seg);
  if (operands === null) return [];
  const scripts = [...operands.scripts];
  if (operands.stdin) {
    for (const word of c.heredocWords) {
      const body = seg.heredocs.find((h) => h.word === word)?.body;
      if (body !== undefined) scripts.push(body);
    }
    scripts.push(...c.hereStrings);
    const piped = previous ? literalOutput(previous, seg) : null;
    if (piped !== null) scripts.push(piped);
  }
  return scripts;
}

const DOWNLOADERS = new Set(["curl", "wget"]);

// Whether a `$( ... )` or `<( ... )` body runs a download.
function downloadsIn(body: string): boolean {
  return boundedShellScan(body).segments.some((s) =>
    splitPipes(s.clean).some((stage) => DOWNLOADERS.has(parseCommand(stage).word)),
  );
}

// Whether a heredoc on `c` runs a download: bash expands `$( ... )` and backticks
// in the body unless the delimiter is quoted (`<<'EOF'`, `<<"EOF"`, `<<\EOF`).
function heredocDownloads(c: Command, seg: ShellSegment): boolean {
  const literal = new Map<string, boolean>();
  for (const m of seg.clean.matchAll(/<<(?!<)-?[ \t]*([^ \t\n]+)/g)) {
    const raw = m[1] as string;
    const word = raw.replace(/['"\\]/g, "");
    literal.set(word, (literal.get(word) ?? true) && raw !== word);
  }
  return c.heredocWords.some((word) => {
    const body = seg.heredocs.find((h) => h.word === word)?.body;
    if (body === undefined || literal.get(word) === true) return false;
    // The scanner reads each substitution in an expanding body as a segment of its own.
    return boundedShellScan(`cat <<__BODY__\n${body}__BODY__`)
      .segments.slice(1)
      .some((s) => splitPipes(s.clean).some((stage) => DOWNLOADERS.has(parseCommand(stage).word)));
  });
}

// Whether a segment of a scan runs `curl` or `wget` as a command of its own. A
// segment that opens a `{ }` group starts with the `{` words.
function downloadSegment(s: ShellSegment): boolean {
  return splitPipes(s.clean.replace(/^(?:\{[ \t]+)+/, "")).some((stage) =>
    DOWNLOADERS.has(parseCommand(stage).word),
  );
}

// A shell, `source`, `.` or `eval` that runs what `curl` or `wget` fetched, with
// no chance to read it first: the download is piped to a shell's stdin, or is
// the script operand, a `-c` string or `eval`'s text (`bash <(curl ...)`,
// `sh -c "$(curl ...)"`). A substitution placeholder carries no index, so any
// download in the segment's substitutions counts for a word that holds one.
function checkDownloadedScripts(
  c: Command,
  earlier: Command[],
  seg: ShellSegment,
  fed: boolean,
): void {
  const fromDownload = (text: string): boolean =>
    text.includes(SUBSTITUTION) && seg.subs.some(downloadsIn);
  const processDownload = (text: string | undefined): boolean => {
    const sub = text?.match(PROCESS_SUBSTITUTION_RE);
    return sub !== null && sub !== undefined && downloadsIn(seg.subs[Number(sub[1])] ?? "");
  };
  let runs = false;
  const script = shellCommandString(c);
  if (c.word === "eval") {
    runs = c.args.some(fromDownload);
  } else if (script !== undefined) {
    runs = fromDownload(script);
  } else {
    const operands = scriptOperands(c, seg);
    if (operands !== null) {
      const [first] = positionals(c.args, ["-o", "-O", "+o", "+O"]);
      runs =
        processDownload(first) ||
        c.reads.some(processDownload) ||
        (operands.stdin &&
          (c.hereStrings.some(fromDownload) ||
            heredocDownloads(c, seg) ||
            fed ||
            earlier.some((stage) => DOWNLOADERS.has(stage.word) || stage.args.some(fromDownload))));
    }
  }
  if (runs) {
    block(
      "a downloaded script would run without review; download it to a file first and read it",
      [c.word, ...c.args].join(" "),
    );
  }
}

// The command `git submodule foreach` runs in each submodule, as one script
// (git hands a single argument to the shell); "" for any other command.
function submoduleCommand(c: Command): string {
  if (c.word !== "git") return "";
  const args = c.args.slice(readGitGlobals(c.args).sub);
  let at = args.indexOf("foreach") + 1;
  if (args[0] !== "submodule" || at === 0) return "";
  while (args[at]?.startsWith("-")) at++;
  return args.slice(at).join(" ");
}

// The commands a `find` runs on what it finds: one for each `-exec`, `-execdir`,
// `-ok` and `-okdir`, up to its `;` or its `{} +`. The `dir` forms run in the
// directory of each file found. Every such word starts a reading, also one
// inside another reading: it may be the value of a test (`-name -exec`) or
// an argument of the command before it, and the hook does not tell which.
const FIND_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

function findCommands(c: Command): Array<{ words: string[]; elsewhere: boolean }> {
  if (c.word !== "find") return [];
  const found: Array<{ words: string[]; elsewhere: boolean }> = [];
  for (let i = 0; i < c.args.length; i++) {
    const action = c.args[i] as string;
    if (!FIND_ACTIONS.has(action)) continue;
    let end = i + 1;
    while (end < c.args.length && c.args[end] !== ";") {
      if (c.args[end] === "+" && c.args[end - 1] === "{}") break;
      end++;
    }
    found.push({ words: c.args.slice(i + 1, end), elsewhere: action.endsWith("dir") });
  }
  return found;
}

// git before its subcommand or after one some rule reads, and rm, which more
// words can turn destructive (`stash clear`, `--hard`, `-r`). The push rule
// asks about unread words on a push itself.
function destructiveWithMoreWords(c: Command): boolean {
  if (c.word === "rm") return true;
  if (c.word !== "git") return false;
  const sub = c.args[readGitGlobals(c.args).sub];
  if (sub === undefined) return true;
  return GUARDED_GIT_SUBCOMMANDS.includes(sub) && sub !== "push" && sub !== "send-pack";
}

let gitBuiltins: Set<string> | undefined;

function splitGitAlias(alias: string): string[] | null {
  const words: string[] = [];
  const tokens = /[ \t\r\n]*((?:[^ \t\r\n'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")+)/y;
  let end = 0;
  for (let token = tokens.exec(alias); token; token = tokens.exec(alias)) {
    const word = token[1] ?? "";
    words.push(
      word.replace(
        /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g,
        (_, single, double, escaped) => single ?? escaped ?? double.replace(/\\([\s\S])/g, "$1"),
      ),
    );
    end = tokens.lastIndex;
  }
  return /^[ \t\r\n]*$/.test(alias.slice(end)) ? words : null;
}

function gitAlias(globals: GitGlobals, sub: string): string | { env: string } | undefined {
  const alias = globals.aliases?.get(sub.toLowerCase());
  if (alias === undefined) return undefined;
  if (!gitBuiltins) {
    const result = spawnSync("git", ["--list-cmds=builtins"], {
      encoding: "utf8",
      timeout: SECRET_SCAN_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status === 0) gitBuiltins = new Set(result.stdout.split("\n"));
  }
  return gitBuiltins?.has(sub) ? undefined : alias;
}

function checkInlineGitAlias(c: Command, ctx: ShellCtx, depth: number, cmd: string): void {
  const globals = readGitGlobals(c.args, true);
  const definition = gitAlias(globals, c.args[globals.sub] ?? "");
  if (definition === undefined) return;
  const env = { ...ctx.env, ...c.env };
  let alias: string;
  if (typeof definition === "string") alias = definition;
  else {
    const name = definition.env;
    const opaque =
      ctx.opaque.all || ctx.opaque.names.has(name) || ctx.opaque.defaultAssignments.has(name);
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (value === undefined || /[$`]/.test(value) || (opaque && !Object.hasOwn(c.env, name))) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
      return;
    }
    alias = value;
  }
  if (depth >= MAX_DEPTH) block("git alias nesting too deep to analyze", cmd);

  const tail = c.args.slice(globals.sub + 1);
  const inner = forkCtx({ ...ctx, env });
  if (alias.startsWith("!")) {
    const script = joinContinuations(alias.slice(1));
    if (/\$(?:[1-9@*#]|\{[#!]?(?:[1-9][0-9]*|[@*#]))/.test(script)) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
    }
    const dir = gitRepoDir(c, globals, ctx, env);
    inner.dir = dir === null ? null : (repoLocation(dir)?.top ?? dir);
    inner.elseDirs = [];
    analyzeCommand([script, ...tail.map(shellQuote)].join(" "), depth + 1, inner);
  } else {
    const words = splitGitAlias(alias);
    if (!words?.length) return;
    inner.dir = changeDirs(ctx.dir, c.chdirs);
    inner.elseDirs = [];
    const argv = [...c.args.slice(0, globals.sub), ...words, ...tail];
    analyzeCommand(["git", ...argv.map(shellQuote)].join(" "), depth + 1, inner);
  }
}

// `HUSKY=0 bash -c '...'`: the script runs with the assignments in front.
function lookupTexts(table: LookupTable, name: string): string[] {
  const texts = table.get(name);
  const unnamed = table.get(ANY_ALIAS);
  return [
    ...(texts === null ? [UNREAD_ALIAS] : (texts ?? [])),
    ...(unnamed === null ? [UNREAD_ALIAS] : (unnamed ?? [])),
  ];
}

function expandGlobalAliases(
  seg: ShellSegment,
  stages: string[],
  stageTokens: StageWord[][],
  ctx: ShellCtx,
  depth: number,
): Set<number> {
  const table = ctx.lookups.global;
  const active = ctx.activeGlobalAliases;
  const unknown = !active?.size && table.has(ANY_ALIAS);
  const affected = new Set<number>();
  const words: Array<StageWord & { stage: number }> = [];
  let offset = 0;
  for (const [i, stage] of stages.entries()) {
    const start = seg.clean.indexOf(stage, offset);
    offset = start + stage.length;
    for (const word of stageTokens[i] ?? []) {
      if (!word.quoted)
        words.push({ ...word, start: start + word.start, end: start + word.end, stage: i });
    }
    if (unknown) affected.add(i);
  }
  const names = new Map<string, typeof words>();
  for (const word of words) {
    if (active?.has(word.value) || !table.has(word.value)) continue;
    affected.add(word.stage);
    const same = names.get(word.value);
    if (same) same.push(word);
    else names.set(word.value, [word]);
  }
  if (unknown) {
    pendingAsks.push(UNREAD_COMMAND_ASK);
    // An unknown key with literal text can still match a specific word.
    for (const word of words) {
      if (!word.value.startsWith(OP) && !names.has(word.value)) {
        names.set(word.value, [word]);
      }
      if (names.size >= MAX_ADDED_READINGS) break;
    }
  }
  let readings = 0;
  for (const [name, locations] of names) {
    const texts = unknown ? lookupTexts(table, name) : table.get(name);
    const inner = forkCtx(ctx);
    inner.activeGlobalAliases = new Set([...(active ?? []), name]);
    for (const text of texts === null ? [UNREAD_ALIAS] : (texts ?? [])) {
      if (text === UNREAD_ALIAS || depth >= MAX_DEPTH || readings++ >= MAX_ADDED_READINGS) {
        pendingAsks.push(UNREAD_COMMAND_ASK);
        continue;
      }
      let from = 0;
      let script = "";
      for (const { start, end } of locations) {
        script += seg.clean.slice(from, start) + text;
        from = end;
      }
      // An alias can introduce a separator that changes which pipeline is in the foreground.
      const trailingOperator = seg.joiner === "&" || seg.joiner === "|" ? ` ${seg.joiner}` : "";
      const scan = analyzeCommand(
        script + seg.clean.slice(from) + trailingOperator,
        depth + 1,
        inner,
        ctx.lookups,
      );
      // Ask when an alias in a non-final stage rewrites the pipeline boundaries.
      if (
        (seg.joiner === "|" || locations.some(({ stage }) => stage < stages.length - 1)) &&
        scan.segments.some(
          ({ scope, joiner }) =>
            scope === 0 &&
            (joiner === ";" || joiner === "&&" || joiner === "||" || joiner === "\n"),
        )
      )
        pendingAsks.push(UNREAD_COMMAND_ASK);
    }
  }
  return affected;
}

const POSITIONAL =
  /\$(?:\{(\d+|[@*#]|argv(?:\[[1-9]\d*\])?)\}|([0-9]+|[@*]|#(?!argv\b)|argv\b(?:\[[1-9]\d*\]|(?!\[))(?!:)))/g;
const POSITIONAL_FORM =
  /\$(?:[0-9@*#]|[#+=^~]*argv\b|\{(?:[#!]?(?:\d|[@*#])|(?:\([^{}]*\))?[#+=^~!]*argv\b))/;

function bindFunctionArgs(
  body: string,
  args: StageWord[],
  name: string,
  global: LookupTable,
): string | null {
  if (!POSITIONAL_FORM.test(body)) return body;
  if (/<<|\b(?:shift|set|IFS)\b|\bargv(?:\[[^\]\n]*\])?\+?=/.test(body)) return null;
  if (
    args.some(
      (w) =>
        w.expansions.some((at) => w.value[at] !== "~") || (!w.quoted && /[*?[{}()]/.test(w.value)),
    )
  )
    return null;
  const values = args.map((w) => w.value);
  const valuesOf = (parameter: string, quoted: boolean): string[] => {
    if (parameter === "0") return [name];
    if (parameter === "#") return [String(values.length)];
    if (parameter === "@") return values;
    if (parameter === "*" || parameter === "argv") return quoted ? [values.join(" ")] : values;
    const index = parameter.startsWith("argv[") ? parameter.slice(5, -1) : parameter;
    const value = values[Number(index) - 1];
    return value === undefined ? (quoted ? [""] : []) : [value];
  };
  let unread = false;
  const fill = (text: string, quoted: boolean): string => {
    let result = "";
    let from = 0;
    const literal = (part: string): string => {
      unread ||= POSITIONAL_FORM.test(part);
      return quoted && part ? `"${part}"` : part;
    };
    for (const m of text.matchAll(POSITIONAL)) {
      const before = text.slice(from, m.index);
      const parameter = (m[1] ?? m[2]) as string;
      if (parameter.startsWith("argv") && before.lastIndexOf("${") > before.lastIndexOf("}"))
        unread = true;
      result += literal(before);
      const values = valuesOf(parameter, quoted);
      result += values
        .map((value) =>
          /^[A-Za-z0-9_./~-]+$/.test(value) &&
          !RESERVED_ALIAS_WORDS.has(value) &&
          !global.has(value) &&
          !global.has(ANY_ALIAS)
            ? value
            : shellQuote(value),
        )
        .join(" ");
      from = m.index + m[0].length;
    }
    return result + literal(text.slice(from));
  };
  const script = body.replace(
    /\\[\s\S]|\$?'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\$(?:\{[^}]*\}|[#+=^~]*argv\b(?:\[[^\]]*\]|\[)?(?::[^\s'";&|<>]*)?|[0-9]+|[@*#])/g,
    (token) => {
      if (token.startsWith("\\")) return token;
      if (token.startsWith('"')) {
        const inner = token.slice(1, -1);
        if (!POSITIONAL_FORM.test(inner)) return token;
        if (/\\|\x60|\$\(/.test(inner)) {
          unread = true;
          return token;
        }
        return fill(inner, true);
      }
      return token.startsWith("'") || token.startsWith("$'") ? token : fill(token, false);
    },
  );
  return unread ? null : script;
}

function checkShellLookup(
  stage: string,
  words: StageWord[],
  ctx: ShellCtx,
  depth: number,
  typed: Command,
  forms: Command[],
  writesLookups: boolean,
): boolean {
  const at = words.findIndex((w) => {
    const raw = stage.slice(w.start, w.end);
    if (/^[A-Za-z_]\w*\+?=/.test(raw) || ALIAS_TABLE_RE.test(raw)) return false;
    return (
      w.quoted ||
      (!COMMAND_KEYWORDS.has(w.value) && w.value !== "noglob" && w.value !== "nocorrect")
    );
  });
  const prefix = at === -1 ? words : words.slice(0, at + 1);
  const { alias, function: functions, suffix, command } = ctx.lookups;
  if (prefix.some((w) => !w.quoted && RESERVED_ALIAS_WORDS.has(w.value) && alias.has(w.value)))
    pendingAsks.push(UNREAD_COMMAND_ASK);
  if (at < 0) return false;
  const head = words[at] as StageWord;
  const names = new Set([head.value]);
  if (head.expansions.length > 0) {
    for (const c of forms) names.add(c.typed);
    if (
      expandCommandWord(head.value, ctx) === null &&
      (functions.size || suffix.size || command.size)
    ) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
    }
  }
  const args = words.slice(at + 1);
  let changesState = false;
  for (const name of names) {
    const extension = /\.([^./]+)$/.exec(name)?.[1];
    if (
      (extension !== undefined && suffix.has(extension)) ||
      suffix.has(ANY_ALIAS) ||
      (!name.includes("/") && lookupTexts(command, name).includes(UNREAD_ALIAS))
    )
      pendingAsks.push(UNREAD_COMMAND_ASK);
    if (name.includes("/")) continue;
    for (const body of lookupTexts(functions, name)) {
      changesState = true;
      const script =
        body === UNREAD_ALIAS || depth >= MAX_DEPTH || ctx.activeFunctions?.has(name)
          ? null
          : bindFunctionArgs(body, args, name, ctx.lookups.global);
      if (script === null) {
        pendingAsks.push(UNREAD_COMMAND_ASK);
        if (writesLookups) {
          // An unread function could write any table. Keep the known definitions too.
          for (const table of Object.values(ctx.lookups)) {
            const texts = table.get(ANY_ALIAS);
            if (texts !== null && !texts?.includes(UNREAD_ALIAS))
              table.set(ANY_ALIAS, [...(texts ?? []), UNREAD_ALIAS]);
          }
        }
        continue;
      }
      const inner = forkCtx({ ...ctx, env: { ...ctx.env, ...typed.lead.env } });
      inner.activeFunctions = new Set([...(ctx.activeFunctions ?? []), name]);
      analyzeCommand(script, depth + 1, inner, writesLookups ? ctx.lookups : undefined);
    }
  }
  return changesState;
}

function unwrapShellStage(
  c: Command,
  previous: Command | undefined,
  seg: ShellSegment,
  ctx: ShellCtx,
  depth: number,
  expandAlias: boolean,
): void {
  const inner: ShellCtx = cloneCtx({ ...ctx, env: { ...ctx.env, ...c.env } });
  // `env -C DIR sh -c '...'` runs the script in DIR.
  if (c.chdirs.length > 0) {
    inner.dir = changeDirs(ctx.dir, c.chdirs);
    inner.elseDirs = [];
  }
  const scripts: string[] = [];
  const script = shellCommandString(c);
  if (script) scripts.push(script);
  scripts.push(...scriptsRunBy(c, previous, seg));
  const foreach = submoduleCommand(c);
  if (foreach) {
    // Each submodule is a checkout of its own, on a branch the hook does not read.
    inner.dir = null;
    inner.elseDirs = [];
    scripts.push(foreach);
  }
  const input = xargsInput(c, previous, seg);
  // `echo $FILES | xargs rm`: echo prints a value the hook does not read.
  const runs = findCommands(c);
  // xargs with no command, or with echo or printf, only prints the words.
  const prints = c.word === "" || c.word === "echo" || c.word === "printf";
  if (!input.unknown && input.words.length > 0 && !prints) {
    for (const batch of input.batches) {
      runs.push({ words: [c.typed, ...c.args, ...batch], elsewhere: false });
    }
  }
  const unread =
    input.unknown || input.words.some((w) => /[$`]/.test(w)) || runs.length > MAX_ADDED_READINGS;
  if (unread && destructiveWithMoreWords(c)) pendingAsks.push(XARGS_INPUT_ASK);
  if (runs.length > MAX_ADDED_READINGS) pendingAsks.push(UNREAD_COMMAND_ASK);
  for (const { words, elsewhere } of runs.slice(0, MAX_ADDED_READINGS)) {
    if (elsewhere) {
      inner.dir = null;
      inner.elseDirs = [];
    }
    // As for an alias below, the script quotes each word, so the rules that
    // read text see the words unquoted first.
    // A word holding `|`, `;`, `&`, `<`, `>` or a parenthesis stays quoted.
    const text = words.map((w) =>
      /[|;&<>()]/.test(w) && !/[ \t\n'"\\]/.test(w) ? `"${w}"` : textWord(w),
    );
    checkSegmentText(text.join(" "), seg);
    scripts.push(words.map(shellQuote).join(" "));
  }
  const table = ctx.lookups.alias;
  const named = expandAlias ? table.get(c.typed) : undefined;
  const unnamed = expandAlias && c.typed !== "" ? table.get(ANY_ALIAS) : undefined;
  // The shell does not expand an alias again inside its own text.
  inner.lookups.alias.delete(c.typed);
  inner.lookups.alias.delete(ANY_ALIAS);
  // Any text left unread may be the one that runs, so this does not ask.
  if (named === null || unnamed === null) {
    block(`alias ${c.typed} has too many definitions to analyze`, c.word);
  }
  for (const alias of [...(named ?? []), ...(unnamed ?? [])]) {
    if (alias === UNREAD_ALIAS) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
      continue;
    }
    // The script quotes each argument, which hides a flag from the rules that
    // read text (`alias r=rm`, then `r -rf ~`).
    checkSegmentText([alias, ...c.args].join(" "), seg);
    scripts.push([alias, ...c.args.map(shellQuote)].join(" "));
  }
  if (scripts.length === 0) return;
  if (depth >= MAX_DEPTH) block("shell nesting too deep to analyze", c.word);
  for (const script of scripts) {
    analyzeCommand(script, depth + 1, inner);
    if (!script.includes(SUBSTITUTION)) continue;
    if (seg.subs.length > MAX_ADDED_READINGS) pendingAsks.push(UNREAD_COMMAND_ASK);
    // `eval "$(echo git push origin main)"`: the script may also be what a
    // substitution prints.
    for (const body of seg.subs.slice(0, MAX_ADDED_READINGS)) {
      const output = processSubstitutionOutput(body);
      if (output === null) continue;
      analyzeCommand(
        script.replaceAll(SUBSTITUTION, () => output),
        depth + 1,
        inner,
      );
    }
  }
}

function checkSegmentText(
  text: string,
  seg: ShellSegment,
  dirs?: readonly (string | null)[],
): void {
  checkRmRf(text, false, dirs);
  checkGitDestructive(text, seg.clean);
  checkGhApiRepoDelete(text);
  checkProcessKill(text, seg.subs);
}

// A parsed word as the rules that read text see it: quoted when it holds
// whitespace or a quote or backslash, so `-C "/tmp/x stash"` stays one word and
// a lone `'` cannot open a quote that swallows the next word. Double quotes keep
// a `$HOME` in it readable as a variable; single quotes are the fallback for a
// word that holds a double quote or a backslash. `tokenizeArgs` reads no
// backslash escapes, so a word holding both kinds of quote is spelled as
// adjacent quoted pieces (`'a'"'"'b'`), which it and the shell read back alike.
function textWord(word: string): string {
  // `--exec-path="/x y"`: the option name stays bare so the git option
  // stripper still sees a word that starts with a dash.
  const option = /^--?[A-Za-z][\w-]*=/.exec(word)?.[0];
  if (option) return option + textWord(word.slice(option.length));
  if (!/[ \t\n'"\\]/.test(word)) return word;
  if (!/["\\]/.test(word)) return `"${word}"`;
  return word
    .split("'")
    .map((piece) => (piece ? `'${piece}'` : ""))
    .join(`"'"`);
}

function analyzeSegment(
  seg: ShellSegment,
  ctx: ShellCtx,
  depth: number,
  chained: boolean,
  plainCdPrefix: boolean,
  fed: boolean,
  conditional = false,
): void {
  const text = seg.clean;
  const rawStages = splitPipes(text);
  const stages = rawStages.map((stage) => parseCommand(stage, true));
  const rmDirs = !chained
    ? undefined
    : plainCdPrefix && stages.length === 1
      ? dirReadings(ctx).map((at) => at.dir)
      : [null];
  checkSegmentText(
    text,
    seg,
    chained && stages.some((stage) => stage.chdirs.length > 0) ? [null] : rmDirs,
  );
  const globalWords = ctx.lookups.global.size > 0 ? rawStages.map(stageWords) : undefined;
  const globallyAliased =
    globalWords && expandGlobalAliases(seg, rawStages, globalWords, ctx, depth);
  stages.forEach((typed, i) => {
    if (i > 0) invalidateCheckoutBranches(ctx);
    const forms = stageForms(typed, ctx, seg);
    const stage = rawStages[i] as string;
    const { alias, function: functions, suffix, command } = ctx.lookups;
    const words =
      globalWords?.[i] ??
      (alias.size || functions.size || suffix.size || command.size ? stageWords(stage) : []);
    const pipelineContinues = i < stages.length - 1 || seg.joiner === "|";
    const stdoutRoute: StdoutRoute = {
      stored: seg.captured === true || stdoutToFile(stage),
      readers: stages.slice(i + 1),
      piped: pipelineContinues,
    };
    const writesLookups = !pipelineContinues && seg.joiner !== "&" && !/^coproc\s/.test(stage);
    const functionCalled =
      words.length > 0 &&
      checkShellLookup(stage, commandWords(words), ctx, depth, typed, forms, writesLookups);
    // The shell looks the first word up as an alias before a wrapper in it
    // runs (`alias sudo='rm -rf ~;'`, then `sudo ls`). The alias replaces the
    // wrapper, so nothing the wrapper would set (`env GH_REPO=...`, `sudo -D`)
    // reaches its text.
    const {
      words: [lead, ...leadArgs],
      env: leadEnv,
      quoted: leadQuoted,
    } = typed.lead;
    if (
      lead !== undefined &&
      !leadQuoted &&
      lead !== typed.typed &&
      (alias.has(lead) || alias.has(ANY_ALIAS))
    ) {
      forms.push({
        ...typed,
        env: leadEnv,
        word: lead.toLowerCase(),
        typed: lead,
        commandQuoted: false,
        args: leadArgs,
        expansionQuotes: [],
        chdirs: [],
        viaXargs: false,
        xargsReshapes: false,
        xargsBatch: null,
        resplit: false,
      });
    }
    const dirs = dirReadings(ctx);
    for (const c of forms) {
      // The rules that read text have seen the segment as typed, which is not
      // this command when its words were filled in or split out of a string.
      if (c !== typed || c.resplit)
        checkSegmentText(
          [c.word, ...c.args].map(textWord).join(" "),
          seg,
          chained && c.chdirs.length > 0 ? [null] : rmDirs,
        );
      if (c.word === "git") checkGitWords(c, ctx, text, seg.clean);
      checkPackageManager(c, text);
      checkDownloadedScripts(c, stages.slice(0, i), seg, fed);
      checkSecretPrinters(c, stdoutRoute, text);
      for (const at of dirs) {
        checkSecretReaders(c, at, text);
        checkGhWrites(c, at, text);
        checkGitHookSkips(c, at, seg, text);
        if (c.word === "git") {
          const args = expandedGitArgs(c, at, seg);
          const effective = args ? { ...c, args, expandedArgs: [], expansionQuotes: [] } : c;
          checkGitCommitPolicy(effective, at, text);
          checkInlineGitAlias(effective, at, depth, text);
          if (args) {
            checkGitWords(effective, at, text, seg.clean);
            checkGitHookSkips(effective, at, seg, text);
            checkMainPush(effective, at, stages[i - 1], seg, text);
          }
        }
        checkMainPush(c, at, stages[i - 1], seg, text);
        unwrapShellStage(
          c,
          stages[i - 1],
          seg,
          at,
          depth,
          !c.commandQuoted && !(leadQuoted && c.typed === lead),
        );
        if (forms.length === 1) trackRepo(c, at);
      }
    }
    // A checkout tracked under several directories ran in only one of them.
    if (dirs.length > 1) invalidateCheckoutBranches(ctx);
    // What a command word that is not literal text runs is not known, and an
    // alias runs its text in this shell, so neither is the directory, the
    // branch or any variable after it.
    const aliased =
      (!typed.commandQuoted &&
        (alias.has(typed.typed) || (typed.typed !== "" && alias.has(ANY_ALIAS)))) ||
      globallyAliased?.has(i) ||
      functionCalled;
    if (forms.length > 1 || aliased) {
      ctx.dir = null;
      ctx.elseDirs = [];
      ctx.chainDirs = [];
      ctx.repo.changed = true;
      ctx.opaque.all = true;
    }
    // Only a lone foreground command updates the tracked directory and variables.
    if (stages.length === 1 && seg.joiner !== "&") {
      trackState(typed, ctx, seg, conditional);
    }
    // zsh runs the last stage of a foreground pipeline in the current shell.
    if (writesLookups) {
      trackAliases(typed, ctx, 0, stage, seg.arrays);
      // Another form may define an alias (`{alias,p=...}`, `=alias p=...`).
      for (const c of forms) if (c !== typed) trackAliases(c, ctx, 0);
    }
  });
  if (stages.length > 1) invalidateCheckoutBranches(ctx);
}

function invalidateCheckoutBranches(ctx: ShellCtx): void {
  for (const top of ctx.repo.heads.keys()) ctx.repo.heads.set(top, null);
}

function boundedShellScan(cmd: string, options = SHELL_NESTING): ShellScan {
  const scan = scanShell(cmd, options);
  if (scan.nestingExceeded) block("shell nesting too deep to analyze", cmd);
  return scan;
}

function checkedShellScan(cmd: string): ShellScan {
  const scan = boundedShellScan(cmd, SHELL_TABLE_OPTIONS);
  if (scan.ambiguousForm) {
    block(
      "This command uses a shell form the hook cannot read the same way every shell does. Rewrite it without that form.",
      cmd,
    );
  }
  return scan;
}

function analyzeShell(
  cmd: string,
  depth: number,
  inherited: ShellCtx,
  scan = checkedShellScan(cmd),
  lookupWrites?: ShellCtx["lookups"],
): void {
  const globbed = zshGroupReadings(scan);
  // `repo` and `opaque` are shared by every scope of a line, so each group
  // reading starts from a copy of them taken before the line was read.
  const start = globbed.length > 0 ? forkCtx(inherited) : inherited;
  for (const reading of scan.readings ?? [scan])
    analyzeReading(cmd, reading, depth, inherited, lookupWrites);
  // Each reading has fewer `(` than the line, so the recursion ends.
  for (const text of globbed) analyzeShell(text, depth, forkCtx(start), undefined, lookupWrites);
}

function analyzeReading(
  cmd: string,
  scan: ShellScan,
  depth: number,
  inherited: ShellCtx,
  lookupWrites?: ShellCtx["lookups"],
): void {
  const base: ShellCtx = cloneCtx({
    ...inherited,
    unterminated: scan.unterminated || inherited.unterminated,
  });
  // Foreground function calls and global alias expansions share their caller's lookup tables.
  if (lookupWrites) base.lookups = lookupWrites;
  const conditional = markOpaqueVars(cmd, scan, base.opaque);
  // Each subshell scope starts from a copy of its parent's state when its
  // first command is reached, and never writes back.
  const scopes = new Map<number, ShellCtx>([[0, base]]);
  const ctxOf = (scope: number): ShellCtx => {
    let ctx = scopes.get(scope);
    if (!ctx) {
      ctx = cloneCtx(ctxOf(scan.scopeParents[scope] as number));
      scopes.set(scope, ctx);
    }
    return ctx;
  };
  const pipelines = new Map<number, ShellSegment>();
  const chained = scan.segments.length > 1;
  let plainCdPrefix = !base.unterminated;
  // Whether a command reads the output of a group that runs a download
  // (`(curl ...) | bash`). `downloads[k]` counts the segments before segment
  // `k` that run one or read one, so a group's range costs two reads.
  let downloads: number[] | null = null;
  const fedByDownload = (feed: SegmentRange | undefined): boolean => {
    if (feed === undefined) return false;
    if (downloads === null) {
      const counts = [0];
      for (const s of scan.segments) {
        const hit =
          downloadSegment(s) || (s.feed !== undefined && counts[s.feed.to] !== counts[s.feed.from]);
        counts.push((counts.at(-1) ?? 0) + +hit);
      }
      downloads = counts;
    }
    return downloads[feed.to] !== downloads[feed.from];
  };
  for (const scanned of scan.segments) {
    const first = pipelines.get(scanned.scope);
    const seg = first
      ? {
          ...scanned,
          clean: `${first.clean} | ${scanned.clean.replace(/\$\(PSUB(\d+)\)/g, (_m, index) => `$(PSUB${Number(index) + first.subs.length})`)}`,
          subs: [...first.subs, ...scanned.subs],
          heredocs: [...first.heredocs, ...scanned.heredocs],
        }
      : scanned;
    if (seg.joiner === "|") {
      plainCdPrefix = false;
      const ctx = ctxOf(scanned.scope);
      trackRepo(parseCommand(scanned.clean), ctx);
      invalidateCheckoutBranches(ctx);
      pipelines.set(seg.scope, seg);
      continue;
    }
    pipelines.delete(seg.scope);
    const ctx = ctxOf(seg.scope);
    analyzeSegment(
      seg,
      ctx,
      depth,
      chained,
      plainCdPrefix,
      fedByDownload(scanned.feed) || fedByDownload(first?.feed),
      conditional.has(scanned),
    );
    // The parser strips wrappers and quotes, which can hide a non-cd command.
    plainCdPrefix &&=
      seg.joiner !== "&" &&
      seg.subs.length === 0 &&
      !/[<>]/.test(seg.clean) &&
      /^[ \t]*(?:[A-Za-z_]\w*=(?:[^ \t\n"'\\$]|"[^"\\$]*"|'[^']*')*[ \t]+)*cd(?:[ \t]|$)/.test(
        seg.clean,
      );
    endCommand(ctx, seg.joiner);
    if (seg.joiner !== "&&") invalidateCheckoutBranches(ctx);
  }
  for (const seg of pipelines.values()) {
    const ctx = ctxOf(seg.scope);
    analyzeSegment(seg, ctx, depth, chained, false, fedByDownload(seg.feed));
    endCommand(ctx, null);
    invalidateCheckoutBranches(ctx);
  }
  if (scan.unterminated) {
    // The split is unreliable past an open quote, so check the raw pieces too,
    // with the quote characters blanked: fail toward blocking.
    for (const piece of cmd.split(/[;&|\n]+/)) {
      const text = piece.replace(/["'`]/g, " ");
      const c = parseCommand(text);
      const seg: ShellSegment = { clean: text, subs: [], heredocs: [], scope: 0, joiner: null };
      checkSecretReaders(c, base, cmd);
      checkGhWrites(c, base, cmd);
      checkGitHookSkips(c, base, seg, cmd);
      checkMainPush(c, base, undefined, seg, cmd);
    }
  }
}

function splitCommands(cmd: string): void {
  const scan = checkedShellScan(cmd);
  analyzeFullString(cmd);
  checkFlatWords(cmd);
  analyzeShell(cmd, 0, rootCtx(), scan);
}

// --- Recursion target -----------------------------------------------------
//
// Inner commands extracted from `bash -c '...'` or interpreter one-liners are
// fresh command strings with quotes intact, so the full battery is re-run on
// them (depth-bounded by MAX_DEPTH). Attribution is omitted: it has already
// matched against the outer string, which contains the inner verbatim.

function analyzeCommand(
  cmd: string,
  depth: number,
  ctx: ShellCtx = rootCtx(),
  lookupWrites?: ShellCtx["lookups"],
): ShellScan {
  const scan = checkedShellScan(cmd);
  checkFindXargs(cmd);
  unwrapAndAnalyze(cmd, depth);
  checkInterpreterOneliners(cmd, depth);
  analyzeShell(cmd, depth, ctx, scan, lookupWrites);
  return scan;
}

// Keywords in command position that a command follows (`if (true)`).
const COMMAND_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "time",
  "coproc",
  "!",
  "{",
]);
// Keywords in command position that a name or a word follows (`for ((`,
// `case x in (a|b)`).
const NAME_KEYWORDS = new Set(["for", "select", "case", "function"]);
const RESERVED_ALIAS_WORDS = new Set([
  ...COMMAND_KEYWORDS,
  ...NAME_KEYWORDS,
  "done",
  "fi",
  "esac",
  "in",
  "repeat",
  "foreach",
  "end",
  "nocorrect",
  "noglob",
  "[[",
  "]]",
  "}",
]);
const SHELL_NESTING = { maxNesting: 128 };
const SHELL_TABLE_OPTIONS = {
  ...SHELL_NESTING,
  arrayAssignment: (prefix: string): string | undefined => ALIAS_ARRAY_RE.exec(prefix)?.[1],
};
const GROUP_BODY_RE = /[ \t\n;&<>]/;

// zsh reads a `(` inside or after an argument word as a glob group:
// `git (push|x)`, `git pu(s)h` and `git pu?h(N)` run push beside a file named
// `push`, where bash sees a syntax error and the scanner a subshell. These are
// the line with each such group replaced by one text it may match, once for
// each combination: `(a|b)` as `a` and as `b`, a group that ends its word also
// as nothing (it may be a glob qualifier, which drops out), and any other group
// as its text. Empty when the line holds no such group. Past
// MAX_ADDED_READINGS combinations the rest are not read and the command asks.
// A group holding whitespace or an operator is not read (see groupSpan), and
// neither is `$(`, `<(`, `=(` or `()`. The line is read as each scan reading
// joined its line continuations (ShellScan.text). When the line holds a `<<`
// that may be a shift (ShellScan.readings), it is read with heredocs and without.
function zshGroupReadings(scan: ShellScan): string[] {
  const ambiguous = scan.readings !== undefined;
  const readingsOf = (text: string): string[] => {
    const withHeredocs = groupReadingsOf(text, true);
    // A heredoc whose delimiter line never comes may be one the hook misread.
    if (!ambiguous && !withHeredocs.unclosed) return withHeredocs.readings;
    return [...withHeredocs.readings, ...groupReadingsOf(text, false).readings];
  };
  return [...new Set((scan.readings ?? [scan]).flatMap((reading) => readingsOf(reading.text)))];
}

// The words read so far of the command a `(` sits in.
interface GroupWords {
  /** The word being read; "" between words. */
  word: string;
  count: number;
  first: string;
  last: string;
  /** Inside `[[ ]]`, where a group is a pattern, never a glob qualifier. */
  cond: boolean;
}

// For each `(` of `text`, the index of the `)` that closes it or -1, and the
// number of quote characters before each index. Only a backslash escapes a
// parenthesis here: zsh does not skip quotes when it looks for the `))` of a
// `((`, and bash does, so a `((` whose `))` spans a quote is read as subshells.
function parenMatches(text: string): { match: Int32Array; quotes: Int32Array } {
  const match = new Int32Array(text.length).fill(-1);
  const quotes = new Int32Array(text.length + 1);
  const stack: number[] = [];
  for (let j = 0; j < text.length; j++) {
    const ch = text[j];
    quotes[j + 1] = (quotes[j] as number) + (ch === "'" || ch === '"' ? 1 : 0);
    if (ch === "(") stack.push(j);
    else if (ch === ")" && stack.length > 0) match[stack.pop() as number] = j;
    else if (ch === "\\" && j + 1 < text.length) {
      quotes[j + 2] = quotes[j + 1] as number;
      j++;
    }
  }
  return { match, quotes };
}

// The readings of `cmd` (see zshGroupReadings). Comments, quoted heredoc
// bodies and the text of unquoted ones are copied as they are, and a quote
// that never closes is read as a character. A backtick is read as a command
// line of its own. `unclosed`: a heredoc ran to the end of the line.
function groupReadingsOf(
  cmd: string,
  heredocs: boolean,
): { readings: string[]; unclosed: boolean } {
  // The line in order: literal text, and the texts each group may match.
  const pieces: Array<string | string[]> = [];
  let text = "";
  let spanEnd = -1;
  // The index past the last line continuation, and the character before it.
  let joinEnd = -1;
  let joinGlued: string | undefined;
  let unclosed = false;
  let braces = 0; // open `${`: a `#` inside is text, not a comment
  const lastBrace = cmd.lastIndexOf("}"); // a `}` can still close it while `i <= lastBrace`
  let at: GroupWords = { word: "", count: 0, first: "", last: "", cond: false };
  // One entry per open `(` that is not a group: the words around a `$(`, `<(`
  // or `x=(`, which its `)` returns to, or null for a subshell.
  const open: Array<GroupWords | null> = [];
  const doubleQuotes = new Set<number>();
  const pending: Array<{ word: string; strip: boolean; expand: boolean }> = [];
  // The heredoc bodies still to read, the next one last: where its text ends,
  // where the line after its delimiter starts, and how many `(` were open when
  // it started. The shell runs a `$(...)` or a backtick in an unquoted body.
  const bodies: Array<{ end: number; next: number; depth: number; expand: boolean }> = [];
  let parens: { match: Int32Array; quotes: Int32Array } | null = null;
  let i = 0;
  const copy = (end: number): string => {
    const s = cmd.slice(i, end);
    text += s;
    i = end;
    return s;
  };
  const endWord = (): void => {
    const { word } = at;
    if (word === "") return;
    at.word = "";
    if (at.count === 0 && COMMAND_KEYWORDS.has(word)) return;
    if (at.count === 0 && word === "[[") at.cond = true;
    else if (word === "]]") at.cond = false;
    if (at.count === 0) at.first = word;
    at.count++;
    at.last = word;
  };
  const newCommand = (): void => {
    at = { word: "", count: 0, first: "", last: "", cond: false };
  };
  // The index past the `))` of the `((` at `from` when it is arithmetic, else
  // null: zsh and bash read `((` as two subshells when its first `)` that
  // closes it is not followed by the `)` of the outer one (`((true) ; x)`).
  const arithmeticEnd = (from: number): number | null => {
    parens ??= parenMatches(cmd);
    const inner = parens.match[from + 1] as number;
    if (inner < 0 || cmd[inner + 1] !== ")") return null;
    return parens.quotes[inner + 2] === parens.quotes[from] ? inner + 2 : null;
  };
  // Where the text of the heredoc body being read ends, or -1 when the reader
  // is in a command.
  const bodyEnd = (): number => {
    const body = bodies.at(-1);
    return body !== undefined && open.length === body.depth ? body.end : -1;
  };
  // Whether the `(` at `i` sits in or after an argument word.
  const argumentGroup = (): boolean => {
    if (spanEnd === i) return true;
    const glued = joinEnd === i ? joinGlued : cmd[i - 1];
    if (glued === undefined) return false;
    if (at.word !== "") {
      // `{ (` and `{(` open a subshell in a group; `x {(a|b),}` is a list.
      if (glued === "{") return !(at.count === 0 && at.word === "{") && cmd[i - 2] !== "$";
      if (glued === "}") return at.word !== "}";
      return !/[$=<>(){[!]/.test(glued);
    }
    if (glued !== " " && glued !== "\t") return false;
    if (at.count === 0) return false;
    if (at.count === 1 && NAME_KEYWORDS.has(at.first)) return false;
    // `for x in (a|b)`, `case x in (a|b)`: here `in` is a keyword.
    return !(at.count === 3 && at.last === "in" && /^(?:for|select|case)$/.test(at.first));
  };
  while (i < cmd.length) {
    const ch = cmd[i] as string;
    const textEnd = bodyEnd();
    const runs = ch === "`" || (ch === "$" && cmd[i + 1] === "(");
    const doubleQuoted = doubleQuotes.has(open.length);
    const body = textEnd >= 0 ? bodies.at(-1) : undefined;
    if (body !== undefined && (i >= textEnd || !body.expand)) {
      bodies.pop();
      copy(Math.max(i, body.next));
    } else if (body !== undefined && !runs) {
      const escaped = ch === "\\" && /[\\$`]/.test(cmd[i + 1] ?? "");
      copy(Math.min(i + (escaped ? 2 : 1), textEnd));
    } else if (doubleQuoted && ch === '"') {
      doubleQuotes.delete(open.length);
      at.word += copy(i + 1);
    } else if (doubleQuoted && !runs && ch !== "\\") {
      at.word += copy(i + 1);
    } else if (ch === "`") {
      // The first backtick no backslash escapes closes it, quotes or not.
      const limit = textEnd >= 0 ? textEnd : cmd.length;
      let j = i + 1;
      while (j < limit && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
      // The scan joins the line continuations of a backtick on its own.
      const inner =
        j < limit
          ? groupReadingsOf(boundedShellScan(decodeBacktick(cmd.slice(i + 1, j))).text, heredocs)
          : null;
      unclosed ||= inner?.unclosed ?? false;
      if (inner === null) {
        // A backtick that never closes is read as a character.
        at.word += copy(i + 1);
      } else if (inner.readings.length === 0) {
        at.word += copy(j + 1);
      } else {
        pieces.push(
          text,
          inner.readings.map((reading) => `\`${reading.replace(/[\\`$]/g, "\\$&")}\``),
        );
        text = "";
        at.word += "``";
        i = j + 1;
      }
    } else if (continuationAt(cmd, i) > 0) {
      // A line continuation the scan kept as text, in a heredoc body that the
      // pass without heredocs reads as commands: the scan of each reading
      // removes it, so the character before it is the one a `(` after it is
      // glued to.
      if (joinEnd !== i) joinGlued = cmd[i - 1];
      copy(i + continuationAt(cmd, i));
      joinEnd = i;
    } else if (ch === "\\") {
      at.word += copy(i + 2);
    } else if (ch === "'" || ch === '"' || (ch === "$" && cmd[i + 1] === "'")) {
      const quote = ch === '"' ? '"' : "'";
      let j = i + (ch === "$" ? 2 : 1);
      if (ch === "'") j = cmd.indexOf("'", j);
      else while (j < cmd.length && cmd[j] !== quote) j += cmd[j] === "\\" ? 2 : 1;
      // A quote that never closes is read as a character, so it does not hide
      // the rest of the line.
      if (ch === '"' && j < cmd.length) {
        doubleQuotes.add(open.length);
        at.word += copy(i + 1);
      } else {
        at.word += j < 0 || j >= cmd.length ? copy(i + 1) : copy(j + 1);
      }
    } else if (ch === "#" && at.word === "" && !(braces > 0 && i <= lastBrace)) {
      let j = i;
      while (j < cmd.length && cmd[j] !== "\n" && !(cmd[j] === "\r" && cmd[j + 1] === "\n")) j++;
      copy(j);
    } else if (ch === "$" && cmd[i + 1] === "(") {
      const end = cmd[i + 2] === "(" ? arithmeticEnd(i + 1) : null;
      if (end !== null) at.word += copy(end);
      else {
        open.push({ ...at, word: `${at.word}$()` });
        newCommand();
        copy(i + 2);
      }
    } else if ((ch === "<" || ch === ">") && cmd[i + 1] === "(") {
      endWord();
      open.push({ ...at, word: "<()" });
      newCommand();
      copy(i + 2);
    } else if (ch === "<" && cmd[i + 1] === "<" && cmd[i + 2] === "<") {
      endWord();
      copy(i + 3);
    } else if (ch === "<" && cmd[i + 1] === "<" && heredocs) {
      endWord();
      const strip = cmd[i + 2] === "-";
      let j = i + (strip ? 3 : 2);
      while (cmd[j] === " " || cmd[j] === "\t") j++;
      const marker = readHeredocWord(cmd, j);
      if (marker) pending.push({ word: marker.word, strip, expand: !marker.quoted });
      copy(marker ? marker.end : i + 2);
    } else if (ch === "\n" || (ch === "\r" && cmd[i + 1] === "\n")) {
      endWord();
      // A `[[ ]]` test may go on across a line break.
      const { cond } = at;
      newCommand();
      at.cond = cond;
      copy(i + (ch === "\r" ? 2 : 1));
      // Each heredoc's body starts on the line after its `<<WORD`, or after
      // the body before it. The shell finds where each ends before it runs
      // anything in it.
      let p = i;
      const found = pending.splice(0).map((doc) => {
        let closed = false;
        let end = p;
        while (p < cmd.length && !closed) {
          const { line, next } = heredocLine(cmd, p, doc.expand);
          end = p;
          p = next;
          closed = isHeredocEnd(line, doc.word, doc.strip);
        }
        unclosed ||= !closed;
        return { end: closed ? end : p, next: p, depth: open.length, expand: doc.expand };
      });
      bodies.push(...found.reverse());
    } else if (ch === " " || ch === "\t" || ch === "<" || ch === ">") {
      endWord();
      copy(i + 1);
    } else if (ch === ";" || ch === "&" || ch === "|") {
      endWord();
      // `&&` and `||` join the tests of one `[[ ]]`.
      if (!at.cond || ch === ";") newCommand();
      copy(i + 1);
    } else if (ch === ")") {
      endWord();
      // A `)` with nothing open ends a `case` pattern: a command follows.
      const outer = open.pop();
      if (outer) at = outer;
      else newCommand();
      copy(i + 1);
    } else if (ch !== "(") {
      if (ch === "{" && opensExpansion(cmd, i)) braces++;
      else if (ch === "}" && braces > 0) braces--;
      at.word += copy(i + 1);
    } else if (
      at.word === "" &&
      cmd[i + 1] === "(" &&
      (at.count === 0 || (at.count === 1 && at.first === "for")) &&
      arithmeticEnd(i) !== null
    ) {
      at.word += copy(arithmeticEnd(i) as number);
    } else {
      const group = argumentGroup() ? groupSpan(cmd, i) : null;
      const next = group === null ? "" : (cmd[group.end] ?? "");
      const last = next === "" || /[ \t\n;&|<>)]/.test(next);
      const texts = group === null ? null : groupTexts(group.tokens, last);
      if (group !== null && texts !== null) {
        // A group that ends its word may be a glob qualifier, which can run
        // its text (`(e:...:)`, `(+name)`); a pattern in `[[ ]]` is not one.
        if (group.named && last && !at.cond) pendingAsks.push(UNREAD_COMMAND_ASK);
        pieces.push(text, texts);
        text = "";
        at.word += "()";
        i = spanEnd = group.end;
        continue;
      }
      // Inside `[[ ]]` a `(` groups tests, which stay in it.
      const { cond } = at;
      open.push(at.word === "" && !cond ? null : { ...at, word: at.word && `${at.word}()` });
      newCommand();
      at.cond = cond;
      copy(i + 1);
    }
  }
  if (pieces.length === 0) return { readings: [], unclosed };
  pieces.push(text);
  let readings = [""];
  for (const piece of pieces) {
    const options = typeof piece === "string" ? [piece] : piece;
    readings = readings.flatMap((reading) => options.map((option) => reading + option));
    if (readings.length > MAX_ADDED_READINGS) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
      readings = readings.slice(0, MAX_ADDED_READINGS);
    }
  }
  return { readings, unclosed };
}

// A quoted or escaped character of a group as the readings spell it: bare
// when the shell reads it the same either way, else escaped, so it stays
// literal text and never adds a `(` the next pass would read as a group.
function literalChar(ch: string): string {
  if (/[\w./+:@%,-]/.test(ch)) return ch;
  return ch === "\n" ? "'\n'" : `\\${ch}`;
}

// The group opening at `at`: the index past its `)`, and its body as tokens,
// where an unquoted `(`, `|` or `)` is a token of its own and every other
// token is text. zsh removes quotes and backslashes inside a group before it
// matches, so `pu('s')h` is `pu(s)h`. `$NAME` is kept as `${NAME}`, which the
// rules read as the variable (`named`). Any other `$`, or a backtick, fills in
// text the hook does not read: the command asks, and the rest of the group is
// still read. Null when the group is empty, holds whitespace or an operator, or has
// a quote that never closes. A group longer than MAX_GLOB_WORD is not read
// and asks: bounding each search keeps a word of many unclosed groups linear.
function groupSpan(
  cmd: string,
  at: number,
): { end: number; tokens: string[]; named: boolean } | null {
  const tokens: string[] = [];
  let depth = 0;
  let named = false;
  const tooLong = (j: number): boolean => {
    if (j - at <= MAX_GLOB_WORD) return false;
    pendingAsks.push(UNREAD_COMMAND_ASK);
    return true;
  };
  for (let j = at; j < cmd.length; j++) {
    if (tooLong(j)) return null;
    const ch = cmd[j] as string;
    if (ch === "(" || ch === "|" || ch === ")") {
      tokens.push(ch);
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0)
        return tokens.length === 2 ? null : { end: j + 1, tokens, named };
    } else if (ch === "\\") {
      j++;
      if (j < cmd.length) tokens.push(literalChar(cmd[j] as string));
    } else if (ch === "'" || ch === '"') {
      for (j++; j < cmd.length && cmd[j] !== ch; j++) {
        if (tooLong(j)) return null;
        let c = cmd[j] as string;
        if (ch === '"' && c === "\\" && /["\\$`\n]/.test(cmd[j + 1] ?? "")) c = cmd[++j] as string;
        else if (ch === '"' && (c === "$" || c === "`")) pendingAsks.push(UNREAD_COMMAND_ASK);
        tokens.push(literalChar(c));
      }
      if (j >= cmd.length) return null;
    } else if (ch === "$" && /[A-Za-z_]/.test(cmd[j + 1] ?? "")) {
      let k = j + 1;
      while (k < cmd.length && /\w/.test(cmd[k] as string)) k++;
      tokens.push(`\${${cmd.slice(j + 1, k)}}`);
      named = true;
      j = k - 1;
    } else if (ch === "$" || ch === "`") {
      pendingAsks.push(UNREAD_COMMAND_ASK);
      tokens.push(ch);
    } else if (GROUP_BODY_RE.test(ch)) return null;
    else tokens.push(ch);
  }
  return null;
}

// The texts one group may match, nested groups included; null past
// MAX_ADDED_READINGS, which asks. `last`: the group ends its word.
function groupTexts(group: string[], last: boolean): string[] | null {
  // For each open group: the texts in front of it, and its finished alternatives.
  const open: Array<{ before: string[]; done: string[] }> = [];
  let cur = [""];
  for (let k = 0; k < group.length; k++) {
    const token = group[k] as string;
    const frame = open.at(-1);
    if (token === "(") {
      open.push({ before: cur, done: [] });
      cur = [""];
    } else if (token === "|" && frame) {
      frame.done.push(...cur);
      cur = [""];
    } else if (token === ")" && frame) {
      open.pop();
      const after = group[k + 1];
      const ends = k === group.length - 1 ? last : after === "|" || after === ")";
      const choices = [
        ...new Set([...(frame.done.length === 0 && ends ? [""] : []), ...frame.done, ...cur]),
      ];
      cur = frame.before.flatMap((head) => choices.map((choice) => head + choice));
    } else cur = cur.map((head) => head + token);
    if (cur.length > MAX_ADDED_READINGS) {
      pendingAsks.push(UNREAD_COMMAND_ASK);
      return null;
    }
  }
  return cur;
}

// --- Main ------------------------------------------------------------------

// Fast path: skip entirely if none of the high-risk verbs or secret-path
// markers appear. The markers let a reader (`cat`, `<`, `curl @file`, ...) reach
// the secret-reader rule without listing every reader here.
const FAST_PATH_VERBS_RE =
  /\b(rm|git|gh|push|find|xargs|kill|pkill|killall|fuser|bash|sh|zsh|python|python3|node|ruby|perl|curl|wget|npm|pnpm|yarn|npx|alias|hash|[gs]?aliases|functions|commands|op|env|printenv)\b/i;
// `export` and `set` alone, which list the environment.
const ENV_DUMP_RE = /\b(?:export(?:[ \t]+-p)*|set)[ \t]*(?:$|[|;&)>\n])/;
const SECRET_MARKER_RE =
  /\.(?:ssh|aws|gnupg|netrc|git-credentials|npmrc|kube)\b|\.docker\/config|hosts\.yml|\.env(?:rc|\b)|dotenvx/i;

function failClosed(err: unknown): never {
  const detail = err instanceof Error ? err.message : String(err);
  writeSync(2, `[Safety Net] internal error, failing closed: ${detail}\n`);
  process.exit(1);
}

export async function main(io: HookIO = processIO, allow?: string): Promise<void> {
  try {
    const { command } = await io.toolInput<{ command: unknown }>();
    const COMMAND = typeof command === "string" ? command : "";
    if (!COMMAND) return;
    allowedChecks = new Set(safetyNetAllow(allow));
    if (process.env.CC_SAFETY_TEST_CRASH) throw new Error("induced crash");
    // Quotes and backslashes can split a name (`".e""nv"`, `.\env`), so the
    // fast path also looks at the text with them removed.
    const plain = COMMAND.replace(/\\\n/g, "").replace(/["'\\]/g, "");
    plainRmInvocation = /^[ \t]*rm(?:[ \t]|$)/.test(COMMAND) && !/[;&|\r\n$`()<>]/.test(COMMAND);
    const interesting = (text: string): boolean =>
      FAST_PATH_VERBS_RE.test(text) || SECRET_MARKER_RE.test(text) || ENV_DUMP_RE.test(text);
    // A `$` or a backtick can build any of those words at run time (`$A$B`
    // for git), and so can a glob, a zsh glob group or a brace list (`r?`,
    // `r(m)`, `r{m,}`), so a command holding one is analyzed as well.
    if (
      !/[$`?*[{(\r\0]/.test(COMMAND) &&
      !interesting(COMMAND) &&
      !interesting(plain) &&
      !interesting(shellWords(COMMAND).join(" "))
    ) {
      return;
    }

    const { cwd } = await io.hookInput<{ cwd: unknown }>();
    baseDir = typeof cwd === "string" ? cwd : undefined;
    pendingAsks.length = 0;
    pendingForceChecks.clear();
    branchCache.clear();
    configCache.clear();
    splitCommands(COMMAND);
    for (const { reason, cmd } of pendingForceChecks.values()) block(reason, cmd);
    resolvePendingOwnerChecks();
    // Asks wait until every check has run, so any block in the command wins.
    if (pendingAsks.length > 0) {
      io.ask([...new Set(pendingAsks)].map((reason) => `[Safety Net] ${reason}`).join("\n"));
    }
  } catch (err) {
    if (err instanceof BlockDecision) {
      await logBlocked(err.command, err.reason);
      io.block(`[Safety Net] ${err.reason}`);
    }
    throw err;
  }
}

// A direct run turns any non-block error into the fail-closed exit; the dispatcher
// turns the same throw into a block decision.
if (import.meta.main) {
  const allow = process.argv[2]?.startsWith("--safety-net-allow=")
    ? process.argv[2].slice("--safety-net-allow=".length)
    : undefined;
  await main(processIO, allow).catch(failClosed);
}
