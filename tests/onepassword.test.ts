import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  askOnePasswordUpfront,
  type OnePasswordSetup,
  onePasswordPreflight,
} from "../src/lib/cli-preflight.ts";
import {
  installCommands,
  listsDarkroomAccount,
  type OnePasswordProbe,
  onePasswordAppPaths,
  onePasswordLines,
  onePasswordPlatform,
} from "../src/lib/onepassword.ts";

const ready: OnePasswordProbe = { platform: "macos", cli: true, app: true, linked: true };
const lines = (over: Partial<OnePasswordProbe>) => onePasswordLines({ ...ready, ...over });

describe("onePasswordLines", () => {
  test("prints nothing off macOS and Windows", () => {
    expect(onePasswordLines(null)).toEqual([]);
  });

  test("linked: one line that warns about the unlock prompt", () => {
    const out = lines({});
    expect(out).toHaveLength(1);
    expect(out[0]).toStartWith("1Password: the CLI is linked");
    expect(out[0]).toContain("unlock the 1Password app");
  });

  test("nothing installed on macOS names both and the brew command", () => {
    expect(lines({ cli: false, app: false, linked: false })).toEqual([
      "1Password: the 1Password app and CLI are not installed. Ask the user before installing: brew install --cask 1password 1password-cli",
    ]);
  });

  test("nothing installed on Windows names one exact winget call per package", () => {
    expect(lines({ platform: "windows", cli: false, app: false, linked: false })[0]).toEndWith(
      "winget install -e --id AgileBits.1Password; winget install -e --id AgileBits.1Password.CLI",
    );
  });

  test("one missing piece names only that piece", () => {
    expect(lines({ cli: false, linked: false })[0]).toBe(
      "1Password: the 1Password CLI (op) is not installed. Ask the user before installing: brew install --cask 1password-cli",
    );
    expect(lines({ platform: "windows", app: false })[0]).toBe(
      "1Password: the 1Password app is not installed. Ask the user before installing: winget install -e --id AgileBits.1Password",
    );
  });

  test("installed but not linked points at the app setting", () => {
    expect(lines({ linked: false })).toEqual([
      "1Password: the CLI is not linked to the Darkroom account. Ask the user to turn on 1Password app > Settings > Developer > Integrate with 1Password CLI.",
    ]);
  });
});

describe("installCommands", () => {
  test("brew takes both casks in one call; winget one exact ID per call", () => {
    expect(installCommands({ ...ready, cli: false, app: false })).toEqual([
      ["brew", "install", "--cask", "1password", "1password-cli"],
    ]);
    expect(installCommands({ ...ready, platform: "windows", cli: false })).toEqual([
      ["winget", "install", "-e", "--id", "AgileBits.1Password.CLI"],
    ]);
    expect(installCommands(ready)).toEqual([]);
  });
});

describe("listsDarkroomAccount", () => {
  test("matches the Darkroom sign-in address in any spelling op prints", () => {
    expect(listsDarkroomAccount('[{"url":"darkroomengineering.1password.com"}]')).toBe(true);
    expect(listsDarkroomAccount('[{"url":"https://DarkroomEngineering.1password.com/"}]')).toBe(
      true,
    );
  });

  test("other accounts, empty lists and bad output do not count", () => {
    expect(listsDarkroomAccount('[{"url":"my.1password.com"}]')).toBe(false);
    expect(listsDarkroomAccount('[{"url":"evil-darkroomengineering.1password.com"}]')).toBe(false);
    expect(listsDarkroomAccount("[]")).toBe(false);
    expect(listsDarkroomAccount("")).toBe(false);
    expect(listsDarkroomAccount('{"url":"darkroomengineering.1password.com"}')).toBe(false);
  });
});

describe("onePasswordAppPaths", () => {
  test("macOS checks /Applications", () => {
    expect(onePasswordAppPaths("macos")).toEqual(["/Applications/1Password.app"]);
  });

  test("Windows checks the per-user and per-machine installs", () => {
    const exe = join("1Password", "app", "8", "1Password.exe");
    expect(onePasswordAppPaths("windows", { LOCALAPPDATA: "L", ProgramFiles: "P" })).toEqual([
      join("L", exe),
      join("P", exe),
    ]);
    expect(onePasswordAppPaths("windows", {})).toEqual([]);
  });
});

test("onePasswordPlatform covers macOS and Windows only", () => {
  expect(onePasswordPlatform("darwin")).toBe("macos");
  expect(onePasswordPlatform("win32")).toBe("windows");
  expect(onePasswordPlatform("linux")).toBeNull();
});

describe("1Password setup preflight", () => {
  const nothing: OnePasswordProbe = { platform: "macos", cli: false, app: false, linked: false };
  let logged: string[] = [];
  let logSpy: ReturnType<typeof spyOn>;
  const savedSkip = process.env.CC_SKIP_DEPS;

  beforeEach(() => {
    logged = [];
    logSpy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logged.push(parts.join(" "));
    });
    delete process.env.CC_SKIP_DEPS;
  });
  afterEach(() => {
    logSpy.mockRestore();
    if (savedSkip === undefined) delete process.env.CC_SKIP_DEPS;
    else process.env.CC_SKIP_DEPS = savedSkip;
  });

  function fakeSetup(probe: OnePasswordProbe | null, over: Partial<OnePasswordSetup> = {}) {
    const asked: string[] = [];
    const ran: string[][] = [];
    const setup: OnePasswordSetup = {
      probe: async () => probe,
      interactive: () => true,
      ask: async (question) => {
        asked.push(question);
        return true;
      },
      installer: () => true,
      run: async (argv) => {
        ran.push(argv);
        return 0;
      },
      ...over,
    };
    return { setup, asked, ran };
  }

  test("interactive: asks once and names the command", async () => {
    const { setup, asked } = fakeSetup(nothing);
    expect(await askOnePasswordUpfront("full", setup)).toBe(true);
    expect(asked).toEqual([
      "Install the 1Password app and CLI so agents can load secrets without seeing them (brew install --cask 1password 1password-cli)?",
    ]);
  });

  test("non-interactive (nightly auto-update) never asks and never installs; it warns", async () => {
    const { setup, asked, ran } = fakeSetup(nothing, { interactive: () => false });
    const answer = await askOnePasswordUpfront("full", setup);
    expect(answer).toBeUndefined();
    await onePasswordPreflight("full", answer, setup);
    expect(asked).toEqual([]);
    expect(ran).toEqual([]);
    expect(logged.join("\n")).toContain("the 1Password app and CLI are not installed");
    expect(logged.join("\n")).toContain("brew install --cask 1password 1password-cli");
  });

  test("a yes installs each missing piece with the terminal's package manager", async () => {
    const { setup, ran } = fakeSetup({ ...nothing, platform: "windows" });
    await onePasswordPreflight("full", true, setup);
    expect(ran).toEqual([
      ["winget", "install", "-e", "--id", "AgileBits.1Password"],
      ["winget", "install", "-e", "--id", "AgileBits.1Password.CLI"],
    ]);
    expect(logged.join("\n")).toContain("Integrate with 1Password CLI");
  });

  test("a no warns with the command instead of installing", async () => {
    const { setup, ran } = fakeSetup({ ...nothing, app: true });
    await onePasswordPreflight("full", false, setup);
    expect(ran).toEqual([]);
    expect(logged.join("\n")).toContain("brew install --cask 1password-cli");
  });

  test("a failed install warns with the retry command and does not throw", async () => {
    const { setup } = fakeSetup(nothing, { run: async () => 1 });
    await onePasswordPreflight("full", true, setup);
    expect(logged.join("\n")).toContain(
      "1Password install failed (exit 1); run `brew install --cask 1password 1password-cli` to retry",
    );
  });

  test("no question without brew/winget, when installed, off-platform, or on the light profile", async () => {
    const ready: OnePasswordProbe = { ...nothing, cli: true, app: true, linked: true };
    for (const [profile, probe, over] of [
      ["full", nothing, { installer: () => false }],
      ["full", ready, {}],
      ["full", null, {}],
      ["light", nothing, {}],
    ] as const) {
      const { setup, asked } = fakeSetup(probe, over);
      expect(await askOnePasswordUpfront(profile, setup)).toBeUndefined();
      expect(asked).toEqual([]);
    }
  });

  test("installed but not linked prints the link step; linked prints nothing", async () => {
    await onePasswordPreflight(
      "full",
      undefined,
      fakeSetup({ ...nothing, cli: true, app: true }).setup,
    );
    expect(logged.join("\n")).toContain("Integrate with 1Password CLI");
    logged = [];
    await onePasswordPreflight(
      "full",
      undefined,
      fakeSetup({ ...nothing, cli: true, app: true, linked: true }).setup,
    );
    expect(logged).toEqual([]);
  });

  test("a throwing probe never fails setup", async () => {
    const { setup } = fakeSetup(nothing, {
      probe: async () => {
        throw new Error("boom");
      },
    });
    expect(await askOnePasswordUpfront("full", setup)).toBeUndefined();
    await onePasswordPreflight("full", true, setup);
  });
});
