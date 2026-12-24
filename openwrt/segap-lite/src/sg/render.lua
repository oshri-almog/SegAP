-- The renderer: config + a snapshot of the router (sysinfo) -> the plan (segap_* UCI sections, radio options,
-- the dnsmasq drop-in, the nft table, bridges, VLAN ports, ip rules and routes, warnings, problems). Pure, and
-- the Go edition's output byte for byte (the golden files). segap-lite has no per-network Tailscale nodes: a
-- network's exit node or shared subnet is warned about and ignored; access to the tailnet through the router's
-- own Tailscale (a rule, a fw4 rule, a masquerade) is kept.
local C = require "sg.config"
local U = require "sg.util"

local M = {}

local bandLabel = { ["2g"] = "2.4 GHz", ["5g"] = "5 GHz", ["6g"] = "6 GHz" }
M.RadioOptionNames = { "channel", "htmode", "txpower" }

-- ---------------------------------------------------------------- names

local function hashID(id) return U.sha256hex(id) end

function M.bridgeName(id)
	if #id <= 9 then return "br-sg-" .. id end
	return "br-sgh" .. hashID(id):sub(1, 9)
end

function M.zoneName(id)
	if #id <= 8 then return "sg_" .. id end
	return "sgh" .. hashID(id):sub(1, 8)
end

function M.usbZoneName(id)
	if #id <= 8 then return "su_" .. id end
	return "suh" .. hashID(id):sub(1, 8)
end

function M.apIfname(band) return "segap-" .. band end
function M.portName(band, n) return ("%s-v%d"):format(M.apIfname(band), n) end
function M.table(n) return 61100 + n end
function M.rulePref(n) return 960 + n end
function M.mainRulePref(n) return 940 + n end
-- traffic to group n's subnet (replies to its clients) looks in main, where its bridge is, before any policy table
-- that could catch it first (the router's own Tailscale accepting a tailnet route that covers the subnet)
function M.localRulePref(n) return 890 + n end
M.LocalPrefFirst, M.LocalPrefLast = 891, 898

function M.bridgeMAC(id)
	local h = U.sha256("segap-bridge:" .. id)
	return ("02:5e:%02x:%02x:%02x:%02x"):format(h:byte(1, 4))
end

M.UsbTableFirst, M.UsbTableLast, M.UsbPrefFirst, M.UsbPrefLast, M.UsbRouteProto = 61000, 61003, 950, 953, "83"
M.MainPrefFirst, M.MainPrefLast, M.PrefFirst, M.PrefLast = 941, 948, 961, 968
M.TableFirst, M.TableLast = 61101, 61108
M.TsMainIface, M.TsMainTable, M.TsTailnet, M.TsAccessPref = "tailscale0", "52", "100.64.0.0/10", 900

-- ---------------------------------------------------------------- plan helpers

local function opt(name, ...) return { name = name, values = { ... } } end
local function list(name, ...) return { name = name, values = { ... }, list = true } end
local function b01(v) return v and "1" or "0" end
M.b01 = b01

-- lines are the uci batch lines that create a section.
function M.sectionLines(s)
	local base = s.config .. "." .. s.name
	local out = { "set " .. base .. "=" .. s.type }
	for _, o in ipairs(s.opts) do
		if o.list then
			for _, v in ipairs(o.values) do out[#out + 1] = "add_list " .. base .. "." .. o.name .. "=" .. U.uq(v) end
		else
			out[#out + 1] = "set " .. base .. "." .. o.name .. "=" .. U.uq(table.concat(o.values, " "))
		end
	end
	return out
end

function M.sectionCanon(s)
	local opts = {}
	for _, o in ipairs(s.opts) do opts[#opts + 1] = o.name .. "=" .. table.concat(o.values, "\31") end
	table.sort(opts)
	return s.config .. "." .. s.name .. "=" .. s.type .. "|" .. table.concat(opts, "|")
end

function M.radioOptLine(o)
	if o.value == "" then return "delete wireless." .. o.radio .. "." .. o.option end
	return "set wireless." .. o.radio .. "." .. o.option .. "=" .. U.uq(o.value)
end

local function origGet(orig, radio, name)
	local r = orig and orig[radio]
	return r and r[name] or ""
end

function M.uciBatch(p)
	local b = {}
	for _, s in ipairs(p.wireless) do U.append(b, M.sectionLines(s)) end
	for _, o in ipairs(p.radioOpts) do
		if not (o.value == "" and origGet(p.radioOrig, o.radio, o.option) == "") then b[#b + 1] = M.radioOptLine(o) end
	end
	b[#b + 1] = "commit wireless"
	for _, s in ipairs(p.firewall) do U.append(b, M.sectionLines(s)) end
	b[#b + 1] = "commit firewall"
	return table.concat(b, "\n") .. "\n"
end

function M.radioCanon(p, radio)
	local parts = {}
	for _, s in ipairs(p.wireless or {}) do
		if s.radio == radio then parts[#parts + 1] = M.sectionCanon(s) end
	end
	table.sort(parts)
	for _, name in ipairs(M.RadioOptionNames) do
		for _, o in ipairs(p.radioOpts or {}) do
			if o.radio == radio and o.option == name then parts[#parts + 1] = "radio." .. name .. "=" .. o.value end
		end
	end
	return table.concat(parts, "\n")
end

function M.radios(p)
	local seen = {}
	for _, s in ipairs(p.wireless or {}) do
		if s.radio and s.radio ~= "" then seen[s.radio] = true end
	end
	for _, o in ipairs(p.radioOpts or {}) do seen[o.radio] = true end
	return U.keys(seen)
end

function M.firewallCanon(p)
	local parts = {}
	for _, s in ipairs(p.firewall or {}) do parts[#parts + 1] = M.sectionCanon(s) end
	table.sort(parts)
	return table.concat(parts, "\n")
end

function M.ruleArgs(r)
	local a = { "pref", tostring(r.pref) }
	if r.to and r.to ~= "" then U.append(a, { "to", r.to }) end
	if r.iif and r.iif ~= "" then U.append(a, { "iif", r.iif }) end
	U.append(a, { "lookup", r.table })
	if r.suppress then U.append(a, { "suppress_prefixlength", "0" }) end
	return a
end

function M.routeArgs(r)
	if r.type == "unreachable" then return { "unreachable", "default", "table", tostring(r.table) } end
	local a = { "default" }
	if r.via and r.via ~= "" then U.append(a, { "via", r.via }) end
	return U.append(a, { "dev", r.dev, "table", tostring(r.table) })
end

-- ---------------------------------------------------------------- the renderer

local function canonIP(s)
	local v = C.parseIPv4(s)
	if v then return C.fmtIPv4(v) end
	return U.trim(s)
end

local function oneLine(s) return (s:gsub("[\n\r]", " ")) end

local R = {}
R.__index = R

function R:warn(fmt, ...) self.p.warnings[#self.p.warnings + 1] = fmt:format(...) end

function R:conflicts()
	for _, a in ipairs(self.act) do
		local gw = C.parseIPv4(a.g.gateway)
		if gw then
			for _, ifc in ipairs(self.si.interfaces or {}) do
				for _, addr in ipairs(ifc.addrs or {}) do
					local ip, pfx = C.parseCIDR(addr)
					if ip and C.overlaps(gw, a.g.prefix, ip, pfx) then
						self.p.problems[#self.p.problems + 1] = { path = ("groups[%d].gateway"):format(a.i),
							message = ("%s: %s overlaps the router's network %s (%s)"):format(a.g.name, a.g:cidr(), ifc.name, addr) }
					end
				end
			end
		end
	end
end

function R:groupsInfo()
	for _, a in ipairs(self.act) do
		self.p.groups[#self.p.groups + 1] = { id = a.g.id, name = a.g.name, index = a.n, bridge = M.bridgeName(a.g.id),
			subnet = a.g:cidr(), uplink = a.g:uplinkName(), tailnet = a.g.tailscale or nil }
	end
end

function R:radioFor(band)
	for _, r in ipairs(self.si.radios or {}) do
		if r.band == band then return r end
	end
end

local function sta(radio)
	for _, i in ipairs(radio.ifaces or {}) do
		if i.mode == "sta" then return i end
	end
end
M.sta = sta

local function ifaceLabel(w)
	if w.network and w.network ~= "" then return w.network end
	return w.section
end

function R:wireless()
	if #self.act == 0 then return end
	local c = self.c
	local blocked = c:sortedBlocked()
	for _, band in ipairs(c:effectiveBands()) do
		local radio = self:radioFor(band)
		if not radio then
			self:warn("This router has no %s radio: SegAP's %s network is not set up", bandLabel[band] or "", bandLabel[band] or "")
		else
			if radio.disabled then
				self:warn("%s (%s) is switched off in the router's Wi-Fi settings: SegAP's %s network runs once it is switched on",
					radio.name, bandLabel[band], bandLabel[band])
			end
			local ap = "segap_ap_" .. band
			self.p.bands[#self.p.bands + 1] = { band = band, radio = radio.name, ifname = M.apIfname(band),
				shared = sta(radio) ~= nil or nil }
			local s = { config = "wireless", name = ap, type = "wifi-iface", radio = radio.name, opts = {
				opt("device", radio.name), opt("mode", "ap"), opt("ifname", M.apIfname(band)), opt("ssid", c.ssid),
				opt("hidden", b01(c.hidden)), opt("maxassoc", tostring(c.maxClients)), opt("isolate", b01(c.strictIsolation)),
				opt("encryption", "psk2"), opt("key", self.act[1].g.password), opt("dynamic_vlan", "2") } }
			if #blocked > 0 then
				s.opts[#s.opts + 1] = opt("macfilter", "deny")
				s.opts[#s.opts + 1] = list("maclist", table.unpack(blocked))
			end
			self.p.wireless[#self.p.wireless + 1] = s
			for _, a in ipairs(self.act) do
				self.p.wireless[#self.p.wireless + 1] = { config = "wireless", name = ("segap_v_%s_%d"):format(band, a.n),
					type = "wifi-vlan", radio = radio.name,
					opts = { opt("iface", ap), opt("name", "v" .. a.n), opt("vid", tostring(a.n)) } }
				self.p.wireless[#self.p.wireless + 1] = { config = "wireless", name = ("segap_s_%s_%d"):format(band, a.n),
					type = "wifi-station", radio = radio.name,
					opts = { opt("iface", ap), opt("key", a.g.password), opt("vid", tostring(a.n)) } }
			end
			self:radioSettings(band, radio)
		end
	end
end

function R:radioSettings(band, radio)
	local c = self.c
	local st = sta(radio)
	if st then
		self:warn("%s (%s) also carries the router's Wi-Fi uplink (%s): SegAP's %s network follows the uplink's channel, " ..
			"and its channel, width and power settings are not applied. A change to SegAP's %s Wi-Fi reloads %s and briefly drops that uplink",
			radio.name, bandLabel[band], ifaceLabel(st), bandLabel[band], bandLabel[band], radio.name)
		return
	end
	if radio.ifaces and #radio.ifaces > 0 then
		local names = {}
		for _, i in ipairs(radio.ifaces) do names[#names + 1] = i.section end
		self:warn("%s (%s) also carries the router's own Wi-Fi (%s): SegAP leaves its channel, width and power as they are",
			radio.name, bandLabel[band], table.concat(names, ", "))
		return
	end
	local orig = { channel = radio.channel or "", htmode = radio.htmode or "", txpower = radio.txpower or "" }
	local want = { channel = orig.channel, htmode = orig.htmode, txpower = orig.txpower }
	local family = U.has(orig.htmode, "HE") and "HE" or "HT"
	if band == "2g" then
		want.channel = tostring(c.channel)
		want.htmode = family .. (c.bandwidth40 and "40" or "20")
	else
		want.channel = c.channel5 ~= 0 and tostring(c.channel5) or "auto"
		if c.width5 then
			local w = c.width5
			if family == "HE" then
				want.htmode = "HE" .. w
			elseif U.has(orig.htmode, "HT") and w == 80 then
				want.htmode = "HT40"
				self:warn("%s supports at most 40 MHz (HT): SegAP's 5 GHz network uses 40 MHz", radio.name)
			elseif U.has(orig.htmode, "HT") then
				want.htmode = "HT" .. w
			else
				want.htmode = "VHT" .. w
			end
		end
	end
	if c.txPower > 0 then want.txpower = tostring(c.txPower) end
	self.p.radioOrig[radio.name] = orig
	for _, name in ipairs(M.RadioOptionNames) do
		self.p.radioOpts[#self.p.radioOpts + 1] = { radio = radio.name, option = name, value = want[name] }
	end
end

function R:zoneOfNetwork(name)
	for _, z in ipairs(self.si.zones or {}) do
		for _, n in ipairs(z.networks or {}) do
			if n == name then return z.name end
		end
	end
	return ""
end

function R:autoZone()
	for _, z in ipairs(self.si.zones or {}) do
		if z.name == "wan" then return "wan" end
	end
	return self:zoneOfNetwork("wan")
end

function R:iface(name)
	for _, i in ipairs(self.si.interfaces or {}) do
		if i.name == name then return i end
	end
end

function R:uplinkZone(g)
	local u = g:uplinkName()
	if u == "auto" or U.has(u, "usb:") then return self:autoZone() end
	local z = self:zoneOfNetwork(u)
	if z ~= "" then return z end
	z = self:autoZone()
	if self:iface(u) then
		self:warn("%s: uplink %s is in no firewall zone; its internet forwarding goes to the %s zone", g.name, u, z)
	end
	return z
end

local function fw(name, type_, opts) return { config = "firewall", name = name, type = type_, opts = opts } end

function R:firewall()
	local enabled = {}
	for _, a in ipairs(self.act) do enabled[a.g.id] = true end
	local F = self.p.firewall
	for _, a in ipairs(self.act) do
		local g, id, zone = a.g, a.g.id, M.zoneName(a.g.id)
		local label = "SegAP " .. id
		F[#F + 1] = fw("segap_z_" .. id, "zone", { opt("name", zone), list("device", M.bridgeName(id)),
			opt("input", "REJECT"), opt("output", "ACCEPT"), opt("forward", "REJECT") })
		F[#F + 1] = fw("segap_r_" .. id .. "_dhcp", "rule", { opt("name", label .. " DHCP"), opt("src", zone),
			opt("family", "ipv4"), opt("proto", "udp"), opt("dest_port", "67"), opt("target", "ACCEPT") })
		F[#F + 1] = fw("segap_r_" .. id .. "_dns", "rule", { opt("name", label .. " DNS"), opt("src", zone),
			opt("family", "ipv4"), list("proto", "tcp", "udp"), opt("dest_ip", canonIP(g.gateway)), opt("dest_port", "53"),
			opt("target", "ACCEPT") })
		F[#F + 1] = fw("segap_r_" .. id .. "_ping", "rule", { opt("name", label .. " ping"), opt("src", zone),
			opt("family", "ipv4"), opt("proto", "icmp"), list("icmp_type", "echo-request"), opt("dest_ip", canonIP(g.gateway)),
			opt("target", "ACCEPT") })
		if g.internet then
			local u = g:uplinkName()
			local usbUp = U.has(u, "usb:")
			if usbUp and self:usbZoned(u:sub(5)) then
				F[#F + 1] = fw("segap_f_" .. id .. "_usb", "forwarding", { opt("src", zone), opt("dest", M.usbZoneName(u:sub(5))) })
			end
			if not (usbUp and g:strict()) then
				local dest = self:uplinkZone(g)
				if dest ~= "" then
					F[#F + 1] = fw("segap_f_" .. id .. "_wan", "forwarding", { opt("src", zone), opt("dest", dest) })
				else
					self:warn("%s: the router has no wan firewall zone, so the network has no internet", g.name)
				end
			end
		end
		for _, t in ipairs(g.canReach) do
			local dest
			if t == id then
			elseif enabled[t] then
				dest = M.zoneName(t)
			elseif self:usbZoned(t) then
				dest = M.usbZoneName(t)
			end
			if dest then
				F[#F + 1] = fw("segap_f_" .. id .. "_to_" .. t, "forwarding", { opt("src", zone), opt("dest", dest) })
			end
		end
	end
	self:usbFirewall(enabled)
	-- access to the tailnet through the router's own Tailscale
	for _, a in ipairs(self.act) do
		if a.g.tailscale then
			F[#F + 1] = fw("segap_r_" .. a.g.id .. "_tailnet", "rule", { opt("name", "SegAP " .. a.g.id .. " tailnet"),
				opt("src", M.zoneName(a.g.id)), opt("dest", "*"), opt("device", M.TsMainIface), opt("direction", "out"),
				opt("family", "ipv4"), opt("proto", "all"), opt("target", "ACCEPT") })
		end
	end
end

function R:fixed(g)
	local out = {}
	for _, l in ipairs(self.c.staticLeases) do
		if l.groupId == g.id then
			local m = C.normalizeMAC(l.mac)
			if m and C.validIPv4(l.ip) then out[#out + 1] = { mac = m, ip = canonIP(l.ip) } end
		end
	end
	table.sort(out, function(x, y) return x.mac < y.mac end)
	return out
end

function R:dnsmasq()
	local dir = self.si.dnsmasq and self.si.dnsmasq.confDir or ""
	if dir == "" then dir = "/tmp/dnsmasq.d" end
	self.p.dnsmasqPath = (dir:gsub("/+$", "")) .. "/segap.conf"
	if #self.act == 0 then return end
	local b = { "# SegAP networks: written by segapd, do not edit.\n" }
	local listOnly = self.si.dnsmasq and self.si.dnsmasq.interfaces and #self.si.dnsmasq.interfaces > 0
	for _, a in ipairs(self.act) do
		local g, tag = a.g, "sg-" .. a.g.id
		b[#b + 1] = "\n# " .. oneLine(g.name) .. " (" .. g:cidr() .. ")\n"
		if listOnly then b[#b + 1] = "interface=" .. M.bridgeName(g.id) .. "\n" end
		b[#b + 1] = ("dhcp-range=set:%s,%s,%s,%s,%dh\n"):format(tag, canonIP(g.dhcpStart), canonIP(g.dhcpEnd), g:netmask(), g.leaseHours)
		b[#b + 1] = ("dhcp-option=tag:%s,3,%s\n"):format(tag, canonIP(g.gateway))
		local dns = {}
		for _, d in ipairs({ g.dns1, g.dns2 }) do
			if C.validIPv4(d) then dns[#dns + 1] = canonIP(d) end
		end
		if #dns > 0 then b[#b + 1] = ("dhcp-option=tag:%s,6,%s\n"):format(tag, table.concat(dns, ",")) end
		for _, l in ipairs(self:fixed(g)) do b[#b + 1] = ("dhcp-host=%s,%s\n"):format(l.mac, l.ip) end
	end
	self.p.dnsmasq = table.concat(b)
end

function R:bridges()
	for _, a in ipairs(self.act) do
		self.p.bridges[#self.p.bridges + 1] = { name = M.bridgeName(a.g.id), group = a.g.id,
			addr = ("%s/%d"):format(canonIP(a.g.gateway), a.g.prefix), mac = M.bridgeMAC(a.g.id) }
	end
	for _, b in ipairs(self.p.bands) do
		for _, a in ipairs(self.act) do
			self.p.ports[#self.p.ports + 1] = { name = M.portName(b.band, a.n), bridge = M.bridgeName(a.g.id),
				hairpin = a.g.devicesSeeEachOther, isolated = not a.g.devicesSeeEachOther }
		end
	end
end

function R:localRules()
	for _, a in ipairs(self.act) do
		self.p.rules[#self.p.rules + 1] = { pref = M.localRulePref(a.n), to = a.g:cidr(), table = "main" }
	end
end

function R:uplinks()
	for _, a in ipairs(self.act) do
		local u = a.g:uplinkName()
		if u ~= "auto" then
			local br, tbl = M.bridgeName(a.g.id), M.table(a.n)
			self.p.rules[#self.p.rules + 1] = { pref = M.mainRulePref(a.n), iif = br, table = "main", suppress = true }
			self.p.rules[#self.p.rules + 1] = { pref = M.rulePref(a.n), iif = br, table = tostring(tbl) }
			self.p.tables[#self.p.tables + 1] = tbl
			if U.has(u, "usb:") then
				self:usbUplink(a, tbl)
			else
				local ifc = self:iface(u)
				local done = false
				if not ifc then
					self:warn("%s: uplink %s doesn't exist on this router", a.g.name, u)
				elseif ifc.up and (ifc.device or "") ~= "" then
					self.p.routes[#self.p.routes + 1] = { table = tbl, type = "unicast", via = ifc.gateway or "", dev = ifc.device }
					done = true
				end
				if not done then
					if a.g:strict() then
						self.p.routes[#self.p.routes + 1] = { table = tbl, type = "unreachable" }
						if ifc then self:warn("%s: uplink %s is down, so the network has no internet (strict)", a.g.name, u) end
					elseif ifc then
						self:warn("%s: uplink %s is down; the network uses the router's main route until it is back", a.g.name, u)
					end
				end
			end
		end
	end
end

function R:usbUplink(a, tbl)
	local id = a.g:uplinkName():sub(5)
	local name = id
	local l = self.c:usbLink(id)
	if l then
		name = l:label()
		if not l.enabled then self:warn("%s: its uplink, the USB link %s, is switched off", a.g.name, name) end
	end
	local via, dev = self:usbUplinkRoute(id)
	if via then
		self.p.routes[#self.p.routes + 1] = { table = tbl, type = "unicast", via = via, dev = dev }
		return
	end
	if a.g:strict() then
		self.p.routes[#self.p.routes + 1] = { table = tbl, type = "unreachable" }
		self:warn("%s: the HaLow board of %s has no internet now, so the network has none (strict)", a.g.name, name)
	else
		self:warn("%s: the HaLow board of %s has no internet now; the network uses the router's main route until it has", a.g.name, name)
	end
end

-- the rule of the tailnet access (router's own Tailscale), between P1's and before GL's
function R:tsRules()
	for _, a in ipairs(self.act) do
		if a.g.tailscale then
			self.p.rules[#self.p.rules + 1] = { pref = M.TsAccessPref + a.n, to = M.TsTailnet, iif = M.bridgeName(a.g.id),
				table = M.TsMainTable }
		end
	end
end

-- ---------------------------------------------------------------- USB links (P2)

M.usbPrivate = { "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "224.0.0.0/3" }

local function linkUp(li) return li ~= nil and li.state == "up" and (li.iface or "") ~= "" end
M.linkUp = linkUp

function R:usbInfo(id)
	if not self.si.usb then return nil end
	for _, l in ipairs(self.si.usb.links or {}) do
		if l.id == id then return l end
	end
end

function R:usbLinks()
	local out = {}
	for _, l in ipairs(self.c.usbLinks) do
		local li = self:usbInfo(l.id)
		if l.enabled and li and (li.iface or "") ~= "" then out[#out + 1] = l end
	end
	return out
end

function R:usbZoned(id)
	for _, l in ipairs(self:usbLinks()) do
		if l.id == id then return true end
	end
	return false
end

function R:usbFirewall(enabled)
	local F = self.p.firewall
	for _, l in ipairs(self:usbLinks()) do
		local li = self:usbInfo(l.id)
		local id, zone = l.id, M.usbZoneName(l.id)
		local label = "SegAP USB " .. id
		local rc32 = li.mode ~= C.PHONE
		local z = fw("segap_u_" .. id, "zone", { opt("name", zone), list("device", li.iface), opt("input", "REJECT"),
			opt("output", "ACCEPT"), opt("forward", "REJECT") })
		if rc32 then z.opts[#z.opts + 1] = opt("masq", "1") end
		F[#F + 1] = z
		F[#F + 1] = fw("segap_r_u_" .. id .. "_ping", "rule", { opt("name", label .. " ping"), opt("src", zone),
			opt("family", "ipv4"), opt("proto", "icmp"), list("icmp_type", "echo-request"), opt("target", "ACCEPT") })
		if rc32 then
			F[#F + 1] = fw("segap_r_u_" .. id .. "_dhcp", "rule", { opt("name", label .. " DHCP"), opt("src", zone),
				opt("family", "ipv4"), opt("proto", "udp"), opt("src_port", "67"), opt("dest_port", "68"), opt("target", "ACCEPT") })
		elseif l.internet then
			local dest = self:autoZone()
			if dest ~= "" then
				F[#F + 1] = fw("segap_f_u_" .. id .. "_wan", "forwarding", { opt("src", zone), opt("dest", dest) })
			end
		end
		for _, t in ipairs(l.canReach) do
			local dest
			if t == id then
			elseif enabled[t] then
				dest = M.zoneName(t)
			elseif self:usbZoned(t) then
				dest = M.usbZoneName(t)
			end
			if dest then
				F[#F + 1] = fw("segap_f_u_" .. id .. "_to_" .. t, "forwarding", { opt("src", zone), opt("dest", dest) })
			end
		end
	end
end

local function nftQuote(s) return '"' .. s:gsub("\\", "\\\\"):gsub('"', '\\"') .. '"' end

local function nftSet(items, quote)
	local q = {}
	for i, s in ipairs(items) do q[i] = quote and nftQuote(s) or s end
	if #q == 1 then return q[1] end
	return "{ " .. table.concat(q, ", ") .. " }"
end

local function usbOwnNets(li)
	local out = {}
	if (li.subnet or "") ~= "" then out[#out + 1] = li.subnet end
	return U.append(out, li.remotes or {})
end

function R:usbReachers(id)
	local out = {}
	for _, a in ipairs(self.act) do
		if U.contains(a.g.canReach, id) then out[#out + 1] = M.bridgeName(a.g.id) end
	end
	for _, l in ipairs(self.c.usbLinks) do
		if l.id ~= id and l.enabled and U.contains(l.canReach, id) then
			local li = self:usbInfo(l.id)
			if linkUp(li) then out[#out + 1] = li.iface end
		end
	end
	return out
end

function R:usbNftChains(b)
	for _, l in ipairs(self:usbLinks()) do
		local li = self:usbInfo(l.id)
		if linkUp(li) then
			local own = usbOwnNets(li)
			b[#b + 1] = ("\t# USB link %s (%s): what may come from the board's side\n"):format(oneLine(l:label()), li.iface)
			b[#b + 1] = ("\tchain usb_in_%s {\n"):format(l.id)
			if (li.ip or "") ~= "" then b[#b + 1] = ("\t\tip saddr %s counter drop\n"):format(li.ip) end
			if #own > 0 then b[#b + 1] = ("\t\tip saddr %s return\n"):format(nftSet(own, false)) end
			if li.mode ~= C.PHONE and l.internetSource then
				b[#b + 1] = ("\t\tip saddr %s counter drop\n"):format(nftSet(M.usbPrivate, false))
				b[#b + 1] = "\t\tct state established,related return\n"
			end
			b[#b + 1] = "\t\tcounter drop\n\t}\n\n"
			if li.mode ~= C.PHONE then
				b[#b + 1] = ("\t# USB link %s: private destinations only for the networks that may reach it\n"):format(oneLine(l:label()))
				b[#b + 1] = ("\tchain usb_out_%s {\n"):format(l.id)
				b[#b + 1] = "\t\tct state established,related return\n"
				local from = self:usbReachers(l.id)
				if #from > 0 and #own > 0 then
					b[#b + 1] = ("\t\tiifname %s ip daddr %s return\n"):format(nftSet(from, true), nftSet(own, false))
				end
				b[#b + 1] = ("\t\tip daddr %s counter drop\n"):format(nftSet(M.usbPrivate, false))
				b[#b + 1] = "\t}\n\n"
			end
		end
	end
end

function R:usbNetdevs()
	local seen, out = {}, {}
	local function add(n)
		if n and n ~= "" and not seen[n] then
			seen[n] = true
			out[#out + 1] = n
		end
	end
	if self.si.usb then
		for _, n in ipairs(self.si.usb.netdevs or {}) do add(n) end
		for _, l in ipairs(self.si.usb.links or {}) do add(l.iface) end
	end
	table.sort(out)
	return out
end

function R:usbUpIfaces()
	local out = {}
	for _, l in ipairs(self:usbLinks()) do
		local li = self:usbInfo(l.id)
		if linkUp(li) then out[li.iface] = li end
	end
	return out
end

function R:usbNftInput(b)
	local devs = self:usbNetdevs()
	if #devs == 0 then return end
	b[#b + 1] = ("\t\tiifname %s meta nfproto ipv6 drop\n"):format(nftSet(devs, true))
	local zoned = {}
	for _, l in ipairs(self:usbLinks()) do zoned[self:usbInfo(l.id).iface] = true end
	local loose = {}
	for _, d in ipairs(devs) do
		if not zoned[d] then loose[#loose + 1] = d end
	end
	if #loose > 0 then b[#b + 1] = ("\t\tiifname %s counter drop\n"):format(nftSet(loose, true)) end
end

function R:usbNftForward(b)
	local devs = self:usbNetdevs()
	if #devs == 0 then return end
	local set = nftSet(devs, true)
	b[#b + 1] = ("\t\tiifname %s meta nfproto ipv6 drop\n"):format(set)
	b[#b + 1] = ("\t\toifname %s meta nfproto ipv6 drop\n"):format(set)
	local up = self:usbUpIfaces()
	local down = {}
	for _, d in ipairs(devs) do
		local li = up[d]
		if not li then
			down[#down + 1] = d
		else
			b[#b + 1] = ("\t\tiifname %s jump usb_in_%s\n"):format(nftQuote(d), li.id)
			if li.mode ~= C.PHONE then b[#b + 1] = ("\t\toifname %s jump usb_out_%s\n"):format(nftQuote(d), li.id) end
		end
	end
	if #down > 0 then
		local s = nftSet(down, true)
		b[#b + 1] = ("\t\tiifname %s counter drop\n"):format(s)
		b[#b + 1] = ("\t\toifname %s counter drop\n"):format(s)
	end
end

function R:usbNftMSS(b)
	local devs = U.keys(self:usbUpIfaces())
	if #devs == 0 then return end
	local s = nftSet(devs, true)
	b[#b + 1] = ("\t\tiifname %s tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n"):format(s)
	b[#b + 1] = ("\t\toifname %s tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n"):format(s)
end

function R:usbUplinkRoute(id)
	local li = self:usbInfo(id)
	local l = self.c:usbLink(id)
	if not l or not l.enabled or not linkUp(li) or not li.inet or (li.peer or "") == "" then return nil end
	return li.peer, li.iface
end

-- ---------------------------------------------------------------- nft

function R:nft()
	if #self.act == 0 then return end
	local b = { "#!/usr/sbin/nft -f\n# SegAP: written by segapd, do not edit.\n", "table inet segap\ndelete table inet segap\n\ntable inet segap {\n" }
	for _, a in ipairs(self.act) do
		local set = { name = "ok_" .. a.g.id, group = a.g.id, bridge = M.bridgeName(a.g.id), subnet = a.g:cidr(), fixed = self:fixed(a.g) }
		self.p.sets[#self.p.sets + 1] = set
		b[#b + 1] = ("\t# %s: (MAC . IP) pairs from fixed IPs and DHCP leases\n"):format(oneLine(a.g.name))
		b[#b + 1] = ("\tset %s {\n\t\ttype ether_addr . ipv4_addr\n"):format(set.name)
		if #set.fixed > 0 then
			local el = {}
			for _, e in ipairs(set.fixed) do el[#el + 1] = e.mac .. " . " .. e.ip end
			b[#b + 1] = ("\t\telements = { %s }\n"):format(table.concat(el, ", "))
		end
		b[#b + 1] = "\t}\n\n"
		b[#b + 1] = ("\tchain src_%s {\n"):format(a.g.id)
		b[#b + 1] = "\t\tudp sport 68 udp dport 67 return\n"
		b[#b + 1] = ("\t\tether saddr . ip saddr @%s return\n"):format(set.name)
		b[#b + 1] = "\t\tcounter drop\n\t}\n\n"
	end
	self:usbNftChains(b)
	b[#b + 1] = "\tchain input {\n\t\ttype filter hook input priority -5; policy accept;\n"
	b[#b + 1] = '\t\tiifname "br-sg*" meta nfproto ipv6 drop\n'
	for _, a in ipairs(self.act) do b[#b + 1] = ("\t\tiifname %s jump src_%s\n"):format(nftQuote(M.bridgeName(a.g.id)), a.g.id) end
	self:usbNftInput(b)
	b[#b + 1] = "\t}\n\n"
	b[#b + 1] = "\tchain forward {\n\t\ttype filter hook forward priority -5; policy accept;\n"
	b[#b + 1] = '\t\tiifname "br-sg*" meta nfproto ipv6 drop\n'
	b[#b + 1] = '\t\toifname "br-sg*" meta nfproto ipv6 drop\n'
	for _, a in ipairs(self.act) do b[#b + 1] = ("\t\tiifname %s jump src_%s\n"):format(nftQuote(M.bridgeName(a.g.id)), a.g.id) end
	local lan = self.si.lanDevice or ""
	if lan ~= "" then
		b[#b + 1] = ('\t\tiifname "br-sg*" oifname %s counter drop\n'):format(nftQuote(lan))
		b[#b + 1] = ('\t\tiifname %s oifname "br-sg*" counter drop\n'):format(nftQuote(lan))
	end
	self:usbNftForward(b)
	b[#b + 1] = "\t}\n\n"
	b[#b + 1] = "\tchain mangle_forward {\n\t\ttype filter hook forward priority mangle; policy accept;\n"
	b[#b + 1] = '\t\tiifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n'
	b[#b + 1] = '\t\toifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n'
	self:usbNftMSS(b)
	b[#b + 1] = "\t}\n"
	local nets = {}
	for _, a in ipairs(self.act) do
		if a.g.tailscale then nets[#nets + 1] = a.g:cidr() end
	end
	if #nets > 0 then
		b[#b + 1] = "\n\t# access to the tailnet through the router's own Tailscale\n"
		b[#b + 1] = "\tchain srcnat {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n"
		b[#b + 1] = ("\t\toifname %s ip saddr %s masquerade\n"):format(nftQuote(M.TsMainIface), nftSet(nets, false))
		b[#b + 1] = "\t}\n"
	end
	b[#b + 1] = "}\n"
	self.p.nft = table.concat(b)
end

function R:otherWarnings()
	U.append(self.p.warnings, C.usbWarnings(self.c))
	local mainUp = self.si.ts ~= nil and self.si.ts.mainUp == true
	for _, a in ipairs(self.act) do
		if a.g.tailscale and not mainUp then
			self:warn("%s: the router's own Tailscale isn't running, so the network has no access to the tailnet until it is", a.g.name)
		end
		if a.g:hasTsNode() then
			self:warn("%s: a Tailscale node of its own (exit node, subnet sharing) needs the full SegAP edition: segap-lite ignores it", a.g.name)
		end
	end
	for _, l in ipairs(self.c.usbLinks) do
		if l.enabled and l:isPhone() and l.tailscale then
			self:warn("USB link %s: access to the tailnet is not supported on the router yet and is ignored", l:label())
		end
	end
end

-- render makes the plan for config c on the router si.
function M.render(c, si)
	si = si or {}
	local r = setmetatable({ c = c, si = si, act = {}, p = {
		configSha = c:sha(), bands = {}, wireless = {}, radioOpts = {}, radioOrig = {}, firewall = {}, dnsmasqPath = "",
		dnsmasq = "", nft = "", sets = {}, bridges = {}, ports = {}, rules = {}, tables = {}, routes = {}, groups = {},
		warnings = {}, problems = {} } }, R)
	for i, g in ipairs(c.groups) do
		if g.enabled then r.act[#r.act + 1] = { g = g, n = i, i = i - 1 } end
	end
	r:conflicts()
	r:groupsInfo()
	r:wireless()
	r:firewall()
	r:dnsmasq()
	r:bridges()
	r:localRules()
	r:uplinks()
	r:tsRules()
	r:nft()
	r:otherWarnings()
	if next(r.p.radioOrig) == nil then r.p.radioOrig = nil end
	return r.p
end

-- ---------------------------------------------------------------- the USB links' own routing (UsbNetFor)

function M.usbRouteArgs(r)
	local a = { r.dst }
	if (r.via or "") ~= "" then U.append(a, { "via", r.via }) end
	U.append(a, { "dev", r.dev })
	if (r.src or "") ~= "" then U.append(a, { "src", r.src }) end
	if (r.table or 0) == 0 then return U.append(a, { "proto", M.UsbRouteProto }) end
	return U.append(a, { "table", tostring(r.table) })
end

function M.usbRuleArgs(r)
	local a = { "pref", tostring(r.pref) }
	if (r.from or "") ~= "" then U.append(a, { "from", r.from }) end
	if (r.oif or "") ~= "" then U.append(a, { "oif", r.oif }) end
	return U.append(a, { "lookup", tostring(r.table) })
end

function M.usbNetFor(c, u)
	local n = { addrs = {}, routes = {}, rules = {} }
	if not u then return n end
	for _, l in ipairs(c.usbLinks) do
		local li
		for _, x in ipairs(u.links or {}) do
			if x.id == l.id then li = x end
		end
		if l.enabled and linkUp(li) and (li.ip or "") ~= "" and (li.prefix or 0) > 0 then
			n.addrs[#n.addrs + 1] = { dev = li.iface, addr = ("%s/%d"):format(li.ip, li.prefix) }
			local t = li.table or 0
			local rc32 = li.mode ~= C.PHONE and t >= M.UsbTableFirst and t <= M.UsbTableLast
			if rc32 and (li.peer or "") ~= "" then
				n.routes[#n.routes + 1] = { table = t, dst = li.subnet, dev = li.iface, src = li.ip }
				n.routes[#n.routes + 1] = { table = t, dst = "default", via = li.peer, dev = li.iface }
				local pref = M.UsbPrefFirst + t - M.UsbTableFirst
				n.rules[#n.rules + 1] = { pref = pref, from = li.ip, table = t }
				n.rules[#n.rules + 1] = { pref = pref, oif = li.iface, table = t }
			end
			if (li.peer or "") ~= "" then
				for _, rs in ipairs(li.remotes or {}) do
					n.routes[#n.routes + 1] = { dst = rs, via = li.peer, dev = li.iface }
					if rc32 then n.routes[#n.routes + 1] = { table = t, dst = rs, via = li.peer, dev = li.iface } end
				end
			end
		end
	end
	return n
end

function M.usbNetScript(n)
	if not n or #n.addrs + #n.routes + #n.rules == 0 then return "" end
	local b = { "#!/bin/sh\n# The USB links' addresses, routes and rules (the USB loop applies them as they change).\n\n" }
	for _, a in ipairs(n.addrs) do b[#b + 1] = ("ip addr replace %s dev %s\n"):format(a.addr, a.dev) end
	for _, r in ipairs(n.routes) do b[#b + 1] = ("ip route replace %s\n"):format(table.concat(M.usbRouteArgs(r), " ")) end
	for _, r in ipairs(n.rules) do b[#b + 1] = ("ip rule add %s\n"):format(table.concat(M.usbRuleArgs(r), " ")) end
	return table.concat(b)
end

M.canonIP, M.oneLine = canonIP, oneLine
return M
