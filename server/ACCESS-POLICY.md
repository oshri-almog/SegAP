# SegAP access policy: design

One access policy for the whole fleet. It says who may reach what across every SegAP network (on phones and
OpenWrt routers), the HaLow boards on their USB, the tailnet and the internet, optionally limited to protocols
and ports. The server keeps it, checks it, shows what it would change, and then applies it: each phone's and
router's configuration gets its share of the rules, and a SegAP-managed block of the tailnet policy file gets
the Tailscale part.

## Decisions (2026-12-24)

| Question | Decision |
|---|---|
| Tailscale | The server edits the tailnet policy file through the Tailscale API, only inside a block it manages; it validates, shows a diff before saving, keeps everything else as it is, and can roll back. The API credential needs the `policy_file` scope. |
| Rule detail | Networks, single devices (by MAC), tailnet users, groups and tags, the internet and HaLow boards; optionally limited to protocols and ports. No time schedules. |
| Scope | One fleet-wide policy; the server compiles each device's share. |
| Phones | Phones and routers in the same round. The app part ships in a new app version, tested on the S10 and released after the car test. |

## The policy

```json
{
  "rev": 7,
  "sets": {
    "printers": ["client:0e:5e:a1:00:00:10", "tag:printer"],
    "family":   ["group:family"]
  },
  "rules": [
    { "id": "r1", "name": "Kids may print", "action": "allow",
      "src": ["network:Kids"], "dst": ["set:printers"], "ports": ["tcp:631", "tcp:9100"] },
    { "id": "r2", "name": "Family reaches home", "action": "allow",
      "src": ["set:family"], "dst": ["network:Home"], "ports": ["*"] },
    { "id": "r3", "name": "No IoT to the tailnet", "action": "deny",
      "src": ["network:IoT"], "dst": ["tailnet"], "ports": ["*"] }
  ],
  "tailnet": { "manage": true }
}
```

### Targets

| Target | Means |
|---|---|
| `network:<name>` | Every SegAP network with that name, on every phone and router. |
| `network:<device>/<id>` | One network on one SegAP device (`<device>` is the device id, `<id>` the network's id, `g1`...). |
| `client:<mac>` | One client device, by its Wi-Fi MAC, on whichever SegAP network it joins. The server's client list names it. |
| `segap:<device>` | A SegAP phone or router itself: its gateway services (DNS, the board API...). As a destination also the HaLow boards that an ESP32 device offers to the tailnet (`shareBoard`): who may open the device's page may open theirs. |
| `board:<serial>` | A HaLow board on a SegAP device's USB: its link and the subnets behind it (the HaLow network). From elsewhere: the board's own address, when its device offers it (`shareBoard`). |
| `internet` | Anything reached through an uplink that isn't a private, tailnet or SegAP address. |
| `tailnet` | The whole tailnet (`100.64.0.0/10`). |
| `user:<login>`, `group:<name>`, `tag:<name>`, `autogroup:<name>` | Tailnet identities, as in Tailscale's policy. On SegAP devices they resolve to the tailnet addresses of the matching machines (from the Tailscale API). |
| `host:<ip or cidr>` | An address or subnet anywhere. |
| `set:<name>` | A named list of targets from `sets`. |

### Ports

`*` (everything), `tcp:<port or range>`, `udp:<...>`, `tcp+udp:<...>` (both), `icmp`. A rule with several
entries matches any of them. Ports are destination ports.

### Meaning

- **Order:** rules are checked top to bottom; the first rule that matches a new connection decides (allow or
  deny). Replies of an allowed connection always pass.
- **No match:** what the network's own settings allow today: *can reach*, *internet*, *tailnet access*, *devices
  see each other*. The policy adds exceptions on top: an allow opens what the settings close, a deny closes what
  they open. Turning every rule off leaves every network as it is configured on its device.
- **Inside one network:** devices on the same Wi-Fi network reach each other through the access point, not through
  SegAP's firewall, so a rule can't filter between them by port; *devices see each other* decides (all or nothing).
  A rule whose source and destination are on the same network is reported as a warning and skipped there.
- **Tailscale has no deny:** its policy only grants. A deny rule is enforced on SegAP devices only (where they
  forward the traffic); the server warns when a deny rule names the tailnet and something in the tailnet policy
  outside SegAP's block may still allow it.
- **ESP32 devices** don't enforce the policy (no cap `acl`). A network there can have several subnets (one per radio or port, in
  `router.segments`): all of them count as the network in the tailnet's grants and in other devices' shares, and the policy is
  applied again when they change. What goes through the device follows its networks' own settings and the grants only; a
  deny rule doesn't hold there, and the check says so.
- **The router's LAN** stays out of reach of SegAP networks whatever the rules say (an invariant of SegAP on
  OpenWrt).

## Compiling

### A device's share

For each SegAP phone and router the server keeps the rules that start or end on that device: a source or a
destination among its networks, its clients, its boards or itself. Everything is resolved to that device's own
terms, in order, into the `acl` key of its configuration:

```json
"acl": {
  "rev": "3f2a9c01b7de",
  "rules": [
    { "id": "r1", "action": "allow",
      "src": [{ "group": "g3" }],
      "dst": [{ "group": "g1", "mac": "0e:5e:a1:00:00:10", "ip": "192.168.10.50" }, { "tailnet": "100.101.1.7/32" }],
      "proto": "tcp", "ports": ["631", "9100"] }
  ]
}
```

| Local selector | Means on the device |
|---|---|
| `{"group": "g1"}` | The whole network g1 (its bridge / interface). |
| `{"group": "g1", "mac": "..."}` | One client of g1, by MAC (as a source), with its fixed or last-leased IP when known (`ip`, as a destination). |
| `{"link": "l1"}` | The USB link to a HaLow board and the board's own subnet. |
| `{"link": "l1", "cidr": "..."}` | A subnet behind that board. |
| `{"self": true}` | The device itself (input). |
| `{"internet": true}` | Out through an uplink, not to a private, tailnet or SegAP address. |
| `{"tailnet": "<cidr>"}` | Tailnet addresses (`100.64.0.0/10` for the whole tailnet). |
| `{"cidr": "<cidr>"}` | Any other address. |

One policy rule can become several device rules (one per protocol); a rule with no part on a device is left out
of that device's share. The device's configuration revision changes only when its share changes.

### Routers (segapd and the lite edition)

Each device rule becomes fw4 `rule` sections named `segap_acl_<n>`, in order. fw4 reads every `rule` section
before any `forwarding` (fw4.uc), so in a zone's forward chain the policy comes before SegAP's *can reach*
forwardings and the zone's default reject: an allow (`target ACCEPT`) opens a flow the settings close, a deny
(`target REJECT`) closes one they open.

- A network is its zone `sg_<id>`, a USB link its zone `su_<id>`, the internet the uplink zones SegAP already
  forwards to; the tailnet is `dest '*'` with `dest_ip` (SegAP's tailnet access is a rule out to `tailscale0`).
- A client as a source is `src_mac`; as a destination its `dest_ip` (its fixed IP, else an fw4 ipset
  `segap_acl_c<n>` that segapd keeps filled from the DHCP leases, as it does for its anti-spoofing sets).
- `self` is an input rule (`src` zone, no `dest`).
- Ports: `proto`, `dest_port`; `icmp` is `proto icmp`.

### Phones (the app's engine)

Only the root engine has a firewall (`mh_engine.sh`, iptables, IPv4); the Shizuku engine can't enforce a policy,
and the server shows that on such a phone's page and in the apply preview.

- **Where:** two new chains, rebuilt live by `mh_engine.sh acl <cfg>` (atomic: build `*_n`, hook, drop the old,
  rename), without restarting the hotspot. `mh_ACL` is jumped to from `mh_FWD` right after the anti-spoof check
  (`mh_SRC`) and before the network rules (`mh_XG`, internet, tailnet); `mh_ACLIN` from `mh_IN` after `mh_SRC`,
  for `self`. USB links keep their own chains (`mu_FWD`, first in FORWARD): rules about a board go into
  `mu_ACL`, jumped to from `mu_FWD` before its reach rules.
- **Rules:** an allow becomes an ACCEPT for the forward direction and an `ESTABLISHED,RELATED` ACCEPT for the
  replies (the way `mh_XG` handles *can reach*), so no connection mark is needed; a deny is a DROP. A client as a
  source is `-m mac --mac-source` with its network's subnet; as a destination its IP (fixed, else its current
  lease: the engine knows them, and rewrites the chain when a client connects). Ports use `-p tcp/udp --dport`
  (one rule per port or range, no `multiport`, which the phones may lack). The internet is `! -o <AP>` minus
  private and tailnet destinations; the tailnet is `-o tun+`.
- **From the tailnet into a network:** normally the phone sees that traffic only after its shared-subnet node
  translated it (`198.18.N.2`), so it can't tell tailnet sources apart: such rules are enforced by the tailnet policy
  (the Tailscale part below), and the phone applies only their network side: a deny of one tailnet machine closes the
  network to the whole tailnet, an allow of one opens it to every machine the tailnet policy lets in.
  A device whose kernel has no network namespaces (car head units; `TSMODE=main` in the engine's status) runs that node
  in its own network and sees the tailnet's real addresses. There a rule applies to exactly the address it names
  (`100.64.0.0/10`, the whole tailnet, includes what is behind its subnet routers), as on a router, and only to
  connections opened from the tailnet (connection mark `0x200000`). The tailnet policy still applies before it.
- **The app:** `acl` is parsed and saved like the other keys (it is dropped today), written only when it has rules
  (so a phone's configuration revision doesn't change until it gets a share), left out of "needs Apply"
  (`normalized()`), and applied live after `config.put` and at every hotspot start.

### What devices report

A device that enforces `acl` announces the capability `acl` in its `hello` (segapd from this version, the app
from its next version); the server sends a share only to such devices and shows the others as *not enforced*.
Its status report (telemetry) carries what it applied:

```json
"acl": { "rev": "3f2a9c01b7de", "rules": 4, "applied": true, "skipped": ["r1#2: no fixed IP or lease for 0e:5e:a1:00:00:10 yet"], "error": "" }
```

`skipped` lists device rules it couldn't apply (and why); `error` is set when nothing could be applied. The phone's
Shizuku engine reports `applied: false, error: "no firewall"`.

### The share's rules in full

- `rev`: a short hash of the share's rules (12 hex digits), so a device's `rev` changes only when its share does.
- A rule: `id` (the policy rule's id, `#n` for its parts), `action` (`allow` / `deny`), `src` and `dst` (lists of
  selectors: any source to any destination), `proto` (`any`, `tcp`, `udp`, `tcp udp`, `icmp`) and `ports` (for
  tcp/udp; ports and ranges such as `8000-8100`; empty means all ports).
- A selector has exactly one kind: `group` (with an optional `mac`), `link` (with an optional `cidr`), `self`,
  `internet`, `tailnet` (a CIDR) or `cidr`. `mac` is lowercase with colons. A device skips (and reports) a rule
  that names a network or link it doesn't have, or a pair it can't enforce (the internet or `self` as a source).

### The tailnet policy file

The server keeps a block of grants in the tailnet's policy file, between two comment lines inside its `grants`
array, and touches nothing else:

```hujson
"grants": [
  // >>> SegAP access policy rev 7 (managed by the SegAP server: changes here are replaced)
  {"src": ["group:family"], "dst": ["192.168.10.0/24"], "ip": ["*"]},
  {"src": ["100.101.1.7"], "dst": ["tag:printer"], "ip": ["tcp:631", "tcp:9100"]},
  // <<< SegAP access policy
  ...the tailnet's own grants...
],
```

- **What goes there:** every allow rule with a tailnet side. A SegAP network as a destination is its subnet (only
  networks shared into the tailnet, *share subnet*, are reachable: otherwise a warning); a client is its fixed IP;
  a SegAP network or client as a source is the tailnet address its traffic leaves from (the phone's or router's
  own node, or the network's own node). Ports become `tcp:631`, `udp:53`, `icmp:*`, or `*`.
- **Deny rules** add nothing (Tailscale only grants); SegAP devices enforce them where they forward the traffic.
- **Writing:** read the policy (HuJSON, with its ETag), replace the block (or add it, and a `grants` array if
  there is none), validate it with the Tailscale API, show the diff, then save with `If-Match` on that ETag: a
  policy changed meanwhile is read again, never overwritten. The previous block is kept for a rollback, which
  puts it back the same way (the tailnet's own edits since then stay).
- **Credential:** the API credential needs the `policy_file` scope (OAuth) or an access token of an admin. Without
  it the server shows the block for copying instead.
- **Tailnet names:** users, groups and tags come from the policy file (`groups`, `tagOwners`) and the device list;
  on SegAP devices they resolve to the tailnet addresses of the matching machines.

## The server

### Storage (migration 016)

- `access_policy_revisions`: every saved policy (`policy jsonb`, comment, user, time). The current one is the
  latest.
- `access_policy_state` (one row): the applied revision and when, the tailnet block's last ETag, its text, the
  previous block (rollback) and the last tailnet result.
- `device_acl`: per SegAP device, its current share (`share jsonb`, its `rev`), the `rev` pushed and when, the last
  push error, and what the device reported (`status jsonb`).

### API (admins edit and apply; viewers and operators read)

| Method and path | Does |
|---|---|
| `GET /api/v1/policy` | The current policy, its revision, the applied revision, the tailnet status. |
| `PUT /api/v1/policy` | Saves a new revision (`{policy, baseRev, comment}`); 409 if `baseRev` is stale. Nothing is applied. |
| `POST /api/v1/policy/check` | Validates a policy and compiles it: problems, warnings, each device's share and whether it changes, the tailnet block and its diff. |
| `POST /api/v1/policy/apply` | Applies a saved revision: pushes each device's share (devices offline get it when they reconnect) and writes the tailnet block; answers per device and for the tailnet. |
| `POST /api/v1/policy/test` | Who-reaches-what: for a source, a destination and a port, the deciding rule and where it is enforced. |
| `GET /api/v1/policy/targets` | What rules can name: networks (by name, with their devices and subnets), clients, boards, tailnet users, groups, tags and machines. |
| `GET /api/v1/policy/revisions`, `.../revisions/:rev` | History. |
| `POST /api/v1/policy/rollback` | Saves an older revision as the newest (then apply it). |
| `POST /api/v1/policy/tailnet/rollback` | Puts the previous tailnet block back. |

Every change is audited (`policy.save`, `policy.apply`, `policy.rollback`, `policy.tailnet.write`).

### Applying to devices

A device's share goes in through its configuration (`config.put`, like an admin's edit): the server takes the
device's latest configuration, sets `acl`, and pushes it with the latest revision as `baseRev`. A device whose share
didn't change isn't touched. A device offline at apply time gets its share at its next `hello` (the server compares
the share's `rev` with the device's). The share never changes anything else in the configuration, and the
configuration editor shows `acl` as read-only (managed by the access policy).

### The page

*Access policy* (top level): the rules in order (drag to reorder, switch off, duplicate), each with its source,
destination and ports chosen from the targets; the named sets; **Check** (problems, warnings, per-device and
tailnet preview with the diff); **Apply**; the history with rollback; and a *Test access* box (from, to, port →
allowed or denied, by which rule, enforced where). Each device's page shows its share and what it reported.
