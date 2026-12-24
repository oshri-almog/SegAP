# P5b: enrolling routers that have no Tailscale (Funnel), router-level Tailscale

**Requested by the user on 2026-12-22.** A router without Tailscale (the GL-AR300M) can't reach the management server, which is tailnet-only, so it can't enroll. The fix:

- The server publishes **only its enrollment endpoint** to the internet with Tailscale Funnel.
- The router enrolls over that public address.
- The enrollment answer carries a **single-use Tailscale key**.
- With that key, segapd starts a **router-level tailscaled from external storage**, joins the tailnet, and from then on talks to the server over the tailnet as usual.

## Tailnet policy (the user has added it)
```json
{ "target": ["tag:segap-mgmt"], "attr": ["funnel"] }
```
in `nodeAttrs`. Funnel is allowed for the server's tag only. HTTPS certificates and MagicDNS are on.

## Server (server/)
- **Admin setting: "Public enrollment (Tailscale Funnel)"**, off by default (Admin → Tailscale). Turning it on configures the server's tailscale container to serve exactly one path over Funnel, on port **8443**:
  - `https://<server>.ts.net:8443/api/v1/agent/enroll` → the API's enroll handler.
  - Nothing else is published on 8443. Port 443 (UI, API, WebSocket) stays tailnet-only and is never funneled.
  - Turning the setting off removes the Funnel and serve entry for 8443.
  - Status shows: on/off, the public URL, and the error when the policy doesn't allow Funnel ("add nodeAttrs funnel for tag:segap-mgmt").
  - It is audited.
- **The public enroll endpoint:**
  - Same request and answer as today.
  - Hardened for the internet: rate limit per source address (Funnel passes the client address in headers: use them only when the request came through Funnel); body size limit; constant-time code check; no other route reachable through it.
  - Failed attempts are logged and counted.
- **A router without Tailscale:**
  - In the enroll request, `device.platform: "openwrt"` together with a new optional `needsTailnet: true`.
  - When set (openwrt only), and the server can mint node keys (`nodeKeys().canMint`), the answer adds:
    ```json
    "tailscale": { "authKey": "tskey-…", "tags": ["tag:segap-node"], "expiresAt": "…",
                   "hostname": "<suggested>", "server": { "name": "<server>.ts.net", "ips": ["100.x", "fd7a:…"] } }
    ```
  - The key is single-use, pre-approved and expires in 1 h, with the same tag rule as node keys (`nodeTag` setting, else `tag:segap-node`).
  - The server revokes it when the device's first WebSocket hello arrives over the tailnet, or after its expiry.
  - Audited, without the key.
  - If the server can't mint, enrollment still succeeds, and the answer says `tailscale: null` with a reason.
- **Enrollment links and QR codes** get the public address when Funnel is on:
  - `segap://mgmt/enroll?u=<tailnet url>&c=<code>&p=<public enroll url>`.
  - The Enrollment page's Router tab shows the public URL and a one-line `segapd ctl mgmt_enroll` example.
- **Protocol docs:** PROTOCOL.md and API.md.

## segapd (openwrt/segapd)
- **`mgmt_enroll` accepts** `{serverUrl, code, publicUrl?}`, or `{link}` with `p=`.
  - If the router already reaches the server over its own Tailscale, nothing changes.
  - Otherwise, when there is a public URL, it enrolls there with `needsTailnet: true`, then does the steps below.
- **Router node:** a router-level tailscaled.
  - **Placement:** in the host network namespace, not a per-network netns. It works like the router's own Tailscale would.
  - **Binary:** from SegAP storage, the same binary as the per-network nodes.
  - **State:** on storage (`<storage>/segap/ts/router`).
  - **Login and flags:** `--accept-dns=false`, hostname = the router's name, logged in with the enroll answer's key. The key is never logged or stored after use.
  - **Policy routing:** it installs table 52 and its rules like any Linux tailscaled. The networks' "access to the tailnet" (rule 902 → table 52) works through it as it does through GL's own Tailscale.
  - **Lifecycle:** started at boot when enrolled this way (`/etc/segap/mgmt.json` records `routerNode: true`); restart with backoff; the memory guard counts it as a node; private `/etc` is not needed in the host netns, but it must never touch `/etc/resolv.conf` (`--accept-dns=false`).
  - **Status, telemetry and LuCI** show it ("Router Tailscale: started by SegAP", its state and 100.x address). Telemetry `ts[]` reports it with `group: "router"`.
- **Server connection:**
  - Once the router node is Running, the management WebSocket connects to the tailnet `serverUrl`.
  - If the router's DNS can't resolve `*.ts.net`, it connects to the server IPs from the enroll answer with SNI and Host set to the server name.
- **Removing the enrollment** (`mgmt_remove`) also logs the router node out, stops it and deletes its state.
- **Full edition on routers with little flash (`segap-launcher`):** a package of a few KB with the init script, hotplug scripts and `/usr/sbin/segapd` as a small shell launcher that execs `<storage>/segap/bin/segapd`.
  - It conflicts with segap and segap-lite.
  - It is for routers like the AR300M (188 KB free flash, a USB drive at /mnt/segap).
  - If the binary is missing, the launcher says so (`segapd: the full edition is on external storage: <path> not found`).
- **Also:**
  - **The UCI radio option order on stop** (found by P7): save each managed radio's option order before the first change, and restore it after the restore batch. Same approach as segap-lite's `noteRadioOrder`/`restoreRadioOrder`.
  - **Server log wording:** the server says "phone connected" and "configuration changed on the phone" for routers; it should say "device".

## Tests
- **Server:**
  - the Funnel serve config is built for exactly one path, and turning it off removes it;
  - the public endpoint's rate limit and body limit;
  - the enroll answer with and without `needsTailnet` and with and without `canMint`;
  - the key is revoked at first hello and is never in logs, audit or `last_tel`;
  - a phone with `needsTailnet` gets no key.
- **segapd:**
  - enrolling through the public URL with a fake server;
  - the router node's command line and state directory;
  - the WebSocket connecting by IP with SNI;
  - `mgmt_remove` cleans up;
  - the launcher;
  - the radio order restore.
- **Hardware, done by the lead:**
  - the AR300M with the launcher and a USB drive enrolls through Funnel, gets its key, comes up on the tailnet, and is managed;
  - the MT1300 (which has its own Tailscale) is unaffected.
