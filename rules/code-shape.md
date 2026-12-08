---
paths:
  - "**/*.swift"
  - "**/*.rs"
  - "**/*.ts"
  - "**/*.tsx"
  - "**/*.js"
  - "**/*.jsx"
  - "**/*.kt"
  - "**/*.py"
  - "**/*.go"
---

# Code Shape

These hold in every language. A language's own rule file gives the local form.

- **One implementation per domain rule.** Before writing a calculation, threshold, formatter, or mapping, grep for the concept, not only the name you would give it. Two functions that compute the same thing are a defect: delete one in the same diff.
- **Display a value the server sends.** Never re-derive it on the client.
- **A function does one thing its name states.** Split it when the name needs "and".
- **A file holds one type or one cohesive group.** The project linter's size limits are the ceiling; with none configured, 500 lines a file and 60 a function. A new file stays under it. Feature work on a file already over it puts the new code in its own file and names the rest for a follow-up split; a bug fix leaves the file as it is.
- **Never leave the type system.** No escape casts, forced unwraps, or ignored errors outside tests: `any` and careless `as` in TypeScript, `!` and `try!` in Swift, `unwrap()` in Rust.
- **Parse outside data into typed values at the boundary.** Nothing past it handles raw input.
- **Keep domain logic pure,** in code that imports no UI framework and takes the clock and locale as arguments. I/O and state stay at the edge.
- **A value that changes per frame or per scroll is read only by the leaf that shows it,** never held in a parent's state. Guard a fixed re-render bug with a test.
- **Narrowest visibility by default.** Add no symbol without a caller in the same diff. Delete dead code and superseded APIs in the same diff so later edits cannot copy the old pattern.
- **Use AST codemods for repo-wide mechanical changes** (`ast-grep`, `ts-morph`, or the language's syntax-tree tool) instead of find-and-replace.
- **Push invariants into deterministic checks.** Prefer refinement types, import-boundary/lint rules, and runtime assertions over prose comments.
- **Name a repeated literal once:** spacing, radius, duration, threshold.
- **The project's linter passes with no new violations before done:** Biome, SwiftLint, `cargo clippy`, or what the project configures. Fix a violation; never add it to a baseline or disable the rule.
- **A test CI does not run protects nothing.** Wire it in or report it.

Review treats a second implementation of a domain rule, a client re-deriving a server value, and a file pushed past the size ceiling as fix-before-merge.
