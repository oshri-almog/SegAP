# MicroLink in SegAP

- Source: https://github.com/espkvm/microlink, branch `upstream-1117`, commit `dd5a668` (version 2.3.0), folder
  `components/microlink`. Taken 2026-12-29.
- Licences: MIT (`LICENSE`, and the repository's own as `LICENSE.upstream-root`). WireGuard for lwIP: BSD-3-Clause
  (`../wireguard_lwip/LICENSE`), with X25519 under MIT (`../wireguard_lwip/src/crypto/refc/x25519-license.txt`).
- `../wireguard_lwip` is upstream's `components/microlink/components/wireguard_lwip`. Its sources are compiled by this component;
  the folder's own CMakeLists.txt adds only headers.
- Line ends were changed from CRLF to LF. Otherwise every file is upstream's, except for the patches below.
- Settings: the `CONFIG_ML_*` lines in `../../sdkconfig.p4`.

## Patches

Each one is marked with `SegAP:` in the source.

| # | File | What | Why |
|---|---|---|---|
| 1 | `CMakeLists.txt` | `WG_DIR` is `../wireguard_lwip/src` | the folder lies beside this one |
| 2 | `src/microlink.c` `microlink_rebind`, `src/ml_net_io.c`, `net_io_rounds` in `microlink_internal.h` | net_io counts its rounds and works on one copy of the descriptors per round; rebind withdraws the old sockets, then reads the count, and closes them only after two more rounds have begun (at most 3 s, else it leaves them open) | upstream waits 100 ms, but `select()` waits up to 500 ms, and closing a socket under it can lock up lwIP |
| 3 | `src/microlink.c` `microlink_init` | no `cJSON_InitHooks` | it changes the hooks while other tasks use cJSON; component segap sets the same ones (PSRAM) before anything runs |
| 4 | `src/ml_coord.c` `set_self_name`, `microlink_get_stable_id` in `microlink.h`/`.c` | keeps our node's `StableID` | the management server finds the machine by it (`segap_ts_status_t.node_id`) |
| 5 | `src/ml_coord.c` `do_register` | the buffers that held the login key are wiped before they are freed | the key must not stay in memory |
| 6 | `src/ml_filter.c` `flow_match_locked` | the age of a flow is compared signed | `now` is read before the lock: a flow refreshed a moment later looked 49 days old, and a UDP answer was dropped |
| 7 | `CMakeLists.txt` | `-fmacro-prefix-map` for the WireGuard sources | the image named the folder it was built in |
| 8 | `src/ml_nat66.c` | its table lies in PSRAM | 11 KB of internal memory for an IPv6 exit node, which SegAP doesn't offer |
| 9 | `src/ml_stun.c` `ml_stun_pick_nearest_region` | every relay region is asked from a socket of its own, six at a time | a router with ESP-IDF's NAT (HaLowRouter before 1.11) remembers only the last destination of a port: only the last region was ever heard, always Dallas |
| 10 | `src/ml_wg_mgr.c` `disco_periodic_probes` (the end of a direct path, `drop_direct_path`) and `wg_mgr_trigger_handshake`; `wireguardif_forget_endpoint` in `../wireguard_lwip/src/wireguardif.c`/`.h` | the address of a direct path that died is forgotten | the next handshake put it back: after a network cable was pulled nothing reached the server any more, for good, although the relay worked |
| 11 | `../wireguard_lwip/src/wireguardif.c`: no roaming without an own socket; `src/ml_wg_mgr.c` `process_disco_ping`: a ping back to where theirs came from | only an address that DISCO has checked is sent to, as in tailscaled | WireGuard took the source of any packet as the peer's address and nobody checked it later: once it died (another uplink), nothing reached that peer any more until a restart, while the handshakes kept the session "up" |
| 12 | `ML_PEER_REQ_DROP_PATHS`, sent by `microlink_rebind` | another uplink: no direct path is trusted any more | 15 s without the peers that had one |
| 13 | `wireguardif_connect_derp`; `wireguardif_output_to_peer` | no second handshake while one is under way; traffic without keys asks for one | asked every 2 s, with a longer round trip there was never a session |
| 14 | `microlink_peer_text`, `wireguardif_peer_text` | the state of one peer in words | console command `ts` |

## Subnet routes

Networks with *Share with tailnet* and HaLow boards with `shareBoard` are offered as routes (`CONFIG_ML_SUBNET_ROUTER`, rules in
`../segap_ts/src/ts_rules.h`, test `test/run.sh ts`):

- The library reads its routes only in `microlink_init()`. `segap_ts` restarts it when they differ, at most once a minute. This cuts
  the connection to the management server for some seconds.
- With an address block from the server the route is the whole block, so later changes inside it need no restart. What of the block
  isn't shared is dropped by `segap_net`. Without a block each shared network and board is a route, at most 8, networks first.
- A route goes away only when the configuration changes, not when a board is unplugged or restarts.
- Somebody has to approve a route before the tailnet uses it: the tailnet policy's `autoApprovers`, or Tailscale's admin console,
  *Machines*, the device, *Edit route settings*.
- `ip_napt_enable_netif()` in `src/ml_wg_mgr.c` does nothing here and answers 1: `segap_net` wraps it and translates by itself.
- Never offered: `0.0.0.0/0` (exit node), IPv6.
- Tried on a P4 with one shared network (a /21 block). If it makes trouble: `CONFIG_ML_SUBNET_ROUTER=n`. Then no route is offered, everything else of
  Tailscale stays, and the agent must not announce `ts.routes`.

## Known, not patched

- Upstream issue 61 (`src/ml_derp.c`, `src/ml_wg_mgr.c`): a peer whose home relay is another region is not reached through
  the relay. `segap_ts` works around it for the management server: when its relay isn't ours, it restarts the library
  with the server's relay as our home relay, at once, and remembers it. (Waiting until the server was gone took minutes: the
  session from the direct way looked alive.)
- A new Tailscale address is not applied to the WireGuard interface: `segap_ts` restarts the library.
- An expired or removed node asks for a login (`ML_STATE_NEEDS_LOGIN`): `segap_ts` stops it and reports "refused".

## Taking a newer version

Copy both folders again, change line ends to LF, repeat the patches, update the commit above, then test login, reconnect after
an uplink change, a restart without a key, and a shared network from another machine of the tailnet.
