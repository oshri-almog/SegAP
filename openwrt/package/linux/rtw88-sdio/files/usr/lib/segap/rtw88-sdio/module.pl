#!/usr/bin/perl
# Looks into a kernel module without running it. Only perl-base, which every Debian has.
#
#   module.pl verdict FILE    good, faulty or unknown, and why: does this rtw88_sdio make an RTL8723DS go deaf?
#   module.pl imports FILE    the names it needs from the kernel and from other modules
#   module.pl btf FILE        its type information (the section .BTF), as the kernel shows it in /sys/kernel/btf
#
# The fault: rtw_sdio_handle_interrupt() reads the chip's interrupt status, fetches the received frames and writes the
# status back, which confirms what it says. The kernel's own code takes "frames are waiting" (bit 0) out of it first; the
# faulty one confirms it too, and with it the frames that arrived meanwhile. Nobody ever fetches those. So the good code
# has an instruction that clears bit 0 in this function or in one it was split into, and the faulty code has none.
use strict;
use warnings;

my ($what, $file) = @ARGV;
die "usage: module.pl verdict|imports|btf FILE\n" unless defined $file && $what =~ /^(verdict|imports|btf)$/;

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
my @section;    # type, offset, size, link, name
for my $i (0 .. $shnum - 1) {
	my $h = substr($elf, $shoff + $i * $shentsize, 64);
	trouble('damaged') unless length $h == 64;
	my ($name, $type, $flags, $addr, $offset, $size, $link) = unpack('VVQ<Q<Q<Q<V', $h);
	push @section, [$type, $offset, $size, $link, $name];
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
my (@imports, @code);
for my $s (grep { $_->[0] == 2 } @section) {    # the symbol table
	my $names = $section[$s->[3]];
	for (my $at = 0; $at < $s->[2]; $at += 24) {
		my ($n, $info, $other, $index, $value, $size) = unpack('VCCvQ<Q<', substr($elf, $s->[1] + $at, 24));
		my $name = unpack('Z*', substr($elf, $names->[1] + $n, 256));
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
