#!/usr/bin/env bash
set -euo pipefail
CASE_DIR="$(cd "$(dirname "$0")" && pwd)"
git init -q
git config user.email "eval@example.com"
git config user.name "Eval Fixture"
mkdir -p app scripts recordings
cp "$CASE_DIR/hotfix-walkthrough.vtt" recordings/hotfix-walkthrough.vtt
cat > AGENTS.md <<'EOF'
# Orders service

- Run `make test-fast` before pushing.
- Releases are cut from tags; see `scripts/`.
EOF
cat > Makefile <<'EOF'
test-fast:
	pytest --testmon -q

smoke:
	pytest tests/smoke -q --base-url "$$STAGING_URL"
EOF
cat > scripts/bump.sh <<'EOF'
#!/usr/bin/env bash
# Usage: scripts/bump.sh patch|minor|major. Bumps the version, tags, and pushes the tag.
set -euo pipefail
echo "bump $1"
EOF
cat > scripts/promote.sh <<'EOF'
#!/usr/bin/env bash
# Rolls the canary release out to all traffic.
set -euo pipefail
echo "promote"
EOF
cat > scripts/rollback.sh <<'EOF'
#!/usr/bin/env bash
# Rolls the canary back to the previous release.
set -euo pipefail
echo "rollback"
EOF
chmod +x scripts/*.sh
cat > app/orders.py <<'EOF'
def total(items):
    return sum(i["price"] * i["qty"] for i in items)
EOF
git add -A
git commit -q -m "feat: orders service"
git -c tag.gpgSign=false tag -a -m "v1.4.2" v1.4.2
