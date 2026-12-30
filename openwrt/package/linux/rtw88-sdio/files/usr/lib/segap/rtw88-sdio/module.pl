#!/usr/bin/perl
# Looks into a kernel module without running it. Only perl-base, which every Debian has.
#
#   module.pl verdict FILE    good, faulty or unknown, and why: does this rtw88_sdio make an RTL8723DS go deaf?
#   module.pl imports FILE    the names it needs from the kernel and from other modules
#   module.pl btf FILE        its type information (the section .BTF), as the kernel shows it in /sys/kernel/btf
#   module.pl calls FILE FUNCTION    the functions that this one calls, in the order of the code (segap-rtw88-usb)
#   module.pl code FILE       all its functions as text, to compare two builds: name, size and machine code
#
# The fault: rtw_sdio_handle_interrupt() reads the chip's interrupt status, fetches the received frames and writes the
# status back, which confirms what it says. The kernel's own code takes "frames are waiting" (bit 0) out of it first; the
# faulty one confirms it too, and with it the frames that arrived meanwhile. Nobody ever fetches those. So the good code
# has an instruction that clears bit 0 in this function or in one it was split into, and the faulty code has none.
use strict;
use warnings;

my ($what, $file, $function) = @ARGV;
die "usage: module.pl verdict|imports|btf|code FILE | calls FILE FUNCTION\n"
	unless defined $file && $what =~ /^(verdict|imports|btf|code|calls)$/ && defined $function == ($what eq 'calls');

sub answer { print "$_[0] $_[1]\n"; exit 0 }
sub trouble { $what eq 'verdict' ? answer('unknown', $_[0]) : die "$file: $_[0]\n" }

my %unpack = (xz => 'xz', zst => 'zstd', gz => 'gzip');
my $in;
if ($file =~ /\.ko\.(xz|zst|gz)$/) {
	open($in, '-|', $unpack{$1}, '-dc', $file) or trouble("can't unpack it");
} else {
	open($in, '<', $file) or trouble("can't read it");
}
binmode $in;
my $elf = do { local $/; <$in> };
close($in) or trouble("can't read it");
trouble('not a 64-bit little-endian module') unless defined $elf && length $elf > 64 && substr($elf, 0, 6) eq "\x7fELF\x02\x01";

my $machine = unpack('v', substr($elf, 18, 2));
my ($shoff) = unpack('Q<', substr($elf, 40, 8));
my ($shentsize, $shnum, $shstrndx) = unpack('vvv', substr($elf, 58, 6));
my @section;    # type, offset, size, link, name, info
for my $i (0 .. $shnum - 1) {
	my $h = substr($elf, $shoff + $i * $shentsize, 64);
	trouble('damaged') unless length $h == 64;
	my ($name, $type, $flags, $addr, $offset, $size, $link, $info) = unpack('VVQ<Q<Q<Q<VV', $h);
	push @section, [$type, $offset, $size, $link, $name, $info];
}
if ($what eq 'btf') {
	binmode STDOUT;
	for my $s (@section) {
		next unless unpack('Z*', substr($elf, $section[$shstrndx][1] + $s->[4], 64)) eq '.BTF';
		print substr($elf, $s->[1], $s->[2]);
		exit 0;
	}
	trouble('no type information');
}
my (@imports, @code, @symbol);
for my $s (grep { $_->[0] == 2 } @section) {    # the symbol table
	my $names = $section[$s->[3]];
	for (my $at = 0; $at < $s->[2]; $at += 24) {
		my ($n, $info, $other, $index, $value, $size) = unpack('VCCvQ<Q<', substr($elf, $s->[1] + $at, 24));
		my $name = unpack('Z*', substr($elf, $names->[1] + $n, 256));
		push @symbol, [$name, $index, $value, $size, $info & 15];
		if ($index == 0) {
			push @imports, $name if $name ne '';
		} elsif (($info & 15) == 2 && $name =~ /^rtw_sdio_handle_interrupt/ && $index < @section) {
			push @code, substr($elf, $section[$index][1] + $value, $size);
		}
	}
}
if ($what eq 'imports') {
	print "$_\n" for sort @imports;
	exit 0;
}
if ($what eq 'code') {
	for (sort { $a->[0] cmp $b->[0] || $a->[2] <=> $b->[2] } grep { $_->[4] == 2 && $_->[1] && $_->[1] < @section } @symbol) {
		print "$_->[0] $_->[3] ", unpack('H*', substr($elf, $section[ $_->[1] ][1] + $_->[2], $_->[3])), "\n";
	}
	exit 0;
}
if ($what eq 'calls') {
	my ($its) = grep { $_->[4] == 2 && $_->[0] =~ /^\Q$function\E(\.(constprop|isra)\.\d+)*$/ } @symbol;
	trouble("it has no function $function") unless $its;
	my (undef, $index, $from, $size) = @$its;
	my %at;    # place in the section => the function that is called there
	my %function = map { $_->[2] => $_->[0] } grep { $_->[4] == 2 && $_->[1] == $index } @symbol;
	if ($machine == 183) {    # inside a section the assembler has already put the distances in
		my @w = unpack('V*', substr($elf, $section[$index][1] + $from, $size));
		for my $i (0 .. $#w) {
			my $kind = $w[$i] & 0xfc000000;
			next unless $kind == 0x94000000 || $kind == 0x14000000;    # bl, b
			my $far = $w[$i] & 0x3ffffff;
			my $to = $from + 4 * $i + 4 * ($far & 0x2000000 ? $far - 0x4000000 : $far);
			next if $kind == 0x14000000 && $to >= $from && $to < $from + $size;    # only a jump
			$at{ $from + 4 * $i } = $function{$to} // 'something';
		}
	} else {    # x86: call or jump (e8, e9) with a distance that leads exactly to the beginning of a function
		my $code = substr($elf, $section[$index][1] + $from, $size);
		while ($code =~ /[\xe8\xe9](?=(.{4}))/gs) {
			my $far = unpack('l<', $1) or next;    # 0: a relocation puts it in
			my $to = $from + $-[0] + 5 + $far;
			$at{ $from + $-[0] + 1 } = $function{$to} if $to != $from && $function{$to};
		}
	}
	for my $s (grep { $_->[0] == 4 && $_->[5] == $index } @section) {    # relocations: calls to elsewhere
		for (my $r = 0; $r < $s->[2]; $r += 24) {
			my ($place, $type, $symbol) = unpack('Q<VV', substr($elf, $s->[1] + $r, 24));
			next if $place < $from || $place >= $from + $size;
			next unless $machine == 183 ? $type == 283 || $type == 282 : $type == 4;    # ARM: CALL26, JUMP26; x86: PLT32
			$at{$place} = $symbol[$symbol][0];
		}
	}
	print "$at{$_}\n" for sort { $a <=> $b } keys %at;
	exit 0;
}
answer('unknown', 'this check knows only 64-bit ARM') if $machine != 183;
answer('unknown', 'it has no interrupt function by the known name') unless @code;
my ($status, $clears) = (0, 0);
for my $w (map { unpack('V*', $_) } @code) {
	$status++ if ($w & 0xffffffe0) == 0x72a204a0;    # movk wN, #0x1025, lsl #16: the status register's address
	$clears++ if ($w & 0xfffffc00) == 0x121f7800;    # and wN, wM, #0xfffffffe
}
answer('unknown', "its interrupt function doesn't touch the known register") unless $status;
answer('good', 'it leaves waiting frames waiting') if $clears;
answer('faulty', 'it confirms frames that nobody has fetched');
