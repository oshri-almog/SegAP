#!/bin/sh
# SegAP for OpenWrt: the installer. Run it on the router as root:
#
#   wget -O /tmp/install.sh https://github.com/oshri-almog/SegAP/releases/download/openwrt-v@VERSION@/install.sh
#   sh /tmp/install.sh                 # look at the router, choose the edition that fits, install it
#   sh /tmp/install.sh --dry-run       # only say what it would do
#
# Options:
#   --edition auto|full|launcher|lite   auto (default): full if the flash holds it, else the full edition from an SD
#                                       card or USB drive (launcher) if one is mounted, else lite
#   --storage <path>                    SegAP storage for the launcher (default: the first disk mounted under /mnt)
#   --source <dir|url>                  where the packages are (default: this script's folder if it holds them, else
#                                       the GitHub release of this version)
#   --enroll <link>                     enroll in a SegAP management server with the link it gave
#   --no-luci, --no-gl                  don't install the LuCI pages / the GL.iNet page
#   --luci-storage                      with the launcher, keep the LuCI pages on the storage too (only links on
#                                       flash), even when the flash has room for them
#   --yes                               don't ask before installing
#   --dry-run                           check and explain only; change nothing
#
# Nothing is started that wasn't configured: SegAP's networks come up only once they are set up (LuCI, the GL page
# or the management server). An existing SegAP of this version is kept; another version of the full edition is
# upgraded with `segapd upgrade`, the others with opkg.
set -u

V=@VERSION@
RELEASE=${SEGAP_RELEASE_URL:-https://github.com/oshri-almog/SegAP/releases/download/openwrt-v$V}
WORK=/tmp/segap-install
LUCI_MIN_KB=320     # luci-app-segap installs about 200 KB; jffs2 keeps erase blocks in reserve
GL_MIN_KB=32        # segap-gl-ui: about 16 KB
FULL_KB=2300        # segap: about 2.1 MB
LAUNCHER_KB=48      # segap-launcher: about 11 KB of files
LITE_KB=160         # segap-lite: about 100 KB
MARGIN_KB=256
STORAGE_MIN_MB=64

EDITION=auto; STORAGE=""; SOURCE=""; ENROLL=""; LUCI=1; LUCI_STORAGE=0; GL=1; YES=0; DRY=0
while [ $# -gt 0 ]; do
	case "$1" in
		--edition) EDITION=${2:-}; shift ;;
		--storage) STORAGE=${2:-}; shift ;;
		--source) SOURCE=${2:-}; shift ;;
		--enroll) ENROLL=${2:-}; shift ;;
		--no-luci) LUCI=0 ;;
		--luci-storage) LUCI_STORAGE=1 ;;
		--no-gl) GL=0 ;;
		--yes|-y) YES=1 ;;
		--dry-run|-n) DRY=1 ;;
		-h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
		*) echo "install.sh: unknown option $1 (--help)" >&2; exit 2 ;;
	esac
	shift
done

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
run() {
	if [ "$DRY" = 1 ]; then say "  (would run) $*"; return 0; fi
	say "  \$ $*"
	"$@"
}

[ "$(id -u 2>/dev/null || echo 0)" = 0 ] || die "run it as root"
case "$EDITION" in auto|full|launcher|lite) ;; *) die "--edition must be auto, full, launcher or lite" ;; esac

# ---------------------------------------------------------------- the router

step "This router"
[ -f /etc/openwrt_release ] || die "this is not OpenWrt (no /etc/openwrt_release)"
. /etc/openwrt_release
REL=${DISTRIB_RELEASE:-0}
MAJOR=${REL%%.*}
case "$MAJOR" in ''|*[!0-9]*) MAJOR=0 ;; esac
[ "$MAJOR" -ge 22 ] || [ "$REL" = SNAPSHOT ] || die "OpenWrt $REL: SegAP needs 22.03 or newer"

ARCH=$(opkg print-architecture 2>/dev/null | awk '$2 != "all" && $2 != "noarch" { a = $2 } END { print a }')
# FULL_ARCH: a segap ipk (the full edition on flash) is built for it. LAUNCH_ARCH: a segapd the launcher runs from
# storage: the MIPS ones, and every aarch64_* router with the one static arm64 build (BIN_ARCH).
FULL_ARCH=0; LAUNCH_ARCH=0; BIN_ARCH=$ARCH
case "$ARCH" in
	mipsel_24kc|mips_24kc) FULL_ARCH=1; LAUNCH_ARCH=1 ;;
	aarch64_*) LAUNCH_ARCH=1; BIN_ARCH=aarch64 ;;
esac

flash_kb() { { df -k /overlay 2>/dev/null || df -k /; } | awk 'NR == 2 { print $4 }'; }
FLASH=$(flash_kb)
MEM=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
installed() { opkg list-installed 2>/dev/null | awk -v p="$1" '$1 == p { print $3; f = 1 } END { exit !f }'; }
GLFW=0; [ -d /usr/share/oui/menu.d ] && [ -d /usr/lib/oui-httpd/rpc ] && GLFW=1
HAVE_LUCI=0; installed luci-base >/dev/null && HAVE_LUCI=1

say "  OpenWrt $REL ($ARCH), ${MEM} MB RAM, ${FLASH} KB of flash free"
[ "$GLFW" = 1 ] && say "  GL.iNet firmware: the SegAP page goes in its web UI (Applications -> SegAP)"
[ "$HAVE_LUCI" = 1 ] || say "  LuCI is not installed: the SegAP pages for it are skipped"

# SegAP storage: --storage, else the first disk filesystem mounted under /mnt that can run programs.
storage_ok() {
	d=$1
	[ -d "$d" ] || return 1
	free=$(df -m "$d" 2>/dev/null | awk 'NR == 2 { print $4 }')
	[ -n "$free" ] && [ "$free" -ge "$STORAGE_MIN_MB" ] || return 1
	t="$d/.segap-exec-test.$$"
	printf '#!/bin/sh\nexit 0\n' > "$t" 2>/dev/null || return 1
	chmod 755 "$t"; "$t" 2>/dev/null; rc=$?; rm -f "$t"
	return $rc
}
if [ -z "$STORAGE" ]; then
	for m in $(awk '$2 ~ "^/mnt/" && $1 ~ "^/dev/" { print $2 }' /proc/mounts); do
		if storage_ok "$m"; then STORAGE=$m; break; fi
	done
elif ! storage_ok "$STORAGE"; then
	die "$STORAGE can't be SegAP storage: it must be a mounted disk with $STORAGE_MIN_MB MB free that can run programs (ext4; not noexec)"
fi
[ -n "$STORAGE" ] && say "  Storage: $STORAGE ($(df -m "$STORAGE" | awk 'NR == 2 { print $4 }') MB free)"

CURRENT=""; CURVER=""
for p in segap segap-launcher segap-lite; do
	if v=$(installed $p); then CURRENT=$p; CURVER=$v; fi
done
[ -n "$CURRENT" ] && say "  Installed now: $CURRENT $CURVER"

# Dependencies missing now, and roughly what they take (opkg pulls in their own dependencies).
need=""; need_kb=0
want() { installed "$1" >/dev/null || { need="$need $1"; need_kb=$((need_kb + $2)); }; }
any_installed() { for p in "$@"; do installed "$p" >/dev/null && return 0; done; return 1; }
any_installed wpad-openssl wpad-wolfssl wpad-mbedtls wpad wpad-mesh-openssl wpad-mesh-wolfssl wpad-mesh-mbedtls \
	hostapd-openssl hostapd-wolfssl hostapd-mbedtls hostapd ||
	die "SegAP needs a full hostapd (wpad-openssl, -wolfssl, -mbedtls or wpad): the basic variants can't give each password its own network"
any_installed dnsmasq dnsmasq-full dnsmasq-dhcpv6 || die "SegAP needs dnsmasq"
any_installed firewall4 || die "SegAP needs firewall4 (OpenWrt 22.03's default firewall)"
want ip-full 420

# ---------------------------------------------------------------- the edition

fits_full() { [ "$FULL_ARCH" = 1 ] && [ "$FLASH" -ge $((FULL_KB + need_kb + 20 + MARGIN_KB)) ]; }
fits_launcher() { [ "$LAUNCH_ARCH" = 1 ] && [ -n "$STORAGE" ] && [ "$FLASH" -ge $((LAUNCHER_KB + need_kb + 20)) ]; }
fits_lite() { [ "$FLASH" -ge $((LITE_KB + need_kb)) ]; }

if [ "$EDITION" = auto ]; then
	if [ -n "$CURRENT" ]; then
		case "$CURRENT" in segap) EDITION=full ;; segap-launcher) EDITION=launcher ;; segap-lite) EDITION=lite ;; esac
		say "  Keeping the installed edition ($EDITION)"
	elif fits_full; then EDITION=full
	elif fits_launcher; then EDITION=launcher
	elif fits_lite; then EDITION=lite
		[ "$LAUNCH_ARCH" = 1 ] && [ -z "$STORAGE" ] && say "  The full edition runs on $ARCH from an SD card or USB drive (ext4, mounted under /mnt): none is mounted, so lite"
	else
		[ "$LAUNCH_ARCH" = 1 ] || say "  There is no full edition for $ARCH yet (mipsel_24kc, mips_24kc, and aarch64 from an SD card or USB drive)."
		[ -n "$STORAGE" ] || say "  No SD card or USB drive is mounted under /mnt (the full edition can run from one)."
		die "not enough flash: ${FLASH} KB free; the lite edition needs about $((LITE_KB + need_kb)) KB"
	fi
fi
case "$EDITION" in
	full) [ "$FULL_ARCH" = 1 ] || die "there is no full edition for $ARCH"
		[ "$CURRENT" = segap ] || fits_full || die "the full edition needs about $((FULL_KB + need_kb + MARGIN_KB)) KB of flash; ${FLASH} KB are free (try --edition launcher with a USB drive or SD card, or lite)"
		PKG=segap; FILE=segap_${V}_$ARCH.ipk ;;
	launcher) [ "$LAUNCH_ARCH" = 1 ] || die "there is no full edition for $ARCH"
		[ -n "$STORAGE" ] || die "the launcher runs the full edition from an SD card or USB drive: none is mounted under /mnt (ext4, $STORAGE_MIN_MB MB free)"
		want kmod-veth 12; want kmod-tun 16
		PKG=segap-launcher; FILE=segap-launcher_${V}_all.ipk ;;
	lite) want lua-eco 120
		PKG=segap-lite; FILE=segap-lite_${V}_all.ipk ;;
esac
[ "$EDITION" = full ] && want kmod-veth 12 && want kmod-tun 16

# Devices of one network that must not see each other: the kernel's part for the filter that keeps them apart. Not a
# dependency: without it SegAP runs and says so. From kernel 5.16 on (OpenWrt 24.10) nftables does it with nothing
# more; before that tc's kernel modules (and for lite tc itself) are needed. GL's firmware has them.
APART=""; APART_KB=0
nft_egress() { printf 'table netdev segap_try { chain c { type filter hook egress device "lo" priority 0; }; }\n' | nft -c -f - 2>/dev/null; }
if ! nft_egress; then
	if [ "$EDITION" = lite ]; then
		command -v tc >/dev/null 2>&1 && installed kmod-sched-core >/dev/null || { APART=tc-tiny; APART_KB=210; }
	else
		installed kmod-sched-core >/dev/null || { APART=kmod-sched-core; APART_KB=70; }
	fi
fi
if [ -n "$APART" ]; then
	left=$((FLASH - need_kb - APART_KB))
	[ -n "$CURRENT" ] || case "$EDITION" in full) left=$((left - FULL_KB)) ;; launcher) left=$((left - LAUNCHER_KB)) ;; lite) left=$((left - LITE_KB)) ;; esac
	if [ "$left" -lt 40 ]; then
		say "  No room for $APART (about $APART_KB KB): \"Devices can see each other: off\" will not separate devices on the same Wi-Fi band"
		APART=""; APART_KB=0
	fi
fi
[ "$EDITION" = full ] && [ "$GLFW" = 1 ] && installed tailscale >/dev/null && say "  Tailscale: the router's own is used (or one on storage for each network)"

say "  Edition: $EDITION ($PKG $V)"
case "$EDITION" in
	full) say "  Everything: networks, Tailscale per network, HaLow boards, management" ;;
	launcher) say "  Everything, with segapd on $STORAGE (a few KB on flash)" ;;
	lite) say "  Networks, HaLow boards and management; no Tailscale node per network" ;;
esac

# The UIs: LuCI from flash when it fits, from storage with the launcher, else skipped; the GL page when GL firmware.
LUCI_HOW=none
if [ "$LUCI" = 1 ] && [ "$HAVE_LUCI" = 1 ]; then
	if installed luci-app-segap >/dev/null; then LUCI_HOW=flash
	elif [ "$EDITION" = launcher ] && [ "$(cat "$STORAGE/segap/luci/version" 2>/dev/null)" = "$V" ]; then LUCI_HOW=storage-done
	else
		left=$((FLASH - need_kb - APART_KB))
		case "$EDITION" in full) left=$((left - FULL_KB)) ;; launcher) left=$((left - LAUNCHER_KB)) ;; lite) left=$((left - LITE_KB)) ;; esac
		[ -n "$CURRENT" ] && left=$((FLASH - need_kb - APART_KB))
		if [ "$EDITION" = launcher ] && [ "$LUCI_STORAGE" = 1 ]; then LUCI_HOW=storage
		elif [ "$left" -ge "$LUCI_MIN_KB" ]; then LUCI_HOW=flash
		elif [ "$EDITION" = launcher ]; then LUCI_HOW=storage
		else say "  LuCI pages: skipped (they need about $LUCI_MIN_KB KB of flash; manage it from the management server or the GL page)"
		fi
	fi
	installed rpcd-mod-ucode >/dev/null || [ "$LUCI_HOW" = none ] || want rpcd-mod-ucode 40
fi
case "$LUCI_HOW" in
	flash|storage) say "  LuCI pages: from $LUCI_HOW (Services -> SegAP)" ;;
	storage-done) say "  LuCI pages: on $STORAGE already (Services -> SegAP)" ;;
esac
GL_DO=0
[ "$GL" = 1 ] && [ "$GLFW" = 1 ] && { installed segap-gl-ui >/dev/null || [ "$FLASH" -ge $((GL_MIN_KB + need_kb)) ]; } && GL_DO=1
[ "$GL_DO" = 1 ] && say "  GL.iNet page: Applications -> SegAP"
[ -n "$need" ] && say "  Also needed from the OpenWrt feeds:$need (opkg update; internet)"
[ -n "$APART" ] && say "  Also from the feeds: $APART (keeps the devices of one network apart where they must not see each other)"
[ -n "$CURRENT" ] && [ "$CURRENT" != "$PKG" ] && say "  $CURRENT is removed first (the editions conflict); the settings in /etc/segap stay"

if [ "$DRY" = 1 ]; then
	step "Dry run: nothing was changed"
	exit 0
fi
if [ "$YES" != 1 ] && [ -t 0 ]; then
	printf '\nInstall now? [y/N] '
	read -r a
	case "$a" in y|Y|yes) ;; *) say "Nothing was changed."; exit 0 ;; esac
fi

# ---------------------------------------------------------------- the packages

step "Packages"
mkdir -p "$WORK"
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
[ -z "$SOURCE" ] && [ -f "$here/$FILE" ] && SOURCE=$here
[ -z "$SOURCE" ] && SOURCE=$RELEASE

fetch() {
	case "$SOURCE" in
		http://*|https://*)
			# curl first when it is there: OpenWrt 24.10's uclient-fetch (also its wget) timed out on github.com on a
			# GL-MT300N whose curl got through.
			if command -v curl >/dev/null 2>&1; then
				curl -fsSL --connect-timeout 20 -m 300 -o "$WORK/$1" "$SOURCE/$1" && return 0
			fi
			uclient-fetch -q -T 60 -O "$WORK/$1" "$SOURCE/$1" || wget -q -O "$WORK/$1" "$SOURCE/$1" || return 1 ;;
		*) cp "$SOURCE/$1" "$WORK/$1" || return 1 ;;
	esac
}
fetch SHA256SUMS || die "can't get $SOURCE/SHA256SUMS (internet? --source)"
get() {
	fetch "$1" || die "can't get $SOURCE/$1"
	sum=$(awk -v f="$1" '$2 == f || $2 == "*" f { print $1 }' "$WORK/SHA256SUMS")
	[ -n "$sum" ] || die "$1 is not in SHA256SUMS"
	[ "$(sha256sum "$WORK/$1" | awk '{ print $1 }')" = "$sum" ] || die "$1: wrong SHA-256 (a broken download?)"
	say "  $1: checked"
}

if [ -n "$need" ]; then
	run opkg update || die "opkg update failed (internet?)"
	# shellcheck disable=SC2086
	run opkg install $need || die "could not install$need"
fi

if [ -n "$CURRENT" ] && [ "$CURRENT" != "$PKG" ]; then
	# another edition: its prerm stops SegAP; opkg keeps /etc/segap (the settings, the enrollment)
	run opkg remove --force-depends "$CURRENT" || die "could not remove $CURRENT"
	CURRENT=""; CURVER=""
fi
if [ "$CURRENT" = "$PKG" ] && [ "$CURVER" = "$V" ]; then
	say "  $PKG $V is installed already"
else
	get "$FILE"
	case "$EDITION" in
		full)
			if [ "$CURRENT" = segap ]; then run /usr/sbin/segapd upgrade "$WORK/$FILE" || die "the upgrade failed (segapd ctl upgrade_status)"
			else run opkg install "$WORK/$FILE" || die "could not install $FILE"
			fi ;;
		launcher)
			BIN=segapd-$BIN_ARCH-unpacked
			get "$BIN"
			run mkdir -p "$STORAGE/segap/bin" "$STORAGE/segap/pkg"
			run cp "$WORK/$BIN" "$STORAGE/segap/bin/segapd.new"
			run chmod 755 "$STORAGE/segap/bin/segapd.new"
			run mv "$STORAGE/segap/bin/segapd.new" "$STORAGE/segap/bin/segapd"
			rm -f "$WORK/$BIN"
			run opkg install "$WORK/$FILE" || die "could not install $FILE" ;;
		lite)
			run opkg install "$WORK/$FILE" || die "could not install $FILE" ;;
	esac
	rm -f "$WORK/$FILE"
fi

case "$LUCI_HOW" in
	flash)
		if ! installed luci-app-segap >/dev/null || [ "$(installed luci-app-segap)" != "$V" ]; then
			get "luci-app-segap_${V}_all.ipk"
			run opkg install "$WORK/luci-app-segap_${V}_all.ipk" || say "  (the LuCI pages could not be installed; SegAP works without them)"
		fi ;;
	storage)
		get "luci-app-segap_${V}_all.ipk"
		run cp "$WORK/luci-app-segap_${V}_all.ipk" "$STORAGE/segap/pkg/"
		run /usr/sbin/segapd luci-install "$STORAGE/segap/pkg/luci-app-segap_${V}_all.ipk" || say "  (the LuCI pages could not be linked; SegAP works without them)" ;;
esac
if [ "$GL_DO" = 1 ] && { ! installed segap-gl-ui >/dev/null || [ "$(installed segap-gl-ui)" != "$V" ]; }; then
	get "segap-gl-ui_${V}_all.ipk"
	run opkg install "$WORK/segap-gl-ui_${V}_all.ipk" || say "  (the GL page could not be installed; SegAP works without it)"
fi

# Last: an upgrade of the full edition needs the flash it takes, and SegAP works without it.
if [ -n "$APART" ]; then
	{ [ "$(flash_kb)" -ge $((APART_KB + 40)) ] && { [ -n "$need" ] || run opkg update; } && run opkg install "$APART"; } ||
		say "  ($APART could not be installed. SegAP works without it, but \"Devices can see each other: off\" does not separate devices on the same Wi-Fi band; SegAP's status page says what to do)"
fi

# ---------------------------------------------------------------- the service, the enrollment

step "SegAP"
run /etc/init.d/segap enable
/etc/init.d/segap running >/dev/null 2>&1 || run /etc/init.d/segap start
if [ -n "$ENROLL" ]; then
	case "$ENROLL" in *'"'*|*\\*) die "the enrollment link has a quote or backslash in it" ;; esac
	printf '{"link":"%s"}' "$ENROLL" > "$WORK/enroll.json"; chmod 600 "$WORK/enroll.json"
	say "  \$ segapd ctl mgmt_enroll (the link)"
	/usr/sbin/segapd ctl mgmt_enroll < "$WORK/enroll.json"; echo
	rm -f "$WORK/enroll.json"
fi
rm -rf "$WORK"

step "Done: $PKG $V"
[ "$LUCI_HOW" != none ] && say "  LuCI: Services -> SegAP"
[ "$GL_DO" = 1 ] && say "  GL.iNet web UI: Applications -> SegAP"
say "  Command line: segapd ctl status"
exit 0
