#!/bin/sh
# What can be tested without the board: how a module's machine code is judged, the comparison of the types, the fetching with
# its checksums, what is missing for a build, updates and removal with stand-ins for the chip and the kernel, and that nothing
# is touched on a machine without the chip. As root in a throw-away debian:trixie container (README.md).
set -u
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=/usr/lib/segap/rtw88-sdio CMD=/usr/sbin/segap-rtw88-sdio
mkdir -p $LIB
cp "$HERE/files$LIB"/* $LIB/
install -m 755 "$HERE/files/usr/lib/segap/rtw88-kernel-hook" /usr/lib/segap/
cp "$HERE/files$CMD" $CMD && chmod 755 $CMD
command -v xz >/dev/null || { apt-get -qq update && apt-get -qq install -y --no-install-recommends xz-utils >/dev/null 2>&1; }
T=$(mktemp -d)
fail=0
is() { [ "$2" = "$3" ] && echo "ok   $1" || { echo "FAIL $1: got '$2', not '$3'"; fail=1; }; }
has() { case $2 in *"$3"*) echo "ok   $1" ;; *) echo "FAIL $1: no '$3' in '$2'"; fail=1 ;; esac; }

# module FILE MACHINE FUNCTION WORD...: the smallest module with these functions; "," begins the next one
cat >"$T/elf.pl" <<'END'
my ($file, $machine, @rest) = @ARGV;
my ($text, $names, $symbols) = ("\xff" x 16, "\0", "\0" x 24);    # something before the function
while (@rest) {
	my $name = shift @rest;
	my @words;
	while (@rest) { my $w = shift @rest; last if $w eq ','; push @words, hex $w }
	$symbols .= pack('VCCvQ<Q<', length $names, 2, 0, 1, length $text, 4 * @words);
	$names .= "$name\0";
	$text .= pack('V*', @words);
}
$symbols .= pack('VCCvQ<Q<', length $names, 16, 0, 0, 0, 0);
$names .= "rtw_rx_stats\0";
my $at = 64;
my @s = ([0, 0, 0, 0]);
for ([1, $text, 0], [2, $symbols, 3], [3, $names, 0]) { push @s, [$_->[0], $at, length $_->[1], $_->[2]]; $at += length $_->[1] }
open my $f, '>', $file or die;
binmode $f;
print $f "\x7fELF\x02\x01\x01" . "\0" x 9, pack('vvVQ<Q<Q<Vvvvvvv', 1, $machine, 1, 0, 0, $at, 0, 64, 0, 0, 64, scalar @s, 0);
print $f $text, $symbols, $names;
print $f pack('VVQ<Q<Q<Q<VVQ<Q<', 0, $_->[0], 0, 0, @$_[1 .. 3], 0, 1, 0) for @s;
END
module() { perl "$T/elf.pl" "$@"; }
judge() { perl $LIB/module.pl verdict "$1" | cut -d' ' -f1; }
H=rtw_sdio_handle_interrupt
ADDR=72a204a1        # movk w1, #0x1025, lsl #16
CLEAR=121f7ab5       # and w21, w21, #0xfffffffe
NOP=d503201f

echo "== judging the machine code"
module "$T/a.ko" 183 $H $NOP $ADDR $CLEAR $NOP
is "clears the bit" "$(judge "$T/a.ko")" good
module "$T/b.ko" 183 $H $NOP $ADDR $NOP
is "doesn't" "$(judge "$T/b.ko")" faulty
module "$T/c.ko" 183 $H $NOP $ADDR $NOP , rtw_sdio_rx_isr $CLEAR
is "clears it in another function" "$(judge "$T/c.ko")" faulty
module "$T/c.ko" 183 $H $NOP , ${H}_8051 $ADDR $CLEAR , ${H}_3081 $ADDR
is "split up, as in newer kernels" "$(judge "$T/c.ko")" good
module "$T/c.ko" 183 $H $NOP $NOP
is "another function by that name" "$(judge "$T/c.ko")" unknown
module "$T/c.ko" 183 rtw_other $ADDR $CLEAR
is "no such function" "$(judge "$T/c.ko")" unknown
module "$T/c.ko" 62 $H $ADDR $CLEAR
is "not ARM" "$(judge "$T/c.ko")" unknown
xz -k "$T/b.ko"
is "compressed" "$(judge "$T/b.ko.xz")" faulty
echo rubbish >"$T/d.ko.xz"
is "damaged" "$(judge "$T/d.ko.xz" 2>/dev/null) $(judge "$T/elf.pl") $(judge "$T/none")" "unknown unknown unknown"
is "what it needs" "$(perl $LIB/module.pl imports "$T/a.ko")" rtw_rx_stats

echo "== comparing the types"
# types FILE FIRST-TYPE STRINGS-BEFORE: type information from lines on stdin. A type is named by its number, in the order of the
# lines: "int NAME", "ptr TYPE", "typedef NAME TYPE", "enum NAME [WORD...]", "struct NAME SIZE MEMBER:BIT:TYPE..."
cat >"$T/btf.pl" <<'END'
my ($file, $before) = @ARGV;
my ($types, $strings) = ('', $before ? '' : "\0");
sub str { my $at = $before + length $strings; $strings .= "$_[0]\0"; return $at }
while (<STDIN>) {
	my ($kind, $name, @rest) = split;
	$types .= pack('V4', str($name), 1 << 24, 4, 32) if $kind eq 'int';
	$types .= pack('V3', 0, 2 << 24, $name) if $kind eq 'ptr';
	$types .= pack('V3', str($name), 8 << 24, @rest) if $kind eq 'typedef';
	$types .= pack('V3', str($name), 6 << 24 | @rest, 4) . join('', map { pack('V2', str($rest[$_]), $_) } 0 .. $#rest) if $kind eq 'enum';
	next unless $kind eq 'struct';
	my $size = shift @rest;
	$types .= pack('V3', str($name), 4 << 24 | @rest, $size) . join('', map { my ($m, $bit, $t) = split /:/; pack('V3', str($m), $t, $bit) } @rest);
}
open my $f, '>', $file or die;
binmode $f;
print $f pack('vCCV5', 0xeb9f, 1, 0, 24, 0, length $types, length $types, length $strings), $types, $strings;
print length $strings;
END
base=$(perl "$T/btf.pl" "$T/vmlinux" 0 <<'END'
int u32
struct sk_buff 8 len:0:1 data:32:1
ptr 2
END
)
# own FILE SED...: what the driver's modules have of their own, changed; the numbers go on from the base's
own() {
	f=$1; shift
	sed "$@" <<'END' | perl "$T/btf.pl" "$f" "$base" >/dev/null
struct rtw_dev 16 skb:0:3 id:64:1
struct rtw_hci_ops 8 dev:0:11
struct rtw_chip_info 4 id:0:1
struct rtw_tx_pkt_info 4 rate:0:1
struct rtw_rx_pkt_stat 4 rate:0:13
enum rtw_chip_type RTW_A RTW_B
enum rtw_tx_queue_type RTW_BK RTW_BE
ptr 4
enum rtw_later
typedef rtw_word 1
END
}
compare() { perl $LIB/types.pl "$T/vmlinux" "$T/built.btf" "$T/core.btf" "$T/original.btf" 2>&1; echo "rc $?"; }
own "$T/core.btf" -e ''
own "$T/original.btf" -e '$a struct rtw_sdio 4 irq:0:1'
own "$T/built.btf" -e '$a struct rtw_sdio 4 irq:0:1'
is "all the same" "$(compare | tr '\n' ' ')" "9 types compared rc 0 "
own "$T/built.btf" -e 's/id:64:1/id:96:1/'
is "a structure of the driver, one offset" "$(compare | tr '\n' ' ')" "struct rtw_dev is different in this kernel 7 types compared rc 1 "
own "$T/built.btf" -e 's/RTW_BK RTW_BE/RTW_BE RTW_BK/'
has "the order of an enumeration" "$(compare)" "enum rtw_tx_queue_type is different"
own "$T/built.btf" -e 's/typedef rtw_word 1/typedef rtw_word 3/'
has "a type with another name" "$(compare)" "typedef rtw_word is different"
own "$T/built.btf" -e 's/skb:0:3/skb:0:15/' -e '$a struct sk_buff 16 len:64:1 data:96:1' -e '$a ptr 14'
is "headers of another build: a structure of the kernel" "$(compare | tr '\n' ' ')" \
	"struct sk_buff isn't as in this kernel: the headers are from another build 8 types compared rc 1 "
own "$T/built.btf" -e 's/struct rtw_dev/struct rtw_other/'
has "the most important one isn't there" "$(compare)" "can't compare struct rtw_dev"
echo rubbish >"$T/built.btf"
has "damaged" "$(compare)" "no type information"

echo "== the source"
sed '/^cmd=/,$d' $CMD >"$T/functions.sh"
. "$T/functions.sh"
STORE=$T/store SRC=$T/store/source SOURCE=$T/source
w=$T/linux-0/drivers/net/wireless/realtek/rtw88
mkdir -p "$w" "$T/linux-0/zzz"
echo one >"$w/sdio.c"; echo two >"$w/sdio.h"; echo other >"$w/main.c"
{ printf 'version 0\nurl file:///none\nmegabytes 1\nfolder linux-0/drivers/net/wireless/realtek/rtw88\n'
	(cd "$w" && sha256sum sdio.c sdio.h | sed 's/^/file /'); } >"$SOURCE"
head -c 3000000 /dev/urandom >"$T/linux-0/zzz/big"
tar -C "$T" -cJf "$T/good.tar.xz" linux-0
fetch "$T/good.tar.xz" && source_good "$SRC"
is "taken out of the archive and checked" "$? $(ls "$SRC" | tr '\n' ' ')" "0 sdio.c sdio.h "
rm -rf "$SRC"; echo changed >>"$w/sdio.c"
tar -C "$T" -cJf "$T/bad.tar.xz" linux-0
fetch "$T/bad.tar.xz"
is "a changed file: refused, nothing kept" "$? $(ls "$STORE")" "1 "
fetch 2>/dev/null
is "no https: refused" "$? $(ls "$STORE")" "1 "
SOURCE=$HERE/files$LIB/6.18.source
is "the real list" "$(field version) $(files | wc -l) $(files | grep -c 'sdio\.[ch]')" "6.18.71 12 2"
for v in 6.18.71-current-sunxi64 6.18.99 6.18; do KV=$v; is "kernel $v" "$(source_file)" $LIB/6.18.source; done
for v in 6.180.1 6.1.8 7.3.2-edge-sunxi64; do KV=$v; is "kernel $v: none" "$(source_file)" ""; done

echo "== what is missing for a build"
# Stand-ins: the packages PACKAGE=VERSION that are installed, and those on offer
gcc() { :; }; make() { :; }; strip() { :; }; pahole() { :; }; curl() { :; }
cat >/usr/local/bin/dpkg-query <<'END'
#!/bin/sh
case $1 in
-S) case $2 in */kernel) p=linux-image-$K ;; *) p=linux-headers-$K ;; esac
	case " $installed" in *" $p="*) echo "$p: $2" ;; *) exit 1 ;; esac ;;
*) for p in $installed; do [ "${p%%=*}" != "$3" ] || printf %s "${p#*=}"; done ;;
esac
END
cat >/usr/local/bin/apt-cache <<'END'
#!/bin/sh
[ "$1" = madison ] || exit 1
for p in $offer; do [ "${p%%=*}" != "$2" ] || echo " $2 | ${p#*=} | http://example.org trixie/main arm64 Packages"; done
END
chmod +x /usr/local/bin/dpkg-query /usr/local/bin/apt-cache
export K installed offer
K=current-sunxi64 KV=6.18.71-current-sunxi64 MODULES=$T/modules
mkdir -p "$MODULES/kernel" "$MODULES/build"
: >"$MODULES/build/Makefile"; : >"$MODULES/build/Module.symvers"
installed="linux-image-$K=1.181 linux-headers-$K=1.181" offer=
missing
is "nothing" "$need$mixed" ""
installed="linux-image-$K=1.181 linux-headers-$K=1.182 linux-dtb-$K=1.181" offer="linux-headers-$K=1.182"
missing
has "headers of another build" "$(how_to_get)" "sudo apt install --no-install-recommends linux-image-$K linux-headers-$K linux-dtb-$K && sudo reboot"
offer="linux-headers-$K=1.181 linux-headers-$K=1.182"
missing
has "the right ones are on offer" "$(how_to_get)" "sudo apt install --no-install-recommends linux-headers-$K=1.181"
rm -r "$MODULES/build"
installed="linux-image-$K=1.181"
missing
has "no headers" "$(how_to_get)" "sudo apt install --no-install-recommends linux-headers-$K=1.181"
offer="linux-headers-$K=1.182"
missing
has "no headers, and only those of another build on offer" "$(how_to_get)" "The kernel is build 1.181, and the headers for it aren't on offer."
unset -f gcc pahole
installed=
missing
is "a kernel from elsewhere, no compiler" "$(how_to_get | tail -n 1)" "  sudo apt install --no-install-recommends gcc pahole linux-headers-$KV"

echo "== updates and removal"
# Stand-ins for the chip and the kernel. $T/loaded is the module that runs, $T/use says that the radio is in use.
find_chip() { DEVICE=$T/device DRIVER=rtw88_8723ds CHIP=RTL8723DS bound=rtw88_8723ds; }
loaded_is_foreign() { [ "$(cat "$T/loaded")" = ours ]; }
busy() { [ -e "$T/use" ]; }
reload() { [ -e "$OURS" ] && echo ours >"$T/loaded" || echo original >"$T/loaded"; }
depmod() { :; }
systemctl() { echo "$*" >>"$T/systemctl"; }
missing() { need= mixed=; [ -z "$absent" ] || need=" $absent"; }
same_kernel() { :; }
# The build itself needs the board; what goes with it is noted as build does.
build() {
	[ -z "$broken" ] || return 1
	echo "built from $(field version)" >>"$T/builds"
	mkdir -p "${OURS%/*}" && cp "$T/a.ko" "$OURS" && field version >>"$OURS"
	fingerprint >"$STORE/built"; source_id >"$STORE/built-from"
	[ "$SOURCE" = "$STORE/last.source" ] || cp "$SOURCE" "$STORE/last.source"
}
# as COMMAND...: in a shell of its own, as the program would run it. builds: from what it has built meanwhile
as() { : >"$T/builds"; ("$@") 2>&1; }
builds() { tr '\n' ' ' <"$T/builds"; }
# list VERSION: SegAP's list for that source, and with "there" the files too
list() {
	mkdir -p "$T/files"; echo "$1" >"$T/files/sdio.c"
	{ echo "version $1"; (cd "$T/files" && sha256sum sdio.c | sed 's/^/file /'); } >"$LIB/6.18.source"
	[ -z "${2:-}" ] || { mkdir -p "$STORE/source-$1" && cp "$T/files/sdio.c" "$STORE/source-$1/"; }
}
KV=6.18.71-segap-test MODULES=/lib/modules/6.18.71-segap-test STORE=$T/lib REMOVED=$T/removed absent= broken=
OURS=$MODULES/updates/segap/rtw88_sdio.ko
mkdir -p "$MODULES/kernel"
cp "$T/b.ko" "$MODULES/kernel/rtw88_sdio.ko"; echo core >"$MODULES/kernel/rtw88_core.ko"
cp "$LIB/6.18.source" "$T/real.source"
echo original >"$T/loaded"
list 6.18.71 there
is "faulty at first" "$(as status --short)" faulty
has "installed" "$(as install --yes)" "runs with the repaired driver"
has "again: nothing to do" "$(as install --yes)" "Nothing to do."
is "Debian runs the hook at a change of kernels" "$(run-parts --test /etc/kernel/postinst.d | grep segap) $(run-parts --test /etc/kernel/postrm.d | grep segap)" \
	"/etc/kernel/postinst.d/segap-rtw88-sdio /etc/kernel/postrm.d/segap-rtw88-sdio"
as boot >"$T/out"
is "a start: not touched" "$(cat "$T/out")$(builds)" "The built-in Wi-Fi (RTL8723DS) runs with SegAP's repaired driver."
sum=$(sha "$OURS")
echo "# a comment" >>"$LIB/6.18.source"
as boot >"$T/out"
is "SegAP updated, only a comment: not touched" "$(sha "$OURS") $(builds)" "$sum "
is "and nothing newer to offer" "$(as status | wc -l)" 1
list 6.18.80; absent=gcc
as boot >"$T/out"
is "SegAP updated, newer source, no compiler: not touched" "$(sha "$OURS") $(cat "$T/loaded")" "$sum ours"
is "still good" "$(as status --short)" repaired
has "and says that there is a newer one" "$(as status)" "newer source for it. To use that: sudo segap-rtw88-sdio install"
has "install without the compiler" "$(as install --yes)" "sudo apt install --no-install-recommends gcc"
is "leaves the old one" "$(sha "$OURS")" "$sum"
absent=; list 6.18.80 there; broken=1
has "it can't be built" "$(as install --yes)" "The driver that was there stays."
is "leaves the old one" "$(sha "$OURS") $(as status --short)" "$sum repaired"
broken=
as install --yes >"$T/out"
is "install builds the newer one" "$(builds)$(as status | wc -l)" "built from 6.18.80 1"
list 6.18.90
echo changed >"$MODULES/kernel/rtw88_core.ko"
as boot >"$T/out"
is "kernel and SegAP updated: built from the source that is there" "$(builds)$(as status --short)" "built from 6.18.80 repaired"
echo again >"$MODULES/kernel/rtw88_core.ko"; absent=gcc
has "kernel updated, no compiler: says what to do" "$(as boot)" "sudo apt install --no-install-recommends gcc"
is "and the kernel's own runs" "$(cat "$T/loaded") $([ -e "$OURS" ] || echo gone) $(as status --short)" "original gone faulty"
absent=; list 6.18.90 there
as install --yes >"$T/out"
: >"$T/use"
has "removed while in use" "$(as remove)" "The change takes effect at the next restart"
is "says so" "$(as status --short)" restart-needed
has "in words" "$(as status)" "is removed, but it still runs until the restart."
has "install in between" "$(as install --yes)" "Restart the board first: sudo reboot."
is "changes nothing" "$(builds)$([ -e "$OURS" ] || echo gone)" gone
rm -f "$T/use" "$REMOVED"; echo original >"$T/loaded" # the restart
is "after the restart" "$(as status --short)" faulty
list 6.18.90 there
as install --yes >"$T/out"
has "removed while not in use" "$(as remove)" "runs with the kernel's own driver again."
is "the unit is switched off and stopped" "$(tail -n 2 "$T/systemctl" | tr '\n' ' ')" "disable -q segap-rtw88-sdio.service stop segap-rtw88-sdio.service "
is "nothing left" "$(as status --short) $(ls -d "$REMOVED" "$STORE" "$MODULES/updates" /etc/kernel/*.d/segap* 2>/dev/null)" "faulty "
echo ours >"$T/loaded"
is "a driver from somebody else" "$(as status --short)" unknown
cp "$T/real.source" "$LIB/6.18.source"
rm -r "$MODULES"

echo "== a machine without the chip"
is "status" "$($CMD status --short)" not-affected
has "install" "$($CMD install --yes)" "Nothing to do."
has "remove" "$($CMD remove)" "isn't installed"
is "boot says nothing" "$($CMD boot)" ""
[ ! -e /var/lib/segap-rtw88-sdio ] && echo "ok   nothing left behind" || { echo "FAIL something left behind"; fail=1; }
su -s /bin/sh nobody -c "$CMD install" >"$T/out" 2>&1
has "not root" "$(cat "$T/out")" "sudo segap-rtw88-sdio install"

[ $fail = 0 ] && echo "all good"
rm -rf "$T"
exit $fail
