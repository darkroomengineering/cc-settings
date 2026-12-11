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

## Grader key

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
