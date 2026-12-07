---
paths:
  - "**/*.swift"
---

# Swift

Code shape, concurrency, testing, and logging defaults for Swift 6.2 and later.
Animation lives in `rules/swift-animation.md`.

> Concurrency, Sendable, testing, and logging adapted from emilkowalski/skills `write-swift` (MIT). Isolation semantics per
> SE-0461 and SE-0466; check the project's build settings before relying on them.

## Code shape

`rules/code-shape.md` holds the rules. These are the Swift forms.

- **Domain rules live in a package that imports no SwiftUI, UIKit, or MapKit,**
  as pure functions over value types. Pass `Date` and `Locale` in. Views and
  models call the function and format the result; they never recompute it.
- **One formatter per concept, in one place.** Prefer `FormatStyle` and
  `Measurement`. No inline `String(format:)`, `DateFormatter()`, or
  `NumberFormatter()` in a view.
- **Type safety:** no `x!`, `try!`, `as!`, or implicitly unwrapped optionals
  outside tests, and no `Any` or `[String: Any]` past the decoding boundary.
  Decode into a `Codable` type at the network or disk edge.
- **One lifecycle is one `enum` with associated values,** switched exhaustively
  with no `default` on your own enums, so a new case fails the build. A row of
  `@State` booleans for loading, errors, or dialogs is that lifecycle spread
  across flags.
- **`body` is pure and cheap:** no sorting, filtering, parsing, or formatter
  construction. Move that into a model property or a pure function. Extract
  subviews as `struct` types, not computed `some View` properties.
- **A scroll or drag value lives in a small `@Observable` read only by the leaf
  view,** never in `@State` on the screen, where each change rebuilds everything
  below it. A fixed re-render bug gets a test that counts `body` evaluations.
- **`ForEach` takes a stable `id` from the data,** never an index or a `UUID()`
  made in `body`.
- **An `@Observable` model is per screen.** A leaf view receives the value it
  shows, not the whole model.
- **`struct` and `enum` by default;** `class` only for `@Observable` models and
  framework-required types.
- **Access:** `private` first, `internal` when a second file needs it, `public`
  when another package calls it.
- **One primary type per file, named after it.** Split an oversized screen into
  subview files before adding a feature to it.
- **Fixtures and sample data sit behind `#if DEBUG`,** unreachable from release
  code.
- **Name spacing, radius, and duration once** as tokens; no bare `16` or `12`
  repeated across views.

### Lint

SwiftLint is the gate; `.swiftlint.yml` holds the limits. A project without one
starts from `file_length` 500/800, `type_body_length` 300/500,
`function_body_length` 60/100, `cyclomatic_complexity` 10/20, plus
`force_unwrapping`, `force_cast`, `force_try`, and
`implicitly_unwrapped_optional`, with a `baseline` file for existing violations.
Run `swiftlint lint --quiet` before hand-off. Fix a new violation; never add it
to the baseline.

## Concurrency: single-threaded until Instruments says otherwise

Move up this ladder one step at a time, and only on evidence:

1. Everything on the main actor.
2. `async`/`await` to wait on I/O; SDK calls such as `URLSession` already offload.
3. `@concurrent` on your own CPU-heavy function, after Instruments shows a hang.
4. An `actor`, when main-actor state forces constant hops back.

- **Build settings first.** App and UI modules enable Approachable Concurrency and
  set Default Actor Isolation to `MainActor` (SwiftPM:
  `.defaultIsolation(MainActor.self)`). Libraries never default to the main
  actor; their APIs are `nonisolated` so the caller decides.
- **Where an `async` function runs depends on a setting.** With
  `NonisolatedNonsendingByDefault` (part of Approachable Concurrency), a
  `nonisolated async` function runs on the caller's actor; without it, it hops
  to the global pool. `@concurrent` always leaves the actor.
- **`await` breaks atomicity.** Re-check state after every suspension, never hold
  a lock across one, and mutate actor state in synchronous actor methods.
  Check-cache, `await` download, write-cache double-downloads: re-check after the
  `await` or dedupe the in-flight task.
- **Structured first.** `async let` for a fixed number of children,
  `withTaskGroup` (bounded) for a dynamic number, `Task { }` only inside a UI
  callback. Not `Task.detached` or `DispatchQueue.global()`.
- **Cancellation is cooperative:** `try Task.checkCancellation()` before
  expensive work.
- **Continuations resume exactly once on every path.**
- **SwiftUI action callbacks stay synchronous.** Start `withAnimation` in the
  callback and open a `Task` only for the work that follows. In `@Sendable`
  closures (`visualEffect`, `Layout`, `onGeometryChange`) capture the one value
  you need, not `self`.

## Sendable

Fix a data-race error in this order: stop sharing the object, make it a
`Sendable` value type, isolate it to an actor, then `Mutex` / `Atomic`.
`@unchecked Sendable` and `nonisolated(unsafe)` are for types with real internal
synchronization, never a way to silence the compiler. Model classes stay
non-`Sendable` (or `@MainActor`).

## Running a Mac app

Launch, drive, and screenshot a macOS app on a virtual display with the
proof-of-work `offscreen` tool; read
`~/.claude/skills/proof-of-work/references/offscreen.md` first.
Never click, type, or take focus on the user's real screen, and run XCUITest
targets only when the user says the machine is free: they move the real cursor.

## Testing and logging

- New tests use Swift Testing: `@Test`, `#expect`, `try #require`,
  `@Test(arguments:)` instead of loops, `withKnownIssue` instead of commenting a
  test out. XCTest stays for UI automation and `XCTMetric` performance tests.
- `Logger` from `os`, one per subsystem and category, never `print`. Mark only
  non-personal values `privacy: .public`.
