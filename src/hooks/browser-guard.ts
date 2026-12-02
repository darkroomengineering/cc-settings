#!/usr/bin/env bun
// Browser Guard: PreToolUse hook declared in the frontmatter of agents/browser.md
// (every tool it uses) and agents/tester.md (the browsee tools only; its matcher
// leaves the tester's Read, Write, Bash and Chrome tools alone), so it runs only
// inside those agents. An agent's `tools` list does not filter the tools of its
// MCP servers (inline chrome-devtools, referenced browsee); this hook is the gate.
// The tester passes `tester` as the first argument, which also asks before any
// non-local host on the browsee tools that take a url.
//
//   exit 0               → ALLOW (silent)
//   exit 0 + JSON stdout → ASK, the user approves in a permission prompt
//   exit 2 + JSON stdout → BLOCK {"decision":"block","reason":"[Browser] ..."}
//
// Fail-closed, unlike the global hooks: a false block costs one agent call,
// while a false allow can upload a file, run a storage-reading script, or write
// outside the findings directory. Unparseable input and thrown errors block.
//
// Tool and field names match chrome-devtools-mcp@1.11.0 (build/src/tools/*.js)
// and browsee 0.4.7 (the browsee-mcp helper's tools/list).

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPlainObject, processIO } from "../lib/hook-runtime.ts";

const CHROME_PREFIX = "mcp__chrome-devtools__";

export const ALLOWED_CHROME_TOOLS: ReadonlySet<string> = new Set([
  "navigate_page",
  "take_snapshot",
  "take_screenshot",
  "click",
  "fill",
  "type_text",
  "press_key",
  "evaluate_script",
  "list_pages",
  "new_page",
  "select_page",
  "close_page",
  "wait_for",
]);

const BROWSEE_PREFIX = "mcp__browsee__";

export const ALLOWED_BROWSEE_TOOLS: ReadonlySet<string> = new Set([
  "tab_open",
  "tab_focus",
  "tab_close",
  "navigate",
  "go_back",
  "go_forward",
  "snapshot",
  "read_page",
  "query_page",
  "find_element",
  "screenshot",
  "wait_for",
  "scroll",
  "click",
  "type_text",
  "press_key",
  "select_option",
  "fetch_url",
]);

/** The browsee tools whose `url` opens or fetches a page. `wait_for` also takes
 *  a `url`, but there it is a pattern to match, not an address to open. */
const BROWSEE_URL_TOOLS: ReadonlySet<string> = new Set(["navigate", "tab_open", "fetch_url"]);

/** Every allowed browsee tool except these two acts on a `tab`, which must be
 *  one this run opened. Browsee drives the user's own browser, so a tab the run
 *  did not open is one of the user's. */
const BROWSEE_TABLESS_TOOLS: ReadonlySet<string> = new Set(["tab_open", "fetch_url"]);

/** chrome-devtools-mcp@1.11.0 launches only this Chrome on macOS (Puppeteer's
 *  stable-channel path, build/src/third_party/index.js); it reads neither
 *  CHROME_PATH nor ~/Applications. browser-signin.ts's chromePath() looks wider,
 *  so it would count a Chrome the agent's server cannot start. */
export const AGENT_CHROME_MAC = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** Why the browsee tools are off for this run, or undefined when they are the fallback. */
export function browseeOffReason(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (platform !== "darwin") return "the browsee fallback is macOS only; use the Chrome tools.";
  return exists(AGENT_CHROME_MAC) ? "Chrome is installed; use the Chrome tools." : undefined;
}

// The hosts the Chrome server's --blockedUrlPattern args block in agents/browser.md.
// Browsee has no such flag, so on that path only the URL a tool is given is
// checked; a redirect or subresource to one of these is not caught.
const METADATA_HOSTS: ReadonlySet<string> = new Set([
  "metadata",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "[fd00:ec2::254]",
]);

// A source-text denylist cannot be complete, so these match whole families by
// substring and accept false blocks (a `.cookie-banner` selector) over misses.
// `[ 'a' + ` catches computed names built by concatenation (`window['local'+'Storage']`).
const STORAGE_RE = /[cC]ookie|Storage|indexedDB|\bcaches\b|\[\s*['"`][^'"`]*['"`]\s*\+/;
// Channels that can send non-GET requests or run code the regexes never see:
// XHR and window.open (`.open(`), location changes (a script-driven visit skips
// the local-host ask), beacons (always POST), sockets, form submits,
// dynamic code, scripted clicks and events (they drive the app's own writes),
// and `\u`/`\x` escapes (`document.\u0063ookie`). This is a tripwire for
// accidental use, not a sandbox: the prompt rule is the defense against an
// adversarial page.
const STATE_CHANGE_RE =
  /\blocation\s*(\.\s*href\s*)?=(?!=)|\blocation\s*\.\s*(assign|replace)\s*\(|\.open\s*\(|XMLHttpRequest|sendBeacon|WebSocket|\.submit\b|\[\s*['"`]submit|requestSubmit|\beval\b|\bFunction\b|\bimport\s*\(|\batob\b|fromCharCode|setTimeout\s*\(\s*['"`]|\.click\s*\(|dispatchEvent|\\[ux]/;
const METHOD_TOKEN_RE = /\bmethod\b/gi;
const METHOD_GET_RE = /['"`]?\bmethod\b['"`]?\s*:\s*['"`]GET['"`]/gi;

/** Every `method` in the source must be a literal `method: "GET"`; shorthand, variables and other verbs block. */
function hasNonGetMethod(source: string): boolean {
  const tokens = source.match(METHOD_TOKEN_RE)?.length ?? 0;
  const gets = source.match(METHOD_GET_RE)?.length ?? 0;
  return tokens !== gets;
}

export type Decision =
  | { kind: "allow" }
  | { kind: "ask"; reason: string }
  | { kind: "block"; reason: string };

const ALLOW: Decision = { kind: "allow" };
const ask = (reason: string): Decision => ({ kind: "ask", reason: `[Browser] ${reason}` });
const block = (reason: string): Decision => ({ kind: "block", reason: `[Browser] ${reason}` });

/** `base` is the real system temp dir. It must be temp: chrome-devtools-mcp
 *  saves files only under its client roots and `os.tmpdir()`, and Claude Code
 *  treats every Write under `~/.claude` as a sensitive file and asks first. */
export function findingsDir(base: string): string {
  return join(base, "claude-browser");
}

/** Resolve symlinks in the deepest existing ancestor, so a link planted inside
 *  the findings dir cannot point a write elsewhere. A dangling link has no real
 *  target to resolve and a write through it creates the target, so it returns
 *  undefined. */
function realTarget(path: string): string | undefined {
  let head = resolve(path);
  const tail: string[] = [];
  while (!existsSync(head)) {
    try {
      lstatSync(head);
      return undefined;
    } catch {}
    const parent = dirname(head);
    if (parent === head) break;
    tail.unshift(basename(head));
    head = parent;
  }
  return join(realpathSync(head), ...tail);
}

export function isInsideFindingsDir(path: string, base: string): boolean {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) return false;
  const target = realTarget(path);
  if (target === undefined) return false;
  const rel = relative(findingsDir(base), target);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function webUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a = -1, b = -1, c = -1] = parts;
  return (
    a === 0 ||
    a >= 224 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

// IPv4 embedded in IPv6: compatible (`::a.b.c.d`), mapped, SIIT, and NAT64
// (64:ff9b::/96), as the WHATWG serializer prints them (`::ffff:7f00:1`).
const EMBEDDED_V4_RE = /^(?:::|::ffff:|::ffff:0:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

/** The dotted IPv4 inside an embedded-IPv4 IPv6 address (no brackets), or undefined. */
function embeddedIPv4(v6: string): string | undefined {
  const embedded = EMBEDDED_V4_RE.exec(v6);
  if (!embedded) return undefined;
  const hi = Number.parseInt(embedded[1] ?? "", 16);
  const lo = Number.parseInt(embedded[2] ?? "", 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** A cloud metadata host, including its IPv4 spelled inside IPv6 (`[::ffff:a9fe:a9fe]`). */
export function isMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (METADATA_HOSTS.has(host)) return true;
  const v4 = host.startsWith("[") ? embeddedIPv4(host.slice(1, -1)) : undefined;
  return v4 !== undefined && METADATA_HOSTS.has(v4);
}

/** A host on this machine or the local network. Pass `URL.hostname`: the WHATWG
 *  parser has already normalized IPv4 spellings (`0x7f.1`, `2130706433`) to dotted
 *  decimal. A public name that resolves to a private address (DNS rebinding) is
 *  not caught, and neither is a redirect or in-page navigation. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[")) {
    const v6 = host.slice(1, -1);
    if (v6 === "::" || v6 === "::1") return true;
    // fc00::/7 unique local, fe80::/10 link-local, fec0::/10 site-local, NAT64 local-use.
    if (/^f[cd]/.test(v6) || /^fe[89a-f]/.test(v6) || v6.startsWith("64:ff9b:1:")) return true;
    const v4 = embeddedIPv4(v6);
    return v4 !== undefined && isPrivateIPv4(v4);
  }
  if (isPrivateIPv4(host)) return true;
  return (
    !host.includes(".") ||
    /\.(localhost|localdomain|local|internal|lan|test|home\.arpa)$/.test(host)
  );
}

function checkUrl(tool: string, input: Record<string, unknown>): Decision | undefined {
  if (input.url === undefined) return undefined;
  const url = typeof input.url === "string" ? webUrl(input.url) : undefined;
  if (!url) {
    return block(`${tool} accepts only http and https URLs, got ${String(input.url)}.`);
  }
  // `https://dash.example.com@localhost/` would put a trusted-looking name first in the prompt.
  if (url.username || url.password) {
    return block(`${tool} does not take URLs with a username or password, got ${url.href}.`);
  }
  // A page can tell the agent to visit a local admin URL; the user decides.
  if (isLocalHost(url.hostname)) {
    return ask(
      `${tool} wants to open ${url.href}, a local or internal address. Allow it only if you asked for this.`,
    );
  }
  return undefined;
}

function checkFilePath(tool: string, input: Record<string, unknown>, base: string) {
  if (input.filePath === undefined) return undefined;
  // The server resolves filePath against its own cwd and never expands `~`, so
  // isInsideFindingsDir accepts only absolute paths.
  if (typeof input.filePath !== "string" || !isInsideFindingsDir(input.filePath, base)) {
    return block(
      `${tool} may save output only under ${findingsDir(base)}/ as an absolute path, got ${String(input.filePath)}.`,
    );
  }
  return undefined;
}

function decideChrome(tool: string, input: Record<string, unknown>, base: string): Decision {
  if (!ALLOWED_CHROME_TOOLS.has(tool)) {
    return block(`${tool} is not allowed in the browser agent; it reads pages and nothing else.`);
  }
  const fileCheck = checkFilePath(tool, input, base);
  if (fileCheck) return fileCheck;

  if (tool === "navigate_page" || tool === "new_page") {
    if (input.initScript !== undefined) {
      return block(`${tool} initScript is not allowed; use evaluate_script after the page loads.`);
    }
    // The server accepts a "Leave site?" prompt by default, which discards what the page holds.
    if (tool === "navigate_page" && input.handleBeforeUnload !== "dismiss") {
      return block(
        `navigate_page needs handleBeforeUnload: "dismiss" so a "Leave site?" prompt is never accepted.`,
      );
    }
    const urlCheck = checkUrl(tool, input);
    if (urlCheck) return urlCheck;
  }

  if (tool === "evaluate_script") {
    const scriptOnly = "evaluate_script is for DOM reads and GET fetches only";
    if (input.sourcePath !== undefined) {
      return block(`${scriptOnly}; pass the source inline in \`function\`, not sourcePath.`);
    }
    // The server accepts page dialogs by default, which would confirm an app's own "Delete?".
    if (input.dialogAction !== "dismiss") {
      return block(
        `${scriptOnly}; set dialogAction: "dismiss" so a page dialog is never accepted.`,
      );
    }
    if (typeof input.function !== "string") {
      return block(`${scriptOnly}; \`function\` must be an inline source string.`);
    }
    if (STORAGE_RE.test(input.function)) {
      return block(`${scriptOnly}; reading cookies or browser storage is blocked.`);
    }
    if (STATE_CHANGE_RE.test(input.function) || hasNonGetMethod(input.function)) {
      return block(
        `${scriptOnly}; non-GET requests, XHR, window.open, sockets, form submits and dynamic code are blocked. Use fetch with no method or method: "GET".`,
      );
    }
  }
  return ALLOW;
}

export interface GuardContext {
  /** Why the browsee tools are off for this run; undefined when they are the fallback. */
  browseeOff: string | undefined;
  /** Whether this run opened the browsee tab. */
  ownsTab: (tab: number) => boolean;
  /** Ask before a browsee tool opens any host that is not local. Set for the tester, whose
   *  pages are code under test, never a signed-in site the user asked it to read. */
  askRemote?: boolean;
}

const CLOSED: GuardContext = {
  browseeOff: "no browsee context was given; blocking by default.",
  ownsTab: () => false,
};

function isTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decideBrowsee(tool: string, input: Record<string, unknown>, ctx: GuardContext): Decision {
  if (ctx.browseeOff) return block(`${tool}: ${ctx.browseeOff}`);
  if (!ALLOWED_BROWSEE_TOOLS.has(tool)) {
    return block(
      `${tool} is not allowed; on browsee this agent only reads pages in tabs it opened (no sign-in, scripts, batches, settings, memory, routines, network capture or extensions).`,
    );
  }
  if (!BROWSEE_TABLESS_TOOLS.has(tool)) {
    if (!isTabId(input.tab)) {
      return block(`${tool} needs the tab id tab_open returned, got ${String(input.tab)}.`);
    }
    if (!ctx.ownsTab(input.tab)) {
      return block(
        `${tool} on tab ${input.tab}: this run did not open that tab. Act only on tabs you opened with tab_open.`,
      );
    }
  }
  if (!BROWSEE_URL_TOOLS.has(tool)) return ALLOW;
  if (typeof input.url !== "string") {
    return block(`${tool} needs an http or https url, got ${String(input.url)}.`);
  }
  const url = webUrl(input.url);
  if (url && isMetadataHost(url.hostname)) {
    return block(`${tool} cannot open ${url.href}, a cloud metadata address.`);
  }
  const local = checkUrl(tool, input);
  if (local || !ctx.askRemote || !url) return local ?? ALLOW;
  return ask(
    `${tool} wants to open ${url.href}, on ${url.hostname}, which is not a local host. Allow it only if the page under test lives there.`,
  );
}

/** The guard's whole decision, pure so tests can call it without stdin. */
export function decide(
  toolName: unknown,
  toolInput: unknown,
  base: string,
  ctx: GuardContext = CLOSED,
): Decision {
  if (typeof toolName !== "string" || toolName === "") {
    return block("hook payload has no tool_name; blocking by default.");
  }
  const input = isPlainObject(toolInput) ? toolInput : {};
  if (toolName.startsWith(CHROME_PREFIX)) {
    return decideChrome(toolName.slice(CHROME_PREFIX.length), input, base);
  }
  if (toolName.startsWith(BROWSEE_PREFIX)) {
    return decideBrowsee(toolName.slice(BROWSEE_PREFIX.length), input, ctx);
  }
  if (toolName === "Write" || toolName === "Read") {
    const filePath = input.file_path;
    if (typeof filePath !== "string" || !isInsideFindingsDir(filePath, base)) {
      return block(
        `${toolName} is only for findings files under ${findingsDir(base)}/ (got ${String(filePath)}). Use a path there and name it in the report.`,
      );
    }
  }
  return ALLOW;
}

/** Create `dir` owner-only, or refuse one another user owns: on a shared Linux
 *  /tmp anyone can create it first and read or plant what lands in it. Returns a
 *  block reason, or undefined when the dir is safe. */
function secureDir(dir: string): string | undefined {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) return `${dir} is not a directory; remove it and retry.`;
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    return `${dir} belongs to another user. Set TMPDIR to a directory only you can write, then restart Claude Code.`;
  }
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return undefined;
}

export function secureFindingsDir(base: string): string | undefined {
  return secureDir(findingsDir(base));
}

/** Where each run records the browsee tabs it opened. A sibling of the findings
 *  dir, never inside it: the agent's Write reaches the findings dir and could
 *  otherwise forge a tab it does not own. */
export function tabsDir(base: string): string {
  return join(base, "claude-browser-tabs");
}

export function secureTabsDir(base: string): string | undefined {
  return secureDir(tabsDir(base));
}

/** One run of the agent: its session plus the subagent's `agent_id`, which
 *  Claude Code sends on every hook fired inside a subagent, SubagentStop included.
 *  Undefined without a session id, so every tab call blocks. */
export function runTabsDir(base: string, payload: Record<string, unknown>): string | undefined {
  const session = payload.session_id;
  if (typeof session !== "string" || session === "") return undefined;
  const agent = typeof payload.agent_id === "string" ? payload.agent_id : "";
  const key = (agent ? `${session}-${agent}` : session).replace(/[^A-Za-z0-9_-]/g, "_");
  return join(tabsDir(base), key);
}

/** One empty file per owned tab, so parallel tab_open hooks never race on a shared file. */
export function ownsTab(runDir: string | undefined, tab: number): boolean {
  return runDir !== undefined && isTabId(tab) && existsSync(join(runDir, String(tab)));
}

function responseText(response: unknown): string | undefined {
  if (typeof response === "string") return response;
  const blocks = Array.isArray(response)
    ? response
    : isPlainObject(response) && Array.isArray(response.content)
      ? response.content
      : undefined;
  if (!blocks) return undefined;
  const texts = blocks.filter((b) => isPlainObject(b) && b.type === "text");
  const only = texts.length === 1 ? texts[0] : undefined;
  return isPlainObject(only) && typeof only.text === "string" ? only.text : undefined;
}

/** The tab id in a tab_open result. Browsee returns the text `{"tab":25}`; an MCP
 *  tool_response arrives as that string or as `[{type:"text",text}]` blocks.
 *  Anything else records nothing, so the tab stays unusable. */
export function openedTab(response: unknown): number | undefined {
  const text = responseText(response);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) && isTabId(parsed.tab) ? parsed.tab : undefined;
  } catch {
    return undefined;
  }
}

/** PostToolUse: own the tab tab_open returned, and give up a tab tab_close closed.
 *  PostToolUse fires only after a call succeeds, so a failed close keeps ownership. */
export function recordTab(
  toolName: unknown,
  toolInput: unknown,
  toolResponse: unknown,
  runDir: string,
): void {
  if (toolName === `${BROWSEE_PREFIX}tab_open`) {
    const tab = openedTab(toolResponse);
    if (tab === undefined) return;
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(runDir, String(tab)), "");
  } else if (toolName === `${BROWSEE_PREFIX}tab_close`) {
    const tab = isPlainObject(toolInput) ? toolInput.tab : undefined;
    if (isTabId(tab)) rmSync(join(runDir, String(tab)), { force: true });
  }
}

export async function main(): Promise<void> {
  const payload = await processIO.hookInput<Record<string, unknown>>();
  const base = realpathSync(tmpdir());
  const unsafe = secureFindingsDir(base) ?? secureTabsDir(base);
  if (unsafe) processIO.block(`[Browser] ${unsafe}`);
  const runDir = runTabsDir(base, payload);
  if (payload.hook_event_name === "PostToolUse") {
    if (runDir) recordTab(payload.tool_name, payload.tool_input, payload.tool_response, runDir);
    return;
  }
  const decision = decide(payload.tool_name, payload.tool_input, base, {
    browseeOff: browseeOffReason(),
    ownsTab: (tab) => ownsTab(runDir, tab),
    askRemote: process.argv[2] === "tester",
  });
  if (decision.kind === "block") processIO.block(decision.reason);
  if (decision.kind === "ask") processIO.ask(decision.reason);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    processIO.block(`[Browser] guard error, blocking by default: ${String(error)}`);
  }
}
