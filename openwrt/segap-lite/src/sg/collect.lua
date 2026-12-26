-- What segap-lite reads from the router (sysinfo), and the parsers: ubus network.interface, ip rule, the dnsmasq
-- config, the leases file, the wireless and firewall UCI.
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local uci = require "sg.uci"

local M = {}

local function ifaceOf(s, name)
	local out = { name = name, up = s.up == true, device = type(s.l3_device) == "string" and s.l3_device or "" }
	if out.device == "" and out.up and type(s.device) == "string" then out.device = s.device end
	local addrs = {}
	for _, a in ipairs(type(s["ipv4-address"]) == "table" and s["ipv4-address"] or {}) do
		if type(a) == "table" and type(a.address) == "string" then
			addrs[#addrs + 1] = ("%s/%d"):format(a.address, math.tointeger(a.mask) or 0)
		end
	end
	if #addrs > 0 then out.addrs = addrs end
	for _, r in ipairs(type(s.route) == "table" and s.route or {}) do
		if type(r) == "table" and r.target == "0.0.0.0" and (r.mask == 0) then
			out.default = true
			out.metric = math.tointeger(r.metric) or 0
			if r.nexthop ~= "0.0.0.0" and type(r.nexthop) == "string" then out.gateway = r.nexthop end
			break
		end
	end
	return out
end

function M.parseInterfaceStatus(name, text)
	local s, err = json.decode(text)
	if type(s) ~= "table" then return nil, "network.interface." .. name .. " status: " .. tostring(err) end
	return ifaceOf(s, name)
end

function M.parseInterfaceDump(text)
	local d, err = json.decode(text)
	if type(d) ~= "table" then return nil, "network.interface dump: " .. tostring(err) end
	local out = {}
	for _, s in ipairs(type(d.interface) == "table" and d.interface or {}) do
		if type(s) == "table" and type(s.interface) == "string" and s.interface ~= "" and s.interface ~= "loopback" then
			out[#out + 1] = ifaceOf(s, s.interface)
		end
	end
	return out
end

-- parseIPRules reads `ip -4 rule show`.
function M.parseIPRules(text)
	local out = {}
	for _, line in ipairs(U.split(text or "", "\n")) do
		local pref, rest = U.trim(line):match("^(%d+):%s+(.*)$")
		if pref then
			local r = { pref = tonumber(pref), text = rest, to = "", iif = "", table = "" }
			local f = U.fields(rest)
			for i = 1, #f do
				if f[i] == "iif" and f[i + 1] then r.iif = f[i + 1]
				elseif f[i] == "to" and f[i + 1] and f[i + 1] ~= "all" then r.to = f[i + 1]
				elseif (f[i] == "lookup" or f[i] == "table") and f[i + 1] then r.table = f[i + 1]
				elseif f[i] == "suppress_prefixlength" then r.suppress = true end
			end
			out[#out + 1] = r
		end
	end
	return out
end

function M.parseDnsmasqConf(text)
	local out = { confDir = "/tmp/dnsmasq.d", leaseFile = "/tmp/dhcp.leases" }
	for _, line in ipairs(U.split(text or "", "\n")) do
		line = U.trim(line)
		local k, v = line:match("^([^=]*)=(.*)$")
		if k == "conf-dir" then
			out.confDir = U.split(v, ",")[1]
		elseif k == "dhcp-leasefile" then
			out.leaseFile = v
		elseif k == "interface" then
			for _, i in ipairs(U.split(v, ",")) do
				i = U.trim(i)
				if i ~= "" and i ~= "lo" then
					out.interfaces = out.interfaces or {}
					out.interfaces[#out.interfaces + 1] = i
				end
			end
		end
	end
	return out
end

function M.dnsmasqInfo(sys)
	for _, n in ipairs(sys:listDir("/var/etc")) do
		if U.has(n, "dnsmasq.conf.") then
			local data = sys:readFile("/var/etc/" .. n)
			if data then return M.parseDnsmasqConf(data) end
		end
	end
	return { confDir = "/tmp/dnsmasq.d", leaseFile = "/tmp/dhcp.leases" }
end

-- parseLeases reads a dnsmasq leases file: "<expiry> <mac> <ip> <hostname|*> <client-id|*>".
function M.parseLeases(text)
	local out = {}
	for _, line in ipairs(U.split(text or "", "\n")) do
		local f = U.fields(line)
		if #f >= 4 then
			local mac = C.normalizeMAC(f[2])
			if mac and C.validIPv4(f[3]) then
				out[#out + 1] = { expiry = tonumber(f[1]) or 0, mac = mac, ip = f[3], hostname = f[4] == "*" and "" or f[4] }
			end
		end
	end
	return out
end

-- refreshRadios re-reads which radios are switched off in the router's settings into si and says whether that changed.
function M.refreshRadios(sys, si)
	local w = sys:query({ "uci", "-q", "show", "wireless" })
	if not w then return false end
	local changed = false
	for _, now in ipairs(M.radiosFromUCI(uci.parseShow(w))) do
		for _, r in ipairs(si.radios or {}) do
			if r.name == now.name and r.disabled ~= now.disabled then r.disabled, changed = now.disabled, true end
		end
	end
	return changed
end

function M.radiosFromUCI(sections)
	local radios = {}
	for _, s in ipairs(sections) do
		if s.type == "wifi-device" then
			local band = s:get("band")
			if band == "" then band = s:get("hwmode"):find("a") and "5g" or "2g" end
			radios[#radios + 1] = { name = s.name, band = band, disabled = s:get("disabled") == "1" or nil,
				channel = s:get("channel"), htmode = s:get("htmode"), txpower = s:get("txpower") }
		end
	end
	for _, s in ipairs(sections) do
		if s.type == "wifi-iface" and not U.has(s.name, "segap_") and s:get("disabled") ~= "1" then
			local mode = s:get("mode")
			if mode == "" then mode = "ap" end
			for _, r in ipairs(radios) do
				if r.name == s:get("device") then
					r.ifaces = r.ifaces or {}
					r.ifaces[#r.ifaces + 1] = { section = s.name, mode = mode, ifname = s:get("ifname"), network = s:get("network") }
				end
			end
		end
	end
	return radios
end

function M.zonesFromUCI(sections)
	local zones = {}
	for _, s in ipairs(sections) do
		if s.type == "zone" and not U.has(s.name, "segap_") then
			zones[#zones + 1] = { name = s:get("name"), networks = s:fields("network"), devices = s:fields("device"),
				masq = s:get("masq") == "1" }
		end
	end
	return zones
end

function M.lanDeviceFromUCI(sections)
	for _, s in ipairs(sections) do
		if s.type == "interface" and s.name == "lan" then
			if s:get("device") ~= "" then return s:get("device") end
			if s:get("ifname") ~= "" and s:get("type") ~= "bridge" then return s:get("ifname") end
			return "br-lan"
		end
	end
	return "br-lan"
end

-- collect reads the router. orig: the radio settings SegAP saved before changing them (the renderer works from
-- the router's own values).
-- lanMAC is the router's own MAC for the management server (hello device.mac, server/NODE-NAMING.md): the LAN's
-- (network.lan's device, else br-lan), else the first physical ethernet interface's by name (not virtual, not wireless,
-- not on USB: a HaLow board's), never one of SegAP's own. Lower case with colons; "" when none has one. The Go
-- edition's system.LanMAC.
local function segapNetdev(d)
	if U.has(d, "br-sg") or U.has(d, "segap") or U.has(d, "tailscale") then return true end
	return d:match("^sg%d+p?$") ~= nil
end

local function netdevMAC(sys, d)
	local m = C.normalizeMAC(U.trim(sys:readFile("/sys/class/net/" .. d .. "/address") or ""))
	if not m or m == "00:00:00:00:00:00" then return "" end
	return m
end

function M.lanMAC(sys)
	local cands = {}
	local n = sys:query({ "uci", "-q", "show", "network" })
	if n then cands[#cands + 1] = M.lanDeviceFromUCI(uci.parseShow(n)) end
	cands[#cands + 1] = "br-lan"
	for _, d in ipairs(cands) do
		if not segapNetdev(d) then
			local m = netdevMAC(sys, d)
			if m ~= "" then return m end
		end
	end
	for _, d in ipairs(sys:listDir("/sys/class/net")) do
		local dir = "/sys/class/net/" .. d
		if d ~= "lo" and not segapNetdev(d) and U.trim(sys:readFile(dir .. "/type") or "") == "1" then
			local link = sys:readlink(dir)
			if link and not link:find("/virtual/", 1, true) and not link:find("/usb", 1, true) and
				not sys:exists(dir .. "/wireless") and not sys:exists(dir .. "/phy80211") then
				local m = netdevMAC(sys, d)
				if m ~= "" then return m end
			end
		end
	end
	return ""
end

function M.collect(sys, orig)
	local si = { radios = {}, interfaces = {}, zones = {} }
	local w = sys:query({ "uci", "-q", "show", "wireless" })
	if w then si.radios = M.radiosFromUCI(uci.parseShow(w)) end
	for _, r in ipairs(si.radios) do
		local o = orig and orig[r.name]
		if o then r.channel, r.htmode, r.txpower = o.channel or "", o.htmode or "", o.txpower or "" end
	end
	local f, err = sys:query({ "uci", "-q", "show", "firewall" })
	if not f then return nil, err end
	si.zones = M.zonesFromUCI(uci.parseShow(f))
	local n = sys:query({ "uci", "-q", "show", "network" })
	si.lanDevice = n and M.lanDeviceFromUCI(uci.parseShow(n)) or "br-lan"
	local d, derr = sys:query({ "ubus", "call", "network.interface", "dump" })
	if not d then return nil, derr end
	local ifs, perr = M.parseInterfaceDump(d)
	if not ifs then return nil, perr end
	si.interfaces = ifs
	si.dnsmasq = M.dnsmasqInfo(sys)
	return si
end

local function sameIface(a, b)
	return a.up == b.up and (a.device or "") == (b.device or "") and (a.gateway or "") == (b.gateway or "") and
		(a.default or false) == (b.default or false) and table.concat(a.addrs or {}, ",") == table.concat(b.addrs or {}, ",")
end

-- refreshUplinks re-reads the named interfaces' status into si; true when anything changed.
function M.refreshUplinks(sys, si, names)
	local changed = false
	table.sort(names)
	for _, name in ipairs(names) do
		local out = sys:query({ "ubus", "call", "network.interface." .. name, "status" })
		local ifc
		if not out then
			ifc = { name = name, up = false, device = "" }
		else
			ifc = M.parseInterfaceStatus(name, out)
		end
		if ifc then
			local found = false
			for i, x in ipairs(si.interfaces) do
				if x.name == name then
					found = true
					if not sameIface(x, ifc) then
						si.interfaces[i] = ifc
						changed = true
					end
				end
			end
			if not found and out then
				si.interfaces[#si.interfaces + 1] = ifc
				changed = true
			end
		end
	end
	return changed
end

-- sysinfoJSON is a sysinfo as `segapd sysinfo` prints it (the Go edition's field names and order).
function M.toJSON(si)
	local function radio(r)
		local ifs
		if r.ifaces then
			ifs = json.arr()
			for _, i in ipairs(r.ifaces) do
				ifs[#ifs + 1] = json.obj({ { "section", i.section }, { "mode", i.mode },
					{ "ifname", (i.ifname or "") ~= "" and i.ifname or nil }, { "network", (i.network or "") ~= "" and i.network or nil } })
			end
		end
		return json.obj({ { "name", r.name }, { "band", r.band }, { "phy", r.phy }, { "disabled", r.disabled or nil },
			{ "channel", r.channel or "" }, { "htmode", r.htmode or "" }, { "txpower", (r.txpower or "") ~= "" and r.txpower or nil },
			{ "ifaces", ifs } })
	end
	local radios, ifaces, zones = json.arr(), json.arr(), json.arr()
	for _, r in ipairs(si.radios or {}) do radios[#radios + 1] = radio(r) end
	for _, i in ipairs(si.interfaces or {}) do
		ifaces[#ifaces + 1] = json.obj({ { "name", i.name }, { "up", i.up == true },
			{ "device", (i.device or "") ~= "" and i.device or nil }, { "gateway", (i.gateway or "") ~= "" and i.gateway or nil },
			{ "default", i.default or nil }, { "addrs", i.addrs and json.arr(U.copy(i.addrs)) or nil },
			{ "metric", (i.metric or 0) ~= 0 and i.metric or nil } })
	end
	for _, z in ipairs(si.zones or {}) do
		zones[#zones + 1] = json.obj({ { "name", z.name }, { "networks", #(z.networks or {}) > 0 and json.arr(U.copy(z.networks)) or nil },
			{ "devices", #(z.devices or {}) > 0 and json.arr(U.copy(z.devices)) or nil }, { "masq", z.masq or nil } })
	end
	local d = si.dnsmasq or {}
	return json.encode(json.obj({ { "radios", radios }, { "interfaces", ifaces }, { "zones", zones },
		{ "dnsmasq", json.obj({ { "confDir", d.confDir or "" }, { "leaseFile", d.leaseFile or "" },
			{ "interfaces", d.interfaces and json.arr(U.copy(d.interfaces)) or nil } }) },
		{ "lanDevice", si.lanDevice or "" } }), "  ") .. "\n"
end

-- fromJSON reads a sysinfo file (Go's field names) into the renderer's tables.
function M.fromJSON(text)
	local o, err = json.decode(text)
	if type(o) ~= "table" then return nil, err end
	local function strs(a)
		local out = {}
		for _, x in ipairs(type(a) == "table" and a or {}) do out[#out + 1] = x end
		return out
	end
	local si = { radios = {}, interfaces = {}, zones = {}, lanDevice = o.lanDevice or "" }
	for _, r in ipairs(o.radios or {}) do
		local x = { name = r.name, band = r.band, disabled = r.disabled == true or nil, channel = r.channel or "",
			htmode = r.htmode or "", txpower = r.txpower or "" }
		if r.ifaces then
			x.ifaces = {}
			for _, i in ipairs(r.ifaces) do
				x.ifaces[#x.ifaces + 1] = { section = i.section, mode = i.mode, ifname = i.ifname or "", network = i.network or "" }
			end
		end
		si.radios[#si.radios + 1] = x
	end
	for _, i in ipairs(o.interfaces or {}) do
		si.interfaces[#si.interfaces + 1] = { name = i.name, up = i.up == true, device = i.device or "", gateway = i.gateway or "",
			default = i.default == true or nil, addrs = i.addrs and strs(i.addrs) or nil, metric = i.metric or 0 }
	end
	for _, z in ipairs(o.zones or {}) do
		si.zones[#si.zones + 1] = { name = z.name, networks = strs(z.networks), devices = strs(z.devices), masq = z.masq == true }
	end
	local d = o.dnsmasq or {}
	si.dnsmasq = { confDir = d.confDir or "", leaseFile = d.leaseFile or "", interfaces = d.interfaces and strs(d.interfaces) or nil }
	if type(o.usb) == "table" then
		si.usb = { netdevs = strs(o.usb.netdevs), links = {} }
		for _, l in ipairs(o.usb.links or {}) do
			si.usb.links[#si.usb.links + 1] = { id = l.id, mode = l.mode, state = l.state, reason = l.reason or "",
				iface = l.iface or "", ip = l.ip or "", prefix = l.prefix or 0, peer = l.peer or "", subnet = l.subnet or "",
				remotes = strs(l.remotes), inet = l.inet == true, table = l.table or 0 }
		end
	end
	if type(o.ts) == "table" then si.ts = { mainUp = o.ts.mainUp == true } end
	return si
end

return M
