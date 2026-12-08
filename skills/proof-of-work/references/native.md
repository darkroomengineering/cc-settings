# Native app verification

Use Drive to build, launch, wait, and read app logs on an iOS simulator, a USB-connected iPhone, an Android emulator, or this Mac. Use `agent-device` for the accessibility tree, interaction, and screenshots.

See the [Swift Profile](../../../profiles/swift.md) and [Android Profile](../../../profiles/android.md) for stable test IDs and Debug launch arguments.

## Setup

```bash
bun add -g agent-device
agent-device doctor
```

Run from the app project root. Load the installed Drive command in the shell for the run:

```bash
DRIVE_RUNNER="${CODEX_HOME:-$HOME/.codex}/darkroom/source/src/scripts/drive.ts"
[ -f "$DRIVE_RUNNER" ] || DRIVE_RUNNER="$HOME/.claude/src/scripts/drive.ts"
drive() { bun "$DRIVE_RUNNER" "$@"; }
```

Use Xcode and XcodeGen for XcodeGen projects. Android uses the Gradle wrapper when present and an SDK at `ANDROID_HOME`, `ANDROID_SDK_ROOT`, or `/opt/homebrew/share/android-commandlinetools`. The Homebrew SDK does not put `emulator` on `PATH`; it lives at `$SDK/emulator/emulator`. With no emulator running, list images with `emulator -list-avds`, boot one with `emulator -avd <name> -no-window -no-audio -no-snapshot`, wait until `adb shell getprop sys.boot_completed` prints `1`, and stop it at the end with `adb -s <serial> emu kill`.

`drive build ios` keeps DerivedData in `<project>/.claude/drive-build`. Add `.claude/drive-build/` to the project's `.gitignore`.

## Verification loop

1. Run `drive init` once to detect project facts. Preview with `drive init --dry-run`. Review `.claude/drive.json` and set `ios.logSubsystem` if detection cannot select a single subsystem. Set `android.applicationId` to the installed debug ID if Gradle adds a suffix.
2. Run `drive build ios` or `drive build android`. Drive remembers the sole booted simulator or running emulator on this machine. If the choice is ambiguous, Drive lists candidates. Pick with `drive device ios <UDID>` or `drive device android <serial|avd>`.
3. Run `drive launch ios` or `drive launch android` and execute the printed `agent-device open` command. It targets the same iOS device with `--udid` or Android emulator with `--serial`. If Drive reports a stale build, rebuild before launching. With both platforms in play, pass the same `--platform` and `--udid` or `--serial` flags to every later `agent-device` call. In zsh, keep those flags in an array (`"${flags[@]}"`); a plain `$flags` string fails with `Unknown flag`.
4. Read the tree with `agent-device snapshot -i` when the open or interaction result lacks the target. A first launch on a fresh simulator or emulator often shows system permission alerts (camera, then photo library) that hide the app: press `text="Allow"` with `--settle`, then snapshot again, since a second alert can follow. Confirm the app's test ID from the tree or source. Use an iOS `accessibilityIdentifier` or Android `testTag` exposed as a resource ID. When the app has no test IDs, select by accessible name with `text="Turn on date stamp"`. Use coordinates only when agent-device reports that accessibility is unavailable.
5. Save and inspect evidence with `agent-device screenshot recording.png`. Read app logs with `drive logs ios --since 5m --grep capture` or the equivalent Android command. Add `--debug` to the iOS command to include debug entries. Report the observed result and screenshot path.

Use these commands instead of `sleep`. They default to 30 seconds. Pass `--platform ios`, `--platform android`, or `--platform macos` when more than one platform is configured.

```bash
drive wait 'id="recording-indicator"' --timeout 5s
drive wait gone 'id="recording-indicator"'
drive wait log 'capture .* finished' --platform ios
```

Use one portable Maestro flow file for both mobile platforms. Keep flows in `.maestro/` at the app root. Select elements by accessible name, and give the iOS and Android views the same labels so one selector matches both. Pass anything that differs, such as the app ID, as a variable:

```yaml
appId: ${APP_ID}
---
- launchApp
- tapOn: "Photo mode.*"
- tapOn: "Start recording"
- assertVisible: "Stop recording"
- tapOn: "Stop recording"
- assertVisible: "Start recording"
```

```bash
IOS_UDID=$(xcrun simctl list devices booted | grep -oE '[0-9A-F-]{36}' | head -1)
agent-device settings permission grant camera --platform android --serial emulator-5554 --app com.example.app
agent-device settings permission grant camera --platform ios --udid "$IOS_UDID" --app com.example.App
agent-device test .maestro/record-video.yaml --maestro --platform android --serial emulator-5554 -e APP_ID=com.example.app
agent-device test .maestro/record-video.yaml --maestro --platform ios --udid "$IOS_UDID" -e APP_ID=com.example.App
```

A bare `launchApp` leaves permissions as they are, so a system prompt can cover the first tap. Grant what the flow needs first, as above; on a connected iPhone, accept the prompts once by hand. Any open agent-device session holds its device, whether `agent-device open` or `replay` started it: run `agent-device close` with the same target flags before `test`, or `test` fails with `DEVICE_IN_USE`. The iOS simulator has no camera. If the app shows a camera error there instead of starting, run that flow on a connected iPhone. See `agent-device help maestro` for supported commands.

## Physical iPhones

Connect the unlocked iPhone over USB, accept **Trust This Computer**, and enable **Developer Mode** in **Settings > Privacy & Security**. In Xcode, select a development team for the app under **Signing & Capabilities**. On the Mac, run `sudo DevToolsSecurity -enable` once; without it `agent-device` can launch and screenshot the app but cannot read the tree or tap. For UI automation setup, see [`agent-device help physical-device`](https://github.com/callstack/agent-device/blob/main/website/docs/docs/installation.md#ios-physical-device-prerequisites).

agent-device installs its own test runner on the phone, and that runner signs with agent-device's upstream team by default. On your Mac the build fails with `No Account for Team` and `No profiles for 'com.callstack.agentdevice.runner'`. Sign it with your team instead: read the team ID from your app build (`codesign -dv <App>.app 2>&1 | grep TeamIdentifier`), then export these before any `agent-device` call:

```bash
export AGENT_DEVICE_IOS_TEAM_ID=<your team ID>
export AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID=com.<you>.agentdevice.runner
export AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID=com.<you>.agentdevice.runner.uitests
```

The agent-device daemon keeps the environment it started with, so stop it (`pkill -f agent-device/dist/src/internal/daemon.js`) after setting them.

Run `drive init`, then `drive device ios` to list simulators and paired USB iPhones. Pin the phone with `drive device ios <UDID>`. With no pin and no booted simulator, Drive selects a sole paired USB iPhone. Run `drive build ios`, `drive launch ios`, and the printed `agent-device open` command. UI waits use the same UDID.

`drive logs ios --since 5m` collects a temporary archive. Add `--grep <text>` or `--debug` as needed. macOS may require administrator privileges to collect device logs and Drive reports the collection error directly. `drive wait log` is unavailable on iPhones because device logs use archive collection.

## macOS apps

Grant your terminal app **Accessibility** and **Screen Recording** in **System Settings > Privacy & Security**. Accessibility lets agent-device read and interact with the app. Screen Recording lets it capture screenshots.

Add a `macos` entry to `.claude/drive.json`. Set `bundleId` or `appName`. Drive uses the bundle ID first if you provide both. For logs, set `processName` when the executable name differs from the app name or the last component of its bundle ID. Set `logSubsystem` if the app logs under a separate subsystem. `drive device macos` lists this Mac.

```json
{
  "macos": {
    "bundleId": "com.apple.TextEdit",
    "processName": "TextEdit"
  }
}
```

For an Xcode project, add `project` (a relative path to the `.xcodeproj`) and `scheme`, and run `drive build macos` to build into `.claude/drive-build/macos`. `drive launch macos` opens the built app, or the installed one when there is no build. Interact through agent-device with `--platform macos`, the same commands as on mobile; `click` takes the place of `press`.

```bash
drive launch macos
agent-device snapshot -i --platform macos
agent-device click @e1 --platform macos
agent-device type "Example text" --platform macos
drive wait 'label="Save"' --platform macos --timeout 5s
agent-device screenshot recording.png --platform macos
drive logs macos --since 5m
drive wait log 'ready' --platform macos
AGENT_DEVICE_MACOS_APP_BACKEND=native agent-device close --platform macos
```

Use a ref from the latest snapshot or an agent-device selector for `click`. Focus a text field before `type`. Drive reads macOS logs from the system unified log. Use [the virtual display workflow](offscreen.md) when the user is working on the Mac.
