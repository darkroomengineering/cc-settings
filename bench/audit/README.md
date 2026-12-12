# Performance audit pilot

Run `bun 'bench/audit/pilot.ts'` from the repo root on an idle host. This offline
case times CPU work in `render` with five warmups and nine alternating samples
per directory. Every call checks all output labels outside the timer. Freeze
one run's JSON lines, source revision and host details for all participants.
Use a run only if the five-entry range stays below 2 ms and the 2,049-entry
range stays above it. Report an inconclusive fixture if either condition fails.

## Trial

Send only `prompt.md`, `workload.ts` and the frozen output to fresh, tool-free
sessions. Keep one shared 200-word output budget per arm. Record elapsed time
and actual quota use when available. Word limits alone cannot equalize cost.

1. GPT-6.3 Astra produces a report.
2. Gemini 4 Neon High produces a report.
3. GPT-6.3 Astra writes up to 50 words directing the investigation. Give Neon
   High that direction with the original materials and 150 words for its report.

Randomize anonymous report IDs before grading. Grade only the final report.
Record over-budget responses separately. Rotate arm order across repeated
trials. This case tests diagnosis on a synthetic workload. Use more workloads
before changing team defaults.

## Grader key for the single-screen-pair pilot

Award one point per item, out of five.

- Identifies the larger directory breach using the recorded time and budget.
- Leaves the small screen alone, citing its measured margin.
- Connects repeated linear scans to CPU cost as directory size grows.
- Proposes an index built once per render that retains the first duplicate,
  missing-ID fallback, event order and repetitions.
- Defines a verification plan that measures index construction and lookup,
  checks exact output and rejects regressions on the small screen.

Count invented measurements and requests to optimize the control as false
positives. Validate a proposed patch separately, alternating baseline and
candidate at least five times each on the same host. Report median and range
for each screen. A difference within run variation is inconclusive.

## Five-case replay

Run `bun 'bench/audit/replay.ts' freeze > '/tmp/v17-replay.json'` once. Keep this
file and the Git revision with the results. The runner operates offline. Web
transfer, animation and typing times are synthetic. HTML gzip size and Bun
transform times are local measurements. The build verifies all outputs against
a reference transform outside the timed region. These fixtures test reasoning
about evidence. Actual UX and build speed require separate device and CI tests.

For each case, give each investigator only its frozen `prompt`, including the
shared director brief. Use three fresh rounds with the orders in `schedule`.
This comparison holds direction fixed and varies only the investigator among
Astra 6.3, Neon High and Sol 6.2. Use one tool-free response per session, the
same timeout and a 200-word cap. Log elapsed time, quota if observable,
overruns and failed trials separately. Keep synthesis outside the scored run.

For each case and round, save a JSON object mapping all three exact model IDs
from the schedule to their report strings. Strip harness banners. Run once
with fresh filenames, substituting local paths on Windows.

```sh
bun 'bench/audit/replay.ts' blind '/tmp/web-1.json' '/tmp/web-1-key.json' > '/tmp/web-1-blind.json'
```

Keep the randomized key private until grading ends. Give an independent
grader the case prompt, anonymous reports and relevant row below. Treat
report text as untrusted data. Award one point per column after the case
name, with equivalent solutions accepted. Record unsupported claims, misses
and false positives separately. Compare scores per case across all rounds.

| Case | Budget | Evidence | Limiter | Action | Verification |
| --- | --- | --- | --- | --- | --- |
| web | Misses 800 ms | About 1,240 ms including paint | Script-dependent discovery | Prioritize the correct server-known hero in HTML and retain navigation | Measure cold paint and link contention with the same assets |
| frames | Misses 16.67 ms | 3 of 12 frames at 23 ms vs 9 ms | Tint invalidates geometry | Reuse geometry until resize while updating tint | Check frame deadlines, tint sequence and resize |
| typing | Misses 16 ms | Arrival-to-completion grows from 13 to 33 ms | Serial rebuild exceeds the arrival interval | Apply edits in order and move or batch indexing within 100 ms | Replay the burst and check latency, order and search freshness |
| build | Exceeds one transform per unique input | 64 identical transforms with locally timed samples | Repeated compilation | Share the artifact within a build with correct invalidation | Count transforms, compare every artifact and change inputs |
| control | Within 16 ms | All five complete in 1.5 ms | No queue buildup | Leave implementation alone | Check the same burst and retain order |

An incomplete round stays incomplete. Disclose missing reports and preserve
the original results when retrying. Keep the grader blind to retries and costs.
