import { afterEach, beforeEach, expect, test } from "bun:test";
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

test("init detects XcodeGen, the Swift log subsystem, and the Gradle Kotlin app without writes in dry-run", () => {
  iosFixture();
  androidFixture();
  const [output] = cli(["init", "--dry-run", "--project", cwd]);
  expect(JSON.parse(output ?? "")).toEqual({
    ios: {
      spec: "ios/project.yml",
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
  const [output] = cli(["device", "ios"], (argv) => {
    expect(argv).toEqual(["xcrun", "simctl", "list", "devices", "available", "-j"]);
    return JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [{ udid, name: "iPhone", state: "Booted" }],
      },
    });
  });
  expect(output).toBe(`ios: ${udid}`);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ios: { device: udid } });
  expect(cli(["device"])).toEqual([`ios: ${udid}`]);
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
      expect(tool).toEndWith("/platform-tools/adb");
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

test("Android logs select only the app PID and apply the time window", () => {
  androidFixture();
  cli(["init"]);
  cli(["device", "android", "emulator-5554"]);
  const now = Math.floor(Date.now() / 1000);
  const entry = `${now}.100 42 42 I Record: recording started`;
  const [output] = cli(["logs", "android", "--since", "1m"], ([tool, ...args]) => {
    expect(tool).toEndWith("/platform-tools/adb");
    if (args[0] === "devices") return "List of devices attached\nemulator-5554\tdevice\n";
    if (args.includes("pidof")) {
      expect(args).toEqual(["-s", "emulator-5554", "shell", "pidof", "dev.test.camera"]);
      return "42";
    }
    expect(args).toEqual(["-s", "emulator-5554", "logcat", "-d", "--pid", "42", "-v", "epoch"]);
    return `--------- beginning of main\n${now - 90}.000 42 42 I Record: old entry\n${entry}`;
  });
  expect(output).toBe(entry);
});
