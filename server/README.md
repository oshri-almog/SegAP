# SegAP management server

**[Live demo](https://oshri-almog.github.io/SegAP/)**: this UI with fictional data, running entirely in your browser.

Manage many SegAP devices (phones with the SegAP app, and routers with SegAP on OpenWrt) and the HaLowRouter
networks behind them from one web UI: configuration with history and rollback, live status, topology and maps,
diagnostics and statistics, global config sets with schedules and bulk actions, a fleet-wide access policy, an
address plan, HaLow meshes and firmware rollouts. Self-hosted with Docker, or without it from a Debian package; reachable **only over your tailnet**.

## Documentation

The manual is in the wiki:

- [Install the management server](https://github.com/oshri-almog/SegAP/wiki/Install-the-management-server): requirements, setup, the Tailscale login, the
  first admin, the app (PWA), upgrades
- [Management server on a small board](https://github.com/oshri-almog/SegAP/wiki/Management-server-on-a-small-board): the Debian package, backups, moving
  from Docker and back
- [Using the management server](https://github.com/oshri-almog/SegAP/wiki/Using-the-management-server): roles, phones and routers, enrolling
- [Global config](https://github.com/oshri-almog/SegAP/wiki/Global-config): config sets, schedules, bulk actions, HaLow meshes
- [Access policy](https://github.com/oshri-almog/SegAP/wiki/Access-policy) and [Address plan](https://github.com/oshri-almog/SegAP/wiki/Address-plan)
- [Managing HaLow units](https://github.com/oshri-almog/SegAP/wiki/Managing-HaLow-units): signed management, configuration, jobs, firmware images
- [Server Tailscale settings](https://github.com/oshri-almog/SegAP/wiki/Server-Tailscale-settings) and [Tailscale API access](https://github.com/oshri-almog/SegAP/wiki/Tailscale-API-access)
- [Server data and security](https://github.com/oshri-almog/SegAP/wiki/Server-data-and-security): retention, backup, key rotation, the security model

The design documents are in this folder:

| Document | What |
|---|---|
| [DESIGN.md](DESIGN.md) | Design, roadmap and security notes |
| [PROTOCOL.md](PROTOCOL.md) | The device (phone or router) ↔ server protocol |
| [API.md](API.md) | The REST API the web UI uses |
| [CONFIG-SETS.md](CONFIG-SETS.md) | Config sets, schedules, bulk actions and HaLow meshes |
| [ACCESS-POLICY.md](ACCESS-POLICY.md) | The fleet-wide access policy |
| [ADDRESS-PLAN.md](ADDRESS-PLAN.md) | The address plan |
| [NODE-NAMING.md](NODE-NAMING.md) | How SegAP's Tailscale machines are named |
| [deb/README.md](deb/README.md) | The Debian package `segap-mgmt`: what is where, building, tests |
| [tools/move/README.md](tools/move/README.md) | Moving from Docker to the package: the script and its file |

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
# a simulated phone with a simulated HaLow network (--platform openwrt: a simulated SegAP router instead; linux: a Linux board;
# esp32: a SegAP device with an ESP32-P4 and four HaLow boards):
npm start -w tools/agent-sim -- --server http://127.0.0.1:8080 --code <enrollment code> --state sim.json
```
Without `MGMT_TS_HELPER` the server has no Tailscale control: *Admin → Tailscale* shows "Not connected to
Tailscale" (the tests run `tshelper` against a fake tailscaled, and a fake Tailscale API; `MGMT_TS_API_URL`
points the server at another API address, for tests only). With `MGMT_LOCAL_PORT` set and `MGMT_LOCAL_HOST`
naming an address of this machine (`127.0.0.1` will do), the server also starts the local console there. A
server opened as `127.0.0.1` or `localhost` gets no service worker (the UI treats a loopback address as the
local console), so try the app install on the tailnet address.
