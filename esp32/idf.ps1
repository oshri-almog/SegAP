# idf.ps1 <app or project folder> <idf.py arguments>: runs idf.py of ESP-IDF 5.5.5 for esp32/apps/<app>, or for a project of your own
# elsewhere (an existing folder, or any argument with / or \ in it: USING.md), in this process only
param([Parameter(Mandatory=$true)][string]$App, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest)
$p = 'C:\Espressif\tools\Microsoft.v5.5.5.PowerShell_profile.ps1'
. $p *> $null
$dir = if ((Test-Path -LiteralPath $App -PathType Container) -or $App -match '[\\/]') { (Resolve-Path -LiteralPath $App).Path } else { "$PSScriptRoot\apps\$App" }
& $env:IDF_PYTHON_ENV_PATH\Scripts\python.exe "$env:IDF_PATH\tools\idf.py" -C "$dir" @Rest
exit $LASTEXITCODE
