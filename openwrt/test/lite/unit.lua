-- Unit tests of segap-lite (plain Lua 5.3, no router, no lua-eco): JSON, hashes, config validation, the engine's
-- diff and apply order and stop on a fake router, the controller's apply/confirm/rollback, the USB part's
-- decisions, the WebSocket codec, the management agent's request handlers and telemetry.
--   lua5.3 unit.lua <segap-lite/src> <segapd/testdata/golden>
local src, golden = arg[1], arg[2]
package.path = src .. "/?.lua;" .. package.path

local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local R = require "sg.render"
local S = require "sg.sys"
local E = require "sg.engine"
local collect = require "sg.collect"

local passed, failed, current = 0, 0, ""
local function test(name, f)
	current = name
	local ok, err = pcall(f)
	if ok then
		passed = passed + 1
		print("  PASS  " .. name)
	else
		failed = failed + 1
		print("  FAIL  " .. name .. "\n        " .. tostring(err))
	end
end
local function eq(got, want, what)
	if got ~= want then
		error(("%s: got %s, want %s"):format(what or "value", tostring(got), tostring(want)), 2)
	end
end
local function ok(v, what) if not v then error((what or "expected true"), 2) end end
local function has(list, s)
	for _, x in ipairs(list) do if x == s then return true end end
	return false
end
local function anyHas(calls, prefix)
	for _, c in ipairs(calls) do if c:sub(1, #prefix) == prefix then return true end end
	return false
end
local function read(p)
	local f = assert(io.open(p, "rb"))
	local d = f:read("a")
	f:close()
	return d
end

-- ---------------------------------------------------------------- json and hashes

test("json: order kept, empty arrays and objects, Go's escapes", function()
	local v = json.decode('{"b":1,"a":[],"c":{},"d":"x<y&z\\u2028","e":[1,2.5,-3],"f":null,"g":true}')
	eq(json.encode(v), '{"b":1,"a":[],"c":{},"d":"x<y&z\\u2028","e":[1,2.5,-3],"f":null,"g":true}', "round trip")
	eq(json.encode(json.obj({ { "s", "a\"b\\c\n\t\1" } })), '{"s":"a\\"b\\\\c\\n\\t\\u0001"}', "escapes")
	eq(json.encode({ x = 1e21, y = 0.1, z = 6.0 }), '{"x":1e+21,"y":0.1,"z":6}', "numbers")
	eq(json.encode("\255ok"), '"\239\191\189ok"', "invalid UTF-8")
	eq(json.encode(json.decode('{"a":{"b":[1,{"c":2}]},"d":[]}'), "  "), '{\n  "a": {\n    "b": [\n      1,\n      {\n        "c": 2\n      }\n    ]\n  },\n  "d": []\n}', "indent")
	ok(json.decode("{bad") == nil, "bad JSON")
	eq(json.decode('"\\ud83d\\ude00"'), "\240\159\152\128", "surrogate pair")
end)

test("sha256, sha1, base64 test vectors", function()
	eq(U.sha256hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "sha256 empty")
	eq(U.sha256hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "sha256 abc")
	eq(U.sha256hex(string.rep("a", 1000)), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3", "sha256 1000a")
	eq(U.hex(U.sha1("abc")), "a9993e364706816aba3e25717850c26c9cd0d89d", "sha1 abc")
	eq(U.b64("any carnal pleas"), "YW55IGNhcm5hbCBwbGVhcw==", "b64")
	eq(U.b64("any carnal pleasu"), "YW55IGNhcm5hbCBwbGVhc3U=", "b64 1")
end)

-- ---------------------------------------------------------------- render

test("render: a very long network name adds no line to dnsmasq's file", function()
	local si = collect.fromJSON(read(golden .. "/one-group-2g/sysinfo.json"))
	local function comment(name)
		local c = assert(C.parse(read(golden .. "/one-group-2g/config.json")))
		c.groups[1].name = name
		local found
		for l in R.render(c, si).dnsmasq:gmatch("[^\n]*") do
			ok(#l < 1000, "a line of " .. #l .. " bytes")
			ok(not l:find("evil", 1, true), "the end of the name")
			found = l:match("^# (.*) %([%d./]+%)$") or found
		end
		return assert(found, "no comment")
	end
	local smile = "\240\159\152\128"
	eq(comment("Home"), "Home")
	eq(comment(smile:rep(100)), smile:rep(100), "100 letters of 4 bytes")
	for _, name in ipairs({ ("x"):rep(1021) .. "\ndhcp-script=/evil", ("x"):rep(1022) .. "dhcp-script=/evil", "a" .. smile:rep(400) .. "evil", ("\215\144"):rep(5000) }) do
		local got = comment(name)
		ok(#got >= 500 and #got <= 512 and utf8.len(got), #got .. " bytes are left of " .. #name)
	end
end)

-- ---------------------------------------------------------------- config

local function cfgFrom(path) return assert(C.parse(read(path))) end

test("config: the default config is valid and has profile p1", function()
	local c = C.default()
	eq(#C.validate(c), 0, "problems")
	eq(c.activeProfile, "p1", "active profile")
	eq(#c.groups, 2, "groups")
	ok(C.normalizeMAC(c.bssid), "bssid")
end)

test("config: unknown keys survive, keys sorted, router fields only when set", function()
	local c = assert(C.parse('{"zzz":{"keep":[1,{}]},"ssid":"A","groups":[{"id":"g1","x-extra":5}],"location":{"lat":1.5,"lon":2}}'))
	local out = c:marshal()
	ok(out:find('"zzz": {\n    "keep": [', 1, true), "unknown key kept")
	ok(out:find('"x-extra": 5', 1, true), "unknown group key kept")
	ok(not out:find('"bands"', 1, true) and not out:find('"uplink"', 1, true), "router fields absent")
	ok(out:find('"activeProfile": "",\n  "band5": false', 1, true), "sorted keys")
	local lat, lon = c:location()
	eq(lat, 1.5, "lat")
	eq(lon, 2, "lon")
end)

test("config: a phone's Android-only fields are kept, not checked", function()
	for _, iface in ipairs({ "wlan0", "usb", "usb:0e:5e:a1:00:7c:31" }) do
		local c = C.default()
		c.iface, c.bssid, c.wifiMode = iface, "nope", "KEEP"
		eq(#C.validate(c), 0, "problems with " .. iface)
		eq(assert(C.parse(c:marshal())).iface, iface, "iface kept")
	end
end)

test("config: validation messages (the app's)", function()
	local c = assert(C.parse('{"ssid":"","channel":14,"maxClients":0,"groups":[{"id":"Bad!","name":"N","password":"short","gateway":"10.0.0.0","prefix":24,"dhcpStart":"10.0.0.10","dhcpEnd":"10.0.0.20"}],"bands":["2g","2g"],"width5":30}'))
	local msgs = {}
	for _, p in ipairs(C.validate(c)) do msgs[p.path .. ": " .. p.message] = true end
	ok(msgs["ssid: Network name is empty"], "ssid")
	ok(msgs["channel: Channel must be 1-13"], "channel")
	ok(msgs["maxClients: Max devices must be 1-10"], "max")
	ok(msgs["groups[0].password: N: Password must be at least 8 characters"], "password")
	ok(msgs["groups[0].gateway: N: Gateway can't be the network or broadcast address"], "gateway")
	ok(msgs["groups[0].id: N: bad internal id"], "id")
	ok(msgs['bands: Bands must be "2g", "5g" or both'], "bands")
	ok(msgs["width5: 5 GHz width must be 20, 40 or 80 MHz"], "width5")
end)

test("config: profiles, network on/off, USB link editing", function()
	local c = C.default()
	local n = assert(c:selectProfile("p1"))
	eq(n.activeProfile, "p1", "select")
	ok(select(2, c:selectProfile("nope")) == "That profile no longer exists", "missing profile")
	eq(c:setGroupEnabled("g2", false), true, "off")
	local r, err = c:setGroupEnabled("g1", false)
	eq(err, "At least one network has to stay on", "last one")
	local l = c:suggestUsbLink("0e5ea100dd60", "", C.PHONE, { "10.48.1.1/24" })
	eq(l.id, "u1", "id")
	eq(l.serial, "0E5EA100DD60", "serial")
	eq(l.gateway, "10.48.2.1", "first free 10.48.K")
	c:setUsbLink(l)
	c.groups[1].canReach = { "u1" }
	c.groups[1].uplink = "usb:u1"
	ok(c:removeUsbLink("u1"), "removed")
	eq(#c.groups[1].canReach, 0, "reach dropped")
	eq(c.groups[1].uplink, "auto", "uplink auto")
end)

-- ---------------------------------------------------------------- render (lite specifics; the rest: golden)

test("render: a network's own Tailscale node is warned about and ignored", function()
	local c = cfgFrom(golden .. "/ts-exit-share/config.json")
	local si = collect.fromJSON(read(golden .. "/ts-exit-share/sysinfo.json"))
	local p = R.render(c, si)
	local warned = false
	for _, w in ipairs(p.warnings) do
		if w:find("needs the full SegAP edition", 1, true) then warned = true end
	end
	ok(warned, "warning")
	for _, s in ipairs(p.firewall) do ok(not s.name:find("^segap_t_") and not s.name:find("_exit$"), "no node zone " .. s.name) end
	for _, r in ipairs(p.rules) do ok(r.pref < 910 or r.pref > 930, "no exit rules") end
end)

-- ---------------------------------------------------------------- engine on a fake router

local function fakeRouter(case)
	local si = collect.fromJSON(read(golden .. "/" .. case .. "/sysinfo.json"))
	local f = S.fake()
	f:seed(si)
	return f, si
end

test("engine: a second apply of the same plan changes nothing", function()
	local f, si = fakeRouter("pinned-uplink")
	local c = cfgFrom(golden .. "/pinned-uplink/config.json")
	local e = E.new(f, E.defaultPaths())
	e.applied = E.emptyPlan()
	local plan = R.render(c, si)
	local rep, err = e:apply(plan)
	ok(not err, err)
	ok(rep.changed, "first apply changed")
	f:reset()
	rep, err = e:apply(R.render(c, si))
	ok(not err, err)
	eq(rep.changed, false, "changed")
	for _, call in ipairs(f.calls) do
		ok(call:find("^cat > /tmp/segap/") , "only bookkeeping: " .. call)
	end
end)

test("engine: a DHCP change restarts dnsmasq only; a Wi-Fi change reloads its radio only", function()
	local f, si = fakeRouter("eight-groups-both-bands")
	local c = cfgFrom(golden .. "/eight-groups-both-bands/config.json")
	local e = E.new(f, E.defaultPaths())
	e.applied = E.emptyPlan()
	assert(not select(2, e:apply(require("sg.render").render(c, si))))
	f:reset()
	c.groups[1].leaseHours = 5
	local rep = e:apply(R.render(c, si))
	ok(anyHas(f.calls, "/etc/init.d/dnsmasq restart"), "dnsmasq")
	ok(not anyHas(f.calls, "fw4 reload") and not anyHas(f.calls, "wifi reload"), "nothing else")
	f:reset()
	c.hidden = true
	rep = e:apply(R.render(c, si))
	eq(#rep.reloadedRadios, 2, "both radios carry the SSID")
	ok(not anyHas(f.calls, "fw4 reload") and not anyHas(f.calls, "/etc/init.d/dnsmasq"), "no firewall/dhcp")
	f:reset()
	c.channel = 3
	rep = e:apply(R.render(c, si))
	eq(table.concat(rep.reloadedRadios, ","), "radio0", "only the 2.4 GHz radio")
	ok(not anyHas(f.calls, "ifup") and not anyHas(f.calls, "ubus call network reload") and not anyHas(f.calls, "/etc/init.d/network"), "no netifd")
end)

test("engine: stop removes everything and UCI is byte-identical to before", function()
	local f, si = fakeRouter("usb-rc32-router")
	local before = f.uci:show("wireless") .. f.uci:show("firewall")
	local c = cfgFrom(golden .. "/usb-rc32-router/config.json")
	local e = E.new(f, E.defaultPaths())
	e.applied = E.emptyPlan()
	assert(not select(2, e:apply(require("sg.render").render(c, si))))
	ok(f.uci:show("wireless"):find("segap_ap_2g", 1, true), "applied")
	-- what the router shows after the apply: bridges, rules and tables
	f.onQuery = function(argv)
		local line = table.concat(argv, " ")
		if line == "ip -4 rule show" then return "0: from all lookup local\n941: from all iif br-sg-g1 lookup main suppress_prefixlength 0\n961: from all iif br-sg-g1 lookup 61101\n1001: from all iif wan lookup 1\n" end
		if line == "ip -4 route show table all" then return "default via 192.168.172.1 dev eth1 table 61101\ndefault via 192.168.112.1 dev wan table 1\n" end
		if line == "nft list tables" then return "table inet fw4\ntable inet segap\n" end
	end
	f:reset()
	assert(not e:stop())
	eq(f.uci:show("wireless") .. f.uci:show("firewall"), before, "UCI after stop")
	ok(anyHas(f.calls, "ip link del br-sg-"), "bridges")
	ok(anyHas(f.calls, "ip rule del pref 941 iif br-sg-g1 lookup main suppress_prefixlength 0"), "rule 941")
	ok(not anyHas(f.calls, "ip rule del pref 1001"), "GL's rules untouched")
	ok(anyHas(f.calls, "ip route flush table 61101") and not anyHas(f.calls, "ip route flush table 1"), "tables")
	ok(anyHas(f.calls, "nft delete table inet segap") and anyHas(f.calls, "fw4 reload"), "nft, fw4")
	ok(not f.files["/etc/segap/radio-orig.json"], "radio settings restored and forgotten")
	f:reset()
	f.onQuery = nil
	assert(not e:stop())
	ok(not anyHas(f.calls, "uci") and not anyHas(f.calls, "wifi") and not anyHas(f.calls, "fw4"), "a second stop does nothing")
end)

test("engine: stop puts a radio's options back in their order (UCI's set moves a changed option to the end)", function()
	local f, si = fakeRouter("one-group-2g")
	local before = f.uci:show("wireless")
	local c = cfgFrom(golden .. "/one-group-2g/config.json")
	local e = E.new(f, E.defaultPaths())
	e.applied = E.emptyPlan()
	local plan = R.render(c, si)
	e:noteRadioOrder(plan)
	ok(f.files["/etc/segap/radio-order.json"]:find('"radio0":["type","band","channel","htmode"]', 1, true), "order kept")
	assert(not select(2, e:apply(plan)))
	-- what real UCI does: the changed options went to the end of the section
	local s = f.uci:find("wireless", "radio0")
	s.opts.extra = { "x" }
	s.order = { "type", "band", "extra", "channel", "htmode" }
	assert(not e:stop())
	local now = f.uci:show("wireless")
	ok(now:find("radio0.band='2g'\nwireless.radio0.channel='auto'\nwireless.radio0.htmode='HT40'\nwireless.radio0.extra='x'", 1, true), now)
	ok(not f.files["/etc/segap/radio-order.json"], "order file gone")
	eq(select(2, now:gsub("\n", "")), select(2, before:gsub("\n", "")) + 1, "the same options (plus the one added meanwhile)")
end)

-- ---------------------------------------------------------------- the ports' filter (devices kept apart)

local PF = require "sg.portfilter"

-- filterRouter is a router with SegAP on and the Guest network's port there; its tc and nft keep filters as the real
-- ones do. tc = "missing" (not installed), "nomodule"; egress: nft can filter at a port's egress (kernel 5.16).
local function filterRouter()
	local f, si = fakeRouter("one-group-2g")
	local r = { f = f, tc = "ok", egress = false, filters = {}, clsact = {}, chains = {} }
	local function dev(argv) for i, a in ipairs(argv) do if a == "dev" then return argv[i + 1] end end end
	f.onQuery = function(argv)
		local line = table.concat(argv, " ")
		if U.has(line, "tc filter show ") and r.tc ~= "missing" then
			local out = {}
			for _, x in ipairs(r.filters[dev(argv)] or {}) do
				local head = ("filter protocol %s pref %d %s chain 0"):format(x.proto, x.pref, x.kind)
				out[#out + 1] = head .. " \n" .. head .. " handle " .. x.handle .. " \n  not_in_hw\n\taction order 1: gact action " .. x.action .. "\n"
			end
			return table.concat(out)
		end
		if U.has(line, "nft list chain netdev segap ") and r.chains[argv[#argv]] then
			return ("table netdev segap {\n\tchain x {\n\t\ttype filter hook egress%s priority filter; policy accept;\n\t\tmeta protocol 0x0001 drop\n\t}\n}\n")
				:format(r.unbound and "" or ' device "' .. argv[#argv] .. '"')
		end
	end
	f.onExec = function(argv)
		local line, d = table.concat(argv, " "), dev(argv)
		if argv[1] == "nft" and argv[2] == "delete" and argv[3] == "chain" then r.chains[argv[#argv]] = nil end
		if argv[1] ~= "tc" then return nil end
		if r.tc == "missing" then return line .. ": exit status 127: sh: tc: not found" end
		if argv[2] == "qdisc" then
			if r.tc == "nomodule" then return line .. ": exit status 2: Error: Specified qdisc kind is unknown." end
			r.clsact[d] = true
		elseif argv[3] == "add" then
			local pref = tonumber(line:match(" pref (%d+)"))
			for _, x in ipairs(r.filters[d] or {}) do
				if x.pref == pref then return line .. ": exit status 2: RTNETLINK answers: File exists" end
			end
			r.filters[d] = r.filters[d] or {}
			table.insert(r.filters[d], { proto = "802_3", pref = pref, kind = "matchall", handle = line:match(" handle (%S+)"), action = "drop" })
			if r.race then return line .. ": exit status 2: " .. r.race end
		elseif argv[3] == "del" then
			local pref = tonumber(line:match(" pref (%d+)"))
			for i, x in ipairs(r.filters[d] or {}) do if x.pref == pref then table.remove(r.filters[d], i) break end end
		end
	end
	local input = f.execInput
	f.execInput = function(self, stdin, argv)
		local err = input(self, stdin, argv)
		local chain = stdin:match("add chain netdev segap (%S+)")
		if not chain then return err end
		if not r.egress then return "nft -f -: exit status 1: Error: Could not process rule: Not supported" end
		r.chains[chain] = true
	end
	local c = cfgFrom(golden .. "/one-group-2g/config.json")
	r.e = E.new(f, E.defaultPaths())
	r.e.applied = E.emptyPlan()
	r.now = 1000
	r.e.now = function() return r.now end
	function r.apply(see)
		c.groups[1].devicesSeeEachOther = see
		local rep, err = r.e:apply(R.render(c, si))
		assert(not err, err)
		r.e.quietUntil = 0
		return rep
	end
	r.apply(false)
	r.port = r.e.applied.ports[1]
	f:addDir("/sys/class/net", r.port.name)
	f.files["/sys/class/net/" .. r.port.name .. "/ifindex"] = "53\n"
	function r.on() return PF.has(f, r.port.name) end
	return r
end

test("render: hairpin is never on; devices kept apart are isolated and get the filter", function()
	local c = cfgFrom(golden .. "/see-each-other/config.json")
	local si = collect.fromJSON(read(golden .. "/see-each-other/sysinfo.json"))
	local seen = {}
	for _, p in ipairs(R.render(c, si).ports) do
		eq(p.hairpin, false, p.name .. " hairpin")
		eq(p.isolated, p.dropLocal, p.name)
		seen[p.dropLocal] = true
	end
	ok(seen[true] and seen[false], "both kinds in the case")
end)

test("port filter: set before the port is bridged and up; set again and File exists are fine", function()
	local r = filterRouter()
	r.f:reset()
	local err, filter = E.attachPort(r.f, r.port)
	ok(not err and not filter, err or filter)
	local n = r.port.name
	eq(r.f.calls[1], "tc qdisc replace dev " .. n .. " clsact", "first")
	eq(r.f.calls[2], "tc filter add dev " .. n .. " egress protocol 802_3 pref 1 handle 0x5e6a matchall action drop", "second")
	eq(r.f.calls[3], "ip link set dev " .. n .. " master " .. r.port.bridge, "third")
	eq(r.f.calls[4], "echo 0 > /sys/class/net/" .. n .. "/brport/hairpin_mode", "hairpin")
	eq(r.f.calls[5], "echo 1 > /sys/class/net/" .. n .. "/brport/isolated", "isolated")
	r.f:reset()
	ok(not PF.set(r.f, n, true) and #r.f.calls == 0, "there already")
	-- the hotplug script sets it at the same moment
	for _, answer in ipairs({ "RTNETLINK answers: File exists", "Error: Filter already exists." }) do
		r = filterRouter()
		r.race = answer
		ok(not PF.set(r.f, n, true) and r.on() and not next(r.chains), answer .. " then read back")
	end
end)

test("port filter: another program's filter is neither taken for SegAP's nor removed", function()
	local r = filterRouter()
	local n = r.port.name
	local theirs = { proto = "ip", pref = 1, kind = "matchall", handle = "0x1", action = "pass" }
	r.filters[n] = { theirs }
	ok(not r.on(), "not SegAP's")
	ok(not PF.set(r.f, n, true) and r.on() and r.filters[n][2].pref == 2, "next to it")
	ok(not PF.set(r.f, n, false) and #r.filters[n] == 1 and r.filters[n][1] == theirs and r.clsact[n], "only SegAP's goes, clsact stays")
	theirs.proto, theirs.action = "802_3", "drop"
	ok(not r.on(), "an equal one is not SegAP's")
	theirs.proto, theirs.action = "all", "pass"
	eq(PF.set(r.f, n, true), PF.foreign, "one that lets everything pass first")
	ok(not anyHas(r.f.calls, "tc qdisc del"), "the qdisc is never deleted")
end)

test("port filter: without tc or its modules nftables where the kernel can, else a warning; the network stays on", function()
	for _, tc in ipairs({ "missing", "nomodule" }) do
		local r = filterRouter()
		local n = r.port.name
		r.tc, r.egress = tc, true
		r.e:ensurePorts()
		ok(r.chains[n] and next(r.e:openBridges()) == nil, tc .. ": nft")
		ok(not PF.set(r.f, n, false) and not r.chains[n], tc .. ": nft off")
		r = filterRouter()
		r.tc = tc
		r.e:ensurePorts()
		ok(anyHas(r.f.calls, "ip link set dev " .. n .. " master") and anyHas(r.f.calls, "ip link set dev " .. n .. " up"), tc .. ": attached")
		local why = r.e:openBridges()[r.port.bridge]
		ok(why and why:find("opkg install tc-tiny", 1, true), tc .. ": " .. tostring(why))
		local st = require("sg.status").build({ running = true, state = "running", plan = r.e.applied, open = r.e:openBridges() })
		eq(st.groups[1].notSeparated, true, "notSeparated")
		ok(table.concat(st.warnings, "\n"):find(r.e.applied.groups[1].name .. ": its devices are not kept apart", 1, true), "warning")
		r.f:reset()
		r.e:ensurePorts()
		eq(#r.f.calls, 0, "not tried at every pass")
		-- a retry touches the filter alone, and leaves the log alone
		local lines, S = 0, require "sg.sys"
		r.e.logf = function() lines = lines + 1 end
		r.e.sys, r.now = S.logged(r.f, r.e.logf), r.now + 30
		r.e:ensurePorts()
		ok(#r.f.calls > 0 and not anyHas(r.f.calls, "ip link") and lines == 0, tc .. ": a quiet retry, " .. lines .. " lines")
		r.tc, r.now = "ok", r.now + 30
		r.e:ensurePorts()
		ok(r.on() and next(r.e:openBridges()) == nil, tc .. ": installed later")
	end
end)

test("port filter: a chain whose interface is gone filters nothing; another program's filter that goes again", function()
	local r = filterRouter()
	local n = r.port.name
	r.tc, r.egress = "missing", true
	r.e:ensurePorts()
	ok(r.on(), "nft")
	r.unbound = true
	ok(not r.on(), "bound to nothing")
	r = filterRouter()
	r.filters[n] = { { proto = "all", pref = 1, kind = "matchall", handle = "0x1", action = "pass" } }
	r.e:ensurePorts()
	ok(r.e:openBridges()[r.port.bridge], "a warning")
	r.filters[n], r.now = nil, r.now + 30
	r.e:ensurePorts()
	ok(r.on() and next(r.e:openBridges()) == nil, "the warning goes")
end)

test("port filter: lost, a new port after a restart of hostapd, and the switch changed at run time", function()
	local r = filterRouter()
	local n = r.port.name
	r.e:ensurePorts()
	ok(r.on(), "attached with the filter")
	r.f:reset()
	r.e:ensurePorts()
	eq(#r.f.calls, 0, "nothing to do")
	r.f.files["/sys/class/net/" .. n .. "/brport/isolated"] = "0\n"
	r.e:ensurePorts()
	eq(U.trim(r.f.files["/sys/class/net/" .. n .. "/brport/isolated"]), "1", "isolated")
	r.f.files["/sys/class/net/" .. n .. "/brport/hairpin_mode"] = "1\n"
	r.e:ensurePorts()
	eq(U.trim(r.f.files["/sys/class/net/" .. n .. "/brport/hairpin_mode"]), "0", "hairpin")
	r.filters[n], r.now = nil, r.now + 30
	r.e:ensurePorts()
	ok(r.on(), "a lost filter")
	r.filters[n] = nil
	r.f.files["/sys/class/net/" .. n .. "/ifindex"] = "55\n"
	r.e:ensurePorts()
	ok(r.on(), "a new port, at once")
	local rep = r.apply(true)
	ok(not r.on() and #rep.reloadedRadios == 0, "devices may see each other: no filter")
	r.apply(false)
	ok(r.on(), "and back")
	ok(r.f.files["/tmp/segap/ports.json"]:find('"name":"' .. n:gsub("%-", "%%-") .. '"[^}]*"dropLocal":true'), "the port map, as the hotplug script reads it")
end)

test("port filter: a port that goes in the middle of an apply doesn't fail it", function()
	local r = filterRouter()
	r.e:ensurePorts()
	local old, cmd = r.f.onExec, "ip link set dev " .. r.port.name .. " master " .. r.port.bridge
	r.f.onExec = function(argv)
		if table.concat(argv, " ") == cmd then
			r.f.files["/sys/class/net/" .. r.port.name .. "/ifindex"] = "55\n"
			return cmd .. ": exit status 1: Cannot find device"
		end
		return old(argv)
	end
	r.apply(true) -- asserts that it worked
end)

test("port filter: the hotplug path takes the port map, and closes every port while there is none", function()
	local r = filterRouter()
	local map = "/tmp/segap/ports.json"
	r.f.files[map] = nil
	E.filterNewPort(r.f, map, "segap-2g-v9")
	ok(PF.has(r.f, "segap-2g-v9"), "at boot")
	r.f.files[map] = '[{"name":"segap-2g-v1","dropLocal":false},{"name":"segap-2g-v2","dropLocal":true}]'
	E.filterNewPort(r.f, map, "segap-2g-v1")
	E.filterNewPort(r.f, map, "segap-2g-v2")
	ok(not PF.has(r.f, "segap-2g-v1") and PF.has(r.f, "segap-2g-v2"), "by the map")
end)

-- ---------------------------------------------------------------- the controller (apply, confirm, rollback)

local function routerFake()
	local f, si = fakeRouter("one-group-2g")
	f.uci = require("sg.uci").store(f.uci:show("wireless") .. f.uci:show("firewall") ..
		"network.lan=interface\nnetwork.lan.device='br-lan'\n")
	f.files["/proc/uptime"] = "100.00 50.00\n"
	f.files["/proc/sys/kernel/random/boot_id"] = "boot-1\n"
	local dump = { interface = {} }
	for _, i in ipairs(si.interfaces) do
		local addrs = {}
		for _, a in ipairs(i.addrs or {}) do
			local ip, p = a:match("^(.-)/(%d+)$")
			addrs[#addrs + 1] = { address = ip, mask = tonumber(p) }
		end
		local routes = {}
		if i.default then routes[1] = { target = "0.0.0.0", mask = 0, nexthop = i.gateway, metric = 10 } end
		dump.interface[#dump.interface + 1] = { interface = i.name, up = i.up, l3_device = i.device, ["ipv4-address"] = addrs, route = routes }
	end
	f.queries["ubus call network.interface dump"] = json.encode(dump)
	return f
end

local function newCtl(f)
	local paths = E.defaultPaths()
	local logs = {}
	local ctl = require("sg.controller").new(f, paths, function(fmt, ...) logs[#logs + 1] = fmt:format(...) end, nil)
	local n = 0
	ctl.newToken = function() n = n + 1 return "tok" .. n end
	return ctl, logs
end

test("controller: apply arms the rollback, confirm keeps it", function()
	local f = routerFake()
	local ctl = newCtl(f)
	local c = C.default()
	c.groups[1].gateway, c.groups[1].dhcpStart, c.groups[1].dhcpEnd = "10.211.1.1", "10.211.1.100", "10.211.1.200"
	local res = assert(ctl:apply({ config = json.decode(c:marshal()), rollbackS = 60 }))
	eq(res.ok, true, "ok")
	eq(res.token, "tok1", "token")
	ok(f.files["/etc/segap/pending.json"], "pending saved")
	ok(f.files["/etc/segap/config.json"], "config saved")
	assert(ctl:confirm("tok1"))
	ok(not f.files["/etc/segap/pending.json"], "pending cleared")
	eq(select(2, ctl:confirm("other")), nil, "nothing pending: ok")
end)

test("controller: no confirm within the rollback time restores the previous config", function()
	local f = routerFake()
	local ctl = newCtl(f)
	local c1 = C.default()
	local r1 = assert(ctl:apply({ config = json.decode(c1:marshal()), rollbackS = 0 }))
	eq(r1.token ~= nil, true, "first applied")
	local first = f.files["/etc/segap/config.json"]
	local c2 = C.default()
	c2.ssid = "Changed"
	local r2 = assert(ctl:apply({ config = json.decode(c2:marshal()), rollbackS = 60 }))
	ok(f.files["/etc/segap/config.json"]:find('"ssid": "Changed"', 1, true), "applied")
	f.files["/proc/uptime"] = "200.00 50.00\n"
	ctl:tick()
	eq(f.files["/etc/segap/config.json"], first, "config back")
	ok(f.uci:show("wireless"):find("ssid='SegAP'", 1, true), "Wi-Fi back")
	eq(select(2, ctl:confirm(r2.token)), "too late: that change was rolled back", "late confirm")
end)

test("controller: a config with problems is refused with {path, message}", function()
	local f = routerFake()
	local ctl = newCtl(f)
	local c = C.default()
	c.groups[1].gateway = "192.168.81.1" -- the LAN's subnet (sysinfo)
	local res = assert(ctl:apply({ config = json.decode(c:marshal()) }))
	eq(res.ok, false, "refused")
	local found = false
	for _, p in ipairs(res.problems) do
		if p.message:find("overlaps the router's network lan", 1, true) then found = true end
	end
	ok(found, "overlap problem")
	ok(not f.files["/etc/segap/config.json"] or not f.files["/etc/segap/config.json"]:find("192.168.81.1", 1, true), "not saved")
end)

test("controller: stop is persistent and removes SegAP's sections", function()
	local f = routerFake()
	local before = f.uci:show("wireless") .. f.uci:show("firewall")
	local ctl = newCtl(f)
	assert(ctl:apply({ config = json.decode(C.default():marshal()), rollbackS = 0 }))
	assert(not ctl:stop(true))
	ok(f.files["/etc/segap/stopped"], "stopped marker")
	eq(f.uci:show("wireless") .. f.uci:show("firewall"), before, "UCI back")
	local st = ctl:status()
	eq(st.state, "stopped", "state")
end)

-- ---------------------------------------------------------------- the USB part

local usb = require "sg.usb"

test("usb: GL's tethering correction decisions", function()
	local function d(t)
		t.boards, t.others, t.noBoardFor = t.boards or {}, t.others or {}, t.noBoardFor or 0
		return usb.decideTethering(t).kind
	end
	eq(d({ exists = true, ifname = "eth1", boards = { "eth1" } }), "disable", "board only")
	eq(usb.decideTethering({ exists = true, ifname = "eth1", boards = { "eth1" }, others = { "usb0", "usb1" }, noBoardFor = 0 }).ifname, "usb1", "switch")
	eq(d({ exists = true, ifname = "eth1", disabled = true, marker = true, noBoardFor = 121 }), "restore", "no board for 2 min")
	eq(d({ exists = true, ifname = "eth1", disabled = true, marker = true, noBoardFor = 60 }), "", "the board restarting")
	eq(d({ exists = true, ifname = "eth1", disabled = true, marker = true, others = { "usb1" }, noBoardFor = 16 }), "restore", "a phone to use")
	eq(d({ exists = true, ifname = "eth1", disabled = true, marker = true, noBoardFor = 5 }), "", "grace")
	eq(d({ exists = true, ifname = "eth1", marker = true }), "forget", "turned on by someone else")
	eq(d({ exists = false, marker = true }), "forget", "gone")
end)

test("usb: boards found in a fake sysfs, the link comes up from a DHCP event", function()
	local f = S.fake()
	local base = "/sys/bus/usb/devices/1-1"
	f.dirs["/sys/bus/usb/devices"] = { "1-1", "1-1:1.0", "usb1" }
	f.files[base .. "/idVendor"], f.files[base .. "/idProduct"] = "303a\n", "4071\n"
	f.files[base .. "/serial"], f.files[base .. "/bcdDevice"] = "0e:5e:a1:00:dd:60\n", "0181\n"
	f.dirs[base] = { "1-1:1.0", "1-1:1.2" }
	f.dirs[base .. "/1-1:1.0/net"] = { "eth2" }
	f.dirs[base .. "/1-1:1.2/tty"] = { "ttyACM0" }
	f.files[base .. "/1-1:1.0/net/eth2/ifindex"] = "7\n"
	f.files[base .. "/1-1:1.0/net/eth2/address"] = "AA:BB:CC:00:11:22\n"
	f.files["/sys/class/net/eth2/ifindex"] = "7\n"
	f.files["/sys/class/net/eth2/flags"] = "0x1003\n"
	f.dirs["/sbin"] = { "udhcpc" }
	local scan = usb.scan(f)
	eq(#scan.boards, 1, "one board")
	local b = scan.boards[1]
	eq(b.serial, "0E5EA100DD60", "serial")
	eq(b.fw, "1.8.1", "fw")
	eq(b.iface .. " " .. b.tty .. " " .. b.mac, "eth2 ttyACM0 aa:bb:cc:00:11:22", "iface, tty, mac")
	local m = usb.new(f, usb.defaultPaths(), function() end)
	local t = 1000
	m.now = function() return t end
	local asked = {}
	m.api = function(host, serial)
		return { host = host, serial = serial, get = function(_, path)
			asked[#asked + 1] = host .. path
			if path == "/api/status" then
				return json.decode('{"sys":{"fw":"1.8.1","hostname":"rc32-dd60","caps":{"usb_modes":["lan","wan"]}},"usb":{"mode":"lan"},"lans":[{"iface":"halow","up":true,"ip":"192.168.150.1","mask":"255.255.255.0"}]}'), nil, "{}"
			end
			return json.decode('{"units":[{"name":"rc32-dd60","ip":"192.168.150.1","self":true}],"devices":[{"mac":"aa:bb:cc:00:11:22","ip":"192.168.172.100"},{"mac":"02:00:00:00:00:01","ip":"192.168.150.20","unit":"rc32-dd60"}]}'), nil, "{}"
		end }
	end
	m.talk = function() return nil, "no console in the test" end
	local c = C.default()
	c:setUsbLink(assert(C.parseLink({ id = "u1", name = "Board", serial = "0E5EA100DD60", mode = "RC32_ROUTER", internetSource = true,
		remoteSubnets = json.arr({ "192.168.150.0/24" }) })))
	local res = m:pass(c, true)
	ok(anyHas(f.calls, "/sbin/udhcpc -i eth2 -s /usr/libexec/segap/udhcpc.sh -p /tmp/segap/udhcpc.u1.pid"), "DHCP client")
	eq(m:facts().links[1].state, "starting", "starting")
	ok(m:dhcp({ event = "bound", interface = "eth2", ip = "192.168.172.100", mask = "24", router = "192.168.172.1" }), "lease")
	t = t + 2
	res = m:pass(c, true)
	local li = m:facts().links[1]
	eq(li.state .. " " .. li.ip .. " " .. li.subnet .. " " .. li.table, "up 192.168.172.100 192.168.172.0/24 61000", "up")
	ok(res.changed, "facts changed")
	ok(anyHas(f.calls, "ip rule add pref 950 from 192.168.172.100 lookup 61000"), "rule")
	ok(anyHas(f.calls, "ip route replace 192.168.150.0/24 via 192.168.172.1 dev eth2 proto 83"), "remote route")
	local st = m:status(c)
	eq(st.links[1].state, "up", "status")
	eq(st.boards[1].linkId, "u1", "board's link")
	ok(has(asked, "192.168.172.1/api/status") and has(asked, "192.168.172.1/api/clients"), "the board's API polled")
	eq(st.links[1].board.summary.hostname, "rc32-dd60", "board summary")
	eq(#st.devices, 1, "devices merged without the router's own USB end")
	eq(st.devices[1].mac, "02:00:00:00:00:01", "device")
	eq(st.links[1].board.summary.lanSubnets[1], "192.168.150.0/24", "fill from the board")
	ok(m:dhcp({ event = "deconfig", interface = "eth2" }), "lease lost")
	f:reset()
	assert(not m:stop())
	ok(anyHas(f.calls, "ip rule del pref 950 from 192.168.172.100 lookup 61000"), "stop removes the rule")
end)

test("usb: a silent board's link starts over, with a doubling wait; gone interfaces leave no records", function()
	local f = S.fake()
	local base = "/sys/bus/usb/devices/1-1"
	local function plug(ifindex)
		f.dirs["/sys/bus/usb/devices"] = { "1-1", "1-1:1.0", "usb1" }
		f.files[base .. "/idVendor"], f.files[base .. "/idProduct"] = "303a\n", "4071\n"
		f.files[base .. "/serial"], f.files[base .. "/bcdDevice"] = "0e:5e:a1:00:dd:60\n", "0181\n"
		f.dirs[base] = { "1-1:1.0", "1-1:1.2" }
		f.dirs[base .. "/1-1:1.0/net"] = { "eth2" }
		f.dirs[base .. "/1-1:1.2/tty"] = { "ttyACM0" }
		f.files[base .. "/1-1:1.0/net/eth2/ifindex"] = ifindex .. "\n"
		f.files[base .. "/1-1:1.0/net/eth2/address"] = "AA:BB:CC:00:11:22\n"
		f.files["/sys/class/net/eth2/ifindex"] = ifindex .. "\n"
		f.files["/sys/class/net/eth2/flags"] = "0x1003\n"
	end
	plug(7)
	f.dirs["/sbin"] = { "udhcpc" }
	local answers = true
	f.onQuery = function(argv)
		if argv[1] == "ping" and argv[#argv] == "192.168.172.1" then return answers and "1 packets received" or nil end
		return nil
	end
	local m = usb.new(f, usb.defaultPaths(), function() end)
	local t = 1000
	m.now = function() return t end
	m.api = function() return { get = function() return nil, "no board API in the test" end } end
	m.talk = function() return nil, "no console in the test" end
	local c = C.default()
	c:setUsbLink(assert(C.parseLink({ id = "u1", name = "Board", serial = "0E5EA100DD60", mode = "RC32_ROUTER" })))
	m:pass(c, true)
	ok(m:dhcp({ event = "bound", interface = "eth2", ip = "192.168.172.100", mask = "24", router = "192.168.172.1" }), "lease")
	m:pass(c, true)
	eq(m:facts().links[1].state, "up", "up")
	for _ = 1, 12 do t = t + 10; m:pass(c, true) end
	eq(m:facts().links[1].state, "up", "up while it answers")
	answers = false
	t = t + usb.BoardSilent - 10
	m:pass(c, true)
	eq(m:facts().links[1].state, "up", "still up before BoardSilent")
	f:reset()
	t = t + 10
	m:pass(c, true)
	eq(m:facts().links[1].state, "starting", "started over")
	eq(m:facts().links[1].id, "u1", "keeps its id")
	f:reset()
	m:pass(c, true)
	ok(anyHas(f.calls, "/sbin/udhcpc -i eth2"), "a new DHCP client")
	-- A new lease, still silent: the next restart waits twice as long.
	ok(m:dhcp({ event = "bound", interface = "eth2", ip = "192.168.172.100", mask = "24", router = "192.168.172.1" }), "lease 2")
	m:pass(c, true)
	t = t + usb.BoardSilent + 10
	m:pass(c, true)
	eq(m:facts().links[1].state, "up", "no restart before the doubled wait")
	t = t + 2 * usb.BoardRestart - usb.BoardSilent
	m:pass(c, true)
	eq(m:facts().links[1].state, "starting", "restarted after the doubled wait")
	-- The board restarts and comes back as a new interface: the old record goes.
	m:pass(c, true)
	f.dirs[base .. "/1-1:1.0/net"] = nil
	f.files["/sys/class/net/eth2/ifindex"] = nil
	f.dirs["/sys/bus/usb/devices"] = { "usb1" }
	m:pass(c, true)
	plug(9)
	m:pass(c, true)
	local keys = {}
	for k in pairs(m.orig) do keys[#keys + 1] = k end
	table.sort(keys)
	eq(table.concat(keys, ","), "eth2/9", "only the live interface's record")
end)

-- ---------------------------------------------------------------- the WebSocket codec

local WS = require "sg.ws"

test("ws: frames, masking, lengths, close codes, the handshake key", function()
	local function reader(s)
		local i = 1
		return function(n)
			if i + n - 1 > #s then return nil, "eof" end
			local d = s:sub(i, i + n - 1)
			i = i + n
			return d
		end
	end
	for _, n in ipairs({ 0, 5, 125, 126, 65535, 65536, 70000 }) do
		local p = string.rep("x", n)
		local f = assert(WS.readFrame(reader(WS.encodeFrame(WS.OP_TEXT, p, true, "\1\2\3\4"))))
		eq(#f.payload, n, "length " .. n)
		eq(f.payload, p, "payload " .. n)
		ok(f.fin and f.op == WS.OP_TEXT, "fin, op")
	end
	eq(WS.encodeFrame(WS.OP_TEXT, "Hello", true, "\55\250\33\61"), "\129\133\55\250\33\61\127\159\77\81\88", "RFC 6455 masked Hello")
	eq(WS.encodeFrame(WS.OP_TEXT, "Hello", false), "\129\5Hello", "unmasked")
	eq(WS.acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "accept key")
	local code, reason = WS.parseClose(WS.closePayload(4001, "revoked"))
	eq(code .. " " .. reason, "4001 revoked", "close")
	eq(WS.parseClose(""), 1005, "no code")
	eq(select(2, WS.readFrame(reader("\137\254\0\200" .. string.rep("x", 200)))), "protocol", "long control frame")
	eq(select(2, WS.readFrame(reader("\129\127" .. string.pack(">I8", 5 * 1024 * 1024)))), "too big", "too big")
	local t = assert(WS.parseURL("https://mgmt.example.ts.net/prefix/agent/v1/ws"))
	eq(t.host .. " " .. t.port .. " " .. t.path .. " " .. t.hostHeader, "mgmt.example.ts.net 443 /prefix/agent/v1/ws mgmt.example.ts.net", "url")
	t = assert(WS.parseURL("http://100.64.1.2:8080/agent/v1/ws"))
	eq(t.hostHeader .. " " .. tostring(t.tls), "100.64.1.2:8080 false", "url with port")
end)

-- ---------------------------------------------------------------- the management agent

local mg = require "sg.mgmt"

test("mgmt: addresses, deep links, backoff, batches, the offline buffer", function()
	eq(mg.normalizeURL("Segap-Mgmt.Example.ts.net/"), "https://segap-mgmt.example.ts.net", "https assumed")
	eq(mg.normalizeURL("http://100.64.0.1:80/x/"), "http://100.64.0.1/x", "default port dropped")
	eq(mg.normalizeURL("ftp://x"), "", "scheme")
	eq(mg.normalizeURL("https://u:p@x"), "", "user info")
	local u, c = mg.parseDeepLink("segap://mgmt/enroll?u=https%3A%2F%2Fm.example.net&c=K7Q2-M9XD-4H")
	eq(u .. " " .. c, "https://m.example.net K7Q2-M9XD-4H", "deep link")
	eq(mg.delayFor(0, 0.5), 2, "2 s")
	eq(mg.delayFor(10, 0.5), 300, "at most 300 s")
	ok(mg.delayFor(0, 0) >= 1.599 and mg.delayFor(0, 1) <= 2.401, "jitter")
	local r = mg.batchRanges({ 10, 10, 10, 10, 10 }, 2, 100)
	eq(#r .. ":" .. r[1][1] .. "-" .. r[1][2] .. "," .. r[3][1] .. "-" .. r[3][2], "3:1-2,5-5", "batches")
	local now = 10 * 86400000
	local b = mg.telBuffer(function() return now end)
	b.add("a", now - 1000)
	b.add("b", now - 500)
	eq(#b.list(), 1, "one per 5-minute window")
	b.add("c", now - 600000)
	eq(table.concat(b.list(), ","), "b,c", "kept by window")
	now = now + 86400000
	eq(#b.list(), 0, "24 h")
end)

test("mgmt: node.http checks and targets", function()
	local r, err = mg.parseRelay({ target = { serial = "0e5ea100dd60" }, method = "post", path = "/api/config", body = "{}",
		query = { watch = "1", b = 2 } }, 15)
	ok(r, err and err.message)
	eq(r.method .. " " .. r.query .. " " .. r.timeout, "POST b=2&watch=1 10", "relay")
	eq(select(2, mg.parseRelay({ target = { ip = "1.2.3.4" }, path = "/etc/passwd" }, 15)).message, "path must be an /api/ path", "path")
	eq(select(2, mg.parseRelay({ target = { ip = "1.2.3.4" }, path = "/api/../x" }, 15)).message, "path must be an /api/ path", "dots")
	local boards = { { serial = "0E5EA100DD60", up = true, peer = "192.168.172.1", ownIP = "192.168.172.100",
		subnet = "192.168.172.0/24", remotes = { "192.168.150.0/24" }, listed = { "10.9.9.9" } } }
	local host, port, ls = mg.resolveRelay({ serial = "0E5EA100DD60" }, boards)
	eq(host .. " " .. port .. " " .. ls, "192.168.172.1 80 0E5EA100DD60", "by serial")
	eq(select(2, mg.resolveRelay({ ip = "8.8.8.8", port = 80 }, boards)).code, "forbidden", "public")
	eq(select(2, mg.resolveRelay({ ip = "192.168.172.100", port = 80 }, boards)).code, "forbidden", "the router")
	eq(mg.resolveRelay({ ip = "192.168.150.7", port = 80 }, boards), "192.168.150.7", "behind the board")
	eq(select(2, mg.resolveRelay({ ip = "10.9.9.9", port = 80 }, boards)).code, "forbidden", "listed only (not routed)")
	local _, _, l80 = mg.resolveRelay({ ip = "192.168.172.1", port = 80 }, boards)
	local _, _, l81 = mg.resolveRelay({ ip = "192.168.172.1", port = 8080 }, boards)
	eq(l80 .. "|" .. l81, "0E5EA100DD60|", "the saved login on port 80 only")
	eq(select(2, mg.resolveRelay({ ip = "10.1.1.1", port = 80 }, boards)).code, "forbidden", "elsewhere")
	local res = mg.relayResult(200, "image/png", "\137PNG")
	ok(res.bodyB64 and not res.body, "binary as base64")
end)

test("mgmt: node.http signed requests (HaLowRouter 1.9)", function()
	local base = { target = { ip = "192.168.150.7" }, method = "POST", path = "/api/config" }
	local function with(extra)
		local a = {}
		for k, v in pairs(base) do a[k] = v end
		for k, v in pairs(extra) do a[k] = v end
		return a
	end
	local sig = "v1 kid=ba7d4e6aec199216 nonce=00112233445566778899aabb sig=" .. ("ab"):rep(32)
	local r, err = mg.parseRelay(with({ headers = { ["x-hlr-auth"] = sig } }), 15)
	ok(r, err and err.message)
	eq(r.authHeader, sig, "X-HLR-Auth passed (any case)")
	eq(select(2, mg.parseRelay(with({ headers = { Cookie = "a" } }), 15)).code, "invalid", "other header")
	eq(select(2, mg.parseRelay(with({ headers = { ["X-HLR-Auth"] = sig, ["x-hlr-auth"] = sig } }), 15)).code, "invalid", "twice")
	eq(select(2, mg.parseRelay(with({ headers = { ["X-HLR-Auth"] = "a\nb" } }), 15)).code, "invalid", "control character")
	eq(select(2, mg.parseRelay(with({ headers = { ["X-HLR-Auth"] = sig }, auth = { user = "admin", pass = "x" } }), 15)).code,
		"invalid", "Basic with a signed request")
	eq(select(2, mg.parseRelay(with({ path = "/api/factory" }), 15)).code, "forbidden", "factory without dangerous")
	eq(select(2, mg.parseRelay(with({ path = "/api/MGMT/unpair/" }), 15)).code, "forbidden", "unpair, other case")
	ok(mg.parseRelay(with({ path = "/api/factory", dangerous = true }), 15), "factory, dangerous")
	eq(select(2, mg.parseRelay(with({ dangerous = "yes" }), 15)).code, "invalid", "dangerous not a boolean")
	local q = mg.parseRelay(with({ query = { if_rev = "9f86d081884c7d65", confirm_s = "120", note = "a b" } }), 15)
	eq(q.query, "confirm_s=120&if_rev=9f86d081884c7d65&note=a%20b", "query sorted by key, %20")
	local res = mg.relayResult(200, "application/json", "{}", { ["x-hlr-rsig"] = ("cd"):rep(32), ["x-hlr-next"] = "ffeeddccbbaa998877665544",
		["x-hlr-other"] = "1", ["set-cookie"] = "x", ["x-hlr-bad"] = "a\1b" })
	eq(res.headers["X-HLR-RSig"], ("cd"):rep(32), "RSig")
	eq(res.headers["X-HLR-Next"], "ffeeddccbbaa998877665544", "Next")
	eq(res.headers["x-hlr-other"], "1", "other X-HLR-*")
	ok(res.headers["set-cookie"] == nil and res.headers["x-hlr-bad"] == nil, "nothing else")
	ok(mg.relayResult(200, "application/json", "{}").headers ~= nil, "headers always present")
end)

test("mgmt: diag.ping results (BusyBox output)", function()
	local out = "PING 1.1.1.1 (1.1.1.1): 56 data bytes\n64 bytes from 1.1.1.1: seq=0 ttl=57 time=12.345 ms\n\n--- 1.1.1.1 ping statistics ---\n2 packets transmitted, 1 packets received, 50% packet loss\nround-trip min/avg/max = 12.345/12.345/12.345 ms\n"
	local r = mg.pingResult(out, 2)
	eq(r.sent .. " " .. r.received .. " " .. r.lossPct .. " " .. r.rttAvgMs, "2 1 50.0 12.345", "summary")
	ok(mg.pingTargetOK("1.1.1.1") and mg.pingTargetOK("example.com") and not mg.pingTargetOK("-f") and not mg.pingTargetOK("a b"), "targets")
end)

-- a fake controller for the request handlers
local function fakeCtl()
	local cfg = C.default()
	local file = cfg:marshal()
	local ctl = { confirmed = {}, usb = { logins = require("sg.board").logins(S.fake(), nil),
		relayBoards = function() return {} end, watch = function() end, boardSerials = function() return {} end,
		linkTelemetry = function() return {} end } }
	function ctl:configRev() return C.shaBytes(file) end
	function ctl:remoteConfig() return json.decode(file), C.shaBytes(file) end
	function ctl:remotePut(data, base, rb)
		if base ~= C.shaBytes(file) then
			return nil, { code = "conflict", message = "The config on the router changed since that revision", details = json.obj({ { "rev", C.shaBytes(file) } }) }
		end
		local c = C.parse(data)
		local probs = C.validate(c)
		if #probs > 0 then
			local list = json.arr()
			for _, p in ipairs(probs) do list[#list + 1] = p.message end
			return nil, { code = "invalid", message = "The router refuses this config", details = list }
		end
		file = c:marshal()
		return { config = json.decode(file), rev = C.shaBytes(file), applied = true, token = "tk" }
	end
	function ctl:confirm(tok)
		self.confirmed[#self.confirmed + 1] = tok
		return true
	end
	function ctl:engineState() return "RUNNING", "" end
	function ctl:currentConfig() return C.parse(file) end
	function ctl:status() return { state = "running", radios = {}, clients = {} } end
	function ctl:radios() return {} end
	return ctl
end

test("mgmt: request handlers (config.get/put, refusals, lite-only answers)", function()
	local ctl = fakeCtl()
	local host = mg.host(ctl, S.fake(), function() return { "line1", "line2" } end)
	local a = mg.agent(host, S.fake(), { settings = "/etc/segap/mgmt.json", seq = "/etc/segap/mgmt-seq" }, function() end, "0.7.0")
	local function run(op, args)
		local st = { finished = false, expired = false }
		return a:runOp({ id = "r1", op = op, args = args or {}, timeoutMs = 15000 }, st)
	end
	local got = assert(run("config.get"))
	eq(got.rev, ctl:configRev(), "rev")
	local c = C.parse(got.config)
	c.ssid = "New"
	local data, err, token = run("config.put", { config = json.decode(c:marshal()), baseRev = got.rev })
	ok(data, err and err.message)
	eq(data.applied, true, "applied")
	eq(token, "tk", "token to confirm")
	local _, cerr = run("config.put", { config = json.decode(c:marshal()), baseRev = "old" })
	eq(cerr.code, "conflict", "conflict")
	c.groups[1].password = "x"
	local _, ierr = run("config.put", { config = json.decode(c:marshal()), baseRev = ctl:configRev() })
	eq(ierr.code, "invalid", "invalid")
	ok(json.isarr(ierr.details) and type(ierr.details[1]) == "string", "details: a list of strings")
	eq(select(2, run("ts.authkey", { group = "g1", key = "tskey-x" })).code, "unavailable", "ts.authkey")
	eq(select(2, run("bogus")).code, "unknown_op", "unknown op")
	eq(select(2, run("diag.ping", { target = "-f" })).code, "invalid", "ping target")
	eq(run("logs.get", { kind = "app", lines = 1 }).text, "line1\nline2", "logs")
	assert(run("rc32.login.set", { serial = "0e5ea100dd60", user = "admin", pass = "secret" }))
	eq(ctl.usb.logins:get("0E5EA100DD60").pass, "secret", "login kept")
	local hello = json.decode(mg.hello(1, { name = "r", model = "GL-AR300M", os = "OpenWrt", arch = "mips_24kc" }, "0.7.0", "abc"))
	eq(hello.device.platform, "openwrt", "platform")
	ok(not has(hello.caps, "tailscale-nodes") and has(hello.caps, "config") and has(hello.caps, "watch"), "caps")
	ok(hello.device.android == nil and hello.device.root == nil, "no android, no root")
end)

test("mgmt: telemetry has ts: [] and the router parts", function()
	local cfg = C.default()
	local body = mg.buildTel({ nowMs = 1000, configRev = "r", config = cfg, watch = false,
		status = { state = "running", radios = { json.obj({ { "radio", "radio0" }, { "band", "2g" }, { "channel", 6 }, { "sharedWithUplink", false }, { "up", true } }) },
			clients = { json.obj({ { "mac", "aa:bb:cc:dd:ee:ff" }, { "group", "g1" }, { "ip", "192.168.10.5" }, { "hostname", "x" }, { "rssi", -50 },
				{ "txRate", 1000 }, { "rxRate", 2000 }, { "txBytes", 10 }, { "rxBytes", 20 }, { "connectedSec", 5 } }) } },
		links = {}, radios = {}, ifaces = { { name = "wan", up = true, device = "eth0", gateway = "1.2.3.4", default = true, metric = 10, addrs = { "1.2.3.5/24" } },
			{ name = "lan", up = true } }, uptimeS = 5, memMB = 58, flashKB = 188 })
	local t = json.decode(json.encode(body))
	ok(json.isarr(t.ts) and #t.ts == 0, "ts: []")
	eq(t.phone.engine.state, "RUNNING", "engine")
	eq(t.phone.battery, json.null, "battery null")
	eq(t.phone.clients[1].mac, "AA:BB:CC:DD:EE:FF", "client mac")
	eq(t.phone.clients[1].connectedSince, 1000 - 5000, "connected since")
	eq(t.router.flashFreeKB, 188, "flash")
	ok(json.isarr(t.router.warnings) and #t.router.warnings == 0, "warnings: []")
	local w = json.decode(json.encode(mg.buildTel({ nowMs = 1, configRev = "", status = { state = "running", warnings = { "Guest: open" } } })))
	eq(w.router.warnings[1], "Guest: open", "the status page's warnings")
	eq(#t.uplinks, 1, "uplinks: wan only")
	eq(t.uplinks[1].ip, "1.2.3.5", "uplink ip")
end)

-- ---------------------------------------------------------------- HaLowRouter 1.10 relaying (sg.relay)

local R = require "sg.relay"
local VIA, TOKEN = "0E5EA1000042", "00112233445566778899aabbccddeeff"
local SIG = "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=" .. ("c"):rep(64)
local function viaTarget(port, ip) return { via = { serial = VIA, port = port, token = TOKEN }, ip = ip or "192.168.150.7", port = 80 } end
local function relayArgs(target, extra)
	local a = { target = target, method = "GET", path = "/api/status", headers = { ["X-HLR-Auth"] = SIG } }
	for k, v in pairs(extra or {}) do a[k] = v end
	return a
end
local p2boards = { { serial = VIA, up = true, peer = "192.168.4.1", ownIP = "192.168.4.2", subnet = "192.168.4.0/24", remotes = { "192.168.150.0/24" } },
	{ serial = "0E5EA1000043", up = false, subnet = "10.48.2.0/24", remotes = {} } }

test("relay: tunnel targets, the HLRT1 lines", function()
	local r, err = mg.parseRelay(relayArgs(viaTarget(8080)), 15)
	ok(r, err and err.message)
	eq(r.via.serial .. " " .. r.via.port .. " " .. r.ip .. " " .. r.port, VIA .. " 8080 192.168.150.7 80", "via target")
	ok(mg.parseRelay(relayArgs({ via = { serial = VIA, port = 8080, token = TOKEN }, ip = "10.1.2.3" }), 15), "port 80 may be left out")
	local bad = {
		{ via = { serial = VIA, port = 8080, token = TOKEN:upper() }, ip = "192.168.150.7" },
		{ via = { serial = VIA, port = 8080, token = TOKEN:sub(2) }, ip = "192.168.150.7" },
		{ via = { serial = VIA, port = 0, token = TOKEN }, ip = "192.168.150.7" },
		{ via = { serial = VIA, port = 65536, token = TOKEN }, ip = "192.168.150.7" },
		{ via = { serial = VIA, port = 80.5, token = TOKEN }, ip = "192.168.150.7" },
		{ via = { serial = "nope", port = 8080, token = TOKEN }, ip = "192.168.150.7" },
		{ via = { serial = VIA, port = 8080, token = TOKEN }, ip = "8.8.8.8" },
		{ via = { serial = VIA, port = 8080, token = TOKEN }, ip = "192.168.150.07" },
		{ via = { serial = VIA, port = 8080, token = TOKEN }, ip = "192.168.150.7", port = 8080 },
		{ via = "x", ip = "192.168.150.7" },
	}
	for i, t in ipairs(bad) do eq(select(2, mg.parseRelay(relayArgs(t), 15)).code, "invalid", "bad target " .. i) end
	eq(select(2, mg.parseRelay(relayArgs(viaTarget(8080), { headers = json.null }), 15)).code, "invalid", "unsigned through a tunnel")
	eq(select(2, mg.parseRelay(relayArgs(viaTarget(8080), { auth = { user = "admin", pass = "x" } }), 15)).code, "invalid", "Basic")
	eq(select(2, mg.parseRelay(relayArgs(viaTarget(8080), { method = "POST", path = "/api/factory" }), 15)).code, "forbidden", "dangerous")
	local d = assert(mg.resolveTarget(r, p2boards))
	eq(d.host .. " " .. d.peer .. " " .. d.via.port, "192.168.150.7 192.168.4.1 8080", "through the via board")
	r.via.serial = "0E5EA1000043"
	local _, derr = mg.resolveTarget(r, p2boards)
	eq(derr.code .. " " .. derr.details.tunnel, "unavailable via", "its link is down")
	r.via.serial = "0E5EA1000044"
	eq(select(2, mg.resolveTarget(r, p2boards)).code, "invalid", "not on any link")
	eq(R.tunnelLine(TOKEN, "192.168.150.7", 80), "HLRT1 " .. TOKEN .. " 192.168.150.7 80\r\n", "line")
	ok(R.parseTunnelAnswer("HLRT1 OK\r") == nil, "OK")
	local e = R.parseTunnelAnswer("HLRT1 ERR busy max_conns reached")
	eq(e.code .. "|" .. e.text, "busy|max_conns reached", "refusal")
	eq(R.parseTunnelAnswer("HTTP/1.1 400 Bad").code, "via", "not HLRT1")
	eq(R.parseTunnelAnswer("HLRT1 ERR BAD! x").code, "via", "bad code")
end)

test("relay: bodyBlob checks, up to 300 s", function()
	local function upload(extra)
		local a = { target = { ip = "192.168.150.7" }, method = "POST", path = "/api/ota", headers = { ["X-HLR-Auth"] = SIG }, timeoutMs = 600000,
			bodyBlob = { blobId = "rc32-1.10.0", field = "firmware", filename = "rc32-1.10.0.bin" } }
		for k, v in pairs(extra or {}) do a[k] = v end
		return mg.parseRelay(a, 400)
	end
	local r, err = upload()
	ok(r, err and err.message)
	eq(r.blob.id .. " " .. r.blob.field .. " " .. r.timeout, "rc32-1.10.0 firmware 300", "parsed, 300 s")
	for i, extra in ipairs({ { path = "/api/config" }, { method = "GET" }, { body = "{}" }, { headers = json.null },
		{ bodyBlob = { blobId = "rc32-1.10.0", field = "firm ware", filename = "x.bin" } },
		{ bodyBlob = { blobId = "rc32-1.10.0", field = "firmware", filename = 'x".bin' } },
		{ bodyBlob = { blobId = "../x", field = "firmware", filename = "x.bin" } }, { bodyBlob = "x" } }) do
		eq(select(2, upload(extra)).code, "invalid", "bad upload " .. i)
	end
	local head, tail, ct = R.multipart("segap-0123", "firmware", "x.bin")
	eq(head, '--segap-0123\r\nContent-Disposition: form-data; name="firmware"; filename="x.bin"\r\nContent-Type: application/octet-stream\r\n\r\n', "head")
	eq(tail .. "|" .. ct, "\r\n--segap-0123--\r\n|multipart/form-data; boundary=segap-0123", "tail and type")
end)

test("relay: sha256 in parts, base64 decoding", function()
	local msg = ("HaLowRouter image "):rep(500)
	for _, cut in ipairs({ 1, 63, 64, 65, 1000, #msg - 1 }) do
		local st = U.sha256stream()
		st.update(msg:sub(1, cut))
		st.update(msg:sub(cut + 1))
		eq(st.hex(), U.sha256hex(msg), "cut at " .. cut)
	end
	eq(U.sha256stream().hex(), U.sha256hex(""), "nothing")
	for _, s in ipairs({ "", "a", "ab", "abc", "any carnal pleasu", "\0\255\1" }) do eq(U.b64decode(U.b64(s)), s, "b64 " .. #s) end
	ok(U.b64decode("abc") == nil and U.b64decode("a=bc") == nil and U.b64decode("ab!c") == nil, "not base64")
end)

local function sh(cmd) local f = io.popen(cmd) local out = f:read("a") f:close() return out end

test("relay: firmware images in pieces, in order, checked", function()
	local dir = "/tmp/segap-lite-blob-test"
	sh("rm -rf " .. dir .. "; mkdir -p " .. dir)
	local t = 100
	local store = R.blobs({ dir = function() return dir end, mkdir = function() end, hash = function(p) return R.hashFile(nil, p) end,
		now = function() return t end })
	local img = ("HaLowRouter image "):rep(1000)
	local sha = U.sha256hex(img)
	local function put(id, offset, data, extra)
		local a = { blobId = id, size = #img, sha256 = sha, offset = offset, data = U.b64(data) }
		for k, v in pairs(extra or {}) do a[k] = v end
		local p, perr = R.parsePut(a)
		if not p then return nil, perr end
		return store.put(p)
	end
	for i, extra in ipairs({ { blobId = "" }, { blobId = "a/b" }, { blobId = ("x"):rep(65) }, { size = 0 }, { size = R.MaxBlobSize + 1 },
		{ size = 1.5 }, { sha256 = sha:upper() }, { sha256 = "abc" }, { offset = -1 }, { data = "not base64!" }, { data = "" },
		{ data = U.b64(("\0"):rep(R.MaxPiece + 1)) } }) do
		eq(select(2, put("fw1", 0, img:sub(1, 100), extra)).code, "invalid", "bad put " .. i)
	end
	local _, e0 = put("fw1", 100, img:sub(101, 200))
	eq(e0.code .. " " .. e0.details.received, "invalid 0", "a new blob starts at 0")
	eq(assert(put("fw1", 0, img:sub(1, 5000))).received, 5000, "first piece")
	local _, e1 = put("fw1", 4000, img:sub(4001, 6000))
	eq(e1.code .. " " .. e1.details.received, "invalid 5000", "the next piece starts where the last ended")
	eq(select(2, put("fw1", 5000, img:sub(5001), { size = #img + 1 })).code, "invalid", "another size")
	eq(select(2, put("fw1", 5000, img:sub(5001) .. "x")).code, "invalid", "past its size")
	local done = assert(put("fw1", 5000, img:sub(5001)))
	ok(done.complete and done.received == #img, "complete")
	local p = assert(R.parsePut({ blobId = "fw2", size = #img, sha256 = sha, offset = 0, data = U.b64("X" .. img:sub(2)) }))
	eq(select(2, store.put(p)).code, "invalid", "a wrong hash")
	eq(store.count(), 1, "dropped")
	assert(put("fw2", 0, img:sub(1, 10)))
	eq(select(2, put("fw3", 0, img:sub(1, 10))).code, "busy", "at most 2")
	ok(store.drop("fw2") and not store.drop("fw2"), "drop")
	local b = assert(store.open("fw1"))
	eq(b.size, #img, "open")
	eq(select(2, store.open("nope")).code, "invalid", "no such blob")
	t = t + R.BlobIdle
	store.sweep()
	eq(store.count(), 1, "kept while in use")
	store.release(b)
	t = t + R.BlobIdle
	store.sweep()
	eq(store.count(), 0, "idle for 15 minutes")
	sh("rm -rf " .. dir)
end)

test("relay: arms, due after downMs of silence, cancel, validity, events", function()
	local t = 1000
	local arms = R.arms(function() return t end)
	assert(arms.arm({ id = "a", down = 15, valid = 60, reqs = { {} } }))
	t = t + 20
	eq(#arms.due(), 0, "no frame yet: nothing due")
	arms.frame()
	eq(arms.pingEvery(), 5, "pings every downMs / 3")
	t = t + 14.9
	eq(#arms.due(), 0, "not yet")
	t = t + 0.1
	local due = arms.due()
	eq(#due, 1, "due")
	eq(#arms.due(), 0, "delivering")
	arms.delivered(due[1], 1)
	arms.delivering = false
	local c = arms.cancel("a")
	eq(tostring(c.cancelled) .. " " .. c.delivered, "false 1", "cancel after delivery")
	eq(arms.cancel("nope").delivered, json.null, "unknown arm")
	assert(arms.arm({ id = "b", down = 15, valid = 10, reqs = { {} } }))
	t = t + 10
	arms.frame()
	arms.due()
	eq(arms.count(), 0, "past validMs: dropped")
	for i = 1, 8 do assert(arms.arm({ id = "c" .. i, down = 15, valid = 60, reqs = { {} } })) end
	eq(select(2, arms.arm({ id = "c9", down = 15, valid = 60, reqs = { {} } })).code, "busy", "at most 8")
	ok(arms.arm({ id = "c1", down = 15, valid = 60, reqs = { {} } }), "the same id replaces")
	eq(arms.cancel("c1").cancelled, true, "cancel before delivery")
	eq(arms.dropAll(), 7, "dropAll")
	for i = 1, 10 do arms.queueEvent("e" .. (i % 9), "t" .. i) end
	eq(#arms.events, 8, "at most 8 events")
end)

test("relay: node.confirm.arm checks every entry like node.http; delivery stops at the first non-2xx", function()
	local ctl = fakeCtl()
	ctl.usb.relayBoards = function() return p2boards end
	local host = mg.host(ctl, S.fake(), function() return {} end)
	local a = mg.agent(host, S.fake(), { settings = "/etc/segap/mgmt.json", seq = "/etc/segap/mgmt-seq" }, function() end, "0.7.0")
	local function run(op, args) return a:runOp({ id = "r1", op = op, args = args or {}, timeoutMs = 15000 }, { finished = false, expired = false }) end
	local function confirm(target, rev)
		return { target = target, method = "POST", path = "/api/config/confirm", query = { rev = rev }, contentType = "application/json", body = "",
			headers = { ["X-HLR-Auth"] = SIG }, timeoutMs = 10000 }
	end
	local function arm(id, list, down, valid) return { armId = id, downMs = down or 15000, validMs = valid or 92000, confirms = json.arr(list) } end
	local good = arm("job17-lq3k2x", { confirm({ serial = VIA }, "1a2b3c4d5e6f7081"), confirm({ ip = "192.168.150.100" }, "77aa01c3e9d2b456"),
		confirm(viaTarget(8080, "10.42.0.9"), "99bb01c3e9d2b456") })
	local res, err = run("node.confirm.arm", good)
	ok(res, err and err.message)
	eq(res.armed, 3, "armed")
	local function mutate(f)
		local c = confirm({ ip = "192.168.150.100" }, "77aa01c3e9d2b456")
		local m = arm("x", { c })
		f(m, c)
		return m
	end
	for i, m in ipairs({
		mutate(function(m) m.armId = "a b" end), mutate(function(m) m.downMs = 999 end), mutate(function(m) m.downMs = 60001 end),
		mutate(function(m) m.validMs = 120001 end), mutate(function(m) m.confirms = json.arr({}) end),
		mutate(function(m, c) local l = {} for _ = 1, 17 do l[#l + 1] = c end m.confirms = json.arr(l) end),
		mutate(function(_, c) c.method = "GET" end), mutate(function(_, c) c.method = "post" end), mutate(function(_, c) c.path = "/api/config" end),
		mutate(function(_, c) c.path = "/api/config/confirm/" end), mutate(function(_, c) c.headers = nil end),
		mutate(function(_, c) c.auth = { user = "admin", pass = "x" } end), mutate(function(_, c) c.dangerous = false end),
		mutate(function(_, c) c.body = "{}" end), mutate(function(_, c) c.target = { ip = "192.168.77.1" } end),
		mutate(function(_, c) c.target = { serial = "0E5EA1000043" } end),
	}) do
		eq(select(2, run("node.confirm.arm", m)).code, "invalid", "bad arm " .. i)
	end
	for i = 2, 8 do assert(run("node.confirm.arm", arm("arm-" .. i, { confirm({ ip = "192.168.150.100" }, "77aa01c3e9d2b456") }))) end
	eq(select(2, run("node.confirm.arm", arm("arm-9", { confirm({ ip = "192.168.150.100" }, "77aa01c3e9d2b456") }))).code, "busy", "ninth")
	ok(run("node.confirm.arm", good), "the same id replaces")
	eq(run("node.confirm.cancel", { armId = "arm-2" }).cancelled, true, "cancel")
	eq(select(2, run("node.confirm.cancel", { armId = "" })).code, "invalid", "cancel without an id")
	-- delivery: the relay answers 200, then 409 (the third is never sent); then no answer at all
	local sent = {}
	a.relay = function(_, r)
		sent[#sent + 1] = r.ip or r.serial
		if r.ip == "192.168.150.101" then return mg.relayResult(409, "application/json", "{}", {}) end
		if r.ip == "192.168.150.199" then return nil, { code = "unavailable", message = "Can't reach the board: " .. ("x"):rep(500) } end
		return mg.relayResult(200, "application/json", '{"ok":true}', { ["x-hlr-rsig"] = ("e"):rep(64), ["x-hlr-next"] = "112233445566778899aabbcc" })
	end
	local ar = { id = "j1", down = 15, valid = 60, received = U.uptime(), reqs = {} }
	for _, ip in ipairs({ "192.168.150.100", "192.168.150.101", "192.168.150.102" }) do
		ar.reqs[#ar.reqs + 1] = assert(mg.parseArmedConfirm(confirm({ ip = ip }, "1a2b3c4d5e6f7081"), p2boards))
	end
	a.arms.done.j1 = { delivered = 0, untilT = U.uptime() + 300 }
	local ev = json.decode(json.encode(a:deliver(ar)))
	eq(ev.armId .. " " .. ev.reason .. " " .. #ev.results, "j1 silent 2", "two sent")
	eq(ev.results[1].status .. " " .. ev.results[1].headers["X-HLR-RSig"] .. " " .. ev.results[2].status, 200 .. " " .. ("e"):rep(64) .. " 409", "results")
	eq(#sent, 2, "the third not sent")
	eq(a.arms.cancel("j1").delivered, 2, "cancel says 2")
	ar.reqs = { assert(mg.parseArmedConfirm(confirm({ ip = "192.168.150.199" }, "1a2b3c4d5e6f7081"), p2boards)), ar.reqs[1] }
	local ev2 = json.decode(json.encode(a:deliver(ar)))
	eq(#ev2.results .. " " .. ev2.results[1].error.code, "1 unavailable", "no answer")
	ok(ev2.results[1].status == json.null, "status null")
	eq(#ev2.results[1].error.message, 400, "message clipped to 400")
	local hello = json.decode(mg.hello(1, { name = "r" }, "0.7.0", "abc"))
	ok(has(hello.caps, "node.tunnel") and has(hello.caps, "node.confirm") and has(hello.caps, "node.blob"), "caps")
end)

test("relay: one file per image id; placement counts what held images still write", function()
	local dir = "/tmp/segap-lite-blob-test2"
	sh("rm -rf " .. dir .. "; mkdir -p " .. dir)
	local seen = {}
	local store = R.blobs({ dir = function(size, pending) seen[#seen + 1] = pending return dir end, mkdir = function() end,
		hash = function(p) return R.hashFile(nil, p) end, now = function() return 0 end })
	local one, two = "first fictional image", "second fictional image!"
	assert(store.put(assert(R.parsePut({ blobId = "a:", size = #one, sha256 = U.sha256hex(one), offset = 0, data = U.b64(one) }))))
	assert(store.put(assert(R.parsePut({ blobId = "a_c", size = #two, sha256 = U.sha256hex(two), offset = 0, data = U.b64(two) }))))
	local function content(id)
		local f = io.open(assert(store.open(id)).path, "rb")
		local d = f:read("a")
		f:close()
		return d
	end
	eq(content("a:") .. "|" .. content("a_c"), one .. "|" .. two, "a: and a_c apart")
	store.drop("a:")
	store.drop("a_c")
	local big = ("x"):rep(400000)
	assert(store.put(assert(R.parsePut({ blobId = "fw1", size = #big, sha256 = U.sha256hex(big), offset = 0, data = U.b64(big:sub(1, 100000)) }))))
	assert(store.put(assert(R.parsePut({ blobId = "fw2", size = 10, sha256 = U.sha256hex(big:sub(1, 10)), offset = 0, data = U.b64(big:sub(1, 10)) }))))
	eq(seen[#seen][dir], 300000, "fw1 still writes 300000 bytes")
	sh("rm -rf " .. dir)
	-- the router: two 8 MiB images started together don't both go to a /tmp with room for one
	local fs = S.fake()
	fs.files["/proc/meminfo"] = "MemTotal: 125000 kB\nMemAvailable: 60000 kB\n"
	fs.queries["df -Pk /tmp"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\ntmpfs 62000 1000 61000 2% /tmp\n"
	fs.dirs["/mnt"] = { "sda1" }
	fs.dirs["/mnt/sda1"] = { "segap" }
	fs.queries["df -Pk /mnt/sda1"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 30000000 1000 29999000 1% /mnt/sda1\n"
	local ctl = fakeCtl()
	ctl.currentConfig = function() return nil end
	local host = mg.host(ctl, fs, function() return {} end)
	local mib = 1048576
	eq(host:blobDir(8 * mib, {}), "/tmp/segap-blobs", "the first: /tmp")
	eq(host:blobDir(8 * mib, { ["/tmp/segap-blobs"] = 8 * mib }), "/mnt/sda1/segap/blobs", "the second: SegAP storage")
	fs.dirs["/mnt"] = {}
	eq(host:blobDir(8 * mib, { ["/tmp/segap-blobs"] = 8 * mib }), "/tmp/segap-blobs", "no storage: /tmp while it still fits")
	fs.files["/proc/meminfo"] = "MemAvailable: 30000 kB\n"
	eq(select(2, host:blobDir(8 * mib, { ["/tmp/segap-blobs"] = 8 * mib })).code, "unavailable", "no room")
end)

test("relay: after a delivery only the connection that went silent is closed", function()
	local ctl = fakeCtl()
	ctl.usb.relayBoards = function() return p2boards end
	local a = mg.agent(mg.host(ctl, S.fake(), function() return {} end), S.fake(), { settings = "/etc/segap/mgmt.json", seq = "/etc/segap/mgmt-seq" },
		function() end, "0.7.0")
	a.relay = function() return mg.relayResult(200, "application/json", '{"ok":true}', {}) end
	local function ses() return { welcomed = true, conn = { closeNow = function(c) c.closed = true end } } end
	local silent, fresh = ses(), ses()
	a.ses = fresh -- welcomed during the delivery
	local r = assert(mg.parseArmedConfirm({ target = { ip = "192.168.150.100" }, method = "POST", path = "/api/config/confirm",
		query = { rev = "1a2b3c4d5e6f7081" }, headers = { ["X-HLR-Auth"] = SIG } }, p2boards))
	a.arms.delivering = true
	a:deliverDue({ { id = "j1", down = 15, valid = 60, received = U.uptime(), reqs = { r } } }, silent)
	ok(silent.conn.closed and not fresh.conn.closed, "the silent one closed, the new one kept")
	eq(#a.arms.events, 1, "the report queued")
	ok(not a.arms.delivering, "delivery over")
end)

test("engine: the local rules (traffic to a group's subnet looks in main) are SegAP's; GL's own are not", function()
	local rules = collect.parseIPRules("891:\tfrom all to 192.168.10.0/24 lookup main\n0:\tfrom all to 192.168.8.0/24 lookup main\n" ..
		"895:\tfrom all lookup main\n896:\tfrom all to 10.0.0.0/8 lookup 52\n897:\tfrom all to 10.1.0.0/16 iif eth0 lookup main\n")
	local want = { true, false, false, false, false }
	for i, r in ipairs(rules) do eq(E.ownRule(r), want[i], r.text) end
	eq(table.concat(require("sg.render").ruleArgs(rules[1]), " "), "pref 891 to 192.168.10.0/24 lookup main", "args")
end)

-- ---------------------------------------------------------------- the daemon's dispatch

test("daemon: ts_* answer that lite has no Tailscale nodes; unknown methods; logs", function()
	local D = require "sg.daemon"
	local log = D.logbuf(5)
	log.logf("hello %d", 1)
	local d = D.new({}, log, nil)
	local r = d:call("ts_info", nil)
	ok(r.error and r.error:find("not available in segap-lite", 1, true), "ts_info")
	eq(d:call("nope", nil).error, 'unknown method "nope"', "unknown")
	ok(d:call("logs", { lines = 10 }).result.lines[1]:find("hello 1$"), "logs")
	eq(d:call("mgmt_status", nil).error, "the management agent is not running", "no agent")
end)

-- ---------------------------------------------------------------- the access policy's share (acl)

test("acl: the share is read, normalized and kept as it came", function()
	local c = cfgFrom(golden .. "/acl-basic/config.json")
	eq(#C.validate(c), 0, "problems")
	eq(c.acl.rev, "7.3f2a", "rev")
	eq(#c.acl.rules, 14, "rules")
	-- the report, as the Go edition's (render/acl_test.go: aclBasicSkipped)
	local plan = require("sg.render").render(c, collect.fromJSON(read(golden .. "/acl-basic/sysinfo.json")))
	eq(plan.acl.sections, 16, "sections")
	eq(table.concat(plan.acl.skipped, "\n"), table.concat({
		"r8: network g4 is switched off",
		"r8: network g9 isn't on this router",
		"r9: the internet can't be a source",
		"r9: the router itself can't be a source",
		"r10: both sides are on network g1: its devices reach each other directly, not through the firewall",
		"r12: neither side is a network or HaLow link of this router",
		"r14: the part of 192.168.16.0/20 outside this router's networks and links is left out",
	}, "\n"), "skipped")
	local r6 = c.acl.rules[6]
	eq(r6.proto, "tcp udp", "proto")
	eq(r6.src[1].kind .. " " .. r6.src[1].cidr, "cidr 10.8.0.0/16", "src")
	eq(cfgFrom(golden .. "/acl-clients/config.json").acl.rev, "12", "a number rev")
	local m = C.parse([[{"ssid":"S","acl":{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1","mac":"AA-BB-CC-00-00-01"}],
		"dst":[{"cidr":"10.1.2.3/8"},{"link":"u1","cidr":"192.168.150.9"}],"proto":"udp tcp","ports":["80-80","8000-8100"]}],"x":1}}]])
	local r = m.acl.rules[1]
	eq(r.src[1].mac, "aa:bb:cc:00:00:01", "mac")
	eq(r.dst[1].cidr, "10.0.0.0/8", "network address")
	eq(r.dst[2].cidr, "192.168.150.9/32", "an address alone")
	eq(r.proto, "tcp udp", "proto")
	eq(table.concat(r.ports, ","), "80,8000-8100", "ports")
	ok(json.decode(m:marshal()).acl.x == 1, "the key kept as it came")
	eq(C.parse('{"ssid":"S"}').acl, nil, "no share")
	for _, bad in ipairs({ "0", "65536", "08", "5-4", "1-2-3", "a" }) do eq(C.aclPort(bad), nil, "port " .. bad) end
	eq(C.aclCIDR("fd7a::/48"), nil, "IPv6")
end)

test("acl: the engine keeps the client sets filled from the leases; stop removes their files", function()
	local f, si = fakeRouter("acl-clients")
	local c = cfgFrom(golden .. "/acl-clients/config.json")
	local e = E.new(f, E.defaultPaths())
	e.applied = E.emptyPlan()
	f.files["/tmp/dhcp.leases"] = "1 02:00:00:00:00:0b 192.168.10.140 other *\n"
	assert(not select(2, e:apply(require("sg.render").render(c, si))))
	eq(f.files["/tmp/segap/acl/c1"], "192.168.10.20\n", "c1")
	eq(f.files["/tmp/segap/acl/c2"], "", "c2 empty")
	f:reset()
	ok(not e:syncLeases(false), "sync")
	eq(#f.calls, 0, "unchanged leases: nothing")
	f.files["/tmp/dhcp.leases"] = "1 0e:5e:a1:00:00:10 192.168.10.137 phone *\n1 0e:5e:a1:00:00:10 192.168.20.9 phone *\n"
	ok(not e:syncLeases(false), "sync")
	local want = "nft -f - <<'EOF'\nflush set inet fw4 segap_acl_c1\nadd element inet fw4 segap_acl_c1 { 192.168.10.20 }\n" ..
		"flush set inet fw4 segap_acl_c2\nadd element inet fw4 segap_acl_c2 { 192.168.10.137 }\n" ..
		"flush set inet fw4 segap_acl_c3\nadd element inet fw4 segap_acl_c3 { 192.168.20.7 }\nEOF"
	ok(has(f.calls, want), "live update:\n" .. table.concat(f.calls, "\n"))
	eq(f.files["/tmp/segap/acl/c2"], "192.168.10.137\n", "c2 file")
	eq(#e:aclAddrsNow().segap_acl_c2, 1, "addresses now")
	-- a set fw4 doesn't have is left to its file
	f.fail["nft -f -"] = "nft: Error: Could not process rule: No such file or directory"
	f.files["/tmp/dhcp.leases"] = ""
	f:reset()
	ok(not e:syncAcl(e.applied, false), "tolerated")
	eq(#f.calls, 1 + 1 + 3, "the file, then the transaction and each set")
	f.fail["nft -f -"] = nil
	f.queries["nft list tables"] = "table inet fw4\ntable inet segap\n"
	ok(not e:stop(), "stop")
	for p in pairs(f.files) do ok(not p:find("^/tmp/segap/acl"), "left " .. p) end
	ok(not f.uci:show("firewall"):find("segap_acl", 1, true), "sections left")
end)

test("acl: status and telemetry report what was applied; the hello announces acl", function()
	local f = routerFake()
	local ctl = newCtl(f)
	local c = C.default()
	local data = json.decode(c:marshal())
	data.staticLeases = json.arr({ json.obj({ { "mac", "aa:bb:cc:00:00:01" }, { "groupId", "g1" }, { "ip", "192.168.10.20" } }) })
	data.acl = json.decode([[{"rev":"4.ab12","rules":[
		{"id":"print","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"aa:bb:cc:00:00:01"}],"proto":"tcp","ports":["631"]},
		{"id":"phone","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"02:00:00:00:00:0a"}]},
		{"id":"gone","action":"deny","src":[{"group":"g7"}],"dst":[{"group":"g1"}]}]}]])
	local res = assert(ctl:apply({ config = data, rollbackS = 0 }))
	ok(res.ok, "applied")
	local st = ctl:status()
	eq(st.acl.rev, "4.ab12", "rev")
	eq(st.acl.rules, 3, "rules")
	eq(st.acl.applied, true, "applied")
	eq(table.concat(st.acl.skipped, "|"), "gone: network g7 isn't on this router|phone: no fixed IP or lease for 02:00:00:00:00:0a yet", "skipped")
	local js = json.decode(json.encode(require("sg.status").toJSON(st)))
	eq(js.acl.error, "", "status JSON")
	local body = json.decode(json.encode(mg.buildTel({ nowMs = 1, configRev = "r", config = c, status = st, links = {}, radios = {} })))
	eq(body.acl.rev, "4.ab12", "tel rev")
	eq(#body.acl.skipped, 2, "tel skipped")
	assert(not ctl:stop(true))
	st = ctl:status()
	eq(st.acl.applied, false, "stopped")
	eq(st.acl.error, "SegAP isn't running", "stopped error")
	local many = {}
	for i = 1, 70 do many[i] = "r" .. i .. ": x" end
	local t = mg.aclTel({ rev = "1", rules = 70, applied = true, skipped = many, error = "" })
	eq(#t.skipped, 64, "at most 64")
	eq(t.skipped[64], "7 more", "the rest counted")
	local hello = json.decode(mg.hello(1, { name = "r", model = "m", os = "o", arch = "a" }, "0.8.1", ""))
	ok(has(hello.caps, "acl"), "caps")
end)

-- ---------------------------------------------------------------- the address plan (addressing)

local function planCfg(addressing)
	return assert(C.parse([==[{"ssid":"S","channel":6,"bssid":"02:00:00:00:00:01","groups":[
	 {"id":"g1","name":"Home","password":"password-g1","gateway":"10.192.8.1","prefix":24,"dhcpStart":"10.192.8.100","dhcpEnd":"10.192.8.200"},
	 {"id":"g2","name":"Kids","password":"password-g2","gateway":"10.192.10.1","prefix":24,"dhcpStart":"10.192.10.100","dhcpEnd":"10.192.10.200","enabled":false}],
	 "usbLinks":[{"id":"u1","name":"B","serial":"2A84859D0F1E","mode":"PHONE_ROUTER","gateway":"10.192.9.1","prefix":24,"peerIp":"10.192.9.2",
	   "remoteSubnets":["10.192.11.0/24"]}]]==] .. addressing .. "}"))
end
local plan = ',"addressing":{"managed":true,"block":"10.192.8.0/21","prefix":24}'

test("addressing: a new network takes the first free /24 of the block (as segapd's)", function()
	local c = planCfg(plan)
	local net, p = c:addressBlock()
	eq(C.fmtIPv4(net) .. "/" .. p, "10.192.8.0/21", "block")
	local s = c:newNetworkSubnet()
	eq(s.gateway .. " " .. s.prefix .. " " .. s.dhcpStart .. " " .. s.dhcpEnd, "10.192.12.1 24 10.192.12.100 10.192.12.200", "first free")
	eq(c:newNetworkSubnet({ "10.192.12.0/23", "junk" }).gateway, "10.192.14.1", "the router's own subnets count")
	eq(planCfg(',"addressing":{"managed":true,"block":"10.192.8.0/22"}'):newNetworkSubnet(), nil, "a full block")
	local h = planCfg(',"addressing":{"managed":true,"block":"10.192.13.7/24","prefix":24.0}')
	eq(C.fmtIPv4((h:addressBlock())), "10.192.13.0", "host bits dropped")
	for _, bad in ipairs({ "", ',"addressing":null', ',"addressing":"10.192.8.0/21"', ',"addressing":{"managed":false,"block":"10.192.8.0/21"}',
		',"addressing":{"managed":"true","block":"10.192.8.0/21"}', ',"addressing":{"managed":true}',
		',"addressing":{"managed":true,"block":"10.192.8.0"}', ',"addressing":{"managed":true,"block":"10.192.8.0/25"}',
		',"addressing":{"managed":true,"block":"10.0.0.0/7"}', ',"addressing":{"managed":true,"block":"100.64.0.0/21"}',
		',"addressing":{"managed":true,"block":"10.192.8.0/21","prefix":23}', ',"addressing":{"managed":true,"block":"10.192.8.0/21","prefix":"24"}',
		',"addressing":{"managed":true,"block":7}' }) do
		local b = planCfg(bad)
		eq(b:addressBlock(), nil, bad)
		eq(b:newNetworkSubnet(), nil, bad)
		for _, pr in ipairs(C.validate(b)) do ok(not pr.path:find("addressing", 1, true), bad .. ": " .. pr.message) end
	end
	eq(C.default():addressBlock(), nil, "a fresh config: today's defaults")
	eq(C.default().groups[1].gateway, "192.168.10.1", "default subnet")
end)

test("addressing: the key survives saves, profile switches, networks on and off, link edits, config.put", function()
	local key = '{"managed":true,"block":"10.192.8.0/21","prefix":24,"future":[1,2]}'
	local want = json.encode(json.decode(key))
	local function kept(what, c)
		eq(json.encode(json.decode(c:marshal()).addressing), want, what)
	end
	local c = planCfg(',"addressing":' .. key)
	kept("marshal", c)
	c:normalize()
	kept("normalize", c)
	local c2 = assert(C.parse(c:marshal()))
	assert(c2:setGroupEnabled("g2", true))
	kept("network on", c2)
	c2.profiles[#c2.profiles + 1] = c2:asProfile("p2", "Other")
	local c3 = assert(c2:selectProfile("p2"))
	kept("profile select", c3)
	c3:setUsbLink(c3:suggestUsbLink("2A84859D0F1F", "", C.RC32))
	c3:removeUsbLink("u1")
	kept("link edits", c3)
	for _, p in ipairs(c3.profiles) do eq(p.raw.addressing, nil, "a profile holds it") end
	-- the controller: apply (LuCI, ctl), config.put and network.enable from the server
	local f = routerFake()
	local ctl = newCtl(f)
	local d = json.decode(C.default():marshal())
	d.addressing = json.decode(key)
	assert(assert(ctl:apply({ config = d, rollbackS = 0 })).ok, "applied")
	local function saved(what) eq(json.encode(json.decode(f.files["/etc/segap/config.json"]).addressing), want, what) end
	saved("apply")
	local cur, rev = ctl:remoteConfig()
	assert(ctl:remotePut(cur, rev, 0))
	saved("config.put")
	local whole = f.files["/etc/segap/config.json"]
	f.files["/etc/segap/config.json"] = ""
	assert(ctl:remotePut(cur, "another", 0))
	saved("config.put over an empty config.json")
	eq(f.files["/etc/segap/config.json"], whole, "the server's config replaces an empty one")
	assert(ctl:remoteChange(function(cfg) return cfg, cfg:setGroupEnabled("g2", false) end, 0))
	saved("network.enable")
	local hello = json.decode(mg.hello(1, { name = "r", model = "m", os = "o", arch = "a" }, "0.8.1", ""))
	ok(has(hello.caps, "addressing"), "caps")
end)

-- ---------------------------------------------------------------- Tailscale machine names (the hello's device.mac)

test("naming: the hello carries the LAN MAC (br-lan's, else the first physical ethernet's; never SegAP's or a board's)", function()
	local function router()
		local f = S.fake()
		f.uci = require("sg.uci").store("network.lan=interface\nnetwork.lan.device='br-lan'\n")
		for dev, v in pairs({ ["br-lan"] = { "0E:5E:A1:12:7C:33", "1", "../../devices/virtual/net/br-lan" },
			["br-sg-g1"] = { "02:5e:aa:bb:cc:dd", "1", "../../devices/virtual/net/br-sg-g1" },
			eth0 = { "0e:5e:a1:12:7c:32", "1", "../../devices/platform/1e100000.ethernet/net/eth0" },
			usb0 = { "0e:5e:a1:00:dd:60", "1", "../../devices/platform/1e1c0000.xhci/usb1/1-1/1-1:1.0/net/usb0" },
			wlan0 = { "0e:5e:a1:12:7c:34", "1", "../../devices/platform/1e140000.pcie/net/wlan0" },
			sg1 = { "aa:aa:aa:aa:aa:aa", "1", "../../devices/virtual/net/sg1" } }) do
			f:addDir("/sys/class/net", dev)
			f.files["/sys/class/net/" .. dev .. "/address"] = v[1] .. "\n"
			f.files["/sys/class/net/" .. dev .. "/type"] = v[2] .. "\n"
			f.links["/sys/class/net/" .. dev] = v[3]
		end
		f.files["/sys/class/net/wlan0/phy80211"] = "x"
		return f
	end
	eq(collect.lanMAC(router()), "0e:5e:a1:12:7c:33", "br-lan")
	local f = router()
	f.uci = require("sg.uci").store("network.lan=interface\nnetwork.lan.device='eth0'\n")
	eq(collect.lanMAC(f), "0e:5e:a1:12:7c:32", "network.lan's device")
	f = router()
	f.uci = require("sg.uci").store("network.lan=interface\nnetwork.lan.device='br-sg-g1'\n")
	eq(collect.lanMAC(f), "0e:5e:a1:12:7c:33", "a SegAP bridge never")
	f.files["/sys/class/net/br-lan/address"] = nil
	eq(collect.lanMAC(f), "0e:5e:a1:12:7c:32", "the first physical ethernet")
	f.files["/sys/class/net/eth0/address"] = nil
	eq(collect.lanMAC(f), "", "no board, no Wi-Fi, no SegAP link")
	local hello = json.decode(mg.hello(1, { name = "r", model = "m", os = "o", arch = "a", mac = "0e:5e:a1:12:7c:33" }, "0.9.1", ""))
	eq(hello.device.mac, "0e:5e:a1:12:7c:33", "hello")
	eq(json.decode(mg.hello(1, { name = "r" }, "0.9.1", "")).device.mac, nil, "unknown: left out")
	-- the host: read once, again while unknown
	local f2 = router()
	f2.files["/sys/class/net/br-lan/address"], f2.files["/sys/class/net/eth0/address"] = nil, nil
	local host = mg.host({}, f2, function() return {} end)
	eq(host:device().mac, "", "not up yet")
	f2.files["/sys/class/net/br-lan/address"] = "0e:5e:a1:12:7c:33\n"
	eq(host:device().mac, "0e:5e:a1:12:7c:33", "looked for again")
end)

test("auto24: channel 0 is auto, keepWidth24 leaves the radio's width, and goes with its profile", function()
	local groups = '"groups":[{"id":"g1","name":"A","password":"password1","gateway":"10.0.0.1","prefix":24,"dhcpStart":"10.0.0.10","dhcpEnd":"10.0.0.20"}]'
	local function opts(fields, htmode)
		local c = assert(require("sg.config").parse('{"ssid":"S",' .. fields .. "," .. groups .. "}"))
		local got = {}
		for _, o in ipairs(require("sg.render").render(c, { radios = { { name = "radio0", band = "2g", channel = "3", htmode = htmode } } }).radioOpts) do got[o.option] = o.value end
		return got.channel .. " " .. got.htmode
	end
	eq(opts('"channel":0', "HT40"), "auto HT20")
	eq(opts('"channel":11,"keepWidth24":true', "HT40"), "11 HT40")
	eq(opts('"channel":0,"keepWidth24":true,"bandwidth40":true', "HE20"), "auto HE20")
	local c = assert(require("sg.config").parse('{"ssid":"S","channel":0,"keepWidth24":true,"activeProfile":"p1","profiles":[{"id":"p1","name":"A","ssid":"S"},{"id":"p2","name":"B","ssid":"T","channel":6}]}'))
	local b = c:selectProfile("p2")
	ok(not b.keepWidth24 and b.channel == 6, "p2 took p1's radio")
	local a = b:selectProfile("p1")
	ok(a.keepWidth24 and a.channel == 0, "back to p1")
end)

test("radio off: SegAP's access point is off with its radio, and a switch of the radio is seen", function()
	local c = assert(require("sg.config").parse('{"ssid":"S","groups":[{"id":"g1","name":"A","password":"password1","gateway":"10.0.0.1","prefix":24,"dhcpStart":"10.0.0.10","dhcpEnd":"10.0.0.20"}]}'))
	local si = { radios = { { name = "radio0", band = "2g", channel = "3", htmode = "HT20" } } }
	local function ap()
		for _, s in ipairs(require("sg.render").render(c, si).wireless) do
			if s.name == "segap_ap_2g" then
				for _, o in ipairs(s.opts) do if o.name == "disabled" then return o.values[1] end end
			end
		end
	end
	local show = "wireless.radio0=wifi-device\nwireless.radio0.band='2g'\n"
	local sys = { query = function() return show end }
	local collect = require("sg.collect")
	ok(not collect.refreshRadios(sys, si) and ap() == nil, "on")
	show = show .. "wireless.radio0.disabled='1'\n"
	ok(collect.refreshRadios(sys, si) and ap() == "1", "switched off")
	ok(not collect.refreshRadios(sys, si), "seen once")
	show = show:gsub("wireless.radio0.disabled='1'\n", "")
	ok(collect.refreshRadios(sys, si) and ap() == nil, "switched on")
end)

test("failed radio: brought up again, with growing pauses, and one that is up without its uplink too", function()
	local E = require("sg.engine")
	local ups, state = 0, nil
	local eng = E.new({
		readFile = function() end,
		query = function() return state end,
		exec = function(_, a) if table.concat(a, " ") == "wifi up radio0" then ups = ups + 1 end end }, {})
	eng.applied = { bands = { {} } }
	local function radio(up, failed, sta)
		state = ('{"radio0":{"up":%s,"pending":false,"retry_setup_failed":%s,"interfaces":[{"section":"segap_ap_2g","ifname":"segap-2g","config":{"mode":"ap"}},{"section":"sta"%s,"config":{"mode":"sta"}}]}}'):format(up, failed, sta and ',"ifname":"wlan-sta0"' or "")
	end
	local now = 1000
	local function run(s)
		ups = 0
		for _ = 1, s // 10 do eng:ensureWifi(now); now = now + 10 end
		return ups
	end
	radio(true, false, true); eq(run(300), 0)
	radio(false, true, false); eq(run(40), 1)
	local n = run(3600); ok(n >= 3 and n <= 7, "in an hour: " .. n)
	radio(true, false, true); run(10)
	radio(true, false, false); eq(run(40), 1)
end)

test("a full flash: settings are refused before uci runs, and a config uci lost is put back", function()
	local uci, S = require("sg.uci"), require("sg.sys")
	local text = "set firewall.segap_z=zone\ncommit firewall\n"
	local low = "Filesystem 1K-blocks Used Available Use% Mounted on\noverlayfs:/overlay 1792 1712 80 96% /\n"
	local function fake(o)
		local f = { ran = 0, files = { ["/etc/config/firewall"] = "config zone 'lan'\n" } }
		function f:query(a) if a[1] == "df" then return o.df end return o.show end
		function f:readFile(x) return self.files[x] end
		function f:writeFile(x, d) if o.full then return nil, "No space left on device" end self.files[x] = d return true end
		function f:remove(x) self.files[x] = nil return true end
		function f:execInput() self.ran = self.ran + 1 if o.lose then self.files["/etc/config/firewall"] = "" end end
		return f
	end
	local f = fake({ df = low, full = true })
	local err = uci.commit(f, "/tmp/x", text)
	ok(err and err:find("flash is full (80 KB left)", 1, true) and f.ran == 0, "refused: " .. tostring(err))
	f = fake({ df = low, show = "firewall.segap_z=zone\n" })
	eq(uci.commit(f, "/tmp/x", text), nil); eq(f.ran, 1); eq(f.files["/etc/segap/room"], nil)
	f = fake({ lose = true, show = "" })
	ok((uci.commit(f, "/tmp/x", text) or ""):find("could not save", 1, true), "lost")
	eq(f.files["/etc/config/firewall"], "config zone 'lan'\n")
	f = fake({ show = "firewall.lan=zone\n" })
	ok(uci.commit(f, "/tmp/x", text), "a section that is missing")
end)

test("a restarting board keeps its link in the facts for two minutes, not with other settings", function()
	local usb = require("sg.usb")
	local up = { id = "p1", mode = "PHONE_ROUTER", state = "up", iface = "usb0" }
	local gone = { id = "p1", mode = "PHONE_ROUTER", state = "absent" }
	local link = { id = "p1", enabled = true, gateway = "10.48.1.1", remoteSubnets = { "192.168.77.0/24" } }
	local m = usb.new({ exists = function(_, x) return x == "/sys/class/net/usb9" end }, usb.defaultPaths(), function() end)
	m.links = { p1 = { id = "p1" } }
	local function step(info, now)
		m.cfg = { usbLinks = { link } }
		m.factsV = { netdevs = {}, links = { info } }
		m:holdFacts(now)
		return m.factsV.links[1].state .. " " .. table.concat(m.factsV.netdevs, ",")
	end
	eq(step(gone, 0), "absent ")
	eq(step(up, 10), "up ")
	eq(step(gone, 20), "up usb0")
	eq(step(gone, 131), "absent ")
	eq(step(up, 200), "up "); link.gateway = "10.48.2.1"
	eq(step(gone, 202), "absent ", "other settings")
	step({ id = "p1", mode = "PHONE_ROUTER", state = "up", iface = "usb9" }, 210)
	eq(step(gone, 212), "absent ", "the name is another device's")
end)

print(("unit tests: %d passed, %d failed"):format(passed, failed))
os.exit(failed == 0 and 0 or 1)
