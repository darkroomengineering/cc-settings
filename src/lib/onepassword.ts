// Whether agents can load secrets from 1Password on this machine: the `op` CLI,
// the desktop app (which unlocks the CLI), and the CLI linked to the Darkroom
// account. SessionStart prints the result as one `1Password:` line, and setup
// uses the same checks to offer the install.
//
// No item is ever read. `op account list` prints the accounts set up on this
// device, never a secret; its output is parsed for the account URL and dropped.

import { existsSync } from "node:fs";
import { join } from "node:path";

export const DARKROOM_ACCOUNT = "darkroomengineering.1password.com";

export type OnePasswordPlatform = "macos" | "windows";

export interface OnePasswordProbe {
  platform: OnePasswordPlatform;
  cli: boolean;
  app: boolean;
  /** `op account list` names the Darkroom account. */
  linked: boolean;
}

const PROBE_TIMEOUT_MS = 1500;

const PACKAGES = {
  macos: { app: "1password", cli: "1password-cli" },
  windows: { app: "AgileBits.1Password", cli: "AgileBits.1Password.CLI" },
} as const;

export function onePasswordPlatform(
  platform: NodeJS.Platform = process.platform,
): OnePasswordPlatform | null {
  if (platform === "darwin") return "macos";
  return platform === "win32" ? "windows" : null;
}

/** One argv per command that installs the missing pieces: a single brew call
 *  takes both casks, winget takes one exact ID per call. Pure. */
export function installCommands(probe: OnePasswordProbe): string[][] {
  const names = (["app", "cli"] as const)
    .filter((piece) => !probe[piece])
    .map((piece) => PACKAGES[probe.platform][piece]);
  if (names.length === 0) return [];
  return probe.platform === "macos"
    ? [["brew", "install", "--cask", ...names]]
    : names.map((id) => ["winget", "install", "-e", "--id", id]);
}

/** What is not installed and the command line that installs it; null when nothing is missing. */
export function missingPieces(
  probe: OnePasswordProbe,
): { what: string; verb: "is" | "are"; install: string } | null {
  if (probe.app && probe.cli) return null;
  const what = !probe.app
    ? probe.cli
      ? "the 1Password app"
      : "the 1Password app and CLI"
    : "the 1Password CLI (op)";
  return {
    what,
    verb: !probe.app && !probe.cli ? "are" : "is",
    install: installCommands(probe)
      .map((argv) => argv.join(" "))
      .join("; "),
  };
}

export const LINK_STEP = "1Password app > Settings > Developer > Integrate with 1Password CLI";

/** The lines SessionStart prints for a probe. Pure. */
export function onePasswordLines(probe: OnePasswordProbe | null): string[] {
  if (probe === null) return [];
  const missing = missingPieces(probe);
  if (missing) {
    return [
      `1Password: ${missing.what} ${missing.verb} not installed. Ask the user before installing: ${missing.install}`,
    ];
  }
  if (!probe.linked) {
    return [
      `1Password: the CLI is not linked to the Darkroom account. Ask the user to turn on ${LINK_STEP}.`,
    ];
  }
  return [
    "1Password: the CLI is linked; an op call may prompt the user to unlock the 1Password app. Load secrets with the 1password skill, never into the transcript.",
  ];
}

/** Where the desktop app lives; Windows installs per user or per machine. */
export function onePasswordAppPaths(
  platform: OnePasswordPlatform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (platform === "macos") return ["/Applications/1Password.app"];
  const exe = join("1Password", "app", "8", "1Password.exe");
  return [env.LOCALAPPDATA, env.ProgramFiles]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => join(dir, exe));
}

/** Whether `op account list --format json` output names the Darkroom account. Pure. */
export function listsDarkroomAccount(json: string): boolean {
  try {
    const accounts: unknown = JSON.parse(json);
    return (
      Array.isArray(accounts) &&
      accounts.some(
        (a) =>
          typeof a === "object" &&
          a !== null &&
          String((a as { url?: unknown }).url ?? "")
            .replace(/^https?:\/\//, "")
            .replace(/\/$/, "")
            .toLowerCase() === DARKROOM_ACCOUNT,
      )
    );
  } catch {
    return false;
  }
}

/** Stdout of `bin args` when it exits 0 within the timeout; null otherwise. Never printed. */
async function stdoutOf(bin: string, args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn([bin, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 && !proc.signalCode ? out : null;
  } catch {
    return null;
  }
}

/** Gathers the probe; null off macOS and Windows. Never throws. */
export async function probeOnePassword(): Promise<OnePasswordProbe | null> {
  const platform = onePasswordPlatform();
  if (platform === null) return null;
  try {
    const op = Bun.which("op");
    const app = onePasswordAppPaths(platform).some((path) => existsSync(path));
    const accounts = op ? await stdoutOf(op, ["account", "list", "--format", "json"]) : null;
    return {
      platform,
      cli: op !== null,
      app,
      linked: accounts !== null && listsDarkroomAccount(accounts),
    };
  } catch {
    return null;
  }
}

/** The `1Password:` line for this machine. Never throws. */
export async function onePasswordAwareness(): Promise<string[]> {
  try {
    return onePasswordLines(await probeOnePassword());
  } catch {
    return [];
  }
}
