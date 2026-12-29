# The Linux accounts and the root helper

`files/` is the tree as it is installed; `usr/lib/segap/account.sh` has mode 0755, everything else 0644. The program is
`/usr/sbin/segapd` (`segapd root-helper`, `segapd passwd`; `segapd/internal/linux/roothelper`). Design:
`PI-USERS-DESIGN.md`.

For SegAP's package:

- Depends on `passwd` and `libpam-modules-bin` (`chpasswd`, `unix_chkpwd`; both are on every Debian).
- `postinst`, in this order: `/usr/lib/segap/account.sh segapduser`, `systemd-tmpfiles --create segap-root.conf`,
  `systemctl daemon-reload`, `systemctl enable segap-root.service`, `systemctl restart segap-root.service`. Also at an
  upgrade: the script puts an account right that somebody opened, and keeps its password.
- Then the installer may ask for the password (Enter skips): `segapd passwd`. Without a terminal it reads one line.
- `prerm` (removal only): `systemctl disable --now segap-root.service`.
- `purge` also deletes `/var/lib/segap-root`, and locks the account again: `usermod --lock --expiredate 1970-01-02 segapduser`.
  The account itself stays, as Debian recommends: its number could go to somebody else otherwise.

For the management server's package: it brings the same `account.sh` under a path of its own and runs it with
`segapmanaguser`. The two accounts share no group.

| Place | What | Who |
|---|---|---|
| `/run/segap-root/helper.sock` | The helper's socket | root, and the group `segapduser`; the helper then asks the kernel for the user |
| `/var/lib/segap-root/passwd.json` | Who changed which password when, the switch `--server`, addresses that logged in. No password and no hash | root |

`/run/segap` stays as it is until segapd runs as `segapduser`; its line for `tmpfiles.d` comes with that change.

Programs that run something as `segapduser` must change the user themselves (`setpriv`, `User=`): `su` refuses expired
accounts also for root.
