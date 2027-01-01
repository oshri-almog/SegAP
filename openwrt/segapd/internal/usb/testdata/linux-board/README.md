# Console conversations of a SegAP board on Linux

What a host (an OpenWrt router or a phone with SegAP) and a board running SegAP on Linux say to each other over the
board's USB serial console: section 10 of the USB port design. **Written from the design, not recorded from a board:**
no board has this console yet. The hosts' parsers are tested with these files; the board's console is to be checked
against them, and what a real board turns out to answer differently is to be corrected here.

Used by `../../linuxboard_test.go` (Go) and `openwrt/test/lite/linuxboard.lua` (Lua).

## Files

One conversation per file:

| Line | Meaning |
|---|---|
| `# text` | A comment, or what happens between two commands |
| `> line` | The host sends `\n` + line + `\n` |
| `< line` | The board prints this line |

`off`, `lan`, `lan-stopped`, `wan`: reading. `off-to-lan`, `lan-to-wan`, `off-to-lan-moved`, `move-subnet`: changes.
`locked`, `refused`, `busy`: changes the board doesn't take. `login-prompt`: not SegAP's console at all.

## Rules the board follows

- No echo, no prompt, no log lines: silent until asked. **The empty line the host sends first gets no answer**
  (a HaLowRouter answers it with `ERR unknown command`; the hosts accept both).
- One answer per command: one JSON line, or one line starting `OK` or `ERR`.
- `status` always has `sys.fw`, `sys.kind` = `linux`, `sys.hostname`, `sys.board` (the model), `sys.mac`,
  `sys.caps.usb_modes`, and `usb` with `mode` (off, lan, wan), `ip`, `mask`, `lan_default`, `internet`
  (on, off, stopped, none) and `host_may_switch` (the hosts read `may_switch` as the same); `usb.notice` empty or absent when there is none; `usb.gw` only in WAN.
- `internet` is what the board gives the host over the cable, so it is `none` in Off and WAN.
- `config` has only the USB part, with the addresses in effect also when they are automatic, and always
  `usb.wan_admin` (else a host would switch management on).
- `config set` merges. It takes `usb.mode`, `usb.lan.*`, `usb.wan_admin` and `wan.ifs.usb.*`; with any other key
  nothing of it is saved. It answers `OK saved, rebooting` and re-plugs the device about 2 s later, or
  `OK saved, applied` when there is nothing to re-plug for (the hosts only look at the `OK`).
- An `ERR` for a refused setting never starts with `unknown command`: the hosts take a single one of those for the
  answer to the empty line.

The texts after `ERR` are examples (the hosts show them as they are). Names, addresses and versions are invented.
