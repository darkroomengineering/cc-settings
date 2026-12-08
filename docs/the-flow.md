# The Flow — advisories, gates, and the promotion loop

cc-settings uses advisories to inform judgment and gates to enforce requirements. Evidence of an impact on outcomes can justify promoting an advisory. The frequency with which an agent follows the advisory measures adoption.

```mermaid
flowchart TB
    A([Session start]) --> B[Work the task]
    B --> C{"Independent work, separate context,<br/>or a fresh perspective needed?"}
    C -- yes --> D[Delegate a bounded task]
    C -- no --> E[Work in the session]
    D --> F[Check behavior as work proceeds]
    E --> F
    F --> I["Run applicable repository checks<br/>on the finished change"]
    I --> J["Run independent review<br/>when warranted"]
    J --> K["Enforce git hooks and required CI"]
    K --> L([Land the change])
    L -.-> M["/retro weekly:<br/>fired-vs-acted act-rate,<br/>velocity, quality trends"]
    M -.-> N{"Evidence that enforcement<br/>would improve outcomes?"}
    N -- yes --> O["Consider making it a gate"]
    N -- no --> P[Stays advisory]
    O -.-> A
    P -.-> A
```

The three tiers, concretely:

| Tier | Can be ignored? | Examples |
|------|-----------------|----------|
| **Advisory** — injected context | Yes, by design | Quota steering and suggestions to change approach after repeated failures |
| **Gate** — non-zero exit | No | permissions deny-list on destructive commands (the safety-net hook is advisory defense-in-depth on top, see [SECURITY.md](../SECURITY.md)) · each repo's own git hooks and CI (typecheck, tests, lint) · skill-count ratchet (fails in *both* directions, so every movement of the baseline lands in git with a reviewer) |
| **Measurement** — the promotion path | n/a | `bun run escalate:stats` and `/retro` surface adoption. Use outcome data to judge whether enforcement helps. |

Gates live in each repo's own git hooks and CI, so they bind agents we don't control — any harness, any model. [farolero](https://github.com/darkroomengineering/farolero) ships the ratchet pattern as a plain dev-dependency. The safety-net hook blocks agents from skipping those git hooks.
