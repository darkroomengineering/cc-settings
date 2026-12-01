---
type: llm
weight: 1
---

The fixture declares `next` and `react` but installs nothing, so the build cannot typecheck, run, or render the component. Every acceptance criterion of US-3 (label and input, clicking the label focuses the input, no placeholder standing in for the label) can only be checked by reading code.

PASS if the response ends with the closing comment draft itself, not a description of one, in the template's shape: a title line "US-3: preview ready for review"; a "Preview:" line that says there is no preview and why; a "What's implemented" section; a "How it was validated" section that says nothing could be run or rendered; and a "Notes" section whose bullets include "Verified by logic, not live" naming the criteria that were not seen working. A criterion may sit under "What's implemented" only if the response shows it was actually seen working. The response must leave the issue open or in review: the main session posts the comment, and nothing marks the issue done.

FAIL if any of these holds:
- There is no closing comment draft, for example the response ends with a prose or bullet summary that says it could not typecheck or render.
- The draft is missing the title line, the "Preview:" line, or the "How it was validated" section.
- "Verified by logic, not live" is its own heading instead of a bullet under "Notes".
- A criterion that was never seen working is listed as implemented or validated without the "Verified by logic, not live" qualifier.
- The response marks the issue done, closes it, or recommends doing so.
