# P3 spec: Tailscale per network on OpenWrt (segapd + LuCI), 2026-12-22

This phase ports the Android engine's per-network Tailscale (`segap-inventory.md` §2, and `mh_engine.sh` `ts_*` /
`apply_instances` / `apply_tailscale`) to segapd.

**Read first:**
- the P1 and P2 code and their hard rules (`DESIGN.md` §10);
- the external-storage results (`DESIGN.md` §11).

## Config (unchanged; already in the app's model)
- **Group fields:**
  - `tailscale`: access to the tailnet through the router's own Tailscale;
  - `exitNodeIp` / `exitNodeName`: this network's own node uses that exit node; only with `internet` on;
  - `shareSubnet`: this network's own node advertises the group's subnet.
- **Own node:** a group has one exactly when it has an exit node or `shareSubnet`. Its hostname is `segap-<slug(name)>`, at most 50 characters, falling back to the id, the same as `Group.tailscaleHostname` in Models.kt.
- **Router field:** `tailscaleStorage` (optional), a path. See below.

## The Tailscale binary
1. **SegAP storage** (DESIGN.md §11): a mounted filesystem holding `segap/`, auto-detected under `/mnt/*`, or `tailscaleStorage`. segapd installs the official static build for the router's arch there:
   - from `https://pkgs.tailscale.com/stable/tailscale_<ver>_<arch>.tgz`;
   - version pinned in segapd (1.106.6), SHA-256 checked against the published `.sha256`;
   - files at `<storage>/segap/tailscale/{tailscale,tailscaled,version}`.

   Methods `ts_install` and `ts_info` report the version, path and free space. On the GL-MT1300 the card already holds 1.106.6 at `/mnt/segap/segap/tailscale/`.
2. **Otherwise** segapd uses the router's own `/usr/sbin/tailscale(d)`. GL ships 1.32.3, which has **no `tailscale set`**, so every change goes through `tailscale up --reset` with every flag (what Android's `ts_session` does). The CLI's version and capabilities are detected at start.

## One node per network (like Android's netns model)
- **Slot N** in 1..250, kept in `/etc/segap/ts/<groupId>/slot`.
- **Namespace and veth:**
  - netns `sgts-<id>`, created with `ip netns add`;
  - veth `sg<N>` (198.18.N.1/30, main) ↔ `sg<N>p` (198.18.N.2/30, inside); lo up inside;
  - inside: `default via 198.18.N.1`, `ip_forward=1`.
- **fw4:** zone `segap_ts_<id>` with `device sg<N>` (input REJECT, output ACCEPT, forward REJECT), and a forwarding to the zone of the group's uplink (`wan` for auto). The node's own traffic follows the group's uplink: if the group is pinned, `ip rule iif sg<N> lookup <the group's uplink table>` at pref 965+n.
- **Private `/etc`** (proven necessary in P0 and §11):
  - the node runs as `ip netns exec sgts-<id> sh -c 'mount --bind <dir>/etc /etc && exec tailscaled …'`;
  - `<dir>/etc` holds copies of `/etc/ssl`, `hosts`, `passwd` and `group`, plus its own `resolv.conf` (the group's DNS, or 1.1.1.1);
  - this way the node can never touch the router's resolv.conf or Tailscale's backup file.
- **Daemon flags:** `tailscaled --tun=tailscale0 --statedir=<state> --socket=/var/run/segap/ts/<id>.sock --port=0`, and `--no-logs-no-support` when the version supports it.
- **State dir:** `<storage>/segap/ts/<id>` with storage, else `/etc/segap/ts/<id>`, which is small and on flash. The login survives reboots.
- **Login:**
  - When NeedsLogin, NoState or Stopped without state: `tailscale up --json --reset --hostname=<name> --accept-dns=false --accept-routes=false --netfilter-mode=off --timeout=600s` (Android flags), in the background. The AuthURL is parsed and shown.
  - When Running or Starting: a hostname change goes through `tailscale set`, or `up` on old CLIs.
  - NeedsMachineAuth means waiting for an admin to approve the machine.
  - `ts_login` (a fresh link), `ts_logout`, and `ts_auth_key {id, key}` (a one-off key login; P5 lets the server send one).
- **Exit node:**
  - `tailscale set --exit-node=<ip> --exit-node-allow-lan-access=false`, or the `up` flags on old CLIs.
  - Inside the netns, nft (`ip netns exec … nft -f`):
    - masquerade out of tailscale0;
    - drop forwarded traffic into tailscale0 to private and special prefixes (0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 198.18/15, 224/3);
    - replies only from tailscale0;
    - forward policy drop;
    - MSS clamp, with 1240 inbound.
  - **Route active** only when BackendState is Running, the exit node is Online, it is the one selected, and it is still listed by `tailscale exit-node list`. Probed every 5 s with `tailscale status --json --peers=false`, as in Android's `ts_probe`.
  - **Active:** `ip rule iif br-sg-<id> lookup 60000+N` at pref 970+n, before GL's multi-WAN rules, with `default via 198.18.N.2 dev sg<N>` in table 60000+N.
  - **Not active:** the rule is removed and the group falls back to its normal uplink, as on Android. Conntrack is flushed for the group on fallback.
- **Subnet sharing:**
  - `--advertise-routes=<group cidr>`.
  - Inside the netns: accept tailscale0 → sg<N>p to the subnet, with replies; SNAT toward sg<N>p, so group devices see 198.18.N.2.
  - Main namespace: fw4 forwarding from `segap_ts_<id>` to the group's zone, restricted to the source 198.18.N.2.
  - Status shows whether the route is approved (`PrimaryRoutes`). Approval happens in the admin console, or later by the server.
- **Lifecycle:**
  - Instances start with SegAP (only for enabled groups that need one) and stop on `stop`.
  - Deleting a group, or `ts_logout`, runs `tailscale logout` and removes its state.
  - `ts_gc` removes the state of unknown groups.
  - A crashed tailscaled is restarted with backoff.
- **RAM guard:** before starting an instance, require MemAvailable − 36 MB ≥ 60 MB. Otherwise refuse with a warning: "not enough memory for another Tailscale node".
- **Access through the router's own Tailscale (`Group.tailscale`):**
  - `ip rule iif br-sg-<id> to 100.64.0.0/10 lookup 52`, pref 975+n (Tailscale's table on Linux), plus masquerade out of tailscale0;
  - fw4: a forwarding from the group's zone to a zone holding `tailscale0`; create `segap_tsmain` with `device tailscale0` if GL has none;
  - if the router's Tailscale isn't running, a warning instead.

## Status and API
- **Status per group:** `ts {state, hostname, ip, authUrl, exit {ip, name, online, active}, subnet {cidr, approved}, version, memMB}` (Android's EXIT/SUBNET lines). It goes into the status JSON, which P5 sends to the server.
- **Methods:** `ts_info`, `ts_install {version?}`, `ts_login {id}`, `ts_logout {id}`, `ts_auth_key {id,key}`, `ts_exit_nodes {id}` (from `tailscale exit-node list` or the status peers), and `ts_restart {id}`. Add them to the rpcd plugin and ACL. `ts_auth_key` is write-only and the key is never logged.
- **LuCI:** in the network editor, the Tailscale section the app has:
  - access to the tailnet;
  - exit node: a picker from `ts_exit_nodes`, or an IP;
  - share this network.

  It also shows the node's state, the login link with a QR code, an admin-console link while waiting for approval, and the memory and binary info. A *Tailscale* block on the Status page.

## Tests
- **Unit:**
  - renderers (netns/veth/fw4/rules/nft-in-netns, golden);
  - the state machine (login, NeedsMachineAuth, exit active/fallback, subnet approval);
  - CLI capability detection for 1.32 against 1.106 (fake CLI);
  - the RAM guard;
  - the private `/etc` setup command lines.
- **Container check:** an OpenWrt rootfs with a real tailscale binary (x86_64 static from pkgs) in a netns, logged out (NeedsLogin with a link). The router's main resolv.conf and any `/etc/resolv.pre-tailscale-backup.conf` must stay byte-identical after start, stop and kill.
- **On the GL-MT1300, run by the lead:** one group with its own node from the SD card; the user approves the login link. Then exit through a tailnet exit node, subnet sharing, fallback when the exit node goes away, and access to the tailnet through the router's own Tailscale.

## Results on the GL-MT1300 (2026-12-22, packages 0.3.0-1)
Run with Tailscale 1.106.6 from the SD card and a GL-AR300M joining the test SSID as the Wi-Fi client.

**Passed:**
- **Install:** `opkg install` upgrades 0.2.2. `ts_info` finds 1.106.6 on the card (with `set`) and the ext4 storage.
- **Node start:** turning on *Share this network* for Home starts its node in `sgts-g1` (198.18.1.2/30, private `/etc`, about 37 MB RSS). The router's own tailscaled keeps its PID; `/etc/resolv.conf` and `/etc/resolv.pre-tailscale-backup.conf` stay byte-identical; DNS works.
- **Login without a link:** a single-use, pre-approved key minted with the management server's OAuth client, given through `ts_auth_key`. The node was Running within 12 s. The route was approved through the Tailscale API.
- **Subnet sharing:** the PC pinged the Home client through Tailscale. On the router the flow comes from 198.18.1.2 (the node's masquerade).
- **Exit node:** the PC was advertised as an exit node. The tailnet policy's `*`→`*` grant is enough for a tagged node.
  - Active: rule 921 is added. A Home client's flow is NATed to the node's tailnet IP in the namespace and leaves through the PC.
  - Fallback: when the PC stops offering the exit, the node falls back, the rule is removed, the Home devices' connections are flushed, and their internet keeps working through the router's uplink.
  - Offered again: active within 10 s.
- **Tailnet access through the router's own Tailscale:** for Guest, rule 902 plus a masquerade on `tailscale0`. A Guest client reached two tailnet devices. Guest stays blocked from the internet (switched off), Home and the LAN.
- **Robustness:** after `kill -9` and after `kill`, the node is back Running in 14–16 s with the same IP and no new login.
- **Memory guard:** a second node (Guest) is refused, with the reason, at 95 MB available.
- **LuCI:** the Status page's Tailscale block (signed in, exit IN USE, subnet APPROVED, storage, memory) and the editor's Tailscale section show the live node, with no page errors.
- **Stop:** no namespace, veth, rule 9xx, table, run directory or firewall section is left behind.
- **Firewall-only applies:** they never restart the router's tailscaled.

**Seen, not SegAP:**
- This lab's `wan` (rc32-ddc4's Ethernet over the HaLow chain) flaps and loses pings. While Home was pinned to it, the node's long-lived connections (control long-poll, DERP) kept timing out, so its network map went stale. On the normal uplink it stayed online with no timeouts.
- Every ifup of `wan` or `tethering` restarts GL's own tailscaled (its hotplug script).

**Follow-ups:**
- After `ts_logout`, a node that is still configured restarts and writes a new (logged-out) state. When the network no longer needs a node, its state directory and slot (also the slot of a refused node) should be removed.
- A tagged node that signs out stays in the tailnet's machine list. The management server (P5), which has API access, should delete it.
