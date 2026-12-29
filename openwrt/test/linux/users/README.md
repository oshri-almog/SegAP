# Tests of the accounts segapduser and segapmanaguser

The program is `segapd/internal/linux/roothelper`; the account script and the unit are in `package/linux/root`. Design:
`PI-USERS-DESIGN.md`.

| Script | What it shows |
|---|---|
| `accounts.sh` | With Debian's own programs only: an expired account's password can be set (`chpasswd`, also with a ready hash) and checked (`unix_chkpwd`), while sshd (password, key and a tunnel by either; `UsePAM` yes and no), `login` and `su` refuse it. Each refusal has a counterpart that gets in: the same account, set up the same way, without the expiry |
| `helper.sh` | `segapd root-helper` and `segapd passwd` with the same programs: who may ask, modes, planted links, a stop in the middle of a change, and that no password or hash is in the log, the record or the process list |

```sh
cd openwrt/segapd
go test ./internal/linux/roothelper                    # a made-up board and clock; as root also real processes of other users
CGO_ENABLED=0 go build -o dist/segapd-pi-amd64 ./cmd/segapd-pi
CGO_ENABLED=0 go test -c -o dist/roothelper.test ./internal/linux/roothelper
cd ..
docker run --rm -v "$PWD:/src:ro" debian:trixie sh /src/test/linux/users/accounts.sh
docker run --rm -v "$PWD:/src:ro" debian:trixie sh /src/test/linux/users/helper.sh
```

The last one runs the helper by hand. With systemd as the container's first process it is the real service, and the log
is the journal:

```sh
docker build -t segap-pw-systemd - <<'END'
FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus expect
CMD ["/sbin/init"]
END
docker run -d --rm --name segap-pw-systemd --cgroupns=private --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  --security-opt writable-cgroups=true --sysctl net.ipv6.conf.lo.disable_ipv6=0 --tmpfs /run --tmpfs /tmp -v "$PWD:/src:ro" segap-pw-systemd
docker exec segap-pw-systemd sh /src/test/linux/users/helper.sh
docker stop segap-pw-systemd
```

On Git Bash put `MSYS_NO_PATHCONV=1` before `docker`.
