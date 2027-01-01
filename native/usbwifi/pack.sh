#!/bin/bash
# Puts the built USB Wi-Fi drivers into the app, and their sources beside this script. Run it on Linux (or WSL), with
# binutils, kmod and gzip:
#
#   native/usbwifi/pack.sh <packages> [<repository>]
#
# <packages> has a folder for each package of the tables below: the .ko files, their build.sh, 0001.patch, NOTES.md and
# SHA256SUMS. <repository> is where to write (default: the one this script is in; any other folder for a trial).
#
#   app/src/main/assets/drivers/   index, *.ko, fw/ (firmware files and their licences), COPYING, SOURCES.md; all of it
#                                  is replaced
#   native/usbwifi/                <package>/ (patch, build script, notes), SOURCES.md, car.config, car.symvers
#
# Nothing is written unless everything is in order: every checksum, also of the patch and the build script; the kernel's
# own symbol checksums (KSYMS, a Module.symvers of the target; default <packages>/../car.symvers) and vermagic; one
# driver per USB id; no private data.
# PACKAGES="8812au mac80211" takes only these; PRIVATE is a regular expression of more words that must not get out.
set -euo pipefail
export LC_ALL=C

die() { echo "pack.sh: $*" >&2; exit 1; }
[ $# -ge 1 ] && [ -d "$1" ] || die "usage: pack.sh <packages> [<repository>]"
HERE=$(cd "$(dirname "$0")" && pwd)
PKGS=$(cd "$1" && pwd)
mkdir -p "${2:-$HERE/../..}"; OUT=$(cd "${2:-$HERE/../..}" && pwd)
KSYMS=${KSYMS:-$PKGS/../car.symvers}
[ -s "$KSYMS" ] || die "no symbol checksums of the target's kernel: set KSYMS"

# ---- what is packed

# <package> <source repository> <commit> <licence>
SOURCES='
8812au    https://github.com/morrownr/8812au-20210820          4722250273e4316daf9d8688e9916ea94c36a5ff  GPL-2.0
8821cu    https://github.com/morrownr/8821cu-20210916          bda65aac150d2cde0df9603206eec23a6f3b77c4  GPL-2.0
8192eu    https://github.com/clnhub/rtl8192eu-linux            c1f8f7c7095985c007c2da627d8339a1b99aa46d  GPL-2.0
8192cu    https://github.com/pvaret/rtl8192cu-fixes            e5c01a328d2a17f6e6553e30c9cf546076d61021  GPL-2.0
mac80211  https://github.com/Iscle/android_kernel_unisoc_ums512 9d88b309b1eaf38f7bdf910f094af530d3178fe7  GPL-2.0(ath,ath9k:ISC)
'
# Where this folder is published: the APK names it, for whoever gets only that.
REPO=https://github.com/oshri-almog/SegAP/tree/master/native/usbwifi

# Checksums of sources that a package's own SHA256SUMS does not list: <package> <file> <sha256>. They are the sources the
# modules were built from; after a change of the package, correct them here or list the files there.
SUMS='
mac80211 0001.patch 80c8ee3d1cf7ddf4a821b1e43c1008a8ee85f4b8e4fefa8883a7c842e67ce175
mac80211 build.sh 4e1da3ed45047ef5437cdf8acbcd577640f81dd2d290593b798551ad1ea69c0a
'

# The whole vermagic of each kernel: <release> <the rest>. The kernel refuses a module with another one.
VERMAGIC='
4.14.133 SMP preempt mod_unload modversions aarch64
'
PACKAGES=${PACKAGES:-$(awk 'NF { print $1 }' <<< "$SOURCES")}

# The modules that serve adapters: <module> <chip, as the user sees it> <firmware, csv of path=sha256, or ->. All other
# modules of a package are there because these need them. The firmware files are known by their checksums here; they are
# in <package>/firmware, and unchanged from linux-firmware.
DRIVERS='
8812au     RTL8812AU      -
8821cu     RTL8821CU      -
8192eu     RTL8192EU      -
8192cu     RTL8192CU      -
ath9k_htc  AR9271         ath9k_htc/htc_9271-1.4.0.fw=78f7d592a95b419a02fde7440f30c606fc31a871cf0ce150ced40d4857173eb0
rt2800usb  RT2870/RT5370  rt2870.bin=251b8918391eac6415d60dca239e415aad0177e885376f2a17782e64fcbbe317
'

# <module> <what it needs, though its own "depends" does not say so>. The engine skips ccm where the kernel has ccm(aes).
NEEDS='
mac80211 ccm
'

# USB ids in a module that it doesn't get: <module> <vid:pid> <why>.
NOT='
ath9k_htc 0cf3:7010 AR7010: needs htc_7010-1.4.0.fw, which is not packed; the same for all down to 0930:0a08
ath9k_htc 0cf3:7015 AR7010
ath9k_htc 1668:1200 AR7010
ath9k_htc 0846:9018 AR7010
ath9k_htc 083a:a704 AR7010
ath9k_htc 0411:017f AR7010
ath9k_htc 0411:0197 AR7010
ath9k_htc 04da:3904 AR7010
ath9k_htc 0930:0a08 AR7010
ath9k_htc 0cf3:20ff the drive with the Windows driver, not the Wi-Fi adapter
8192cu    0e66:0020 claimed by 8192cu and by rt2800usb, for different chips: nobody knows, so neither gets it
rt2800usb 0e66:0020 (see above)
'

# row <table> <first word>: the rest of that line.
row() { awk -v k="$2" '$1 == k { $1 = ""; sub(/^ /, ""); print; exit }' <<< "$1"; }

# ---- checks

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
A=$T/drivers; N=$T/native; mkdir -p "$A" "$N" "$T/in"

for p in $PACKAGES; do
  [ -n "$(row "$SOURCES" "$p")" ] || die "$p: not in the table SOURCES"
  [ -d "$PKGS/$p" ] || die "$p: no such package in $PKGS"
  # A copy first: what is checked is what is packed, even if someone builds there meanwhile.
  mkdir "$T/in/$p"
  for f in "$PKGS/$p"/*.ko "$PKGS/$p"/{build.sh,0001.patch,NOTES.md,SHA256SUMS}; do
    [ -f "$f" ] || die "$p: ${f##*/} is missing"
    cp "$f" "$T/in/$p/"
  done
  [ ! -d "$PKGS/$p/firmware" ] || cp -r "$PKGS/$p/firmware" "$T/in/$p/"
  ( cd "$PKGS/$p" && sha256sum -c --quiet SHA256SUMS ) || die "$p: SHA256SUMS does not match"
  for f in "$T/in/$p"/*; do
    f=${f##*/}; [ -f "$T/in/$p/$f" ] && [ "$f" != SHA256SUMS ] || continue
    want=$(awk -v f="$f" '{ n = $2; sub(/^\*/, "", n); if (n == f) { print $1; exit } }' "$T/in/$p/SHA256SUMS")
    [ -n "$want" ] || want=$(awk -v p="$p" -v f="$f" '$1 == p && $2 == f { print $3; exit }' <<< "$SUMS")
    if [ -z "$want" ]; then
      [ "$f" = NOTES.md ] || die "$p: $f is not in SHA256SUMS"
      echo "note: $p/$f is not in SHA256SUMS"
    else
      [ "$(sha256sum < "$T/in/$p/$f" | cut -d' ' -f1)" = "$want" ] || die "$p: $f is not the one of the checksum (or changed just now)"
    fi
  done
  read -r url commit licence <<< "$(row "$SOURCES" "$p")"
  grep -q "$commit" "$T/in/$p/build.sh" || die "$p: its build.sh is for another commit than $commit"
done

# What the modules of this set export to each other.
for k in "$T"/in/*/*.ko; do nm "$k" | sed -n 's/^0*\([0-9a-f]\{8\}\) A __crc_\(.*\)$/0x\1 \2/p'; done > "$T/own.syms"
awk '{ print $1, $2 }' "$KSYMS" > "$T/kernel.syms"

: > "$T/lines"; : > "$T/ids"
for k in "$T"/in/*/*.ko; do
  p=${k%/*}; p=${p##*/}
  m=$(modinfo -F name "$k"); vm=$(modinfo -F vermagic "$k"); rel=${vm%% *}
  [ -n "$m" ] && [ -n "$rel" ] || die "$k: no name or vermagic"
  grep -q "^$m \| $rel $m " "$T/lines" && die "$m is there twice"
  want=$(row "$VERMAGIC" "$rel"); [ -n "$want" ] || die "$m is for the kernel $rel, which is not in the table VERMAGIC"
  [ "$(echo $vm)" = "$rel $want" ] || die "$m has another vermagic than its kernel: $vm"
  modprobe --dump-modversions "$k" > "$T/vers"
  bad=$(nm -u "$k" | awk -v v="$T/vers" 'BEGIN { while ((getline l < v) > 0) { split(l, a, " "); c[a[2]] } } !($NF in c) { print $NF }')
  [ -z "$bad" ] || die "$m uses symbols without a checksum: $(echo $bad | cut -c 1-200)"
  bad=$(awk -v own="$T/own.syms" -v ker="$T/kernel.syms" '
    BEGIN { while ((getline l < own) > 0) { split(l, a, " "); c[a[2]] = a[1] }
            while ((getline l < ker) > 0) { split(l, a, " "); c[a[2]] = a[1] } }
    c[$2] != $1 { print $2 }' "$T/vers")
  [ -z "$bad" ] || die "$m: the kernel has no or other symbols: $(echo $bad | cut -c 1-200)"
  needs=$(modinfo -F depends "$k" | tr -- '-' '_'); more=$(row "$NEEDS" "$m")
  needs=$(printf '%s' "${more:+$more,}$needs" | sed 's/,$//')
  ids=$(modinfo -F alias "$k" | sed -n 's/^usb:v\(....\)p\(....\)d.*/\1:\2/p' | tr A-F a-f | awk '!n[$0]++')
  d=$(row "$DRIVERS" "$m"); chip=-; fw=-
  if [ -n "$d" ]; then
    read -r chip fw <<< "$d"
    while read -r x id why; do
      [ "$x" = "$m" ] || continue
      grep -qx "$id" <<< "$ids" || die "$m has no id $id: correct the table NOT"
      ids=$(grep -vx "$id" <<< "$ids" || true)
    done <<< "$NOT"
    [ -n "$ids" ] || die "$m: no USB ids"
    sed "s/$/ $rel $m/" <<< "$ids" >> "$T/ids"
  else
    [ -z "$ids" ] || die "$m serves USB adapters, but is not in the table DRIVERS"
  fi
  f=$rel-$m.ko
  cp "$k" "$A/$f"
  line="$rel $m $f $(sha256sum < "$k" | cut -d' ' -f1) ${needs:--} $(tr '\n' ',' <<< "$ids" | sed 's/,*$//; s/^$/-/') $chip"
  if [ "$fw" != - ]; then
    line="$line $fw"
    for w in ${fw//,/ }; do
      [ "$(modinfo -F firmware "$k" | grep -cx "${w%=*}")" = 1 ] || die "$m does not ask for ${w%=*}"
      s=$T/in/$p/firmware/${w%=*}
      [ -f "$s" ] && [ "$(sha256sum < "$s" | cut -d' ' -f1)" = "${w##*=}" ] || die "$p: firmware ${w%=*} is missing or another one"
      mkdir -p "$(dirname "$A/fw/${w%=*}")"; cp "$s" "$A/fw/${w%=*}"
    done
    set -- "$T/in/$p"/firmware/LICENCE*; [ -f "$1" ] || die "$p: no licence of the firmware"
    cp "$@" "$A/fw/"
  fi
  echo "$line" >> "$T/lines"
done
for m in $(awk 'NF { print $1 }' <<< "$DRIVERS"); do
  grep -q "^[^ ]* $m " "$T/lines" || echo "note: $m is not packed"
done
dup=$(awk '{ n[$2 " " $1]++; w[$2 " " $1] = w[$2 " " $1] " " $3 } END { for (i in n) if (n[i] > 1) print i ":" w[i] }' "$T/ids")
[ -z "$dup" ] || die "more than one driver for an id, decide in the table NOT:
$dup"
awk '{ have[$1 " " $2] = 1; l[NR] = $0 } END { for (i = 1; i <= NR; i++) { split(l[i], f, " "); n = split(f[5], a, ",")
  for (j = 1; j <= n; j++) if (a[j] != "-" && !((f[1] " " a[j]) in have)) { print f[2] " needs " a[j]; e = 1 } } exit e }' "$T/lines" ||
  die "a needed module is missing"

# ---- index, licences and sources

{ grep '^#' "$HERE/../../app/src/main/assets/drivers/index"; cat "$T/lines"; } > "$A/index"
cp "$HERE/COPYING" "$A/COPYING"

{
  echo "# Sources of the drivers in \`app/src/main/assets/drivers\`"
  echo
  echo "Written by \`pack.sh\`. Each package is the source at that commit plus its \`0001.patch\`, built by its \`build.sh\`;"
  echo "its \`NOTES.md\` says what was changed and why. The licence text is in [\`COPYING\`](COPYING)."
  echo
  echo "The changes and build scripts are in <@REPO@>. Releases of SegAP that contain the drivers"
  echo "have the complete sources too, as \`segap-usbwifi-*.tar.xz\`."
  echo
  echo "| Modules | Chip | Source | Commit | Licence | Changes | Kernel |"
  echo "|---|---|---|---|---|---|---|"
  for p in $PACKAGES; do
    read -r url commit licence <<< "$(row "$SOURCES" "$p")"
    ms=""; cs=""; rel=""
    for k in "$T/in/$p"/*.ko; do
      m=$(modinfo -F name "$k"); ms="$ms${ms:+, }\`$m\`"; d=$(row "$DRIVERS" "$m"); [ -z "$d" ] || cs="$cs${cs:+, }${d%% *}"
      rel=$(modinfo -F vermagic "$k"); rel=${rel%% *}
    done
    echo "| $ms | $cs | <$url> | \`$commit\` | $(sed 's/(/ (/; s/,/, /; s/:/: /' <<< "$licence") | [\`$p/\`]($p/) | $rel |"
  done
  if [ -d "$A/fw" ]; then
    echo
    echo "Firmware files, unchanged from <https://gitlab.com/kernel-firmware/linux-firmware>; their licences are in \`app/src/main/assets/drivers/fw\`:"
    echo
    echo "| File | For | sha256 |"
    echo "|---|---|---|"
    awk 'NF > 7 { n = split($8, a, ","); for (i = 1; i <= n; i++) { split(a[i], b, "="); print "| `" b[1] "` | `" $2 "` | `" b[2] "` |" } }' "$T/lines"
  fi
} > "$N/SOURCES.md"
for p in $PACKAGES; do
  mkdir "$N/$p"; cp "$T/in/$p"/{0001.patch,build.sh,NOTES.md} "$N/$p/"
  [ ! -f "$T/in/$p/firmware/WHENCE.excerpt" ] || cp "$T/in/$p/firmware/WHENCE.excerpt" "$N/$p/"
done
# What the build scripts expect beside the packages: the target's kernel configuration and its symbol checksums.
[ -f "$PKGS/../car.config" ] || die "car.config is missing beside $PKGS"
cp "$PKGS/../car.config" "$N/car.config"
cp "$KSYMS" "$N/car.symvers"

# Everything here becomes public.
private="/home/[a-z]|/Users/|/mnt/[a-z]/|([0-9a-f]{2}:){5}[0-9a-f]{2}${PRIVATE:+|$PRIVATE}"
if grep -rnaiEo ".{0,40}($private).{0,20}" "$N" "$A/index" | sed "s|^$T/||" | head -20 | grep .; then die "private data in the files above"; fi
for k in "$A"/*.ko; do
  if strings "$k" | grep -iE "/home/[a-z]|/Users/|/mnt/[a-z]/${PRIVATE:+|$PRIVATE}"; then die "private data in ${k##*/}"; fi
done
sed -i "s|@REPO@|$REPO|" "$N/SOURCES.md"   # (public already)
cp "$N/SOURCES.md" "$A/SOURCES.md"

# ---- write

mkdir -p "$OUT/app/src/main/assets" "$OUT/native/usbwifi"
rm -rf "$OUT/app/src/main/assets/drivers"
cp -r "$A" "$OUT/app/src/main/assets/drivers"
for p in $(awk 'NF { print $1 }' <<< "$SOURCES"); do rm -rf "$OUT/native/usbwifi/$p"; done
cp -r "$N"/* "$OUT/native/usbwifi/"
find "$OUT/app/src/main/assets/drivers" -type f -exec chmod 644 {} +

all=0; small=0
while read -r f; do
  s=$(stat -c %s "$f"); g=$(gzip -9 -c "$f" | wc -c); all=$((all + s)); small=$((small + g))
  printf '%9d %9d  %s\n' "$s" "$g" "${f#"$A"/}"
done < <(find "$A" -type f | sort)
echo "Next: native/usbwifi/sources.sh packs the complete sources, for the release that gets these drivers."
echo "$(wc -l < "$T/lines") modules, $(wc -l < "$T/ids") USB ids, $all bytes; about $small bytes more in the APK (packed)"
