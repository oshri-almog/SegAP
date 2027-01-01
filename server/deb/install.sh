#!/bin/sh
# Installs or upgrades the SegAP management server, without Docker, on a board or a computer with Debian 13 or Armbian
# ("trixie", 64 bit):
#
#   curl -fsSLO https://github.com/oshri-almog/SegAP/releases/download/mgmt-v0.1.0-1/install.sh
#   sudo sh install.sh
#
# Options:
#   --yes              ask nothing
#   --dry-run          only look at this device and say what would be done; nothing is changed or downloaded
#   --version <v>      this version instead of the newest one
#   --deb <file>       a package that is already on this device
#
# It adds two package sources, each only if this system can't get the program otherwise: NodeSource for Node.js 22, and
# Timescale for TimescaleDB. Both may supply nothing but exactly these packages (/etc/apt/preferences.d/segap-mgmt).
#
# For tests: SEGAP_RELEASE_URL (https:// only) is the folder with the package and SHA256SUMS.
set -u

REPO=oshri-almog/SegAP
API=https://api.github.com/repos/$REPO/releases
SOURCES=/etc/apt/sources.list.d
NODE_KEY=/etc/apt/keyrings/segap-mgmt-nodesource.asc
TS_KEY=/etc/apt/keyrings/segap-mgmt-timescale.asc
NO_MAIN=/etc/postgresql-common/createcluster.d/segap-mgmt-install.conf

say() { printf '%s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die() {
	printf '\nThe SegAP management server is not installed: %s\n' "$*" >&2
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
installed() { dpkg-query -W -f '${db:Status-Abbrev}' "$1" 2>/dev/null | grep -q '^ii'; }

# ------------------------------------------------------------------ this device

check_system() {
	step "This device"
	# Read with sed, not run: the file has more variables than the two.
	id=$(sed -n 's/^ID=//p' /etc/os-release 2>/dev/null | tr -d '"')
	version=$(sed -n 's/^VERSION_ID=//p' /etc/os-release 2>/dev/null | tr -d '"')
	name=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | tr -d '"')
	ARCH=$(dpkg --print-architecture 2>/dev/null)
	memory=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
	note "${name:-an unknown system}, $ARCH, $memory MB of memory"
	[ "$id:$version" = debian:13 ] || die "it needs Debian 13 (trixie), Armbian or Raspberry Pi OS with it. On other systems use Docker"
	case "$ARCH" in arm64 | amd64) ;; *) die "it needs a 64-bit system (arm64 or amd64). This one is $ARCH" ;; esac
	have curl || die "it downloads with curl, which isn't there: sudo apt install curl"
	[ -d /run/systemd/system ] || die "systemd doesn't run here"
	[ "$memory" -ge 850 ] || die "it needs 1 GB of memory"
	INSTALLED=$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap-mgmt 2>/dev/null | sed -n 's/^ii *//p')
	[ -z "$INSTALLED" ] || note "Version $INSTALLED is installed"
	# PostgreSQL with its extensions takes 1.4 GB, and 250 MB to download.
	need_usr=300 need_var=400
	installed timescaledb-2-postgresql-17 || { need_usr=1700; need_var=900; }
	same=''
	[ "$(df -P /usr | awk 'NR == 2 { print $1 }')" != "$(df -P /var | awk 'NR == 2 { print $1 }')" ] || same=1
	for dir in /usr /var; do
		free=$(df -Pm "$dir" | awk 'NR == 2 { print $4 }')
		need=$need_var
		[ $dir = /var ] || need=$need_usr
		[ -z "$same" ] || need=$((need_usr + need_var))
		[ "${free:-0}" -ge $need ] || die "there is not enough free space: ${free:-0} MB in $dir, $need MB are needed"
	done
	if [ -z "$INSTALLED" ] && have ss; then
		for p in 8080 8081 8082; do
			! ss -Hltn "sport = :$p" | grep -q . || die "another program uses port $p, which the server needs on this device. Its name: sudo ss -ltnp 'sport = :$p'"
		done
	fi
}

# offers <package> <least version>: apt can install that one from what this system has already
offers() {
	v=$(apt-cache policy "$1" 2>/dev/null | sed -n 's/^ *Candidate: //p')
	[ -n "$v" ] && [ "$v" != "(none)" ] && dpkg --compare-versions "$v" ge "$2"
}

# ------------------------------------------------------------------ the package sources

# fetch <url> <file> <limit>: over HTTPS only, also after a redirect. An answer without an end must not fill the card.
fetch() {
	case "$1" in https://*) ;; *) return 1 ;; esac
	curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 20 --retry 2 -m 900 --max-filesize "$3" -o "$2" "$1"
}

# source_for <name> <key's url> <key's file> <address> <suite>
source_for() {
	fetch "$2" "$TMP/key" 64K && grep -q 'BEGIN PGP PUBLIC KEY BLOCK' "$TMP/key" || die "can't get the key $2. Is this device online?"
	install -d -m 755 /etc/apt/keyrings
	install -m 644 "$TMP/key" "$3"
	cat >"$TMP/source" <<END
# Added by the installer of the SegAP management server; what it may supply is in /etc/apt/preferences.d/segap-mgmt.
Types: deb
URIs: $4
Suites: $5
Components: main
Architectures: $ARCH
Signed-By: $3
END
	install -m 644 "$TMP/source" "$SOURCES/segap-mgmt-$1.sources"
}

add_sources() {
	[ -n "$ADD_NODE$ADD_TS" ] || return 0
	step "Package sources"
	# Before the sources: at no moment may they supply more than this.
	cat >"$TMP/pin" <<'END'
# Written by the installer of the SegAP management server: these two sources may supply only what it needs from them.
Package: *
Pin: release o=. nodistro,l=. nodistro
Pin-Priority: -10

Package: nodejs
Pin: origin deb.nodesource.com
Pin-Priority: 600

Package: *
Pin: release o=packagecloud.io/timescale/timescaledb
Pin-Priority: -10

Package: timescaledb-2-postgresql-17 timescaledb-2-loader-postgresql-17
Pin: release o=packagecloud.io/timescale/timescaledb
Pin-Priority: 600
END
	install -m 644 "$TMP/pin" /etc/apt/preferences.d/segap-mgmt
	if [ -n "$ADD_NODE" ]; then
		source_for nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key $NODE_KEY https://deb.nodesource.com/node_22.x nodistro
		note "NodeSource: nodejs, and nothing else"
	fi
	if [ -n "$ADD_TS" ]; then
		source_for timescale https://packagecloud.io/timescale/timescaledb/gpgkey $TS_KEY https://packagecloud.io/timescale/timescaledb/debian/ trixie
		note "Timescale: timescaledb-2-postgresql-17 with its loader, and nothing else"
	fi
}

# ------------------------------------------------------------------ the release

good_version() { printf '%s\n' "$1" | grep -qxE '[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}'; }

# newest: the newest release of the server. Those of the phone app, the routers and SegAP for Linux are in the same list.
newest() {
	: >"$TMP/versions"
	for page in 1 2 3 4 5; do
		fetch "$API?per_page=30&page=$page" "$TMP/list" 4M || break
		tr ',' '\n' <"$TMP/list" | sed -n 's/.*"tag_name"[^"]*"\([^"]*\)".*/\1/p' >"$TMP/tags"
		sed -n 's/^mgmt-v//p' "$TMP/tags" >>"$TMP/versions"
		[ "$(wc -l <"$TMP/tags")" -ge 30 ] || break
	done
	grep -xE '[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}' "$TMP/versions" | sort -V | tail -n 1
}

# get_package: complete, and the release's, before anything is changed
get_package() {
	if [ -n "$FILE" ]; then
		cp "$FILE" "$TMP/segap-mgmt.deb" || die "can't read $FILE"
	else
		step "Download"
		base=${SEGAP_RELEASE_URL:-https://github.com/$REPO/releases/download/mgmt-v$VERSION}
		deb=segap-mgmt_${VERSION}_$ARCH.deb
		fetch "$base/SHA256SUMS" "$TMP/SHA256SUMS" 64K || die "can't get $base/SHA256SUMS. Is this device online, and does this version exist?"
		sum=$(awk -v f="$deb" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP/SHA256SUMS")
		printf '%s\n' "$sum" | grep -qxE '[0-9a-f]{64}' || die "$deb is not in the release's SHA256SUMS"
		fetch "$base/$deb" "$TMP/segap-mgmt.deb" 200M || die "the download of $base/$deb broke off. Run this again"
		[ "$(sha256sum "$TMP/segap-mgmt.deb" | cut -d' ' -f1)" = "$sum" ] || die "$deb has the wrong SHA-256: the download is damaged, or it isn't the release's file. Nothing was changed"
		note "$deb: complete"
	fi
	[ "$(dpkg-deb --field "$TMP/segap-mgmt.deb" Package 2>/dev/null) $(dpkg-deb --field "$TMP/segap-mgmt.deb" Architecture 2>/dev/null)" = "segap-mgmt $ARCH" ] ||
		die "that isn't the server's package for $ARCH. Nothing was changed"
	VERSION=$(dpkg-deb --field "$TMP/segap-mgmt.deb" Version)
}

# </dev/null: this script itself may be on the standard input.
apt_install() {
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove --allow-downgrades \
		-o DPkg::Lock::Timeout=300 -o APT::Sandbox::User=root -o Dpkg::Options::=--force-confold "$@" </dev/null
}

install_package() {
	step "Installation (on a small board this takes about five minutes)"
	apt-get update -q </dev/null || die "the package lists can't be read (sudo apt update). Is this device online?"
	offers timescaledb-2-postgresql-17 0 && offers nodejs 22 || die "apt doesn't find Node.js 22 and TimescaleDB. The reason is above"
	# Debian's PostgreSQL makes a database cluster of its own when it is installed. Nobody asked for that one: not this time.
	if ! installed postgresql-17; then
		mkdir -p /etc/postgresql-common/createcluster.d
		echo "create_main_cluster = false # only while the SegAP management server is being installed" >$NO_MAIN
	fi
	set -- "$TMP/segap-mgmt.deb"
	have ssh || set -- "$@" openssh-client # for backups to another computer
	if ! apt_install "$@"; then
		state=$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap-mgmt 2>/dev/null)
		case "$state" in
		ii*) die "apt could not install $VERSION; version ${state#ii } is unchanged. The reason is above" ;;
		"" | un* | rc*) die "the reason is above. When it is gone, run this again" ;;
		*) die "apt broke off in the middle. When the reason above is gone, run this again, or: sudo dpkg --configure -a" ;;
		esac
	fi
	rm -f /etc/postgresql-common/createcluster.d/segap-mgmt-install.conf
}

finish() {
	step "The SegAP management server $VERSION is installed"
	segap-mgmt status
	say ""
	[ -n "$INSTALLED" ] || {
		say "Next, one of these:"
		say "  a new server:                     sudo segap-mgmt setup"
		say "  one that runs in Docker so far:   sudo segap-mgmt import FILE"
		say "  a backup, after a new card:       sudo segap-mgmt restore FILE, then sudo segap-mgmt setup"
		say "How each goes: https://github.com/oshri-almog/SegAP/wiki/Management-server-on-a-small-board"
	}
	say "To remove it: sudo apt remove segap-mgmt (with its data: sudo apt purge segap-mgmt)"
}

# ------------------------------------------------------------------ all of it

# In a function that the last line calls: a script that was cut off on its way here does nothing.
main() {
	DRY='' YES='' VERSION='' FILE=''
	while [ $# -gt 0 ]; do
		case "$1" in
		--dry-run | -n) DRY=1 ;;
		--yes | -y) YES=1 ;;
		--version)
			VERSION=${2:-}
			good_version "$VERSION" || die "--version needs a version like 0.1.0-1"
			shift
			;;
		--deb)
			FILE=${2:-}
			[ -f "$FILE" ] || die "there is no file $FILE"
			shift
			;;
		*) die "unknown option $1 (--yes, --dry-run, --version <version>, --deb <file>)" ;;
		esac
		shift
	done
	[ "$(id -u)" = 0 ] || die "run it with sudo"
	export LC_ALL=C.UTF-8
	PATH=$PATH:/usr/local/sbin:/usr/sbin:/sbin # "su" without "-" leaves them out
	umask 022

	check_system
	ADD_NODE='' ADD_TS=''
	offers nodejs 22 || ADD_NODE=1
	offers timescaledb-2-postgresql-17 0 || ADD_TS=1
	step "What will be done"
	[ -z "$ADD_NODE" ] || note "Package source NodeSource (deb.nodesource.com), for nodejs only"
	[ -z "$ADD_TS" ] || note "Package source Timescale (packagecloud.io), for timescaledb-2-postgresql-17 only"
	installed timescaledb-2-postgresql-17 || note "PostgreSQL 17 with PostGIS and TimescaleDB, Node.js 22: about 250 MB to download, 1.4 GB on the card"
	note "A database cluster of its own (17/segap, reached only on this device). Others are not touched"
	note "A user segapmanaguser without rights, and the services of segap-mgmt.target"
	if [ -n "$DRY" ]; then
		step "Dry run: nothing was changed"
		exit 0
	fi
	if [ -z "$YES" ]; then
		(: </dev/tty) 2>/dev/null || die "nobody to ask: add --yes"
		printf '\nGo on? [y/N] ' >/dev/tty
		IFS= read -r answer </dev/tty || answer=''
		case "$answer" in y | Y | yes) ;; *) die "nothing was changed" ;; esac
	fi

	TMP=$(mktemp -d /var/tmp/segap-mgmt-install.XXXXXX) || die "can't make a folder in /var/tmp"
	trap 'rm -rf "${TMP:?}"' EXIT
	trap 'exit 130' INT TERM HUP
	if [ -z "$FILE$VERSION" ]; then
		VERSION=$(newest)
		[ -n "$VERSION" ] || die "can't find the newest version on GitHub. Is this device online? A certain one: --version <version>"
	fi
	get_package
	add_sources
	install_package
	finish
}

main "$@"
