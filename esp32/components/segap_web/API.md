# The setup page's API

`http://<board>/api/v1/...` on port 80, reachable from the hotspot, the board's uplinks and the tailnet. The page
(`page/index.html`) uses nothing else. JSON in and out (UTF-8), requests at most 4 KB, `Cache-Control: no-store`.

## Who may do what

| | |
|---|---|
| Before a password is set | only devices on the hotspot, and only `session` and `password`. Others get 403 `setup_hotspot`, other calls 401 `setup` |
| Afterwards | everybody who knows the password, from any network |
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
- Passwords, tokens and codes are never in an answer and never in the log.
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

Without another note the answer is 200 with `{}`. **C** = a change of the configuration: `{ "rev", "changed" }`.

| Call | Request | Answer |
|---|---|---|
| GET `session` | | `{ setup, admitted, loggedIn, product, name }`; while `setup` also `hotspot` (its name), `address`. The only call that needs nothing |
| POST `password` | `{ password, old? }` | the first password (from the hotspot), or a new one (logged in, with `old`). Logs in and ends all other sessions |
| POST `login` | `{ password }` | the cookie |
| POST `logout` | | |
| GET `status` | | `segap_status_json()`: see `segap.h` |
| GET `settings` | | `{ hotspot: { ssid, gateway }, wifi: [{ ssid, open }], uplinks: [name], boards: [{ serial, name, role }], rev }`. Roles: `gives` (internet to this board), `gets` (internet from this board), `off`, `idle` (connected, not used for internet) |
| POST `hotspot` | `{ ssid?, password?, address? }` | **C**. `address` is the board's own; the network becomes /24 and devices get .100 to .199 |
| POST `wifi/scan` | | 202, starts a search or joins the one under way; 409 during an upload |
| GET `wifi/scan` | | `{ state: idle, running, done or failed, error?, ageS?, networks: [{ ssid, rssi, channel, open }] }` |
| POST `wifi` | `{ ssid, password }` | **C**. Joins this network too, or changes its password; `""` = open |
| POST `wifi/forget` | `{ ssid }` | **C** |
| POST `enroll` | `{ server, code }`, or `{ server: "segap://mgmt/enroll?..." }` | started; follow `status.server` |
| POST `enroll/forget` | `{ tailscale? }` | leaves the server, with `true` also the tailnet |
| POST `board/role` | `{ serial, role }`, role `gives`, `gets` or `off` | 202, then `board/job`. `gives` switches the HaLow board's USB network on if needed and makes it the uplink `usb` (up to 20 s); `gets` and `off` change the configuration, which the board then follows |
| POST `board/password` | `{ serial, password, confirm: true }` | 202, then `board/job`. Gives the HaLow board itself a new admin password over its USB console (8 to 63 printable ASCII characters, no spaces) and stores it as its login. The board restarts |
| GET `board/job` | | `{ state, serial, error? }` of the last one, states as for the scan |
| POST `board/login` | `{ serial, user, password }` | the login for the HaLow board's own API |
| GET `diagnostics` | | `{ memory: { internal, dma, extra: { free, lowest, largest } }, stacks: [{ task, neverUsed }], sockets: { used, most }, lastStart, radioFirmware }`, bytes. Measured at the call, nothing in between |
| POST `ping` | `{ target, uplink? }`, uplink `usb`, `wifi`, `eth` | 202: four pings, through that uplink or the one in use |
| GET `ping` | | `{ state, target, sent, received, avgMs?, error? }`. No answer is `done` with `received` 0 |
| GET `log?kind=&lines=` | kind `app`, `radio`, `usb`; lines 1 to 2000, else 300 | text/plain |
| POST `firmware` | the .bin itself with Content-Length (at most 16 MB); optional `X-SHA256`: 64 hex digits | `{ version, restarting: true }`, then the restart. The new firmware is on trial. The answer comes after the whole file, also for a refusal |
| POST `firmware/keep` | | ends the trial. Without it an enrolled board keeps the new firmware after a minute with its server, another one after a minute online |
| POST `restart` | | |
| POST `console` | `{ line, dangerous? }` | `{ output }`. One command of the device's console, its output as text, up to 10 s later. Only those that don't give out or take passwords, else 403; the ones that interrupt the device need `dangerous: true`. `help` lists all |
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

## Pages of a project

- `segap_web_register(&uri, login)` (`segap/web.h`), before or after the start. With `login` the page is shown only to those who logged
  in on the setup page, else 401, and Host is checked as above. Requests other than GET and HEAD are refused unless `Origin` is this
  board or the header `X-Requested-With` is there. `uri` may end in `*` (httpd_uri_match_wildcard). Not for WebSockets.
- `httpd_register_uri_handler(segap_httpd(), ...)`: open to everybody, with no check at all.
- `/` and everything under `/api/` belong to SegAP.

## A phone that looks for the internet

While the board has no password, a GET from the hotspot for an unknown page or a foreign host name is answered with 302 to
`http://<hotspot address>/`; phones then open the setup page. They only come here if DNS on the hotspot leads every name to the board,
which is segap_net's part (`segap_web_in_setup()` says when).

## Work on the page

`node dev/mock.js [port] [ready|new|away|offline|trouble|locked]` serves the page with a pretended board. `pack.py` compresses it at build
time and writes the Content-Security-Policy with the hashes of its one script and one style: no inline `style=` or `on...=` attributes.
