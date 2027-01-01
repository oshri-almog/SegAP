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

## Known, not patched

- Upstream issue 61 (`src/ml_derp.c`, `src/ml_wg_mgr.c`): a peer whose home relay is another region is not reached through
  the relay. `segap_ts` works around it for the management server: when there is no session with it for 45 s, it restarts
  the library with the server's relay as our home relay, and remembers it.
- A new Tailscale address is not applied to the WireGuard interface: `segap_ts` restarts the library.
- An expired or removed node asks for a login (`ML_STATE_NEEDS_LOGIN`): `segap_ts` stops it and reports "refused".

## Taking a newer version

Copy both folders again, change line ends to LF, repeat the patches, update the commit above, then test login, reconnect after
an uplink change, and a restart without a key.
