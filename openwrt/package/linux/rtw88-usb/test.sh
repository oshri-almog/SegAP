#!/bin/sh
# The whole way of segap-rtw88-usb with a real kernel's headers and modules, as root in a throw-away container that has nothing
# else in it. Only the adapter and the loading of modules are played, by files. README.md has the lines to start it.
#
#   test.sh debian    Debian's own kernel, for the computer this runs on
#   test.sh rpi       Raspberry Pi OS's current kernels, for the Zero 2 W to the 4 and for the 5 (a container for arm64)
#
# ONLINE=1: also compares the carried source files with kernel.org's.
set -u
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
LIB=/usr/lib/segap/rtw88-usb STORE=/var/lib/segap-rtw88-usb LOOK=/usr/lib/segap/rtw88-sdio/module.pl
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$2', not '$3'"; fi; }
has() { case $2 in *"$3"*) ok "$1" ;; *) bad "$1: no '$3' in '$2'" ;; esac; }

echo "== the kernels"
command -v kmod >/dev/null && command -v make >/dev/null && command -v patch >/dev/null && command -v strip >/dev/null && command -v curl >/dev/null || {
	apt-get -qq update && apt-get -qq install -y --no-install-recommends kmod make patch binutils xz-utils curl ca-certificates >/dev/null 2>&1
}
case ${1:-} in
debian) flavours=$(dpkg --print-architecture) ;;
rpi)
	flavours="rpi-v8 rpi-2712"
	if ! apt-cache show linux-headers-rpi-v8 >/dev/null 2>&1; then
		# Its key as Raspberry Pi OS has it. (Debian 13 refuses the one that the archive offers by itself: an old kind of signature.)
		keys=raspberrypi-archive-keyring_2025.1+rpt1_all.deb
		curl -sSf "https://archive.raspberrypi.com/debian/pool/main/r/raspberrypi-archive-keyring/$keys" -o /tmp/keys.deb
		echo "2e727149d7acb8cc7f604e66d0049161039c8aa1eaf1175e54f9e69d963d60e4  /tmp/keys.deb" | sha256sum -c >/dev/null || exit 1
		dpkg -x /tmp/keys.deb / && rm /tmp/keys.deb
		echo "deb [signed-by=/usr/share/keyrings/raspberrypi-archive-keyring.pgp] https://archive.raspberrypi.com/debian trixie main" >/etc/apt/sources.list.d/rpi.list
		apt-get -qq update
	fi
	;;
*) echo "usage: test.sh debian | rpi" >&2; exit 2 ;;
esac
kernels=
for f in $flavours; do
	k=$(apt-cache show --no-all-versions "linux-headers-$f" | sed -n 's/^Depends: .*linux-headers-\([^ ,]*\).*/\1/p')
	[ -e "/lib/modules/$k/build/Makefile" ] || apt-get -qq install -y --no-install-recommends "linux-headers-$f" >/dev/null 2>&1
	if [ ! -d "/lib/modules/$k/kernel" ]; then # only its files: a container needs no boot files
		(cd /tmp && apt-get -qq download "linux-image-$k" >/dev/null 2>&1 && dpkg -x "linux-image-${k}"_*.deb / && rm "linux-image-${k}"_*.deb)
	fi
	[ -d "/lib/modules/$k/kernel" ] && ok "$f: $k" || { bad "no kernel for $f"; exit 1; }
	kernels="$kernels $k"
	depmod -a "$k"
done
KV=${kernels##* }

cp -r "$HERE/files/." "$HERE/../rtw88-sdio/files/." /
chmod 755 /usr/sbin/segap-rtw88-* /usr/lib/segap/rtw88-kernel-hook

echo "== the source"
is "nothing is damaged" "$(cd $LIB && sha256sum -c SHA256SUMS 2>&1 | grep -v ': OK$')" ""
is "every file is in the list" "$(cd $LIB && find 6.* patches -type f | sort)" "$(cut -c67- $LIB/SHA256SUMS | sort)"
is "the same files as in segap-rtw88-sdio's list" "$(cd $LIB/6.18.71 && sed -n 's/^file //p' ../../rtw88-sdio/6.18.source | sha256sum --ignore-missing -c 2>&1 | grep -v ': OK$')" ""
if [ -n "${ONLINE:-}" ]; then
	for f in $(cd $LIB && echo 6.*/*); do
		curl -sSfL --retry 3 "https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git/plain/drivers/net/wireless/realtek/rtw88/${f#*/}?h=v${f%/*}" |
			cmp - "$LIB/$f" || bad "$f isn't kernel.org's"
	done
	ok "compared with kernel.org"
fi
sed '/^cmd=/,$d' /usr/sbin/segap-rtw88-usb >/tmp/functions.sh
source_for() { (. /tmp/functions.sh; KV=$1; find_source && echo "$FOLDERS $TRIED" || echo "$WHY_NOT" | head -n 1); }
is "6.18.71" "$(source_for 6.18.71+rpt-rpi-v8)" "6.18.71 yes"
is "6.18.99" "$(source_for 6.18.99)" "6.18.71 yes"
is "6.18.65" "$(source_for 6.18.65+rpt-rpi-2712)" "6.18.71+6.18.65 yes"
is "6.12.123" "$(source_for 6.12.123+deb13-arm64)" "6.12.124 no"
has "6.18.60" "$(source_for 6.18.60+rpt-rpi-v8)" "too old for the repaired driver, which needs 6.18.64"
for k in 7.3.8+deb13-arm64 6.180.70 6.1.99 6.18; do has "$k" "$(source_for $k)" "There is no repaired driver for kernel $k yet."; done

# ---- The play: /tmp/sys has one adapter (/tmp/plugged), and modprobe, insmod and rmmod only change files there.
export SEGAP_SYS=/tmp/sys
U=$SEGAP_SYS/module/rtw88_usb
B=/usr/local/sbin
cat >$B/uname <<'END'
#!/bin/sh
[ "$*" = -r ] && cat /tmp/kernel || exec /usr/bin/uname "$@"
END
cat >$B/insmod <<'END'
#!/bin/sh
echo "insmod $1" >>/tmp/loads
[ ! -e /tmp/insmod-fails ] || exit 1
[ ! -e /tmp/crash ] || { kill -9 $(cat /tmp/pid); exit 1; }
mkdir -p $SEGAP_SYS/module/rtw88_usb/holders && echo OE >$SEGAP_SYS/module/rtw88_usb/taint
END
cat >$B/rmmod <<'END'
#!/bin/sh
[ -d "$SEGAP_SYS/module/$1" ] && rm -r "$SEGAP_SYS/module/$1"
END
cat >$B/modprobe <<'END'
#!/bin/sh
case "$1" in
--*) exec /usr/sbin/modprobe "$@" ;;
-r)
	echo "unload $2" >>/tmp/loads
	[ ! -e /tmp/stuck ] || exit 1
	rm -rf $SEGAP_SYS/bus/usb/drivers/$2 $SEGAP_SYS/module/rtw88_usb $SEGAP_SYS/class/net/wlan1 ;;
rtw88_8*)
	if [ ! -d $SEGAP_SYS/module/rtw88_usb ]; then
		mkdir -p $SEGAP_SYS/module/rtw88_usb/holders
		case $(modinfo -k "$(uname -r)" -F filename rtw88_usb) in */updates/*) echo OE ;; *) echo ;; esac >$SEGAP_SYS/module/rtw88_usb/taint
	fi
	echo "load $1 $(cat $SEGAP_SYS/module/rtw88_usb/taint)" >>/tmp/loads
	[ -e /tmp/plugged ] || exit 0
	mkdir -p $SEGAP_SYS/module/rtw88_usb/holders/$1 $SEGAP_SYS/bus/usb/drivers/$1/1-1:1.0/ieee80211/phy1 $SEGAP_SYS/class/net/wlan1/phy80211
	echo phy1 >$SEGAP_SYS/class/net/wlan1/phy80211/name
	cat /tmp/carrier >$SEGAP_SYS/class/net/wlan1/carrier
	[ -e /tmp/dead ] && grep -q O $SEGAP_SYS/module/rtw88_usb/taint || mkdir -p $SEGAP_SYS/bus/usb/drivers/$1/1-1:1.0/net/wlan1 ;;
esac
END
cat >$B/systemctl <<'END'
#!/bin/sh
echo "$*" >>/tmp/systemctl
END
cat >$B/sleep <<'END'
#!/bin/sh
END
chmod 755 $B/*
T="segap-rtw88-usb"
start() { # like a start of the board: everything is loaded anew, then our unit
	rm -rf $SEGAP_SYS /run/$T.*
	mkdir -p $SEGAP_SYS/class/net
	[ ! -e /tmp/plugged ] || modprobe rtw88_8822cu
	: >/tmp/loads
	if [ -e $STORE/wanted ]; then $T boot >/tmp/boot 2>&1; echo "exit $?" >>/tmp/boot; fi
}
driver() { case $(cat $U/taint 2>/dev/null) in OE) echo ours ;; '') [ -d $U ] && echo kernel || echo none ;; esac; }
places() { find /lib/modules/*/updates /etc/kernel $STORE /run/$T.removed -name '*segap*' 2>/dev/null | sort | tr '\n' ' '; }
echo 0 >/tmp/carrier
echo "$KV" >/tmp/kernel
before=$(find /lib/modules /etc /var/lib -path /var/lib/apt -prune -o -path /var/lib/dpkg -prune -o -type f -exec sha256sum {} + | grep -v '/modules\.[a-z.]*$' | sort -k 2)

echo "== without an adapter"
start
is "status" "$($T status --short)" not-affected
has "install" "$($T install)" "Plug it in first."
has "remove" "$($T remove)" "isn't installed"
is "a start says nothing" "$($T boot)" ""
is "nothing is left behind" "$(places)" ""

for k in $kernels; do
	echo "== $k"
	KV=$k
	OURS=/lib/modules/$KV/updates/segap/rtw88_usb.ko
	echo "$KV" >/tmp/kernel
	: >/tmp/plugged
	start
	is "faulty at first" "$($T status --short)" faulty
	has "and it says what to do" "$($T status)" "sudo segap-rtw88-usb install"
	began=$(date +%s)
	out=$($T install --yes 2>&1)
	has "install" "$out" "Done. The USB Wi-Fi adapter runs with the repaired driver."
	echo "note $(($(date +%s) - began)) s"
	is "state" "$($T status --short) $(driver)" "repaired ours"
	[ -e "$OURS" ] || { cat $STORE/build.log; exit 1; }
	is "for this kernel" "$(modinfo -F vermagic "$OURS")" "$(modinfo -F vermagic "$(find "/lib/modules/$KV/kernel" -name 'rtw88_usb.ko*')")"
	has "it is another program" "$(perl $LOOK calls "$OURS" rtw_usb_read_port_complete | tr '\n' ' ')" rtw_usb_rx_resubmit_later
	is "modprobe takes it" "$(modinfo -k "$KV" -F filename rtw88_usb)" "$OURS"
	# depmod compares all names, and with -e and the kernel's list also the version marks
	is "every symbol is there, with the right mark" "$(depmod -n -e -E "/lib/modules/$KV/build/Module.symvers" "$KV" 2>&1 >/dev/null | grep rtw)" ""
	has "again: nothing to do" "$($T install --yes)" "Nothing to do."
	has "Debian tells it about new kernels" "$(places)" "/etc/kernel/postinst.d/$T /etc/kernel/postrm.d/$T"

	# The proof that the source here is the kernel's: without the patches it gives the same machine code.
	rm -rf /tmp/plain && mkdir /tmp/plain
	(. /tmp/functions.sh; KV=$k; find_source; for f in $(echo "$FOLDERS" | tr + ' '); do cp $LIB/"$f"/* /tmp/plain/; done)
	printf 'obj-m := rtw88_usb.o\nrtw88_usb-y := usb.o\n' >/tmp/plain/Makefile
	make -C "/lib/modules/$KV/build" M=/tmp/plain KCFLAGS=-g0 rtw88_usb.o >/tmp/plain/log 2>&1
	code() { perl $LOOK code "$1" | sha256sum; }
	is "the unchanged source is this kernel's, to the last instruction" "$(code /tmp/plain/rtw88_usb.o)" "$(code "$(find "/lib/modules/$KV/kernel" -name 'rtw88_usb.ko*')")"

	start
	is "a start: ours, nothing is built" "$(driver) $(grep -c . /tmp/loads) $(tail -n 1 /tmp/boot)" "ours 0 exit 0"
	out=$($T remove)
	has "remove" "$out" "runs with the kernel's own driver again."
	is "state" "$($T status --short) $(driver) $(places)" "faulty kernel "
done
is "no file is left or changed" "$(find /lib/modules /etc /var/lib -path /var/lib/apt -prune -o -path /var/lib/dpkg -prune -o -type f -exec sha256sum {} + | grep -v '/modules\.[a-z.]*$' | sort -k 2)" "$before"

echo "== what can go wrong"
: >/tmp/dead
out=$($T install --yes 2>&1)
has "the adapter doesn't come back with it" "$out" "The kernel's own is loaded again."
is "all as before" "$($T status --short) $(driver) $(places)" "faulty kernel "
rm /tmp/dead
echo 1 >/tmp/carrier; start
out=$($T install --yes 2>&1)
has "the adapter is in use" "$out" "takes effect at the next restart"
is "not touched, and not in place" "$($T status --short) $(driver) $([ -e "$OURS" ] || echo not there)" "restart-needed kernel not there"
echo 0 >/tmp/carrier; start
is "after the restart it runs" "$($T status --short) $(driver) $(tail -n 1 /tmp/boot)" "repaired ours exit 0"
# a new SegAP with another source
echo "# new" >>$LIB/patches/reject-oversized-rx.patch; echo "# new" >>$LIB/patches/6.12.patch
sum=$(sha256sum <"$OURS")
start
is "SegAP updated: the module stays" "$(sha256sum <"$OURS") $(driver)" "$sum ours"
has "and it says that there is a newer one" "$($T status)" "newer source"
$T install --yes >/tmp/out 2>&1
has "a damaged source is refused" "$(cat /tmp/out $STORE/build.log)" "files of the source are damaged"
is "and the old one stays" "$($T status --short) $(sha256sum <"$OURS")" "repaired $sum"
cp -r "$HERE/files/." /; chmod 755 /usr/sbin/$T
# the kernel is installed again: the same version, perhaps another build
run-parts --arg="$KV" /etc/kernel/postinst.d >/dev/null 2>&1
is "a kernel update takes it away at once" "$([ -e "$OURS" ] || echo gone)" gone
start
has "and the next start builds it again" "$(cat /tmp/boot)" "Building the repaired one"
is "and it runs" "$($T status --short) $(driver)" "repaired ours"
# the board stops while the new module is loaded for the first time
$T kernel-changed "$KV"
rm -rf $SEGAP_SYS; mkdir -p $SEGAP_SYS/class/net; modprobe rtw88_8822cu
: >/tmp/crash
sh -c 'echo $$ >/tmp/pid; exec segap-rtw88-usb boot' >/dev/null 2>&1
rm /tmp/crash
is "crashed: it isn't in place" "$(ls $STORE/trying) $([ -e "$OURS" ] || echo not there)" "$STORE/trying not there"
start
has "the start after that uses the kernel's own" "$(cat /tmp/boot)" "The kernel's own is in use."
is "so it stays" "$($T status --short) $(driver) $(grep -c insmod /tmp/loads)" "faulty kernel 0"
start
is "and one more start doesn't try it either" "$(driver) $(grep -c insmod /tmp/loads) $(tail -n 1 /tmp/boot)" "kernel 0 exit 1"
out=$($T install --yes 2>&1)
has "only when the user asks for it" "$out" "Done."
# a build that never ends: systemd ends the program after 20 minutes, or the user pulls the plug
$T kernel-changed "$KV"
printf '#!/bin/sh\nkill -9 $(cat /tmp/pid)\n' >$B/make; chmod 755 $B/make
unfinished() { rm -rf $SEGAP_SYS; mkdir -p $SEGAP_SYS/class/net; modprobe rtw88_8822cu; sh -c 'echo $$ >/tmp/pid; exec segap-rtw88-usb boot' >/tmp/boot 2>&1; }
unfinished; unfinished
has "a build that didn't end is tried a second time" "$(cat /tmp/boot)" "Building the repaired one"
start
has "but not a third time" "$(cat /tmp/boot)" "twice the build didn't come to its end"
is "the kernel's own runs" "$($T status --short) $(driver) $(tail -n 1 /tmp/boot)" "faulty kernel exit 1"
rm $B/make
start
is "nor at the start after that" "$(driver) $(grep -c Building /tmp/boot)" "kernel 0"
has "only when the user asks for it" "$($T install --yes 2>&1)" "Done."
# nothing to build with after a kernel update
$T kernel-changed "$KV"
mv "/lib/modules/$KV/build" /tmp/build
start
has "no headers: it says what to install" "$($T status)" "sudo apt install --no-install-recommends linux-headers-${flavours##* }"
is "and the kernel's own runs" "$($T status --short) $(driver)" "faulty kernel"
mv /tmp/build "/lib/modules/$KV/build"
start
is "with headers the next start builds it" "$($T status --short) $(driver)" "repaired ours"
$T kernel-changed "$KV"
rm -f /tmp/plugged; start
is "built also when the adapter isn't plugged in" "$($T status --short) $([ -e "$OURS" ] && echo there)" "repaired there"
$T remove >/dev/null
is "removed" "$(places)$(tail -n 1 /tmp/systemctl)" "stop $T.service"
: >/tmp/plugged; start
: >/tmp/stuck
out=$($T install --yes 2>&1)
has "the old driver can't be unloaded" "$out" "The kernel's own is loaded again."
rm /tmp/stuck

echo "== a kernel that isn't the one of the source"
start
S=/lib/modules/$KV/build/include/net/mac80211.h
[ -e "$S" ] || S=$(ls /usr/src/linux-headers-*common*/include/net/mac80211.h | tail -n 1)
cp "$S" /tmp/mac80211.h
sed -i 's/^struct ieee80211_hw {/&\n\tlong segap_test;/' "$S"
$T install --yes >/tmp/out 2>&1
has "another structure in the headers" "$(cat /tmp/out $STORE/build.log)" "has other structures than the source here"
is "the kernel's own stays" "$($T status --short) $(driver)" "faulty kernel"
cp /tmp/mac80211.h "$S"
sed -i "s/^\(6\.[0-9]* [0-9]* \)[0-9]* /\165 /" $LIB/sources # as if this kernel were newer than what is known
[ "${1}" = debian ] || sed -i 's/^\(6\.18 64 \)65 /\164 /' $LIB/sources
$T install --yes >/tmp/out 2>&1
has "newer than known, but the same code: built" "$(cat /tmp/out)" "Done."
$T remove >/dev/null
for f in $LIB/6.*/usb.c; do sed -i 's/urb->actual_length < 24/urb->actual_length < 25/' "$f"; done
(cd $LIB && sha256sum 6.*/* patches/* >SHA256SUMS)
$T install --yes >/tmp/out 2>&1
has "newer than known, with other code: refused" "$(cat /tmp/out)" "Perhaps it has the repair already."
is "the kernel's own stays" "$($T status --short) $(driver)" "faulty kernel"
$T remove >/dev/null
# a kernel with a repair of its own: our module in its place
cp -r "$HERE/files/." /; chmod 755 /usr/sbin/$T
$T install --yes >/dev/null 2>&1
o=$(find "/lib/modules/$KV/kernel" -name 'rtw88_usb.ko*')
cp "$o" /tmp/original.ko; cp "$OURS" /tmp/ours.ko; $T remove >/dev/null
case $o in *.xz) xz -c /tmp/ours.ko >"$o" ;; *) cp /tmp/ours.ko "$o" ;; esac
is "a kernel with the repair" "$($T status --short)" good
has "nothing to do" "$($T install --yes)" "Nothing to do."
cp /tmp/original.ko "$o"
# a kernel without version marks, as Armbian's
case $o in *.xz) xz -dc "$o" >/tmp/plain.ko ;; *) cp "$o" /tmp/plain.ko ;; esac
strip --strip-debug --remove-section=__versions /tmp/plain.ko
case $o in *.xz) xz -c /tmp/plain.ko >"$o" ;; *) cp /tmp/plain.ko "$o" ;; esac
has "a kernel without version marks" "$($T status)" "it has no version marks for its modules"
has "nothing is built for it" "$($T install --yes 2>&1)" "Nothing was changed."
cp /tmp/original.ko "$o"

# a kernel that takes only signed modules
start
mkdir -p $SEGAP_SYS/kernel/security; echo "none [integrity] confidentiality" >$SEGAP_SYS/kernel/security/lockdown
has "only signed modules: it says so" "$($T status)" "takes only signed modules"
has "and builds nothing" "$($T install --yes 2>&1)" "Nothing was changed."
echo "[none] integrity confidentiality" >$SEGAP_SYS/kernel/security/lockdown
has "any module" "$($T status)" "Repair it with"
mkdir -p $SEGAP_SYS/module/module/parameters; echo Y >$SEGAP_SYS/module/module/parameters/sig_enforce
has "the kernel's own switch for it" "$($T status)" "takes only signed modules"
start

echo "== the rest"
$T status >/dev/null; is "exit code of a faulty one" $? 1
$T nonsense >/dev/null 2>&1; is "wrong usage" $? 2
has "not root" "$(su -s /bin/sh nobody -c "SEGAP_SYS=$SEGAP_SYS $T install" 2>&1)" "sudo segap-rtw88-usb install"
is "nothing is left" "$(places)" ""
[ $fail = 0 ] && echo "ALL GOOD"
exit $fail
