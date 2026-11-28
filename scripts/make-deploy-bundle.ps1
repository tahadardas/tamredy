# Package a committed server source snapshot. Build images only for an explicit Linux target.
[CmdletBinding()]
param(
    [string]$SourceCommit = 'HEAD',
    [ValidateSet('source-build', 'linux/amd64', 'linux/arm64')]
    [string]$ServerArchitecture = 'source-build'
)
$ErrorActionPreference = 'Stop'
$releaseRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$releaseOutput = Join-Path $releaseRoot 'deploy'
if ($ServerArchitecture -ne 'source-build') {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Docker Engine is required to build prebuilt images.' }
    & docker info *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Docker Engine is unavailable. Use source-build mode.' }
}
& python (Join-Path $PSScriptRoot 'package-rc3-source.py') $releaseRoot $releaseOutput $SourceCommit $ServerArchitecture
if ($LASTEXITCODE -ne 0) { throw "RC4 packaging failed ($LASTEXITCODE)." }
