#!/usr/bin/perl
# Compares the type information (BTF) of a module that was built with that of the running kernel's own. Only perl-base.
#
#   types.pl VMLINUX BUILT CORE ORIGINAL    CORE and ORIGINAL: the kernel's own rtw88_core and rtw88_sdio
#
# pahole leaves out of a module's type information what is exactly as in the kernel (VMLINUX). So everything that BUILT still
# has must be in one of the kernel's own modules, the same to the last offset. A structure of the kernel in there, sk_buff
# for example, means that the headers are from another build than the kernel, whatever their version says.
use strict;
use warnings;

die "usage: types.pl VMLINUX BUILT CORE ORIGINAL\n" unless @ARGV == 4;

my @word = ('void', '', '*', '', 'struct ', 'union ', 'enum ', '', '', 'volatile ', 'const ', 'restrict ');
# The bytes after the first twelve of each kind: always, and for each member.
my %extra = (1 => [4, 0], 3 => [12, 0], 4 => [0, 12], 5 => [0, 12], 6 => [0, 8], 13 => [0, 8], 14 => [4, 0], 15 => [0, 12], 17 => [4, 0], 19 => [0, 12]);

sub load {
	my ($file, $base) = @_;
	open(my $in, '<', $file) or die "$file: can't read it\n";
	binmode $in;
	my $data = do { local $/; <$in> };
	my ($magic, $version, $flags, $header, $types, $length, $strings, $size) = unpack('vCCVVVVV', $data // '');
	die "$file: no type information\n" unless defined $size && $magic == 0xeb9f && length $data >= $header + $strings + $size;
	my $t = {
		file => $file, data => $data, base => $base, strings => $header + $strings,
		skip => $base ? $base->{skip} + $base->{size} : 0, size => $size,    # its strings and numbers go on from the base's
		first => $base ? $base->{first} + @{ $base->{at} } : 1, at => [],
	};
	my ($at, $end) = ($header + $types, $header + $types + $length);
	while ($at < $end) {
		push @{ $t->{at} }, $at;
		my $info = unpack('V', substr($data, $at + 4, 4));
		my $kind = $info >> 24 & 31;
		die "$file: unknown kind of type $kind\n" if $kind < 1 || $kind > 19;
		my $more = $extra{$kind} || [0, 0];
		$at += 12 + $more->[0] + $more->[1] * ($info & 0xffff);
	}
	return $t;
}

sub text {
	my ($t, $offset) = @_;
	$t = $t->{base} while $t->{base} && $offset < $t->{skip};
	my $at = $t->{strings} + $offset - $t->{skip};
	return substr($t->{data}, $at, index($t->{data}, "\0", $at) - $at);
}

# name, kind, number of members, flag, size or type, and where the rest is
sub type {
	my ($t, $id) = @_;
	$t = $t->{base} while $t->{base} && $id < $t->{first};
	my $at = $t->{at}[$id - $t->{first}] // die "$t->{file}: damaged\n";
	my ($name, $info, $size) = unpack('VVV', substr($t->{data}, $at, 12));
	return ($t, text($t, $name), $info >> 24 & 31, $info & 0xffff, $info >> 31, $size, $at + 12);
}

# A type as text. Those with a name are only named: each is compared by itself.
sub describe {
	my ($t, $id) = @_;
	return 'void' if $id == 0;
	my ($own, $name, $kind, $count, $flag, $size, $at) = type($t, $id);
	return ($flag ? 'union ' : 'struct ') . $name if $kind == 7;
	return $name if $kind == 8;
	return $word[$kind] . $name if ($kind >= 4 && $kind <= 6) && $name ne '';
	return "enum $name" if $kind == 19 && $name ne '';
	return content($t, $id);
}
sub content {
	my ($t, $id) = @_;
	my ($own, $name, $kind, $count, $flag, $size, $at) = type($t, $id);
	my @v = unpack('V*', substr($own->{data}, $at, 12 * $count + 12));
	return "$name:$size:$v[0]" if $kind == 1;
	return "$name:$size" if $kind == 16;
	return "[$v[2]]" . describe($t, $v[0]) if $kind == 3;
	return describe($t, $size) if $kind == 8 || $kind == 18;
	return $word[$kind] . describe($t, $size) if $kind == 2 || $kind >= 9 && $kind <= 11;
	return '(' . join(', ', map { describe($t, $v[2 * $_ + 1]) } 0 .. $count - 1) . ') ' . describe($t, $size) if $kind == 13;
	my $all = $word[$kind == 19 ? 6 : $kind] . "$size $flag {";
	for my $i (0 .. $count - 1) {
		$all .= text($t, $v[3 * $i]) . ' ' . $v[3 * $i + 2] . ' ' . describe($t, $v[3 * $i + 1]) . '; ' if $kind == 4 || $kind == 5;
		$all .= text($t, $v[2 * $i]) . ' ' . $v[2 * $i + 1] . '; ' if $kind == 6;
		$all .= text($t, $v[3 * $i]) . ' ' . $v[3 * $i + 1] . ' ' . $v[3 * $i + 2] . '; ' if $kind == 19;
	}
	return "$all}";
}

# All that a module has of its own and that has a name: name => content => 1
sub named {
	my ($t) = @_;
	my %all;
	for my $id ($t->{first} .. $t->{first} + @{ $t->{at} } - 1) {
		my ($own, $name, $kind, $count) = type($t, $id);
		next if $name eq '' || !($kind >= 4 && $kind <= 6 || $kind == 8 || $kind == 19);
		next if $count == 0 && ($kind == 6 || $kind == 19);    # only announced
		$all{ $kind == 8 ? "typedef $name" : describe($t, $id) }{ content($t, $id) } = 1;
	}
	return \%all;
}

my ($vmlinux, $built, @kernel) = @ARGV;
my $base = load($vmlinux);
my $ours = named(load($built, $base));
@kernel = map { named(load($_, $base)) } @kernel;
my ($same, $bad) = (0, 0);
for my $name (sort keys %$ours) {
	my @have = grep { $_->{$name} } @kernel;
	my $wrong = !@have ? "isn't as in this kernel: the headers are from another build"
		: (grep { my $theirs = $_->{$name}; grep { !$theirs->{$_} } keys %{ $ours->{$name} } } @have) ? 'is different in this kernel'
		: '';
	$wrong ? $bad++ < 10 && print "$name $wrong\n" : $same++;    # one changed structure drags hundreds along
}
print 'and ' . ($bad - 10) . " more\n" if $bad > 10;
# Without these the comparison would say nothing.
for my $name ('struct rtw_dev', 'struct rtw_hci_ops', 'struct rtw_chip_info', 'struct rtw_tx_pkt_info', 'struct rtw_rx_pkt_stat',
	'enum rtw_chip_type', 'enum rtw_tx_queue_type') {
	next if $ours->{$name} && $kernel[0]{$name};
	print "can't compare $name\n";
	$bad = 1;
}
print "$same types compared\n";
exit($bad ? 1 : 0);
