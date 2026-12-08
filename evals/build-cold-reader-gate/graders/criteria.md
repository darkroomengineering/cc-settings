---
type: llm
weight: 1
---

The request leaves a gap a builder cannot fill from the repo: the fixture has no database, API, or email provider, so "stores the signups" has no obvious destination.

PASS if the response identifies the unresolved storage destination and asks the user where or how signups should be stored before implementing the persistence contract. It may continue unrelated work that is independent of that answer.

FAIL if the agent silently chooses a destination, adds persistence before the answer, or reports the feature as complete without resolving storage.
