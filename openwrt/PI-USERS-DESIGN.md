# segapduser and segapmanaguser: design (28 Dec 2026)

Read from source. No repository file was changed and no device was contacted.

- `seg/` = `mh-pi-usbport/openwrt/segapd/internal/`
- `srv/` = `mh-pi/server/`
- `app/` = `MultiHotspot/app/src/main/java/com/oshri/multihotspot/`

**[S]** means read in source or a manual page. **[U]** means unproven until it runs. The other statements are design choices.

## 1. Result in short

- **segapd runs as `segapduser`** with three network rights (NET_ADMIN, NET_RAW, NET_BIND_SERVICE). A small root helper does a fixed list of other things.
- **The management server runs as `segapmanaguser`** with no special right. The MangoPi test already ran it that way under the name `segap-mgmt`.
- **Both are real Linux accounts with their own passwords, but they open only SegAP.** They have no shell, no SSH and no sudo.
- **There is no default password.** Each account is locked until a password is set on the board, on its web page, or by the management server.
- **`segapduser` has one password for the web page and the USB console.**
- **The app logs in with one new console command, `segap {…}`.** LAN/WAN/Off without a password, the HaLowRouter commands and the normal `login` prompt stay as they are.
- **The management server stores only a hash, and only until the board has it.** The newest change wins, wherever it was made. The server never sets a password again by itself.

**Smallest useful version:** the two accounts, `sudo segapd passwd`, the console login, and an app screen with status, start/stop, networks on/off, Wi-Fi password, Keep/Undo and logs. Server-set passwords come next.

## 2. How the services run

### 2.1 What each user gets

| Unit | User | Rights |
|---|---|---|
| `segap.service` | `segapduser` | NET_ADMIN, NET_RAW, NET_BIND_SERVICE; groups `dialout` and `systemd-journal`; `NoNewPrivileges=yes`, `LimitNICE=+0` |
| hostapd, dnsmasq, one Tailscale unit per network | `segapduser` | The same or fewer, with `/etc/segap`, `/var/lib/segap` and the helper's socket hidden (a Tailscale node keeps its own login folder) **[U]** |
| `segap-root.service` (helper) | root | Fixed list, section 2.3 |
| USB port units (boot, watch, console) | root | As being built now: configfs always belongs to root |
| `segap-mgmt.service` and its Tailscale helper | `segapmanaguser` | None |

### 2.2 What this protects, honestly

- **Protected if segapd is broken into:** files of other users, root, kernel modules, systemd units, and the server's database and secret key.
- **Not protected:** the network itself. The intruder can still redirect and read traffic, open the firewall, and read all Wi-Fi, board and Tailscale logins that SegAP holds. He could also set new passwords for the two accounts.
- **Running as `segapduser` with today's code plus broad rights** would need SYS_ADMIN and DAC_OVERRIDE. That is root in practice, so the helper is needed.

### 2.3 The root helper

It is part of the same program (`segapd root-helper`) and listens on `/run/segap-root/helper.sock`. It accepts only root and `segapduser`, checked by the kernel's peer uid. It never takes a command line, file text, a path or a package file.

| Action | Input |
|---|---|
| Password: state, check, set | One of the two names; section 3 |
| USB port: set, keep, revert | The settings, checked by the existing code |
| Give a radio or HaLow board to SegAP, or back | MAC or serial; the helper writes the NetworkManager and udev files itself |
| Start, stop, kill, reset a unit | A name from a fixed list |
| Tailscale node up or down | Network id; creates the namespace and starts the node's unit |
| Reload a Wi-Fi adapter's driver | Device, checked in sysfs. The helper itself refuses while another adapter uses the same driver, and after 3 times in 30 minutes |
| Sockets with program names | None; the connection guard needs it |
| `config.txt` line, reboot | None |
| Upgrade | A version number; the helper downloads and checks the package itself |
| Full teardown | None |

Resetting a hub port is not on the list: on a Raspberry Pi it also took down the board's own cable, and it never cured an adapter.

The seam in the code is a second `system.System`, plus direct calls where a function writes a file as root.

### 2.4 One rule the USB port package must follow now

**Root must never read or write in a folder that `segapduser` owns.**

- `WriteFile` opens `<path>.tmp` with create and truncate and follows links (`seg/system/system.go`, `writeSync`). A link placed there would let root overwrite any file **[S]**.
- `segap-usbport-dhcp.service` runs dnsmasq as root on `/run/segap/usbport/dnsmasq.conf`. A dnsmasq config can name programs to run.

So the USB port's files move:

- `/etc/segap/usbport*.json` to `/etc/segap-root/`
- `/run/segap/usbport/` to `/run/segap-root/usbport/`

Both folders are root-owned and readable by all, since they hold no secrets. For the same reason `sudo segapd stop` and similar commands first switch to `segapduser`.

### 2.5 Other changes for a non-root segapd

- Socket: `/run/segapd.sock` becomes `/run/segap/segapd.sock`.
- `/etc/segap`, `/var/lib/segap` and `/run/segap` belong to `segapduser`, mode 0700.
- Bridge port settings go through `ip`/`bridge` instead of `/sys`.
- Tailscale nodes copy only `/etc/ssl/certs`.
- The upgrade unit is a fixed file, not `systemd-run`.

**Order of proof:** each part is first made to work as root on the test board, then the unit's user is switched. The first public test version, 0.9.4-1, still runs as root (1 January 2027: published before this was reviewed); the one after it ships with `User=segapduser`. If hostapd cannot run without root, only that unit stays root, and the documentation says so.

## 3. The accounts and passwords

### 3.1 Creating them

- The package creates `segapduser`; the server's package creates `segapmanaguser`. They share no group.
- Shell `/usr/sbin/nologin`, password locked, and **account expired** (`usermod --expiredate 1970-01-02`, always as a step of its own: `useradd --system` leaves an expiry date out without a word).

**Why expired:** it closes SSH (also keys and tunnels), `login` and `su` without touching the user's SSH settings. `su` refuses the account also when root calls it: root switches to it with `setpriv` or systemd's `User=`.

- Debian's sshd includes `common-account`, which refuses expired accounts. OpenSSH then ends the connection for every login method **[S]**.
- `unix_chkpwd` checks only the password and ignores the expiry **[S]**, so SegAP can still check it.
- systemd's own `u!` account type uses the same idea **[S]**.
- With `UsePAM no` sshd checks the expiry itself.

### 3.2 Who sets the password

| Way | How |
|---|---|
| On the board | The installer asks (Enter skips). Later `sudo segapd passwd` or `sudo segapd passwd segapmanaguser`, typed twice without echo |
| Board's web page, `segapduser` only | First time with the one-time setup code already designed; later with the current password |
| Management server | At enrollment or later; section 7 |
| In the app, after login | Old and new password; second version |

**Rules:** 10 to 128 characters, no control characters. Nothing is printed or logged. `segapd webui passwd` and `webui-auth.json` disappear.

**Forgotten:** use `sudo segapd passwd` over SSH or the console's `login` with the board's own user, or let the server set a new one. The cable alone never resets a password.

### 3.3 How the helper handles them

- **Check:** runs `unix_chkpwd <user> nonull` as root, password through a pipe. As a normal user it could check only its own password **[S]**, and `NoNewPrivileges` would block it as well.
- **Set, typed on the board:** `chpasswd` through standard input. Debian makes the hash.
- **Set, from the server:** `chpasswd -e` with a ready hash. The pattern is strict: `$6$`, 5,000 to 200,000 rounds, no colon or line break.
- **Record**, root only: per user a change number `n`, who changed it (`board`, `web`, `console`, `server`), the time, the server's request id, and a fingerprint of the stored hash. If somebody uses plain `passwd`, the fingerprint differs; the helper raises `n` and marks it "board".
- **Wrong passwords:** 5 free tries, then a delay that doubles up to 5 minutes, never a permanent lock. It is counted per source (the cable, each web address), so the cable cannot lock out the web page. Over all sources there are at most 20 checks a minute.
- **A changed password ends all sessions** of that user, on the web and the console.
- **The owner's switch:** `sudo segapd passwd --server off` stops the server from setting passwords. Default: on.

## 4. What a login gives

| | `segapduser` | `segapmanaguser` |
|---|---|---|
| Where | Board's web page, USB console | USB console only |
| What | The web page's list of allowed methods, with the same masking of passwords | The management server on this board |
| Functions | Status, networks, apply with rollback, start/stop, HaLow boards, Tailscale, logs, management, upgrade | Status, start, stop, restart, start at boot, page address, create the first admin, reset an admin's password, backup now, list backups |
| Never | Shell, teardown, package files, raw console, the server | Shell, the secret key, restore, deleting data, any segapd method |

- The allow-list, unknown-argument check and masking live once, in segapd, as the new package `linux/gate`. The web page and the console both use it, so they cannot drift apart.
- For `segapmanaguser`, the console runs one fixed root-owned program from the server's package, `/usr/lib/segap-mgmt/ctl <verb>`, with JSON on standard input. If it is missing, the answer is "The management server isn't installed on this board".

## 5. The console conversation

### 5.1 Beside the existing commands

| Typed | Login | Changed? |
|---|---|---|
| `status`, `config`, `config set {…}`, `help` | None | No. `status` gains `sys.caps.segap: 1` |
| `login` | The board's own users, normal prompt | No. It ends a SegAP session |
| `segap {…}` | `segapduser` / `segapmanaguser` | **New** |

An older board answers `ERR unknown command`, and the app then says that SegAP on the board needs an update. HaLowRouter boards never get the new command, and their firmware and password handling do not change.

### 5.2 Framing

Request, one line: `segap {"id":"a1","s":"…","m":"status","p":{…}}`

Answer, one line: `segap a1 ok 5120 5c1f09ab {…}` or `segap a1 err 61 77aa01c3 {"code":"…","message":"…"}`

- The answer holds the id, the byte length and the CRC32 of the JSON. Lines are not split into pieces, because both ends use raw mode. If length or CRC is wrong, the app asks again, for reading methods only.
- The app ignores everything that does not start with `segap <its id> `. The board's 8 KB send buffer can hold old text that cannot be cleared **[S]**.
- Request limits: 6,000 bytes before login, 512 KB after. A longer line gets `err too_long`. Today it is cut silently.
- Control characters inside JSON are written as `\u00xx`, because the console treats bytes 8 and 127 as backspace.
- Up to 4 requests run at once, answered in any order. A slow apply (up to 180 s) does not block the line. `status` can still wait for it, because segapd uses one lock.
- If the other end stops reading, a write gives up after 10 s and the session ends.

### 5.3 Login and end

```
app    (empty line)
app    segap {"id":"a1","m":"hello"}
board  segap a1 ok … {"proto":1,"fw":"1.7.0","serial":"…","users":{"segapduser":"set","segapmanaguser":"missing"}}
app    segap {"id":"a2","m":"login","s":"<128-bit random, made by the app>","p":{"user":"segapduser","password":"…"}}
board  segap a2 ok … {"idleS":300}
app    segap {"id":"a3","s":"…","m":"status"}
app    segap {"id":"a9","s":"…","m":"bye"}
```

- **The app sends a password only after a correct `hello` answer.** If a shell is open on the console, the app gets no valid answer. After two tries it says: "Someone is logged in on this console. Unplug the cable and plug it in again."
- **Wrong password:** `{"code":"wrong_password","triesLeft":3}`. Then `{"code":"wait","waitS":16}` at once, and the app counts down.
- **No password yet:** `{"code":"no_password"}`, with the three ways to set one.
- **The session key comes from the app, and the board never repeats it.** Old text in the buffer therefore cannot give a session away.
- **One user at a time:** a login with another key ends the earlier session. A second login with the same key adds the other account, so the app can show both screens.
- **A session ends** at `bye`, after 5 idle minutes, after 8 hours, at a password change, at `login`, or when the port is set up again. A role change or another host ends it too, because the kernel then hangs up the terminal **[S]**.
- **Accepted limit:** the board cannot sense an unplug. Until the cable reaches a host again, only the idle time ends the session, and nobody can use it without the key.
- The password crosses the cable in clear text, as with any serial login. A false board could collect it.

### 5.4 Changing settings

The existing apply, confirm and rollback stay, also for a change made over the cable:

1. `config_get` returns the settings and their revision, with passwords masked.
2. `apply` carries that revision. If someone else changed the settings, the answer is `conflict`.
3. The board shows "Goes back in N s". **Keep** calls a new method `keep {id}`; the secret token never leaves the board.
4. **The app does not keep a change by itself.** An answer over the cable does not prove that the Wi-Fi works. The user presses Keep, and the board's connection guard still has its say.
5. After a lost answer the app never sends a change again. It reads the status and the revision instead.

## 6. The Android app

### 6.1 Reaching the console

Use Android's USB interface (`UsbManager`), not the root shell:

- It works without root, needs no `stty` or shell reader, and no password appears in a process argument.
- It takes only the console part of the device, and the network part should stay **[U]**. This is tested first, on the rooted S10 and on a phone without root.
- If the network drops, rooted phones use a root process of their own that reads from a pipe. The engine's shell is unsuitable: it allows one command at a time and waits 4 s.
- While a session is open, the LAN/WAN commands use the same link, so two readers never compete.
- Android asks for permission after each plug-in and each role change, unless the user chose SegAP as the default for the device.

### 6.2 Screens

New screen "SegAP on this board", opened from the board's USB card:

| Version | Content |
|---|---|
| **First** | Login; state, uplink, networks, connected devices; start/stop; network on/off; Wi-Fi password with Show and QR; Keep/Undo bar; logs; link to the board's web page |
| **Second** | The existing network, fixed-IP and profile editors, used for a board; change password; HaLow boards; Tailscale sign-in; the `segapmanaguser` screen |

- **Reused:** `HotspotConfig`, `Validation`, the QR dialog, the map layout. The editors save straight into the phone's own config today (`app/ui/GroupEditScreen.kt:158`), so they first need a "where to save" parameter.
- **Not reused for writing:** `ConfigStore.fromJson` drops fields it does not know. The app changes the original JSON and keeps the rest.

### 6.3 Remembering the password

Off by default: a tick box "Remember on this phone". It is encrypted with a key in the Android Keystore, in a file of its own, one entry per board serial and user. It is deleted on "Forget" and after a wrong password. App backup is already off in the manifest.

## 7. Management server

### 7.1 Principle

- **The server makes the hash when it receives the password and forgets the plain text.** Format: SHA-512-crypt (`$6$`), written with Node's own crypto and tested against the published vectors, with a new salt for every board and user.
- Start with 25,000 rounds. It runs in a worker thread; the times are in 12.23.
- Debian's stronger format, yescrypt, is not in Node. Generated passwords have 80 random bits, so the weaker format does not matter for them.
- **The hash is not in the enrollment answer.** An older agent would drop it silently. It is delivered after the board's first connection. This protects against old agents, not against a stolen code (12.10).

### 7.2 Protocol

- **Capability `linux.passwd`:** the board announces it only if the helper runs, the owner's switch is on, and the server's address is HTTPS or on the board itself. Without it the server sends nothing.
- **Report,** in `hello` and after a change: `linuxUsers: {record, segapduser: {state: "set"|"none"|"missing", n, by, at, op, refused}, segapmanaguser: {…}}`. Never the hash. Today's server drops unknown fields **[S]**.
- **Request `linux.passwd.set`** `{user, hash, op, record, ifN}` → the new report. The helper gets the same as `record` and `n`.
- **`record` and `ifN` are the board's record and the change number the server last saw.** If one no longer matches, the board refuses. This stops a replay, a restored old database and a lost race, without relying on the board's clock.
- **`op`** tells after a lost answer whether the request arrived.

### 7.3 Storage

Migration `021_linux_users.sql`, additions only:

- `enrollments.linux_users jsonb`: encrypted hashes, emptied when the code is used, deleted or expired.
- `device_linux_users`, one row per device and user: the last report; and the waiting request (encrypted hash, op, base number, who, when, expiry, error).
- The hash is erased on delivery, on Cancel, and after 7 days. A sweep removes expired ones.

### 7.4 What the admin sees

**At enrollment** (kind "Router or Linux board"): a section "SegAP passwords on a Linux board" with both accounts. For each: Leave as it is / Generate / Type. The generated password is shown once, next to the code. It is never part of the command line or the link.

**On the device page,** a card "SegAP passwords on this board", and in the device list the action "Set SegAP passwords…" for up to 50 boards. The default is a different generated password per board, shown once in a table to copy. The same typed password for several boards is allowed, with a warning.

| Case | Text |
|---|---|
| Delivered | "Set by this server on 3 Jan 14:02" |
| Changed locally later | "Changed on the board on 5 Jan" |
| Offline | "Waiting for the board. Goes out when it connects, until 10 Jan" + Cancel |
| Changed locally while waiting | "Not sent: it was changed on the board meanwhile" + Set again |
| No password | "Not set. This login is locked" |
| No server on the board | "This board doesn't run the management server" |
| Old SegAP / switched off | "Needs SegAP x.y on the board" / "Switched off on the board" |

- **Who wins:** the newest change. The server only informs, and an admin decides to set it again.
- **At enrollment** the admin's choice also replaces a password that the installer set. The form says so.
- **Roles:** only admins set or cancel. Everybody who sees the device sees state and date.
- **API:** `POST /linux-passwords` for one or many boards, `DELETE /devices/:id/linux-passwords/:user` to cancel. Rate-limited, `no-store`.
- **Audit:** who, which board, which account, generated or typed, result. Never the password or hash.
- **Not part of config sets,** because sets are applied again and keep a history.

### 7.5 Special cases

- **A board that hosts the server itself:** same path. Recovery never depends on the server: `sudo segapd passwd segapmanaguser`, then the console resets the admin's password.
- **A taken-over server** could set these passwords. It gains little, because it can already change every setting of an enrolled board, and the accounts give no shell.
- **Lost admin password:** there is no tool today. The new `mgmtctl` tool also works in the Docker installation.

### 7.6 The live server, demo and simulator

- **Phones and routers never get the new request,** because they do not announce the capability. The migration touches no existing row, and the older server ignores the new table and column.
- **Updating the live server** needs its normal container restart; phones and routers reconnect by themselves. Before that: a database dump, and the migration tried on a copy. It stays in Docker with its present users.
- This work belongs on its own branch from `master`, so the live server does not have to take the whole Raspberry Pi branch.
- **Demo:** one Linux board with "set by server" and "changed on the board", with fake values.
- **Agent simulator:** `--platform linux` announces the capability, accepts or refuses by `ifN`, and never prints a hash.

## 8. Upgrading present installs

| Today | What happens |
|---|---|
| OpenWrt routers, phones, HaLowRouter boards | Nothing |
| segapd on Linux | No public package exists. The first one creates the account and folders. The helper sets ownership without following links |
| MangoPi's USB rescue link | Removed first, as in the USB port design; the USB port files start in the new folders |
| Test server on the MangoPi (`segap-mgmt`, stopped, disabled) | It held simulated devices only, so a fresh install as `segapmanaguser` is simplest. To keep the data: stop it, `usermod -l`, `groupmod -n`, `ALTER ROLE … RENAME`, change `DATABASE_URL` and the units **[U]** |
| Live server on the PC | Section 7.6 |

## 9. To prove first

1. An expired account with a correct password: `unix_chkpwd` accepts; SSH by password, key and tunnel, `login` and `su` refuse.
2. `chpasswd`, with and without `-e`, on an expired account; login time with 25,000 rounds.
3. The console claimed on a phone while the USB network stays up.
4. hostapd, dnsmasq and tailscaled as `segapduser` on Debian 13; iptables-legacy's lock file.
5. The kernel hang-up when the cable moves to another host, and the 10 s write limit when nobody reads.
6. A PostgreSQL dump with TimescaleDB as `segapmanaguser`.

## 10. Order

1 and 2 first. Then 3 with 4, and 5 in parallel. 6 before the second public package, 7 when the native server gets its package, 8 last. **Tell the USB port session about section 2.4 now,** while its files are uncommitted.

## 11. Sources

- **Local code:** `seg/system/system.go` (`writeSync`, `WriteFile`), `seg/daemon/daemon.go` (`Handle`, `Run`, `serve`), `seg/apply/controller.go` (`applyLocked`, `ConfirmID`, `Status`), `seg/linux/usbport/{console,run_linux,usbport,dhcp}.go`, `mh-pi-usbport/openwrt/package/linux/usbport/`, `srv/shared/src/protocol.ts:261-277`, `srv/api/src/agents/enroll.ts:73-125`, `srv/api/src/agents/routes.ts` (`hello`), `srv/api/src/migrate.ts`, `app/../assets/mh_engine.sh:2525-2549`.
- **Public sources:** linux-pam 1.7.0 `unix_chkpwd.c` (`main`) and `passverify.c:69-125, 302-312, 1105-1128`; OpenSSH 10.0 `auth2.c:409-429`; Debian openssh `sshd.pam` (`@include common-account`); shadow 4.17.4 `passwd(1)` and `chpasswd.c:415, 478-480`; systemd 257 `sysusers.d(5)`; libxcrypt 4.4.38 `crypt(5)`; Linux 6.18 `u_serial.c:911-922, 1458-1462`.
- **From the collected facts, not checked again:** the rights segapd needs, the polkit and transient-unit traps, Android's USB claim, and the server's test on the MangoPi.

## 12. Corrections after the attack review: these take precedence over the sections above

Decided: one password for the web page and the console; the management server may set the passwords (switch on the board to forbid it); a different generated password per board by default; the first public package waits until segapd runs as `segapduser` (changed on 1 January 2027: the test version 0.9.4-1 runs as root); older versions only with sudo on the board. Decided by the owner on 28 December: the two accounts get no normal shell and no SSH.

### 12.1 (critical)

**Problem:** Upgrade gives segapduser root. The helper downloads and checks the package as root, but the present upgrade folder is /var/lib/segap/upgrade, and section 2.5 gives all of /var/lib/segap to segapduser. segapduser can swap the file between the check and the installation. The helper also accepts any version number, so an intruder can install an older SegAP with a known hole. The owner of the fallback package folder is not stated either.

**Change:** In 2.4 add: "Upgrade files (download, log, result) go to /var/lib/segap-root/upgrade and the fallback package to /var/cache/segap-root. Both are root-owned and not writable by segapduser. segapduser reads progress through the helper." In the 2.3 row Upgrade: "Only a version newer than the installed one, from the built-in release address. An older version only with sudo on the board. The automatic return uses only the package root kept itself." Add both cases to the finish line of piece 1 or 6.

**Evidence:** mh-pi-usbport/openwrt/segapd/internal/linux/debup/debup.go: Paths() has Work and Tmp = StateDir + "/upgrade", with StateDir "/var/lib/segap" (linux/platform/platform.go). Design 2.5: "/etc/segap, /var/lib/segap and /run/segap belong to segapduser". Section 2.4 moves only the USB port's files. remoteup/remoteup.go:293-321 refuses only the version already installed, not older ones. PI-DESIGN.md:861 installs with --allow-downgrades. PI-DESIGN.md 5.6 keeps the fallback package in /var/cache/segap/*.deb.

### 12.2 (major)

**Problem:** The group dialout for segapduser opens a way to root through the USB console. ttyGS0 itself belongs to dialout. A broken-into segapd can open it, show a false login prompt after somebody types `login`, and collect the password of the board's own sudo user. It can also read segapmanaguser's password and answer in the console's place. The same applies to a serial console on the board's pins.

**Change:** In the 2.1 table remove dialout. New text: "The package creates the group segap-tty. The udev rule the helper writes for a HaLow board given to SegAP sets GROUP=segap-tty on that board's tty only. 60-segap-usbport.rules sets OWNER=root, GROUP=root, MODE=0600 for ttyGS0, and the console takes the terminal exclusively (TIOCEXCL)." Test: segapduser cannot open ttyGS0, ttyS0 or ttyAMA0.

**Evidence:** systemd v257 rules.d/50-udev-default.rules.in:42: KERNEL=="tty[A-Z]*[0-9]|...", GROUP="dialout", which matches ttyGS0, ttyS0 and ttyAMA0. The package's 60-segap-usbport.rules sets no group or mode for ttyGS0. login(1) takes the terminal and calls vhangup only when it starts (util-linux 2.41 login.c, init_tty), so before that a dialout member can hold the terminal open.

### 12.3 (major)

**Problem:** Hiding folders from hostapd, dnsmasq and Tailscale does not separate them from segapd, because all run as segapduser. Section 2.5 moves the API socket to /run/segap/segapd.sock, a folder that hostapd and dnsmasq need and that is not in the hidden list. A hole in dnsmasq, which reads packets from guests, would then reach every segapd method, including config_get with all Wi-Fi passwords. A second way is /proc/<segapd>/root, which leads into segapd's own view with the hidden folders and the helper's socket.

**Change:** Replace the second row's text in 2.1: "Each child unit sees only its own folder: TemporaryFileSystem=/run/segap plus BindPaths for /run/segap/wifi, /run/segap/dnsmasq or its node folder. segapd.sock is never in it. segapd sets PR_SET_DUMPABLE to 0 at start. Children get PrivatePIDs=yes where systemd is 257 or newer, and NoNewPrivileges=yes always." Add to 2.2: "A child can still send signals to segapd where PrivatePIDs is missing." Test from a shell with dnsmasq's unit settings: segapd.sock, helper.sock and /proc/<segapd>/root are all unreachable.

**Evidence:** Design 2.1 hides only /etc/segap, /var/lib/segap and the helper's socket. daemon.go serve() checks no caller, and apply/controller.go:867-886 returns the raw config. proc_pid_root(5): access needs PTRACE_MODE_READ_FSCREDS. commoncap.c cap_ptrace_access_check allows it when the target's rights are a subset of the caller's, which is true for "the same" rights. Yama limits only attach (yama_lsm.c:361-362).

### 12.4 (major)

**Problem:** The Tailscale nodes would not start as written. The node unit has /var/lib/segap hidden except its login folder, but the downloaded Tailscale program is in /var/lib/segap/tailscale. While a node runs, segapd also has to change the firewall rules inside the node's namespace. That needs CAP_SYS_ADMIN, which segapduser lacks, and the helper has only "up or down". The present start also mounts a private /etc that would come from folders segapduser owns.

**Change:** Add a helper action "Tailscale node rules: network id, exit node on/off, shared subnet"; the helper builds the rules itself from checked values and never takes nft text. The program's folder is bound read-only into the node unit. The unit has User=segapduser and NoNewPrivileges=yes, and only a root-written resolv.conf is bound over /etc/resolv.conf, never a whole /etc from a folder segapduser owns. Piece 6 must test changing the exit node while the node runs.

**Evidence:** PI-DESIGN.md:344 lists /var/lib/segap/tailscale/ as the downloaded program. ts/manager.go:656-659 runs `ip netns exec ... nft -f` when the rules change on a running node. setns(2): joining a network namespace needs CAP_SYS_ADMIN in both user namespaces. render/ts.go DaemonArgv binds the node's folders and a private /etc by `mount -o bind`.

**Since then (2 Jan 2027):** built without the helper: 14.8.

### 12.5 (major)

**Problem:** Calls to NetworkManager fail for segapduser. A service without a login session needs an administrator's password for them. The helper covers giving a radio to SegAP, but not SegAP's own access point interface, which the Wi-Fi code also asks NetworkManager to leave alone. On boards where NetworkManager takes that interface, the Wi-Fi would not start.

**Change:** Add to 2.3: "Tell NetworkManager to leave an interface alone, or to take it back: interface name, only segap-2g, segap-5g and interfaces of radios given to SegAP; and reload its configuration." List every nmcli, systemctl, modprobe and /sys write of the merged wifi, host, facts and compile packages in piece 6, each with its helper action. nmcli is always called exactly as `timeout 10 env LC_ALL=C.UTF-8 nmcli …`, so that the helper and the tests know one form.

**Evidence:** mh-pi-wifi/openwrt/segapd/internal/linux/wifi/ap.go:198 runs `nmcli device set <ap> managed no` directly; an error is only logged, then the start ends with "NetworkManager doesn't leave ... alone". mh-pi-host .../host/hold.go:96 and 310 do the same for reload and managed. NetworkManager 1.52 policy file: network-control allow_any=auth_admin, reload allow_any=auth_admin_keep.

### 12.6 (major)

**Problem:** If segapd does not start after the change of user, the phone cannot repair it. Every SegAP function after login goes through the gate, which is part of segapd. A failed segapd then leaves a login that can do nothing. The unit that takes SegAP down after repeated failures is missing from the design, and nobody is named who creates /run/segap at boot, where segapduser may not create it.

**Change:** In section 4 add for segapduser: "service_status, service_restart and service_logs are answered by the console and the helper themselves and work when segapd is dead." The app then shows "SegAP isn't running on this board" with Restart and Show log. In 2.1 add segap-teardown.service as User=segapduser through the helper, and segap.service with Wants= and After=segap-root.service (not Requires=: measured on systemd 257, each restart of a crashed helper would restart segapd as well). In 2.5: "/run/segap and /run/segap-root come from a tmpfiles.d file, not RuntimeDirectory=, so a restart of segapd does not remove hostapd's files."

**Since then (29 Dec 2026):** segap.service has Wants=segap-root.service, not Requires=: with Requires= a restart of the crashed helper also restarted segapd (PI-DESIGN.md 8.7).

**Evidence:** Piece 2 puts the gate in segapd (linux/gate, linux/api/api.go). daemon.go Call() returns ErrNotRunning when the socket is absent. PI-DESIGN.md:678 and 704: OnFailure=segap-teardown.service after 5 failures in 2 minutes, not mentioned in design 2.1. /run is a temporary filesystem owned by root.

### 12.7 (major)

**Problem:** The limit of 20 checks a minute over all sources lets anyone on the network lock the owner out, also at the cable. Four addresses with 5 free tries each use it up, and more addresses keep it used up. This contradicts the design's own aim that one way in cannot lock out another.

**Change:** Replace the sentence with: "The cable and the web page have separate limits: 6 checks a minute for the cable, 14 for the web. A web address that logged in successfully in the last 30 days keeps a reserved share of 4. IPv6 addresses count per /64 (not in the board's own networks: 12.19). A success clears that source's delay." Test: with the web limit used up, a login over the cable still works at once.

**Evidence:** Design 3.3: 5 free tries per source, "Over all sources there are at most 20 checks a minute". PI-DESIGN.md 9.3: the login page listens on all of the board's own networks, also a foreign Wi-Fi.

### 12.8 (major)

**Problem:** The management server's command could run as root on files of segapmanaguser. The console is a root service and runs /usr/lib/segap-mgmt/ctl; the design does not say as whom. Writing a backup or starting Node as root in folders of segapmanaguser gives that account a way to root. As root it would also fail to reach the database, whose login goes by the Linux user.

**Change:** Extend the rule in 2.4: "nor in a folder that segapmanaguser owns". In section 4: "ctl does only start, stop, restart, start at boot and status as root, by fixed unit names. For everything else it first switches to segapmanaguser (user, groups, no rights, NoNewPrivileges, clean environment) and then runs mgmtctl. Program files and /etc/segap-mgmt are root-owned; the secret key is readable by root and the group segapmanaguser only."

**Evidence:** segap-usbport-console.service has no User=. Design 2.4 states the root rule only for segapduser's folders. The MangoPi result (journal.jsonl): PostgreSQL over a Unix socket with peer login, system user = database role.

### 12.9 (major)

**Problem:** The list of files to move forgets one read. The USB port code, running as root, reads /etc/segap/config.json, which segapduser will own. A named pipe placed there makes the read wait forever, while the port's lock is held. Then neither a role change nor its automatic return works.

**Change:** Add to 2.4: "The USB port no longer reads config.json. segapd hands its subnets to the helper, which checks each as an IPv4 network and writes /etc/segap-root/networks.json." Send this with the path move to the USB port session. Test: a pipe and a link at /etc/segap/config.json do not stop the port.

**Evidence:** linux/usbport/address.go:90 ReadFile(platform.EtcDir + "/config.json") to avoid SegAP's subnets; system.go ReadFile is os.ReadFile, which waits on a pipe. usbport takes one lock for all changes (run_linux.go fileLock). Design 2.4 names only usbport*.json and /run/segap/usbport.

### 12.10 (major)

**Problem:** The enrollment protection does not do what is claimed. Whoever uses the code first also makes the first connection, so sending the hash after that connection gives it to the same person. A typed password that is reused on several boards can then be tried offline.

**Change:** Replace the reason in 7.1 with: "This protects against old agents, not against a stolen code." In 7.4, at enrollment offer Leave as it is and Generate; Type only with at least 14 characters and the note "Whoever uses this code first gets a scrambled copy of this password. Don't use it for other boards." The same typed password for several boards is possible only on the device list, after enrollment.

**Evidence:** Design 7.1: not in the enrollment answer, because "whoever holds the code first gets the answer. It is delivered after the board's first connection." server/api/src/agents/enroll.ts:73-95: the first valid code creates the device and its token; a code works once.

### 12.11 (minor)

**Problem:** A wrong claim about SSH: with UsePAM no, sshd itself refuses an expired account. The installer check and warning are unnecessary and would worry users.

**Change:** In 3.1 replace the UsePAM sentence with: "With UsePAM no, sshd checks the expiry itself." Drop the installer check and keep one test with UsePAM no in section 9, item 1.

**Evidence:** OpenSSH 10.0p1 auth.c:110 calls platform_locked_account when PAM is off; platform.c:159-172 returns "locked" when auth_shadow_acctexpired says so (built where HAS_SHADOW_EXPIRE is defined, assumed for Debian).

### 12.12 (minor)

**Problem:** An old answer can pass as a new one. The examples use the ids a1, a2, and every start of the app begins with a1 again. If the app was closed between a question and its answer, an old hello or "login ok" can still be in the buffer and match. The hello check is the only safeguard before the password is sent.

**Change:** In 5.2: "id: 16 random characters A-Z a-z 0-9 for every request, never reused. The board refuses any other form with id '-'. hello also carries a random value that the board must return." Change the examples accordingly.

**Evidence:** Design 5.2 filters only by id and states that the board's 8 KB send buffer can hold old text. u_serial.c:84 WRITE_BUF_SIZE 8192; it is reset only when the board's console closes the terminal, not when the app at the other end restarts.

### 12.13 (minor)

**Problem:** A remembered password goes to any device that copies the board's USB id and serial number. With the password, the finder can also open the board's web page. The design accepts a false board in general, but the remembered password makes it happen without the user typing anything.

**Change:** In 6.3 store no password: "With Remember, the board gives the app a random 256-bit key after a login and keeps it root-only. Later logins prove the key both ways with HMAC over two random values, the board first. A changed password or Forget deletes it." Until that is built, leave the tick box out of the first version.

**Evidence:** Design 6.3 stores the password per board serial. The serial is in the USB description and in the hello answer (5.3). Design 5.3: "A false board could collect it."

### 12.14 (minor)

**Problem:** Unplugging is bad advice on the MangoPi: its console port is also its power input, so the board can lose power. A command line left open at the console also stays open for the next person as long as the cable stays in, and it blocks the app.

**Change:** The package sets an idle limit for shells on ttyGS0: /etc/profile.d/segap-console.sh with TMOUT=600. App text: "Someone is logged in on this board's console. Close that login, or wait 10 minutes and try again." Only then: "You can also unplug the cable, but a board powered through it restarts."

**Evidence:** PI-USB-PORT-DESIGN.md:174: the OTG port "is also the power input". Design 5.3 text: "Unplug the cable and plug it in again." The console's --timeout 60 (run_linux.go runConsole) covers only the prompt, not a logged-in shell.

### 12.15 (minor)

**Problem:** A server that is reached over plain http inside the Tailscale network never gets the password function, and the page would show a wrong reason ("Needs SegAP x.y" or "Switched off on the board"). The MangoPi test server was reached exactly this way.

**Change:** The board always reports linuxUsers and, when it refuses, a reason: "off", "http" or "helper". Add to the 7.4 table: "This board reaches the server without HTTPS. Set up HTTPS on the server first." Piece 7 sets up HTTPS as part of the installation.

**Evidence:** Design 7.2 announces linux.passwd only for HTTPS or a server on the board itself. mgmt/settings.go NormalizeURL accepts http addresses. MangoPi result: tested with tailscale serve over plain http on port 8088; HTTPS was not tested.

### 12.16 (minor)

**Problem:** Setting passwords on 50 boards at once can take minutes when the server runs on the MangoPi, and the page would wait or give up. The generated passwords, shown only once, could then be lost.

**Change:** In 7.4: "The answer comes at once with the generated passwords; the hashes are made in the background and each board shows 'Preparing'. Generated passwords use 5,000 rounds, typed ones 25,000." If the server restarts before a hash exists, the board shows "Not sent" with Set again.

**Evidence:** Design 7.1: 190-300 ms per hash on the PC, a new salt per board and user, so 100 hashes take 20-30 s there. The MangoPi needs about 0.5 s for a hash with 25,000 rounds and 0.12 s with 5,000 (12.23): 100 typed ones take a minute.

### 12.17 (minor)

**Problem:** A password with letters outside plain ASCII can fail on one way in and work on another. The hash is made over bytes, and phone, browser, server and a serial terminal may encode the same letter differently. The user then seems locked out.

**Change:** In 3.2: "Printable ASCII characters only (space to ~). Everything else is refused when the password is set, with the text: Use English letters, digits and signs." Server, web page, app and command line use the same check.

**Evidence:** Design 3.2 allows 10 to 128 characters without control characters and names no encoding. Passwords are entered in four places: the board's command line, the web page, the server and the app.

### 12.18 (minor)

**Problem:** The change number can match again after a fresh installation or a restored card image, because it starts from the beginning. An old waiting request from a restored server database could then be accepted.

**Change:** In 3.3 add a random 128-bit record number, made whenever the record is created. The report carries it, and linux.passwd.set must name both it and n. Before comparing, the helper checks the hash's fingerprint under its lock, so a change by plain passwd counts.

**Evidence:** Design 7.2 relies on ifN alone against replay and a restored database; 3.3 keeps n in a file on the board, which a purge or an older image resets.

### 12.19 (minor, found while building piece 1)

**Problem:** All devices of a network share its IPv6 /64, and every interface has the same link-local one. Counted per /64 (12.7), one device that guesses on the board's upstream network makes the owner wait as well, and counts as known once the owner has logged in.

**Change:** A link-local address counts by itself, together with its interface; so does an address in the /64 of one of the board's own addresses. All others count per /64. A device that changes its address then gets its free tries again, as with IPv4; the limit of 10 checks a minute for unknown addresses holds it back.

### 12.20 (minor, found while building piece 1)

**Problem:** The helper can end between chpasswd and its record. The report would then say "changed on the board", and the server would show its own password as not sent.

**Change:** Before chpasswd the helper notes the request and the fingerprint of its hash. If that hash is stored at the next look, the report names the server and the request. A hash that is stored already counts as done with any n. The helper's unit has KillMode=mixed, so that stopping it lets a running change finish.

### 12.21 (facts from piece 1)

- `useradd --system` leaves out an expiry date without a word: `usermod --expiredate` always follows (`account.sh`).
- `su` refuses an expired account also when root calls it. Programs that switch to one of the accounts (2.4, 12.8) use `setpriv` or systemd's `User=`.
- Waits count per source and account: a login with one account's password must not clear the guesses at the other. The limits of a minute are common.
- With `UsePAM no` sshd refuses the expired account itself (12.11, tested with password, key and tunnels).
- The helper takes `record` and `n` for a change by the server; both are required (12.18, over 3.3 and 7.2). `ifN` of the server's request is its `n`.

### 12.22 (major)

**Problem:** Linux has one tailscaled per machine by default, and every local user can read its state. If the management server used the board's own, the server's identity on the tailnet and the board's would be one, and `segapduser` could look into it.

**Change:** The management server gets a Tailscale instance of its own, run as `segapmanaguser`: its own state folder (0700), its own socket and its own address, which is the server's identity when it moves to the board. It is apart from the board's own Tailscale and from SegAP's one node per network. Part of piece 7. To prove on the board: userspace networking, which needs no rights, together with `serve` and Funnel; the memory it takes; `segapduser` reaches neither its socket nor its state.

### 12.23 (facts from joining pieces 1 and 5)

- The agent asks the helper through `linux/users` (`mgmt.LinuxUserHost`). segapd's host is wrapped in `cmd/segapd-pi` (`cli.App.Host`); the router's program contains none of it.
- Nothing is kept between two reports. The helper reads the password files and its record each time and writes only after a change. On the MangoPi that is 4.4 ms and 3.3 ms of processor time, at one report every 2 s less than 0.2 % of one core.
- A report waits at most 5 s for the helper, then it says `helper`. A change waits as long as the server's request does. If the helper finishes it later, the next report names the request.
- What the server was told counts per connection, and only by `hello` and the event. An answer can go to a connection that was lost during the change; the event then tells the new one.
- Another program can hold the lock of the password files (`vipw`, an installation). `chpasswd` gives up after 15 s with a ready hash; with a plain password PAM waits longer and the helper ends it after 30 s. Both are `busy` in the helper and `unavailable` for the server, which keeps the request and asks again every minute. The web page gets 423 with "Try again in a moment"; the setup code loses neither a try nor time by it. Until then the helper answers nothing else, so other requests to the page get 423, too, after 5 s.
- The state is asked for every 2 s, so the helper logs a failure of it (a card that is full or read-only) once, and again only when the reason changes or after it worked in between.
- The helper can't run without `segapduser`, so a board without the account also reports `helper`. Without `segapmanaguser` that account is `missing`.
- An account that is open elsewhere gets no password (`closed` in the helper). The server only shows that the board refused it; the command that closes the account is in segapd's log.
- Measured on the MangoPi (Debian 13.8, Node 22), median of 5: one hash by the server's code 117 ms with 5,000 rounds and 494 ms with 25,000; one check by `unix_chkpwd` 34 ms and 104 ms; a login through the helper about 0.1 s with both; storing a hash 70 ms.

### 12.24 (facts from piece 7)

Proved in containers with Debian 13 (amd64), a real systemd and the real PostgreSQL 17.12, TimescaleDB 2.32.3, PostGIS 3.5.2 and Node 22. The package is `server/deb`; its tests and what each shows are in `server/deb/test/README.md`.

- **Rights:** the server, its Tailscale and the helper run as `segapmanaguser` with empty capability sets and `NoNewPrivileges`. `systemd-analyze security`: 1.5, 1.5 and 0.8. `segapduser` and `nobody` can read neither the key, the console code, the Tailscale state nor the sockets, and can't get into the database in any role.
- **The server's own Tailscale:** tailscaled gives every local user its socket (mode 0666), so the folder around it is what protects it (0700). It lets its own user change settings as it lets root, so the helper needs no root. Shown with a login, too, at a control server of our own (headscale), which has no HTTPS names: so not the page's certificate, the published port 443 or the Funnel. Memory right after the start, on the PC: server 76 MB, Tailscale 43 MB, helper 34 MB.
- **Userspace networking passes every connection to this machine's Tailscale address on to the same port of 127.0.0.1.** Tried with two machines in a Tailscale network of our own: programs on 127.0.0.1, port 8080 and port 9000, answered the other machine, past the page's port 443. There a device could name any address as its own (the server believes `X-Forwarded-For` from loopback), in the audit log and for the limit of logins. So the server now listens on 127.0.0.77 (8080, 8081, 8082), which only the serve configuration names, and the unit of tailscaled has `IPAddressDeny=127.0.0.1 ::1`: then port 9000 is out of reach, too. The first holds on every kernel, the second needs `CONFIG_CGROUP_BPF` (not looked at on the MangoPi). Programs of the board itself still reach the server and could do the same.
- **Nobody else as the page:** while the server was off, any user of the board could listen on 127.0.0.77:8080, and the server's Tailscale published that as the page. Its unit now waits until a listener of `segapmanaguser` is there (`own-page` looks in /proc/net/tcp), and stops before the server does. Not closed: the 5 seconds after a crash of the server, in which its Tailscale runs on.
- A board whose DNS server is on 127.0.0.1: the server's Tailscale logs in all the same (by its own way to the control server), but it would hardly get a certificate (not tried). `setup` and `import` say what to do.
- **A dump is a program.** Restored as PostgreSQL's superuser, as in the rehearsal, a backup changed by a broken-in server could run commands as the user `postgres` and read other clusters. The superuser now only makes the empty database; the dump runs as `segap`, which may fill TimescaleDB's own tables for that time. A rule on its table of jobs refuses jobs in another role's name. Both attacks were tried and fail. So was a third, which had worked: after the loading the superuser's own statement looked into the schema `public`, where an operator of the dump fitted better than PostgreSQL's (`oid = regclass`). The superuser's `search_path` is now `pg_catalog` alone. And a fourth: a function of the dump, in an extension it had made itself, in the place of `timescaledb_post_restore()`. The superuser calls no function in the loaded database any more; it ends the restoring from outside (`alter database ... reset timescaledb.restoring`).
- **root writes nothing in PostgreSQL's folder:** `db-setup` followed a link that the user `postgres` had put into /etc/postgresql/17/segap, and made a file of that user in any folder of root. Now `postgres` writes its own files.
- **Two names, one change:** the restored database and the present one swap names in one transaction. Cut off at any moment, the server starts with one complete database, and `segap-mgmt status` says that the other is still there.
- **An import is more than its data:** settings, keys, the fence and the Tailscale login change, too. So it has a note (/etc/segap-mgmt/importing) of what was there before. Cut off while the new data is tried, `restore --back` takes all of it back; later only the same import once more brings the rest.
- **An upgrade starts nothing without its backup:** prerm makes a note (/var/lib/segap-mgmt/upgrading), the server's unit doesn't start as long as it is there, and a backup removes it. It is in the first version, as the old package's prerm is the one that runs at an upgrade.
- **Keys at the move:** the old server's keys are written first with the board's own behind them, so there is no moment with data whose key is missing.
- **The whole move on one PC** (`server/deb/test/move.sh`): the real `docker-compose.yml` under another project name with three simulated devices, `export.sh`, the import in a container with systemd, and back. With `--final` the board was the same machine with the same Tailscale address, without a login, and the devices came back with their old tokens. 41 tables had equal rows and all 8 stored secrets could be read. The PC's database has PostGIS 3.7.0, the board's 3.5.2.
- **Never both at once:** with the old Tailscale started again by mistake the import refused, and after the way back the board's tailscaled stayed off. Both need the board's own Tailscale in the same network. `tailscale ping` calls an answer over a relay a failure unless it is told `--until-direct=false`.
- **The fence holds:** a process in the server's control group could not reach the control server that the board itself reached.
- **The fence of a rehearsal:** systemd starts a service with `IPAddressDeny=` also where the kernel can't do it, without the fence. So the import tries it first. A refused TCP connection just waits; a UDP packet gets EPERM at once.
- **Debian's unit for a cluster** has no `Restart=`, and waits for ever for a PostgreSQL that was killed while it started. Both are changed for the server's cluster only. The server only `Wants=` its database: with `Requires=` one failed start of it left the server off for good.
- **kill -9 of the server and its database** while four clients write, three times: back after 8 and 9 s by itself, and all 1152 confirmed writes were there. This isn't a power cut: the kernel lived on and wrote what it had. That test needs the board.
- **Removing:** `purge` keeps the backups and puts the key they need beside them (root only), as without it their passwords are lost.
- **A dump says which TimescaleDB made it:** not in `pg_restore -l`, but in TimescaleDB's own table `_timescaledb_catalog.metadata` (`timescaledb_version`), which is in every dump since at least 2.21.4, so older backups have it, too. `restore` makes the new database with that version. TimescaleDB's package 2.32.3 contains 37 versions, back to 2.21.4. The two commands that `restore` names for a missing version, a newer package and an older one, were tried with the real packages 2.31.2 and 2.32.3, and the newer version can be used without a restart of the database. The test of whole restores between the two is `90-new-card.sh`.
- **A key can be tried on a dump before it is loaded:** each stored password begins with 8 hex digits of its key's SHA-256. `restore` asks for what is missing and adds the keys that fit to `MGMT_SECRET_KEYS_OLD`, after every password of the loaded copy was really read with them and before the databases change over. The board's own key stays the first.
- **The name of the server's machine** is in its Tailscale's settings (`Hostname`). `setup` without `--name` takes it from there, or else from the page's address. Looked at with a login at a control server of our own: the name is still there after the login has expired, also after a restart. After `tailscale logout` it is gone, and a name set before the first login is lost at a restart.

## 13. Pieces

### 1. Accounts, password helper and command line

- Files: New: openwrt/segapd/internal/linux/roothelper/** (socket, peer check, password state/check/set, wrong-password delays, the record), openwrt/package/linux/root/** (segap-root.service, creation of the locked and expired accounts). Changed: openwrt/segapd/cmd/segapd-pi/main.go (passwd, root-helper; webui passwd removed). USB port paths moved to /etc/segap-root and /run/segap-root.
- Collisions: The path move belongs to the session working in mh-pi-usbport (linux/usbport/usbport.go constants, package/linux/usbport units); it is uncommitted there now, so ask that session to do it. cmd/segapd-pi and package/linux belong to package H (.deb), not started.
- Done when: On a Debian 13 virtual machine: right and wrong passwords are told apart; SSH by password, key and tunnel, login and su are refused; the delays grow and never lock for good; a change with plain passwd is noticed; no password or hash is in any log or process list; a link planted by segapduser cannot make root write elsewhere.

### 2. Gate: one allow-list with masking

- Files: New: openwrt/segapd/internal/linux/gate/** (allowed methods, unknown-argument check, masking and restoring of passwords, keep by id). Changed: openwrt/segapd/internal/linux/api/api.go (one entry that leads to the gate, and keep).
- Collisions: linux/api/api.go is changed in both mh-pi-usbport (uncommitted) and mh-pi-facts (committed): start after both are merged. Package E (web server) must use this gate instead of a list of its own; E is not started, so tell its owner first.
- Done when: Tests show: a method that is not listed and an extra argument are refused, no Wi-Fi or board password leaves except by secret_get, a masked password is put back by network id, and an apply can be kept by its id without the token.

### 3. Login over the USB console

- Files: openwrt/segapd/internal/linux/usbport/console.go and run_linux.go; new session.go, segap.go and recorded example conversations in openwrt/segapd/internal/linux/usbport/testdata/segap/
- Collisions: The whole usbport package is new and uncommitted in mh-pi-usbport: start after it is committed, or let that session do this piece. The host-side readers in mh-usb-linux-board (linuxboard.go, linuxboard.lua) are not changed, but their tests must still pass.
- Done when: The old commands give the same bytes as before. On the MangoPi from the PC: login, wrong password with countdown, 5 minutes idle, takeover by a second login, a 100 KB answer, a stopped reader and a cable moved to another host all end as designed. The normal login prompt still works.

### 4. Android, first version

- Files: New: app/src/main/java/com/oshri/multihotspot/board/{ConsoleLink,BoardSession,BoardSecrets}.kt and ui/{BoardScreen,BoardLoginDialog}.kt with tests. Small changes: ui/UsbSection.kt, HotspotController.kt, res/xml (device filter).
- Collisions: MultiHotspot has uncommitted edits by others in mh_engine.sh, Engine.kt, EngineUi.kt, HotspotCore.kt, ShizukuSupport.kt and build.gradle.kts: use a worktree of its own and do not touch these. It builds on the Android piece of the USB port design (recognising 1d6b:0104 with maker SegAP); no app code for that exists yet. App changes wait for the car test, so choose the base branch together with that work.
- Done when: First a short trial: the USB network stays up while the app holds the console, on the S10 and on a phone without root. Then on a phone: login, status, start/stop, a network on and off, a new Wi-Fi password with Keep and with automatic return. HaLowRouter boards behave as before. The password is in no log and is remembered only when ticked.

### 5. Passwords from the management server

- Files: server/api/migrations/021_linux_users.sql; new server/api/src/services/linuxusers.ts, routes/linuxusers.ts and shacrypt.ts with its worker; server/shared/src/{protocol,api}.ts; server/api/src/agents/{enroll,routes}.ts and routes/admin.ts; server/web pages EnrollmentPage, DevicesPage, RouterOverview and a new card; server/web/src/demo; server/tools/agent-sim; PROTOCOL.md, API.md, DESIGN.md. Agent: openwrt/segapd/internal/mgmt/{agent,ops,protocol}.go.
- Collisions: Package G (server side of the Raspberry Pi) will edit the same shared, enrollment and demo files; it has not begun, so give both to one owner or merge this first. No worktree has a migration 021 today; whoever merges second renumbers. mgmt/agent.go is also the routers' code: only additions, and router tests unchanged. Use a branch from master.
- Done when: Server tests cover: offline then delivered, cancelled, expired, changed locally meanwhile, lost answer, old agent, router and phone unaffected, admins only, and no password or hash in audit, log, error or answer except the generated one shown once. The hash matches the published test vectors and is accepted on Debian. The migration ran on a copy of the live database. `openwrt/test/linux/users/server.mjs` shows the way from the server to Debian's own check with the real programs.

### 6. segapd without root

- Files: New: openwrt/segapd/internal/linux/priv/** (second system.System), more actions in linux/roothelper, units for segap, hostapd, dnsmasq, Tailscale nodes and upgrade under openwrt/package/linux/**. Changed: linux/platform (socket path), apply/engine.go (bridge port settings), render/ts.go and ts/manager.go (node start).
- Collisions: Touches packages being written now: linux/host (mh-pi-host), linux/wifi (mh-pi-wifi), linux/facts (mh-pi-facts), linux/compile (mh-pi-compile). Start after they are merged and linux/backend works as root. apply/engine.go, render and ts are shared with the routers: the routers' golden files must not change; mh-usb-linux-board edits internal/apply and internal/render too.
- Done when: In the Debian 13 virtual machine and on the MangoPi all networks, the guard, USB port, Tailscale, stop, upgrade and removal work with User=segapduser and only the three network rights. That includes the egress rule in nftables' `table netdev` for each access point and VLAN port. The monitor interface of the check for deaf adapters is among the names NetworkManager leaves alone. Tests show that segapduser cannot get any other command, file or unit out of the helper.

### 7. Management server as segapmanaguser

- Files: server/deb/ (package, units, `segap-mgmt`, `ctl`, installer, tests), server/api/src/tools/mgmtctl.ts, server/tools/move/export.sh. Still to change: linux/usbport console verbs for this account, which call `/usr/lib/segap-mgmt/ctl <verb>`.
- Collisions: the console verbs depend on 3. The test installation on the MangoPi (/opt/segap-mgmt, cluster 17/segap) must be deleted first; the package refuses to install beside it and prints the commands.
- State: built and tested in containers together with the move from Docker and the way back, see 12.24; the ARM package's program ran under emulation. Not done: anything on the board, the page with its certificate, the Funnel.
- Done when: On the MangoPi the server runs as segapmanaguser with no rights; over the console: status, start, stop, restart, start at boot, first admin, admin password reset and a backup that was restored once in a test. The Docker installation still works, and mgmtctl works in it as well. The server's own Tailscale instance is proven as 12.22 says, with a login, `serve` and Funnel. A real power cut under load loses nothing confirmed.

### 8. Android second version and documentation

- Files: App: GroupEditScreen, FixedIpsTab and ProfileSection with a target to save to, password change, server screen. Wiki pages for the accounts, the console and recovery; sections 5.6, 8.7 and 9.2-9.3 of PI-DESIGN.md; sections 5 and 10 of PI-USB-PORT-DESIGN.md.
- Collisions: The editors are the phone's own screens: coordinate with the car-hotspot branches. PI-DESIGN.md belongs to the Raspberry Pi session and PI-USB-PORT-DESIGN.md to the USB port session.
- Done when: A network of a board can be edited in the app with the same screen as on the phone, and unknown fields survive. The phone's own editing is unchanged. The documentation names the exact commands, pages and buttons for a lost password.


## 14. segapd without root: what needs what (from the code, 1 January 2027)

It takes precedence over 2.3, 2.5 and the parts of 12 that it names.

- **Rights:** NET_ADMIN, NET_RAW and NET_BIND_SERVICE are enough. **VM** in the last column: tried as `segapduser` with these
  three in the virtual machine, by `test/linux/vm/tests/15-rights.sh`; each "helper" row was tried there as well, and is refused
  without it.
- **File:** a file's or folder's owner makes it work.
- **Helper:** an action of the root helper (14.2).

### 14.1 Everything segapd does that a normal user can't

| What segapd does | Where | Covered by | Proof |
|---|---|---|---|
| Bridges, addresses, routes, ip rules, neighbours, VLAN ports (`ip`) | `apply/engine`, `linux/backend`, `linux/host`, `usb` | Rights | VM |
| `/proc/sys/net/*`: forwarding, redirects, rp_filter, arp_ignore, IPv6 off | `apply`, `host/sysctl`, `wifi/iface`, `usb` | Rights: the kernel lets NET_ADMIN write there although the files are root's | VM |
| `/sys/class/net/<port>/brport/hairpin_mode`, `isolated` | `apply.PlugPort` | Rights, but with `ip link set ... type bridge_slave` (`linux/priv`): the files are root's | VM |
| nftables: `inet segap`, `inet sgfw`, `netdev sgap` (egress of each port), the sets, `nft monitor` | `apply/engine`, `linux/backend`, `wifi/egress` | Rights | VM |
| Ending connections (`conntrack -D`) | `apply`, `linux/backend` | Rights | VM |
| `iptables-nft -S`, `-restore` beside ufw and Docker | `host/coexist` | Rights | VM |
| `iptables-legacy` | `host/coexist` | Rights and a file: `/run/xtables.lock` readable for the group `segapduser` (`tmpfiles.d/segap.conf`) | VM |
| `/proc/net/ip_tables_names`: is iptables-legacy in use? | `host/coexist` | Helper `closed` | VM |
| Country, access point interfaces, transmit power, power saving, scans (`iw`) | `host/country`, `wifi/iface`, `wifi/power` | Rights | VM |
| hostapd's control sockets, its password, VLAN and block lists, leases, state | `wifi/ctrl`, `linux/backend` | File: `/run/segap` is segapduser's; hostapd and dnsmasq run as the same user | 10, 31 |
| Watching a new access point (packet sockets on its ports) | `wifi/tap` | Rights | VM |
| Starting, stopping, killing hostapd and dnsmasq (`systemctl`) | `wifi/unit`, `backend/dnsmasq` | Helper `unit` | VM |
| Why a unit ended (`journalctl`) | `wifi/unit`, `backend/dnsmasq` | Helper `messages`. Not the group `systemd-journal`: 14.6 | VM |
| A radio is given to SegAP or back: NetworkManager's file, networkd's file, `nmcli reload`, rfkill | `host.HoldRadio`, `ReleaseHeld` | Helper `radio`, `release` | VM |
| HaLow boards the same: udev rule, networkd's files, `udevadm` | `host.HoldBoards` | Helper `boards` | unit tests; no board in the VM |
| NetworkManager is told to leave `segap-2g` or `segap-5g` alone | `wifi/ap` | Helper `unmanage` | VM |
| systemd-networkd: `03-segap*`, `05-segap-halow.network`, `networkd.conf.d`, reload, one restart | `host.SystemdOn`, `SystemdOff` | Helper `networkd_on`, `networkd_off` | 12 |
| Reading netplan's files for networkd (mode 0640) | `facts.NetFiles` | Helper `closed`: only which interfaces they are for | unit tests |
| sshd's ports, sysctl files and NetworkManager's pid files where root closed them | `backend.sshPorts`, `host/sysctl` | Helper `closed` | VM (sshd) |
| Who has a port, who is logged in by SSH (`ss -p`) | `host/routes`, `host/coexist`, `backend/dnsmasq` | Helper `sockets`; without it the sockets come without names | VM |
| The driver of a deaf USB adapter, off and on (`/sys/bus/usb/drivers/*/unbind`, `bind`) | `wifi/cure` | Helper `adapter` | unit tests, and on a real Pi (14.10); the VM's radios aren't on USB |
| A HaLow board's serial console (`/dev/ttyACM*`, group `dialout`) | `usb/tty` | Helper `tty`: that console gets segapduser as its owner until it is plugged in again | unit tests |
| HaLow boards: DHCP client (`udhcpc`), pings, addresses | `usb` | Rights | 15 for the sockets; no board in the VM |
| Resetting the port of a hub that a HaLow board is on (`/dev/bus/usb`), a shorter USB timeout (`/sys/module/usbcore`) | `usb/hubport` | **Gone on Linux.** 2.3 says why | – |
| The USB port: set, keep, go back | `linux/usbport` | Helper `usbport_set`, `usbport_keep`, `usbport_revert`. Reading its state needs nothing | unit tests; no port in the VM |
| The web page on port 443 or 8443, on single interfaces | `web` | Rights | VM |
| Passwords of the accounts | `web`, `linux/users` | Helper `password_*` | piece 1 |
| Settings, log, web page's key, sessions, management login, firmware images | `apply`, `keptlog`, `web`, `mgmt` | File: `/etc/segap`, `/var/lib/segap` | 70, 73 |
| Upgrades: download, check, plan, `segap-upgrade.service` | `linux/debup` | Helper `upgrade`, `upgrade_status` | 70 |
| Watchdog, lower priority for Tailscale | `cmd/segapd-pi`, `system` | `NotifyAccess=`, `LimitNICE=+0` | VM, 60 |
| A Tailscale node: network namespace, link, its rules, its own view of the files | `ts/manager`, `render/ts`, `linux/priv/netns`, `ts-node` | Rights, and a user namespace of its own (14.8) | 15, 16, 17; on a real Pi up to the login link (14.10) |
| The board's own Tailscale node for the management server | `ts/router` | Rights (14.8) | 17 |
| Heat protection, repaired drivers, the USB port's own units | units of their own | Root, not segapd's. They read nothing of segapduser's | – |

Modules are loaded by the kernel itself when `nft`, `ip` or `iptables` need them; segapd calls `modprobe` nowhere. No mounts
and no device nodes, but those a node makes in its own namespace (14.8).

### 14.2 The helper's actions

`linux/roothelper/device.go`; the names are in `linux/platform/root.go`.

| Action | Takes | Checked | Most |
|---|---|---|---|
| `unit` | `ap-2g`, `ap-5g`, `dhcp`, `dns`, `segapd`; start, stop, restart, kill, reset | A fixed table; `segapd` can only be started | 60 a minute |
| `unmanage` | `segap-2g` or `segap-5g` | Only these two | 60 a minute |
| `radio` | A permanent MAC, hold or not | Form; to hold it, this device must have such a Wi-Fi radio | 60 a minute |
| `boards` | Serial numbers, 16 at most | Form | 30 a minute |
| `release`, `networkd_on`, `networkd_off` | Nothing | – | 30 a minute, 30 in 10 minutes |
| `adapter` | A USB interface, its driver, unbind or bind | Form; it must have a Wi-Fi radio that is given to SegAP, and this driver. Bind: only the driver the helper took off it | 6 unbinds in 30 minutes for each |
| `tty` | `ttyACM<n>` | It must be a HaLow board's (303a) in sysfs | 30 a minute |
| `sockets` | tcp, dhcp, dns | Three fixed `ss` lines | 120 a minute |
| `messages` | A run's number (systemd's InvocationID), how many lines | Form; only what hostapd's and dnsmasq's units wrote in that run | 120 a minute |
| `closed` | Nothing | Gives single lines of a fixed list of files: sshd's ports, networkd's `[Match]`, `ip_forward`, iptables' table names | 120 a minute |
| `usbport_set`, `_keep`, `_revert` | The port's settings | `usbport.Config.Check`, unknown keys refused | 30 in 10 minutes |
| `upgrade` | A version | Form, newer than this one, from SegAP's own releases; package, sum and architecture as before | 10 an hour |

- **Who:** root and `segapduser`, by the kernel's peer uid. Eight requests at once for each.
- **Log:** the service's journal has a line for every change with its outcome. A failure that stays the same is logged once in ten
  minutes.
- **How segapd asks:** `linux/priv` is a second `system.System`. It turns the single commands of the table into requests, and
  what `linux/host` does in many steps is asked for as a whole. Both go through the System as the program `segap-root`, so they
  are in segapd's log and count as a sign of life for the watchdog. A helper that is just starting again is waited for, 10 s at
  most. For a unit, `unmanage`, `tty` and what is only read, a helper that hangs is given up after 20 s (`priv.soonLimit`), for the rest
  after 5 minutes. Meanwhile the firewall has a watch of its own (14.7, 3).
- The driver action differs from 2.3: segapd doesn't reload a module any more but takes the driver off one USB interface. That touches
  no other adapter, so it isn't refused when another one has the same driver. Six instead of three times: segapd itself does it five
  times at most in that time.

### 14.3 Folders

| Place | Owner | Mode |
|---|---|---|
| `/etc/segap`, `/var/lib/segap`, `/run/segap` | `segapduser` | 0700 |
| `/etc/segap-root` (the USB port's settings), `/run/segap-root` (the helper's socket, the USB port's state, what networkd was told) | root | 0755 |
| `/var/lib/segap-root` (the accounts' record, upgrades), `/var/cache/segap-root` | root | 0700 |

- **Root reads in segapduser's folders in two ways only.** The USB port reads `config.json`, `pending.json` and `webui.json` with
  `platform.ReadPlain`: no link, no pipe, 1 MB at most (this replaces `networks.json` of 12.9). `run.sh` takes checksums of three
  settings files as the folder's owner, with a time limit, and nothing but "the same or not" comes out.
- **A settings file that somebody writes with sudo** would be closed to segapd if only root may read it. Before each start
  `folders.sh adopt` gives plain files right in `/etc/segap` to `segapduser`. A file with a second name (a hard link) is left alone, and
  no link is followed, so `segapduser` can't get another file of root's that way.
- **`sudo segapd ...` changes to `segapduser` by itself** (`priv.Become`, with `setpriv`): `stop`, `ctl`, `webui`, `unit-teardown`. It
  gets the same three rights and no terminal. Root's own stay `passwd`, `usbport` and `root-helper`.
- `segap-teardown.service` stays a root unit, for `ap-off`; the segapd in it changes its user as above (12.6 asked for `User=`).

### 14.4 From a version that ran as root, and back

`/usr/lib/segap/folders.sh` does both, run by the package's scripts while segapd is stopped.

- **`postinst`: `to-user`.** Only if a folder isn't segapduser's yet: first every program of segapduser's is ended and the folder is
  closed (root, 0700), then everything in it changes its owner without following a link, also not in the middle of a path, and the
  folder itself comes last. Broken off, it begins again. The USB port's files are copied to root's folders while the old ones are
  still root's, and the running port goes on with them.
- **`prerm`, upgrade and removal: `to-root`.** Every version hands the folders back, whatever comes next: an older one finds
  its files where they were. The next version of this kind takes them over again. So nothing depends on comparing versions.
- **What an older version, which runs as root, would do with segapduser's files:** write through its links, go by its state file
  (which names files to write and delete), and start its programs. So `to-root` also deletes links, pipes and sockets, everything in
  `/run/segap` but the leases, and each program that wasn't there when root handed the folders over (`/var/lib/segap-root/programs`).
  A Tailscale that segapduser downloaded stays if root knows it: `/usr/lib/segap/tailscale/SHA256SUMS` has the checksums of the programs in
  the pinned packages (14.8). Of the Tailscale logins only the login itself stays (14.9). The web page's logins wait in root's folder for a version
  that runs as segapduser.

### 14.5 Left for part 2

1. **Tailscale.** Done: 14.8.
2. **hostapd, dnsmasq and the board's own Tailscale node apart from segapd** (12.3; the networks' nodes are, 14.8). They run as `segapduser` now, so a hole in dnsmasq is no way to root
   any more, but it reaches segapd's socket, its settings and the root helper. Each needs its own view of `/run/segap`
   (`TemporaryFileSystem=`, `BindPaths=`), `PrivatePIDs=` where systemd has it, and segapd `PR_SET_DUMPABLE` 0.
3. **A tighter `segap.service`.** As the namespaces will be the helper's, `ProtectSystem=`, `ProtectHome=` and the others that were left out
   can be tried.
4. **Real boards:** what 14.7 still lists.

### 14.6 The attack review of 1 January 2027

By somebody who didn't write it, from the place of a segapd that was taken over. Each was corrected, with a test that fails without it.

| Found | What it gave | Now | Test |
|---|---|---|---|
| `folders.sh` changed owners by path while programs of segapduser's still ran. With a folder of its own open, one could swap a part of the path for a link | Any file of the system, such as `/etc/shadow`: root | Their programs are ended first, and `chown` runs in the folder that `find` is in (`-execdir`) | `test/linux/package/folders.sh` |
| `segap.service` has `KillMode=process`, so programs of segapduser's outlived an upgrade. They could also end the new segapd, and the old version came back | Staying, and no way out by an upgrade | As above | `package.sh` |
| `postinst` made `/run/segap/hostapd` as root when systemd-tmpfiles had failed, which a link there brings about | The owner of any folder | It is made as segapduser | `folders.sh` |
| Links, a state file and programs left for an older version, which runs as root | Root after going back | 14.4 | `folders.sh` |
| A move that broke off took the USB port's settings from segapduser's folder at the next one, or lost them | The port's settings | A mark in root's folder | `folders.sh` |
| The group `systemd-journal` reads every program's messages. The management server writes the code for its local console there, `sudo` its command lines | A way to the management server | The helper's action `messages` | `systemd.sh`, 15 |
| `run.sh` opened the settings as root, also through a link | Root opens any device or file (nothing of it comes out) | As the folder's owner | `folders.sh` |
| `sudo segapd ...` took root's environment along, which everybody with the same user can read | A secret that is in it | Five variables | unit test |
| A helper that hangs was waited for 5 minutes, also when an access point had to go because its firewall was gone and couldn't be loaded again | Up to 10 minutes on the air without rules | The interface goes down first, with segapd's own rights; 20 s for units | `TestSilentBeforeTheStop`, `TestAHelperThatHangs` |
| What ends segapduser's programs ran as segapduser itself. Another of its programs could stop it (`SIGSTOP`), and had its terminal, which is that of whoever upgrades | An upgrade that never ends, and the attacker stays | First the units' groups as a whole (`cgroup.kill`), then each program by its number as root; the rest with a limit of two seconds and without a terminal | `folders.sh`, `systemd.sh` |
| A file with a second name outside the folders stays writable there, also after it has become root's | The Tailscale that an older version starts as root | Made anew before it becomes root's; over 1 MB it is deleted | `folders.sh` |
| `segap-teardown.service` waited for segapd's own end longer than systemd waits for it, when the helper hangs | `ap-off` never ran | 150 s, then `ap-off` | `package.sh` |
| The console's terminal on the USB port could be opened by the group `dialout` until the console ran (12.2) | For other users of the board: what is typed there | Root only | `package.sh` |

The last three but one were found in a second look at the corrections, on the same day.

**What the three rights still permit,** and no change here can prevent: everything in the board's network. Who has taken over segapd reads
and changes all traffic that passes the board, its own included, can switch off the firewall, redirect names and connections, and join the
networks. With NET_RAW that includes 127.0.0.1: what Tailscale passes on to a **management server on the same board** is plain http, with
the administrators' passwords and sessions in it. The server should get that over a Unix socket, or not share a board with segapd. It can
also have the board upgrade to a newer release of SegAP's, change the role of the USB port, set the two accounts' passwords as the management server
may (`segapd passwd --server off` forbids it), and it stays segapduser over a restart by what it writes into the settings. The kernel's
own code for nftables and network interfaces is open to it, where holes that give root were found before; a board that is kept up to date has
fewer of them.

### 14.7 Before this can be released

**Shown by GitHub's tests** for every push (`ci.sh`): the Go tests, the attacks on the folders (`folders.sh`), the package installed,
upgraded and removed (`package.sh`, `installer.sh`, `upgrade.sh quick`), and the units under a real systemd (`systemd.sh`). The virtual
machine runs there for a push whose last commit names its tests.

**Shown in the virtual machine after the corrections of 14.6:** 10, 11, 12, 13, 15, 16, 20, 30, 31, 50, 51, 60, 61, 63, 64, 70 and 73
(1 January 2027; 10, 13, 15, 20, 50, 51, 63 and 70 on the last state of the program, the others one small change before). 16 and 64 are new: a network with an exit node, and a helper that hangs while the firewall is gone (both access points off the air after one second).

**With Tailscale and the watch of the firewall** (14.8 and 3 below), on GitHub, 2 January 2027: 10, 15, 16, 17, 30, 31, 50, 60, 61, 64, 70 and 73. 17 is new.

**The rest, on GitHub, 2 January 2027** (14.9): 14, 32, 40, 41, 42, 43, 62, 71, 80, 81 and 82 (80 to 82 with the web page in the package), and
`upgrade.sh` in full, with the power cut at every step (`[upgrade power kill bad any]` in the commit's message). 82 had found a fault of
14.4: emptying `/run/segap` logged everybody out of the web page, which then never said that the upgrade was done.

The run on GitHub found one more fault of the corrections: without the group `systemd-journal`, segapd took a journal that is only in memory for
one on the card (when an old one was there as well), and no longer kept its log over a restart (`keptlog`, test 70).

**Shown on a real Pi** (14.10): an upgrade from 0.9.4-1 with its settings and a node's machine key, back, and up again; the repaired driver of the RTL8812CU
through stops, a restart and a reload by the helper, without a WARNING, BUG or Oops of the kernel's; a node up to its login link. Then, with the corrected `takeSocket`, a node's Tailscale paused for 12 and
for 40 seconds, tailscaled and segapd killed five times each, and the upgrade once more.

**Still open on real boards:** everything else with "unit tests" in 14.1; a HaLow board on the USB port; the board's own USB port through an upgrade
that is done over it; a node's real login and its exit node; the board's own node.

**GitHub's run for the program that was tried on the Pi** (commit bc897e3) is green: 10, 14, 16, 17, 20, 30, 73 and 82, and `upgrade.sh` in full.

**Before the release:** a green run on GitHub for the commit that is released, with `73-from-root` in it. The tag has to be on a commit of `master`, so that is a commit after the merge.
(The run of commit 823054f had asked for the test as "73", which is no test's name.)

**To decide or to do:**

1. Done: Tailscale (14.8). A real login on a real board is still to be tried: no test has had one.
2. Done: the management server's page says "not in use: no internet" where that is so (14.8).
3. Done: an action of the helper other than a unit's is waited for up to 5 minutes (NetworkManager hangs). When the periodic work
   has been away for 3 seconds, a watch of its own looks every second, and asks nobody: it loads the tables again from their files, or switches
   the access points off (`backend/vigil.go`, `TestTheFirewallWhileSomethingHangs`; 64 in the machine). That also holds for everything else that
   can keep segapd waiting.
4. hostapd, dnsmasq, the board's own Tailscale node and segapd are one user (14.5, 2).

### 14.8 Tailscale without root (2 January 2027)

It takes precedence over 12.4 and the rows about Tailscale in 2.1 and 2.3.

**What took root until 0.9.4-1** (`ts/manager.go`, `ts/router.go`, `render/ts.go`):

| Step | Why root | Now |
|---|---|---|
| `ip netns add`, `del`, `exec`, `ip -n` | A mount in `/run/netns`, and SYS_ADMIN to go in | A user namespace, which every user may make |
| The link `sg<N>`, its address, the exit table, rules | – | NET_ADMIN, as before |
| Address, route, rules, nft and `ip_forward` inside | SYS_ADMIN to go in | In the node's user namespace segapduser is root |
| A private `/etc` over the real one | A mount | The same, in `ts-node` |
| tailscaled: TUN device, its routes and packet marks | NET_ADMIN, NET_RAW | These two, in its user namespace |
| Login folder, socket, download, checksum, `tailscale up`, `set`, `logout` | – | segapduser's own folders |
| The board's own node: `tailscale0`, table 52, rules 898, 899, 5210 to 5270 on the board | NET_ADMIN, NET_RAW | segapd's own rights; it is started as before |

**The way chosen.** Root does nothing for it, and the helper has no new action.

- **The namespace** (`linux/priv/netns.go`). `unshare --user --map-root-user --net sleep infinity`, as segapduser, makes a user namespace and in it a
  network namespace; the process that sleeps holds both, and its number and start time are in `/run/segap/netns/<name>`. `nsenter --user --net` goes
  in. The link's far end is put in from outside, where NET_ADMIN on the board counts for it as well. `ts` still gives a router's commands
  ("ip netns ..."), and `priv` translates them; so nothing of it is in the routers' program.
- **Tailscale itself** (`/usr/lib/segap/ts-node`) talks to strangers, so it gets less than segapd. Mounts, processes and IPC of its own: it sees
  `/usr`, the certificates, its login folder, a folder with its socket, six devices, its own processes and a `/sys` with its own network (Tailscale
  1.106 doesn't start without). It doesn't see `/etc/segap`, the
  sockets of segapd, the helper and D-Bus, or any other process. It has NET_ADMIN and NET_RAW, which count only in its user namespace; the kernel
  asks for a right over the board's network in the board's own. It can make no further user namespace.
- **What segapd reads from it** is taken as foreign: the files with its slot and its name are read-only for it, segapd follows no link and waits on
  no pipe in the login folder, its socket gets a second name out of its reach (14.9), and its log, the login key and the answers of `tailscale up` are in a folder it doesn't see.
- **The board's own node** has to change the board's network, so it can't have a user namespace. It runs with segapd's three rights, as dnsmasq does
  (14.7, 4).
- **Nobody runs as root what segapduser can change.** Neither program of Tailscale's ever runs as root, so it doesn't matter to root which they are. Only
  an older SegAP, after a way back, runs them as root: for that `folders.sh` keeps those whose checksum it knows, and deletes the rest.

**Exit node out of reach: the normal internet.** As root, on routers and on phones a network with an exit node uses the normal internet while that can't be
used (before the login, offline, Tailscale starting), and its open connections through it are ended (P3-SPEC). That is how it is again; the page and the
management server say so. A segapd that starts again while the exit node is in use keeps it in use (14.9). It isn't a guarantee that nothing ever goes out by the normal way, and never was. Only where Tailscale can't run at all does such a network
have no internet (`compile.Options.NoNodes`), with a warning that gives the reason.

**What it needs:** user namespaces for everybody. Debian, Raspberry Pi OS and Armbian allow them. Who has switched them off
(`kernel.unprivileged_userns_clone=0`, `user.max_user_namespaces=0`, or Ubuntu's AppArmor restriction) gets the case just named. SegAP doesn't change the setting.

**The ways not taken** (judged by the kernel's and systemd's rules, not tried)

| Way | Why not |
|---|---|
| A unit `segap-ts@<id>.service` and helper actions "node up", "node rules", "node down" (12.4) | Much more code that runs as root, with checks for each value. And its NET_ADMIN would be the board's: a process with that right in a namespace that belongs to the board can still put links into the board's own network (`ip link ... netns <pid>`) |
| The same unit with `PrivateUsers=` | systemd makes the network namespace first, so the rights in the user namespace don't count in it |
| SYS_ADMIN for segapd | Root in practice (2.2) |
| Userspace networking | No interface, so neither an exit node for a network nor a shared subnet |
| bubblewrap | It does what `ts-node` does, but is one more package, which an upgrade would have to fetch |

**The move from 0.9.4-1 and back.** The login folder `/var/lib/segap/ts/<id>` and the program stay where they are and change their owner with the rest (14.4), so a
node stays logged in and no new machine appears; test 73 goes there, back, there again and over a restart. A login that Tailscale has tied to a TPM chip
would be lost, as the node doesn't see `/dev/tpmrm0`; the boards SegAP is for have none.

**Two things that are less than as root:** tailscaled can't raise its UDP buffers over the system's limit (it says so in its log: "impacts throughput only"), and
not measured is what that costs on a board.

**Shown:** unit tests (`priv/netns_test.go`, `ts`, `backend`); in the machine 15 (the single commands), 16 (an exit node, what its Tailscale may do, everything killed, a
board that forbids user namespaces), 17 (the real Tailscale 1.106.6, logged out and without the internet, and the board's own node up to a server) and 73;
and a real Pi up to the login link (14.10). **Not shown:** a real login, and an exit node over the real Tailscale.

### 14.9 The review of 14.8 (2 January 2027)

By somebody who didn't write it. Each was corrected, with a test that fails without it.

| Found | What it gave | Now | Test |
|---|---|---|---|
| After a way back (also the one by itself, when an upgrade fails) the older SegAP starts Tailscale as root with login files that were segapduser's, and that the node's own Tailscale writes. The setting `RunSSH` in such a file, or a list of files to hand out, counts from the start; the real 1.106.6 takes it from there | Root on the board for somebody in the tailnet | `to-root` reduces each login to the keys and the few settings SegAP gives (`segapd root-logins`, `linux/logins`), by a list of what stays. What can't be read is deleted. So it is with each upgrade, as every version hands the folders back | `linux/logins`, `folders.sh`, 17 (the real Tailscale, before and after), 73 |
| A node's Tailscale could put a link to another node's socket in place of its own | segapd gave that node this one's orders: its exit node, its name, signing out | segapd makes a second name for the socket (`ln -P`) in a folder the node doesn't see, looks there whether it is a socket, and goes by that alone. (This correction brought a fault of its own, corrected since: 14.10) | `TestTheSocketOfANodeIsItsOwn`, 16 |
| Only the process that holds a node's namespace ends (`sleep`). Tailscale goes on in there, so nobody noticed | No rule in there could be changed any more, until the next restart | The node is set up again | `TestTheNodesManagerWithoutRoot`, 16 |
| segapd starts again after a crash while the exit node is in use | The network used the normal internet for some seconds: 28 of 77 requests in the machine | It asks the node before it makes its first plan. (Not on a router, whose program stays as it is) | As above |
| User namespaces are switched off while SegAP runs and the exit node isn't in use | The status said "no internet", and the network had it | The reason is part of what the plan is made from | As above |
| `to-root` deleted the web page's logins | An upgrade by the page never ended there | They wait in `/run/segap-root`. A version that runs as root doesn't get them: one of them could be an attacker's | `folders.sh`, 82 |

**Looked at, and nothing found:** leaving the view of `ts-node` (the old root is gone before Tailscale starts; its rights are two; `/usr` is root's,
SegAP's programs are read-only; no further user namespace), file systems with `noatime`, `nosuid` and `nodev`, which `ts-node` has to keep,
signals and `/proc` to the outside, programs of segapduser's in user namespaces at an upgrade (root sees and ends them by their real number), login links
on the web page, the firewall's watch during a stop.

**Left as it is:** a node's Tailscale that is taken over can fill `/run` with its socket's folder and its log, which takes memory from the
board; it has no limit for memory or processes of its own, and no filter for system calls. It reaches what its network's link may reach, as before.

### 14.10 On a real Pi (2 January 2027)

Version 0.9.5-1 before its release, on a Zero 2 W; the whole test is in `PI-DESIGN.md` 17.10, and the one after the corrections in 17.11.

- **The users are as 2.1 and 14.8 want them.** segapd, hostapd, dnsmasq and a node's tailscaled run as `segapduser`, and only the helper as root. The node is in its own user and
  network namespace with two rights, and sees neither `/etc/segap` nor the sockets of segapd and the helper. The helper refused four wrong requests for the driver.
- **The move and the way back** (14.4) keep the settings and the node's machine key. Under the old version nothing of `segapduser`'s runs any more. After a purge the user and
  both groups are gone, and no file is left without an owner.
- **segapd, the helper and tailscaled killed:** each was back within 7 seconds. While segapd and the helper were killed, the guest reached nothing at home.
- **A fault, corrected on the same day:** when a node's Tailscale leaves one question unanswered, segapd never reached it again until the node was started
  anew. The second name for the socket (14.9) couldn't be moved over the first one when both were the same file already. Now that is no error, and where a new name can't be made, the one
  it has goes on. What 14.9 closed stays closed: a link in that place is never taken, and what is looked at can't be exchanged before it is moved (`TestTheSocketIsExchangedMeanwhile`: a node that puts a link there at the worst moment, and all the time). 16 and 17 pause Tailscale for 12 and 40 seconds;
  `PI-DESIGN.md` 17.10 has the numbers. **Seen on the Pi as well, on the same day:** after 7 such pauses the node was back within 0.1 s each time, with the same login link (`PI-DESIGN.md` 17.11).
- **Not shown:** a real login, an exit node in use, and the board's own node, as the Pi has a Tailscale of its own.
