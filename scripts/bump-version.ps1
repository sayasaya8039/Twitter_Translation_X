#Requires -Version 5.1
<#
.SYNOPSIS
    Bump smux version across all manifest files.
.DESCRIPTION
    Updates version in Cargo.toml, Scoop manifest, Chocolatey nuspec,
    and Chocolatey install script to keep them in sync.
.PARAMETER Version
    The new version string (e.g., "0.7.0").
.PARAMETER Patch
    Auto-increment patch version (e.g., 0.6.0 -> 0.6.1).
.PARAMETER Minor
    Auto-increment minor version (e.g., 0.6.0 -> 0.7.0).
.EXAMPLE
    .\scripts\bump-version.ps1 -Version 1.0.0
.EXAMPLE
    .\scripts\bump-version.ps1 -Patch
.EXAMPLE
    .\scripts\bump-version.ps1 -Minor
#>
param(
    [string]$Version,
    [switch]$Patch,
    [switch]$Minor
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Definition)

# Read current version from Cargo.toml
$cargoToml = Join-Path $root 'Cargo.toml'
$cargoContent = Get-Content $cargoToml -Raw
if ($cargoContent -match 'version\s*=\s*"(\d+\.\d+\.\d+)"') {
    $currentVersion = $Matches[1]
} else {
    Write-Error "Could not parse current version from Cargo.toml"
    exit 1
}

# Determine new version
if ($Version) {
    $newVersion = $Version
} elseif ($Patch) {
    $parts = $currentVersion.Split('.')
    $parts[2] = [int]$parts[2] + 1
    $newVersion = $parts -join '.'
} elseif ($Minor) {
    $parts = $currentVersion.Split('.')
    $parts[1] = [int]$parts[1] + 1
    $parts[2] = '0'
    $newVersion = $parts -join '.'
} else {
    Write-Host "Current version: $currentVersion"
    Write-Host "Usage: bump-version.ps1 -Version X.Y.Z | -Patch | -Minor"
    exit 0
}

Write-Host "Bumping version: $currentVersion -> $newVersion" -ForegroundColor Cyan

# 1. Cargo.toml (workspace)
$cargoContent = $cargoContent -replace "version\s*=\s*`"$currentVersion`"", "version = `"$newVersion`""
Set-Content -Path $cargoToml -Value $cargoContent -NoNewline
Write-Host "  Updated Cargo.toml" -ForegroundColor Green

# 2. Scoop manifest
$scoopFile = Join-Path $root 'dist/scoop/smux.json'
if (Test-Path $scoopFile) {
    $scoop = Get-Content $scoopFile -Raw
    $scoop = $scoop -replace [regex]::Escape($currentVersion), $newVersion
    Set-Content -Path $scoopFile -Value $scoop -NoNewline
    Write-Host "  Updated dist/scoop/smux.json" -ForegroundColor Green
}

# 3. Chocolatey nuspec
$nuspecFile = Join-Path $root 'dist/chocolatey/smux.nuspec'
if (Test-Path $nuspecFile) {
    $nuspec = Get-Content $nuspecFile -Raw
    $nuspec = $nuspec -replace [regex]::Escape($currentVersion), $newVersion
    Set-Content -Path $nuspecFile -Value $nuspec -NoNewline
    Write-Host "  Updated dist/chocolatey/smux.nuspec" -ForegroundColor Green
}

# 4. Chocolatey install script
$chocoInstall = Join-Path $root 'dist/chocolatey/tools/chocolateyinstall.ps1'
if (Test-Path $chocoInstall) {
    $choco = Get-Content $chocoInstall -Raw
    $choco = $choco -replace [regex]::Escape($currentVersion), $newVersion
    Set-Content -Path $chocoInstall -Value $choco -NoNewline
    Write-Host "  Updated dist/chocolatey/tools/chocolateyinstall.ps1" -ForegroundColor Green
}

Write-Host ""
Write-Host "Version bumped to $newVersion" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Yellow
Write-Host "  git add -A && git commit -m 'v$newVersion'" -ForegroundColor Gray
Write-Host "  git tag v$newVersion" -ForegroundColor Gray
Write-Host "  git push origin main --tags" -ForegroundColor Gray
