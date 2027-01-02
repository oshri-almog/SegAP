#!/bin/bash
# flash.sh <app or project folder> <port> <MAC> [erase]: writes apps/<app>/build (or <folder>/build of a project of your own: an existing
# folder, or an argument with / in it, USING.md) to the board with that MAC, and to no other. A device whose main USB port is a network adapter
# is asked to become the console first (touch.py), and may come back on another port
set -e
if [ -d "$1" ] || [[ "$1" == */* ]] || [[ "$1" == *\\* ]]; then A=$(cd "$1" && pwd)/build; else A=$(cd "$(dirname "$0")" && pwd)/apps/$1/build; fi
MAC=$3
PY=/c/Espressif/tools/python/v5.5.5/venv/Scripts/python.exe
export PYTHONIOENCODING=utf-8
PORT=$("$PY" "$(dirname "$0")/components/segap_usbport/touch.py" "$2") || exit 1
PORT=${PORT%$'\r'}
T="$PY -m esptool --chip esp32p4 --port $PORT"
$T --after no_reset read_mac 2>&1 | grep -qi "MAC: *$MAC" || { echo "the board on $PORT is not $MAC (or doesn't answer)"; exit 1; }
[ "$4" = erase ] && $T --after no_reset erase_flash 2>&1 | tail -2
cd "$A" && $T -b 921600 --before default_reset --after hard_reset write_flash @flash_args 2>&1 | grep -aE 'Hash|rror|Wrote|Hard'
