# build.ps1 -Chip esp32c5|esp32c6 -Out <folder>: builds the radio's firmware (ESP-Hosted 2.13.1's "slave" with our additions) in <folder>/<chip>
# and leaves there the file for the radio, segap-radio_<build>_<chip>.bin, and its .elf: keep that one, nothing of a crash can be read without it.
# -Hosted: ESP-Hosted's sources, else those that came with apps/segap (configure it once). Needs git and ESP-IDF 5.5.5, no internet.
param(
    [Parameter(Mandatory=$true)][ValidateSet('esp32c5', 'esp32c6')][string]$Chip,
    [Parameter(Mandatory=$true)][string]$Out,
    [string]$Hosted)
$ErrorActionPreference = 'Stop'
if (-not $Hosted) { $Hosted = "$PSScriptRoot\..\apps\segap\managed_components\espressif__esp_hosted" }      # Windows PowerShell knows its folder only here
function Stop-Build([string]$text) { Write-Host $text; exit 1 }
# the same rule for everything this starts: the PC stays usable
(Get-Process -Id $PID).PriorityClass = 'BelowNormal'

$Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
$repo = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
if ("$Out\".StartsWith("$repo\", 'OrdinalIgnoreCase')) { Stop-Build "$Out lies in the repository: choose another folder" }
if (-not (Test-Path "$Hosted\slave\main")) { Stop-Build "ESP-Hosted's sources are not in $Hosted" }
if (-not (Test-Path "$PSScriptRoot\main\segap_now_cp.c")) { Stop-Build 'main\segap_now_cp.c is missing' }
$build = [regex]::Match((Get-Content "$PSScriptRoot\lane_wire.h" -Raw), '#define LANE_RADIO_BUILD\s+(\d+)').Groups[1].Value
$v = [regex]::Match((Get-Content "$Hosted\slave\main\esp_hosted_coprocessor_fw_ver.h" -Raw),
    'MAJOR_1\s+(\d+)\s+#define\s+PROJECT_VERSION_MINOR_1\s+(\d+)\s+#define\s+PROJECT_VERSION_PATCH_1\s+(\d+)')
$version = "$($v.Groups[1]).$($v.Groups[2]).$($v.Groups[3])"
if ($version -ne '2.13.1') { Stop-Build "ESP-Hosted in $Hosted is $version, the patch is for 2.13.1" }

# Fresh sources each time; build\ stays, so a second run is short
$work = "$Out\$Chip"; $slave = "$work\slave"
New-Item -ItemType Directory -Force $slave | Out-Null
foreach ($d in "$work\common", "$slave\main") { if (Test-Path $d) { Remove-Item -Recurse -Force $d } }
Copy-Item -Recurse "$Hosted\common" "$work\common"
Copy-Item -Recurse "$Hosted\slave\main" "$slave\main"
Copy-Item "$Hosted\slave\CMakeLists.txt", "$Hosted\slave\partitions.$Chip.csv", "$Hosted\slave\sdkconfig.defaults", "$Hosted\slave\sdkconfig.defaults.$Chip", "$PSScriptRoot\sdkconfig.segap" $slave
if (Test-Path "$slave\sdkconfig") { Remove-Item "$slave\sdkconfig" }
$env:GIT_CEILING_DIRECTORIES = $Out     # else git takes a repository further up for the one to patch, and changes nothing
Push-Location $work
git apply --whitespace=nowarn "$PSScriptRoot\patches\esp_hosted-2.13.1-slave.patch"
$ok = $LASTEXITCODE -eq 0
Pop-Location
if (-not $ok -or -not (Select-String -Quiet segap_lane_cp_announce "$slave\main\sdio_slave_api.c")) { Stop-Build 'the patch does not fit these sources' }
Copy-Item "$PSScriptRoot\main\segap_*", "$PSScriptRoot\lane_wire.h" "$slave\main"

$ErrorActionPreference = 'Continue'     # warnings on stderr are no end
. 'C:\Espressif\tools\Microsoft.v5.5.5.PowerShell_profile.ps1' *> $null
$env:IDF_COMPONENT_MANAGER = '0'        # its parts from the registry are for a console that is off
$py = "$env:IDF_PYTHON_ENV_PATH\Scripts\python.exe"
& $py "$env:IDF_PATH\tools\idf.py" -C $slave -B "$slave\build" "-DIDF_TARGET=$Chip" '-DSDKCONFIG_DEFAULTS=sdkconfig.defaults;sdkconfig.segap' build
if ($LASTEXITCODE) { Stop-Build 'the build failed' }
if (Select-String -Quiet '^CONFIG_BT_ENABLED=y|^CONFIG_ESP_HOSTED_CP_BT=y' "$slave\sdkconfig") { Stop-Build 'Bluetooth is still on: sdkconfig.segap was not used' }
$name = "$work\segap-radio_${build}_$Chip"
& $py "$PSScriptRoot\..\tools\mkradio.py" "$slave\build\network_adapter.bin" $version $build "$name.bin"
if ($LASTEXITCODE) { exit 1 }
Copy-Item "$slave\build\network_adapter.elf" "$name.elf"
Write-Host "ready: $name.bin"
