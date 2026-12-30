# Tests of the USB port (LAN / WAN / Off)

The program is `segapd/internal/linux/usbport`; the units are in `package/linux/usbport`. Design: `PI-USB-PORT-DESIGN.md`.

## Without hardware

```sh
cd openwrt/segapd
go test ./internal/linux/usbport ./internal/linux/api         # a made-up board, clock and USB device
CGO_ENABLED=0 go build -o dist/segapd-usbport-amd64 ./cmd/segapd-usbport
CGO_ENABLED=0 go test -c -o dist/usbport.test ./internal/linux/usbport
docker run --rm --cap-add NET_ADMIN --cap-add SYS_ADMIN --security-opt systempaths=unconfined \
  --security-opt apparmor=unconfined -v "$PWD/..:/src" debian:trixie sh /src/test/linux/usbport/container.sh
```

The second part uses the real `nft`, `ip`, `dnsmasq`, `udhcpc` and `ping`, with a network namespace as the computer on the
cable.

The units with a real systemd (start, restart, a start that fails, removal), with the same program:

```sh
docker run --rm --cap-add NET_ADMIN --cap-add SYS_ADMIN --cgroupns private --security-opt systempaths=unconfined \
  --security-opt apparmor=unconfined --tmpfs /run --stop-signal SIGRTMIN+3 -v "$PWD/..:/src" debian:trixie \
  sh /src/test/linux/usbport/systemd.sh
```

SegAP's own firewall with the port in it (zone `otg`), with the real `nft` and packets between network namespaces:

```sh
docker run --rm --cap-add NET_ADMIN --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  --sysctl net.ipv4.ip_forward=1 --sysctl net.ipv6.conf.all.disable_ipv6=0 --sysctl net.ipv6.conf.all.forwarding=1 \
  -v "$PWD:/src:ro" debian:trixie bash /src/testdata/golden-linux-otg/check.sh
```

## On a board without SegAP

Build and pack (`arm` for a 32-bit system):

```sh
cd openwrt/segapd
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o dist/segapd-usbport-arm64 ./cmd/segapd-usbport
sh ../test/linux/usbport/pack.sh arm64                         # dist/usbport-test-arm64.tar.gz
```

On the board, as root, **over a connection that is not the USB cable**:

```sh
tar xzf usbport-test-arm64.tar.gz && cd usbport-test
sh install.sh check                     # says what to install (dnsmasq-base, udhcpc)
sh install.sh try                       # 15 minutes; then, or after a restart, the old rescue link is back
segapd usbport status
sh install.sh keep
```

| Step | Command on the board | What has to happen |
|---|---|---|
| Off | – | The computer gets 10.55.0.x without a gateway; SSH to 10.55.0.1; console: `status`, `login`; its own internet is unchanged |
| LAN | `segapd usbport set lan`, then `segapd usbport keep` | 192.168.N.x without a gateway; SSH to 192.168.N.1 |
| Internet in LAN | `sh internet.sh on 10` | Within a minute the computer has a gateway and DNS and gets out through the board; Windows with its own internet goes on using that (`route print`: the board's gateway has the metric 5025). It ends after 10 minutes by itself |
| It ends | `sh internet.sh off` | Within 4 minutes, and without a re-plug, the computer has no DNS server from the board any more. Windows keeps the gateway until the next re-plug, with a metric of 5025: behind its own |
| Internet off in LAN | `segapd usbport set '{"lan":{"internet":false}}'`, then `segapd usbport keep`, while `internet.sh` is on | The computer has no gateway from the board and no route to the board's home network, and keeps its own internet |
| Way to the home network | as above, then `segapd usbport set '{"lan":{"homeRoute":true}}'` and `keep`; **not with a computer that is in the board's home network itself** | Within 3 minutes the computer has a route to it. A minute after `sh internet.sh off` the port is plugged in anew, and the route is gone |
| Take it away on the console itself | in the console: `login`, then `segapd usbport down`; over the other connection `segapd usbport up` | The port goes, no `segapd` or `rmdir` hangs, and it comes back |
| Nobody keeps it | `segapd usbport set wan`, then wait | The old role is back after 3 minutes |
| Host asks for WAN and has no DHCP | on the computer, console: `config set {"usb":{"mode":"wan"}}` | The old role is back after 90 seconds |
| Restart in between | `segapd usbport set lan`, then restart the board | The old role |
| Lost firewall | `nft delete table inet sgusb` (not `nft flush ruleset`: that also deletes Tailscale's rules, perhaps your second way in) | `nft list table inet sgusb` is back within a second or two |
| Many changes | `for i in $(seq 25); do segapd usbport set lan; sleep 8; segapd usbport keep; segapd usbport set off; sleep 8; segapd usbport keep; done` | No hang |

`internet.sh` is for this test only. The kernel ends it by itself when its time is over, and nothing of it is stored.
