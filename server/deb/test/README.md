# Tests of the package segap-mgmt

For throw-away containers only: they install and purge packages, kill processes and make users. They need
`dist/segap-mgmt_<version>_amd64.deb` (`sh build.sh --arch amd64`), run with a real systemd as the container's first process
and write to `dist/test/systemd.log`.

```sh
cd server
RIGHTS="--rm --cgroupns=private --cap-add SYS_ADMIN --cap-add NET_ADMIN --cap-add BPF --cap-add PERFMON
  --security-opt apparmor=unconfined --security-opt seccomp=unconfined --security-opt writable-cgroups=true --tmpfs /run"
# All of it, from a plain Debian: install.sh fetches the real packages (250 MB)
docker run $RIGHTS -v "$PWD/..:/src" debian:trixie bash /src/server/deb/test/systemd.sh installer
# Quicker, again and again, in an image that has them
docker run --rm -v "$PWD/..:/src" debian:trixie bash /src/server/deb/test/prepare.sh
docker import deb/dist/test/base.tar segap-mgmt-deb-test
docker run $RIGHTS -v "$PWD/..:/src" segap-mgmt-deb-test bash /src/server/deb/test/systemd.sh prepared
```

`-e ONLY=60,70` runs only those parts, after 10 and 20, which the others build on. 70 also needs 60, and 90
needs 80. 60 and 90 need the internet.

| Part | What it shows |
|---|---|
| `10-install.sh` | `install.sh` with the real sources, and that they can supply nothing else; a user's own cluster beside it, on the port the server would like; a test installation in the way; the account, who can read what, rights of the processes; every verb of `ctl`, the command, the first admin, passwords |
| `20-again.sh` | The same version again, an upgrade with a change to the database and a backup before it, an upgrade while it is off or while a restore runs, the key gone; no space for the backup, or the power gone before it: the server stays off; a link that PostgreSQL's user puts where root writes |
| `30-backup.sh` | Backups, which ones stay, a full card and a nearly full one, the second place over a real SSH server: wrong key, other computer, catching up |
| `40-restore.sh` | A restore, damaged files, a newer server's data, data the server can't start with (it goes back), cut off while loading and while changing over; links and hostile dumps of a broken-in server user; a broken connection; a damaged database replaced by a new one and a backup |
| `50-crash.sh` | `kill -9` of the server and its database while four clients write: every confirmed write is there. Cut off in a backup and in the installation |
| `60-tailscale.sh` | A real `tailscaled` of the server's user up to the login link; who can't reach it; `setup` without `--name` keeps the name it has; it doesn't start while the old server runs (made up), or while somebody else listens where the page is published |
| `70-import.sh` | The move: ten kinds of bad files, a rehearsal behind the fence, the real one from a file and from standard input; cut off while it is tried; the warning about a DNS server on 127.0.0.1 |
| `80-remove.sh` | Remove, install again, purge, the backups and their key afterwards; removed while it is switched off; beside SegAP's own account script; purge when PostgreSQL is gone |
| `90-new-card.sh` | A backup on another installation: its key missing, wrong, one of two, typed in a terminal and on standard input, and never shown; killed right before and after the key is stored, no space for the key or the data; its TimescaleDB older or newer than the board's package, with the commands that `restore` names for that |

`move.sh` shows the whole way on one PC, with the real `docker-compose.yml` under another project name: three simulated devices
at the server in Docker, `export.sh --rehearsal`, the import behind the fence, `export.sh --final`, the import with the
Tailscale state, the devices at the board, `ctl`, a backup and a restore, and back to Docker. Tailscale is real there, with a
control server of its own (headscale, which has no HTTPS names): the same machine and address on both sides, never both at
once, and what its network reaches on the board. It writes `dist/test/move.log`.

```sh
docker build -t mgmtdeb-old:test .
npx esbuild tools/agent-sim/src/main.ts --bundle --platform=node --format=esm --outfile=SIM/sim.mjs \
  --banner:js="import{createRequire}from'module';const require=createRequire(import.meta.url);"
bash deb/test/move.sh SIM TAILSCALE    # folders; TAILSCALE has the programs tailscaled and tailscale
```

`fixture.sh` makes the old server's data in the database image that Docker uses (`/fixture` in the test's container).

Not shown by any of them: the page published with HTTPS and the Funnel, a real power cut with an SD card, an ARM processor.

On Git Bash put `MSYS_NO_PATHCONV=1` before `docker`.
