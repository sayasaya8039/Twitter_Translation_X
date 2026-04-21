#Requires -Version 5.1
<#
.SYNOPSIS
  Add Windows Defender exclusions for common dev hot paths (speed up WSL/Git Bash/git/cargo workloads).

.DESCRIPTION
  This script adds path/process exclusions that commonly reduce IO latency for development workflows.
  Administrator privileges are required.

.PARAMETER ProjectRoot
  Project root path. Defaults to current directory.

.EXAMPLE
  .\scripts\add-defender-exclusions.ps1 -ProjectRoot D:\NEXTCLOUD\Windows_app\smux
#>

param(
    [string]$ProjectRoot = (Get-Location).Path
)

$ErrorActionPreference = "Stop"

function Ensure-Admin {
    $current = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($current)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Administrator privileges are required. Re-run PowerShell as Administrator."
    }
}

function Add-PathExclusion([string]$PathValue) {
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return }
    if (-not (Test-Path -LiteralPath $PathValue)) { return }
    Write-Host "Add path exclusion: $PathValue" -ForegroundColor Cyan
    Add-MpPreference -ExclusionPath $PathValue
}

function Add-ProcessExclusion([string]$ProcessName) {
    if ([string]::IsNullOrWhiteSpace($ProcessName)) { return }
    Write-Host "Add process exclusion: $ProcessName" -ForegroundColor Cyan
    Add-MpPreference -ExclusionProcess $ProcessName
}

Ensure-Admin

$root = (Resolve-Path -LiteralPath $ProjectRoot).Path
Write-Host "Project root: $root" -ForegroundColor Green

$pathTargets = @(
    (Join-Path $root ".git"),
    (Join-Path $root "target"),
    (Join-Path $root "node_modules"),
    (Join-Path $root ".next"),
    (Join-Path $root "dist"),
    (Join-Path $root "build")
)

foreach ($path in $pathTargets) {
    Add-PathExclusion -PathValue $path
}

$processTargets = @(
    "smux.exe",
    "cargo.exe",
    "rustc.exe",
    "git.exe",
    "wsl.exe",
    "bash.exe"
)

foreach ($p in $processTargets) {
    Add-ProcessExclusion -ProcessName $p
}

Write-Host "Done. Defender exclusions have been updated." -ForegroundColor Green
