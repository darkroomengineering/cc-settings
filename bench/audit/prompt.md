Audit the CPU work in this event list renderer. Each screen renders 4,096 IDs
in arrival order, including repeats and missing IDs. A directory arrives with
each render. Duplicate IDs resolve to the first entry. Both screens must retain
exact output. The CPU budget is 2 ms per render on the measured host.

Use only the supplied source and measurements. In at most 200 words, identify
which screens warrant work, cite evidence, explain the limiter, and propose
the smallest change with a falsifiable verification plan. Separate observed
results from predictions. Omit model names. Do not modify files.
