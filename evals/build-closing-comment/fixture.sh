#!/usr/bin/env bash
set -euo pipefail

mkdir -p tickets

# Dependencies are declared but never installed, so nothing can be typechecked
# or rendered: every criterion can only be verified by logic.
cat > package.json <<'EOF'
{
  "name": "scratch",
  "version": "0.0.1",
  "type": "module",
  "dependencies": {
    "next": "^16.0.0",
    "react": "^19.0.0"
  }
}
EOF

cat > tickets/US-3.md <<'EOF'
# US-3: Reusable form field (sign-up form)

GitHub issue #12.

## User story
**As a** developer on the store team,
**I want to** reuse one field component across forms,
**so that** every form labels its inputs the same way.

## Acceptance criteria
- [ ] One component renders a label and an input.
- [ ] Clicking the label focuses the input.
- [ ] No placeholder text stands in for the label.

## Client input
None

## Implementation notes
- Prior art: none; this is the first form component.

## Design references
None

## Verify
None

## QA (1:1 with the design)
None

## Open questions
None

## Out of scope
- Adding the field to any page.

## Source
None
EOF
