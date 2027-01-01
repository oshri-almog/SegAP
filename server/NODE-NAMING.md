# SegAP's Tailscale machines: names, cleanup and routes

The Tailscale machines SegAP makes (a router's own node, and the node of a network that shares its subnet or uses
an exit node) get names that say whose they are, are removed when they are no longer used, and have their routes
approved without anyone clicking in the admin console.

## Decisions (2026-12-24)

The user asked for all four of: device-and-network names, automatic cleanup, one kind of node (phones join with
the server's tagged keys like routers), automatic route approval; and for every old SegAP machine to be deleted (done
the same day, except the S10's current Home node, which goes once the phone joins the new way). Names carry the last
four hex digits of the device's MAC, as the boards' names do (rc32-dd60), so fifty routers of one model with the
same network names still get distinct names.

## Names

| Machine | Name |
|---|---|
| A router's own node (SegAP for OpenWrt's router node) | `segap-<device>-<mac4>` |
| A network's node | `segap-<device>-<mac4>-<network>` |

- `<device>`: the device's name in SegAP (Devices → its name; a router's default is its model, `GL-MT1300`), and
  `<network>` the network's name, each lowercased, every run of other characters turned into one `-`, trimmed of
  `-`, and cut to 20 characters. The whole name stays within 63 characters.
- `<mac4>`: the last four hex digits of the MAC the device reports in its `hello` (`device.mac`, lowercase): a
  router's LAN MAC, a phone's Wi-Fi MAC. A device that doesn't report one uses the last four hex digits of its
  SegAP device id.
- Examples: `segap-gl-mt1300-7c33`, `segap-gl-mt1300-7c33-home`, `segap-s10-4f2a-home`.
- The device's own Tailscale app or the router's own (GL) Tailscale is the user's machine: SegAP never renames it.

## How a name is set

- **At login:** `ts.authkey` carries `hostname` with the key; the device logs the node in with it
  (`tailscale up --hostname`). Phones get `ts.authkey` too (below).
- **Afterwards:** the server compares each SegAP machine's name with the one it should have and renames it through
  the Tailscale API when they differ (a machine Tailscale gave a suffix, an older node, a renamed device or
  network). A device or network renamed in SegAP renames its machines.

## One kind of node

Phones' network nodes join like routers' do: with a single-use, pre-authorized key the server creates, tagged
`tag:segap-node`, sent with `ts.authkey` (the app announces the capability `tailscale-nodes`; automatic login is on).
They no longer belong to a person's account: no key expiry, and the server can rename and remove them.

## Cleanup

- The server keeps, per SegAP device and network, the machines its reports named (`ts[].nodeId`; a router's own node:
  the machine it connects from).
- A `tag:segap-node` machine that no SegAP device reports any more (its node was replaced, its network removed or
  turned off, or its device deleted) is deleted once it has been offline for 24 hours.
- A machine of a person's account that looks like an old SegAP node (a `segap-` name, matched to a phone) is never
  deleted automatically: *Admin → Tailscale → SegAP machines* lists it with *Remove*.

## Routes

With the address plan on (ADDRESS-PLAN.md) every SegAP subnet is inside its pool, so one auto-approver covers them:
the server keeps, in a SegAP-marked entry of the tailnet policy file's `autoApprovers.routes`,

```hujson
"autoApprovers": {
  "routes": {
    // >>> SegAP address plan (managed by the SegAP server: changes here are replaced)
    "10.192.0.0/12": ["tag:segap-node"],
    // <<< SegAP address plan
  },
},
```

and approves the routes SegAP machines already advertise inside the pool (the Tailscale API's device routes), since an
auto-approver only acts on routes advertised after it. It needs the credential's Policy File and Devices write scopes.

An ESP32 device offers its shared networks through its own machine: its whole block, or one by one. A HaLow board it offers
(`usbLinks[].shareBoard`) is a route of its own, the board's `/32` on the USB link; those lie outside the pool, in `10.48.0.0/16`. The
server approves one when the device's stored configuration offers that board, and no other device offers a board with the same address:
Tailscale would take either of them, and a rule for one board would cover the other. Such a pair stands in the address plan as a problem. New
links get their number from the board's serial number, so this is rare.

## Protocol

- `hello.device.mac`: the device's MAC (`aa:bb:cc:dd:ee:ff`), optional.
- `ts.authkey` args `{ group, key, hostname? }`: `hostname` is the name to log in with.
- Phones with the capability `tailscale-nodes` take `ts.authkey` / `ts.logout` and report `ts[]` (state, nodeId,
  hostname, ip, subnet, exit) like routers.
