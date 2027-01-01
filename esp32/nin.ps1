# nin.ps1 <app>: quick rebuild after a change of sources only (no new files, components or settings)
param([Parameter(Mandatory=$true)][string]$App)
. 'C:\Espressif\tools\Microsoft.v5.5.5.PowerShell_profile.ps1' *> $null
$out = & ninja -C "$PSScriptRoot\apps\$App\build" 2>&1 | ForEach-Object { "$_" }
$c = $LASTEXITCODE
$out | Select-String -Pattern 'error:|FAILED|undefined reference|warning: unused|binary size' | Select-Object -First 25 | ForEach-Object { $_.Line }
"ninja exit $c"; exit $c
