# Backups, the second place, and who can play tricks with them.
section "backups"
rm -f /var/backups/segap-mgmt/*
yes_ "by hand" segap-mgmt backup; sed 's/^/     /' /tmp/out
F=$(ls /var/backups/segap-mgmt)
is "  one file, for the server's user only" "$(stat -c '%a %U' /var/backups/segap-mgmt/*)" "600 $U"
is "  without the key" "$(grep -c -F "$KEY1" /var/backups/segap-mgmt/"$F")" 0
yes_ "the list" segap-mgmt backups; cat /tmp/out; says "  has it" "$F"
as $U touch "/var/backups/segap-mgmt/$(printf 'x\033]0;made-up\007.dump')"
yes_ "a name with control characters" segap-mgmt backups; is "  they don't reach the terminal" "$(LC_ALL=C grep -c "$(printf '\033')" /tmp/out) $(grep -c 'made-up' /tmp/out)" "0 1"
rm -f /var/backups/segap-mgmt/x*
is "over ctl" "$(ctl backup </dev/null | json ok) $(ctl backups </dev/null | json backups | grep -o '"name"' | wc -l)" "true 2"
is "ctl takes no folder" "$(echo '{"dir":"/tmp"}' | ctl backup | json file | cut -d/ -f1-4)" /var/backups/segap-mgmt
is "which ones stay: 60 days, three on the last day" "$(node --input-type=module -e '
import { surplus } from "/usr/lib/segap-mgmt/backup.mjs";
const n = []; for (let i = 0; i < 400; i++) n.push("segap-" + new Date(Date.UTC(2026, 0, 1 + i, 3, 30)).toISOString().slice(0, 10).replaceAll("-", "") + "-033000.dump");
const last = n.at(-1); n.push(last.replace("033000", "040000"), last.replace("033000", "050000"), "mine.dump", "segap-x.dump");
const gone = new Set(surplus(n)); const kept = n.filter((x) => !gone.has(x));
console.log(kept.filter((x) => x.startsWith("segap-2")).length, kept.includes("mine.dump"), kept.filter((x) => /01-033000/.test(x)).length);')" "14 true 6"
is "  none of a few" "$(node --input-type=module -e 'import { surplus } from "/usr/lib/segap-mgmt/backup.mjs"; console.log(surplus(["segap-20260101-033000.dump","segap-20260102-033000.dump"]).length)')" 0
yes_ "the timer's next run" sh -c "systemctl list-timers --no-pager segap-mgmt-backup.timer | grep -q segap-mgmt-backup"

section "a full card"
mount -t tmpfs -o size=64k,mode=700,uid="$(id -u $U)",gid="$(id -g $U)" none /var/backups/segap-mgmt
no_ "the backup fails" segap-mgmt backup; sed 's/^/     /' /tmp/out
is "  and leaves nothing" "$(ls -A /var/backups/segap-mgmt)" ""
has "  status shows it" "$(segap-mgmt status)" "THE LAST ONE FAILED"
umount /var/backups/segap-mgmt
# 110 MB with a newest backup of 20 MB: the next one would fit, but the database on the same card needs the rest.
mount -t tmpfs -o size=130m,mode=700,uid="$(id -u $U)",gid="$(id -g $U)" none /var/backups/segap-mgmt
as $U sh -c 'for d in 1 2 3 4 5 6 7 8 9; do : >/var/backups/segap-mgmt/segap-2026010$d-033000.dump; done; head -c 20000000 /dev/zero >/var/backups/segap-mgmt/segap-20260109-033000.dump'
no_ "nearly full: no backup is tried" segap-mgmt backup; says "  it says so" "not enough free space for a backup"
is "  the surplus is gone, and the newest 7 are there" "$(ls -A /var/backups/segap-mgmt | sed 's/segap-2026010//; s/-.*//' | tr '\n' ' ')" "1 3 4 5 6 7 8 9 "
umount /var/backups/segap-mgmt
yes_ "  then it works again" segap-mgmt backup
hasnt "  and status is calm" "$(segap-mgmt status)" FAILED

section "a second place"
useradd -m -s /bin/bash away; echo 'away:*' | chpasswd -e
mkdir -p /run/sshd; ssh-keygen -A >/dev/null 2>&1
/usr/sbin/sshd -p 2222 -o PidFile=/run/sshd-test.pid
yes_ "it is set" segap-mgmt backup-target away@127.0.0.1:copies --port 2222 --yes; sed 's/^/     /' /tmp/out
LINE=$(grep '^restrict' /tmp/out)
is "  its key is for the server's user only" "$(stat -c '%a %U %G' /etc/segap-mgmt/backup_key)" "640 root $U"
no_ "the test before the key is there" segap-mgmt backup-target --test; sed 's/^/     /' /tmp/out
no_ "  a backup then fails, loudly" segap-mgmt backup; says "  it says why" "not at the second place"; says "  and what the other computer says" "Permission denied"
has "  and status shows it" "$(segap-mgmt status)" "FAILED"
is "  a local one doesn't hide that" "$(ctl backup </dev/null | json ok)" true
has "  status still shows it" "$(segap-mgmt status)" "THE LAST COPY FAILED"
install -d -o away -g away -m 700 /home/away/.ssh /home/away/copies
echo "$LINE" >/home/away/.ssh/authorized_keys; chown away: /home/away/.ssh/authorized_keys
yes_ "the test" segap-mgmt backup-target --test; sed 's/^/     /' /tmp/out
yes_ "a backup" segap-mgmt backup; says "  copied" "copied to the second place"
is "  also what was missed, and nothing else" "$(cd /home/away/copies && ls -A | md5sum) $(cd /home/away/copies && cat ./* | md5sum)" "$(cd /var/backups/segap-mgmt && ls -A | md5sum) $(cd /var/backups/segap-mgmt && cat ./* | md5sum)"
segap-mgmt status | grep -A1 Second | sed 's/^/     /'
kill "$(cat /run/sshd-test.pid)"; rm -f /etc/ssh/ssh_host_*; ssh-keygen -A >/dev/null 2>&1; sleep 1; /usr/sbin/sshd -p 2222 -o PidFile=/run/sshd-test.pid
no_ "another computer at that address gets nothing" segap-mgmt backup; says "  it says why" "Host key verification failed"
for w in "-oProxyCommand=x@h:d" "a@-oProxyCommand=x:d" 'a@h:d;id' "a@h" "a b@h:d"; do no_ "not as a second place: $w" segap-mgmt backup-target "$w" --yes; done
yes_ "off" segap-mgmt backup-target --off
yes_ "  then a backup is good again" segap-mgmt backup
kill "$(cat /run/sshd-test.pid)"; userdel -r away 2>/dev/null
