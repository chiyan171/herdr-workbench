#Requires -Version 5.1
[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [string]$Target = $(if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }),
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')]
    [string]$Ref = 'main',
    [Parameter(ParameterSetName = 'Install')][switch]$DryRun,
    # Opt-in: a skill for Claude Code, Codex and OpenCode and two hc roles, in the user's own folders.
    [Parameter(ParameterSetName = 'Install')][switch]$AgentGuide,
    [Parameter(ParameterSetName = 'Rollback', Mandatory = $true)][switch]$Rollback,
    [Parameter(ParameterSetName = 'Uninstall', Mandatory = $true)][switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$node = (Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) { throw 'Install Node.js 22.5 or later, then reopen PowerShell.' }
$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Target)
$mode = $PSCmdlet.ParameterSetName.ToLowerInvariant()
if ($DryRun) { $mode = 'dry-run' }
$temp = $null
try {
    $root = $PSScriptRoot
    if (-not $root -or -not (Test-Path -LiteralPath (Join-Path $root 'scripts/install-overlay.mjs') -PathType Leaf)) {
        $temp = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString()))).FullName
        $zip = Join-Path $temp 'workbench.zip'
        Invoke-WebRequest -UseBasicParsing -Uri "https://codeload.github.com/chiyan171/herdr-workbench/zip/$Ref" -OutFile $zip
        Expand-Archive -LiteralPath $zip -DestinationPath $temp
        $root = (Get-ChildItem -LiteralPath $temp -Directory | Select-Object -First 1).FullName
    }
    $options = @()
    if ($AgentGuide) { $options += '--agent-guide' }
    & $node (Join-Path $root 'scripts/install-overlay.mjs') $mode $destination @options
    if ($LASTEXITCODE -ne 0) { throw "Herdr Workbench maintenance failed (exit $LASTEXITCODE)." }
} finally {
    if ($temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
