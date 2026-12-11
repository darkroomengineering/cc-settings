# cc-settings bootstrap for Windows - PowerShell mirror of setup.sh.
# All install logic lives in src\setup.ts. This file exists to:
#   1. Handle `irm ... | iex` by cloning the repo if not already on disk.
#   2. Ensure Bun is installed.
#   3. exec `bun "$Repo\src\setup.ts" --source="$Repo" @Args`.
#
# Remote one-liner (default auto target):
#   powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.ps1 | iex"
# Remote with flags (script-block invocation populates $Args):
#   powershell -ExecutionPolicy Bypass -c "& ([scriptblock]::Create((irm https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.ps1))) --light"
#
# Flags (forwarded to src\setup.ts):
#   --target=TARGET   auto, claude, codex, antigravity, both, claude-antigravity, or all (default: auto)
#   --light           smaller product-specific profile; see docs\install.md
#   --typesafe-key=<key>  TypeSafe key for verbatim Jev compaction (prompted when interactive)
#   --fresh           reinstall as if from scratch; see docs\install.md
#   --accept-overrides  apply changed personal-overrides.json without asking
#   --rollback[=TS]   restore newest backup (or a timestamp match)
#   --uninstall       remove cc-settings-managed files from selected target
#   --dry-run         print planned actions only
#   --status          print installed vs packaged version info
#   --migrate-only    Claude only; combined targets migrate only Claude
#   --interactive     prompt on settings.json conflicts (also: $env:CC_INTERACTIVE=1)
#   --help, -h
# Unknown flags and invalid flag values fail closed.

$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/darkroomengineering/engine.git"

# --- Resolve repo dir --------------------------------------------------------

# Under `irm | iex` there is no script file, so MyCommand.Path is $null -
# guard before Split-Path (binding $null to -Path is a terminating error).
$ScriptPath = $MyInvocation.MyCommand.Path
$ScriptDir = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { $null }
# Bootstrap whenever there is no full checkout next to this script: `irm |
# iex` (no script file at all), a lone downloaded setup.ps1, and the npm
# installer stub all land here and clone the official repo first.
if (-not $ScriptDir -or -not (Test-Path $ScriptDir) -or -not (Test-Path (Join-Path $ScriptDir "src\setup.ts"))) {
    # No checkout next to the script - clone into a temp dir.
    $Clone = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-settings-" + [System.Guid]::NewGuid().ToString("N"))
    Write-Host "Fetching cc-settings..."
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        Write-Error "git is required for remote install. Install git or clone manually: git clone $RepoUrl"
        exit 1
    }
    # --quiet keeps git off stderr: under Windows PowerShell 5.1 with
    # ErrorActionPreference=Stop, redirected stderr becomes terminating errors.
    # Ignore Git URL rewrites, hooks and redirects when fetching executable code.
    $SavedGitEnv = @(Get-ChildItem Env:GIT_*)
    try {
        Remove-Item Env:GIT_*
        $env:GIT_CONFIG_NOSYSTEM = "1"
        $env:GIT_CONFIG_GLOBAL = "/dev/null"
        $env:GIT_TERMINAL_PROMPT = "0"
        git -c core.hooksPath=/dev/null -c http.followRedirects=false clone --quiet --branch main --depth 1 $RepoUrl $Clone
    }
    finally {
        Remove-Item Env:GIT_*
        foreach ($Entry in $SavedGitEnv) { Set-Item "Env:$($Entry.Name)" $Entry.Value }
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Error "git clone failed. Clone manually: git clone $RepoUrl"
        exit 1
    }
    try {
        & (Join-Path $Clone "setup.ps1") @Args
        exit $LASTEXITCODE
    }
    finally {
        Remove-Item -Recurse -Force $Clone -ErrorAction SilentlyContinue
    }
}

# --- Ensure Bun --------------------------------------------------------------

function Ensure-Bun {
    if (Get-Command bun -ErrorAction SilentlyContinue) { return }
    Write-Host "Bun not found - installing via https://bun.sh/install..."
    try {
        Invoke-RestMethod bun.sh/install.ps1 | Invoke-Expression
    }
    catch {
        Write-Error "Bun install failed. Install manually: https://bun.sh/docs/installation"
        exit 1
    }
    # The installer adds ~/.bun/bin to PATH for future shells; add it now too.
    $BunBin = Join-Path $HOME ".bun\bin"
    if (Test-Path $BunBin) {
        $env:PATH = "$BunBin;$env:PATH"
    }
    if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
        Write-Error "bun install completed but 'bun' is not on PATH. Re-run from a new shell."
        exit 1
    }
}

Ensure-Bun

# --- Delegate to src\setup.ts ------------------------------------------------

Push-Location $ScriptDir
try {
    # Idempotent dep install for the TS side. Output stays visible: silencing
    # via `2>$null` turns native stderr into terminating errors under Windows
    # PowerShell 5.1 with ErrorActionPreference=Stop.
    bun install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { bun install }

    $SetupTs = Join-Path $ScriptDir "src\setup.ts"
    bun $SetupTs "--source=$ScriptDir" @Args
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
