# SegAP address plan: design

Every SegAP network on every phone and router gets a subnet that no other SegAP network in the fleet uses. The
management server hands them out from one pool; devices no longer start from the app's built-in subnets
(192.168.10.0/24, 192.168.20.0/24...) while they are managed. Unique subnets are what lets a network be shared into
the tailnet without another device's network shadowing it, and what lets access-policy rules name subnets
(ACCESS-POLICY.md).

## Decisions (2026-12-24)

| Question | Decision |
|---|---|
| Pool | `10.192.0.0/12` by default (Admin → Settings → Address plan); each SegAP device gets a `/21` block: eight `/24` networks, SegAP's maximum. 512 devices. |
| Existing networks | Renumbered when the plan is turned on (every connected device; the others when they connect). |
| Timing | Built alongside the access policy. |

## How it works

- **Blocks:** the server gives each SegAP device the lowest free `/21` of the pool when the plan is on and the device
  connects (or at once for every device when the plan is turned on). A deleted device's block is free again.
- **The device's configuration** carries its block:

  ```json
  "addressing": { "managed": true, "block": "10.192.8.0/21", "prefix": 24 }
  ```

  A network created on the device (the app, LuCI, segapd's API) or in the server's configuration editor takes the
  lowest `/24` of the block that no network of the device uses: gateway `.1`, DHCP `.100`-`.200`. A device without
  `addressing` (or with a full block) keeps today's defaults. Devices keep the key as they keep `acl`.
- **Renumbering** moves a network into the block: a network already inside it (and not sharing its `/24` with
  another network of the device) keeps its subnet; the others take the free `/24`s in their configuration's order.
  The gateway becomes `.1`; the DHCP range and fixed IPs keep their host numbers (`.100`-`.200` and `.50` stay as
  they are; a number that doesn't fit a `/24` gets the next free one). Network ids don't change, so *can reach*,
  USB links' reach and access-policy rules keep working.
- **When:** when an admin turns the plan on (every connected device), when a device connects with a network outside
  its block, and with *Renumber now* (one device or all). Not while someone edits on the phone: a network added there
  outside the block (an older app) is flagged until the next connection or *Renumber now*.
- **Applying:** the renumbered configuration goes through `config.put`. A router applies it at once (with its
  rollback timer: a change that cut it off from the server is undone by itself). A phone saves it and the server
  restarts its hotspot when it runs (`hotspot.start`), so its devices reconnect with new addresses.
- **After renumbering** an applied access policy is applied again (shares and tailnet grants name subnets). A network
  shared into the tailnet advertises its new subnet: approve it in the Tailscale admin console (*Machines* → the
  network's node → *Edit route settings*) unless an auto-approver covers the pool.
- **An ESP32 device** (0.3) gives each further radio or port of a network a `/26` of its own, from the top of its block down, and
  reports them (`router.segments`). They aren't in the configuration. The server shows them with their network, counts them in
  overlaps with other devices, and gives a renumbered network one of their `/24`s only when nothing else is free (the device then
  moves them).
- **What a device reports is checked** before the access policy names it in the tailnet's rules: at most a `/24` each, inside the
  device's block or the firmware's own ranges (`10.49.0.0/16`, `172.29.0.0/16`), and nothing another device has too. So a device that
  somebody has taken over can't widen anybody's rights.
- **Two devices that share a HaLow board with the same address** are named here; the server approves neither route until one link is changed.
- **Not covered yet:** USB link subnets (a phone's link to a board, `10.48.x`) and the boards' own LAN subnets.

## API

| Method, path | Role | Does |
|---|---|---|
| GET `/addressing` | V | The plan (`{ enabled, pool, blockPrefix }`), each SegAP device's block and networks with what is wrong with each (outside its block, overlapping another device's network). |
| PUT `/addressing` | A | `{ enabled, pool }`: turning it on (or changing the pool) gives out blocks and renumbers every connected device; answers like `/addressing/renumber`. |
| POST `/addressing/renumber` | A | `{ deviceId? }`: renumbers one device (or every connected one): per device `renumbered`, `unchanged`, `pending` (offline) or `failed`, with the networks moved. |

Audit: `addressing.update`, `addressing.renumber`.
