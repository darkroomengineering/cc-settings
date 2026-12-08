#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { z } from "zod";
import { withStateLockSync } from "../lib/hook-runtime.ts";

const platformSchema = z.enum(["ios", "android", "macos"]);
type Platform = z.infer<typeof platformSchema>;
const platforms = platformSchema.options;
const platformChoices = platforms.join("|");
type MobilePlatform = Exclude<Platform, "macos">;
const appId = z.string().regex(/^[\w-]+(?:\.[\w-]+)+$/);
const projectPath = z
  .string()
  .min(1)
  .refine((path) => !isAbsolute(path) && !path.split(sep).includes(".."));
const iosFacts = z.object({
  scheme: z.string().min(1),
  bundleId: appId,
});
const iosProject = iosFacts.extend({ project: projectPath });
const iosSpec = iosFacts.extend({ spec: projectPath });
const logConfig = { logSubsystem: z.string().min(1).optional() };
const macosApp = z.object({
  bundleId: appId.optional(),
  appName: z
    .string()
    .trim()
    .min(1)
    .refine((name) => !name.startsWith("-"))
    .optional(),
});
const macosConfig = z
  .object({
    ...macosApp.shape,
    processName: z.string().trim().min(1).optional(),
    scheme: z.string().min(1).optional(),
    project: projectPath.optional(),
    ...logConfig,
  })
  .refine(({ bundleId, appName }) => bundleId || appName, "set bundleId or appName")
  .refine(
    ({ scheme, project }) => Boolean(scheme) === Boolean(project),
    "set both scheme and project for a macOS build",
  );
const androidConfig = z.object({
  gradleDir: projectPath,
  module: z
    .string()
    .regex(/^(?::[\w.-]+)*$/)
    .refine((module) => !module.split(":").some((part) => part === "." || part === "..")),
  applicationId: appId,
  variant: z
    .string()
    .regex(/^(?:debug|[\w-]+Debug)$/)
    .optional(),
});
const configSchema = z.object({
  ios: z.union([iosProject.extend(logConfig), iosSpec.extend(logConfig)]).optional(),
  android: androidConfig.optional(),
  macos: macosConfig.optional(),
});
type Config = z.infer<typeof configSchema>;
type IosConfig = NonNullable<Config["ios"]>;
type MacosConfig = NonNullable<Config["macos"]>;
const macosBuild = macosApp.extend({ scheme: iosFacts.shape.scheme, project: projectPath });
const buildConfigSchema = z.union([iosProject, iosSpec, androidConfig, macosBuild]);
type BuildConfig = z.infer<typeof buildConfigSchema>;
type XcodeConfig = Exclude<BuildConfig, z.infer<typeof androidConfig>>;
const artifactSchema = z.object({
  product: z.string().min(1),
  fingerprint: z.string(),
  config: buildConfigSchema,
});
type Artifact = z.infer<typeof artifactSchema>;
const savedBuild = z.object({
  artifact: artifactSchema.optional(),
  buildId: z.string().optional(),
});
const simulatorUdid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const physicalUdid = /^(?:[0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{40})$/i;
const iosDevice = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("simulator"),
    udid: z.string().regex(simulatorUdid),
    state: z.string(),
  }),
  z.object({ kind: z.literal("physical"), udid: z.string().regex(physicalUdid), name: z.string() }),
]);
type IosDevice = z.infer<typeof iosDevice>;
type Device = IosDevice | string;
const simulatorPin = (udid: string): IosDevice => ({ kind: "simulator", udid, state: "Unknown" });
interface SelectedDevice {
  device?: Device;
}
type DriveSelection = SelectedDevice &
  (
    | { kind: "empty" }
    | { kind: "reserved"; buildId: string }
    | { kind: "published"; artifact: Artifact }
  );

function decodeSelection({
  device,
  artifact,
  buildId,
}: z.infer<typeof savedBuild> & SelectedDevice): DriveSelection {
  if (artifact) return { device, kind: "published", artifact };
  if (buildId) return { device, kind: "reserved", buildId };
  return { device, kind: "empty" };
}

const stateSchema = z.object({
  ios: savedBuild
    .extend({
      device: z.union([iosDevice, z.string().regex(simulatorUdid).transform(simulatorPin)]),
    })
    .transform(decodeSelection)
    .optional(),
  android: savedBuild
    .extend({ device: z.string().min(1) })
    .transform(decodeSelection)
    .optional(),
  macos: savedBuild.transform(decodeSelection).optional(),
});
type DriveState = z.infer<typeof stateSchema>;
type DriveEvent =
  | { kind: "select"; device: Device; explicit: boolean }
  | { kind: "start"; device?: Device; buildId: string }
  | { kind: "finish"; buildId: string; artifact: Artifact };

function reduceDrive(
  saved: DriveSelection | undefined,
  event: DriveEvent,
): DriveSelection | undefined {
  const current = saved?.device;
  switch (event.kind) {
    case "select": {
      if ((current && !event.explicit) || isDeepStrictEqual(current, event.device)) return saved;
      const compatible =
        typeof event.device === "string" ||
        (typeof current !== "string" && current?.kind === event.device.kind);
      return compatible && saved
        ? { ...saved, device: event.device }
        : { kind: "empty", device: event.device };
    }
    case "start":
      return { kind: "reserved", device: current ?? event.device, buildId: event.buildId };
    case "finish":
      return saved?.kind === "reserved" && saved.buildId === event.buildId
        ? { kind: "published", device: current, artifact: event.artifact }
        : saved;
  }
}

type Runner = (argv: string[], cwd: string, timeout?: number) => string;
interface WaitProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: (signal: "SIGKILL") => void;
}
type Spawner = (argv: string[], cwd: string) => WaitProcess;
interface Options {
  cwd?: string;
  home?: string;
  run?: Runner;
  spawn?: Spawner;
  print?: (text: string) => void;
}

const CONFIG = join(".claude", "drive.json");
const BUILD_OUTPUT = join(".claude", "drive-build");
const ignored = new Set(["build", "DerivedData", "Pods", "node_modules", "vendor"]);
const buildFile = /^build\.gradle(?:\.kts)?$/;
const signingFailure =
  /requires a development team|no profiles? for |no (?:matching )?provisioning profiles?|provisioning profile.*(?:doesn.t|does not|not found)|no signing certificate/i;

function commandEnv(argv: string[]) {
  if (argv[0] === "agent-device" && argv[argv.lastIndexOf("--platform") + 1] === "macos")
    return { ...process.env, AGENT_DEVICE_MACOS_APP_BACKEND: "native" };
  return process.env;
}

function runCommand(argv: string[], cwd: string, timeout?: number): string {
  const result = Bun.spawnSync(argv, {
    cwd,
    env: commandEnv(argv),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  const stdout = result.stdout.toString().trimEnd();
  if (result.success) return stdout;
  const output = result.stderr.toString().trim() || stdout;
  if (argv[0] === "agent-device" && argv[argv.lastIndexOf("--platform") + 1] === "macos") {
    const permission = macosPermissionError(`${stdout}\n${output}`);
    if (permission) throw permission;
  }
  const lines = output.split("\n").filter(Boolean);
  const signingDetail =
    argv[0] === "xcodebuild" && argv.includes("iphoneos")
      ? `${stdout}\n${output}`.split("\n").find((line) => signingFailure.test(line))
      : undefined;
  const detail =
    signingDetail ?? lines.find((line) => /\berror:|^adb:|^Error:/.test(line)) ?? lines.at(-1);
  throw new Error(
    `${basename(argv[0] ?? "command")} failed${detail ? `: ${detail.trim()}` : ` (exit ${result.exitCode})`}`,
  );
}

const spawnWait: Spawner = (argv, cwd) =>
  Bun.spawn(argv, { cwd, env: commandEnv(argv), stdout: "pipe", stderr: "pipe" });

function macosPermissionError(detail: string): Error | undefined {
  const permission =
    /screen[ -]recording (?:permission|access)|could not create image from (?:display|window)/i.test(
      detail,
    )
      ? "Screen Recording"
      : /accessibility (?:permission|access)|assistive access|axError["':=\s]+-25211|kAXErrorAPIDisabled/i.test(
            detail,
          )
        ? "Accessibility"
        : undefined;
  if (permission)
    return new Error(
      `Grant ${permission} permission to your terminal app in System Settings > Privacy & Security > ${permission}, then retry.`,
    );
}

function parseJson(text: string): unknown {
  return JSON.parse(text);
}

function readJson(path: string): unknown {
  return parseJson(readFileSync(path, "utf8"));
}

function readConfig(path: string): Config {
  const result = configSchema.safeParse(readJson(path));
  if (!result.success)
    throw new Error(
      `invalid ${path}: ${result.error.issues.map((issue) => issue.path.join(".") || "config").join(", ")}`,
    );
  return result.data;
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    if (entry.isFile()) yield path;
  }
}

function unique<T>(items: T[], what: string): T | undefined {
  if (items.length > 1)
    throw new Error(`multiple ${what} found; set the desired project facts in ${CONFIG}`);
  return items[0];
}

const xcodegenSchema = z.object({
  name: z.string().min(1),
  options: z.object({ bundleIdPrefix: z.string().optional() }).optional(),
  schemes: z
    .record(
      z.string(),
      z.object({
        build: z.object({ targets: z.record(z.string(), z.unknown()) }).optional(),
      }),
    )
    .optional(),
  targets: z.record(
    z.string(),
    z.object({
      type: z.string().optional(),
      platform: z.union([z.string(), z.array(z.string())]).optional(),
      settings: z
        .object({
          PRODUCT_BUNDLE_IDENTIFIER: z.string().optional(),
          base: z.object({ PRODUCT_BUNDLE_IDENTIFIER: z.string().optional() }).optional(),
        })
        .optional(),
    }),
  ),
});

const buildSettings = z.array(
  z.object({
    target: z.string().optional(),
    buildSettings: z.object({
      PRODUCT_BUNDLE_IDENTIFIER: z.string().optional(),
      WRAPPER_EXTENSION: z.string().optional(),
      TARGET_BUILD_DIR: z.string().optional(),
      FULL_PRODUCT_NAME: z.string().optional(),
    }),
  }),
);

function xcodeSettings(run: Runner, cwd: string, args: string[]) {
  return buildSettings
    .parse(parseJson(run(["xcodebuild", ...args, "-showBuildSettings", "-json"], cwd)))
    .filter(({ buildSettings }) => buildSettings.WRAPPER_EXTENSION === "app");
}

function detectIos(root: string, run: Runner): Config["ios"] {
  const dirs = [join(root, "ios"), root].filter(
    (dir) => existsSync(dir) && statSync(dir).isDirectory(),
  );
  const specs = dirs
    .flatMap((dir) => ["project.yml", "project.yaml"].map((name) => join(dir, name)))
    .filter((path) => existsSync(path));
  const spec = unique(specs, "XcodeGen specs");
  let facts: IosConfig;
  let sourceDir: string;
  if (spec) {
    sourceDir = dirname(spec);
    const model = xcodegenSchema.parse(Bun.YAML.parse(readFileSync(spec, "utf8")));
    const apps = Object.entries(model.targets).filter(
      ([, target]) =>
        target.type === "application" &&
        (typeof target.platform === "string"
          ? target.platform === "iOS"
          : target.platform?.includes("iOS")),
    );
    const app = apps.find(([name]) => name === model.name) ?? unique(apps, "iOS app targets");
    if (!app) throw new Error(`no iOS application target in ${relative(root, spec)}`);
    const [target, settings] = app;
    const bundleId =
      settings.settings?.base?.PRODUCT_BUNDLE_IDENTIFIER ??
      settings.settings?.PRODUCT_BUNDLE_IDENTIFIER ??
      (model.options?.bundleIdPrefix && `${model.options.bundleIdPrefix}.${target}`);
    if (!bundleId) throw new Error(`no bundle ID for ${target}; set ios.bundleId in ${CONFIG}`);
    const schemes = Object.entries(model.schemes ?? {}).filter(([, scheme]) =>
      Object.hasOwn(scheme.build?.targets ?? {}, target),
    );
    const scheme =
      schemes.find(([name]) => name === target) ?? unique(schemes, "schemes for the iOS app");
    facts = { spec: relative(root, spec), scheme: scheme?.[0] ?? target, bundleId };
  } else {
    const projects = dirs.flatMap((dir) =>
      readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcodeproj"))
        .map((entry) => join(dir, entry.name)),
    );
    const project = unique(projects, "Xcode projects");
    if (!project) return;
    sourceDir = dirname(project);
    const baseArgs = ["-project", project];
    const listing = z
      .object({ project: z.object({ schemes: z.array(z.string()).optional() }) })
      .parse(parseJson(run(["xcodebuild", ...baseArgs, "-list", "-json"], sourceDir)));
    const schemes = listing.project.schemes ?? [];
    const preferred = basename(project, ".xcodeproj");
    const candidates = schemes.includes(preferred)
      ? [preferred, ...schemes.filter((scheme) => scheme !== preferred)]
      : schemes;
    const apps = [];
    for (const scheme of candidates) {
      const settings = xcodeSettings(run, sourceDir, [
        ...baseArgs,
        "-scheme",
        scheme,
        "-configuration",
        "Debug",
        "-sdk",
        "iphonesimulator",
      ]);
      const app =
        settings.find(({ target }) => target === scheme) ??
        unique(settings, "app targets in the Xcode scheme");
      const bundleId = app?.buildSettings.PRODUCT_BUNDLE_IDENTIFIER;
      if (!bundleId) continue;
      apps.push({ project: relative(root, project), scheme, bundleId });
      if (scheme === preferred) break;
    }
    const app = unique(apps, "Xcode app schemes");
    if (!app) throw new Error(`no iOS app scheme with a bundle ID in ${relative(root, project)}`);
    facts = app;
  }
  const subsystems = new Set<string>();
  for (const dir of new Set([sourceDir, join(root, "shared")])) {
    if (!existsSync(dir)) continue;
    for (const path of files(dir)) {
      if (!path.endsWith(".swift")) continue;
      const matches = readFileSync(path, "utf8").matchAll(
        /\bLogger\s*\(\s*subsystem:\s*"([^"\\]+)"/g,
      );
      for (const [, subsystem] of matches) {
        if (subsystem) subsystems.add(subsystem);
      }
    }
  }
  const logSubsystem = subsystems.has(facts.bundleId)
    ? facts.bundleId
    : subsystems.size === 1
      ? [...subsystems][0]
      : undefined;
  return configSchema.shape.ios.parse({ ...facts, logSubsystem });
}

function detectAndroid(root: string): Config["android"] {
  const dirs = [join(root, "android"), root].filter((dir) =>
    ["settings.gradle", "settings.gradle.kts", "gradlew", "build.gradle", "build.gradle.kts"].some(
      (name) => existsSync(join(dir, name)),
    ),
  );
  const dir = unique(dirs, "Gradle projects");
  if (!dir) return;
  const apps = [];
  for (const path of files(dir)) {
    if (!buildFile.test(basename(path))) continue;
    const applicationId = readFileSync(path, "utf8").match(
      /(?:^|[;{])[\t ]*applicationId\s*(?:=\s*)?["']([^"']+)["']/m,
    )?.[1];
    if (!applicationId) continue;
    const moduleDir = relative(dir, dirname(path));
    const module = moduleDir ? `:${moduleDir.split(sep).join(":")}` : "";
    apps.push({ gradleDir: relative(root, dir) || ".", module, applicationId });
  }
  return unique(apps, "Gradle app modules");
}

export function driveStatePath(root: string, home = homedir()): string {
  const key = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return join(home, ".claude", "state", "drive", `${key}.json`);
}

function androidTool(tool: string): string {
  const sdk =
    process.env.ANDROID_HOME ||
    process.env.ANDROID_SDK_ROOT ||
    "/opt/homebrew/share/android-commandlinetools";
  return join(sdk, tool === "adb" ? "platform-tools" : "emulator", tool);
}

function simctl(run: Runner, root: string, ...args: string[]): string {
  return run(["xcrun", "simctl", ...args], root);
}

function simulators(run: Runner, root: string) {
  const entry = z.object({ udid: z.string(), name: z.string(), state: z.string() });
  const result = z
    .object({ devices: z.record(z.string(), z.array(entry)) })
    .parse(parseJson(simctl(run, root, "list", "devices", "available", "-j")));
  return Object.entries(result.devices)
    .filter(([runtime]) => runtime.includes(".iOS-"))
    .flatMap(([, devices]) => devices);
}

const deviceHardware = z.object({
  udid: z.string().optional(),
  platform: z.string().optional(),
  deviceType: z.string().optional(),
  reality: z.string().optional(),
});
const deviceName = z.object({ name: z.string().optional() });
const deviceConnection = z.object({
  state: z.string().optional(),
  pairingState: z.string().optional(),
  transportType: z.string().optional(),
});
const coreDeviceList = z.object({
  result: z.object({
    devices: z.array(
      z.object({
        properties: z
          .object({
            hardware: deviceHardware.optional(),
            device: deviceName.optional(),
            connection: deviceConnection.optional(),
            state: deviceConnection.optional(),
          })
          .optional(),
        hardwareProperties: deviceHardware.optional(),
        deviceProperties: deviceName.optional(),
        connectionProperties: deviceConnection.optional(),
      }),
    ),
  }),
});

function physicalDevices(
  run: Runner,
  root: string,
): Array<Extract<IosDevice, { kind: "physical" }>> {
  const temp = mkdtempSync(join(tmpdir(), "drive-devices-"));
  try {
    const path = join(temp, "devices.json");
    run(["xcrun", "devicectl", "list", "devices", "--json-output", path], root);
    const { result } = coreDeviceList.parse(readJson(path));
    return result.devices.flatMap(
      ({ properties, hardwareProperties, deviceProperties, connectionProperties }) => {
        const hardware = properties?.hardware ?? hardwareProperties;
        const connection = properties?.connection;
        const udid = hardware?.udid;
        const name = properties?.device?.name ?? deviceProperties?.name ?? "iPhone";
        const pairing =
          connection?.pairingState ??
          properties?.state?.pairingState ??
          connectionProperties?.pairingState;
        const transport = connection?.transportType ?? connectionProperties?.transportType;
        const state = (connection?.state ?? connectionProperties?.state)?.toLowerCase();
        if (
          !udid ||
          !physicalUdid.test(udid) ||
          hardware?.platform?.toLowerCase() !== "ios" ||
          hardware.deviceType?.toLowerCase() !== "iphone" ||
          (hardware.reality !== undefined && hardware.reality.toLowerCase() !== "physical") ||
          pairing !== "paired" ||
          transport !== "wired" ||
          (state !== undefined &&
            state !== "connected" &&
            state !== "disconnected" &&
            !/^available(?:$| \(paired\)$)/.test(state))
        )
          return [];
        return [{ kind: "physical", udid, name }];
      },
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function selectIosDevice(
  run: Runner,
  root: string,
  print: (text: string) => void,
  showList = false,
  pinned?: IosDevice,
): IosDevice {
  const sims = simulators(run, root);
  const phones = physicalDevices(run, root);
  const booted = sims.filter(({ state }) => state === "Booted");
  const [sim] = booted;
  const [phone] = phones;
  const selected =
    pinned ??
    (booted.length === 1 && sim
      ? { kind: "simulator" as const, udid: sim.udid, state: sim.state }
      : booted.length === 0 && phones.length === 1
        ? phone
        : undefined);
  if (showList || !selected) {
    const rows = [
      ...sims.map(({ udid, name, state }) => `${udid}  ${name} (simulator, ${state})`),
      ...phones.map(({ udid, name }) => `${udid}  ${name} (physical, USB)`),
    ];
    print(rows.join("\n") || "No iOS simulators or paired USB iPhones available.");
  }
  if (!selected) throw new Error("choose a device with drive device ios <UDID>");
  return selected;
}

function pinIosDevice(udid: string, run: Runner, root: string): IosDevice {
  if (simulatorUdid.test(udid)) return simulatorPin(udid);
  if (!physicalUdid.test(udid)) throw new Error(`invalid ios device identifier: ${udid}`);
  const phone = physicalDevices(run, root).find(
    (device) => device.udid.toLowerCase() === udid.toLowerCase(),
  );
  if (!phone)
    throw new Error(
      `drive device ios: iPhone ${udid} is unavailable. Connect it over USB and trust this Mac.`,
    );
  return phone;
}

function emulators(run: Runner, root: string) {
  const output = run([androidTool("adb"), "devices"], root);
  return [...output.matchAll(/^(emulator-\d+)\s+device\s*$/gm)].flatMap(([, serial]) =>
    serial ? [serial] : [],
  );
}

function defaultDevice(
  platform: MobilePlatform,
  run: Runner,
  root: string,
  print: Options["print"] = console.log,
): Device {
  if (platform === "ios") return selectIosDevice(run, root, print);
  const running = emulators(run, root);
  if (running.length === 1 && running[0]) return running[0];
  print(`Running emulators: ${running.join(", ") || "none"}`);
  const avds = run([androidTool("emulator"), "-list-avds"], root);
  print(`Available AVDs: ${avds.replaceAll("\n", ", ") || "none"}`);
  throw new Error("choose a device with drive device android <serial|avd>");
}

function agentFlags(platform: Platform, device: Device | undefined, run: Runner, root: string) {
  const flags = ["--platform", platform];
  if (platform === "macos") return flags;
  if (!device) throw new Error(`no ${platform} device selected`);
  return typeof device === "string"
    ? [...flags, "--serial", androidSerial(device, run, root, false)]
    : [...flags, "--udid", device.udid];
}

function runAgentDevice(root: string, platform: Platform, args: string[], run: Runner): string {
  try {
    return run(["agent-device", ...args], root);
  } catch (error) {
    if (platform === "macos" && error instanceof Error)
      throw macosPermissionError(error.message) ?? error;
    throw error;
  }
}

function openApp(
  root: string,
  config: Config,
  platform: Platform,
  flags: string[],
  run: Runner,
  bundleId?: string,
) {
  const app =
    bundleId ??
    (platform === "macos"
      ? (config.macos?.bundleId ?? config.macos?.appName)
      : platform === "ios"
        ? config.ios?.bundleId
        : config.android?.applicationId);
  if (!app) throw new Error(`${platform} is not configured in ${CONFIG}`);
  return runAgentDevice(
    root,
    platform,
    ["open", app, ...flags, ...(platform === "macos" ? ["--surface", "app"] : ["--foreground"])],
    run,
  );
}

function androidSerial(device: string, run: Runner, root: string, boot: boolean): string {
  const adb = androidTool("adb");
  const find = () =>
    emulators(run, root).find((serial) => {
      if (serial === device) return true;
      if (/^emulator-\d+$/.test(device)) return false;
      return run([adb, "-s", serial, "emu", "avd", "name"], root).split("\n")[0]?.trim() === device;
    });
  const running = find();
  if (running) return running;
  if (boot && !/^emulator-\d+$/.test(device)) {
    run(["agent-device", "boot", "--platform", "android", "--device", device], root);
    const booted = find();
    if (booted) return booted;
  }
  throw new Error(
    `Android emulator ${device} is unavailable; choose one with drive device android <serial|avd>`,
  );
}

function androidModuleDir(root: string, config: z.infer<typeof androidConfig>): string {
  return join(root, config.gradleDir, ...config.module.split(":").filter(Boolean));
}

function inputDirectory(root: string, config: BuildConfig): string {
  return "module" in config
    ? androidModuleDir(root, config)
    : dirname(join(root, "spec" in config ? config.spec : config.project));
}

function inputFingerprint(
  root: string,
  config: BuildConfig,
  sourceRoot = inputDirectory(root, config),
): string {
  const android = "module" in config;
  const configPath = join(root, CONFIG);
  const driveOutput = join(root, BUILD_OUTPUT);
  const moduleOutput = join(sourceRoot, "build");
  function* inputs(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (
        entry.name === ".git" ||
        path === configPath ||
        path === driveOutput ||
        (entry.isDirectory() &&
          (android
            ? path === moduleOutput
            : entry.name === "build" || entry.name === "DerivedData"))
      )
        continue;
      if (entry.isDirectory()) yield* inputs(path);
      else if (entry.isFile() || entry.isSymbolicLink()) yield relative(sourceRoot, path);
    }
  }
  const hash = createHash("sha256");
  for (const path of [...inputs(sourceRoot)].sort()) {
    const { size, mtimeMs } = lstatSync(join(sourceRoot, path));
    hash.update(JSON.stringify([path, size, mtimeMs]));
  }
  return hash.digest("hex");
}

function buildXcode(
  root: string,
  config: XcodeConfig,
  platform: "ios" | "macos",
  device: IosDevice | undefined,
  run: Runner,
) {
  let project: string;
  if ("spec" in config) {
    const spec = join(root, config.spec);
    const { name } = xcodegenSchema
      .pick({ name: true })
      .parse(Bun.YAML.parse(readFileSync(spec, "utf8")));
    project = join(dirname(spec), `${name}.xcodeproj`);
    run(["xcodegen", "generate", "--spec", spec], dirname(spec));
  } else {
    project = join(root, config.project);
  }
  const args = [
    "-project",
    project,
    "-scheme",
    config.scheme,
    "-configuration",
    "Debug",
    "-destination",
    device?.kind === "physical"
      ? `id=${device.udid}`
      : platform === "macos"
        ? "platform=macOS"
        : `platform=iOS Simulator,id=${device?.udid}`,
    "-derivedDataPath",
    join(root, BUILD_OUTPUT, platform),
    ...(device?.kind === "physical" ? ["-sdk", "iphoneos", "-allowProvisioningUpdates"] : []),
  ];
  const fingerprint = inputFingerprint(root, config);
  let apps: ReturnType<typeof xcodeSettings>;
  try {
    run(["xcodebuild", ...args, "-quiet", "build"], dirname(project));
    apps = xcodeSettings(run, dirname(project), args);
  } catch (error) {
    if (device?.kind === "physical" && error instanceof Error && signingFailure.test(error.message))
      throw new Error(
        "drive build ios: set the development team in Xcode under Signing & Capabilities.",
      );
    throw error;
  }
  const name = "appName" in config ? config.appName : undefined;
  const settings = unique(
    apps.filter(({ buildSettings }) =>
      config.bundleId
        ? buildSettings.PRODUCT_BUNDLE_IDENTIFIER === config.bundleId
        : buildSettings.FULL_PRODUCT_NAME === `${name}.app`,
    ),
    "built apps matching the configuration",
  )?.buildSettings;
  if (!settings?.TARGET_BUILD_DIR || !settings.FULL_PRODUCT_NAME)
    throw new Error(`build did not report an app for ${config.bundleId ?? name}`);
  return { product: join(settings.TARGET_BUILD_DIR, settings.FULL_PRODUCT_NAME), fingerprint };
}

function buildAndroid(root: string, config: NonNullable<Config["android"]>, run: Runner) {
  const gradleDir = join(root, config.gradleDir);
  const wrapper = join(gradleDir, "gradlew");
  const variant = config.variant ?? "debug";
  const task = `assemble${variant.charAt(0).toUpperCase()}${variant.slice(1)}`;
  const fingerprint = inputFingerprint(root, config);
  run(
    [existsSync(wrapper) ? wrapper : "gradle", `${config.module}:${task}`, "--console=plain"],
    gradleDir,
  );
  const apkDir = join(
    androidModuleDir(root, config),
    "build",
    "outputs",
    "apk",
    variant === "debug" ? "" : variant.slice(0, -"Debug".length),
    "debug",
  );
  const metadataSchema = z.object({
    applicationId: z.string(),
    variantName: z.string(),
    elements: z.array(z.object({ outputFile: z.string(), filters: z.array(z.unknown()) })),
  });
  const path = join(apkDir, "output-metadata.json");
  const metadata = existsSync(path) ? metadataSchema.parse(readJson(path)) : undefined;
  const outputs =
    metadata?.variantName === variant && metadata.applicationId === config.applicationId
      ? metadata.elements
          .filter(({ filters }) => !filters.length)
          .map(({ outputFile }) => join(apkDir, outputFile))
      : [];
  const product = unique(outputs, "matching debug APKs");
  if (!product)
    throw new Error(
      `build did not produce a universal debug APK for ${config.applicationId}; check android.applicationId in ${CONFIG}`,
    );
  return { product, fingerprint };
}

function launch(
  root: string,
  config: Config,
  device: Device,
  product: string,
  run: Runner,
): string {
  if (typeof device !== "string") {
    if (!config.ios) throw new Error("iOS is not configured");
    const { udid } = device;
    const { bundleId } = config.ios;
    if (device.kind === "physical") {
      const argv = ["xcrun", "devicectl", "device"];
      run([...argv, "install", "app", "--device", udid, product], root);
      run([...argv, "process", "launch", "--device", udid, "--terminate-existing", bundleId], root);
    } else {
      const target = simulators(run, root).find((sim) => sim.udid === udid);
      if (!target)
        throw new Error(
          `iOS simulator ${udid} is unavailable; choose one with drive device ios <UDID>`,
        );
      if (target.state === "Shutdown") simctl(run, root, "boot", udid);
      if (target.state !== "Booted") simctl(run, root, "bootstatus", udid, "-b");
      simctl(run, root, "install", udid, product);
      simctl(run, root, "launch", udid, bundleId);
    }
    return `agent-device open ${bundleId} --platform ios --udid ${udid} --foreground`;
  }
  if (!config.android) throw new Error("Android is not configured");
  const id = config.android.applicationId;
  const serial = androidSerial(device, run, root, true);
  const adb = [androidTool("adb"), "-s", serial];
  run([...adb, "install", "-r", product], root);
  const intent = ["-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER"];
  const component = run(
    [...adb, "shell", "cmd", "package", "resolve-activity", "--brief", ...intent, id],
    root,
  )
    .split("\n")
    .at(-1)
    ?.trim();
  if (!component?.startsWith(`${id}/`) || !/^[\w.-]+\/[\w.$-]+$/.test(component)) {
    throw new Error(`no Android launcher activity found for ${id}`);
  }
  const output = run(
    [...adb, "shell", "am", "start", "-W", ...intent, "-n", component.replaceAll("$", "\\$")],
    root,
  );
  const error = output.split("\n").find((line) => /^(?:Error|Status: (?!ok))/.test(line));
  if (error) throw new Error(error);
  return `agent-device open ${id} --platform android --serial ${serial} --foreground`;
}

function macosLogCommand(config: MacosConfig, since: string | undefined, debug: boolean): string[] {
  const { bundleId, appName, processName, logSubsystem } = config;
  const subsystem = logSubsystem ?? bundleId;
  const process = processName ?? appName ?? bundleId?.split(".").at(-1);
  const predicate = [
    subsystem && `subsystem == ${JSON.stringify(subsystem)}`,
    process && `process == ${JSON.stringify(process)}`,
  ]
    .filter(Boolean)
    .join(" OR ");
  return [
    "/usr/bin/log",
    ...(since === undefined
      ? ["stream", "--level", debug ? "debug" : "info"]
      : ["show", "--info", ...(debug ? ["--debug"] : [])]),
    "--style",
    "compact",
    "--predicate",
    predicate,
    ...(since === undefined ? [] : ["--last", since]),
  ];
}

function iosLogFilters(config: IosConfig | undefined, debug: boolean): string[] {
  const subsystem = config?.logSubsystem;
  if (!subsystem) throw new Error(`set ios.logSubsystem in ${CONFIG} to select app logs`);
  const predicate = `subsystem == "${subsystem.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return [...(debug ? ["--debug"] : []), "--style", "compact", "--predicate", predicate];
}

function iosLogCommand(
  config: IosConfig | undefined,
  device: string,
  since: string | undefined,
  debug: boolean,
): string[] {
  return [
    "xcrun",
    "simctl",
    "spawn",
    device,
    "log",
    ...(since === undefined ? ["stream", "--level", "info"] : ["show", "--info"]),
    ...iosLogFilters(config, debug),
    ...(since === undefined ? [] : ["--last", since]),
  ];
}

function physicalLogs(
  root: string,
  config: IosConfig | undefined,
  udid: string,
  since: string,
  debug: boolean,
  run: Runner,
): string {
  const filters = iosLogFilters(config, debug);
  const temp = mkdtempSync(join(tmpdir(), "drive-logs-"));
  const archive = join(temp, "device.logarchive");
  try {
    try {
      run(
        ["/usr/bin/log", "collect", "--device-udid", udid, "--last", since, "--output", archive],
        root,
      );
    } catch (error) {
      throw new Error(
        `drive logs ios: log collect failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return run(["/usr/bin/log", "show", "--archive", archive, "--info", ...filters], root);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function androidLogSource(
  root: string,
  config: Config,
  device: string,
  live: boolean,
  run: Runner,
) {
  if (!config.android) throw new Error("Android is not configured");
  const serial = androidSerial(device, run, root, false);
  const adb = [androidTool("adb"), "-s", serial];
  const start = live ? run([...adb, "shell", "date", "+%s.%N"], root).trim() : "";
  if (live && !/^\d+\.\d{9}$/.test(start))
    throw new Error("could not read the Android emulator clock");

  const id = config.android.applicationId;
  let user = "";
  try {
    user = run([...adb, "shell", "am", "get-current-user"], root).trim();
  } catch {}
  const listPackages = [
    ...adb,
    "shell",
    "pm",
    "list",
    "packages",
    "-U",
    ...(/^\d+$/.test(user) ? ["--user", user] : []),
  ];
  const packageRow = /^package:(\S+)\s+uid:(\d+(?:,\d+)*)\s*$/gm;
  const uids = new Set<number>();
  for (const [, name, values] of run([...listPackages, id], root).matchAll(packageRow)) {
    if (name !== id || !values) continue;
    for (const value of values.split(",")) uids.add(Number(value));
  }
  if (!uids.size) throw new Error(`${id} is not installed; run drive launch android`);

  const siblings = new Set<string>();
  for (const [, name, values] of run(listPackages, root).matchAll(packageRow)) {
    if (name && name !== id && values?.split(",").some((value) => uids.has(Number(value))))
      siblings.add(name);
  }
  let pids: Set<string> | undefined;
  if (siblings.size) {
    console.warn(
      `drive: ${id} shares its UID with ${[...siblings].join(", ")}; following its current processes only`,
    );
    let current = "";
    try {
      current = run([...adb, "shell", "pidof", id], root).trim();
    } catch (error) {
      if (!(error instanceof Error && error.message === "adb failed (exit 1)")) throw error;
    }
    if (!/^\d+(?:\s+\d+)*$/.test(current))
      throw new Error(`${id} is not running; run drive launch android`);
    pids = new Set(current.split(/\s+/));
  }

  const argv = [
    ...adb,
    "logcat",
    ...(live ? ["-T", start] : ["-d"]),
    "-v",
    "threadtime",
    "-v",
    "epoch",
    "-v",
    "uid",
  ];
  function appEntries(lines: string[]) {
    return lines.flatMap((line) => {
      const [, time, uid, user, app, pid] =
        line.match(/^\s*(\d{9,}\.\d+)\s+(\d+|u(\d+)_a(\d+))\s+(\d+)\s+\d+\s+[VDIWEFS]\s/) ?? [];
      if (!time || !uid || (pids && !pids.has(pid ?? ""))) return [];
      const appUid =
        user === undefined ? Number(uid) : 100_000 * Number(user) + 10_000 + Number(app);
      return uids.has(appUid) ? [{ line, epoch: Number(time) }] : [];
    });
  }
  return { argv, appEntries };
}

function logs(
  root: string,
  config: Config,
  platform: Platform,
  device: Device | undefined,
  since: string,
  debug: boolean,
  run: Runner,
): string {
  const duration = since.match(/^(\d+)([smhd])$/);
  const units = { s: 1, m: 60, h: 3600, d: 86400 };
  const unit = duration?.[2];
  if (!duration || (unit !== "s" && unit !== "m" && unit !== "h" && unit !== "d"))
    throw new Error("--since expects a duration such as 5m");
  const cutoff = Date.now() / 1000 - Number(duration[1]) * units[unit];
  if (platform === "macos" && config.macos)
    return run(macosLogCommand(config.macos, since, debug), root);
  if (!device) throw new Error(`no ${platform} device selected`);
  if (typeof device !== "string")
    return device.kind === "physical"
      ? physicalLogs(root, config.ios, device.udid, since, debug, run)
      : run(iosLogCommand(config.ios, device.udid, since, debug), root);
  const { argv, appEntries } = androidLogSource(root, config, device, false, run);
  return appEntries(run(argv, root).split("\n"))
    .filter(({ epoch }) => epoch >= cutoff)
    .sort((a, b) => a.epoch - b.epoch)
    .map(({ line }) => line)
    .join("\n");
}

async function matchingLog(
  child: WaitProcess,
  worker: Worker,
  selectLines?: (lines: string[]) => string[],
): Promise<string> {
  const stderr = new Response(child.stderr).text().catch(() => "");
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const matchLines = (lines: string[]) => {
    if (selectLines && lines.length) lines = selectLines(lines);
    if (!lines.length) return;
    return new Promise<string | undefined>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.postMessage(lines);
    }).finally(() => {
      worker.removeAllListeners("message");
      worker.removeAllListeners("error");
    });
  };
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      const match = await matchLines(lines);
      if (match !== undefined) return match;
    }
    const last = pending + decoder.decode();
    const match = last && (await matchLines([last]));
    if (last && match !== undefined) return match;
    const [exit, error] = await Promise.all([child.exited, stderr]);
    throw new Error(`log stream ended (exit ${exit})${error.trim() ? `: ${error.trim()}` : ""}`);
  } finally {
    void reader.cancel().catch(() => {});
  }
}

const waitError = z.object({
  error: z.object({ message: z.string(), details: z.object({ reason: z.string() }).optional() }),
});
const waitTimeouts = new Set([
  "wait_capture_stalled",
  "wait_deadline_exceeded",
  "wait_target_absent",
  "wait_target_present",
]);

async function waitFor(
  root: string,
  config: Config,
  platform: Platform,
  selectedDevice: Device | undefined,
  [mode, target, extra]: string[],
  duration: string,
  { run, spawn, print }: { run: Runner; spawn: Spawner; print: (text: string) => void },
): Promise<void> {
  const gone = mode === "gone";
  const log = mode === "log";
  const condition = gone || log ? target : mode;
  if (!condition || extra !== undefined || (!gone && !log && target !== undefined))
    throw new Error(
      `usage: drive wait <selector>|gone <selector>|log <pattern> [--platform ${platformChoices}] [--timeout 30s]`,
    );
  const parts = duration.match(/^(\d+)(ms|s)?$/);
  const timeout = Number(parts?.[1]) * (parts?.[2] === "ms" ? 1 : 1000);
  if (!(timeout > 0 && timeout <= 2_147_483_647))
    throw new Error("--timeout expects a positive duration such as 30s, 500ms or 30");
  // agent-device treats a bare duration or `stable` as a sleep, not a selector.
  if (!log && /^(?:\d+(?:ms|s)?|stable)$/.test(condition))
    throw new Error(`drive wait expects a selector such as 'id="done"', not ${condition}`);
  const pattern = log ? new RegExp(condition) : undefined;
  const what = gone ? `${condition} to disappear` : log ? `log /${condition}/` : condition;
  const timedOut = new Error(`timed out after ${duration} waiting for ${what}`);
  const deadline = performance.now() + timeout;
  const remaining = () => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw timedOut;
    return ms;
  };
  const boundedRun: Runner = (argv, cwd) => {
    try {
      return run(argv, cwd, remaining());
    } finally {
      remaining();
    }
  };
  const device =
    platform === "macos"
      ? undefined
      : (selectedDevice ?? defaultDevice(platform, boundedRun, root, print));
  if (log && typeof device !== "string" && device?.kind === "physical")
    throw new Error(
      "drive wait log is unsupported on physical iPhones because device logs must be collected into an archive. Use drive logs ios.",
    );
  const children: WaitProcess[] = [];
  let worker: Worker | undefined;
  const start = (argv: string[]) => {
    remaining();
    const child = spawn(argv, root);
    children.push(child);
    return child;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const delay = remaining();
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timedOut), delay);
    });
    if (pattern) {
      if (platform !== "macos" && !device) throw new Error(`no ${platform} device selected`);
      const android =
        typeof device === "string"
          ? androidLogSource(root, config, device, true, boundedRun)
          : undefined;
      const child = start(
        android?.argv ??
          (platform === "macos" && config.macos
            ? macosLogCommand(config.macos, undefined, false)
            : iosLogCommand(
                config.ios,
                typeof device === "string" ? device : (device?.udid ?? ""),
                undefined,
                false,
              )),
      );
      // A backtracking RegExp must not block the deadline that kills the stream.
      worker = new Worker(import.meta.path, { workerData: pattern.source });
      worker.unref();
      const match = await Promise.race([
        matchingLog(
          child,
          worker,
          android && ((lines) => android.appEntries(lines).map(({ line }) => line)),
        ),
        expired,
      ]);
      remaining();
      print(match);
    } else {
      const flags = agentFlags(platform, device, boundedRun, root);
      const child = start([
        "agent-device",
        "wait",
        ...(gone ? ["absent"] : []),
        condition,
        String(remaining()),
        ...flags,
        "--json",
      ]);
      const [exit, stdout, stderr] = await Promise.race([
        Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]),
        expired,
      ]);
      remaining();
      if (exit !== 0) {
        const output = stdout.trim() || stderr.trim();
        let error: z.infer<typeof waitError>["error"] | undefined;
        try {
          error = waitError.safeParse(parseJson(output)).data?.error;
        } catch (cause) {
          if (!(cause instanceof SyntaxError)) throw cause;
        }
        if (platform === "macos") {
          const permission = macosPermissionError(`${stdout}\n${stderr}`);
          if (permission) throw permission;
        }
        if (error?.details && waitTimeouts.has(error.details.reason)) throw timedOut;
        throw new Error(error?.message || output || `agent-device failed (exit ${exit})`);
      }
    }
  } finally {
    clearTimeout(timer);
    for (const child of children) child.kill("SIGKILL");
    if (worker) void worker.terminate();
  }
}

function projectRoot(cwd: string, project?: string): string {
  if (project) return realpathSync(resolve(cwd, project));
  let dir = realpathSync(cwd);
  while (!existsSync(join(dir, CONFIG)) && dirname(dir) !== dir) dir = dirname(dir);
  return existsSync(join(dir, CONFIG)) ? dir : realpathSync(cwd);
}

export function drive(
  args: string[],
  {
    cwd = process.cwd(),
    home = homedir(),
    run = runCommand,
    spawn = spawnWait,
    print = console.log,
  }: Options = {},
): void | Promise<void> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
      since: { type: "string" },
      grep: { type: "string" },
      debug: { type: "boolean" },
      platform: { type: "string" },
      timeout: { type: "string" },
    },
  });
  const [command, platformArg, requestedDevice, extra] = positionals;
  if (
    command !== "init" &&
    command !== "device" &&
    command !== "build" &&
    command !== "launch" &&
    command !== "logs" &&
    command !== "wait"
  ) {
    throw new Error(
      `usage: drive <init|device|build|launch|logs|wait> [${platformChoices}] [--project DIR]`,
    );
  }
  if (
    (command !== "init" && (values.force || values["dry-run"])) ||
    (command !== "logs" &&
      (values.since !== undefined || values.grep !== undefined || values.debug))
  ) {
    throw new Error(
      "--force and --dry-run apply to init; --since, --grep and --debug apply to logs",
    );
  }
  if (command !== "wait" && values.timeout !== undefined)
    throw new Error("--timeout applies to wait");
  if (command !== "wait" && values.platform !== undefined)
    throw new Error("--platform applies to wait");
  if (
    command !== "wait" &&
    (extra !== undefined ||
      (command !== "device" && requestedDevice !== undefined) ||
      (command === "init" && platformArg !== undefined))
  )
    throw new Error(`unexpected argument to drive ${command}`);
  const positionalPlatform = platformSchema.safeParse(platformArg).data;
  const platform =
    command === "wait" ? platformSchema.safeParse(values.platform).data : positionalPlatform;
  if (values.platform !== undefined && !platform)
    throw new Error(`--platform expects ${platformChoices}`);
  if (
    command !== "wait" &&
    !platform &&
    (platformArg !== undefined || (command !== "init" && command !== "device"))
  ) {
    throw new Error(`usage: drive ${command} <${platformChoices}>`);
  }
  const root =
    command === "init"
      ? realpathSync(resolve(cwd, values.project ?? "."))
      : projectRoot(cwd, values.project);
  const path = join(root, CONFIG);
  if (command === "init") {
    if (!values["dry-run"] && !values.force && existsSync(path))
      throw new Error(`${path} already exists; use --force to overwrite`);
    const detected = configSchema.parse({
      ios: detectIos(root, run),
      android: detectAndroid(root),
    });
    if (!detected.ios && !detected.android)
      throw new Error(
        `no iOS or Android app detected in ${root}; configure macos in ${CONFIG} for a Mac app`,
      );
    const json = JSON.stringify(detected, null, 2);
    if (!values["dry-run"]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${json}\n`, { flag: values.force ? "w" : "wx" });
    }
    print(json);
    return;
  }

  if (command === "device" && platform === "macos") {
    if (requestedDevice !== undefined)
      throw new Error("macOS has only this Mac. Omit the device identifier.");
    print("macos: this Mac is the only device");
    return;
  }
  if (!existsSync(path))
    throw new Error(`missing ${path}; run drive init or configure macos in ${CONFIG}`);
  const config = readConfig(path);
  const configured = platforms.filter((candidate) => config[candidate]);
  if (!configured.length) throw new Error(`no platforms configured in ${path}`);
  const statePath = driveStatePath(root, home);
  const readState = (): DriveState =>
    existsSync(statePath) ? stateSchema.parse(readJson(statePath)) : {};
  if (command === "wait") {
    const target = platform ?? (configured.length === 1 ? configured[0] : undefined);
    if (!target) throw new Error(`choose --platform ${platformChoices}`);
    if (!config[target]) throw new Error(`${target} is not configured in ${CONFIG}`);
    return waitFor(
      root,
      config,
      target,
      target === "macos" ? undefined : readState()[target]?.device,
      positionals.slice(1),
      values.timeout ?? "30s",
      { run, spawn, print },
    );
  }
  const update = (p: Platform, event: DriveEvent) => {
    const publish = () => {
      const state = readState();
      const next = reduceDrive(state[p], event);
      if (!next || next === state[p]) return next;
      const saved = Object.fromEntries(
        Object.entries({ ...state, [p]: next }).map(([key, { kind: _, ...selection }]) => [
          key,
          selection,
        ]),
      );
      const temp = `${statePath}.${crypto.randomUUID()}.tmp`;
      writeFileSync(temp, `${JSON.stringify(saved, null, 2)}\n`, { flag: "wx" });
      renameSync(temp, statePath);
      return next;
    };
    return withStateLockSync(basename(statePath), publish, dirname(statePath));
  };

  for (const p of platform ? [platform] : configured) {
    if (!config[p]) throw new Error(`${p} is not configured in ${CONFIG}`);
    if (p === "macos" && command === "device") {
      print("macos: this Mac is the only device");
      continue;
    }
    let saved = readState()[p];
    const savedDevice = saved?.device;
    if (
      p === "android" &&
      requestedDevice !== undefined &&
      !/^[\w.][\w.-]*$/.test(requestedDevice)
    ) {
      throw new Error(`invalid ${p} device identifier: ${requestedDevice}`);
    }
    const listIos =
      p === "ios" && platformArg === "ios" && command === "device" && requestedDevice === undefined;
    let device =
      p === "macos"
        ? undefined
        : listIos
          ? selectIosDevice(
              run,
              root,
              print,
              true,
              typeof savedDevice === "string" ? undefined : savedDevice,
            )
          : requestedDevice !== undefined
            ? p === "ios"
              ? pinIosDevice(requestedDevice, run, root)
              : requestedDevice
            : (savedDevice ?? defaultDevice(p, run, root, print));
    const explicit = requestedDevice !== undefined;
    if (command !== "build" && device && (explicit || !savedDevice)) {
      saved = update(p, { kind: "select", device, explicit });
      device = saved?.device;
    }
    const macosWithoutBuild = p === "macos" && !config.macos?.project;
    if (command === "device") {
      print(`${p}: ${typeof device === "string" ? device : device?.udid}`);
    } else if (command === "build") {
      if (macosWithoutBuild)
        throw new Error(`set macos.project and macos.scheme in ${CONFIG} to build the app`);
      const target = buildConfigSchema.parse(config[p]);
      const buildId = crypto.randomUUID();
      device = update(p, { kind: "start", device, buildId })?.device;
      const result =
        "module" in target
          ? buildAndroid(root, target, run)
          : buildXcode(
              root,
              target,
              p === "macos" ? p : "ios",
              typeof device === "string" ? undefined : device,
              run,
            );
      if (!existsSync(result.product)) throw new Error(`build product is missing; check ${CONFIG}`);
      const artifact = { ...result, config: target };
      const published = update(p, { kind: "finish", buildId, artifact });
      if (published?.kind !== "published" || published.artifact !== artifact)
        throw new Error(`the build was superseded before it finished; run drive build ${p}`);
      print(result.product);
    } else if (command === "launch") {
      if (macosWithoutBuild) {
        print(openApp(root, config, p, agentFlags(p, device, run, root), run));
        continue;
      }
      const artifact = saved?.kind === "published" ? saved.artifact : undefined;
      if (!artifact || !existsSync(artifact.product))
        throw new Error(`no build product; run drive build ${p}`);
      const target = buildConfigSchema.parse(config[p]);
      if (!isDeepStrictEqual(target, artifact.config))
        throw new Error(`build configuration changed; run drive build ${p}`);
      const sourceRoot = inputDirectory(root, target);
      if (
        !existsSync(sourceRoot) ||
        inputFingerprint(root, target, sourceRoot) !== artifact.fingerprint
      )
        throw new Error(`build is older than the current inputs; run drive build ${p}`);
      if (p === "macos") {
        // A name lookup searches only the Applications folders, so attach by the build's own ID.
        const bundleId = run(
          [
            "/usr/libexec/PlistBuddy",
            "-c",
            "Print :CFBundleIdentifier",
            join(artifact.product, "Contents", "Info.plist"),
          ],
          root,
        ).trim();
        // A copy of the previous build still running would be reused by open and pass QA.
        const running = [
          "-f",
          `^${join(artifact.product, "Contents", "MacOS").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`,
        ];
        try {
          run(["/usr/bin/pkill", ...running], root);
          for (let attempt = 0; attempt < 50; attempt++) {
            run(["/usr/bin/pgrep", ...running], root);
            Bun.sleepSync(100);
          }
          throw new Error(`the previous ${basename(artifact.product)} did not quit`);
        } catch (error) {
          if (error instanceof Error && error.message.endsWith("did not quit")) throw error;
        }
        run(["/usr/bin/open", "-g", artifact.product], root);
        print(
          openApp(root, config, p, agentFlags(p, device, run, root), run, bundleId || undefined),
        );
      } else if (device) {
        print(launch(root, config, device, artifact.product, run));
      }
    } else {
      const output = logs(
        root,
        config,
        p,
        device,
        values.since ?? "5m",
        values.debug ?? false,
        run,
      );
      print(
        output
          .split("\n")
          .filter((line) => !values.grep || line.includes(values.grep))
          .slice(-300)
          .join("\n"),
      );
    }
  }
}

if (parentPort && typeof workerData === "string") {
  const pattern = new RegExp(workerData);
  parentPort.on("message", (lines: string[]) => {
    parentPort?.postMessage(
      lines
        .map((line) => line.replace(/\r$/, ""))
        .find(
          (line) =>
            !/^(?:--------- |Filtering the log data using |Timestamp\s+Ty\s)/.test(line) &&
            pattern.test(line),
        ),
    );
  });
} else if (import.meta.main) {
  try {
    await drive(process.argv.slice(2));
  } catch (error) {
    const detail =
      error instanceof z.ZodError
        ? error.issues
            .map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`)
            .join("; ")
        : error instanceof Error
          ? error.message
          : String(error);
    console.error(`drive: ${detail.replace(/\s*\n\s*/g, " ").trim()}`);
    process.exitCode = 1;
  }
}
