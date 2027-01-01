# Builds the native helper(s) into the app's jniLibs (packaged as lib*.so so Android extracts them to disk).
# Requires the Android NDK (r27): C:\Android\Sdk\ndk\27.2.12479018, $env:ANDROID_HOME\ndk\27.2.12479018, or r27d under
# $env:LOCALAPPDATA\Android\Sdk\ndk-extract. API level 29: the app runs on Android 10 and later.
$ErrorActionPreference = 'Stop'
$ndks = @('C:\Android\Sdk\ndk\27.2.12479018')
if ($env:ANDROID_HOME) { $ndks += Join-Path $env:ANDROID_HOME 'ndk\27.2.12479018' }
if ($env:LOCALAPPDATA) { $ndks += Join-Path $env:LOCALAPPDATA 'Android\Sdk\ndk-extract\android-ndk-r27d' }
$ndk = $ndks | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $ndk) { throw "no Android NDK found in: $($ndks -join ', ')" }
$cc = Join-Path $ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin\aarch64-linux-android29-clang.cmd'
$out = Join-Path $PSScriptRoot '..\app\src\main\jniLibs\arm64-v8a'
New-Item -ItemType Directory -Force $out | Out-Null
& $cc -O2 -Wall -Wextra -fPIE -pie -s -o (Join-Path $out 'libmhwl.so') (Join-Path $PSScriptRoot 'mhwl.c')
if ($LASTEXITCODE -ne 0) { throw "compile failed" }
Get-Item (Join-Path $out 'libmhwl.so') | Select-Object Name, Length
