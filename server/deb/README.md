# The management server without Docker

The Debian package `segap-mgmt` runs the server on a small board (64-bit ARM, 1 GB of memory, an SD card) or a PC with
Debian 13 or Armbian, beside SegAP or alone. Docker stays the way for everything else, and nothing changes there.

```sh
# not released yet: build it (below), copy install.sh and the package to the board, and add --deb <file>
sudo sh install.sh            # shows what it will do and asks; --yes, --dry-run, --version <v>, --deb <file>
sudo segap-mgmt setup         # the Tailscale login, the page's address, the first admin
sudo segap-mgmt show-key      # for your safe
```

A server that runs in Docker so far moves here with its data and its address: `../tools/move/README.md`.

## What is where

| What | Where |
|---|---|
| The switch for everything | `segap-mgmt.target` |
| The server | `segap-mgmt.service`, on 127.0.0.77 only: 8080 the page, 8081 the local console (`sudo segap-mgmt console`), 8082 public enrollment |
| Its own Tailscale and what may change it | `segap-mgmt-tailscaled.service`, `segap-mgmt-tshelper.service`. Left out when Tailscale isn't installed |
| The nightly backup | `segap-mgmt-backup.timer` |
| The database | cluster `17/segap` (`postgresql@17-segap.service`), its socket only, port 5433 or the next free one |
| The program | `/usr/lib/segap-mgmt`, root's |
| Settings, key | `/etc/segap-mgmt/server.env`, `/etc/segap-mgmt/secret.env` (root, and the group segapmanaguser may read) |
| The Tailscale login | `/var/lib/segap-mgmt/tailscale` (segapmanaguser only) |
| Backups | `/var/backups/segap-mgmt` (segapmanaguser only) |

Everything runs as `segapmanaguser`: no shell, no password, expired, no rights. The database's files are PostgreSQL's own
user's, and `segapmanaguser` owns the data in it but is no superuser.

`segap-mgmt` without a command lists what it can do. `/usr/lib/segap-mgmt/ctl` is the part of it for SegAP's USB console:
JSON in, one JSON line out, and no way to a shell, the key, a restore or a deletion.

## Backups

Every night `pg_dump` of the database, checked with `pg_restore -l`. Kept are the last 7, the newest one of each of the last
7 days, and the first one of each of the last 6 months. The secret key is in none of them: put it in your safe. A card can
fail without a warning, so give them a second place: `sudo segap-mgmt backup-target USER@HOST:FOLDER` (SSH, with a key of its
own). `sudo segap-mgmt status` shows a failure. No backup is made when the size of the last one and 100 MB more aren't free:
the database on the same card needs the rest.

For the second place take an account that is only for this, best with `ChrootDirectory` and `ForceCommand internal-sftp` in
that computer's `sshd_config`. The key's line in `authorized_keys` opens no shell, but whoever breaks into this board can
change all files of that account, `authorized_keys` and the backups among them.

A restore loads the backup beside the present data, tries every stored password with the key, and changes over. If the
server doesn't answer then, it goes back. If the power fails in between, `status` says so, and `restore --keep` or
`restore --back` decides. An import that was cut off goes back with `restore --back`, and is then run again. What comes out of a dump never runs as PostgreSQL's superuser.

When the database itself is damaged and PostgreSQL doesn't start any more, a new, empty one takes the backup. This deletes the
damaged one; key, settings, backups and the Tailscale login stay (`apt purge` would delete the login, which is in no backup,
and the server would get another address):

```sh
echo creating | sudo tee /var/lib/segap-mgmt/cluster
sudo dpkg-reconfigure segap-mgmt      # after an upgrade that stopped because of it: sudo dpkg --configure -a
sudo segap-mgmt restore NAME          # the list: sudo ls /var/backups/segap-mgmt
```

On a new card: install the package, then `sudo segap-mgmt restore FILE`. It asks for the key of the server that made the
backup (from your safe; `--key-stdin` reads it from standard input), tries it on the backup before anything is loaded, and
keeps it beside the new one. The database gets the TimescaleDB version the backup was made with. If the board's package
doesn't have that one, `restore` says which it needs and how to get it.

The Tailscale login isn't in a backup. So afterwards: delete the old card's machine on
<https://login.tailscale.com/admin/machines> (as long as it is there, the new one gets another name, and devices don't find
it), then `sudo segap-mgmt setup`, with `--name` if the old one wasn't called `segap-mgmt`.

## Upgrade, remove

- An upgrade makes a backup first. An older version can't read a newer database: to go back, install the old package and
  restore that backup. If the backup fails, or the power before it is made, the new version doesn't start: `apt` and
  `sudo segap-mgmt status` say what to do. With a full card: make space, `sudo segap-mgmt backup`, `sudo segap-mgmt start`.
- `restore` and `import` refuse the data of a newer server, before anything is changed: upgrade this one first.
- `apt remove` keeps data, settings, key, login and backups. `apt purge` deletes all but the backups and the key they need,
  which it puts beside them, for root only.
- The package sources and PostgreSQL stay. To remove them: `/etc/apt/sources.list.d/segap-mgmt-*.sources`,
  `/etc/apt/preferences.d/segap-mgmt`, `/etc/apt/keyrings/segap-mgmt-*.asc`, and `sudo apt autoremove`.

## To know

- Tailscale without a network interface passes every connection to this machine's address on to the same port of 127.0.0.1,
  not only 443. So the server listens on 127.0.0.77, and its Tailscale may not reach 127.0.0.1. The second needs a kernel
  that can filter for one service (`CONFIG_CGROUP_BPF`); without it other programs on the board's 127.0.0.1 are open to your
  Tailscale network, unless its policy opens only the ports 443 (and 8443 for public enrollment) of the server's machine.
- The server's Tailscale starts only when the server itself listens on 127.0.0.77: while that is off, another user of the
  board could listen there and get the admins' passwords. One gap stays: when the server crashes, it is back after 5 seconds,
  and its Tailscale runs on meanwhile. So give no account on the board to people you don't trust.
- `restore` and `import` are to end the loading at 150 MB of free space. They look once a second, and in a test on a very
  quick disk that was too late: the card was full, and the database stayed off until there was space (the data was still
  there). Have much more free space than the backup needs.
- After a move the server's Tailscale doesn't start while the board can see the old server. It sees it only if the board
  itself is in the same Tailscale network.
- TimescaleDB stays at the version a database was made with, also through a move and a restore. `apt` brings newer ones,
  which still contain the older ones.
- `setup` keeps the name that the server's machine has. `--name` is for the first login, or for another name after one that
  has expired.

## Build and test

```sh
sh build.sh                   # Docker; dist/: a package for arm64 and amd64, install.sh, SHA256SUMS
```

`test/README.md` says what the tests show and how to run them.
