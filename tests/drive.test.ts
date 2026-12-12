import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { drive, driveStatePath } from "../src/scripts/drive.ts";

const udid = "12345678-1234-1234-1234-123456789abc";
const phoneUdid = "00008003-012301230123ABCD";
let temp: string;
let cwd: string;
let home: string;

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "drive-test-")));
  cwd = join(temp, "project");
  home = join(temp, "home");
  mkdirSync(cwd);
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

function file(path: string, contents: string): string {
  const fullPath = join(cwd, path);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, contents);
  return fullPath;
}

function cli(
  args: string[],
  run: (argv: string[], dir: string) => string = (argv) => {
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  },
): string[] {
  const output: string[] = [];
  drive(args, { cwd, home, run, print: (message) => output.push(message) });
  return output;
}

function iosFixture(): string {
  file(
    "ios/project.yml",
    `name: Camera
targets:
  Camera:
    type: application
    platform: iOS
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: dev.test.Camera
  CameraWidget:
    type: app-extension
    platform: iOS
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: dev.test.Camera.Widget
schemes:
  Camera QA:
    build:
      targets:
        Camera: all
`,
  );
  return file(
    "ios/Camera/Record.swift",
    'let log = Logger(\n  subsystem: "dev.test.capture", category: "record")',
  );
}

function androidFixture(): string {
  file("android/settings.gradle.kts", 'include(":mobile:camera")');
  file(
    "android/mobile/camera/build.gradle.kts",
    'android {\n defaultConfig {\n applicationId = "dev.test.camera"\n }\n}',
  );
  file("android/gradlew", "");
  return file("android/mobile/camera/src/main/Record.kt", "class Record");
}

function fakeChild(chunks: string[], exit?: number) {
  const status = Promise.withResolvers<number>();
  let closeOutput = () => {};
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      if (exit !== undefined) {
        controller.close();
        status.resolve(exit);
      } else {
        closeOutput = () => controller.close();
      }
    },
    cancel() {
      closeOutput = () => {};
      status.resolve(137);
    },
  });
  return {
    stdout,
    stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    exited: status.promise,
    kill: mock((signal: string) => {
      expect(signal).toBe("SIGKILL");
      closeOutput();
      status.resolve(137);
    }),
  };
}

function iosWaitFixture() {
  iosFixture();
  cli(["init"]);
  cli(["device", "ios", udid]);
}

function corePhone(id = phoneUdid, transportType = "wired") {
  return {
    identifier: "33333333-AAAA-BBBB-CCCC-DDDDDDDDDDDD",
    properties: {
      hardware: { udid: id, platform: "iOS", deviceType: "iPhone", reality: "physical" },
      device: { name: "USB iPhone" },
      connection: { state: "available", transportType },
      state: { pairingState: "paired" },
    },
  };
}

function iosInventory(states: string[], phones: unknown[] = [corePhone()]) {
  return (argv: string[]) => {
    if (argv[1] === "simctl") {
      expect(argv).toEqual(["xcrun", "simctl", "list", "devices", "available", "-j"]);
      return JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-0": states.map((state, index) => ({
            udid: index === 0 ? udid : udid.replace(/.$/, String(index)),
            name: "iPhone Simulator",
            state,
          })),
        },
      });
    }
    const path = argv.at(-1) ?? "";
    expect(argv).toEqual(["xcrun", "devicectl", "list", "devices", "--json-output", path]);
    writeFileSync(path, JSON.stringify({ result: { devices: phones } }));
    return "human-readable output is ignored";
  };
}

function physicalFixture() {
  const source = iosFixture();
  cli(["init"]);
  cli(["device", "ios", phoneUdid.toLowerCase()], iosInventory([]));
  return source;
}

test("macOS config accepts a bundle ID or app name and has no device selection", () => {
  expect(cli(["device", "macos"])).toEqual(["macos: this Mac is the only device"]);
  expect(() => cli(["device", "macos", "other"])).toThrow("macOS has only this Mac");
  for (const [macos, app] of [
    [{ bundleId: "com.apple.TextEdit" }, "com.apple.TextEdit"],
    [{ appName: "Example Editor" }, "Example Editor"],
  ] as const) {
    file(".claude/drive.json", JSON.stringify({ macos }));
    const run = mock(() => "opened");
    expect(cli(["launch", "macos"], run)).toEqual(["opened"]);
    expect(run).toHaveBeenCalledWith(
      ["agent-device", "open", app, "--platform", "macos", "--surface", "app"],
      cwd,
    );
  }
  expect(existsSync(home)).toBe(false);
  for (const macos of [
    {},
    { bundleId: "invalid" },
    { appName: " " },
    { appName: "Editor", scheme: "QA" },
  ]) {
    file(".claude/drive.json", JSON.stringify({ macos }));
    expect(() => cli(["launch", "macos"])).toThrow(/invalid .*macos/);
  }
});

test("macOS wait needs no device selection", async () => {
  file(".claude/drive.json", JSON.stringify({ macos: { appName: "TextEdit" } }));
  const selector = 'label="New Document"';
  const spawn = mock((argv: string[], dir: string) => {
    expect(dir).toBe(cwd);
    expect(argv.slice(0, 4)).toEqual(["agent-device", "wait", "absent", selector]);
    expect(Number(argv[4])).toBeGreaterThan(1000);
    expect(Number(argv[4])).toBeLessThanOrEqual(2000);
    expect(argv.slice(5)).toEqual(["--platform", "macos", "--json"]);
    return fakeChild([], 0);
  });
  await drive(["wait", "gone", selector, "--timeout", "2s"], { cwd, home, spawn });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(existsSync(home)).toBe(false);
});

test("macOS history and wait log filter by subsystem or executable", async () => {
  file(
    ".claude/drive.json",
    JSON.stringify({
      macos: { bundleId: "dev.test.editor", processName: 'QA "Editor"' },
    }),
  );
  const filter = [
    "--style",
    "compact",
    "--predicate",
    'subsystem == "dev.test.editor" OR process == "QA \\"Editor\\""',
  ];
  expect(
    cli(["logs", "macos", "--since", "2m", "--grep", "ready"], (argv) => {
      expect(argv).toEqual(["/usr/bin/log", "show", "--info", ...filter, "--last", "2m"]);
      return "noise\napp ready";
    }),
  ).toEqual(["app ready"]);
  const child = fakeChild(["app ", "ready\n"]);
  const print = mock(() => {});
  await drive(["wait", "log", "app ready"], {
    cwd,
    home,
    print,
    spawn: (argv) => {
      expect(argv).toEqual(["/usr/bin/log", "stream", "--level", "info", ...filter]);
      return child;
    },
  });
  expect(print).toHaveBeenCalledWith("app ready");
  expect(child.kill).toHaveBeenCalledTimes(1);
});

test("macOS command and wait failures explain how to grant permissions", async () => {
  file(".claude/drive.json", JSON.stringify({ macos: { appName: "TextEdit" } }));
  for (const [detail, permission] of [
    [
      "macOS requires Accessibility access to be changed manually in System Settings.",
      "Accessibility",
    ],
    [
      "screenshot requires Screen Recording permission on the macOS app surface",
      "Screen Recording",
    ],
    ["screencapture: could not create image from display", "Screen Recording"],
  ] as const) {
    expect(() =>
      cli(["launch", "macos"], () => {
        throw new Error(detail);
      }),
    ).toThrow(
      `Grant ${permission} permission to your terminal app in System Settings > Privacy & Security > ${permission}`,
    );
  }
  expect(() =>
    cli(["launch", "macos"], () => {
      throw new Error("no active app session");
    }),
  ).toThrow("no active app session");
  await expect(
    drive(["wait", 'id="ready"'], {
      cwd,
      home,
      spawn: () =>
        fakeChild(
          [
            JSON.stringify({
              error: { message: "Accessibility permission denied" },
            }),
          ],
          1,
        ),
    }),
  ).rejects.toThrow("System Settings > Privacy & Security > Accessibility");
});

test("macOS builds an optional Xcode project and launches the saved product without a device", () => {
  file("Editor.xcodeproj/project.pbxproj", "");
  const app = {
    appName: "Editor",
    scheme: "Editor",
    project: "Editor.xcodeproj",
  };
  file(".claude/drive.json", JSON.stringify({ macos: app }));
  const products = join(cwd, ".claude/drive-build/macos");
  const product = join(products, "Editor.app");
  expect(
    cli(["build", "macos"], (argv) => {
      expect(argv).toContain("platform=macOS");
      expect(argv).toContain(products);
      if (argv.includes("build")) {
        file(".claude/drive-build/macos/Editor.app/Contents/Info.plist", "");
        return "";
      }
      return JSON.stringify([
        {
          buildSettings: {
            WRAPPER_EXTENSION: "app",
            FULL_PRODUCT_NAME: "Editor.app",
            TARGET_BUILD_DIR: products,
          },
        },
      ]);
    }),
  ).toEqual([product]);
  const executableDir = join(product, "Contents", "MacOS")
    .replaceAll("\\", "\\\\")
    .replaceAll(".", "\\.");
  const running = ["-f", `^${executableDir}/`];
  let previousBuild = 2;
  const run = mock((argv: string[], _dir: string) => {
    if (argv[0] === "/usr/libexec/PlistBuddy") return "dev.test.editor\n";
    if (argv[0] === "/usr/bin/pgrep" && !previousBuild--) throw new Error("pgrep failed (exit 1)");
    return "";
  });
  cli(["launch", "macos"], run);
  expect(run.mock.calls).toEqual([
    [
      [
        "/usr/libexec/PlistBuddy",
        "-c",
        "Print :CFBundleIdentifier",
        join(product, "Contents", "Info.plist"),
      ],
      cwd,
    ],
    [["/usr/bin/pkill", ...running], cwd],
    [["/usr/bin/pgrep", ...running], cwd],
    [["/usr/bin/pgrep", ...running], cwd],
    [["/usr/bin/pgrep", ...running], cwd],
    [["/usr/bin/open", "-g", product], cwd],
    [["agent-device", "open", "dev.test.editor", "--platform", "macos", "--surface", "app"], cwd],
  ]);
  expect(JSON.parse(readFileSync(driveStatePath(cwd, home), "utf8")).macos.device).toBeUndefined();
});

test("wait delegates a selector and the default timeout to the selected iOS simulator", async () => {
  iosWaitFixture();
  const selector = 'text="Turn off date stamp"';
  const spawn = mock((args: string[], dir: string) => {
    expect(dir).toBe(cwd);
    expect(args.slice(0, 3)).toEqual(["agent-device", "wait", selector]);
    expect(Number(args[3])).toBeGreaterThan(29_000);
    expect(Number(args[3])).toBeLessThanOrEqual(30_000);
    expect(args.slice(4)).toEqual(["--platform", "ios", "--udid", udid, "--json"]);
    return fakeChild([], 0);
  });
  await drive(["wait", selector], { cwd, home, spawn });
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("wait rejects a bare duration or stable, which agent-device would treat as a sleep", async () => {
  iosWaitFixture();
  const spawn = mock(() => fakeChild([], 0));
  for (const condition of ["100", "250ms", "stable"])
    await expect(drive(["wait", condition], { cwd, home, spawn })).rejects.toThrow(
      "expects a selector",
    );
  expect(spawn).not.toHaveBeenCalled();
});

test("wait kills an unresponsive agent-device process at the deadline", async () => {
  iosWaitFixture();
  const child = fakeChild([]);
  const spawn = mock(() => child);
  await expect(
    drive(["wait", 'id="ready"', "--timeout", "25ms"], { cwd, home, spawn }),
  ).rejects.toThrow('timed out after 25ms waiting for id="ready"');
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(child.kill).toHaveBeenCalledTimes(1);
});

test("wait reports the Drive timeout when agent-device returns a selector timeout first", async () => {
  iosWaitFixture();
  const output = JSON.stringify({
    success: false,
    error: { message: "selector absent", details: { reason: "wait_target_absent" } },
  });
  await expect(
    drive(["wait", 'id="ready"', "--timeout", "2s"], {
      cwd,
      home,
      spawn: () => fakeChild([output], 1),
    }),
  ).rejects.toThrow('timed out after 2s waiting for id="ready"');
});

test("wait gone delegates strict absence to the selected Android AVD's serial", async () => {
  iosFixture();
  androidFixture();
  cli(["init"]);
  cli(["device", "android", "Pixel_Test"]);
  const selector = 'id="recording-indicator"';
  const spawn = mock((args: string[]) => {
    expect(args.slice(0, 4)).toEqual(["agent-device", "wait", "absent", selector]);
    expect(Number(args[4])).toBeGreaterThan(1000);
    expect(Number(args[4])).toBeLessThanOrEqual(2000);
    expect(args.slice(5)).toEqual(["--platform", "android", "--serial", "emulator-5554", "--json"]);
    return fakeChild([], 0);
  });
  await drive(["wait", "gone", selector, "--platform", "android", "--timeout", "2"], {
    cwd,
    home,
    spawn,
    run: ([, ...args]) => {
      if (args[0] === "devices") return "emulator-5554\tdevice";
      expect(args).toEqual(["-s", "emulator-5554", "emu", "avd", "name"]);
      return "Pixel_Test\nOK";
    },
  });
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("wait log matches a complete iOS log line across chunks and kills the stream", async () => {
  iosWaitFixture();
  const child = fakeChild(["noise\ncapture ", "42 finished\nmore noise\n"]);
  const print = mock(() => {});
  await drive(["wait", "log", "capture \\d+ finished"], {
    cwd,
    home,
    print,
    spawn: (argv) => {
      expect(argv).toEqual([
        "xcrun",
        "simctl",
        "spawn",
        udid,
        "log",
        "stream",
        "--level",
        "info",
        "--style",
        "compact",
        "--predicate",
        'subsystem == "dev.test.capture"',
      ]);
      return child;
    },
  });
  expect(print).toHaveBeenCalledWith("capture 42 finished");
  expect(child.kill).toHaveBeenCalledTimes(1);
});

function androidWaitLogs(lines: string[], timeoutMs = 2000, sibling?: string) {
  androidFixture();
  cli(["init"]);
  cli(["device", "android", "emulator-5554"]);
  const serial = ["-s", "emulator-5554"];
  const clock = "1780000000.123456789";
  const child = fakeChild(lines);
  const spawn = mock(([, ...args]: string[]) => {
    expect(args).toEqual([
      ...serial,
      "logcat",
      "-T",
      clock,
      "-v",
      "threadtime",
      "-v",
      "epoch",
      "-v",
      "uid",
    ]);
    return child;
  });
  const run = mock(([, ...args]: string[], dir: string, timeout?: number) => {
    expect(dir).toBe(cwd);
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(timeoutMs);
    if (args[0] === "devices") return "emulator-5554\tdevice";
    if (args.includes("date")) {
      expect(args).toEqual([...serial, "shell", "date", "+%s.%N"]);
      return clock;
    }
    if (args[3] === "am") {
      expect(args).toEqual([...serial, "shell", "am", "get-current-user"]);
      return "0";
    }
    if (args[3] === "pidof") {
      expect(args).toEqual([...serial, "shell", "pidof", "dev.test.camera"]);
      return "42 43";
    }
    const pm = [...serial, "shell", "pm", "list", "packages", "-U", "--user", "0"];
    const app = "package:dev.test.camera uid:10123";
    if (args.length === pm.length) {
      expect(args).toEqual(pm);
      return sibling ? `${app}\npackage:${sibling} uid:10123` : app;
    }
    expect(args).toEqual([...pm, "dev.test.camera"]);
    return app;
  });
  return { child, spawn, run };
}

test("wait log accepts a line from an Android service process", async () => {
  const service = "  1780000001.100 10123    43    93 I Record  : ready";
  const adb = androidWaitLogs([`${service}\n`]);
  const print = mock(() => {});
  await drive(["wait", "log", "ready", "--timeout", "2s"], { cwd, home, ...adb, print });
  expect(print).toHaveBeenCalledWith(service);
  expect(adb.child.kill).toHaveBeenCalledTimes(1);
});

test("wait log accepts the first line from the replacement Android PID", async () => {
  const restarted = "  1780000002.100 10123    44    44 I Record  : ready";
  const adb = androidWaitLogs([
    "  1780000001.100 10123    42    42 I Record  : stopping\n",
    `${restarted}\n`,
  ]);
  const print = mock(() => {});
  await drive(["wait", "log", "ready", "--timeout", "2s"], { cwd, home, ...adb, print });
  expect(print).toHaveBeenCalledWith(restarted);
  expect(
    adb.run.mock.calls.filter(([argv]) => argv[4] === "pm" && argv.at(-1) === "dev.test.camera"),
  ).toHaveLength(1);
  expect(adb.spawn).toHaveBeenCalledTimes(1);
  expect(adb.child.kill).toHaveBeenCalledTimes(1);
});

test("wait log ignores a matching line from an unrelated Android process", async () => {
  const service = "  1780000001.200 10123    43    43 I Record  : ready";
  const adb = androidWaitLogs([
    `  1780000001.100 10124    99    99 I Record  : ready\n${service}\n`,
  ]);
  const print = mock(() => {});
  await drive(["wait", "log", "ready", "--timeout", "2s"], { cwd, home, ...adb, print });
  expect(print).toHaveBeenCalledTimes(1);
  expect(print).toHaveBeenCalledWith(service);
});

test("wait log ignores a sibling package's matching line when the UID is shared", async () => {
  const app = "  1780000001.200 10123    43    93 I Record  : ready";
  const adb = androidWaitLogs(
    [`  1780000001.100 10123    99    99 I Record  : ready\n${app}\n`],
    2000,
    "dev.test.sibling",
  );
  const print = mock((_message: string) => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await drive(["wait", "log", "ready", "--timeout", "2s"], { cwd, home, ...adb, print });
    expect(print.mock.calls).toEqual([[app]]);
    expect(warn.mock.calls).toEqual([
      [
        "drive: dev.test.camera shares its UID with dev.test.sibling; following its current processes only",
      ],
    ]);
    expect(adb.run.mock.calls.filter(([argv]) => argv[4] === "pidof")).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});

test("wait log reads the Android clock before looking up the package", async () => {
  const adb = androidWaitLogs(["  1780000001.100 10123    43    43 I Record  : ready\n"]);
  await drive(["wait", "log", "ready", "--timeout", "2s"], {
    cwd,
    home,
    ...adb,
    print: () => {},
  });
  const commands = adb.run.mock.calls.map(([argv]) => argv[4]);
  expect(commands.filter((command) => command === "date" || command === "pm")).toEqual([
    "date",
    "pm",
    "pm",
  ]);
});

test("wait log starts at the Android emulator clock and kills the stream on timeout", async () => {
  const adb = androidWaitLogs(["  1780000001.100 10124    99    99 I Record  : ready\n"], 50);
  const print = mock(() => {});
  await expect(
    drive(["wait", "log", "ready", "--timeout", "50ms"], { cwd, home, ...adb, print }),
  ).rejects.toThrow("timed out after 50ms waiting for log /ready/");
  expect(print).not.toHaveBeenCalled();
  expect(adb.spawn).toHaveBeenCalledTimes(1);
  expect(adb.child.kill).toHaveBeenCalledTimes(1);
});

test("a backtracking log pattern cannot block the stream deadline", async () => {
  iosWaitFixture();
  const child = fakeChild([`${"a".repeat(10_000)}!\n`]);
  await expect(
    drive(["wait", "log", "^(a+)+$", "--timeout", "50ms"], { cwd, home, spawn: () => child }),
  ).rejects.toThrow("timed out after 50ms waiting for log /^(a+)+$/");
  expect(child.kill).toHaveBeenCalledTimes(1);
});

test("init detects XcodeGen, the Swift log subsystem, and the Gradle Kotlin app without writes in dry-run", () => {
  iosFixture();
  androidFixture();
  const [output] = cli(["init", "--dry-run", "--project", cwd]);
  expect(JSON.parse(output ?? "")).toEqual({
    ios: {
      spec: join("ios", "project.yml"),
      scheme: "Camera QA",
      bundleId: "dev.test.Camera",
      logSubsystem: "dev.test.capture",
    },
    android: { gradleDir: "android", module: ":mobile:camera", applicationId: "dev.test.camera" },
  });
  expect(existsSync(join(cwd, ".claude"))).toBe(false);
  expect(existsSync(home)).toBe(false);
});

test("init uses the Xcode project scheme and simulator build settings", () => {
  file("Camera.xcodeproj/project.pbxproj", "");
  const [output] = cli(["init", "--dry-run"], (argv) => {
    expect(argv.slice(0, 3)).toEqual(["xcodebuild", "-project", join(cwd, "Camera.xcodeproj")]);
    if (argv.includes("-list")) return JSON.stringify({ project: { schemes: ["Camera"] } });
    expect(argv).toContain("iphonesimulator");
    expect(argv).toContain("-showBuildSettings");
    return JSON.stringify([
      {
        target: "Camera",
        buildSettings: {
          WRAPPER_EXTENSION: "app",
          PRODUCT_BUNDLE_IDENTIFIER: "dev.test.Camera",
        },
      },
    ]);
  });
  expect(JSON.parse(output ?? "")).toEqual({
    ios: { project: "Camera.xcodeproj", scheme: "Camera", bundleId: "dev.test.Camera" },
  });
});

test("init refuses to overwrite project facts unless forced", () => {
  const config = file(".claude/drive.json", "hand-written config");
  iosFixture();
  expect(() => cli(["init"])).toThrow("already exists; use --force to overwrite");
  expect(cli(["init", "--dry-run"])[0]).toContain("Camera QA");
  expect(readFileSync(config, "utf8")).toBe("hand-written config");
  const [output] = cli(["init", "--force"]);
  expect(readFileSync(config, "utf8")).toBe(`${output}\n`);
});

test("device saves its selection at the first 16 hex characters of the project root SHA-256", () => {
  iosFixture();
  cli(["init"]);
  const key = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
  const path = join(home, ".claude", "state", "drive", `${key}.json`);
  expect(driveStatePath(cwd, home)).toBe(path);
  expect(driveStatePath(`${cwd}-other`, home)).not.toBe(path);
  expect(cli(["device", "ios"], iosInventory(["Booted"], []))).toEqual([
    `${udid}  iPhone Simulator (simulator, Booted)`,
    `ios: ${udid}`,
  ]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    ios: { device: { kind: "simulator", udid, state: "Booted" } },
  });
  writeFileSync(path, JSON.stringify({ ios: { device: udid } }));
  expect(cli(["device"])).toEqual([`ios: ${udid}`]);
});

test("device lists simulators and paired USB iPhones and pins the sole eligible iPhone", () => {
  iosFixture();
  cli(["init"]);
  const wifiPhone = corePhone("00008003-012301230123ABCE", "localNetwork");
  const unavailablePhone = corePhone("00008003-012301230123ABCF");
  unavailablePhone.properties.connection.state = "unavailable";
  const run = iosInventory(["Shutdown"], [corePhone(), wifiPhone, unavailablePhone]);
  const inventory = `${udid}  iPhone Simulator (simulator, Shutdown)\n${phoneUdid}  USB iPhone (physical, USB)`;
  expect(cli(["device", "ios"], run)).toEqual([inventory, `ios: ${phoneUdid}`]);
  expect(JSON.parse(readFileSync(driveStatePath(cwd, home), "utf8"))).toEqual({
    ios: { device: { kind: "physical", udid: phoneUdid, name: "USB iPhone" } },
  });
  cli(["device", "ios", udid]);
  expect(cli(["device", "ios"], run)).toEqual([inventory, `ios: ${udid}`]);
});

test("device keeps a single booted simulator as the default even with a USB iPhone", () => {
  iosFixture();
  cli(["init"]);
  expect(cli(["device", "ios"], iosInventory(["Booted"])).at(-1)).toBe(`ios: ${udid}`);
  expect(cli(["device", "ios", phoneUdid], iosInventory([]))).toEqual([`ios: ${phoneUdid}`]);
});

test("device reads legacy CoreDevice JSON and accepts a paired wired phone without an open tunnel", () => {
  iosFixture();
  cli(["init"]);
  const { identifier, properties } = corePhone();
  const phone = {
    identifier,
    hardwareProperties: properties.hardware,
    deviceProperties: properties.device,
    connectionProperties: {
      pairingState: "paired",
      transportType: "wired",
      tunnelState: "disconnected",
    },
  };
  expect(cli(["device", "ios"], iosInventory([], [phone]))).toEqual([
    `${phoneUdid}  USB iPhone (physical, USB)`,
    `ios: ${phoneUdid}`,
  ]);
});

test("device accepts a paired wired phone whose CoreDevice connection is disconnected", () => {
  iosFixture();
  cli(["init"]);
  const phone = corePhone();
  phone.properties.connection.state = "disconnected";
  expect(cli(["device", "ios"], iosInventory([], [phone]))).toEqual([
    `${phoneUdid}  USB iPhone (physical, USB)`,
    `ios: ${phoneUdid}`,
  ]);
});

test.each([
  ["multiple booted simulators", ["Booted", "Booted"], [corePhone()]],
  ["multiple USB phones", ["Shutdown"], [corePhone(), corePhone("00008003-012301230123ABCE")]],
] as const)("device lists both kinds when there are %s", (_, states, phones) => {
  iosFixture();
  cli(["init"]);
  const print = mock((_line: string) => {});
  expect(() =>
    drive(["device", "ios"], { cwd, home, run: iosInventory([...states], [...phones]), print }),
  ).toThrow("choose a device with drive device ios <UDID>");
  expect(print.mock.calls[0]?.[0]).toContain("(simulator,");
  expect(print.mock.calls[0]?.[0]).toContain("(physical, USB)");
  expect(existsSync(driveStatePath(cwd, home))).toBe(false);
});

test("device reports an unavailable explicit phone without falling back to a simulator", () => {
  iosFixture();
  cli(["init"]);
  expect(() => cli(["device", "ios", phoneUdid], iosInventory(["Booted"], []))).toThrow(
    `drive device ios: iPhone ${phoneUdid} is unavailable`,
  );
  expect(existsSync(driveStatePath(cwd, home))).toBe(false);
});

test.each(["simulator", "physical"] as const)(
  "build completion preserves a newer %s selection",
  (kind) => {
    iosWaitFixture();
    const products = join(cwd, ".claude/drive-build/ios/Build/Products/Debug-iphonesimulator");
    const product = join(products, "Camera.app");
    const selected = kind === "physical" ? phoneUdid : udid.replace(/.$/, "1");
    mkdirSync(product, { recursive: true });
    const build = () =>
      cli(["build", "ios"], (argv) => {
        if (argv.includes("build")) {
          cli(["device", "ios", selected], iosInventory(["Booted", "Shutdown"]));
        }
        return argv.includes("-showBuildSettings")
          ? JSON.stringify([
              {
                buildSettings: {
                  WRAPPER_EXTENSION: "app",
                  PRODUCT_BUNDLE_IDENTIFIER: "dev.test.Camera",
                  TARGET_BUILD_DIR: products,
                  FULL_PRODUCT_NAME: "Camera.app",
                },
              },
            ])
          : "";
      });
    if (kind === "physical") expect(build).toThrow("superseded");
    else expect(build()).toEqual([product]);

    const state = JSON.parse(readFileSync(driveStatePath(cwd, home), "utf8"));
    expect(state.ios.device).toMatchObject({ kind, udid: selected });
    if (kind === "physical") expect(state.ios.artifact).toBeUndefined();
    else expect(state.ios.artifact.product).toBe(product);
  },
);

test("an older build cannot publish over a newer build receipt", () => {
  iosWaitFixture();
  const products = join(cwd, ".claude/drive-build/ios");
  const older = join(products, "Older.app");
  const newer = join(products, "Newer.app");
  mkdirSync(older, { recursive: true });
  mkdirSync(newer, { recursive: true });
  const settings = (product: string) =>
    JSON.stringify([
      {
        buildSettings: {
          WRAPPER_EXTENSION: "app",
          PRODUCT_BUNDLE_IDENTIFIER: "dev.test.Camera",
          TARGET_BUILD_DIR: products,
          FULL_PRODUCT_NAME: product,
        },
      },
    ]);

  expect(() =>
    cli(["build", "ios"], (argv) => {
      if (argv.includes("build")) cli(["build", "ios"], () => settings("Newer.app"));
      return settings("Older.app");
    }),
  ).toThrow("superseded");

  const state = JSON.parse(readFileSync(driveStatePath(cwd, home), "utf8"));
  expect(state.ios.artifact.product).toBe(newer);
});

test("iPhone build and launch use the physical SDK and UDID, and require fresh inputs", () => {
  const source = physicalFixture();
  const products = join(cwd, ".claude/drive-build/ios/Build/Products/Debug-iphoneos");
  const product = join(products, "Camera.app");
  mkdirSync(product, { recursive: true });
  const xcode = [
    "xcodebuild",
    "-project",
    join(cwd, "ios/Camera.xcodeproj"),
    "-scheme",
    "Camera QA",
    "-configuration",
    "Debug",
    "-destination",
    `id=${phoneUdid}`,
    "-derivedDataPath",
    join(cwd, ".claude/drive-build/ios"),
    "-sdk",
    "iphoneos",
    "-allowProvisioningUpdates",
  ];
  const build = mock((argv: string[], _dir: string) =>
    argv.includes("-showBuildSettings")
      ? JSON.stringify([
          {
            buildSettings: {
              WRAPPER_EXTENSION: "app",
              PRODUCT_BUNDLE_IDENTIFIER: "dev.test.Camera",
              TARGET_BUILD_DIR: products,
              FULL_PRODUCT_NAME: "Camera.app",
            },
          },
        ])
      : "",
  );
  expect(cli(["build", "ios"], build)).toEqual([product]);
  expect(build.mock.calls).toEqual([
    [["xcodegen", "generate", "--spec", join(cwd, "ios/project.yml")], join(cwd, "ios")],
    [[...xcode, "-quiet", "build"], join(cwd, "ios")],
    [[...xcode, "-showBuildSettings", "-json"], join(cwd, "ios")],
  ]);
  const launch = mock((_argv: string[], _dir: string) => "");
  expect(cli(["launch", "ios"], launch)).toEqual([
    `agent-device open dev.test.Camera --platform ios --udid ${phoneUdid} --foreground`,
  ]);
  expect(launch.mock.calls).toEqual([
    [["xcrun", "devicectl", "device", "install", "app", "--device", phoneUdid, product], cwd],
    [
      [
        "xcrun",
        "devicectl",
        "device",
        "process",
        "launch",
        "--device",
        phoneUdid,
        "--terminate-existing",
        "dev.test.Camera",
      ],
      cwd,
    ],
  ]);
  writeFileSync(source, "changed source");
  expect(() => cli(["launch", "ios"])).toThrow(/build is older.*run drive build ios/);
  cli(["device", "ios", udid]);
  expect(() => cli(["launch", "ios"])).toThrow("no build product; run drive build ios");
});

test.each([
  'Signing for "Camera" requires a development team.',
  "No profiles for 'dev.test.Camera' were found",
])("iPhone build gives a single signing instruction for %s", (detail) => {
  physicalFixture();
  expect(() =>
    cli(["build", "ios"], (argv) => {
      if (argv[0] === "xcodegen") return "";
      throw new Error(`xcodebuild failed: ${detail}\n** BUILD FAILED **`);
    }),
  ).toThrow("drive build ios: set the development team in Xcode under Signing & Capabilities.");
});

test("iPhone logs collect a temporary archive and apply the iOS log filters", () => {
  physicalFixture();
  let archive = "";
  const run = mock((argv: string[], _dir: string) => {
    if (argv[1] === "collect") {
      archive = argv.at(-1) ?? "";
      expect(archive).toEndWith(".logarchive");
      mkdirSync(archive);
      return "";
    }
    expect(existsSync(archive)).toBe(true);
    return "capture done\nunrelated line";
  });
  expect(cli(["logs", "ios", "--since", "10m", "--grep", "capture", "--debug"], run)).toEqual([
    "capture done",
  ]);
  expect(run.mock.calls).toEqual([
    [
      ["/usr/bin/log", "collect", "--device-udid", phoneUdid, "--last", "10m", "--output", archive],
      cwd,
    ],
    [
      [
        "/usr/bin/log",
        "show",
        "--archive",
        archive,
        "--info",
        "--debug",
        "--style",
        "compact",
        "--predicate",
        'subsystem == "dev.test.capture"',
      ],
      cwd,
    ],
  ]);
  expect(existsSync(dirname(archive))).toBe(false);
});

test("iPhone logs preserve the collection failure and remove the temporary archive", () => {
  physicalFixture();
  let archive = "";
  expect(() =>
    cli(["logs", "ios"], (argv) => {
      expect(argv[1]).toBe("collect");
      archive = argv.at(-1) ?? "";
      mkdirSync(archive);
      throw new Error("log: please run as root");
    }),
  ).toThrow("drive logs ios: log collect failed: log: please run as root");
  expect(existsSync(dirname(archive))).toBe(false);
});

test("iPhone UI waits use agent-device and pinned UDID, while log waits report the archive limitation", async () => {
  physicalFixture();
  const spawn = mock((_argv: string[]) => fakeChild([], 0));
  const run = mock((_argv: string[]) => {
    throw new Error("unexpected command");
  });
  await drive(["wait", 'id="record"'], { cwd, home, spawn, run });
  const argv = spawn.mock.calls[0]?.[0];
  expect(argv?.slice(0, 3)).toEqual(["agent-device", "wait", 'id="record"']);
  expect(argv?.slice(4)).toEqual(["--platform", "ios", "--udid", phoneUdid, "--json"]);
  await expect(drive(["wait", "log", "ready"], { cwd, home, spawn, run })).rejects.toThrow(
    "drive wait log is unsupported on physical iPhones because device logs must be collected into an archive.",
  );
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

test("launch refuses an iOS app after a localized resource edit before any simulator calls", () => {
  iosFixture();
  const resource = file("ios/Camera/en.lproj/Localizable.strings", '"title" = "Record";');
  cli(["init"]);
  cli(["device", "ios", udid]);
  const products = join(cwd, ".claude/drive-build/ios/Build/Products/Debug-iphonesimulator");
  const product = join(products, "Camera.app");
  mkdirSync(product, { recursive: true });
  expect(
    cli(["build", "ios"], (argv) => {
      if (argv[0] === "xcodegen") return "";
      expect(argv).toContain(`platform=iOS Simulator,id=${udid}`);
      expect(argv).toContain(join(cwd, ".claude", "drive-build", "ios"));
      if (argv.includes("build")) return "";
      expect(argv).toContain("-showBuildSettings");
      return JSON.stringify([
        {
          target: "Camera",
          buildSettings: {
            WRAPPER_EXTENSION: "app",
            PRODUCT_BUNDLE_IDENTIFIER: "dev.test.Camera",
            TARGET_BUILD_DIR: products,
            FULL_PRODUCT_NAME: "Camera.app",
          },
        },
      ]);
    }),
  ).toEqual([product]);
  writeFileSync(resource, '"title" = "Start recording";');
  expect(() => cli(["launch", "ios"])).toThrow(/build is older.*run drive build ios/);
});

test("Android uses the debug APK metadata and launcher activity, and refuses an APK after a source edit", () => {
  const source = androidFixture();
  const apkDir = "android/mobile/camera/build/outputs/apk/debug";
  const apk = file(`${apkDir}/camera-debug.apk`, "");
  file(
    `${apkDir}/output-metadata.json`,
    JSON.stringify({
      applicationId: "dev.test.camera",
      variantName: "debug",
      elements: [{ outputFile: "camera-debug.apk", filters: [] }],
    }),
  );
  cli(["init"]);
  cli(["device", "android", "emulator-5554"]);
  expect(
    cli(["build", "android"], (argv, dir) => {
      expect(dir).toBe(join(cwd, "android"));
      expect(argv).toEqual([
        join(dir, "gradlew"),
        ":mobile:camera:assembleDebug",
        "--console=plain",
      ]);
      return "";
    }),
  ).toEqual([apk]);
  const now = Date.now() / 1000;
  utimesSync(apk, now + 10, now + 10);
  const calls: string[][] = [];
  expect(
    cli(["launch", "android"], ([tool, ...args]) => {
      expect(tool).toEndWith(join("/", "platform-tools", "adb"));
      calls.push(args);
      if (args[0] === "devices") return "List of devices attached\nemulator-5554\tdevice\n";
      if (args.includes("resolve-activity")) return "priority=0\ndev.test.camera/.MainActivity";
      if (args.includes("start")) return "Status: ok";
      return "Success";
    }),
  ).toEqual([
    "agent-device open dev.test.camera --platform android --serial emulator-5554 --foreground",
  ]);
  expect(calls[1]).toEqual(["-s", "emulator-5554", "install", "-r", apk]);
  expect(calls.at(-1)?.slice(-2)).toEqual(["-n", "dev.test.camera/.MainActivity"]);
  utimesSync(source, now + 20, now + 20);
  expect(() => cli(["launch", "android"])).toThrow(/build is older.*run drive build android/);
});

test("launch detects renamed, deleted, and edited resources regardless of APK mtime", () => {
  androidFixture();
  const resource = file("android/mobile/camera/src/main/res/drawable/logo.png", "original");
  const apkDir = "android/mobile/camera/build/outputs/apk/debug";
  const apk = file(`${apkDir}/camera.apk`, "");
  file(
    `${apkDir}/output-metadata.json`,
    JSON.stringify({
      applicationId: "dev.test.camera",
      variantName: "debug",
      elements: [{ outputFile: "camera.apk", filters: [] }],
    }),
  );
  cli(["init"]);
  cli(["device", "android", "emulator-5554"]);
  const build = () => cli(["build", "android"], () => "");
  const expectStale = () =>
    expect(() => cli(["launch", "android"])).toThrow(/build is older.*run drive build android/);
  const renamed = join(dirname(resource), "renamed.png");
  utimesSync(resource, 1000, 1000);
  const future = Date.now() / 1000 + 10;
  utimesSync(apk, future, future);
  build();
  renameSync(resource, renamed);
  expectStale();
  build();
  writeFileSync(renamed, "edited size");
  utimesSync(renamed, 1000, 1000);
  expectStale();
  build();
  rmSync(renamed);
  expectStale();
});

test("Android builds and selects only the requested variant's APK", () => {
  androidFixture();
  const apkRoot = "android/mobile/camera/build/outputs/apk";
  for (const [dir, variantName] of [
    ["debug", "debug"],
    ["demo/debug", "demoDebug"],
    ["other/debug", "otherDebug"],
  ]) {
    file(
      `${apkRoot}/${dir}/output-metadata.json`,
      JSON.stringify({
        applicationId: "dev.test.camera",
        variantName,
        elements: [{ outputFile: "camera.apk", filters: [] }],
      }),
    );
    file(`${apkRoot}/${dir}/camera.apk`, "");
  }
  cli(["init"]);
  cli(["device", "android", "emulator-5554"]);
  for (const [dir, variant] of [
    ["debug", undefined],
    ["demo/debug", "demoDebug"],
  ]) {
    file(
      ".claude/drive.json",
      JSON.stringify({
        android: {
          gradleDir: "android",
          module: ":mobile:camera",
          applicationId: "dev.test.camera",
          variant,
        },
      }),
    );
    if (variant)
      expect(() => cli(["launch", "android"])).toThrow(
        /build configuration changed.*run drive build android/,
      );
    expect(
      cli(["build", "android"], (argv) => {
        expect(argv[1]).toBe(`:mobile:camera:assemble${variant ? "DemoDebug" : "Debug"}`);
        return "";
      }),
    ).toEqual([join(cwd, apkRoot, `${dir}/camera.apk`)]);
  }
});

test("launch requires a rebuild after a build configuration change", () => {
  file("Camera.xcodeproj/project.pbxproj", "");
  const products = join(cwd, ".claude/drive-build/ios");
  const config = { project: "Camera.xcodeproj", scheme: "Camera QA", bundleId: "dev.test.Camera" };
  file(".claude/drive.json", JSON.stringify({ ios: config }));
  cli(["device", "ios", udid]);
  cli(["build", "ios"], (argv) => {
    if (argv.includes("build")) {
      file(".claude/drive-build/ios/Camera.app/Info.plist", "");
      return "";
    }
    return JSON.stringify([
      {
        buildSettings: {
          WRAPPER_EXTENSION: "app",
          PRODUCT_BUNDLE_IDENTIFIER: config.bundleId,
          TARGET_BUILD_DIR: products,
          FULL_PRODUCT_NAME: "Camera.app",
        },
      },
    ]);
  });
  file(".claude/drive.json", JSON.stringify({ ios: { ...config, logSubsystem: "dev.test.logs" } }));
  cli(["launch", "ios"], (argv) =>
    argv.includes("list")
      ? JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
              { udid, name: "iPhone", state: "Booted" },
            ],
          },
        })
      : "",
  );
  file(".claude/drive.json", JSON.stringify({ ios: { ...config, scheme: "Camera" } }));
  expect(() => cli(["launch", "ios"])).toThrow(/build configuration changed.*run drive build ios/);
});

test("iOS logs filter by subsystem, time and literal text and return the last 300 matches", () => {
  iosFixture();
  cli(["init"]);
  cli(["device", "ios", udid]);
  const [output] = cli(["logs", "ios", "--since", "10m", "--grep", "[capture]"], (argv) => {
    expect(argv).toEqual([
      "xcrun",
      "simctl",
      "spawn",
      udid,
      "log",
      "show",
      "--info",
      "--style",
      "compact",
      "--predicate",
      'subsystem == "dev.test.capture"',
      "--last",
      "10m",
    ]);
    return Array.from({ length: 310 }, (_, i) => `noise\n[capture] ${i}`).join("\n");
  });
  expect(output?.split("\n")).toHaveLength(300);
  expect(output?.split("\n").at(0)).toBe("[capture] 10");
  expect(output?.split("\n").at(-1)).toBe("[capture] 309");
});

test("iOS logs include debug entries only when requested", () => {
  iosFixture();
  cli(["init"]);
  cli(["device", "ios", udid]);
  for (const flags of [[], ["--debug"]]) {
    cli(["logs", "ios", ...flags], (argv) => {
      expect(argv).toContain("--info");
      expect(argv.includes("--debug")).toBe(flags.length > 0);
      return "";
    });
  }
});

function androidHistoryLogs(
  output: string,
  packages = "package:dev.test.camera uid:10123",
  currentUser: string | Error = "0",
  userArgs = ["--user", "0"],
) {
  androidFixture();
  cli(["init"]);
  cli(["device", "android", "emulator-5554"]);
  return ([tool, ...args]: string[]) => {
    expect(tool).toEndWith(join("/", "platform-tools", "adb"));
    if (args[0] === "devices") return "List of devices attached\nemulator-5554\tdevice\n";
    if (args[3] === "am") {
      expect(args).toEqual(["-s", "emulator-5554", "shell", "am", "get-current-user"]);
      if (currentUser instanceof Error) throw currentUser;
      return currentUser;
    }
    if (args[2] === "shell") {
      const pm = ["-s", "emulator-5554", "shell", "pm", "list", "packages", "-U", ...userArgs];
      expect(args).toEqual(args.length === pm.length ? pm : [...pm, "dev.test.camera"]);
      return packages;
    }
    expect(args).toEqual([
      "-s",
      "emulator-5554",
      "logcat",
      "-d",
      "-v",
      "threadtime",
      "-v",
      "epoch",
      "-v",
      "uid",
    ]);
    return output;
  };
}

test("Android logs select all package UIDs within the time window", () => {
  const now = Math.floor(Date.now() / 1000);
  const entry = `${now}.100 10123    42    42 I Record  : recording started`;
  const service = `${now}.200 10124    43    93 I Record  : service started`;
  const run = androidHistoryLogs(
    [
      "--------- beginning of main",
      `${now - 90}.000 10123    42    42 I Record  : old entry`,
      service,
      `${now}.150 10125    99    99 I Record  : unrelated`,
      entry,
    ].join("\n"),
    "package:dev.test.camera.other uid:10125\npackage:dev.test.camera uid:10123,10124",
  );
  const [output] = cli(["logs", "android", "--since", "1m"], run);
  expect(output).toBe(`${entry}\n${service}`);
});

test("Android log history keeps crash lines from a process that has exited", () => {
  const now = Math.floor(Date.now() / 1000);
  const crash = `${now - 180}.123 10123  1234  1256 E AndroidRuntime: FATAL EXCEPTION`;
  const run = androidHistoryLogs(`--------- beginning of crash\n${crash}`);
  expect(cli(["logs", "android", "--since", "5m"], run)).toEqual([crash]);
});

test("Android logs match the u0_a123 name to UID 10123", () => {
  const now = Math.floor(Date.now() / 1000);
  const entry = `${now}.123 u0_a123  1234  1256 I Record  : ready`;
  const otherUser = `${now}.123 u1_a123  2345  2367 I Record  : unrelated`;
  const run = androidHistoryLogs(`${entry}\n${otherUser}`);
  expect(cli(["logs", "android", "--since", "5m"], run)).toEqual([entry]);
});

test.each([
  ["a secondary user", " 10\r\n", ["--user", "10"]],
  ["a failed user lookup", new Error("adb failed (exit 1)"), []],
  ["an invalid user lookup", "10.5", []],
] as const)("Android logs query packages with %s", (_scenario, currentUser, userArgs) => {
  const now = Math.floor(Date.now() / 1000);
  const entry = `${now}.123 u10_a123  1234  1256 I Record  : ready`;
  const run = mock(
    androidHistoryLogs(entry, "package:dev.test.camera uid:1010123", currentUser, [...userArgs]),
  );
  expect(cli(["logs", "android"], run)).toEqual([entry]);
  const shellCalls = run.mock.calls.map(([argv]) => argv.slice(4));
  expect(shellCalls.filter(([command]) => command === "am" || command === "pm")).toEqual([
    ["am", "get-current-user"],
    ["pm", "list", "packages", "-U", ...userArgs, "dev.test.camera"],
    ["pm", "list", "packages", "-U", ...userArgs],
  ]);
});

test("Android logs report when the exact package is not installed", () => {
  const run = mock(androidHistoryLogs("", "package:dev.test.camera.other uid:10123"));
  expect(() => cli(["logs", "android", "--since", "5m"], run)).toThrow(
    "dev.test.camera is not installed; run drive launch android",
  );
  expect(run).toHaveBeenCalledTimes(3);
});

test("Android logs produce empty output when the installed package has no matching lines", () => {
  const now = Math.floor(Date.now() / 1000);
  const run = androidHistoryLogs(`${now}.123 10124  1234  1256 I Record  : unrelated`);
  expect(cli(["logs", "android", "--since", "5m"], run).join("\n")).toBe("");
});
