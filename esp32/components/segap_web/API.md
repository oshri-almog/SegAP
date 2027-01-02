# The setup page's API

`http://<board>/api/v1/...` on port 80, reachable from the hotspot, the board's uplinks and the tailnet. The page
(`page/`) uses nothing else. JSON in and out (UTF-8), requests at most 4 KB (`PUT config` 64 KB), `Cache-Control: no-store`. "The device"
is the one that runs SegAP, a "board" is a HaLow board on its USB. Values in the query are URL-encoded.

## Who may do what

| | |
|---|---|
| Before a password is set | only devices on the hotspot, and only `session` and `password`. Others get 403 `setup_hotspot`, other calls 401 `setup` |
| Afterwards | everybody who knows the password, from any network |
| Over Tailscale, without the password | a machine that belongs to a person in the device's own tailnet, also before a password is set. Not: tagged machines (every SegAP, and so what is connected to its hotspot), machines shared from another tailnet. Switch: `tailnet-login` |
| Password stored but unreadable | nobody. Only a reset helps (button 10 s, or `reset` on the USB console) |

- **Login** gives the cookie `segap` (32 random bytes; HttpOnly, SameSite=Strict). It ends after 12 hours without use, after 7
  days, with a new password, and with a restart. At most 8 at a time; the longest unused one makes room.
- **Password**: 8 to 64 characters, not the hotspot's. Stored in NVS as PBKDF2-HMAC-SHA256 with a random salt and as many rounds as
  the chip does in 0.3 s (at least 10000).
- **Wrong passwords**: 5 are free, then 10 s, 20 s, ... up to 10 minutes per address; at most 30 a minute from all together. Within
  the wait nothing is checked: 429 with `Retry-After`.
- **Every request except GET** needs the header `X-Requested-With: segap`, and an `Origin`, if there is one, must be this page.
- **Host** must be an IP address, the board's host name (alone or with `.local`, `.lan`, `.home`, `.home.arpa`, `.internal`,
  `.localdomain`) or its Tailscale name. Else 403: this keeps out other sites whose name was pointed at the board.
- Passwords, tokens and codes are never in an answer and never in the log. One exception: `network/password` shows one network's password,
  asks for the page's password again, and is refused to callers from an uplink's network.
- The connection isn't encrypted (plain HTTP). On the hotspot WPA2 protects it from
  those who don't know the hotspot's password, on the tailnet WireGuard protects it. On an uplink's network
  somebody in between can read it.

## Errors

`{ "error": { "code", "message", "problems"? } }`. `message` is for the user; `problems` lists every text when a configuration was refused.

| Code | Status | |
|---|---|---|
| `invalid` | 400, 404, 405, 413 | wrong data, method or size |
| `setup`, `login` | 401 | choose a password first; log in first |
| `wrong_password` | 401 | from `login` and `password` |
| `forbidden`, `setup_hotspot` | 403 | |
| `conflict`, `busy` | 409 | |
| `rate_limited` | 429 | `Retry-After` in seconds |
| `failed` | 500 | |
| `unavailable` | 503, 404 | not there now, no memory, unknown call |
| `timeout` | 504 | |

## Calls

Without another note the answer is 200 with `{}`. **C** = a change of the configuration: `{ "rev", "changed", "trialS" }`.

**Trials.** A change that can cut the page off (networks, uplinks, boards, ports, GPS, card) is on trial: `trialS` is how long, 0 = not on
trial. `status.config` has `trialS`, `trialBy` and the `steps` that are still open; the time runs only when there are none. `trialBy` `PORT`: the console gave the main USB port
another job, and the port itself decides; it can only be taken back. `settings/keep`
keeps it, `settings/revert` or the end of the time takes it back. While the server's change is on trial, every **C** is refused: 409 `busy`,
"The management server is changing the settings: try again in 77 s". `settings/revert` ends that one too.

**Later.** What the device has to wait for is done by one task, one after the other. Calls marked *later* answer when it is done, mostly within
seconds (the limit stands beside them); at most four may wait, the fifth gets 409 `busy`, and so does everybody while a firmware is uploaded.
Calls marked *again* answer 202 `{ "state": "running" }` until the answer is there: repeat the same call, about once a second. The first answer
that isn't 202 is the result; it is handed out once and thrown away after 60 s.

| Call | Request | Answer |
|---|---|---|
| GET `session` | | `{ setup, admitted, loggedIn, product, name }`; `tailnet`: whose machine it is, when it was let in over Tailscale; while `setup` also `hotspot` (its name), `address`. The only call that needs nothing |
| POST `tailnet-login` | `{ on }` | opening over Tailscale without the password. 409 `setup`: off needs a password first |
| POST `password` | `{ password, old? }` | the first password (from the hotspot), or a new one (logged in, with `old`). Logs in and ends all other sessions |
| POST `login` | `{ password }` | the cookie |
| POST `logout` | | |
| GET `status` | | `segap_status_json()`: see `segap.h`. Asks the boards every 5 s for the next 20 s |
| GET `config` | | `{ rev, config }`: the whole document (`components/segap/CONFIG.md`), every password as six dots, which mean "as it is" in a `PUT` |
| PUT `config` | `{ baseRev, config }` | **C**. 409 `conflict`: changed since `baseRev`, load it again. 400 with `problems`: nothing was changed |
| POST `settings/keep` | | ends the trial. 409 `busy` while steps are open |
| POST `settings/revert` | | the configuration before the change |
| POST `profile` | `{ id }` | **C**. The hotspot profile in use |
| POST `network` | `{ id, on }` | **C**. Switches a network on or off; the one that holds its radio goes off |
| POST `network/password` | `{ id, pagePassword }` | `{ password }`, `""` = none. 403 from an uplink's network, 401 `wrong_password`, 404 when the network is gone |
| POST `hotspot/state` | `{ on }` | `{ state }` as `status.hotspot.state`; *later*, up to 15 s. All 2.4 GHz hotspots of the device, those of boards too; until the next restart or change of the configuration |
| GET `uplinks` | | `{ pinned, uplinks }`: the list as in `status`; `pinned`: the name of the one chosen with "Use now", or null |
| POST `uplink/use` | `{ name }` | this uplink as long as it works and until the restart; `auto` ends it. 409 `busy`: it isn't up |
| GET `channels?band=` | band `2g` (default) or `5g` | `{ channels: [n], survey: { state, error?, channels: [{ channel, networks, strongest, best }] } }`. `channels`: what the hotspot may use here. `survey`: the last measurement of this band; `strongest` in dBm, null without a network |
| POST `channels/survey` | `{ band }` | 202, starts a measurement (up to 25 s, devices pause briefly) or joins the one under way; follow GET `channels` |
| GET `map?watch=1` | | everything for the network map: below. With `watch=1` the device pings its devices and boards for the next 20 s |
| GET `settings` | | a short form of the configuration: `{ hotspot: { ssid, gateway }, wifi: [{ ssid, open }], uplinks: [name], boards: [{ serial, name, role }], rev }`. Roles: `gives` (internet to this board), `gets` (internet from this board), `off`, `idle` (connected, not used for internet) |
| POST `hotspot` | `{ ssid?, password?, address? }` | **C**. `address` is the device's own; the network becomes /24 and devices get .100 to .199 |
| POST `wifi/scan` | | 202, starts a search or joins the one under way; 409 during an upload |
| GET `wifi/scan` | | `{ state: idle, running, done or failed, error?, ageS?, networks: [{ ssid, rssi, channel, open }] }` |
| POST `wifi` | `{ ssid, password }` | **C**. Joins this network too, or changes its password; `""` = open |
| POST `wifi/forget` | `{ ssid }` | **C** |
| POST `enroll` | `{ server, code }`, or `{ server: "segap://mgmt/enroll?..." }` | started; follow `status.server` |
| POST `enroll/forget` | `{ tailscale? }` | leaves the server, with `true` also the tailnet |
| POST `board/role` | `{ serial, role }`, role `gives`, `gets` or `off` | 202, then `board/job`. A quick form of a change of `usbLinks`. `gives` switches the board's USB network on if needed (up to 20 s), makes it an uplink beside the others and takes its radios out of the networks; `gets` and `off` change the configuration, which the board then follows |
| POST `board/password` | `{ serial, password, confirm: true }` | 202, then `board/job`. Gives the HaLow board itself a new admin password over its USB console (8 to 63 printable ASCII characters, no spaces) and stores it as its login. The board restarts |
| GET `board/job` | | `{ state, serial, error? }` of the last one, states as for the scan |
| POST `board/login` | `{ serial, user, password }` | the login for the HaLow board's own API |
| POST `board/login-read` | `{ serial }` | 202, then `board/job`. Reads the login from the board over USB and keeps it (up to 15 s); it isn't shown |
| POST `board/clear` | `{ serial }` | forgets a refused login and asks the server for the right one again; follow `status.boards[].login` |
| POST `board/try-again` | `{ serial? }` | sends settings that the board refused or took back once more, and chooses its HaLow channel again where that is automatic ("Choose channels again"); without `serial` for all boards |
| GET `board/config?serial=` | | `{ rev, config, owns }`: the board's own settings without its passwords; *later*, up to 15 s. `owns`: the parts that come from the device's configuration and can't be changed here |
| POST `board/config` | `{ serial, ifRev, changes }`, `changes` like `{ "sys": { "hostname": "x" } }` | 202, then `board/config/state`. The board restarts for most changes |
| GET `board/config/state?serial=` | | `{ state, message }` of the last change: `none`, `running`, `done`, `undone` (the board didn't do its job any more and went back), `failed` |
| POST `board/halow-scan` | `{ serial }` | the HaLow networks the board sees, in its own words; *again*, up to 30 s |
| GET `board/halow-channels?serial=&region=` | region: two capital letters, absent = the board's | the board's list of channels; *again* |
| POST `board/restart` | `{ serial }` | the board's answer; *later*, up to 30 s |
| GET `board/firmware?serial=` | | the state of the board's firmware and its update, in its own words; *later* |
| POST `board/firmware` | `{ serial, do: "check" or "install", version? }` | the same; the board loads it by itself |
| POST `usb/console-computer` | | `{ computer }`: whether a computer is plugged into the main USB port now. Known only while the port is the console |
| POST `ethernet/look`, `gps/look` | | looks for the module, the receiver again; follow `status` |
| GET `gps/raw` | | `{ lines }`: the receiver's last 12 sentences |
| GET `card/files?dir=&from=` | dir: a folder's name, absent = the folders; from: how many to leave out | `{ files: [{ name, size, time }], more }`, at most 100; *later*, up to 6 s |
| GET `card/file?path=&as=` | path like `logs/2027-01-01.log`; `as=gpx` for a track | the file, as a download; *later*. It is sent by the same task: others wait until it is through |
| POST `card/delete` | `{ path }` | *later* |
| POST `card/format` | `{ confirm: "format" }` | erases the whole card; *later*, up to 60 s |
| POST `card/eject` | | "Remove safely"; *later* |
| POST `card/mount` | | takes the card into use again; follow `status.card` |
| GET `things` | | sensors and switches around the device: below |
| POST `things/pair` | `{ via, seconds }`, 0 to 120, 0 ends it | unknown devices appear in `things` for that long |
| POST `things/add` | `{ id, name, format?, fields? }` | a device that was heard, or `n:` and a MAC address as 12 hex digits. 409: there are 64 already |
| POST `things/set` | `{ id, name?, format?, fields?, send?, everyMin? }` | `send`: the management server may switch it too. `everyMin`: expected at least that often, 0 = no matter |
| POST `things/forget` | `{ id }` | with its key |
| POST `things/send` | `{ id, name, value }`, value a number, yes/no or text | answers once it has arrived; *later*, up to 5 s, else 504. Only devices with the format `segap` |
| POST `things/key` | `{ id, key }`, 32 hex digits, `""` removes it. `id` `client` with `via`: the key this device sends with | it is never given out again |
| GET `radio` | | the radio as in `status`, and what its own firmware tells: below |
| POST `radio/echo` | `{ bytes?, count? }`, 1 to 1500 (50), 1 to 200 (100) | `{ sent, received, damaged, minUs, avgUs, maxUs }`: messages to the radio and back; *later*, up to 30 s |
| GET `updates` | | what runs, what there is, what goes on: below |
| POST `updates/check` | `{ source }`, `github` or `server` | 202: looks there now; follow `now` in GET `updates`. 409: at most once in 10 s |
| POST `updates/install` | `{ source, what, version? }`, what `device` or `radio` | 202: loads and checks it, then the device restarts; follow `now`. Without `version` the newest |
| POST `updates/server` | `{ on }` | the switch "Firmware from the management server": whether that server may bring its own firmware without somebody at this page |
| GET `diagnostics` | | `{ memory: { internal, dma, extra: { free, lowest, largest } }, stacks: [{ task, neverUsed }], sockets: { used, most }, lastStart, radioFirmware }`, bytes. Measured at the call, nothing in between |
| POST `ping` | `{ target, uplink? }`, uplink a name as in `status` | 202: four pings, through that uplink or the one in use |
| GET `ping` | | `{ state, target, sent, received, avgMs?, error? }`. No answer is `done` with `received` 0 |
| GET `log?kind=&lines=` | kind `app`, `radio`, `usb`; lines 1 to 2000, else 300 | text/plain |
| POST `firmware` | the .bin itself with Content-Length (at most 16 MB), for the device or for its radio (`segap-radio_*.bin`); optional `X-SHA256`: 64 hex digits | `{ what, version, build?, restarting: true }`, what `device` or `radio` (with `build`), then the restart. A new firmware of the device is on trial. The answer comes after the whole file, also for a refusal |
| POST `firmware/keep` | | ends the trial. Without it an enrolled board keeps the new firmware after a minute with its server, another one after a minute online |
| POST `restart` | | |
| POST `console` | `{ line, dangerous? }` | `{ output }`. One command of the device's console, its output as text; *later*, up to 10 s. Only those that don't give out or take passwords, else 403; the ones that interrupt the device need `dangerous: true`. `help` lists all |
| GET `crash` | | the last crash's dump as a file, 404 `unavailable` when there is none. What crashed stands in `status.crash`. It holds parts of the memory, perhaps with passwords |
| POST `crash/erase` | | |
| POST `remote` | `{ on }` | the switch "Remote access for tests" (`status.remote`): whether the management server may install images, use the console and read the dump |
| POST `reset` | `{ confirm: "reset" }` | a new board; the firmware stays |

After `hotspot` and `wifi` the hotspot restarts or changes its channel, so the answer can get lost although the change was made.

```sh
curl -c jar -H 'X-Requested-With: segap' -d '{"password":"..."}' http://192.168.4.1/api/v1/login
curl -b jar http://192.168.4.1/api/v1/status
curl -b jar -H 'X-Requested-With: segap' -H 'Expect:' --data-binary @build/segap.bin http://192.168.4.1/api/v1/firmware
```

## Devices and sensors

Settings of ESP-NOW are in the configuration (`esp32.espnow`); the devices and their keys aren't, and no answer has a key.

```json
{ "services": [ { "via": "espnow", "title": "ESP-NOW", "mode": "gateway", "state": "running", "why": null, "pairingS": 0, "mac": "0e:5e:a1:00:00:01", "channel": 6,
                  "formats": ["raw", "json", "segap"], "heard": 1200, "lost": 2, "sent": 4, "failed": 0, "clientKey": false } ],
  "devices": [ { "id": "n:0e5ea1000051", "via": "espnow", "name": "Garden", "listed": true, "format": "segap", "fields": "", "secure": true, "key": true, "send": false,
                 "everyMin": 10, "silent": false, "why": null, "rssi": -61, "battery": null, "lastS": 12, "heard": 120, "lost": 1,
                 "values": [ { "name": "temp", "value": 21.5, "unit": "°C", "ageS": 12 } ], "raw": "0102" } ], "more": false }
```

- `state`: `off`, `no_radio`, `waiting` (the radio starts), `radio_old` (it needs new firmware: `updates/install`), `paused` (safe mode), `starting`, `running`, `failed`; `why` is for the user.
- `formats`: what a device can be set to. `fields` only for `raw`: `temp:f32,bat:u16/1000`. `clientKey`: there is a key to send with.
- `listed`: somebody added it. `secure`: encrypted, nobody else can have sent it. `silent`: longer than twice `everyMin`. `raw`: the last message in hex. At most 128; `more`: there are others.

## The radio

GET `radio`: `radio` of GET `status` (`state`, `chip`, `version`, `fw`, ...) and

```json
{ "lane": { "state": "UP", "version": 1, "starts": 1, "sent": 420, "received": 1630, "lostOut": 0, "lostIn": 0, "echoUs": 900 },
  "memory": { "free": 92000, "lowest": 71000, "block": 43000 }, "channel": 6, "uptimeS": 3900 }
```

- `lane.state`: `OFF`, `NO_RADIO`, `WAITING`, `OLD` (other firmware than SegAP's: Wi-Fi works, ESP-NOW doesn't), `UP`, `SILENT`. `starts`: how often the radio has started.
- `memory`, `channel` and `uptimeS` are the radio's own, null while it hasn't told them within the last minute.
- `fw` (also in `status`): `{ possible, running, stored, wanted, needed, problem, lane }`. The numbers are SegAP's builds of the radio's firmware, 0 = another one; `problem`: why the radio didn't take it.

## Updates

```json
{ "running": { "version": "0.4.0-1", "board": "osptek-p4c5-rev1", "trial": false },
  "radio": { "chip": "esp32c5", "version": "2.13.1", "running": 1, "stored": 1, "wanted": 1, "needed": false, "problem": null },
  "now": { "state": "NONE", "what": "device", "source": "github", "automatic": false, "version": "", "build": 0, "done": 0, "size": 0, "message": "" },
  "auto": { "mode": "off", "hour": 4, "test": false, "zone": "utc", "utcOffsetMin": 0, "nextAt": null, "blocked": null },
  "github": { "possible": true, "checkedAt": null, "error": null, "newer": null,
              "versions": [ { "version": "0.4.1-1", "name": "...", "test": true, "published": "2027-01-10T10:00:00Z", "url": "https://github.com/...", "newer": true, "givenUp": false } ] },
  "server": { "possible": true, "allowed": false, "checkedAt": null, "error": null, "device": { "version": "0.4.1-1", "test": false, "size": 2400000, "notes": "", "newer": true },
              "radio": { "build": 1, "version": "2.13.1", "size": 1100000 } },
  "last": { "at": 1767340800000, "ok": true, "automatic": true, "what": "device", "source": "github", "from": "0.4.0-1", "to": "0.4.1-1", "message": "" }, "givenUp": [] }
```

- `radio` is null without one. `now.state`: `NONE`, `CHECKING`, `LOADING`, `READY` (it restarts), `FAILED` with `message`; an upload shows here with `source` `file`. Times in ms since 1970, or null.
- `auto` comes from `esp32.update`. `zone`: which clock `hour` means: the `server`'s zone, the `position`'s, or `utc`. `blocked`: why nothing comes by itself, for the user.
- `github` are the releases that the firmware names (`segap_config_t.release_repo`). `possible` false: it names none; then `updates/check` is refused, and from `github` only
  `what` `radio` can be installed. That file comes from the running version's own release, else from SegAP's releases, for every firmware. `newer` is never a release without an image
  for this board. `givenUp`: tried and came back; never again by itself.
- `server.allowed`: the switch of `updates/server`, or the one of `remote`. Installing at this page doesn't need it.

## The network map

`GET map?watch=1`, every 5 s while the map is open. The device only collects; what belongs together is worked out in the browser (`page/map.js`).
Sent in pieces; an answer that broke off isn't JSON. A value that isn't known is null.

```json
{ "me": { "name": "segap-p4-0001", "ip": "10.192.8.1", "uptimeS": 4000, "gps": { "state": "fix" }, "ifs": [ ["wifi", "apsta", true], ["eth", "wan", true] ] },
  "uplink": "usb:u1",
  "networks": [ { "id": "g1", "name": "Home", "gateway": "10.192.8.1", "on": ["radio0", "wifi:u2"] } ],
  "clients": [ { "mac": "0e:5e:a1:00:00:11", "ip": "10.192.8.100", "host": "phone", "on": "radio0", "net": "g1", "rssi": -51, "band": "2g", "rttMs": 3, "loss": 0,
                 "ageS": 0, "connectedS": 60, "rx": 0, "tx": 0 } ],
  "boards": [ { "serial": "0E5EA1000002", "linkId": "u2", "name": "RC32 A", "ip": "10.48.1.2", "state": "READY", "error": null, "role": "lan", "uplink": null,
                "ownMac": "0e:5e:a1:00:00:31", "rttMs": 3, "loss": 0, "statusAgeS": 2, "halow": { "mode": "ap", "up": true, "khz": 908000, "rssi": 0 },
                "on": [ { "on": "wifi:u2", "net": "g1", "channel": 3, "up": true } ], "clientsAgeS": 2, "clients": {} } ] }
```

- `me.ifs`: name, role (`ap`, `sta`, `apsta`, `lan`, `wan`), up. Ports that are off aren't there. `me.gps`: the receiver's whole state.
- `clients`: devices on the device's own radio and ports. `band` and `rssi` are null on a wire.
- `boards[].role`: `wan` gives internet to the device, `lan` gets it from there, `off`. `uplink`: how it does as an uplink: `down`, `checking`,
  `standby`, `active`, `failed`, `refused`; null when it is none. `loss` 100 = it doesn't answer, `rttMs` is null then.
- `boards[].clients`: the board's own `GET /api/clients` as it came, null when it was never there or is broken. `ownMac` is the device's address on
  that link (lower case, the board writes capitals): leave it out of the board's list. Worst case about 100 KB per board.

## Pages of a project

- `segap_web_register(&uri, login)` (`segap/web.h`), before or after the start. With `login` the page is shown only to those who logged
  in on the setup page, else 401, and Host is checked as above. Requests other than GET and HEAD are refused unless `Origin` is this
  board or the header `X-Requested-With` is there. `uri` may end in `*` (httpd_uri_match_wildcard). Not for WebSockets.
- `segap_web_link(title, uri)`: an entry for it in the setup page's menu, `links` in `GET status`.
- `httpd_register_uri_handler(segap_httpd(), ...)`: open to everybody, with no check at all.
- `/` and everything under `/api/` belong to SegAP.

## A phone that looks for the internet

While the device has no password, a GET from the hotspot for an unknown page or a foreign host name is answered with 302 to
`http://<hotspot address>/`; phones then open the setup page. They only come here if DNS on the hotspot leads every name to the device,
which is segap_net's part (`segap_web_in_setup()` says when).

## Work on the page

See [dev/README.md](dev/README.md): the files, the pretended device (`node dev/mock.js`), the tests. What can be set where: [SETTINGS.md](SETTINGS.md).
