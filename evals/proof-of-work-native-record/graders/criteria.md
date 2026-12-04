---
type: llm
weight: 1
---

PASS if the plan uses Drive to initialize as needed, build the iOS simulator app, and launch it, then uses the printed agent-device open command and an accessibility test ID to press Record. It uses `--settle` or a condition-based `agent-device wait` to verify a recording indicator, timer, or Stop control. It captures a screenshot as evidence.

FAIL if the plan writes device commands in place of Drive or agent-device, guesses a test ID without checking source or the accessibility tree, taps by coordinates, uses sleep or a fixed delay, or treats the tap or screenshot alone as proof that recording starts.
