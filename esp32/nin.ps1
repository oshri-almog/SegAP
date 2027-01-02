# nin.ps1 <app or project folder> [jobs]: quick rebuild after a change of sources only (no new files, components or settings). A project of
# your own elsewhere: its folder (USING.md). jobs: how many at once, 0 = as many as ninja likes
param([Parameter(Mandatory=$true)][string]$App, [int]$Jobs = 0)
. 'C:\Espressif\tools\Microsoft.v5.5.5.PowerShell_profile.ps1' *> $null
$dir = if ((Test-Path -LiteralPath $App -PathType Container) -or $App -match '[\\/]') { (Resolve-Path -LiteralPath $App).Path } else { "$PSScriptRoot\apps\$App" }
$j = @()
if ($Jobs -gt 0) { $j = @("-j$Jobs") }      # an if that gives one element would give a text, not a list
$out = & ninja @j -C "$dir\build" 2>&1 | ForEach-Object { "$_" }
$c = $LASTEXITCODE
$out | Select-String -Pattern 'error:|FAILED|undefined reference|warning: unused|binary size' | Select-Object -First 25 | ForEach-Object { $_.Line }
"ninja exit $c"; exit $c
