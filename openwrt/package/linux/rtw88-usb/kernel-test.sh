#!/bin/bash
# The repaired driver inside a real, running kernel, in a virtual machine without an adapter:
#   - the kernel itself accepts the module (its version, every symbol and its mark), and the drivers of the chips on top of it
#   - rx-retry-test.c: errors, damaged frames and unplugging, with the repaired usb.c, and with the kernel's own, which fails
#
#   kernel-test.sh build DIR [KERNEL...]   in the container of test.sh (its headers and modules): one folder per kernel in DIR
#   kernel-test.sh run DIR                 in a debian:trixie container for the PC, with --device /dev/kvm if there is one.
#                                          Raspberry Pi OS's kernel runs on QEMU's Raspberry Pi 3, the one for the 5 on a made-up board
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
export DEBIAN_FRONTEND=noninteractive
LIB=$HERE/files/usr/lib/segap/rtw88-usb
OUT=${2:?}

build() {
	shift 2
	command -v busybox >/dev/null && command -v cpio >/dev/null || { apt-get -qq update; apt-get -qq install -y --no-install-recommends busybox-static cpio >/dev/null 2>&1; }
	[ $# -gt 0 ] || set -- $(for m in /lib/modules/*/build; do basename "${m%/build}"; done)
	# shellcheck disable=SC1090
	. <(sed '/^cmd=/,$d' "$HERE/files/usr/sbin/segap-rtw88-usb")
	LIB=$HERE/files/usr/lib/segap/rtw88-usb
	for KV; do
		find_source || { echo "no source for $KV"; continue; }
		echo "== $KV: $FOLDERS"
		[ -e "/lib/modules/$KV/modules.dep" ] || depmod -a "$KV"
		D=$(mktemp -d)
		mkdir -p "$D/own" "$D/repaired" "$D/root/bin" "$D/root/lib/modules"
		for f in ${FOLDERS//+/ }; do cp "$LIB/$f"/* "$D/own/"; done
		cp "$D/own"/* "$D/repaired/"
		for p in $PATCHES; do patch -s -d "$D/repaired" -p6 --batch --forward --fuzz=0 --no-backup-if-mismatch <"$LIB/patches/$p"; done
		for w in own repaired; do
			cp "$HERE/rx-retry-test.c" "$D/$w/rx-retry-$w.c"
			echo "obj-m := rx-retry-$w.o" >"$D/$w/Makefile"
			[ $w = own ] || printf 'obj-m += rtw88_usb.o\nrtw88_usb-y := usb.o\n' >>"$D/$w/Makefile"
			make -s -C "/lib/modules/$KV/build" M="$D/$w" KCFLAGS=-g0 CONFIG_DEBUG_INFO_BTF_MODULES= modules
			strip --strip-debug "$D/$w"/*.ko
			cp "$D/$w"/*.ko "$D/root/"
		done
		# The kernel's own modules that these need, in the order of loading, without its rtw88_usb.
		for m in $(modprobe -S "$KV" --show-depends rtw88_8822cu | sed -n 's/^insmod \([^ ]*\).*/\1/p'); do
			n=$(basename "$m" | sed 's/\.ko.*//')
			case $n in rtw88_usb | rtw88_8822cu) dir=$D/root/late ;; *) dir=$D/root/early ;; esac
			mkdir -p "$dir"
			[ "$n" != rtw88_usb ] || { echo rtw88_usb >>"$D/root/late.list"; continue; }
			case $m in *.xz) xz -dc "$m" >"$dir/$n.ko" ;; *.zst) zstd -qdc "$m" >"$dir/$n.ko" ;; *) cp "$m" "$dir/$n.ko" ;; esac
			echo "$n" >>"${dir}.list"
		done
		[ -e "$D/root/late/rtw88_8822cu.ko" ] || exit 1
		cp "$(command -v busybox)" "$D/root/bin/busybox"
		cat >"$D/root/init" <<'END'
#!/bin/busybox sh
/bin/busybox --install -s /bin
export PATH=/bin
mkdir -p /proc /sys && mount -t proc none /proc && mount -t sysfs none /sys
echo 4 >/proc/sys/kernel/printk
echo "TEST kernel $(uname -r) $(uname -m)"
for m in $(cat /early.list); do insmod /early/$m.ko || echo "TEST FAIL $m doesn't load"; done
insmod /rtw88_usb.ko && echo "TEST ok   the kernel takes the repaired rtw88_usb" || echo "TEST FAIL rtw88_usb: $(dmesg | tail -n 2)"
insmod /late/rtw88_8822cu.ko && echo "TEST ok   and the driver of the RTL8822CU on top of it" || echo "TEST FAIL rtw88_8822cu: $(dmesg | tail -n 2)"
echo "TEST taint $(cat /sys/module/rtw88_usb/taint), users: $(ls /sys/module/rtw88_usb/holders)"
rmmod rtw88_8822cu && rmmod rtw88_usb && echo "TEST ok   and both can be unloaded" || echo "TEST FAIL unloading"
for w in own repaired; do
	dmesg -c >/dev/null
	insmod /rx-retry-$w.ko 2>/dev/null # it always fails, and then this insmod tries it once more
	dmesg | sed -n "s/.*rx-retry: /TEST $w: /p" | awk '!seen[$0]++'
	dmesg | grep -E 'WARNING|BUG|Oops|Call trace' && echo "TEST $w: FAIL the kernel complains"
done
echo "TEST end"
poweroff -f
END
		chmod 755 "$D/root/init"
		mkdir -p "$OUT/$KV"
		(cd "$D/root" && find . | cpio -o -H newc --quiet | gzip) >"$OUT/$KV/initrd"
		cp "$(ls "/boot/vmlinuz-$KV")" "$OUT/$KV/kernel"
		dtb=$(find "/lib/modules/$KV/dtb" "/usr/lib/linux-image-$KV" -name bcm2837-rpi-3-b.dtb 2>/dev/null | head -n 1)
		case $KV in *2712) dtb= ;; esac # for the Raspberry Pi 5, which QEMU doesn't have
		[ -z "$dtb" ] || cp "$dtb" "$OUT/$KV/dtb"
		uname -m >"$OUT/$KV/arch"
		rm -rf "$D"
	done
}

run() {
	fail=0
	for d in "$OUT"/*/; do
		arch=$(cat "$d/arch")
		case $arch in x86_64) q=x86 ;; *) q=arm ;; esac
		[ -n "$(ls /usr/bin/qemu-system-${arch} 2>/dev/null)" ] || { apt-get -qq update; apt-get -qq install -y --no-install-recommends qemu-system-$q seabios >/dev/null 2>&1; }
		echo "== $(basename "$d")"
		if [ -e "$d/dtb" ]; then
			# The kernel is compressed for the Pi's boot program; QEMU wants it plain, and the drive's size as a power of 2
			gzip -dc "$d/kernel" >/tmp/Image 2>/dev/null || cp "$d/kernel" /tmp/Image
			set -- qemu-system-aarch64 -M raspi3b -kernel /tmp/Image -dtb "$d/dtb" -append "console=ttyAMA0,115200 console=ttyAMA1,115200 panic=-1"
		elif [ "$arch" = x86_64 ]; then
			set -- qemu-system-x86_64 -m 512 -kernel "$d/kernel" -append "console=ttyS0 panic=-1"
			[ ! -e /dev/kvm ] || set -- "$@" -enable-kvm -cpu host
		else
			set -- qemu-system-aarch64 -M virt -cpu cortex-a76 -m 1024 -kernel "$d/kernel" -append "console=ttyAMA0 panic=-1"
		fi
		timeout "${LIMIT:-900}" "$@" -initrd "$d/initrd" -nographic -no-reboot -net none </dev/null 2>&1 | tr -d '\r' >/tmp/console &
		until grep -q '^TEST end' /tmp/console 2>/dev/null || ! kill -0 $! 2>/dev/null; do sleep 1; done
		sleep 2
		pkill qemu-system 2>/dev/null || :
		wait 2>/dev/null || :
		grep '^TEST' /tmp/console | sed 's/^TEST //' || :
		if grep '^TEST' /tmp/console | grep -v '^TEST own:' | grep -q FAIL || ! grep -q '^TEST repaired: ALL GOOD' /tmp/console; then fail=1; echo "FAIL $d"; tail -n 15 /tmp/console; fi
		! grep -q '^TEST own: ALL GOOD' /tmp/console || { fail=1; echo "FAIL the kernel's own driver passes, too: the test shows nothing"; }
	done
	[ $fail = 0 ] && echo "ALL GOOD"
	exit $fail
}

case ${1:-} in build) build "$@" ;; run) run ;; *) echo "usage: kernel-test.sh build DIR [KERNEL...] | run DIR" >&2; exit 2 ;; esac
