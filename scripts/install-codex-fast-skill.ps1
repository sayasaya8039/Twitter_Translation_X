Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-RepositoryRoot {
    param(
        [string]$StartDirectory
    )

    $current = Resolve-Path -LiteralPath $StartDirectory
    while ($null -ne $current) {
        $candidate = Join-Path $current ".git"
        if (Test-Path -LiteralPath $candidate) {
            return $current.Path
        }
        $parent = Split-Path -Parent $current.Path
        if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $current.Path) {
            break
        }
        $current = Get-Item -LiteralPath $parent
    }

    throw "Git リポジトリのルートを特定できませんでした: $StartDirectory"
}

function Get-CodexHome {
    if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) {
        return $env:CODEX_HOME
    }

    return Join-Path $HOME ".codex"
}

function Get-MarkdownBody {
    param(
        [string]$Content
    )

    if ($Content.StartsWith("---")) {
        $match = [regex]::Match(
            $Content,
            '^---\r?\n.*?\r?\n---\r?\n?',
            [System.Text.RegularExpressions.RegexOptions]::Singleline
        )
        if ($match.Success) {
            return $Content.Substring($match.Length).Trim()
        }
    }

    return $Content.Trim()
}

function Write-Utf8NoBom {
    param(
        [string]$Path,
        [string]$Content
    )

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

$repoRoot = Get-RepositoryRoot -StartDirectory (Get-Location).Path
$sourceCommand = Join-Path $repoRoot ".claude\commands\fast.md"
if (-not (Test-Path -LiteralPath $sourceCommand)) {
    throw "ソースコマンドが見つかりません: $sourceCommand"
}

$codexHome = Get-CodexHome
$skillDir = Join-Path $codexHome "skills\fast"
$agentsDir = Join-Path $skillDir "agents"

New-Item -ItemType Directory -Force -Path $agentsDir | Out-Null

$sourceContent = Get-Content -LiteralPath $sourceCommand -Raw -Encoding UTF8
$body = Get-MarkdownBody -Content $sourceContent

$skillContent = @"
---
name: fast
description: Speed-first workflow for short tasks, small fixes, quick investigation, and minimal implementations that should be carried through end-to-end with the smallest reasonable change set. Use when the user wants a fast path, lightweight fix, minimal patch, or quick repo-local execution similar to `/fast`.
---

$body

## Codex Note

- Treat this skill as the Codex app counterpart of `.claude/commands/fast.md`.
- Keep changes minimal, prefer parallel inspection, and complete the task in one pass when practical.
"@

$openAiYaml = @"
interface:
  display_name: "Fast"
  short_description: "Speed-first quick fix and minimal implementation"
  default_prompt: "Use `$fast to investigate quickly, implement the smallest reasonable change, and finish with concise verification."
"@

Write-Utf8NoBom -Path (Join-Path $skillDir "SKILL.md") -Content $skillContent
Write-Utf8NoBom -Path (Join-Path $agentsDir "openai.yaml") -Content $openAiYaml

$validator = "C:\Users\Owner\.codex\skills\.system\skill-creator\scripts\quick_validate.py"
if (Test-Path -LiteralPath $validator) {
    $previousPythonUtf8 = $env:PYTHONUTF8
    try {
        $env:PYTHONUTF8 = "1"
        python $validator $skillDir
        if ($LASTEXITCODE -ne 0) {
            throw "skill validation failed: $skillDir"
        }
    }
    finally {
        if ($null -eq $previousPythonUtf8) {
            Remove-Item Env:PYTHONUTF8 -ErrorAction SilentlyContinue
        }
        else {
            $env:PYTHONUTF8 = $previousPythonUtf8
        }
    }
}

Write-Output "Installed Codex skill: $skillDir"
