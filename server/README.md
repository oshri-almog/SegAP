# SegAP management server

**[Live demo](https://oshri-almog.github.io/SegAP/)**: this UI with fictional data, running entirely in your browser.

Manage many SegAP devices (phones with the SegAP app, and routers with SegAP on OpenWrt) and the HaLowRouter
networks behind them from one web UI: configuration with history and rollback, live status, diagnostics, and
statistics. Self-hosted with Docker, reachable **only
over your tailnet**. For this server's own Tailscale settings there is also a local console on the Docker host,
off until you start it.

- Design and roadmap: [DESIGN.md](DESIGN.md)
- Device (phone or router) ↔ server protocol: [PROTOCOL.md](PROTOCOL.md)
- REST API used by the web UI: [API.md](API.md)

Status: **Phase 1 (preview)**: devices, nodes, configuration, users and roles, audit log, telemetry and
charts, and this server's Tailscale settings (*Admin → Tailscale*). Maps and signal-by-location analysis are
Phase 2.

## Requirements
- A machine that runs Docker (Linux, or Docker Desktop on Windows/macOS), 2 GB RAM, a few GB of disk.
- A Tailscale account, with the phones on the same tailnet (the Tailscale app on each phone), and **HTTPS
  certificates** turned on for the tailnet (step 1 below).
- SegAP with the management agent on each phone (Phase 1 preview build).
- Optional: a Tailscale **OAuth client**, so that *Admin → Tailscale* can act in the admin console and the server
  can log itself back in ([Tailscale API access](#tailscale-api-access)).

## Setup

1. **HTTPS certificates.** In the Tailscale admin console → *DNS*: MagicDNS on, and *HTTPS Certificates* →
   *Enable*. The same page shows the tailnet's DNS name (`tailXXXX.ts.net`). The server's address will be
   `https://<machine name>.<tailnet DNS name>`, e.g. `https://segap-mgmt.tailXXXX.ts.net`. Certificates are
   public: the machine name and the tailnet DNS name appear in Certificate Transparency logs.
2. **Configuration.** In this folder:
   ```sh
   cp .env.example .env
   openssl rand -base64 32     # paste as MGMT_SECRET_KEY
   ```
   Fill in `POSTGRES_PASSWORD` (e.g. another `openssl rand -base64 32`: the server gets it as `PGPASSWORD`, not
   inside a URL, so `/ + =` are fine), `MGMT_SECRET_KEY` and `MGMT_PUBLIC_URL`
   (`https://segap-mgmt.<tailnet DNS name>`, where `segap-mgmt` is `TS_HOSTNAME`).
   **Leave `TS_AUTHKEY` empty**: the server logs in with a link (step 4). A key there that has expired or was
   revoked makes the tailscale container fail at every start.
   **Keep a copy of `MGMT_SECRET_KEY`**: without it the stored Wi-Fi and board passwords and the stored Tailscale
   credentials cannot be read.
3. **Start.**
   ```sh
   docker compose up -d --build
   ```
4. **Log the server in to Tailscale.**
   ```sh
   docker compose exec server node api/dist/tools/tscheck.js
   ```
   One of its lines reads `state: NeedsLogin: log in at https://login.tailscale.com/a/…`; the same link is in
   `docker compose logs tailscale`. Open it in a browser and sign in with your Tailscale account, the tailnet's
   owner or an admin (the machine then belongs to that user, until you tag it). If the tailnet has device
   approval on, approve the machine under *Machines* (tscheck says `NeedsMachineAuth` until then). Run tscheck
   again: `state: Running (…)`. If the link has expired, run `docker compose restart tailscale` and tscheck again:
   each start of the tailscale container makes a new link.
5. **Check the address.** tscheck's line `MGMT_PUBLIC_URL matches the HTTPS address` must say `yes`. If it says
   `no` (for example the name was taken, so Tailscale called the machine `segap-mgmt-1`), set `MGMT_PUBLIC_URL`
   in `.env` to the address it shows and run `docker compose up -d`.
6. **First admin.**
   ```sh
   docker compose logs server | grep "setup token"
   ```
   Open `MGMT_PUBLIC_URL` from a device on the tailnet. It shows *Set up* while there are no users: paste the
   setup token and create the admin account.
7. **Add a phone or a router.** *Admin → Enrollment → New code*. On a phone, scan the QR code with the camera
   (it opens SegAP), or in SegAP open *Management server* and type the server URL and the code. On a router
   (SegAP on OpenWrt, logged in to the tailnet), use the *Router (OpenWrt)* tab: run its one-line command over SSH
   (`segapd ctl mgmt_enroll '{"server":"…","code":"…"}'`), or enter the server address and code in LuCI →
   *SegAP → Management*. The device appears under *Devices* within seconds.
8. **Keep the server on the tailnet.** Its Tailscale key expires (180 days after login, by default), and the
   server then drops off the tailnet until it logs in again. Turn key expiry off for it: in the admin console
   (*Machines* → the server → ⋯ → *Disable key expiry*), or in *Admin → Tailscale* once it has
   [Tailscale API access](#tailscale-api-access). With an OAuth client the server can also log itself back in.

**Alternative: set up on the local console first.** After step 3, start the [local console](#local-console)
and create the first admin there, with the setup token from step 6. In *Admin → Tailscale* log the server in:
open the login link, use an auth key once, or paste an OAuth client under *Tailscale API access* and choose
*Log in with the OAuth client*. That last way makes the server tag-owned (`tag:segap-mgmt`), so do step 1 of
[Tailscale API access](#tailscale-api-access) first. Then stop the console and continue with step 5 (step 6 is
done).

## Installing the UI as an app (Android)
The UI installs as an app from Chrome (a PWA):
1. On the phone, turn Tailscale on (the Tailscale app, signed in to the same tailnet).
2. In Chrome, open the server's HTTPS address, `https://<machine name>.<tailnet DNS name>` (`MGMT_PUBLIC_URL`).
3. Chrome's menu (⋮) → *Install app* (on some versions *Add to Home screen* → *Install*). The app then opens
   from its own icon, without the browser's address bar.

- Installing needs HTTPS. `tailscale serve` provides it with the server's `*.ts.net` certificate (setup step 1).
  An `http://` address or a bare Tailscale IP offers no install.
- `MGMT_PUBLIC_URL` must be exactly that HTTPS origin: `https://`, the full machine name with the tailnet DNS
  name, no port, no path. Enrollment links and QR codes use it, and admins see a warning when it differs from
  the server's address.
- The app belongs to the address it was installed from. When the machine name changes (a rename, or a new
  machine that could not take its old name back), set `MGMT_PUBLIC_URL` to the new address, run
  `docker compose up -d`, remove the old app and install it again from the new address.
- It keeps nothing offline: every page and all data come from the server. When the server cannot be reached
  (Tailscale off on the phone, or the server logged out of Tailscale), it shows "Can't reach the SegAP management
  server" instead of the browser's error page.
- Keep the server logged in: once its key expires, the app cannot reach it. Turn key expiry off for the server's
  machine (setup step 8; tagging the server also turns it off), or let it log itself back in
  ([Logging back in automatically](#logging-back-in-automatically)).
- Don't install the local console (`http://127.0.0.1:…`) as an app: the browser may offer it, but that app stops
  working as soon as the console is stopped. On a loopback address the UI registers no service worker, and removes
  one an earlier visit left there.
- Chrome or Edge on a computer offer the same install, from the icon in the address bar.

## Roles
| Role | Can |
|---|---|
| viewer | see everything except passwords |
| operator | also change configurations, start/stop hotspots, run diagnostics, reboot units, run bulk actions and *Sync now* of config sets |
| admin | also see passwords, manage users, enrollment codes, devices and server settings, the Tailscale settings, config sets and which set each device and site follows, and log routers' per-network Tailscale nodes in and out |

Every change is in *Admin → Audit log*.

## Devices: phones and routers
*Devices* lists the enrolled SegAP devices, with a *Type* column and filter: **Phone** (the SegAP app on Android)
or **Router** (SegAP on OpenWrt, e.g. a GL.iNet GL-MT1300). Both have the same pages: overview, configuration
(with history and rollback), statistics and diagnostics. A router's pages differ where a router does:
- **Overview:** the router (model, OS, architecture, uptime, free memory and flash, SegAP's storage card, its fixed
  position) instead of battery, Android and root; its radios and uplinks; and *Tailscale per network*, the
  Tailscale node SegAP runs for each network with an exit node or a shared subnet (its state, exit node, subnet
  approval; admins see its login link and QR code).
- **Configuration:** the bands (2.4 GHz, 5 GHz or both), the 5 GHz channel and width, each network's uplink
  (automatic, one of the router's uplinks, or an RC32 that is an internet source) and whether it may fall back to
  the main route, and a *Router* tab with its position (typed or picked on a map) and SegAP's storage. The
  phone-only settings (radio interface, Wi-Fi mode, MAC address, engine) are hidden, and the checks are the
  router's.
- **Topology and Map** draw routers with a router icon (a router has no GPS: it is placed at the position set in
  its configuration).

**Logging a network's Tailscale node in.** With [Tailscale API access](#tailscale-api-access) through an OAuth client
that can create keys (Keys → Auth Keys, write), the server logs a router's network nodes in **automatically**: when
one waits for a login, it creates a single-use, pre-approved key that expires after an hour and sends it to the
router (once per wait; after a failure again after 1, 5, 15 and 60 minutes). The keys carry the *Tag for SegAP
network nodes* (*Admin → Tailscale → SegAP network nodes*): by default `tag:segap-node`, so **add `tag:segap-node` to
the OAuth client's tags** (and to tagOwners in your access policy), or choose another tag there. Without one the server
creates no keys: it never gives router nodes its own `tag:segap-mgmt` by itself (you may choose it, with a warning:
the nodes then share the server's identity in your policy). Keys go only to routers (as enrolled), for networks of
their configuration that have a node, one at a time and at most 6 an hour per router. Automatic login is on for
each router and switches off on its page. On the router's page admins can also *Log in
automatically* by hand, *Log in with a one-off key* (pasted from the admin console), or *Log out* (automatic login
then leaves that network alone until it is logged in again). *Create a one-off login key* (on the router's page and
in *Admin → Tailscale*) shows a key once, e.g. to paste into LuCI before the router is connected to this server.
Keys are never stored or logged.

## Access policy
One policy for the whole fleet says who may reach what: SegAP networks (by name, on every phone and router, or one
network on one device), single devices on them (by MAC), HaLow boards, the tailnet's users, groups and tags, and
the internet, optionally limited to protocols and ports. Rules are checked in order and the first that matches
decides; where no rule matches, each network's own settings (*can reach*, *internet*, *tailnet access*, *devices
see each other*) decide as before. The design is in [ACCESS-POLICY.md](ACCESS-POLICY.md).

- **Edit:** *Access policy* (left menu) → *Add rule*; *Save* keeps a new revision and changes nothing on the devices.
- **Check:** shows problems, warnings, what each phone and router would get and whether it enforces it, and the
  tailnet block with a diff; Tailscale validates the block first.
- **Apply** (admins): each device gets its share through its configuration (a revision "access policy rev N");
  devices offline get it when they reconnect. Routers enforce it from SegAP for OpenWrt 0.9.0; phones from the
  next app version (rooted engine only: the Shizuku engine has no firewall).
- **Tailscale:** with *Manage the tailnet's rules* on, the server keeps a block of grants in the tailnet policy file
  between two comment lines in its `grants` list, and leaves the rest as it is. It needs an OAuth client with
  *Policy File: Write* (see [Tailscale API access](#tailscale-api-access): an existing client's scopes can't be
  changed, so create a new one with the same scopes plus that one, paste it, then delete the old one). Tailscale
  can only allow, so deny rules are enforced on SegAP devices only.
- **Undo:** *History* → *Roll back* saves an older revision as the newest (then *Apply*); *Put the previous tailnet
  block back* restores the block as it was before the last write.
- **Test access:** asks who reaches what (from, to, port) and answers with the deciding rule and where it is
  enforced.

## Address plan
With the address plan on, every SegAP network on every phone and router gets a subnet no other SegAP network uses,
so networks can be shared into the tailnet and named by access-policy rules without colliding (the app's built-in
subnets, 192.168.10.0/24 and so on, are the same on every device). Design: [ADDRESS-PLAN.md](ADDRESS-PLAN.md).

- **Turn it on** (admins): *Admin → Settings → Address plan* → pool (default `10.192.0.0/12`) → *Turn on*. Each
  device gets a block of eight `/24` subnets, and every connected device's networks move into its block at once: their
  devices reconnect with new addresses (a phone's hotspot restarts). Devices offline move when they connect.
- **New networks** created on a phone or router (from the next app version and SegAP for OpenWrt 0.9.0) or in the
  configuration editor take the next free subnet of the device's block.
- **Check:** the page lists every network with what is wrong with it (outside its block, overlapping another SegAP
  network); *Renumber now* fixes one device or all.
- A network shared into the tailnet advertises its new subnet: approve it in the Tailscale admin console (*Machines*
  → the network's node → *Edit route settings*).

## Global config
*Global config* (left menu) configures many phones, routers and HaLow units at once. Its three tabs are *Config
sets*, *HaLow networks and meshes* and *Bulk actions*. Design: [CONFIG-SETS.md](CONFIG-SETS.md).

- **Config sets.** A set holds hotspot profiles, networks, client controls, schedules, radio and app defaults, and
  settings for HaLow units. One set is the **default** (badge *default*). A device or unit follows the set chosen on
  its page, else its site's set, else the default. It keeps its own profiles and networks; the set's are added, and a
  change made on the device to one of them is put back at the next sync (status *drift*).
  - *New set* (admins) makes one, empty or as a copy of another. In the list, the *⋯* menu has *Make default* and
    *Delete* (not for the default set). Click a set to open it.
  - A set's tabs: *Hotspot profiles* (Wi-Fi name with `{device}`, `{mac4}` and `{site}`, previewed for the set's
    devices; *Profile in use on every device*), *Networks* (*Generate at save* makes a random password; a masked one
    is kept), *Clients* (blocked MACs, fixed addresses by host number 2-99 or 201-254), *Schedules* (with each one's
    state now), *Radio & app* (each value *Device's own* or forced), *HaLow units* (*Add a setting*; the HaLow
    network's keys, hostnames, passwords and mesh keys are not offered), *Members* (each device's and unit's status,
    *Sync now* and *Sync selected*) and *History* (*View*, *Roll back*).
  - Edits stay in a draft: *Review changes* shows what saving does on each device and unit, then *Save and apply*
    stores a new revision and sends it to every member (offline ones get it when they come back). If someone saved
    first, *Reload (discard my edits)*.
  - On a device's page the *Config set* card chooses its set (admins) and has *Sync now*. In its configuration the
    set's items are marked *From set …* and can't be changed there. A unit's page has the same card, with the mesh
    it is in. *Admin → Sites* has a *Config set* column for each site (*Default set* when none). The set's HaLow
    settings reach its units by a job, two units at a time: *Jobs* lists it as *Config set <name> rev <n>*, started
    by the system (or by whoever pressed *Sync now*).
- **HaLow networks and meshes.** Each access point network with its stations (*Change* opens the network job), and
  the meshes. *New mesh* (admins) makes one: a mesh's *Settings* (region, channel, mesh ID, password, subnet, TX
  power, *Restrict peers*), *Members* (*Add units*: only RC32 units can mesh; each a gateway with its number and
  priority, or a point with its gateway choice), *Plan* (each unit's role, address, pool and what changes) and
  *Live* (what each unit reports; operators may *Use gateway* 1-4 or *Auto* on a point, until it restarts). *Save*
  keeps a revision; *Apply…* asks you to acknowledge the guard rules the change hits, then starts one job (points
  first, gateways last; everything goes back by itself if a unit fails) and links to it: *Jobs* shows its units as
  Gateway and Point. When every member already runs the plan it says *Nothing to change: the mesh is applied*.
- **Bulk actions** (operators and admins). Pick a config set, a site, devices and units, optionally only phones or
  routers, then an action (start, stop or restart the hotspot, use a profile, turn a network on or off, read the
  configuration, sync with the set, restart or re-read HaLow units) and *Run…*. The confirm names how many devices
  and units it reaches; the results list each one as done, skipped, offline or failed.

Viewers read everything here; operators also sync, run bulk actions and use *Use gateway*/*Auto*; admins change
sets, meshes and who follows which set.

How it behaves (API: [API.md](API.md#global-configuration-config-sets-schedules-bulk-actions)):
- Each network of a set gets a subnet on each device: from the device's address-plan block when the plan is on, else
  a free `192.168.N.0/24`. A device's own network with the same name is taken over (it keeps its subnet).
- A change pushed to a phone whose running hotspot can't apply it live restarts the hotspot once; a router applies at
  once; a network a schedule only switches on or off is switched live, without a restart.
- A device that refused the set (or a problem, such as more than 8 networks or two networks with one password) shows
  *failed* with the reason and is tried again on *Sync now*, or when the set or the device's configuration changes.
- A device that follows no set any more keeps the set's profiles and networks as its own.
- *History* → *Roll back* saves an older revision as the newest and syncs it.

### HaLow meshes and units in config sets
*Global config → HaLow* (CONFIG-SETS.md, API.md "HaLow meshes and units in config sets"):
- *HaLow networks*: each access point with its stations, and each mesh.
- *Meshes*: an 802.11s mesh of RC32 units (Heltec backend; a XIAO has no mesh) with up to 4 gateways, planned by the
  server: the gateways' numbers, addresses (.1-.4 of the mesh's /24) and DHCP pools, the points' gateway choice, and
  optionally which units peer with which. A unit is in one mesh at most. *Apply* changes every member in one job, the
  points first and the gateways last, each with a revert timer: the server confirms only once every member is back
  with the change, and if anything fails every member goes back by itself. The live view shows each member's role, the
  gateways it hears and the one it uses; on a point *Use gateway* (until it restarts) or *Auto*. Paired units only
  (signed management): pair every member first.
- *Config sets* reach HaLow units too: a set's HaLow unit defaults (key paths, the template rules) go to every unit that
  follows the set (the default set, its site's or its own; on the unit's page) in jobs of 2 units at a time, started by
  the server, each change with a revert timer. A change made on the unit itself is put back at the next round (every 5
  minutes); a change a unit refused is not tried again until the set changes or someone clicks *Sync now*. The keys a
  unit's mesh owns (its HaLow network, LAN, DNS proxy) are left to the mesh.

## Managing HaLowRouter units
The phone relays the server's calls to the units. The RC32 on the phone's USB is always reachable. The phone
needs a route to the other units of its HaLow network: list their network under *Networks behind the RC32* on the
phone's USB link (in "Phone is the router" mode, with NAT off on the RC32's HaLow LAN).

**HaLowRouter 1.9: signed management.** A unit on 1.9 is managed with a key of its own (HaLowRouter
`docs/MGMT.md`): every call is signed and every answer checked, from any address, with remote admin off, and
passwords never cross the network in clear. An admin pairs each unit once in the *Management* card on its page
(*Overview*), through a phone an admin approved for it: the RC32 on a phone's USB any time (or *Prepare over USB*,
which also sets a new admin and rescue AP password and automatic updates), a station over HaLow within 30 minutes
after it booted on 1.9 (it needs a non-default admin password, set on the unit's page as its login, and non-default
HaLow credentials). The phone (or router) must run a SegAP that relays signed calls. Then:
- *Configuration*: edit field by field (the unit firmware's own settings) or as JSON (*Advanced*). A save sends only
  what changed; *Check* asks the unit's own validator first. A change that can cut the unit off (its HaLow radio,
  BASEs, uplinks, login, hostname, sharing, USB…) needs each warning acknowledged and goes with a revert timer: the
  unit goes back by itself unless the change is confirmed, which the server does once it reads the change back (or
  an operator does, with *Confirm*; *Revert now* goes back at once).
- *Actions*: every action of the unit's web UI, firmware install of a chosen version (reinstall or downgrade with
  *force*), with a verify window that rolls back an image that is not kept; factory reset for admins only.
- *Jobs* (several units at once, followed step by step on their own page, surviving a restart of the server):
  - *Change the HaLow network…* (an access point's channel, width, region, SSID, password, HaLow LAN): every station
    the AP lists must be paired and is in the job. The stations change first with a longer revert timer, the AP last
    with a shorter one; the server confirms only once every unit is back with the change, the AP first. If anything
    fails, nothing is confirmed and every unit goes back by itself. Use it to move off HaLowRouter's default HaLow
    password (*generate a random one*) once every station is paired. A new HaLow LAN also updates the phone's
    *Networks behind the RC32*.
  - *Templates*: saved settings (key paths) applied to chosen units in waves, each change with a revert timer; a
    failed wave stops the job.
  - *New passwords* (admins): a random admin and rescue AP password per unit, kept encrypted by the server.
  - *Firmware rollout*: one unit at a time per access point, its stations first and the AP last; a new firmware is
    kept only once the unit is back healthy on it, and the first failure stops the rollout. From the release channel (the
    units download it) or from a server image (below).
- *Firmware images* (HaLowRouter 1.10): admins upload HaLowRouter images (.bin, 8 MiB at most) to the server, or import a
  release's images from GitHub once (checked against its SHA256SUMS.txt), so units without internet are updated from the
  server. The server reads the board an image is for from the image itself and never sends it to another board. Install one
  on a unit's page (*Actions*, *Install a server image*) or roll it out (*Jobs*, *Firmware rollout*, *From a server image*):
  the server hands the image once to the phone or router the units are reached through (its SegAP must hold images), which
  uploads it to each unit, signed; the unit checks its length and SHA-256 before it switches, and boots it on trial: kept
  once it is back healthy, else it rolls back by itself. Images are kept in the database (see [Data and retention](#data-and-retention)).
- Units the phone can't reach by address (its HaLow LAN not routed, NAT on) are reached through the USB RC32's tunnel
  when its firmware has one (HaLowRouter 1.10): the unit's page says "through" that RC32.

**Before 1.9** a unit beyond the USB RC32 answers admin calls from its uplink side only when **remote admin** is on
(*System* page of the unit; meant for bench units). Otherwise it is shown read-only, with the reason: its links,
battery and role still appear (from the USB RC32's network-wide client list).
Set a unit's admin login on its page when it is not the default `admin` / `admin`.

The server reads and changes a unit only through a phone **approved** for it: the first phone that reached the
unit, a phone an admin approved on the unit's page, and the phones of the unit's site or of an approved phone's
site. One phone with its own boards and their HaLow network needs nothing more. With several phones that see the
same units, put them in one site (*Admin → Sites*, then each phone's site); otherwise a unit stays with the phone
that reached it first while that phone is online and reaches it (reported the unit within 3 minutes, or within 3
telemetry intervals when the interval in *Admin → Settings* is longer), changes through another phone are
refused with a message that says what to do, and a link between two units that different phones reached first
is not recorded while both phones report them. A phone enrolled again is a new phone: remove its old entry under
*Devices*; a unit no other phone is approved for then approves the phone it is reached through at its next
report.

## Tailscale settings
*Admin → Tailscale* (admins only) shows and changes how this server is on the tailnet:
- **This server**: whether it is logged in, its machine name, HTTPS address, Tailscale IPs, key expiry, owner (a
  user, or tags), tailnet and Tailscale version. While it is logged out: the login link with a QR code, *Get a
  new link*, and logging in with the OAuth client, the stored auth key or an auth key used once. While it waits
  for approval: *Approve now*. While Tailscale is turned off on it (`tailscale down`): *Turn Tailscale on*. While
  it is logged in: *Rename…*, *Turn off key expiry*, *Tag this server…* and *Log out…*.
- **Tailnet devices**: the tailnet's machines with online or last seen, Tailscale IP, OS, key expiry, this
  server's connection to each (direct, peer relay or relay) and the enrolled phone each belongs to. With
  [Tailscale API access](#tailscale-api-access) it lists every machine, also those waiting for approval, and
  you can approve, rename and remove machines and turn their key expiry off or back on. Without it, it lists
  only the machines this server can see.
- **Tailscale API access** and **Stored auth key**: below.
- **SegAP network nodes**: the tag of the keys the server creates for routers' Tailscale nodes.
- **Public enrollment (Tailscale Funnel)**: [below](#public-enrollment-tailscale-funnel), automatic by default.

A phone is linked to its machine by the tailnet address its agent connects from (recorded at every connection,
and for phones enrolled earlier from their enrollment), or by the machines SegAP runs for a phone's networks
(`segap-<network name>`; when two phones have a network of that name, both are named and neither is linked).

Admins also see a banner on every page when this server's key expires within 14 days, when automatic re-login
is paused, or when `MGMT_PUBLIC_URL` does not match the server's HTTPS address.

### What the server may do to Tailscale
The server never talks to tailscaled itself. A second container from the same image, `tshelper`, does: tailscaled
lets only root (or its "operator", who gets everything) change it, so `tshelper` runs as root, but with no
network, no capabilities and a read-only filesystem. Over a socket in the `tshelper-sock` volume (root and the
server's group only) it offers the server four reads (the status, which machine has an address, the
settings, the public enrollment Funnel) and six changes, each only in the state it fits:
- a login link (while logged out);
- logging in with an auth key (while logged out);
- logging out (while logged in);
- turning Tailscale on (while it is turned off);
- publishing the enrollment endpoint through Funnel (while logged in): exactly `POST /api/v1/agent/enroll` on
  port 8443, to the server's public enrollment listener on 127.0.0.1:8082 ([Public enrollment](#public-enrollment-tailscale-funnel));
- removing it (and any other Funnel, and anything on port 8443).

It builds every request to tailscaled itself and takes no settings from the server: the serve configuration is
tailscaled's own with only those Funnel entries added or removed. So even a compromised server could only log this
machine out, or into another tailnet with a key of its choosing (cutting the server off), or publish or remove that
one enrollment endpoint; it could not read the HTTPS certificate's key, publish anything else (443 is never funneled),
or change any setting.
`tailscale-sock`, tailscaled's own socket, gives full control of Tailscale: it is mounted in `tailscale` and
`tshelper` only. Never mount it anywhere else.

Without `MGMT_TS_HELPER` (or without the `tshelper` service) the page says "Not connected to Tailscale"; the
tailnet's machines still show when there is API access.

### Public enrollment (Tailscale Funnel)
A router without Tailscale of its own (e.g. a GL-AR300M with little flash) cannot reach this server, which is on the
tailnet only. *Admin → Tailscale → Public enrollment (Tailscale Funnel)* publishes **only** the enrollment endpoint
to the internet: `POST https://<server>.ts.net:8443/api/v1/agent/enroll`, in one of three modes: **Automatic** (the
default: only while a router code is open; creating one opens it at once, and it closes when the last one is used,
expires or is deleted, each audited with the code), **On** (always) or **Off**. The UI, the API and the
devices' connections stay on port 443, which is never funneled. It takes only **router codes** (*Enrollment → New
code → Router (OpenWrt)*: valid 1 hour by default, at most 24); while public enrollment is published, they carry the public URL
(the link's `p=`, and the `segapd ctl mgmt_enroll` line). A router without Tailscale enrolls there and, with
[Tailscale API access](#tailscale-api-access) that creates keys, gets a single-use, pre-approved key (the *Tag for
SegAP network nodes*) to join the tailnet, with this server's tailnet addresses; the server revokes it at the router's
first connection over the tailnet, after an hour, or when the router is removed (a revocation Tailscale refuses is
tried again). The key is in the enrollment answer only: never stored, logged or audited. Phones, and codes that are
not router codes, never get one. Removing a router can also remove its Tailscale machines (the router's node and its
networks' nodes) from the tailnet: a checkbox in the removal dialog, on by default.

1. **Allow Funnel for this server** in your access policy (Access controls in the admin console), and keep HTTPS
   certificates on:
   ```json
   "nodeAttrs": [ { "target": ["tag:segap-mgmt"], "attr": ["funnel"] } ]
   ```
   (this server must carry `tag:segap-mgmt`: *Tag this server…*). Without it the setting is saved but nothing is
   published, and the page says what to add.
2. Leave it on *Automatic* (or choose *On*). The page shows the public URL while Tailscale publishes it (the server
   checks every 10 s and publishes it again after the tailscale container restarts).
3. Create a router code and enroll the router: in Automatic, public enrollment opens with the code and closes once it
   is used. The first time it opens, the public name can take a few minutes to lead to Funnel (Tailscale's DNS).

The endpoint is hardened for the internet: router codes only, at most 5 attempts a minute and 20 an hour per address
(an IPv6 address counts by its /56), 600 a minute in all, bodies of at most 4 KB, codes compared in constant time with
one answer for any bad code; refused and rate-limited attempts are logged (without the code) and counted on the page,
and an internet client is never told details of the server's set-up. Nothing but that route answers on port 8443.
The listener is on 127.0.0.1:8082 inside the server's network namespace, where `tshelper` points the Funnel.

### SegAP's machines in the tailnet
The machines SegAP adds to the tailnet (a router's own node, and the node of a network with a shared subnet or an exit
node) are named after their device and network, with the last four hex digits of the device's MAC so that many
devices of one model stay apart: `segap-gl-mt1300-7c33`, `segap-gl-mt1300-7c33-home`. Design: [NODE-NAMING.md](NODE-NAMING.md).

- Every 10 minutes the server renames SegAP machines that don't have their name, approves the routes they advertise
  inside the address plan's pool, and removes `tag:segap-node` machines no device uses any more once they have been
  offline for a day. With the address plan on, it keeps an auto-approver for the pool in the tailnet policy file
  (`autoApprovers.routes`), so new SegAP subnets need no approval in the admin console.
- Phones' network nodes join with SegAP's tagged keys like routers' (from the next app version), instead of the
  person's own login; the server moves an existing one over once.
- *Admin → Tailscale → SegAP machines* shows each machine with the name it should have and what will happen to it;
  *Tidy now* runs the round at once, and an old machine of your own account (from before) is removed only when you
  pick it there.
- It needs the API credential's *Devices → Core: Write* (renames, routes, removals) and *Policy File: Write* (the
  auto-approver).

### Logging back in automatically
With *Log back in automatically* on (the default), and an OAuth client that can create auth keys or a stored
auth key, the server logs itself back in when:
- its key expired;
- its Tailscale state is new: a new `tailscale-state` volume, its first login, or a `tailscale logout` typed
  on the command line;
- you logged it out on this page with *Log back in automatically right away* ticked.

With the OAuth client it creates a single-use, pre-approved key tagged with the client's tags, valid for 1 hour,
logs in with it and deletes it; without one it uses the stored auth key. It does not start while someone has
this page open on the login link, nor for 15 minutes after. When the OAuth client fails, it waits 1, 5, 15,
then 60 minutes before the next attempt, and stops after 5 failures until the credential changes or a login
succeeds. A stored key that Tailscale refuses is not tried again until you replace it. When the tailnet has
device approval on and the login waits for approval, the server approves itself (with API access that can
approve machines), but only within 60 minutes of a key login it started, and only until it succeeds once (a
failed approval is tried at most 3 times, 5 minutes apart). A
login by link always needs a person to approve it, even soon after a key login.

It never undoes an admin's decision. Automatic re-login **pauses**, with the reason on the page and in the
audit log, when:
- this server's machine was removed in the Tailscale admin console;
- its key was expired early in the admin console;
- it was de-authorized in the admin console;
- you logged it out on this page (without ticking the box).

When it was logged out some other way while its key is still valid, it does not log back in either: log it in
by hand. A pause ends with *Resume*, or by itself once the server is logged in again. To keep the server logged
out, use *Log out…* on this page: a `tailscale logout` from the command line looks like a new state, and the
server logs itself back in.

The OAuth client logs the server back in automatically only once the server carries the client's tags (or when
it has never been logged in), and so does a tagged stored key: logging in with a tagged key makes the server
tag-owned, which can change who may reach it. Tag it first ([Tagging this server](#tagging-this-server)). *Log
in with the OAuth client* on the page works either way, after a warning.

**Keep the machine name** (on by default; needs API access that can change machines). After a re-login as a new
machine (a new state volume), Tailscale names it `segap-mgmt-1`, because the old machine still holds the name.
The server then removes its previous machine, once that one is offline, and renames itself back, so its HTTPS
address does not change. It gives up after 10 failed attempts, when the previous machine stays online for 24
hours, when you turn the switch off, or when the API access can no longer change machines: it then keeps the
new name, and the page says that `MGMT_PUBLIC_URL` no longer matches. If it logs in as a new machine again
before that is done, the machine before the previous one stays in the list: remove it by hand.

### Stored auth key
Without an OAuth client, the server can log itself back in with a stored auth key. In the admin console:
*Settings → Keys → Generate auth key*, with *Reusable* on, *Ephemeral* off, *Pre-approved* on and the tag
`tag:segap-mgmt`. Paste it under *Stored auth key*: it is stored encrypted and never shown again.
- With API access that can read keys, the server reads the key's settings and expiry from the Tailscale API and
  warns about a key that works once, is ephemeral, is not pre-approved or has no tag (then the server would log
  in as the key's creator, and its key would expire). Without it, give the expiry yourself and check these
  settings in the admin console. The server never tries a key out by logging in with it.
- A key lasts at most 90 days. The page warns from 14 days before it expires: replace it in time.
- A key that Tailscale refuses is marked failed and not tried again until you replace it.
- Like an OAuth client, the key can add a pre-approved machine tagged `tag:segap-mgmt` to your tailnet: keep
  that tag's access narrow (step 1 of [Tailscale API access](#tailscale-api-access)).
- With an OAuth client that can create keys it is only a fallback.

### Tagging this server
*Tag this server…* (needs API access that can change machines) tags the server with the OAuth client's tags
(`tag:segap-mgmt`; you choose them with an access token) and turns its key expiry off. The server then no longer
belongs to the user who logged it in: under a custom access policy, who may reach it follows the tag's rules.
Before you tag it, make sure your policy lets phones and admins reach the tag on port 443 (step 1 of
[Tailscale API access](#tailscale-api-access)), or they lose the server at once. You can change its tags later
but not remove them all. Until it is tagged, the OAuth client does not log it back in automatically.

### Renaming this server
Renaming the server's machine changes its HTTPS address at once, everywhere on the tailnet:
- Phones keep the old address and lose the server. SegAP has no setting to change an enrolled phone's server
  address: on each phone open *Management server* → *Enroll again with a new code*, with the new address and a
  code from *Admin → Enrollment*. A phone enrolled again is a new phone: remove its old entry under *Devices*.
- Set `MGMT_PUBLIC_URL` in `.env` to the new address and run `docker compose up -d`.
- An installed app keeps the old address: install it again
  ([Installing the UI as an app](#installing-the-ui-as-an-app-android)).
- Bookmarks, and enrollment links made before, stop working.

So rename it only when you have to. The page asks you to confirm. Without API access, rename the machine in the
admin console (*Machines* → ⋯ → *Edit machine name*), or set `TS_HOSTNAME` in `.env` and run
`docker compose up -d` (this works only while the machine name still follows the hostname).

### Local console
For when the tailnet cannot reach the server (logged out, waiting for approval, Tailscale turned off), or to set
up before it is on the tailnet. It has only *Admin → Tailscale*, for admins.
```sh
docker compose --profile console up -d console                  # publishes http://127.0.0.1:8081 on this computer
docker compose exec server node api/dist/tools/tscheck.js     # last line: local console: http://127.0.0.1:8081/#code=…
```
Open that link on the Docker host and sign in as an admin. Before the first admin exists, set up there with the
setup token from `docker compose logs server`. From another computer, tunnel the port over SSH and open the same
link there:
```sh
ssh -L 8081:127.0.0.1:8081 <docker host>
```
When you are done:
```sh
docker compose stop console
```
- The link carries the **console code**, which signing in and setting up need. The page keeps it for its tab only
  and removes it from the address bar. The server makes a new code at every start (it is also in
  `docker compose logs server`): when the page says the code is missing or out of date, run tscheck again and
  open the new link.
- Sessions there last 2 hours and work only there. There is no password change and no other page.
- The console is published on this computer's loopback only, and does not start again after a reboot. While it
  runs, other programs on this computer can reach the port, and on Docker Desktop every container too (through
  `host.docker.internal`): that is why signing in needs the code. Stop it when you are done.
- Another port: set `MGMT_LOCAL_PORT` in `.env`, run `docker compose up -d` (the link then uses it) and start the
  console again.

## Tailscale API access
With API access, *Admin → Tailscale* lists every machine of the tailnet, approves, renames and removes machines,
turns key expiry off, and lets the server log itself back in. An **OAuth client** is best: it never expires, and
the server mints a fresh single-use key from it whenever it must log in again.

1. **Tag owner and access policy.** In the admin console, *Access controls* (JSON editor), add (merged with what
   is there):
   ```json
   "tagOwners": { "tag:segap-mgmt": ["autogroup:admin"], "tag:segap-node": ["autogroup:admin"] }
   ```
   `tag:segap-node` is for SegAP routers' network nodes (only if you have routers): give it the access those nodes need
   (an exit node's use, the subnet a network shares), not the server's.
   Let phones and admins reach the server, and give the tag **no outbound access**:
   ```json
   "grants": [ { "src": ["autogroup:member"], "dst": ["tag:segap-mgmt"], "ip": ["443"] } ]
   ```
   With `acls` instead of `grants`:
   ```json
   { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:segap-mgmt:443"] }
   ```
   Add no rule with `tag:segap-mgmt` (or `*`) as a source. Tagged machines are not in `autogroup:member`: add
   their tags as sources too if they must reach the server.
   - Under the default allow-all policy the server can already reach every machine. A leaked OAuth client then
     adds persistence (new machines), not new reach.
   - Narrow the policy when you can.
2. **OAuth client.** *Settings → Trust credentials* (older consoles: *Settings → OAuth clients*) → *Credential* →
   *OAuth*:
   - Devices → **Core: Write**
   - Keys → **Auth Keys: Write** (leave it out if the server must not be able to create keys; it then logs back
     in only with a stored auth key or by hand)
   - Policy File → **Write**, only if the [access policy](#access-policy) is to keep its block of the tailnet
     policy file up to date (without it the page shows the block for you to paste)
   - Tags: **tag:segap-mgmt**, and **tag:segap-node** if the server is to log SegAP routers' network nodes in (it never
     gives them tag:segap-mgmt by itself)
   - *Generate*, then copy the **client secret** (`tskey-client-…`): it is shown only once.
3. **Paste it.** In SegAP: *Admin → Tailscale* → *Tailscale API access* → *Add API access…* → *OAuth client* →
   paste the secret; tags `tag:segap-mgmt` → *Check and save*. All checks should be green; read the warnings.
4. **Tag the server**, at a time you choose: *This server* → *Tag this server…*. This also turns key expiry off.
   Check from a phone that the server still answers.
5. Optional: *Test key minting…*: creates a key the way a re-login does and deletes it at once.
6. Under *This server*, keep *Log back in automatically* and *Keep the machine name* on.
7. If `TS_AUTHKEY` in `.env` is set, empty it and run `docker compose up -d`.
8. Try the [local console](#local-console) once, so you know it works before you need it.
9. **To rotate the secret:** create a new client, paste it here, then delete the old one in the admin console.
   Keys it already created are not revoked with it.
10. **If the server is ever compromised:** delete the client in the admin console, check its configuration log
    for keys it created, and remove machines you do not recognise.

The secret is stored encrypted (with `MGMT_SECRET_KEY`), never shown again, and never written to the logs or
the audit log. Whoever has it can add machines to your tailnet that skip device approval and carry
`tag:segap-mgmt`, and approve, re-tag or remove machines: keep that tag's access narrow (step 1).

Without an OAuth client:
- An **API access token** (*Settings → Keys → Generate access token*) also works for the device list and the
  actions. It lasts at most 90 days (the page shows its expiry, in yellow from 14 days before and in red from
  3), acts with the rights of the user who made it (a Network admin's token cannot approve machines), and cannot
  create keys for a re-login. Once it has expired, the actions are off and the device list shows only what the
  server sees.
- A [stored auth key](#stored-auth-key) lets the server log itself back in. The same access-policy advice
  applies.

## Checking the Tailscale wiring
On the Docker host, in this folder (in Git Bash on Windows, prefix the `docker run` line with
`MSYS_NO_PATHCONV=1`; in PowerShell write `curl.exe`):
```sh
docker compose ps                                   # netns, tailscale, tshelper, server, db: Up
docker compose exec server node api/dist/tools/tscheck.js
docker compose exec tailscale tailscale status      # works without --socket
# a restart of the tailscale container must not restart the server
docker compose restart tailscale; sleep 15
docker compose ps server                            # the same "Up …" time as before
docker compose exec server node api/dist/tools/tscheck.js   # Running again
# the local console: off by default, and gated by the console code when on
curl -s -m 3 http://127.0.0.1:8081/ || echo "not published (expected)"
docker compose --profile console up -d console
curl -s http://127.0.0.1:8081/api/v1/setup/status   # {"needsSetup":false,"console":"local"}
docker run --rm curlimages/curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  -H 'Host: 127.0.0.1:8081' -H 'x-requested-with: segap-ui' -H 'content-type: application/json' \
  -d '{"username":"x","password":"y"}' http://host.docker.internal:8081/api/v1/auth/login   # 403 (no console code)
docker compose stop console
```
On Linux the `docker run` line prints `000`: other containers cannot reach the host's loopback at all.

tscheck prints one line per check, for example:
```
helper /run/segap-tshelper/helper.sock: ok
tailscaled: ok (Tailscale 1.xx.x)
state: Running (segap-mgmt.tailXXXX.ts.net, 100.x.y.z, fd7a:115c:a1e0::…)
settings changed by hand (reset at the next login): none
MGMT_PUBLIC_URL matches the HTTPS address: yes
local console listener: 172.x.y.z:8081 (publish it with: docker compose --profile console up -d console)
local console: http://127.0.0.1:8081/#code=…
```
It exits with 1 when no helper is set up or `tshelper` or tailscaled is not answering (each line says what to
do), and prints the real login link while the server is logged out. `tailscaled: not answering (timeout)` means
the tailscale container runs but tailscaled did not answer within 4 s: see `docker compose logs tailscale`, and
run `docker compose restart tailscale` if it lasts. "Settings changed by hand" lists settings
someone changed with `tailscale set`: the next login resets them (`docker-compose.yml` always passes `--reset`).

If the page says *The Tailscale container keeps restarting*, see `docker compose logs tailscale`. The usual
causes: a `TS_AUTHKEY` in `.env` that has expired or was revoked (empty it, run `docker compose up -d`, and log
in with the link instead), or a `docker-compose.yml` without `--reset` in `TS_EXTRA_ARGS` after a setting was
changed by hand.

## Upgrading from an earlier version
From a version without *Admin → Tailscale* (once):
1. Empty `TS_AUTHKEY` in `.env`. Do this **first**: the tailscale container now uses it whenever it is logged
   out, and an expired key there would make it restart again and again instead of offering a login link.
2. Get the new code.
3. `docker compose up -d --build`. `netns` and `tshelper` are created, `tailscale` and `server` are recreated,
   and the database is migrated. The login is kept in the `tailscale-state` volume; nothing else needs setting.
4. `docker compose exec server node api/dist/tools/tscheck.js`: `ok` for the helper and tailscaled, `Running`,
   `none` and `yes`.
5. Never log in with a second container on the `tailscale-state` volume (an earlier workaround): use the login
   link, the local console or *Admin → Tailscale*.

## Data and retention
Telemetry is kept raw for 30 days, as 5-minute averages for 180 days and as hourly averages for 3 years
(*Admin → Settings*; at least 2 days, 4 days and 30 days). Older raw data is compressed after 2 days. Charts of
older periods read the averages.

**Backup**:
```sh
docker compose exec db pg_dump -U segap -Fc segap > segap-mgmt-$(date +%F).dump
```
Restore into an empty database with `pg_restore`. Keep `.env` (the secret key) with the backup. Firmware images uploaded to
the server are in the database too (a few MB each, 8 MiB at most): the dump has them, and no other volume is needed.

**Rotating the secret key**: put the old key in `MGMT_SECRET_KEYS_OLD`, a new one in `MGMT_SECRET_KEY`,
restart. New and changed secrets use the new key; old ones stay readable. At startup the server re-encrypts the
stored Tailscale API secret and auth key with the new key (its log says so); keep the old key in
`MGMT_SECRET_KEYS_OLD` for the rest. Revision ids are made with the current key: an unchanged configuration
read after the rotation shows up once more as a new revision. A Tailscale credential that cannot be decrypted
(the key was lost) is reported in the log, and the actions that need it say so: store it again.

## Security
- The server is reachable over the tailnet only. `netns`, a container that only sleeps and publishes nothing,
  holds the network namespace that `tailscale` and the server share. The server's main listener is on
  127.0.0.1:8080 there, behind `tailscale serve`, and refuses any connection that does not come through it
  (`MGMT_ALLOW_SOURCES=loopback`). A restart of the tailscale container (a logout, a new login, an image update)
  leaves the server's network alone.
- Should Docker restart `netns` itself (it only sleeps, so this is rare), the server is left in the old
  namespace and loses the database: after `MGMT_DB_WATCHDOG_S` seconds without it (default 180; 0 turns this
  off) it exits, and its restart policy starts it again in the current namespace. Run
  `docker compose restart tailscale` then too.
- The database is on the internal compose network only.
- Passwords are hashed with argon2id; sessions and device tokens are stored as hashes.
- Wi-Fi and unit passwords and the LoRa link key are encrypted at rest (AES-256-GCM); at startup the server
  encrypts any such value it finds stored in clear. The Tailscale API secret and the stored auth key are
  encrypted the same way. Configuration revisions are named by keyed ids, never by a plain hash of a
  configuration.
- A unit's stored admin login, its configuration and every change of it go only through a phone approved for
  that unit: the first phone that reached it, phones an admin approved on the unit's page, and phones of the
  unit's site or of an approved phone's site. While any approved phone that reaches the unit is online, another
  phone that claims the unit takes no route to it and what it reports about the unit is ignored, including
  links of its own units to that unit; what it reports is never stored as the unit's configuration, never sets
  the unit's MACs, and what it uploads from its offline buffer adds no samples for the unit (see DESIGN.md,
  Security notes, also for what remains). Only admins change sites. Remove a lost phone: a removed phone
  approves nobody.
- **Tailscale.** Only admins see or change the Tailscale settings. The server changes Tailscale only through
  `tshelper`, in the few ways listed under [What the server may do to Tailscale](#what-the-server-may-do-to-tailscale).
  The `tailscale-sock` volume gives full control of Tailscale: never mount it in another container. Root on the
  Docker host, and anyone who can run `docker compose`, controls the whole stack anyway.
- **Local console:** off until you start it, published on the Docker host's loopback only, and listening in the
  namespace on `eth0`, never on the tailnet. Signing in and setting up need the console code (new at every
  server start), and only admins can sign in; every refused login gets the same answer. Other containers can
  reach the port while it runs (on Docker Desktop through `host.docker.internal`), so stop it when you are done.
- **Access policy:** let members reach `tag:segap-mgmt` on port 443 only, and give `tag:segap-mgmt` no access to
  other machines ([Tailscale API access](#tailscale-api-access), step 1).
- **Public enrollment** (automatic by default: only while a router code is open) is the only part reachable from the
  internet while it is published: one route,
  `POST /api/v1/agent/enroll` on port 8443, served by a listener of its own that has no other route, rate limited
  per address and in all ([Public enrollment](#public-enrollment-tailscale-funnel)). Port 443 is never funneled, and
  the server removes any Funnel its setting does not allow.
- **OAuth client:** whoever has its secret can add pre-approved machines tagged `tag:segap-mgmt` and approve,
  re-tag or remove machines. It is stored encrypted and never shown, logged or audited. If the server may have
  been compromised, delete the client in the admin console, check its configuration log for keys it created,
  and remove machines you do not recognise.

## Development
```sh
npm install
docker compose -f docker-compose.dev.yml up -d          # PostgreSQL + TimescaleDB + PostGIS on 127.0.0.1:55432
npm run build -w shared
npm test -w api                                         # unit + end-to-end tests (needs the dev database)
# run the server against the dev database, open to this machine only:
DATABASE_URL=postgres://segap:segap-dev@127.0.0.1:55432/segap \
MGMT_SECRET_KEY=$(openssl rand -base64 32) MGMT_ALLOW_SOURCES=any MGMT_SECURE_COOKIES=false \
npm run dev -w api
npm run dev -w web                                      # UI on http://localhost:5173 (proxies /api)
# a simulated phone with a simulated HaLow network (--platform openwrt: a simulated SegAP router instead):
npm start -w tools/agent-sim -- --server http://127.0.0.1:8080 --code <enrollment code> --state sim.json
```
Without `MGMT_TS_HELPER` the server has no Tailscale control: *Admin → Tailscale* shows "Not connected to
Tailscale" (the tests run `tshelper` against a fake tailscaled, and a fake Tailscale API; `MGMT_TS_API_URL`
points the server at another API address, for tests only). With `MGMT_LOCAL_PORT` set and `MGMT_LOCAL_HOST`
naming an address of this machine (`127.0.0.1` will do), the server also starts the local console there. A
server opened as `127.0.0.1` or `localhost` gets no service worker (the UI treats a loopback address as the
local console), so try the app install on the tailnet address.
