# Rules

Path-conditioned rules that Claude Code loads based on file context.

## How It Works

Rules use `paths:` frontmatter to specify when they should be loaded:

```yaml
---
paths:
  - "**/*.tsx"
  - "components/**/*"
---

# Rule content here
```

Claude Code automatically loads relevant rules based on:
- Files currently open
- Files being edited
- Files being discussed

## Available Rules

| Rule | Loaded When |
|------|-------------|
| `code-shape.md` | Working with `.swift`, `.rs`, `.ts`, `.tsx`, `.js`, `.jsx`, `.kt`, `.py`, or `.go` files — one implementation per domain rule, single-purpose functions, size ceilings, type safety, pure domain logic, the linter as the gate |
| `react.md` | Working with `.tsx`, `.jsx`, `components/`, or `app/` |
| `typescript.md` | Working with `.ts`, `.tsx` files |
| `style.md` | Working with CSS, SCSS, or any `.tsx`/`.jsx` file — CSS Modules, Tailwind, stack constraints, mobile baseline, worst-case data |
| `accessibility.md` | Working with `.tsx`, `.jsx`, `.html`, or `.ts` under `components/` |
| `security.md` | Working with any `.ts`/`.tsx`/`.js` file, API routes, lib code, or env files |
| `performance.md` | Working with `.tsx`, `.jsx`, or `.ts` under a `components/`, `hooks/`, or `webgl/` folder — stack forms, streaming, frame loops, budgets |
| `ui-fix.md` | Working with `.tsx`, `.jsx`, `.css`, `.scss`, or `.ts` under `components/` — UI bug-fix workflow, screenshot-first |
| `motion-physics.md` | Working with `.tsx`, `.jsx`, or `.ts` under `components/` — should-it-animate gate, easing and duration tokens, gesture/spring physics, animation vocabulary |
| `writing.md` | Working with `.tsx`, `.jsx`, `.mdx`, `.html`, `.astro`, `.vue`, `.svelte`, `content/`, `messages/`, or `locales/` — copy built from facts, the structures and words that read as generated, punctuation and casing |
| `design.md` | Working with `.tsx`, `.jsx`, `.html`, `.astro`, `.vue`, `.svelte`, `.css`, or `.scss` — the brief before a landing page, the templated landing page, visual tells, and when an element earns its place |
| `swift-animation.md` | Working with `.swift` files — SwiftUI animation at the display's maximum frame rate (WWDC23 "Explore SwiftUI animation") |
| `swift.md` | Working with `.swift` files — code shape and SwiftLint limits, concurrency (Swift 6.2 isolation settings), Sendable, Swift Testing, `Logger` |
| `apple-design.md` | Working with `.swift` files — Liquid Glass and system chrome, toolbars and sidebars, type, color, app icon (Apple HIG) |
| `windows-design.md` | Working with `.xaml` or `.xaml.cs` files — Mica and Acrylic, title bar, geometry, type ramp, theme resources, motion (WinUI 3) |
| `android-design.md` | Working with `.kt` files — Material 3 theme, adaptive navigation, edge-to-edge, touch targets (Jetpack Compose) |
| `releases.md` | Working with `.github/workflows/`, `ship.json`, or `fastlane/` files — release credentials live in each repo's `release` environment, loaded from the maintainer's vault; which apps release from the studio Mac runner and which deploy through Vercel or Railway |
| `git.md` | Working with `.git/`, `.gitignore`, or `.github/` files; `/land` and `/dr-review` read it explicitly |

## Adding New Rules

1. Create `rulename.md` in `rules/`
2. Add `paths:` frontmatter with glob patterns
3. Write rule content in markdown

Rules are automatically picked up by Claude Code. This page lives in `docs/` because a file in `rules/` loads whenever its paths match; keep reference material out of `rules/`.
