# darkroom-settings

Installs [Engine, Darkroom Engineering's setup for Claude Code, Codex, and Antigravity](https://github.com/darkroomengineering/engine).

```bash
npx darkroom-settings
```

Flags are forwarded to the installer — every `setup.sh` flag works:

```bash
npx darkroom-settings --light --auto-update=on
npx darkroom-settings --dry-run
npx darkroom-settings --status
```

`bunx darkroom-settings` works the same way. On Windows, the same command runs the
PowerShell installer.

## What this package is

A downloader, nothing more. It fetches the official bootstrap script over
HTTPS and runs it; the bootstrap then clones the Engine repository from
its pinned GitHub origin and installs from that clone. The configuration is
not bundled in the npm package.

Requirements: Node 18+, git, and bash (macOS/Linux) or PowerShell (Windows).
The bootstrap installs [Bun](https://bun.sh) if it is missing.

## Publishing (maintainers)

The stub is versioned independently of Engine — it only changes when the
downloader itself changes, not per Engine release.

```bash
cd npm-installer
npm publish --otp=<code>   # publish requires a 2FA one-time password
```

Bump `version` here manually before publishing; the stub is not part of the
Engine release cycle.
