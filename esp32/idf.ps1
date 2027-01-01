# idf.ps1 <app> <idf.py arguments>: runs idf.py of ESP-IDF 5.5.5 for esp32/apps/<app>, in this process only
param([Parameter(Mandatory=$true)][string]$App, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest)
$p = 'C:\Espressif\tools\Microsoft.v5.5.5.PowerShell_profile.ps1'
. $p *> $null
& $env:IDF_PYTHON_ENV_PATH\Scripts\python.exe "$env:IDF_PATH\tools\idf.py" -C "$PSScriptRoot\apps\$App" @Rest
exit $LASTEXITCODE
