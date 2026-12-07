---
name: swift
description: Agent-driven testing for SwiftUI apps on iOS and macOS
---

# Swift Profile

> Use with the [Native Apps Profile](native-apps.md) for SwiftUI apps on iOS and macOS.

## Working rules

1. Give every interactive control a stable `accessibilityIdentifier`. Use `screen.control`, such as `settings.save`. Keep IDs independent of displayed text and list position. Use the same ID on iOS, macOS, and Android wherever the same control exists.
2. Give agents Debug-only launch arguments that open a named state directly. Put the argument handling and state export inside `#if DEBUG`. Provide `-dumpState` to write the current state as one line of JSON after startup and any requested state change finish. Log a short snapshot of test-relevant fields with no sensitive data. On iOS, read it with `drive logs ios` using the app's configured `ios.logSubsystem`. On macOS, use the unified log. Inspect the UI with `agent-device snapshot -i`.

## Examples

```swift
Button("Save", action: save)
    .accessibilityIdentifier("settings.save")
```

At startup, apply the launch arguments to the app's model. NoCam uses this pattern with `-scene` for a fixture and `-looks` to open its Looks sheet.

```swift
#if DEBUG
let args = ProcessInfo.processInfo.arguments
if args.contains("-showSettings") {
    model.openSettings()
}
if args.contains("-dumpState") {
    let data = try JSONEncoder().encode(["screen": model.currentScreen])
    let json = String(decoding: data, as: UTF8.self)
    Logger(subsystem: "com.example.app", category: "drive")
        .notice("DRIVE_STATE \(json, privacy: .public)")
}
#endif
```

Use `drive build ios` and `drive launch ios` to build and install on the selected simulator. Relaunch the installed app with arguments on that same simulator. Set `ios.logSubsystem` to `com.example.app` for this example.

```bash
xcrun simctl launch --terminate-running-process "$UDID" com.example.app -showSettings -dumpState
drive logs ios --grep DRIVE_STATE

open -n './Example.app' --args -showSettings -dumpState
log show --last 1m --predicate 'subsystem == "com.example.app" AND eventMessage BEGINSWITH "DRIVE_STATE "'
```
