# Removed, installed again, purged; alone and beside SegAP's own package.
section "removed"
N=$(db 'select count(*) from sites')
K=$(md5sum </etc/segap-mgmt/secret.env)
yes_ "remove" dpkg -r segap-mgmt; sed 's/^/     /' /tmp/out
is "  nothing runs" "$(pgrep -u $U | wc -l) $(on postgresql@17-segap.service)" "0 inactive"
yes_ "  the data is there" test -s /var/lib/postgresql/17/segap/PG_VERSION
is "  and the key" "$(md5sum </etc/segap-mgmt/secret.env)" "$K"
is "  no link is left in /etc/systemd" "$(find /etc/systemd -name '*segap-mgmt*')" ""
yes_ "  SegAP's user is there" getent passwd segapduser
yes_ "installed again" dpkg -i "$PKG"
is "  it goes on where it was" "$(db 'select count(*) from sites') $(md5sum </etc/segap-mgmt/secret.env)" "$N $K"

segap-mgmt stop >/dev/null; segap-mgmt disable >/dev/null
yes_ "removed while it is switched off, as after going back to Docker" dpkg -r segap-mgmt
yes_ "  installed again" dpkg -i "$PKG"; says "  it stays off, and says so" "and at every boot: sudo segap-mgmt enable"
is "  also at the next boot" "$(on segap-mgmt.service) $(systemctl is-enabled segap-mgmt.target)" "inactive disabled"
yes_ "  and after one more installation" dpkg -i "$PKG"
is "    " "$(on segap-mgmt.service) $(systemctl is-enabled segap-mgmt.target)" "inactive disabled"
segap-mgmt enable >/dev/null; segap-mgmt start >/dev/null

section "purged"
yes_ "purge, without a question" sh -c 'dpkg --purge segap-mgmt </dev/null'; sed 's/^/     /' /tmp/out
says "  it says what it deleted" "Deleted: "; says "  and what stays" "Kept: its backups"
is "  nothing else is left" "$(ls -d /etc/segap-mgmt /var/lib/segap-mgmt /var/lib/postgresql/17/segap /etc/postgresql/17/segap /run/segap-mgmt* /etc/systemd/system/segap-mgmt* 2>/dev/null) $(getent passwd $U) $(getent group $U)" "  "
is "  the backups are root's" "$(stat -c '%a %U' /var/backups/segap-mgmt /var/backups/segap-mgmt/secret.env | tr '\n' ' ') $(find /var/backups/segap-mgmt ! -user root | wc -l)" "700 root 600 root  0"
yes_ "  SegAP's user is there" getent passwd segapduser
is "  the user's cluster is as it was" "$(users_cluster)" "$CLUSTER_BEFORE"
yes_ "installed after that" dpkg -i "$PKG"; says "  it says that it found the key" "their key is used again"
is "  the key" "$(md5sum </etc/segap-mgmt/secret.env)" "$K"
yes_ "  an old backup can be restored" segap-mgmt restore "$(ls /var/backups/segap-mgmt | grep dump | tail -n 1)" --yes; sed 's/^/     /' /tmp/out
is "  its data" "$(db 'select count(*) from sites')" "$N"

section "beside SegAP's own package"
yes_ "purge" dpkg --purge segap-mgmt
rm -rf /var/backups/segap-mgmt
install -d /usr/lib/segap
install -m 755 "$DEB/../../openwrt/package/linux/root/files/usr/lib/segap/account.sh" /usr/lib/segap/account.sh
/usr/lib/segap/account.sh $U
echo "$U:made-up-hash" | chpasswd -e
ID=$(id -u $U)
yes_ "the account is there already, with a password" dpkg -i "$PKG"
is "  both are kept" "$(id -u $U) $(getent shadow $U | cut -d: -f2,8)" "$ID made-up-hash:1"
usermod -e '' -s /bin/bash $U
yes_ "somebody has opened it: installed again" dpkg -i "$PKG"
is "  it is closed again" "$(getent shadow $U | cut -d: -f8) $(getent passwd $U | cut -d: -f7)" "1 /usr/sbin/nologin"
rm -rf /usr/lib/segap

section "the only backups are at the second place"
K=$(md5sum </etc/segap-mgmt/secret.env); rm -rf /var/backups/segap-mgmt/*
printf 'USER=u\nHOST=h\nPORT=22\nDIR=d\n' >/etc/segap-mgmt/backup-target
yes_ "purge" dpkg --purge segap-mgmt
is "  their key is kept" "$(md5sum </var/backups/segap-mgmt/secret.env)" "$K"
yes_ "  installed again" dpkg -i "$PKG"
is "  it is used" "$(md5sum </etc/segap-mgmt/secret.env)" "$K"

section "PostgreSQL goes first"
systemctl stop segap-mgmt.target postgresql@17-segap.service
dpkg -r segap-mgmt >/dev/null 2>&1
mv /usr/bin/pg_dropcluster /tmp/
yes_ "purge without PostgreSQL's programs" dpkg --purge segap-mgmt
is "  the data is deleted" "$(ls -d /var/lib/postgresql/17/segap /etc/postgresql/17/segap 2>/dev/null)" ""
mv /tmp/pg_dropcluster /usr/bin/
is "the user's cluster is as it was, to the end" "$(users_cluster)" "$CLUSTER_BEFORE"
