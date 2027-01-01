#!/bin/sh
# Installs or upgrades SegAP on a Raspberry Pi with Raspberry Pi OS, or on another board with Debian 13 or Armbian ("trixie",
# 64 bit):
#
#   curl -fsSL https://raw.githubusercontent.com/oshri-almog/SegAP/master/openwrt/package/linux/install.sh | sudo sh
#
# Options (after "sudo sh -s --"):
#   --dry-run          only look at this device and say what would be done; nothing is changed or downloaded
#   --version <v>      this version instead of the newest one (also an older one)
#
# By hand instead: download segap_<version>_arm64.deb and SHA256SUMS from https://github.com/oshri-almog/SegAP/releases,
# then: sha256sum --ignore-missing -c SHA256SUMS && sudo apt install ./segap_<version>_arm64.deb
#
# Installing changes no network setting, and no Wi-Fi starts before it is set up on SegAP's web page.
#
# For tests: SEGAP_RELEASE_URL (https:// only) is the folder with the package and SHA256SUMS; SEGAP_TEST=1 also accepts
# amd64 and a system without a running systemd.
set -u

REPO=oshri-almog/SegAP
API=https://api.github.com/repos/$REPO/releases
CACHE=/var/cache/segap-root # segapd's upgrade finds the running version's package here
NEED_MB=200

say() { printf '%s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die() {
	printf '\nSegAP is not installed: %s\n' "$*" >&2
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
active() { systemctl is-active "$1" 2>/dev/null | grep -qx active; } # also a pattern: a line for each unit

# ------------------------------------------------------------------ this device

check_system() {
	step "This device"
	# Read with sed, not run: the file has more variables than the two.
	id=$(sed -n 's/^ID=//p' /etc/os-release 2>/dev/null | tr -d '"')
	version=$(sed -n 's/^VERSION_ID=//p' /etc/os-release 2>/dev/null | tr -d '"')
	name=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | tr -d '"')
	model=''
	[ ! -r /proc/device-tree/model ] || model=$(tr -d '\000' < /proc/device-tree/model)
	note "${model:-An unknown model}, ${name:-an unknown system}"
	case "$id:$version" in
	debian:13) ;;
	raspbian:*) die "this is the 32-bit Raspberry Pi OS. SegAP needs the 64-bit one (trixie): choose it in Raspberry Pi Imager" ;;
	*) die "it needs Raspberry Pi OS or Debian 13 (trixie), 64 bit. This is ${name:-another system}" ;;
	esac
	have apt-get || die "there is no apt on this system"
	have curl || die "it downloads with curl, which isn't there: sudo apt install curl"
	ARCH=$(dpkg --print-architecture)
	case "$ARCH:${SEGAP_TEST:-}" in
	arm64:*) ;;
	amd64:1) note "amd64: for tests only" ;;
	*) die "it needs a 64-bit ARM system (arm64). This one is $ARCH" ;;
	esac
	if [ ! -d /run/systemd/system ]; then
		[ "${SEGAP_TEST:-}" = 1 ] || die "systemd doesn't run here"
	fi
	for dir in /usr /var; do
		free=$(df -Pm "$dir" | awk 'NR == 2 { print $4 }')
		[ "${free:-0}" -ge $NEED_MB ] || die "there is not enough free space: ${free:-0} MB in $dir, $NEED_MB MB are needed"
	done
	INSTALLED=$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap 2>/dev/null | sed -n 's/^ii *//p')
	[ -z "$INSTALLED" ] || note "SegAP $INSTALLED is installed"
	# Looked at now: at its first start segapd writes settings of its own, with no network on.
	SETTINGS=''
	[ ! -e /etc/segap/config.json ] || SETTINGS=1
}

# check_radio: SegAP can wait for an adapter that is plugged in later, so nothing here stops the installation.
check_radio() {
	if ! have iw; then
		note "Wi-Fi: can't be checked yet (the program iw comes with SegAP)"
		return
	fi
	several='' single=''
	for phy in /sys/class/ieee80211/*; do
		[ -e "$phy" ] || continue
		modes=$(iw phy "${phy##*/}" info 2>/dev/null | awk '/Supported interface modes:/ { on = 1; next } on && $1 == "*" { print $2; next } { on = 0 }')
		where="the built-in Wi-Fi"
		case "$(readlink -f "$phy/device")" in */usb*) where="a USB adapter" ;; esac
		if echo "$modes" | grep -qx AP/VLAN; then several=$where
		elif echo "$modes" | grep -qx AP; then single=$where; fi
	done
	if [ -n "$several" ]; then
		note "Wi-Fi: $several can carry several networks"
	elif [ -n "$single" ]; then
		note "Wi-Fi: $single can carry one SegAP network, and not while it is this device's own connection."
		note "For several networks plug in a USB Wi-Fi adapter whose driver can do AP/VLAN."
	else
		note "Wi-Fi: no radio here can be an access point. SegAP waits for a USB Wi-Fi adapter that can."
	fi
}

# check_neighbours: programs SegAP can't run beside (it looks again, and closer, before it starts an access point).
check_neighbours() {
	[ ! -e /etc/raspap ] || die "RaspAP is installed. Both make access points and change the same settings: remove RaspAP first"
	! active firewalld.service || die "firewalld runs and drops the packets of SegAP's networks. Switch it off (sudo systemctl disable --now firewalld) or use ufw"
	if active NetworkManager.service && active systemd-networkd.service; then
		die "NetworkManager and systemd-networkd both run. Only one of them may run the network: switch the other off first. Run: networkctl. It lists every connection, also those that systemd-networkd leaves alone. If the line of this device's own connection says \"unmanaged\", NetworkManager runs it: sudo systemctl disable --now systemd-networkd.socket systemd-networkd.service. If it says \"configured\", systemd-networkd runs it: sudo systemctl disable --now NetworkManager.service"
	fi
	! active hostapd.service || die "another access point runs (hostapd.service). Switch it off: sudo systemctl disable --now hostapd"
	! active 'hostapd@*.service' || die "another access point runs. Its name is in: systemctl list-units 'hostapd@*'. Switch it off: sudo systemctl disable --now hostapd@<name>"
	if have nmcli; then
		for uuid in $(nmcli -t -f UUID,TYPE connection show --active 2>/dev/null | sed -n 's/:802-11-wireless$//p'); do
			if [ "$(nmcli -g 802-11-wireless.mode connection show "$uuid" 2>/dev/null)" = ap ]; then
				hotspot=$(nmcli -g connection.id connection show "$uuid" 2>/dev/null)
				die "NetworkManager's hotspot \"$hotspot\" runs. Switch it off: sudo nmcli connection modify $uuid connection.autoconnect no && sudo nmcli connection down $uuid"
			fi
		done
	fi
	if have nft; then
		# SegAP gets along with iptables' chains (ufw, Docker), which are in the tables "filter" and Docker's own. A chain
		# of the user's in another table that drops by default can't be opened by anyone else's rule.
		drops=$(nft list ruleset 2>/dev/null | awk '
			$1 == "table" { t = $2 " " $3 }
			/hook (input|forward) / && /policy drop/ && t !~ /^(ip|ip6) filter$/ && t !~ /^inet (segap|sgfw)$/ { print t; exit }')
		[ -z "$drops" ] || die "the nftables table \"$drops\" drops everything it doesn't know, also SegAP's networks. Give its chains the policy accept first"
	fi
	if ! active NetworkManager.service && ! active systemd-networkd.service && [ -d /run/systemd/system ]; then
		note "Neither NetworkManager nor systemd-networkd runs here. SegAP works without them, but nothing then looks after this device's own connections for it"
	fi
}

# ------------------------------------------------------------------ the release

# fetch <url> <file> <limit>: over HTTPS only, also after a redirect. An answer without an end must not fill the card.
fetch() {
	case "$1" in https://*) ;; *) return 1 ;; esac
	# Not with wget: it follows a redirect to http, also with --https-only.
	curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 20 --retry 2 -m 900 --max-filesize "$3" -o "$2" "$1"
}

good_version() { printf '%s\n' "$1" | grep -qxE '[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}'; }

# newest: the newest release for Linux. Those of the phone app and the routers are in the same list, 30 on a page.
newest() {
	: > "$TMP/versions"
	for page in 1 2 3 4 5; do
		fetch "$API?per_page=30&page=$page" "$TMP/list" 4M || break
		tr ',' '\n' < "$TMP/list" | sed -n 's/.*"tag_name"[^"]*"\([^"]*\)".*/\1/p' > "$TMP/tags"
		sed -n 's/^linux-v//p' "$TMP/tags" >> "$TMP/versions"
		[ "$(wc -l < "$TMP/tags")" -ge 30 ] || break
	done
	grep -xE '[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}' "$TMP/versions" | sort -V | tail -n 1
}

# get_package: the package is complete and the release's before anything is changed.
get_package() {
	step "Download"
	base=${SEGAP_RELEASE_URL:-https://github.com/$REPO/releases/download/linux-v$VERSION}
	case "$base" in https://*) ;; *) die "the release's address must begin with https://" ;; esac
	DEB=segap_${VERSION}_$ARCH.deb
	fetch "$base/SHA256SUMS" "$TMP/SHA256SUMS" 64K || die "can't get $base/SHA256SUMS. Is this device online, and does this version exist?"
	sum=$(awk -v f="$DEB" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP/SHA256SUMS")
	printf '%s\n' "$sum" | grep -qxE '[0-9a-f]{64}' || die "$DEB is not in the release's SHA256SUMS"
	fetch "$base/$DEB" "$TMP/$DEB" 64M || die "the download of $base/$DEB broke off. Run this again"
	[ "$(sha256sum "$TMP/$DEB" | cut -d' ' -f1)" = "$sum" ] || die "$DEB has the wrong SHA-256: the download is damaged, or it isn't the release's file. Nothing was changed"
	[ "$(dpkg-deb --field "$TMP/$DEB" Package 2>/dev/null) $(dpkg-deb --field "$TMP/$DEB" Version 2>/dev/null) $(dpkg-deb --field "$TMP/$DEB" Architecture 2>/dev/null)" = "segap $VERSION $ARCH" ] ||
		die "$DEB isn't the package its name says. Nothing was changed"
	note "$DEB: complete"
}

# apt_install: the packages SegAP needs are all downloaded before the first one is installed, so a lost connection changes
# nothing. No package of the user's is removed for it. </dev/null: this script itself may be on the standard input.
apt_install() {
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove --allow-downgrades \
		-o DPkg::Lock::Timeout=300 -o APT::Sandbox::User=root -o Dpkg::Options::=--force-confold "$TMP/$DEB" < /dev/null
}

install_package() {
	step "Installation"
	if ! apt_install; then
		note "Once more, with new package lists"
		apt-get update < /dev/null || die "the package lists can't be read (sudo apt update). Is this device online?"
		if ! apt_install; then
			state=$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap 2>/dev/null)
			case "$state" in
			ii*) die "apt could not install $VERSION; SegAP ${state#ii } is unchanged. The reason is above" ;;
			"" | un* | rc*) die "apt could not install it, and nothing of it is left on this device. The reason is above" ;;
			*) die "apt broke off in the middle. When the reason above is gone, run this again, or: sudo dpkg --configure -a" ;;
			esac
		fi
	fi
	# For the way back at a later upgrade. Aside and renamed: never half a file.
	if cp "$TMP/$DEB" "$CACHE/new.tmp" && chmod 600 "$CACHE/new.tmp" && sync "$CACHE/new.tmp" && mv "$CACHE/new.tmp" "$CACHE/$DEB"; then
		for f in "$CACHE"/segap_*.deb; do
			[ "$f" = "$CACHE/$DEB" ] || rm -f "$f"
		done
	else
		rm -f "$CACHE/new.tmp"
	fi
}

# ------------------------------------------------------------------ the password, the end

# has_password: segapduser has one.
has_password() { segapd passwd --status 2>/dev/null | grep -q '^segapduser  *set'; }

# read_hidden <question>: one line from the terminal into $answer, not shown. The question comes last: a password that is
# typed or pasted at once must not be shown either.
read_hidden() {
	old=$(stty -g < /dev/tty) || return 1
	trap 'stty "$old" < /dev/tty; exit 130' INT TERM HUP
	stty -echo < /dev/tty || return 1
	printf '%s' "$1" > /dev/tty
	IFS= read -r answer < /dev/tty || answer=
	stty "$old" < /dev/tty
	trap 'exit 130' INT TERM HUP
	printf '\n' > /dev/tty
}

ask_password() {
	has_password && return
	# A terminal, and not only its name. In a shell of its own: a failed ":" would end this one.
	(: < /dev/tty) 2>/dev/null || return 0
	step "Password"
	say "It opens SegAP's web page (user segapduser), and nothing else on this device."
	say "10 to 128 characters: English letters, digits and signs. Press Enter to set it later on the web page."
	while :; do
		read_hidden "Password: " || return 0
		[ -n "$answer" ] || return 0
		first=$answer
		read_hidden "The same again: " || return 0
		if [ "$first" != "$answer" ]; then
			say "The two differ. Once more, or Enter to skip."
			continue
		fi
		# printf is part of the shell, so the password is in no process list.
		if printf '%s\n' "$first" | segapd passwd; then break; fi
		say "Once more, or Enter to skip."
	done
	first='' answer=''
}

# wait_for <command...>: segapd makes its certificate when it starts for the first time.
wait_for() {
	n=0
	until text=$("$@" 2>/dev/null) && [ -n "$text" ]; do
		n=$((n + 1))
		[ $n -lt "${SEGAP_WAIT:-30}" ] || return 1
		sleep 1
	done
	printf '%s\n' "$text"
}

finish() {
	step "SegAP $VERSION is installed"
	ip=$(ip -4 route get 192.0.2.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
	[ ! -d /run/systemd/system ] || active segap.service || note "Its service doesn't run. See: sudo journalctl -u segap"
	[ -n "$ip" ] || ip="(this device's address)"
	port=$(segapd webui port 2>/dev/null) || port=8443
	say "Web page:     https://$ip:$port"
	# This name is known in the home network only where that service tells it.
	! active avahi-daemon.service || say "              https://$(hostname).local:$port"
	if print=$(wait_for segapd webui fingerprint); then
		say "Certificate:  SHA-256 $print"
		say "              The browser warns about it once, as it is this device's own. Compare the fingerprint, then go on."
	else
		say "Certificate:  its fingerprint isn't there yet. Later: sudo segapd webui fingerprint"
	fi
	if has_password; then
		say "Sign in with the password of segapduser."
	elif code=$(wait_for segapd webui setup-code); then
		say "Setup code:   $code"
		say "              Valid for 30 minutes, once. A new one: sudo segapd webui setup-code"
	else
		say "Setup code:   sudo segapd webui setup-code"
	fi
	say ""
	if [ -n "$SETTINGS" ]; then
		say "SegAP's settings are as they were."
	else
		say "No Wi-Fi has started and no network setting was changed. Set SegAP up on its web page."
	fi
	say "To remove it: sudo apt remove segap (with its settings: sudo apt purge segap)"
}

# ------------------------------------------------------------------ all of it

# In a function that the last line calls: a script that was cut off on its way here does nothing.
main() {
	DRY=0 VERSION=''
	while [ $# -gt 0 ]; do
		case "$1" in
		--dry-run | -n) DRY=1 ;;
		--version)
			VERSION=${2:-}
			good_version "$VERSION" || die "--version needs a version like 0.9.3-1"
			shift
			;;
		*) die "unknown option $1 (--dry-run, --version <version>)" ;;
		esac
		shift
	done
	[ "$(id -u)" = 0 ] || die "run it with sudo"
	export LC_ALL=C.UTF-8
	PATH=$PATH:/usr/local/sbin:/usr/sbin:/sbin # "su" without "-" leaves them out

	check_system
	check_radio
	check_neighbours
	if [ $DRY = 1 ]; then
		step "Dry run: nothing was changed"
		note "SegAP ${VERSION:-(the newest version)} can be installed here"
		exit 0
	fi

	TMP=$(mktemp -d /var/tmp/segap-install.XXXXXX) || die "can't make a folder in /var/tmp"
	trap 'rm -rf "${TMP:?}"' EXIT
	trap 'exit 130' INT TERM HUP
	if [ -z "$VERSION" ]; then
		VERSION=$(newest)
		[ -n "$VERSION" ] || die "can't find the newest version on GitHub. Is this device online? A certain one: --version <version>"
	fi
	if [ "$INSTALLED" = "$VERSION" ] && [ -f "$CACHE/segap_${VERSION}_$ARCH.deb" ] && [ -z "$(dpkg --verify segap 2>&1)" ]; then
		note "It is the version you asked for: nothing to install"
	else
		get_package
		install_package
	fi
	ask_password
	finish
}

main "$@"
