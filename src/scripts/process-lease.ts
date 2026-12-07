#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withStateLock } from "../lib/hook-runtime.ts";

const TTL_MS = 15 * 60_000;
const GRACE_MS = 60_000;
const MAX_DURATION_MS = 7 * 24 * 60 * 60_000;
const SOCKET_LIMIT = 103;
const LOG_LIMIT = 1024 * 1024;
const ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
const OWNER = /^[a-z\d][a-z\d_.:@/-]{0,127}$/i;
const USAGE = `Usage: process-lease start <owner> [--id <uuid>] [--ttl-ms <ms>] [--grace-ms <ms>] [--apply] -- <command> [args...]
       process-lease claim <id> <owner> [--ttl-ms <ms>]
       process-lease release <id> <owner>
       process-lease status <id>
       process-lease keep <id>
       process-lease unkeep <id>
       process-lease stop <id>
       process-lease list

Manage foreground commands in the background on macOS and Linux. Start prints
JSON with the lease ID and its private log path. Pass a UUID with --id to
retry an interrupted start, or use the ID printed to stderr before commit.
Retrying a committed ID returns its original start result. An indeterminate ID
may have executed and cannot be retried. Use distinct owners for work that
shares a command. Claims last 15 minutes and can be renewed with claim.
After the last claim is gone, the default grace period is 60 seconds. Once
eligible, stop sends TERM to the managed process group. --apply does this
automatically. Commands and descendants stay managed while in the original
process group. TERM is sent once, and a process that ignores it can stay running.`;

type Control =
  | { action: "status" | "keep" | "unkeep" | "stop" }
  | { action: "claim"; owner: string; ttlMs: number }
  | { action: "release"; owner: string };

type Lifecycle =
  | { kind: "held" }
  | { kind: "grace"; until: number }
  | { kind: "eligible" }
  | { kind: "stopping" };

type Launch =
  | { kind: "starting"; id: string }
  | { kind: "prepared"; id: string; status: Status }
  | { kind: "committed"; id: string; status: Status }
  | { kind: "abandoned"; id: string };

type LaunchEvent =
  | { kind: "prepared"; status: Status }
  | { kind: "committed" }
  | { kind: "abandoned" };

function transitionLaunch(state: Launch, event: LaunchEvent): Launch {
  if (event.kind === "prepared" && state.kind === "starting" && event.status.id === state.id) {
    return { ...state, kind: "prepared", status: event.status };
  }
  if (event.kind === "committed" && state.kind === "prepared") {
    return { ...state, kind: "committed" };
  }
  if (event.kind === "abandoned" && state.kind !== "committed") {
    return { kind: "abandoned", id: state.id };
  }
  return state;
}

type StartupReply =
  | { kind: "prepared"; status: Status }
  | { kind: "committed" }
  | { kind: "error"; error: string };

type Group = "command" | "descendants" | "unverified";

interface Start {
  id?: string;
  owner: string;
  ttlMs: number;
  graceMs: number;
  apply: boolean;
  command: string;
  args: string[];
}

interface Status {
  id: string;
  cwd: string;
  claims: { owner: string; expiresAt: number }[];
  kept: boolean;
  eligible: boolean;
  stopping: boolean;
  group: Group;
  apply: boolean;
  logPath: string;
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function ownerName(value: unknown): string {
  if (typeof value !== "string" || !OWNER.test(value)) throw new Error("Invalid lease owner");
  return value;
}

function milliseconds(value: unknown, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > MAX_DURATION_MS
  ) {
    throw new Error(`Duration must be an integer from ${minimum} to ${MAX_DURATION_MS} ms`);
  }
  return value;
}

function durationArg(value: string | undefined, minimum: number): number {
  return milliseconds(value && /^\d+$/.test(value) ? Number(value) : undefined, minimum);
}

function registry(): string {
  const uid = process.getuid?.();
  if ((process.platform !== "darwin" && process.platform !== "linux") || uid === undefined) {
    throw new Error("Process leases require macOS or Linux");
  }
  const configured = process.env.CC_PROCESS_LEASE_DIR ?? `/tmp/cc-process-leases-${uid}`;
  const directory = resolve(configured);
  const temp = realpathSync("/tmp");
  const parent = dirname(directory);
  if (configured !== directory || (parent !== "/tmp" && parent !== temp)) {
    throw new Error("Lease directory must be a normalized direct child of /tmp");
  }
  const tempStat = lstatSync(temp);
  if (tempStat.uid !== 0 || ((tempStat.mode & 0o022) !== 0 && (tempStat.mode & 0o1000) === 0)) {
    throw new Error("Unsafe /tmp directory for process leases");
  }
  if (Buffer.byteLength(join(directory, `${"x".repeat(36)}.sock`)) > SOCKET_LIMIT) {
    throw new Error("Lease directory path is too long for a Unix socket");
  }
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
    throw new Error("Lease directory must be owned by the current user and have mode 0700");
  }
  return directory;
}

function socketFile(directory: string, id: string | undefined): string {
  if (!id || !ID.test(id)) throw new Error("Invalid lease ID");
  return join(directory, `${id}.sock`);
}

function logFile(directory: string, id: string): string {
  return join(directory, `${id}.log`);
}

function intentFile(directory: string, id: string): string {
  return join(directory, `${id}.intent`);
}

function artifact(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function reclaimStartupFiles(endpoint: string, logPath: string): Promise<void> {
  const uid = process.getuid?.();
  const socket = artifact(endpoint);
  if (socket) {
    const mode = socket.mode & 0o7777;
    if (!socket.isSocket() || socket.uid !== uid || (mode !== 0o600 && mode !== 0o700)) {
      throw new Error("Invalid lease control socket");
    }
    // A supervisor from another version may still own this socket.
    const connection = createConnection(endpoint);
    try {
      await once(connection, "connect", { signal: AbortSignal.timeout(1000) });
      throw new Error("Lease control socket is still active");
    } catch (error) {
      if (hasCode(error, "ECONNREFUSED")) unlinkSync(endpoint);
      else if (!hasCode(error, "ENOENT")) throw error;
    } finally {
      connection.destroy();
    }
  }
  const log = artifact(logPath);
  if (log) {
    if (!log.isFile() || log.uid !== uid || (log.mode & 0o7777) !== 0o600 || log.nlink !== 1) {
      throw new Error("Invalid lease log");
    }
    unlinkSync(logPath);
  }
}

function startOptions(argv: string[]): Start {
  const divider = argv.indexOf("--");
  const command = argv[divider + 1];
  if (divider < 1 || !command) throw new Error("Expected an owner and -- followed by a command");
  const owner = ownerName(argv[0]);
  let id: string | undefined;
  let ttlMs = TTL_MS;
  let graceMs = GRACE_MS;
  let apply = false;
  const flags = argv.slice(1, divider);
  for (let index = 0; index < flags.length; index++) {
    switch (flags[index]) {
      case "--id": {
        const value = flags[++index];
        if (!value || !ID.test(value)) throw new Error("Invalid lease ID");
        id = value;
        break;
      }
      case "--ttl-ms":
        ttlMs = durationArg(flags[++index], 1);
        break;
      case "--grace-ms":
        graceMs = durationArg(flags[++index], 0);
        break;
      case "--apply":
        apply = true;
        break;
      default:
        throw new Error(`Unexpected start option ${flags[index]}`);
    }
  }
  return { id, owner, ttlMs, graceMs, apply, command, args: argv.slice(divider + 2) };
}

function parseControl(value: unknown): Control {
  if (typeof value !== "object" || value === null || !("action" in value)) {
    throw new Error("Invalid lease request");
  }
  switch (value.action) {
    case "status":
    case "keep":
    case "unkeep":
    case "stop":
      return { action: value.action };
    case "claim":
      return {
        action: value.action,
        owner: ownerName("owner" in value ? value.owner : undefined),
        ttlMs: milliseconds("ttlMs" in value ? value.ttlMs : undefined, 1),
      };
    case "release":
      return { action: value.action, owner: ownerName("owner" in value ? value.owner : undefined) };
    default:
      throw new Error("Unknown lease action");
  }
}

async function readJson(message: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const data of message) {
    const chunk = Buffer.from(data);
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Lease message exceeded its size limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readControl(req: IncomingMessage): Promise<Control> {
  if (req.method !== "POST" || req.url !== "/") throw new Error("Invalid lease request path");
  return parseControl(await readJson(req, 1024));
}

function writeReply(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

function removeOwnFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) console.error(errMessage(error));
  }
}

function disconnect(): void {
  if (process.connected) process.disconnect?.();
}

async function observeOwnGroup(): Promise<"empty" | "descendants" | "unverified"> {
  try {
    const observer = Bun.spawn(["/bin/ps", "-A", "-o", "pid=,pgid=,stat="], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 1000,
    });
    const [output, exitCode] = await Promise.all([
      new Response(observer.stdout).text(),
      observer.exited,
    ]);
    if (exitCode !== 0) return "unverified";
    const self = String(process.pid);
    const observerPid = String(observer.pid);
    const members = output
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([, group, status]) => group === self && status && !status.startsWith("Z"));
    if (!members.some(([pid]) => pid === self)) return "unverified";
    return members.some(([pid]) => pid !== self && pid !== observerPid) ? "descendants" : "empty";
  } catch {
    return "unverified";
  }
}

async function supervise(directory: string, id: string, argv: string[]): Promise<void> {
  if (!process.send) throw new Error("Start process leases through the start command");
  // The detached supervisor is the living process group leader. No saved PID
  // or socket request can select a group for a signal.
  process.kill(-process.pid, 0);
  const endpoint = socketFile(directory, id);
  const logPath = logFile(directory, id);
  try {
    await withStateLock(
      id,
      async () => {
        if (launchReceipt(directory, id) !== undefined) throw new Error("Lease already started");
        if (artifact(intentFile(directory, id))) {
          throw new Error(`Lease ${id} launch is indeterminate. The command may have run.`);
        }
        if (!process.connected) return;
        await reclaimStartupFiles(endpoint, logPath);
        if (!process.connected) return;
        const logFd = openSync(logPath, "wx", 0o600);
        try {
          await runSupervisor(directory, id, argv, logFd);
        } finally {
          closeSync(logFd);
          removeOwnFile(logPath);
        }
      },
      directory,
      0,
    );
  } catch (error) {
    if (hasCode(error, "SQLITE_BUSY")) {
      throw new Error(`Lease ${id} is still starting. Retry with --id ${id}.`);
    }
    throw error;
  }
}

async function runSupervisor(
  directory: string,
  id: string,
  argv: string[],
  logFd: number,
): Promise<void> {
  const endpoint = socketFile(directory, id);
  const logPath = logFile(directory, id);
  const { owner, ttlMs, graceMs, apply, command, args } = startOptions(argv);
  const cwd = process.cwd();
  const intent = intentFile(directory, id);
  const claims = new Map<string, number>();
  let kept = false;
  let state: Lifecycle = { kind: "held" };
  let launch: Launch = { kind: "starting", id };
  let group: Group = "command";
  let timer: ReturnType<typeof setTimeout> | undefined;

  function snapshot(): Status {
    const now = performance.now();
    const wall = Date.now();
    return {
      id,
      cwd,
      claims: [...claims].map(([owner, until]) => ({
        owner,
        expiresAt: wall + Math.ceil(until - now),
      })),
      kept,
      eligible: state.kind === "eligible",
      stopping: state.kind === "stopping",
      group,
      apply,
      logPath,
    };
  }

  function stop(): void {
    state = { kind: "stopping" };
    process.kill(-process.pid, "SIGTERM");
  }

  function abandon(): void {
    if (launch.kind === "committed" || launch.kind === "abandoned") return;
    launch = transitionLaunch(launch, { kind: "abandoned" });
    stop();
    disconnect();
  }

  function commandExited(): void {
    if (launch.kind === "committed" || launch.kind === "abandoned") return;
    launch = transitionLaunch(launch, { kind: "abandoned" });
    stop();
    if (process.connected) {
      process.send?.({ kind: "error", error: "Command exited during lease startup" }, disconnect);
    }
  }

  function reconcile(): void {
    clearTimeout(timer);
    if (state.kind === "stopping") return;
    const now = performance.now();
    let next = Number.POSITIVE_INFINITY;
    for (const [owner, until] of claims) {
      if (until <= now) claims.delete(owner);
      else next = Math.min(next, until);
    }
    if (kept || claims.size > 0) {
      state = { kind: "held" };
    } else {
      if (state.kind === "held") state = { kind: "grace", until: now + graceMs };
      if (state.kind === "grace") {
        next = state.until;
        if (now >= state.until) state = { kind: "eligible" };
      }
      if (state.kind === "eligible" && apply) {
        stop();
        return;
      }
    }
    if (next > now && Number.isFinite(next)) timer = setTimeout(reconcile, Math.ceil(next - now));
  }

  function handle(control: Control): Status {
    if (
      launch.kind !== "committed" &&
      (launch.kind !== "abandoned" || control.action !== "status")
    ) {
      throw new Error("Lease startup is in progress");
    }
    if (state.kind === "stopping") {
      if (control.action === "status" || control.action === "stop") return snapshot();
      throw new Error("The lease is stopping");
    }
    switch (control.action) {
      case "claim":
        claims.set(control.owner, performance.now() + control.ttlMs);
        break;
      case "release":
        claims.delete(control.owner);
        break;
      case "keep":
        kept = true;
        break;
      case "unkeep":
        kept = false;
        break;
      case "stop":
        reconcile();
        if (state.kind !== "eligible")
          throw new Error("Lease is held or still in its grace period");
        stop();
        return snapshot();
    }
    reconcile();
    return snapshot();
  }

  const server = createServer({ requestTimeout: 3000, headersTimeout: 3000 }, (req, res) => {
    readControl(req)
      .then((control) => writeReply(res, 200, handle(control)))
      .catch((error: unknown) => writeReply(res, 400, { error: errMessage(error) }));
  });
  server.setTimeout(3000, (socket) => socket.destroy());
  process.on("SIGTERM", () => {});
  const startupTimer = setTimeout(abandon, 5000);
  process.once("disconnect", abandon);
  process.on("message", (message: unknown) => {
    if (message !== "commit" || launch.kind !== "prepared") return;
    try {
      recordLaunch(directory, launch.status);
    } catch (error) {
      launch = transitionLaunch(launch, { kind: "abandoned" });
      stop();
      if (process.connected) {
        process.send?.({ kind: "error", error: errMessage(error) }, disconnect);
      }
      return;
    }
    removeOwnFile(intent);
    launch = transitionLaunch(launch, { kind: "committed" });
    clearTimeout(startupTimer);
    if (process.connected) process.send?.({ kind: "committed" }, disconnect);
    reconcile();
  });
  try {
    const previousUmask = process.umask(0o077);
    try {
      server.listen(endpoint);
      await once(server, "listening");
      chmodSync(endpoint, 0o600);
    } finally {
      process.umask(previousUmask);
    }
    if (!process.connected || launch.kind !== "starting") return;
    claims.set(owner, performance.now() + ttlMs);
    let remaining = LOG_LIMIT;
    function log(data: Buffer): void {
      if (remaining <= 0) return;
      const chunk = data.subarray(0, remaining);
      remaining -= chunk.byteLength;
      writeFileSync(logFd, chunk);
      if (remaining === 0) writeFileSync(logFd, "\nProcess lease log reached its 1 MiB limit.\n");
    }
    writeFileSync(intent, "", { flag: "wx", mode: 0o600 });
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", log);
    child.stderr.on("data", log);
    const closed = once(child, "close");
    child.once("spawn", () => {
      const status = snapshot();
      launch = transitionLaunch(launch, { kind: "prepared", status });
      if (launch.kind !== "prepared") return;
      if (!process.connected) abandon();
      else {
        process.send?.({ kind: "prepared", status }, (error) => {
          if (error) abandon();
        });
      }
    });
    try {
      await closed;
    } catch (error) {
      if (child.pid === undefined) removeOwnFile(intent);
      throw error;
    }
    commandExited();
    group = "unverified";
    // The child may be a shell whose background descendants redirected the
    // inherited pipes. Keep their claims and control socket until they exit.
    for (;;) {
      const observation = await observeOwnGroup();
      if (observation === "empty") break;
      group = observation;
      await Bun.sleep(observation === "unverified" ? 5000 : 1000);
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(startupTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function recordLaunch(directory: string, status: Status): void {
  const receipt = join(directory, `${status.id}.started.json`);
  const tmp = `${receipt}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(status), { flag: "wx", mode: 0o600 });
    linkSync(tmp, receipt);
  } finally {
    removeOwnFile(tmp);
  }
}

function launchReceipt(directory: string, id: string): string | undefined {
  try {
    return readFileSync(join(directory, `${id}.started.json`), "utf8");
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function start(directory: string, argv: string[]): Promise<unknown> {
  const options = startOptions(argv);
  const id = options.id ?? randomUUID();
  const prior = launchReceipt(directory, id);
  if (prior !== undefined) return JSON.parse(prior);

  const logPath = logFile(directory, id);
  const diagnostic = `Process lease ID: ${id}\n`;
  if (!options.id) writeSync(2, diagnostic);
  try {
    const worker = spawn(
      process.execPath,
      ["--no-env-file", fileURLToPath(import.meta.url), "_supervise", id, ...argv],
      {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    worker.unref();
    return await new Promise<Status>((resolve, reject) => {
      let launch: Launch = { kind: "starting", id };
      function fail(error: unknown): void {
        clearTimeout(timer);
        launch = transitionLaunch(launch, { kind: "abandoned" });
        if (worker.connected) worker.disconnect();
        reject(error);
      }
      const timer = setTimeout(() => {
        fail(new Error(`Supervisor did not start. See ${logPath}`));
      }, 5000);
      worker.on("message", (value: StartupReply) => {
        if (value.kind === "prepared") {
          launch = transitionLaunch(launch, { kind: "prepared", status: value.status });
          if (launch.kind !== "prepared") return;
          if (options.id) {
            try {
              writeSync(2, diagnostic);
            } catch {
              // The caller already has the recovery ID.
            }
          }
          try {
            worker.send("commit", (error) => {
              if (error) fail(error);
            });
          } catch (error) {
            fail(error);
          }
          return;
        }
        clearTimeout(timer);
        if (value.kind === "committed") {
          launch = transitionLaunch(launch, value);
          if (launch.kind === "committed") {
            resolve(launch.status);
            return;
          }
        }
        fail(new Error(value.kind === "error" ? value.error : "Unexpected startup response"));
      });
      worker.once("error", fail);
      worker.once("disconnect", () => {
        if (launch.kind !== "committed") {
          fail(new Error(`Supervisor exited before reporting readiness. See ${logPath}`));
        }
      });
    });
  } catch (error) {
    const committed = launchReceipt(directory, id);
    if (committed !== undefined) return JSON.parse(committed);
    throw error;
  }
}

function send(directory: string, id: string | undefined, control: Control): Promise<unknown> {
  const socketPath = socketFile(directory, id);
  const stat = lstatSync(socketPath);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
    throw new Error("Invalid lease control socket");
  }
  const body = JSON.stringify(control);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/",
        headers: { "Content-Length": Buffer.byteLength(body) },
        agent: false,
        signal: AbortSignal.timeout(3000),
      },
      async (res) => {
        try {
          const value = await readJson(res, 1_000_000);
          if (res.statusCode !== 200) {
            throw new Error(
              typeof value === "object" && value !== null && "error" in value
                ? String(value.error)
                : `Lease request failed (${res.statusCode})`,
            );
          }
          resolve(value);
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function list(directory: string): Promise<unknown[]> {
  const ids = readdirSync(directory)
    .filter((name) => name.endsWith(".sock") && ID.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5));
  return Promise.all(
    ids.map(async (id) => {
      try {
        return await send(directory, id, { action: "status" });
      } catch {
        return { id, unavailable: true };
      }
    }),
  );
}

async function main([action, ...args]: string[]): Promise<void> {
  if (!action || action === "--help" || action === "-h") {
    console.log(USAGE);
    return;
  }
  const directory = registry();
  const [id, owner, flag, amount] = args;
  let result: unknown;
  switch (action) {
    case "start":
      result = await start(directory, args);
      break;
    case "_supervise":
      if (!id) throw new Error("Missing supervisor lease ID");
      await supervise(directory, id, args.slice(1));
      return;
    case "list":
      if (args.length !== 0) throw new Error("list takes no arguments");
      result = await list(directory);
      break;
    case "status":
    case "keep":
    case "unkeep":
    case "stop":
      if (args.length !== 1) throw new Error(`${action} requires a lease ID`);
      result = await send(directory, id, { action });
      break;
    case "claim":
      if (args.length !== 2 && (args.length !== 4 || flag !== "--ttl-ms")) {
        throw new Error("claim requires a lease ID and owner, with optional --ttl-ms");
      }
      result = await send(directory, id, {
        action,
        owner: ownerName(owner),
        ttlMs: amount === undefined ? TTL_MS : durationArg(amount, 1),
      });
      break;
    case "release":
      if (args.length !== 2) throw new Error("release requires a lease ID and owner");
      result = await send(directory, id, { action, owner: ownerName(owner) });
      break;
    default:
      throw new Error(`Unknown process-lease command ${action}`);
  }
  console.log(JSON.stringify(result));
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const message = errMessage(error);
    if (process.connected) process.send?.({ kind: "error", error: message }, disconnect);
    console.error(message);
    process.exitCode = 1;
  }
}
