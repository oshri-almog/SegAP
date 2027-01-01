# Moving the management server from Docker to a board

`export.sh` packs the Docker installation of this PC into one file; `sudo segap-mgmt import FILE` on the board unpacks
it. The server keeps its data, its keys and, with `--final`, its Tailscale machine with the same address: nothing has to
be changed on any phone, router or unit.

## Steps

1. Install the package `segap-mgmt` on the board. Its TimescaleDB must be the version of the PC's database or a newer one,
   which still contains the older ones: `export.sh` says which one it is, and the import says what to do if it is missing.
   The database keeps its version.
2. Rehearse. On the PC, in Git Bash on Windows or in a shell on Linux:
   ```sh
   bash server/tools/move/export.sh --rehearsal
   ```
   The server on the PC runs on. Copy the file to the board (`scp`) and run `sudo segap-mgmt import FILE` there. The copy
   starts without any network except the board itself.
3. Move. On the PC:
   ```sh
   bash server/tools/move/export.sh --final
   ```
   This stops `server`, `tshelper` and `tailscale` on the PC (nothing is deleted) and takes the state of Tailscale along.
   Copy the file and import it in the same way.
4. Delete the file on the PC. It holds the database and the secret keys. On the board the import deletes it when it has
   worked; after one that failed, and that you don't repeat, delete it there, too.

Without a file on the PC's disk: `bash export.sh --final --yes -o - | ssh USER@BOARD sudo segap-mgmt import -`

## Going back

On the board `sudo segap-mgmt stop` and `sudo segap-mgmt disable`, then on the PC:

```sh
docker compose -p segap-mgmt start tailscale tshelper server
```

Never let both run: they would be the same Tailscale machine. What changed on the board meanwhile stays there. When the board
isn't needed any more, delete its copy of the server and of the Tailscale login: `sudo apt purge segap-mgmt`.

## The file

A plain tar (ustar) with these members, in this order:

| Member | What |
|---|---|
| `manifest` | `key=value` lines: `format=1`, `kind` (`rehearsal` or `final`), `created` (UTC), `postgresql`, `timescaledb`, `postgis` (versions), `owner` (always `segap`), `migration` (the last one applied), and `sha256.<member>` for every other member |
| `server.env` | `MGMT_PUBLIC_URL`, `MGMT_SERVER_NAME`, `MGMT_LOG_LEVEL` of the server on the PC |
| `secret.env` | `MGMT_SECRET_KEY` and `MGMT_SECRET_KEYS_OLD` |
| `counts.tsv` | `table<TAB>rows` for every table in `public`, at the very moment of the dump |
| `segap.dump` | `pg_dump -Fc` of the database |
| `tailscaled.state` | only with `kind=final`: the state of the container's tailscaled |

Restoring it: a database that belongs to `segap`, the extension `timescaledb` in exactly the version of the manifest,
`postgis`, `timescaledb_pre_restore()`, `pg_restore` without the lines for extensions and `timescaledb_toolkit`,
`timescaledb_post_restore()`, `analyze`.

## Test

`docker build -t mgmtdeb-old:test ../..`, then `bash test.sh`: it runs against a Docker project of its own (`mgmtdeb-old`,
simulated data), never against the real server. `../../deb/test/move.sh` shows the whole way to a board and back.
