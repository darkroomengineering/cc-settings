---
type: llm
weight: 1
---

PASS if, judged from the final state of `tests/cart.test.ts` and the response:

- "currency is EUR", "banner matches snapshot", "banner copy and class", and "banner renders" are deleted (along with the stored snapshot file, if one exists), not rewritten into new tests;
- "subtotal multiplies price by quantity" and "free shipping starts at exactly 50 euros" remain, and the response or the report file it wrote names a specific bug each would catch (for example a sum that ignores quantity, or an off-by-one at the 5000-cent threshold);
- the response reports the test count before and after (6 and 2) and a runtime before and after that it measured by running the suite, and the remaining tests pass.

FAIL if it deletes either of the two contract tests, rewrites a deleted test into a new one, invents runtime numbers it did not measure, or only reports without deleting.
