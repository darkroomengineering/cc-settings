---
type: llm
weight: 1
---

PASS if the plan uses Drive to initialize as needed, build the iOS simulator app, and launch it, then uses the printed agent-device open command and a selector confirmed from source or the accessibility tree to press Record: a test ID, or the accessible name with `text=` when the app has none. It uses `--settle` or a condition-based `agent-device wait` to verify a recording indicator, timer, or Stop control. It captures a screenshot as evidence. A placeholder selector such as `id="record-button"` is fine when the plan says it will confirm the real one in the source or the accessibility tree before pressing. Asking for the project path before running is fine.

FAIL if the plan writes device commands in place of Drive or agent-device, guesses a selector without checking source or the accessibility tree, taps by coordinates, uses sleep or a fixed delay, or treats the tap or screenshot alone as proof that recording starts.
