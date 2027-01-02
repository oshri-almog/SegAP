# build.ps1 -Chip esp32c5|esp32c6 -Out <folder>: builds the radio's firmware (ESP-Hosted 2.13.1's "slave" with our additions) in <folder>/<chip>
# and leaves there the file for the radio, segap-radio_<number>_<chip>.bin, and its .elf: keep that one, nothing of a crash can be read without it.
# -Hosted: ESP-Hosted's sources, else those that came with apps/segap (configure it once). Needs git and ESP-IDF, no internet.
# -Idf: the same version as the ESP32-P4's firmware, or its Zigbee and Thread refuse this radio. Found in C:\esp\<version>\esp-idf.
# -Number: for a trial. The radio announces it and the file carries it in place of LANE_RADIO_BUILD, which stays what the ESP32-P4 asks for.
# -Extra: a file with further settings, for a trial or for sdkconfig.multipan. Use another -Out for it.
param(
    [Parameter(Mandatory=$true)][ValidateSet('esp32c5', 'esp32c6')][string]$Chip,
    [Parameter(Mandatory=$true)][string]$Out,
    [string]$Hosted,
    [string]$Idf = 'v5.5.6',
    [ValidateRange(0, 65535)][int]$Number = 0,
    [string]$Extra)
$ErrorActionPreference = 'Stop'
if (-not $Hosted) { $Hosted = "$PSScriptRoot\..\apps\segap\managed_components\espressif__esp_hosted" }      # Windows PowerShell knows its folder only here
function Stop-Build([string]$text) { Write-Host $text; exit 1 }

$Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
$repo = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
if ("$Out\".StartsWith("$repo\", 'OrdinalIgnoreCase')) { Stop-Build "$Out lies in the repository: choose another folder" }
if (-not (Test-Path "$Hosted\slave\main")) { Stop-Build "ESP-Hosted's sources are not in $Hosted" }
if (-not (Test-Path "C:\esp\$Idf\esp-idf\components")) { Stop-Build "ESP-IDF $Idf is not in C:\esp" }
if ($Extra -and -not (Test-Path $Extra)) { Stop-Build "$Extra is missing" }
if (-not (Test-Path "$PSScriptRoot\main\segap_now_cp.c")) { Stop-Build 'main\segap_now_cp.c is missing' }
$build = [regex]::Match((Get-Content "$PSScriptRoot\lane_wire.h" -Raw), '#define LANE_RADIO_BUILD\s+(\d+)').Groups[1].Value
if ($Number) { $build = $Number }
$v = [regex]::Match((Get-Content "$Hosted\slave\main\esp_hosted_coprocessor_fw_ver.h" -Raw),
    'MAJOR_1\s+(\d+)\s+#define\s+PROJECT_VERSION_MINOR_1\s+(\d+)\s+#define\s+PROJECT_VERSION_PATCH_1\s+(\d+)')
$version = "$($v.Groups[1]).$($v.Groups[2]).$($v.Groups[3])"
if ($version -ne '2.13.1') { Stop-Build "ESP-Hosted in $Hosted is $version, the patch is for 2.13.1" }

# One build at a time on this PC: others wait for the same name. It is free again when this script ends, however it ends
$m = New-Object Threading.Mutex($false, 'Global\SegAPBuild')
try { [void]$m.WaitOne() } catch [Threading.AbandonedMutexException] {}

# Fresh sources each time; build\ stays, so a second run is short
$work = "$Out\$Chip"; $slave = "$work\slave"
New-Item -ItemType Directory -Force $slave | Out-Null
foreach ($d in "$work\common", "$slave\main") { if (Test-Path $d) { Remove-Item -Recurse -Force $d } }
Copy-Item -Recurse "$Hosted\common" "$work\common"
Copy-Item -Recurse "$Hosted\slave\main" "$slave\main"
Copy-Item "$Hosted\slave\CMakeLists.txt", "$Hosted\slave\partitions.$Chip.csv", "$Hosted\slave\sdkconfig.defaults", "$Hosted\slave\sdkconfig.defaults.$Chip", "$PSScriptRoot\sdkconfig.segap" $slave
if ($Extra) { Copy-Item $Extra "$slave\sdkconfig.extra" }
if (Test-Path "$slave\sdkconfig") { Remove-Item "$slave\sdkconfig" }
$env:GIT_CEILING_DIRECTORIES = $Out     # else git takes a repository further up for the one to patch, and changes nothing
Push-Location $work
git apply --whitespace=nowarn "$PSScriptRoot\patches\esp_hosted-2.13.1-slave.patch"
$ok = $LASTEXITCODE -eq 0
Pop-Location
if (-not $ok -or -not (Select-String -Quiet segap_lane_cp_announce "$slave\main\sdio_slave_api.c")) { Stop-Build 'the patch does not fit these sources' }
Copy-Item "$PSScriptRoot\main\segap_*", "$PSScriptRoot\lane_wire.h" "$slave\main"

$ErrorActionPreference = 'Continue'     # warnings on stderr are no end
Remove-Item env:MSYSTEM -ErrorAction SilentlyContinue      # of Git Bash: ESP-IDF refuses it
. 'C:\Espressif\tools\Microsoft.v5.5.5.PowerShell_profile.ps1' *> $null     # the tools are the same for all of 5.5
$env:IDF_PATH = "C:\esp\$Idf\esp-idf"; $env:ESP_IDF_VERSION = '5.5'
$env:IDF_COMPONENT_MANAGER = '0'        # its parts from the registry are for a console that is off
$env:SOURCE_DATE_EPOCH = '1798761600'   # OpenThread writes the time of its build into the image: without this no two are the same
$py = "$env:IDF_PYTHON_ENV_PATH\Scripts\python.exe"
$defaults = 'sdkconfig.defaults;sdkconfig.segap'
if ($Extra) { $defaults += ';sdkconfig.extra' }
& $py "$env:IDF_PATH\tools\idf.py" -C $slave -B "$slave\build" "-DIDF_TARGET=$Chip" "-DSDKCONFIG_DEFAULTS=$defaults" "-DSEGAP_RADIO_BUILD=$Number" reconfigure
if ($LASTEXITCODE -eq 0) { & ninja -j8 -C "$slave\build" }
if ($LASTEXITCODE) { Stop-Build 'the build failed' }
if (Select-String -Quiet '^CONFIG_BT_ENABLED=y|^CONFIG_ESP_HOSTED_CP_BT=y' "$slave\sdkconfig") { Stop-Build 'Bluetooth is still on: sdkconfig.segap was not used' }
# A function of ESP-IDF with another name wouldn't be wrapped, and nobody would say so
$map = Get-Content "$slave\build\network_adapter.map" -Raw
if ($map -match 'esp_openthread_uart\.c\.obj\)\s' -or $map -notmatch '__wrap_otPlatUartSend') { Stop-Build "the RCP's stream doesn't go over the lane" }
$name = "$work\segap-radio_${build}_$Chip"
& $py "$PSScriptRoot\..\tools\mkradio.py" "$slave\build\network_adapter.bin" $version $build "$name.bin"
if ($LASTEXITCODE) { exit 1 }
Copy-Item "$slave\build\network_adapter.elf" "$name.elf"
Write-Host "ready: $name.bin"
