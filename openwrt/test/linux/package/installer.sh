#!/bin/bash
# install.sh against a stand-in for GitHub: good, damaged, cut and missing files, what it checks, the password from a
# terminal, and that a failure changes nothing. systemctl is a stand-in (lib.sh).
set -u
. "$(dirname "$0")/lib.sh"
tools python3 openssl procps curl expect network-manager hello
export SEGAP_TEST=1 SEGAP_WAIT=2
I=$PKG/install.sh
C=0.9.5-1
github
fake_systemd
: > /run/fake/others
release $A "$(deb $A)"
release $B "$(deb $B)"
# GitHub's list: the newest releases are the app's and the routers'. Page 2 has the ones for Linux.
python3 - <<'END'
import json, os
os.makedirs("/tmp/hub/api", exist_ok=True)
r = lambda t: {"tag_name": t, "name": "SegAP, a name with \"tag_name\": \"linux-v9.9.9-9\"", "draft": False}
json.dump([r("v1.%d" % i) if i % 2 else r("openwrt-v0.9.%d-1" % i) for i in range(30)], open("/tmp/hub/api/page1", "w"))
json.dump([r("linux-v0.9.3-1"), r("linux-v0.9.4-1"), r("linux-v0.9.4-1-test"), r("v1.0")], open("/tmp/hub/api/page2", "w"), indent=2)
END
notty() { setsid -w "$@" < /dev/null; }
installed() { dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap 2>/dev/null; }
same_files() { snapshot /tmp/after; if diff /tmp/before /tmp/after > /tmp/diff; then ok "$1"; else bad "$1"; head -20 /tmp/diff; fi; }
refuses() { # <text> <pattern> <arguments...>: it refuses, says why, and nothing has changed
	t=$1 p=$2; shift 2
	no_ "$t" notty sh "$I" "$@"
	says "  it says why" "$p"
	grep '^SegAP is not installed' /tmp/out | sed 's/^/     /'
	[ -z "$(installed)" ] || bad "  something is installed"
	same_files "  nothing changed"
}

snapshot /tmp/before
echo "== the checks"
yes_ "--dry-run" notty sh "$I" --dry-run
sed 's/^/     /' /tmp/out
same_files "it changes nothing"
no_ "without root" setpriv --reuid=nobody --regid=nogroup --clear-groups sh "$I" --dry-run
refuses "an unknown option" "unknown option" --dryrun
export SEGAP_TEST=
refuses "a PC" "64-bit ARM" --dry-run
export SEGAP_TEST=1
os=/usr/lib/os-release; cp $os /tmp/os-release
other_os() { sed "s/^ID=.*/ID=$1/; s/^VERSION_ID=.*/VERSION_ID=\"$2\"/" /tmp/os-release > $os; }
other_os raspbian 13; no_ "32-bit Raspberry Pi OS" notty sh "$I" --dry-run; says "  it says why" "32-bit"
other_os debian 12; no_ "Debian 12" notty sh "$I" --dry-run; says "  it says why" "trixie"
other_os ubuntu 24.04; no_ "Ubuntu" notty sh "$I" --dry-run; says "  it says why" "trixie"
cat /tmp/os-release > $os
printf '#!/bin/sh\necho F; echo "/dev/x 9 9 150 1%% /"\n' > /usr/local/sbin/df; chmod 755 /usr/local/sbin/df
no_ "a full card" notty sh "$I" --dry-run; says "  it says why" "150 MB"; rm /usr/local/sbin/df
mv /usr/bin/curl /tmp/curl; no_ "no curl" notty sh "$I" --dry-run; says "  it says why" "apt install curl"; mv /tmp/curl /usr/bin/curl
mkdir /etc/raspap; no_ "RaspAP" notty sh "$I"; says "  it says why" "RaspAP"; rmdir /etc/raspap
for u in firewalld hostapd "hostapd@*"; do
	echo $u.service > /run/fake/others
	no_ "$u runs" notty sh "$I"; says "  it says why" "${u%@*}"
done
printf '%s\n' NetworkManager.service systemd-networkd.service > /run/fake/others
no_ "NetworkManager and systemd-networkd both run" notty sh "$I"; says "  it says why" "Only one of them"
says "  what tells them apart" '"unmanaged", NetworkManager runs it'
# Without its socket's end systemd-networkd starts again at the next change of a network card.
says "  and how to switch systemd-networkd off for good" "disable --now systemd-networkd.socket systemd-networkd.service"
echo systemd-networkd.service > /run/fake/others
yes_ "systemd-networkd alone is no reason" notty sh "$I" --dry-run
if grep -q "looks after" /tmp/out; then bad "  and nothing is missing"; else ok "  and nothing is missing"; fi
echo NetworkManager.service > /run/fake/others
yes_ "nor is NetworkManager" notty sh "$I" --dry-run
if grep -q "looks after" /tmp/out; then bad "  and nothing is missing"; else ok "  and nothing is missing"; fi
: > /run/fake/others
yes_ "without both" notty sh "$I" --dry-run
says "  it says what that means" "Neither NetworkManager nor systemd-networkd"
nft add table inet mine; nft 'add chain inet mine f { type filter hook forward priority 0; policy drop; }'
no_ "a firewall of the user's that drops the rest" notty sh "$I"; says "  it says which" 'inet mine'
nft flush ruleset
nft 'add table ip filter; add chain ip filter FORWARD { type filter hook forward priority 0; policy drop; }'
yes_ "iptables' own chain (ufw, Docker) is no reason" notty sh "$I" --dry-run
nft flush ruleset
cat > /usr/local/sbin/nmcli <<'END'
#!/bin/sh
case "$*" in
*"--active"*) echo "11111111-0000-0000-0000-000000000000:802-3-ethernet"; echo "22222222-0000-0000-0000-000000000000:802-11-wireless" ;;
*802-11-wireless.mode*) echo ap ;;
*connection.id*) echo MyHotspot ;;
esac
END
chmod 755 /usr/local/sbin/nmcli
no_ "NetworkManager's hotspot" notty sh "$I"; says "  it says which" MyHotspot
rm /usr/local/sbin/nmcli
same_files "after all of them nothing changed"
# The radios: the installer's own function, with made-up folders and an iw that answers in the form of a Zero 2 W.
mkdir -p /tmp/radios/phy0 /tmp/usb1/phy1 /tmp/sdio
sed -n '/^say()/p; /^note()/p; /^have()/p; /^check_radio()/,/^}/p' "$I" | sed 's#/sys/class/ieee80211#/tmp/radios#' > /tmp/radio.sh
echo check_radio >> /tmp/radio.sh
radio() { # <modes...>
	{
		echo '#!/bin/sh'
		echo 'cat <<END'
		printf '\tSupported interface modes:\n'
		printf '\t\t * %s\n' "$@"
		printf '\tBand 1:\n\t\t * AP/VLAN\n'
		echo END
	} > /usr/local/sbin/iw
	chmod 755 /usr/local/sbin/iw
	sh /tmp/radio.sh > /tmp/out 2>&1
}
ln -s /tmp/sdio /tmp/radios/phy0/device
radio managed AP; says "the built-in chip: one network" "the built-in Wi-Fi can carry one SegAP network"
ln -sfn /tmp/usb1/phy1 /tmp/radios/phy0/device
radio managed AP AP/VLAN; says "a USB adapter: several" "a USB adapter can carry several"
radio managed monitor; says "neither" "waits for a USB Wi-Fi adapter"
rm /usr/local/sbin/iw

echo "== the script cut on its way"
size=$(stat -c %s "$I")
for part in 10 30 50 70 90 99; do
	head -c $((size * part / 100)) "$I" | setsid -w sh > /tmp/out 2>&1
done
head -c $((size - 11)) "$I" | setsid -w sh > /tmp/out 2>&1 # all but: main "$@"
is "nothing of it runs" "$(installed)" ""
same_files "nothing changed"

echo "== the download"
D=$HUBDIR/linux-v$B
f=segap_${B}_amd64.deb
cut_on() { touch "$D/$1.cut"; }
cut_off() { find /tmp/hub -name '*.cut' -delete; }
endless() { # <file> <pattern>: an answer without an end must not fill the card
	touch "$D/$1.endless"
	yes_ "$1 without an end is given up" timeout 60 sh -c "! SEGAP_TEST=1 setsid -w sh '$I' --version $B < /dev/null"
	says "  it says why" "$2"
	rm "$D/$1.endless"
}
refuses "a version that doesn't exist" "SHA256SUMS" --version 0.9.9-9
refuses "not a version" "needs a version" --version 'x; reboot'
cut_on $f; refuses "a cut download" "broke off" --version $B
cut_off
cut_on SHA256SUMS; refuses "a cut SHA256SUMS" "SHA256SUMS" --version $B; cut_off
endless SHA256SUMS "SHA256SUMS"
endless $f "broke off"
cp "$D/$f" /tmp/whole.deb
printf x >> "$D/$f"; refuses "a changed package" "wrong SHA-256" --version $B
head -c 100000 /tmp/whole.deb > "$D/$f"; refuses "half a package, sent completely" "wrong SHA-256" --version $B
cp "$(deb $A)" "$D/$f"; (cd "$D" && sha256sum $f > SHA256SUMS); refuses "another version under its name" "isn't the package" --version $B
cp /tmp/whole.deb "$D/$f"; echo "" > "$D/SHA256SUMS"; refuses "a package without a sum" "not in the release" --version $B
release $B /tmp/whole.deb
echo http://github.com > /tmp/hub/redirect
refuses "a redirect to http" "SHA256SUMS" --version $B
rm /tmp/hub/redirect
export SEGAP_RELEASE_URL=http://github.com/x
refuses "an http address" "https://" --version $B
unset SEGAP_RELEASE_URL
mv /tmp/hub/api /tmp/hub/api-off; refuses "no list of releases" "newest version"; mv /tmp/hub/api-off /tmp/hub/api
cp /etc/ssl/certs/ca-certificates.crt /tmp/ca.crt; : > /etc/ssl/certs/ca-certificates.crt
no_ "a certificate nobody vouches for" notty sh "$I" --version $B
is "  nothing is installed" "$(installed)" ""
cat /tmp/ca.crt > /etc/ssl/certs/ca-certificates.crt
# apt can't get a package that SegAP needs: the connection is gone after the download.
variant "$(deb $B)" $C /tmp/c.deb 'sed -i "s/^Depends: /Depends: no-such-package, /" DEBIAN/control'
release $C /tmp/c.deb
no_ "a needed package can't be had" notty sh "$I" --version $C
says "  it says that nothing is left" "nothing of it is left"
is "  and that is so" "$(installed)" ""
same_files "nothing changed"

variant "$(deb $B)" $C /tmp/c.deb 'sed -i "s/^Depends: /Conflicts: hello\nDepends: /" DEBIAN/control'
release $C /tmp/c.deb
no_ "a version that would remove a package of the user's" notty sh "$I" --version $C
is "  it stays" "$(dpkg-query -W -f '${db:Status-Status}' hello)" installed
same_files "nothing changed"

echo "== installed"
mkdir /tmp/su; ln -s /usr/local/sbin/systemctl /tmp/su/
yes_ "from the pipe, the newest version" sh -c "cat '$I' | setsid -w sh"
sed 's/^/     /' /tmp/out
says "it says that nothing is set up yet" "Set SegAP up on its web page"
if grep -q "\.local:8443" /tmp/out; then bad "it names an address that nobody answers to"; else ok "no .local address without avahi-daemon"; fi
is "it is the newest one for Linux" "$(installed)" "ii $B"
is "its package is kept for the way back" "$(stat -c '%a %n' /var/cache/segap-root/*)" "600 /var/cache/segap-root/$f"
is "nothing is left in /var/tmp" "$(ls /var/tmp)" ""
is "no password was set without a terminal" "$(getent shadow segapduser | cut -d: -f2)" '!'
echo avahi-daemon.service >> /run/fake/others
yes_ "once more" notty sh "$I"
says "with avahi-daemon there is a .local address, too" "https://$(hostname).local:8443"
echo '{"port":9443}' > /etc/segap/webui.json; chmod 600 /etc/segap/webui.json
systemctl restart segap.service # which makes the file segapduser's
yes_ "with another port for the web page" notty sh "$I"
says "it names that one" "https://$(hostname).local:9443"
rm /etc/segap/webui.json
sed -i /^avahi-daemon/d /run/fake/others
says "nothing to install" "nothing to install"
yes_ "an older version on request" notty sh "$I" --version $A
is "it is there" "$(installed) $(ls /var/cache/segap-root)" "ii $A segap_${A}_amd64.deb"
echo '{"test":1}' > /etc/segap/config.json
yes_ "an upgrade, with a PATH as from su" env PATH=/tmp/su:/usr/bin:/bin setsid -w sh "$I"
if grep -q "No Wi-Fi has started" /tmp/out; then bad "it says that no Wi-Fi has started, also with settings"; else ok "it says nothing wrong about the Wi-Fi"; fi
rm /etc/segap/config.json
is "it is there" "$(installed) $(ls /var/cache/segap-root)" "ii $B segap_${B}_amd64.deb"

echo "== the password, on a terminal"
cat > /tmp/type.exp <<'END'
# type.exp <install.sh> <answer> <answer> ...
set timeout 60
log_user 0
log_file -a -noappend /tmp/typed
spawn sh [lindex $argv 0]
set answers [lrange $argv 1 end]
expect {
	-re {(Password|The same again): $} {
		if {[llength $answers] == 0} { exit 5 }
		send -- "[lindex $answers 0]\r"
		set answers [lrange $answers 1 end]
		exp_continue
	}
	eof {}
	timeout { exit 4 }
}
catch wait r
if {[llength $answers] != 0} { exit 6 }
exit [lindex $r 3]
END
# A slow stty: what is typed as soon as the question is there must not be shown either.
printf '#!/bin/sh\nsleep 0.3\nexec /usr/bin/stty "$@"\n' > /usr/local/sbin/stty; chmod 755 /usr/local/sbin/stty
pw() { getent shadow segapduser | cut -d: -f2 | cut -c1; }
not_shown() { if grep -qF "$2" /tmp/typed; then bad "$1"; else ok "$1"; fi; }
yes_ "Enter skips it" expect /tmp/type.exp "$I" ""
is "no password" "$(pw)" '!'
yes_ "two that differ, then Enter" expect /tmp/type.exp "$I" "test-only-Password-1" "test-only-Password-2" ""
is "no password" "$(pw)" '!'
P='test only: "Password" $1 \x'
yes_ "too short, then right" expect /tmp/type.exp "$I" short short "$P" "$P"
if printf '%s\0' "$P" | /usr/sbin/unix_chkpwd segapduser nonull; then ok "it is set, signs and all"; else bad "it is not the one typed"; fi
is "the terminal's text is recorded" "$(grep -c 'The same again: ' /tmp/typed)" 2
not_shown "the password was never shown" 'test only'
not_shown "nor a refused one" short
yes_ "with a password set it doesn't ask" expect /tmp/type.exp "$I"
rm /usr/local/sbin/stty
cp /tmp/typed /tmp/out
says "it says how to sign in" "Sign in with the password"

echo "== the end with a web server (made up: this branch has none yet)"
yes_ "purge" dpkg -P segap
variant "$(deb $B)" $C /tmp/c.deb 'mv usr/sbin/segapd usr/lib/segap/real; printf "#!/bin/sh\ncase \"\$1 \$2\" in \"webui fingerprint\") echo AA:BB ;; \"webui setup-code\") echo 1234-5678 ;; *) exec /usr/lib/segap/real \"\$@\" ;; esac\n" > usr/sbin/segapd; chmod 755 usr/sbin/segapd'
release $C /tmp/c.deb
yes_ "installed" notty sh "$I" --version $C
says "the fingerprint" "SHA-256 AA:BB"
says "the setup code" "Setup code:   1234-5678"
yes_ "purge" dpkg -P segap
same_files "after the purge everything is as before"
end
