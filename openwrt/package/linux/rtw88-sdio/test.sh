#!/bin/sh
# What can be tested without the board: how a module's machine code is judged, the fetching with its checksums, and that
# nothing is touched on a machine without the chip. As root in a throw-away debian:trixie container (README.md).
set -u
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=/usr/lib/segap/rtw88-sdio CMD=/usr/sbin/segap-rtw88-sdio
mkdir -p $LIB
cp "$HERE/files$LIB"/* $LIB/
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
