// browser-signin opens the agent's Chrome profile for a manual sign-in. Pure
// pieces only; Chrome is never launched.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  browseeHint,
  browseePath,
  chromeArgs,
  chromePath,
  main,
  parseArgs,
  profileDir,
  profileLock,
  USAGE,
  usesBrowsee,
} from "../src/scripts/browser-signin.ts";

describe("profileDir", () => {
  test("is chrome-devtools-mcp's default profile under home", () => {
    expect(profileDir("/fake/home")).toBe(
      join("/fake/home", ".cache", "chrome-devtools-mcp", "chrome-profile"),
    );
  });
});

describe("parseArgs", () => {
  test("no args or two args print usage", () => {
    expect(parseArgs([])).toEqual({ ok: false, message: USAGE });
    expect(parseArgs(["https://a.com", "https://b.com"])).toEqual({ ok: false, message: USAGE });
  });

  test("non-URL rejected as not a URL", () => {
    const r = parseArgs(["example.com"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("not a URL: example.com");
      expect(r.message).toContain(USAGE);
    }
  });

  for (const [url, protocol] of [
    ["file:///etc/passwd", "file:"],
    ["javascript:alert(1)", "javascript:"],
    ["chrome://settings", "chrome:"],
  ] as const) {
    test(`${protocol} rejected by protocol`, () => {
      const r = parseArgs([url]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain(`only http and https URLs open here, got ${protocol}`);
    });
  }

  test("http and https accepted unchanged", () => {
    expect(parseArgs(["http://localhost:3000/login"])).toEqual({
      ok: true,
      url: "http://localhost:3000/login",
    });
    expect(parseArgs(["https://search.google.com/search-console"])).toEqual({
      ok: true,
      url: "https://search.google.com/search-console",
    });
  });
});

describe("profileLock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cc-browser-signin-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const lock = (target: string) => symlinkSync(target, join(dir, "SingletonLock"));

  test("no SingletonLock is free", () => {
    expect(profileLock(dir, "darwin")).toEqual({ state: "free" });
    expect(profileLock(dir, "linux")).toEqual({ state: "free" });
  });

  test("lock held by a live pid is in use and names the pid", () => {
    lock(`${hostname()}-${process.pid}`);
    const r = profileLock(dir, "darwin");
    expect(r.state).toBe("in-use");
    if (r.state === "in-use") {
      expect(r.detail).toContain(String(process.pid));
      expect(r.pid).toBe(process.pid);
    }
  });

  test("a SingletonLock that is not a symlink is in use, not free", () => {
    writeFileSync(join(dir, "SingletonLock"), "x");
    expect(profileLock(dir, "darwin").state).toBe("in-use");
  });

  test("lock held by a dead pid is stale", () => {
    lock("some-host-424242");
    expect(profileLock(dir, "linux", () => false)).toEqual({ state: "stale", pid: 424242 });
  });

  test("isAlive receives the pid from the lock target", () => {
    lock("my-host.local-1234");
    const seen: number[] = [];
    profileLock(dir, "darwin", (pid) => {
      seen.push(pid);
      return true;
    });
    expect(seen).toEqual([1234]);
  });

  // An unparseable lock must not be treated as free: two Chromes on one profile corrupt it.
  for (const target of ["garbage", "host-abc", "host-", "host-0", "host-1.5"]) {
    test(`unreadable target ${JSON.stringify(target)} is in use`, () => {
      lock(target);
      const r = profileLock(dir, "darwin", () => false);
      expect(r.state).toBe("in-use");
      if (r.state === "in-use") expect(r.detail).toContain("unreadable SingletonLock target");
    });
  }

  test("Windows: lockfile present is in use, absent is free", () => {
    expect(profileLock(dir, "win32")).toEqual({ state: "free" });
    writeFileSync(join(dir, "lockfile"), "");
    const r = profileLock(dir, "win32");
    expect(r.state).toBe("in-use");
    if (r.state === "in-use") expect(r.detail).toContain(join(dir, "lockfile"));
  });

  test("Windows ignores a POSIX SingletonLock", () => {
    lock(`${hostname()}-${process.pid}`);
    expect(profileLock(dir, "win32")).toEqual({ state: "free" });
  });
});

describe("chromePath", () => {
  const never = () => false;
  const noWhich = () => null;

  test("CHROME_PATH wins on every platform", () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(chromePath(platform, { CHROME_PATH: "/opt/chrome" }, never, noWhich)).toBe(
        "/opt/chrome",
      );
    }
  });

  test("darwin uses the app bundle when it exists", () => {
    const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    expect(chromePath("darwin", {}, (p) => p === mac, noWhich)).toBe(mac);
    expect(chromePath("darwin", {}, never, noWhich)).toBeUndefined();
  });

  test("win32 checks ProgramFiles, ProgramFiles(x86), then LOCALAPPDATA", () => {
    const env = {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    };
    const exe = "Google\\Chrome\\Application\\chrome.exe";
    const checked: string[] = [];
    const onlyLocal = (p: string) => {
      checked.push(p);
      return p.startsWith(env.LOCALAPPDATA);
    };
    expect(chromePath("win32", env, onlyLocal, noWhich)).toBe(`${env.LOCALAPPDATA}\\${exe}`);
    expect(checked).toEqual([
      `${env.ProgramFiles}\\${exe}`,
      `${env["ProgramFiles(x86)"]}\\${exe}`,
      `${env.LOCALAPPDATA}\\${exe}`,
    ]);
    expect(chromePath("win32", env, () => true, noWhich)).toBe(`${env.ProgramFiles}\\${exe}`);
    expect(chromePath("win32", env, never, noWhich)).toBeUndefined();
    expect(chromePath("win32", {}, () => true, noWhich)).toBeUndefined();
  });

  test("linux takes the first binary found on PATH", () => {
    const found = (bin: string) => (bin === "google-chrome-stable" ? "/usr/bin/gcs" : null);
    expect(chromePath("linux", {}, never, found)).toBe("/usr/bin/gcs");
    expect(chromePath("linux", {}, never, (b) => `/usr/bin/${b}`)).toBe("/usr/bin/google-chrome");
    expect(
      chromePath("linux", {}, never, (b) => (b === "chromium" ? "/snap/chromium" : null)),
    ).toBe("/snap/chromium");
    expect(chromePath("linux", {}, never, noWhich)).toBeUndefined();
  });
});

describe("chromeArgs", () => {
  // The keychain and password-store flags must match Puppeteer's defaults, or
  // cookies saved here are unreadable by the agent's Chrome.
  test("points at the profile, matches Puppeteer's storage flags, url last", () => {
    const args = chromeArgs("/p/profile", "https://example.com/login");
    expect(args).toContain("--user-data-dir=/p/profile");
    expect(args).toContain("--use-mock-keychain");
    expect(args).toContain("--password-store=basic");
    expect(args).toContain("--disable-sync");
    expect(args).toContain("--no-first-run");
    expect(args.at(-1)).toBe("https://example.com/login");
    expect(args.filter((a) => a.startsWith("--user-data-dir="))).toHaveLength(1);
  });
});

describe("browsee fallback", () => {
  test("darwin finds browsee in /Applications, then ~/Applications", () => {
    const at =
      (...paths: string[]) =>
      (p: string) =>
        paths.includes(p);
    expect(browseePath("darwin", "/Users/u", at("/Applications/browsee.app"))).toBe(
      "/Applications/browsee.app",
    );
    // The home copy is built with the host's separator (backslashes on a Windows host).
    const homeCopy = join("/Users/u", "Applications", "browsee.app");
    expect(browseePath("darwin", "/Users/u", at(homeCopy))).toBe(homeCopy);
    expect(browseePath("darwin", "/Users/u", at())).toBeUndefined();
  });

  test("only macOS has the fallback", () => {
    for (const platform of ["linux", "win32"] as const) {
      expect(browseePath(platform, "/home/u", () => true)).toBeUndefined();
    }
  });

  test("the hint names the URL and says to sign in inside browsee", () => {
    const hint = browseeHint("https://search.google.com/search-console");
    expect(hint).toContain("https://search.google.com/search-console");
    expect(hint).toContain("inside browsee");
    expect(hint).toContain("Google Chrome not found");
  });
});

describe("usesBrowsee", () => {
  const AGENT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const at =
    (...paths: string[]) =>
    (p: string) =>
      paths.includes(p);

  test("macOS with browsee and no Chrome where the agent's server looks", () => {
    expect(usesBrowsee("darwin", "/Users/u", at("/Applications/browsee.app"))).toBe(true);
    // chrome-devtools-mcp cannot launch a Chrome in ~/Applications.
    const homeChrome = "/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    expect(usesBrowsee("darwin", "/Users/u", at("/Applications/browsee.app", homeChrome))).toBe(
      true,
    );
  });

  test("not with the agent's Chrome, without browsee, or off macOS", () => {
    expect(usesBrowsee("darwin", "/Users/u", at("/Applications/browsee.app", AGENT_CHROME))).toBe(
      false,
    );
    expect(usesBrowsee("darwin", "/Users/u", at())).toBe(false);
    expect(usesBrowsee("linux", "/home/u", () => true)).toBe(false);
  });
});

/** Hold `profile` the way this platform's Chrome does: `lockfile` on Windows,
 *  a `SingletonLock` symlink to `<hostname>-<pid>` elsewhere. */
function holdProfile(profile: string): void {
  if (process.platform === "win32") writeFileSync(join(profile, "lockfile"), "");
  else symlinkSync(`${hostname()}-${process.pid}`, join(profile, "SingletonLock"));
}

describe("main", () => {
  let dir: string;
  let errors: string[];
  const realError = console.error;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cc-signin-main-"));
    errors = [];
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
  });
  afterEach(() => {
    console.error = realError;
    rmSync(dir, { recursive: true, force: true });
  });

  // The hint must win over a held profile: a Mac without Chrome has nothing to unlock.
  test("on browsee it prints the hint before touching or checking the profile", async () => {
    const profile = join(dir, "profile");
    mkdirSync(profile);
    holdProfile(profile);
    const code = await main(["https://example.com/a"], {
      usesBrowsee: () => true,
      chromePath: () => "/never/launched",
      profile,
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("Sign in to https://example.com/a inside browsee");
    expect(errors.join("\n")).not.toContain("in use");
  });

  test("no Chrome and no browsee says so and creates no profile", async () => {
    const profile = join(dir, "profile");
    const code = await main(["https://example.com"], {
      usesBrowsee: () => false,
      chromePath: () => undefined,
      profile,
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("Google Chrome not found");
    expect(existsSync(profile)).toBe(false);
  });

  test("with Chrome, a held profile still refuses", async () => {
    const profile = join(dir, "profile");
    mkdirSync(profile);
    holdProfile(profile);
    const code = await main(["https://example.com"], {
      usesBrowsee: () => false,
      chromePath: () => "/never/launched",
      profile,
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("The browser profile is in use");
  });
});
