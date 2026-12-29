#!/bin/sh
# Runs tests of SegAP in a virtual Debian 13 machine with simulated radios. README.md says how to start the container this runs in.
#
#   run.sh packages                            only gets QEMU
#   run.sh prepare                             and makes the machine's disk
#   run.sh <segap_..._amd64.deb> [test ...]    makes it if it is missing, and runs the named tests (default: all of them)
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
CACHE=${VM_CACHE:-/vm} # a Docker volume: the downloaded image, the prepared disk, QEMU's packages
LIMIT=${VM_LIMIT:-1140} # seconds for everything, so that a machine that hangs doesn't keep the PC busy
[ -e /.dockerenv ] || [ -n "${CI:-}" ] || { echo "run.sh: only in a container (README.md)" >&2; exit 1; }
[ -d "$CACHE" ] || { echo "run.sh: there is no $CACHE: mount the volume there (README.md)" >&2; exit 1; }
[ -e /dev/kvm ] || echo "run.sh: no /dev/kvm: the machine will be very slow, and time limits may end tests" >&2

# QEMU from Debian. Its packages stay in the volume, so that a second run needs no network.
need="qemu-system-x86 qemu-utils e2fsprogs python3 ca-certificates"
if ! command -v qemu-system-x86_64 >/dev/null; then
	export DEBIAN_FRONTEND=noninteractive
	echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/quick
	if [ "$(cat "$CACHE/apt/complete" 2>/dev/null)" != "$need" ]; then
		mkdir -p "$CACHE/apt/partial"
		rm -f "$CACHE"/apt/*.deb
		apt-get -qq update
		# shellcheck disable=SC2086 # a list
		apt-get -qq install -y --download-only --no-install-recommends -o "Dir::Cache::archives=$CACHE/apt" \
			-o APT::Sandbox::User=root $need >/dev/null
		echo "$need" > "$CACHE/apt/complete"
	fi
	# By apt, not dpkg: it knows the order.
	apt-get -qq install -y --no-install-recommends "$CACHE"/apt/*.deb >/tmp/apt.log 2>&1 || { tail -n 20 /tmp/apt.log >&2; exit 1; }
fi
[ "$*" != packages ] || exit 0
exec timeout -k 10 "$LIMIT" python3 -u "$HERE/vm.py" "$CACHE" "$@"
