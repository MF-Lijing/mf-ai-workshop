param(
  [string]$Message = "",
  [string]$Remote = "origin",
  [string]$Branch = "main"
)
# One-command deploy for mf-ai-workshop: rebuild deploy/ -> commit -> push (Cloudflare Pages builds on push).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

Write-Host "[1/4] Rebuild deploy/ ..."
& python -X utf8 tools/build_deploy.py --config-dir config/Idmon_AI
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: build_deploy.py failed"; exit 1 }

Write-Host "[2/4] Stage changes ..."
& git add -A
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: git add failed"; exit 1 }
$pending = & git status --porcelain
if (-not $pending) { Write-Host "Nothing to commit. Nothing pushed."; exit 0 }

Write-Host "[3/4] Commit ..."
if (-not $Message) { $Message = "deploy: update " + (Get-Date -Format "yyyy-MM-dd HH:mm") }
& git commit -m $Message
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: git commit failed"; exit 1 }

$cur = & git rev-parse --abbrev-ref HEAD
if ($cur -ne $Branch) {
  Write-Host "ERROR: current branch is '$cur', expected '$Branch'. Commit created locally but NOT pushed."
  exit 2
}

Write-Host "[4/4] Push to $Remote/$Branch ..."
& git push $Remote $Branch
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: git push failed"; exit 1 }

Write-Host "Done. Cloudflare Pages will build deploy/ automatically on push."
& git log -1 --oneline
exit 0
