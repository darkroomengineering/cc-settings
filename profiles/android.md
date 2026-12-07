---
name: android
description: Agent-driven testing for Jetpack Compose apps in Kotlin
---

# Android Profile

> Use with the [Native Apps Profile](native-apps.md) for Jetpack Compose apps in Kotlin.

## Working rules

1. Give every interactive control a stable `Modifier.testTag`. Use `screen.control`, such as `settings.save`. Keep IDs independent of displayed text and list position. Use the same ID on Android, iOS, and macOS wherever the same control exists. Set `testTagsAsResourceId = true` in the root semantics so UiAutomator and `agent-device` can find the tags. [Compose testing interoperability](https://developer.android.com/develop/ui/compose/testing/interoperability)
2. Give agents Debug-only launch arguments that open a named state directly. Read them from the activity's intent extras. Keep the handler in a debug source set so it stays out of release builds, or guard it with `BuildConfig.DEBUG` and ensure the release build strips the branch. Provide a `dumpState` extra that writes the current state as one line of JSON to Logcat after startup and any requested state change finish. Log a short snapshot of test-relevant fields with no sensitive data. Read it with `drive logs android` and inspect the UI with `agent-device snapshot -i`.

## Examples

```kotlin
Scaffold(modifier = Modifier.semantics { testTagsAsResourceId = true }) { padding ->
    Button(onClick = ::save, modifier = Modifier.padding(padding).testTag("settings.save")) {
        Text("Save")
    }
}
```

Apply the extras during startup in the debug activity.

```kotlin
if (intent.getBooleanExtra("showSettings", false)) {
    model.openSettings()
}
if (intent.getBooleanExtra("dumpState", false)) {
    val json = JSONObject().put("screen", model.currentScreen)
    Log.i("Drive", "DRIVE_STATE $json")
}
```

Use `drive build android` and `drive launch android` to build and install on the selected emulator. Relaunch the installed activity with extras on that same emulator. [Android Debug Bridge](https://developer.android.com/tools/adb)

```bash
adb -s "$SERIAL" shell am start -S -W -n 'com.example.app/.MainActivity' \
  --ez showSettings true --ez dumpState true
drive logs android --grep DRIVE_STATE
```
