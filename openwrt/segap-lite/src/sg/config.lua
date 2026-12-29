-- The config: the same JSON object as the app's ConfigStore and the server's PhoneConfig (names and defaults
-- match), plus the router fields. Keys segap-lite doesn't know survive a load/save round trip. Validation is the
-- Go edition's (config.put = forStart + forSave + usbLinks, plus the router fields), message for message.
local json = require "sg.json"
local U = require "sg.util"

local M = {}
local null = json.null

M.MaxGroups, M.MaxClients, M.MaxUsbLinks = 8, 10, 4
M.Channels24 = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13 }
M.Channels5 = { 36, 40, 44, 48, 149, 153, 157, 161, 165 }
M.TxPowers = { 17, 14, 11, 8, 5 }
M.PHONE, M.RC32 = "PHONE_ROUTER", "RC32_ROUTER"

-- ---------------------------------------------------------------- IPv4 (the app's Ipv4.kt)

function M.parseIPv4(text)
	if type(text) ~= "string" then return nil end
	local parts = U.split(U.trim(text), ".")
	if #parts ~= 4 then return nil end
	local v = 0
	for _, p in ipairs(parts) do
		if p == "" or #p > 3 or p:find("%D") or (#p > 1 and p:sub(1, 1) == "0") then return nil end
		local n = tonumber(p)
		if n > 255 then return nil end
		v = (v << 8) | n
	end
	return v
end

function M.validIPv4(t) return M.parseIPv4(t) ~= nil end

function M.fmtIPv4(v)
	return string.format("%d.%d.%d.%d", (v >> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255)
end

local function clamp(p)
	if p < 0 then return 0 end
	if p > 32 then return 32 end
	return p
end
M.clampPrefix = clamp

function M.mask(prefix)
	local p = clamp(prefix)
	if p == 0 then return 0 end
	return (0xffffffff << (32 - p)) & 0xffffffff
end

function M.network(ip, prefix) return ip & M.mask(prefix) end
function M.broadcast(ip, prefix) return M.network(ip, prefix) | (~M.mask(prefix) & 0xffffffff) end
function M.inSubnet(ip, net, prefix) return M.network(ip, prefix) == M.network(net, prefix) end

function M.isPrivate(ip)
	local a, b = (ip >> 24) & 255, (ip >> 16) & 255
	return a == 10 or (a == 172 and b >= 16 and b <= 31) or (a == 192 and b == 168)
end

local notPublic = { { "0.0.0.0", 8 }, { "10.0.0.0", 8 }, { "100.64.0.0", 10 }, { "127.0.0.0", 8 }, { "169.254.0.0", 16 },
	{ "172.16.0.0", 12 }, { "192.168.0.0", 16 }, { "198.18.0.0", 15 }, { "224.0.0.0", 3 } }

function M.isPublic(ip)
	for _, n in ipairs(notPublic) do
		if M.inSubnet(ip, M.parseIPv4(n[1]), n[2]) then return false end
	end
	return true
end

-- parseCIDR: "a.b.c.d/p" -> ip, prefix (the address need not be the network address).
function M.parseCIDR(text)
	if type(text) ~= "string" then return nil end
	local parts = U.split(U.trim(text), "/")
	if #parts ~= 2 then return nil end
	local ip = M.parseIPv4(parts[1])
	local p = parts[2]
	if not ip or p == "" or #p > 2 or p:find("%D") then return nil end
	local n = tonumber(p)
	if n > 32 then return nil end
	return ip, n
end

function M.overlaps(a, ap, b, bp)
	local p = ap
	if bp < p then p = bp end
	return M.network(a, p) == M.network(b, p)
end

function M.cidr(gateway, prefix)
	local gw = M.parseIPv4(gateway)
	if not gw then return "" end
	return string.format("%s/%d", M.fmtIPv4(M.network(gw, prefix)), prefix)
end

function M.normalizeMAC(text)
	if type(text) ~= "string" then return nil end
	local t = U.trim(text):lower():gsub("-", ":")
	if not t:match("^%x%x:%x%x:%x%x:%x%x:%x%x:%x%x$") then return nil end
	return t
end

function M.randomLocalMAC()
	local b = { U.random(6):byte(1, 6) }
	b[1] = (b[1] & 0xFC) | 0x02
	return string.format("%02x:%02x:%02x:%02x:%02x:%02x", table.unpack(b))
end

local alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

function M.generatePassword(n)
	local r, out = U.random(n), {}
	for i = 1, n do
		local k = r:byte(i) % #alphabet + 1
		out[i] = alphabet:sub(k, k)
	end
	return table.concat(out)
end

-- ---------------------------------------------------------------- readers (the server's phoneConfig.ts)

-- kind of a decoded JSON value: 's', 'n', 'b', 'a', 'o', 'z' (null), nil (missing).
local function kind(v)
	if v == nil then return nil end
	if v == null then return "z" end
	local t = type(v)
	if t == "string" then return "s" end
	if t == "number" then return "n" end
	if t == "boolean" then return "b" end
	if t == "table" then return json.isarr(v) and "a" or "o" end
end
M.kind = kind

local function has(o, k) local x = kind(o[k]) return x ~= nil and x ~= "z" end
local function str(o, k, def) if kind(o[k]) == "s" then return o[k] end return def end
local function bool(o, k, def) if kind(o[k]) == "b" then return o[k] end return def end

local function num(o, k, def)
	local v = o[k]
	if kind(v) ~= "n" or v ~= v or v == math.huge or v == -math.huge then return def end
	if math.type(v) == "integer" then return v end
	local t = v < 0 and math.ceil(v) or math.floor(v)
	return math.tointeger(t) or def
end

local function strings_(o, k)
	local out = {}
	if kind(o[k]) ~= "a" then return out end
	for _, e in ipairs(o[k]) do
		if type(e) == "string" then out[#out + 1] = e end
	end
	return out
end

local function objects(o, k)
	local out = {}
	if kind(o[k]) ~= "a" then return out end
	for _, e in ipairs(o[k]) do
		if kind(e) == "o" then out[#out + 1] = e end
	end
	return out
end

local function oneOf(v, def, ...)
	for _, a in ipairs({ ... }) do
		if v == a then return v end
	end
	return def
end

local function nonBlank(list)
	local out = {}
	for _, s in ipairs(list) do
		if U.trim(s) ~= "" then out[#out + 1] = s end
	end
	return out
end

-- clone is a deep copy of a decoded JSON value (order kept).
local function clone(v)
	if type(v) ~= "table" or v == null then return v end
	if json.isarr(v) then
		local out = json.arr()
		for i, x in ipairs(v) do out[i] = clone(x) end
		return out
	end
	local out = json.obj()
	for _, k in ipairs(json.keys(v)) do json.set(out, k, clone(v[k])) end
	return out
end
M.clone = clone

-- ---------------------------------------------------------------- the model

local Group, Link, Config = {}, {}, {}
Group.__index, Link.__index, Config.__index = Group, Link, Config

local function groupFrom(g, problems, i)
	local gr = setmetatable({
		raw = g,
		id = str(g, "id", ""), name = str(g, "name", ""), password = str(g, "password", ""),
		gateway = str(g, "gateway", ""), prefix = num(g, "prefix", 24), dhcpStart = str(g, "dhcpStart", ""),
		dhcpEnd = str(g, "dhcpEnd", ""), leaseHours = num(g, "leaseHours", 12), internet = bool(g, "internet", true),
		devicesSeeEachOther = bool(g, "devicesSeeEachOther", true), dns1 = str(g, "dns1", "1.1.1.1"),
		dns2 = str(g, "dns2", ""), tailscale = bool(g, "tailscale", false), canReach = strings_(g, "canReach"),
		exitNodeIp = str(g, "exitNodeIp", ""), exitNodeName = str(g, "exitNodeName", ""),
		shareSubnet = bool(g, "shareSubnet", false), enabled = bool(g, "enabled", true),
	}, Group)
	if has(g, "uplink") then
		if kind(g.uplink) ~= "s" then
			problems[#problems + 1] = { path = ("groups[%d].uplink"):format(i), message = 'Uplink must be "auto" or an interface name' }
		else
			gr.uplink = g.uplink
		end
	end
	if has(g, "uplinkStrict") then
		if kind(g.uplinkStrict) ~= "b" then
			problems[#problems + 1] = { path = ("groups[%d].uplinkStrict"):format(i), message = "uplinkStrict must be true or false" }
		else
			gr.uplinkStrict = g.uplinkStrict
		end
	end
	return gr
end

function Group:uplinkName()
	if self.uplink == nil or self.uplink == "" then return "auto" end
	return self.uplink
end
function Group:strict() return self.uplinkStrict == true end
function Group:cidr() return M.cidr(self.gateway, self.prefix) end
function Group:netmask() return M.fmtIPv4(M.mask(self.prefix)) end
function Group:usesExitNode() return U.trim(self.exitNodeIp) ~= "" and self.internet end
function Group:hasTsNode() return self:usesExitNode() or self.shareSubnet end

local function linkFrom(l)
	local id = U.trim(str(l, "id", ""))
	return setmetatable({
		raw = l, id = id, name = str(l, "name", id), serial = str(l, "serial", ""),
		mode = oneOf(str(l, "mode", M.RC32), M.RC32, M.PHONE, M.RC32), enabled = bool(l, "enabled", true),
		gateway = str(l, "gateway", ""), prefix = num(l, "prefix", 24), peerIp = str(l, "peerIp", ""),
		dns1 = str(l, "dns1", "1.1.1.1"), dns2 = str(l, "dns2", "8.8.8.8"), internet = bool(l, "internet", true),
		tailscale = bool(l, "tailscale", false), canReach = nonBlank(strings_(l, "canReach")),
		remoteSubnets = nonBlank(strings_(l, "remoteSubnets")), internetSource = bool(l, "internetSource", false),
		otherAppsMayReach = bool(l, "otherAppsMayReach", false),
	}, Link)
end

function Link:isPhone() return self.mode == M.PHONE end
function Link:cidr()
	if self.prefix < 0 or self.prefix > 32 then return "" end
	return M.cidr(self.gateway, self.prefix)
end
function Link:label()
	if U.trim(self.name) ~= "" then return self.name end
	return self.id
end
function Link:netmask() return M.fmtIPv4(M.mask(clamp(self.prefix))) end

local function fromObj(o)
	local c = setmetatable({
		raw = o, typeProblems = {},
		ssid = str(o, "ssid", ""), channel = num(o, "channel", 6), hidden = bool(o, "hidden", false),
		maxClients = num(o, "maxClients", 10), bssid = str(o, "bssid", ""), iface = str(o, "iface", "swlan0"),
		wifiMode = oneOf(str(o, "wifiMode", "KEEP"), "KEEP", "KEEP", "OFF"),
		strictIsolation = bool(o, "strictIsolation", true), blockedMacs = strings_(o, "blockedMacs"),
		band5 = bool(o, "band5", false), channel5 = num(o, "channel5", 0), txPower = num(o, "txPower", 0),
		bandwidth40 = bool(o, "bandwidth40", false), keepWidth24 = bool(o, "keepWidth24", false), macMode = oneOf(str(o, "macMode", "RANDOM"), "RANDOM", "RANDOM", "HARDWARE"),
		engineMode = oneOf(str(o, "engineMode", ""), "", "AUTO", "ROOT", "SHIZUKU"),
		activeProfile = str(o, "activeProfile", ""),
		groups = {}, staticLeases = {}, profiles = {}, usbLinks = {},
	}, Config)
	for _, g in ipairs(objects(o, "groups")) do
		c.groups[#c.groups + 1] = groupFrom(g, c.typeProblems, #c.groups)
	end
	for _, l in ipairs(objects(o, "staticLeases")) do
		c.staticLeases[#c.staticLeases + 1] = { raw = l, mac = str(l, "mac", ""), groupId = str(l, "groupId", ""),
			ip = str(l, "ip", ""), label = str(l, "label", "") }
	end
	for _, p in ipairs(objects(o, "profiles")) do
		c.profiles[#c.profiles + 1] = { raw = p, id = str(p, "id", ""), name = str(p, "name", "") }
	end
	for _, l in ipairs(objects(o, "usbLinks")) do
		local link = linkFrom(l)
		if link.id ~= "" then c.usbLinks[#c.usbLinks + 1] = link end
	end
	if has(o, "bands") then
		if kind(o.bands) ~= "a" then
			c.typeProblems[#c.typeProblems + 1] = { path = "bands", message = 'Bands must be a list such as ["2g","5g"]' }
		else
			c.bands = strings_(o, "bands")
		end
	end
	if has(o, "width5") then
		if kind(o.width5) ~= "n" then
			c.typeProblems[#c.typeProblems + 1] = { path = "width5", message = "5 GHz width must be 20, 40 or 80 MHz" }
		else
			c.width5 = num(o, "width5", 0)
		end
	end
	M.parseAcl(c, o)
	return c
end

-- parse reads a config object; nil and a message when it isn't one.
function M.parse(data)
	local o, err
	if type(data) == "string" then
		o, err = json.decode(data)
		if o == nil then return nil, "config is not valid JSON: " .. tostring(err) end
	else
		o = clone(data)
	end
	if o == null or kind(o) ~= "o" then return nil, "config must be a JSON object" end
	return fromObj(o)
end

M.fromObj = fromObj

function Config:effectiveBands()
	if self.bands then return self.bands end
	if self.band5 then return { "5g" } end
	return { "2g" }
end

function Config:group(id)
	for _, g in ipairs(self.groups) do
		if g.id == id then return g end
	end
end

function Config:usbLink(id)
	for _, l in ipairs(self.usbLinks) do
		if l.id == id then return l end
	end
end

function Config:usbLinkBySerial(serial)
	for _, l in ipairs(self.usbLinks) do
		if l.serial == serial then return l end
	end
end

function Config:idTaken(id) return self:group(id) ~= nil or self:usbLink(id) ~= nil end

-- ---------------------------------------------------------------- writing (Go's Marshal: keys sorted per object)

local function sortedObj(base)
	local o = json.obj()
	if base then
		for _, k in ipairs(json.sortedkeys(base)) do json.set(o, k, base[k]) end
	end
	return o
end

local function finish(o) -- re-sort after the known fields were set
	return sortedObj(o)
end

local function strs(list) return json.arr(U.copy(list or {})) end

function Group:toObj()
	local o = sortedObj(self.raw)
	o.id, o.name, o.password, o.gateway, o.prefix = self.id, self.name, self.password, self.gateway, self.prefix
	o.dhcpStart, o.dhcpEnd, o.leaseHours, o.internet = self.dhcpStart, self.dhcpEnd, self.leaseHours, self.internet
	o.devicesSeeEachOther, o.dns1, o.dns2, o.tailscale = self.devicesSeeEachOther, self.dns1, self.dns2, self.tailscale
	o.canReach, o.exitNodeIp, o.exitNodeName = strs(self.canReach), self.exitNodeIp, self.exitNodeName
	o.shareSubnet, o.enabled = self.shareSubnet, self.enabled
	o.uplink = self.uplink
	o.uplinkStrict = self.uplinkStrict
	return finish(o)
end

function Link:toObj()
	local o = sortedObj(self.raw)
	o.id, o.name, o.serial, o.mode, o.enabled = self.id, self.name, self.serial, self.mode, self.enabled
	o.gateway, o.prefix, o.peerIp, o.dns1, o.dns2 = self.gateway, self.prefix, self.peerIp, self.dns1, self.dns2
	o.internet, o.tailscale, o.canReach = self.internet, self.tailscale, strs(self.canReach)
	o.remoteSubnets, o.internetSource = strs(self.remoteSubnets), self.internetSource
	o.otherAppsMayReach = self.otherAppsMayReach
	return finish(o)
end

function Config:toObj()
	local o = sortedObj(self.raw)
	o.ssid, o.channel, o.hidden, o.maxClients = self.ssid, self.channel, self.hidden, self.maxClients
	o.bssid, o.iface, o.wifiMode, o.strictIsolation = self.bssid, self.iface, self.wifiMode, self.strictIsolation
	local groups = json.arr()
	for _, g in ipairs(self.groups) do groups[#groups + 1] = g:toObj() end
	o.groups = groups
	local leases = json.arr()
	for _, l in ipairs(self.staticLeases) do
		local lo = sortedObj(l.raw)
		lo.mac, lo.groupId, lo.ip, lo.label = l.mac, l.groupId, l.ip, l.label
		leases[#leases + 1] = finish(lo)
	end
	o.staticLeases = leases
	o.blockedMacs = strs(self.blockedMacs)
	o.band5, o.channel5, o.txPower, o.bandwidth40 = self.band5, self.channel5, self.txPower, self.bandwidth40
	o.keepWidth24 = self.keepWidth24 or nil
	o.macMode = self.macMode
	o.engineMode = self.engineMode ~= "" and self.engineMode or nil
	local profiles = json.arr()
	for _, p in ipairs(self.profiles) do
		local po = sortedObj(p.raw)
		po.id, po.name = p.id, p.name
		profiles[#profiles + 1] = finish(po)
	end
	o.profiles = profiles
	o.activeProfile = self.activeProfile
	local links = json.arr()
	for _, l in ipairs(self.usbLinks) do links[#links + 1] = l:toObj() end
	o.usbLinks = links
	o.bands = self.bands and strs(self.bands) or nil
	o.width5 = self.width5
	return finish(o)
end

-- marshal is the file as the Go edition writes it (indented, keys sorted, a final newline).
function Config:marshal() return json.encode(self:toObj(), "  ") .. "\n" end
function Config:sha() return U.sha256hex(self:marshal()) end
function M.shaBytes(data) return U.sha256hex(data) end

function Link:json() return json.encode(self:toObj(), "  ") end
function Link:clone() return linkFrom(json.decode(self:json())) end

-- parseLink reads one usbLinks[] entry.
function M.parseLink(v)
	if type(v) == "string" then v = json.decode(v) end
	if kind(v) ~= "o" then return nil, "the link must be a JSON object" end
	local l = linkFrom(clone(v))
	if l.id == "" then return nil, "the link has no id" end
	return l
end

-- ---------------------------------------------------------------- profiles (the app's syncedProfiles)

local settingKeys = { "ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation", "band5",
	"channel5", "txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24" }

function Config:asProfile(id, name, base)
	local settings = json.decode(self:marshal())
	local o = base and clone(base) or json.obj()
	for _, k in ipairs(settingKeys) do
		if settings[k] ~= nil then json.set(o, k, settings[k]) else o[k] = nil end
	end
	json.set(o, "id", id)
	json.set(o, "name", name)
	return { raw = o, id = id, name = name }
end

function Config:normalize()
	if not M.normalizeMAC(self.bssid) then self.bssid = M.randomLocalMAC() end
	if #self.profiles == 0 then
		self.profiles = { self:asProfile("p1", "Default", nil) }
		self.activeProfile = "p1"
		return
	end
	local active = self.profiles[1]
	for _, p in ipairs(self.profiles) do
		if p.id == self.activeProfile then
			active = p
			break
		end
	end
	for i, p in ipairs(self.profiles) do
		if p == active then self.profiles[i] = self:asProfile(p.id, p.name, p.raw) end
	end
	self.activeProfile = active.id
end

function Config:selectProfile(id)
	self:normalize()
	local p
	for _, x in ipairs(self.profiles) do
		if x.id == id then p = x break end
	end
	if not p then return nil, "That profile no longer exists" end
	local o = json.decode(self:marshal())
	for _, k in ipairs(settingKeys) do
		local v = p.raw[k]
		if v ~= nil and v ~= null then
			json.set(o, k, clone(v))
		elseif k == "bands" or k == "width5" or k == "keepWidth24" or k == "engineMode" then
			o[k] = nil
		end
	end
	json.set(o, "activeProfile", id)
	return fromObj(o)
end

function Config:setGroupEnabled(id, on)
	local g = self:group(id)
	if not g then return nil, "That network no longer exists" end
	if g.enabled == on then return false end
	if not on then
		local n = 0
		for _, x in ipairs(self.groups) do if x.enabled then n = n + 1 end end
		if n == 1 then return nil, "At least one network has to stay on" end
	end
	g.enabled = on
	return true
end

function Config:location()
	local loc = self.raw.location
	if kind(loc) ~= "o" then return nil end
	local lat, lon = loc.lat, loc.lon
	if type(lat) ~= "number" or type(lon) ~= "number" then return nil end
	if lat < -90 or lat > 90 or lon < -180 or lon > 180 then return nil end
	return lat, lon
end

function Config:rawField(k) return self.raw[k] end

-- default is a new router config: the app's two networks (Home, Guest), random passwords, SSID "SegAP", 2.4 GHz.
function M.default()
	local function grp(id, name, octet, lease, see)
		return json.obj({ { "id", id }, { "name", name }, { "password", M.generatePassword(12) },
			{ "gateway", "192.168." .. octet .. ".1" }, { "prefix", 24 }, { "dhcpStart", "192.168." .. octet .. ".100" },
			{ "dhcpEnd", "192.168." .. octet .. ".200" }, { "leaseHours", lease }, { "internet", true },
			{ "devicesSeeEachOther", see }, { "dns1", "1.1.1.1" }, { "dns2", "8.8.8.8" }, { "tailscale", false },
			{ "canReach", json.arr() }, { "exitNodeIp", "" }, { "exitNodeName", "" }, { "shareSubnet", false },
			{ "enabled", true } })
	end
	local o = json.obj({ { "ssid", "SegAP" }, { "channel", 6 }, { "hidden", false }, { "maxClients", 10 },
		{ "bssid", M.randomLocalMAC() }, { "iface", "swlan0" }, { "wifiMode", "KEEP" }, { "strictIsolation", true },
		{ "groups", json.arr({ grp("g1", "Home", 10, 12, true), grp("g2", "Guest", 20, 2, false) }) },
		{ "staticLeases", json.arr() }, { "blockedMacs", json.arr() }, { "band5", false }, { "channel5", 0 },
		{ "txPower", 0 }, { "bandwidth40", false }, { "macMode", "RANDOM" }, { "profiles", json.arr() },
		{ "activeProfile", "" }, { "usbLinks", json.arr() } })
	local c = fromObj(o)
	c:normalize()
	return c
end

-- ---------------------------------------------------------------- validation

local function problems()
	local p = { list = {}, seen = {} }
	function p.add(path, msg)
		if p.seen[msg] then return end
		p.seen[msg] = true
		p.list[#p.list + 1] = { path = path, message = msg }
	end
	return p
end

function M.validateSSID(ssid)
	if ssid == "" then return "Network name is empty" end
	if #ssid > 32 then return "Network name is longer than 32 bytes" end
	return ""
end

function M.validatePassword(pw)
	local n = U.runes(pw)
	if n < 8 then return "Password must be at least 8 characters" end
	if n > 63 then return "Password must be at most 63 characters" end
	if pw:find("[^\32-\126]") then return "Use plain ASCII characters only" end
	if pw:sub(1, 1) == " " or pw:sub(-1) == " " then return "Password can't start or end with a space" end
	return ""
end

local function gatewayProblems(gateway, prefix)
	local out = {}
	if prefix < 16 or prefix > 30 then out[#out + 1] = { "prefix", "Prefix must be between /16 and /30" } end
	local gw = M.parseIPv4(gateway)
	if not gw then
		out[#out + 1] = { "gateway", "Gateway is not a valid IPv4 address" }
		return out
	end
	if not M.isPrivate(gw) then
		out[#out + 1] = { "gateway", "Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)" }
	end
	if gw == M.network(gw, prefix) or gw == M.broadcast(gw, prefix) then
		out[#out + 1] = { "gateway", "Gateway can't be the network or broadcast address" }
	end
	return out
end

function M.groupProblems(g)
	local out = {}
	local function add(f, m) out[#out + 1] = { f, m } end
	if U.trim(g.name) == "" then add("name", "Name is empty") end
	local m = M.validatePassword(g.password)
	if m ~= "" then add("password", m) end
	U.append(out, gatewayProblems(g.gateway, g.prefix))
	local gw = M.parseIPv4(g.gateway)
	if not gw then return out end
	local net, bc = M.network(gw, g.prefix), M.broadcast(gw, g.prefix)
	local ds, de = M.parseIPv4(g.dhcpStart), M.parseIPv4(g.dhcpEnd)
	if not ds or not de then
		add(ds and "dhcpEnd" or "dhcpStart", "DHCP range is not valid")
	elseif not M.inSubnet(ds, gw, g.prefix) or not M.inSubnet(de, gw, g.prefix) then
		add(M.inSubnet(ds, gw, g.prefix) and "dhcpEnd" or "dhcpStart", "DHCP range must be inside " .. g:cidr())
	elseif ds > de then
		add("dhcpStart", "DHCP start must be before DHCP end")
	elseif ds == net or de == bc then
		add(ds ~= net and "dhcpEnd" or "dhcpStart", "DHCP range can't include the network or broadcast address")
	elseif gw >= ds and gw <= de then
		add("gateway", "Gateway must be outside the DHCP range")
	end
	if g.leaseHours < 1 or g.leaseHours > 168 then add("leaseHours", "Lease time must be 1-168 hours") end
	if not M.validIPv4(g.dns1) then add("dns1", "DNS 1 is not a valid IPv4 address") end
	if U.trim(g.dns2) ~= "" and not M.validIPv4(g.dns2) then add("dns2", "DNS 2 is not a valid IPv4 address") end
	if U.trim(g.exitNodeIp) ~= "" then
		local ip = M.parseIPv4(g.exitNodeIp)
		if not ip or not M.inSubnet(ip, M.parseIPv4("100.64.0.0"), 10) then
			add("exitNodeIp", "Exit node must be a Tailscale address (100.64.0.0/10)")
		end
		if not g.internet then add("internet", "An exit node needs Internet access turned on") end
		for i, d in ipairs({ g.dns1, g.dns2 }) do
			if U.trim(d) ~= "" then
				local a = M.parseIPv4(d)
				if a and not M.isPublic(a) then
					add("dns" .. i, ("With an exit node, use public DNS servers (like 1.1.1.1): %s wouldn't go through it"):format(d))
				end
			end
		end
	end
	return out
end

local function gpath(i, field)
	if field == "" then return ("groups[%d]"):format(i) end
	return ("groups[%d].%s"):format(i, field)
end

local function inGroup(ip, g) return M.inSubnet(ip, M.parseIPv4(g.gateway), g.prefix) end

local function validateConfig(c, p)
	local m = M.validateSSID(c.ssid)
	if m ~= "" then p.add("ssid", m) end
	if c.channel ~= 0 and not U.contains(M.Channels24, c.channel) then -- 0: automatic
		p.add("channel", "Channel must be 1-13")
	end
	if c.channel5 ~= 0 and not U.contains(M.Channels5, c.channel5) then
		p.add("channel5", ("5 GHz channel %d isn't supported"):format(c.channel5))
	end
	if c.txPower ~= 0 and not U.contains(M.TxPowers, c.txPower) then
		p.add("txPower", ("Transmit power %d dBm isn't one of the choices"):format(c.txPower))
	end
	if c.maxClients < 1 or c.maxClients > M.MaxClients then p.add("maxClients", ("Max devices must be 1-%d"):format(M.MaxClients)) end
	if #c.groups == 0 then p.add("groups", "Add at least one network") end
	if #c.groups > M.MaxGroups then p.add("groups", ("At most %d networks"):format(M.MaxGroups)) end
	for i, g in ipairs(c.groups) do
		for _, e in ipairs(M.groupProblems(g)) do p.add(gpath(i - 1, e[1]), g.name .. ": " .. e[2]) end
	end
	for i, g in ipairs(c.groups) do
		for _, id in ipairs(g.canReach) do
			if id == g.id or (not c:group(id) and not c:usbLink(id)) then
				p.add(gpath(i - 1, "canReach"), g.name .. ": allowed to reach a network that no longer exists")
			end
		end
	end
	local idCount = {}
	for i, g in ipairs(c.groups) do
		idCount[g.id] = (idCount[g.id] or 0) + 1
		if idCount[g.id] == 2 then p.add(gpath(i - 1, "id"), "Duplicate network id " .. g.id) end
	end
	for i, g in ipairs(c.groups) do
		if not g.id:match("^[a-z0-9]+$") or #g.id > 16 then p.add(gpath(i - 1, "id"), g.name .. ": bad internal id") end
	end
	local byPw, pwOrder = {}, {}
	for i, g in ipairs(c.groups) do
		if not byPw[g.password] then
			byPw[g.password] = {}
			pwOrder[#pwOrder + 1] = g.password
		end
		table.insert(byPw[g.password], i)
	end
	for _, pw in ipairs(pwOrder) do
		local idx = byPw[pw]
		if #idx >= 2 then
			local names = {}
			for k, i in ipairs(idx) do names[k] = c.groups[i].name end
			p.add(gpath(idx[2] - 1, "password"), table.concat(names, " & ") .. " use the same password - each network needs its own")
		end
	end
	for i = 1, #c.groups do
		for j = i + 1, #c.groups do
			local a, b = c.groups[i], c.groups[j]
			local ga, gb = M.parseIPv4(a.gateway), M.parseIPv4(b.gateway)
			if ga and gb and M.overlaps(ga, a.prefix, gb, b.prefix) then
				p.add(gpath(j - 1, "gateway"), a.name .. " and " .. b.name .. " have overlapping subnets")
			end
		end
	end
	for i, l in ipairs(c.staticLeases) do
		local path = ("staticLeases[%d]"):format(i - 1)
		local g = c:group(l.groupId)
		local ip = M.parseIPv4(l.ip)
		if not M.normalizeMAC(l.mac) then
			p.add(path .. ".mac", ("Fixed IP: '%s' is not a MAC address"):format(l.mac))
		elseif not g and c:usbLink(l.groupId) then
			p.add(path .. ".groupId", ("Fixed IP for %s: fixed IPs are only for Wi-Fi networks"):format(l.mac))
		elseif not g then
			p.add(path .. ".groupId", ("Fixed IP for %s: its network no longer exists"):format(l.mac))
		elseif not ip then
			p.add(path .. ".ip", ("Fixed IP for %s: '%s' is not valid"):format(l.mac, l.ip))
		elseif not inGroup(ip, g) then
			p.add(path .. ".ip", ("Fixed IP %s is outside %s (%s)"):format(l.ip, g.name, g:cidr()))
		elseif l.ip == g.gateway then
			p.add(path .. ".ip", ("Fixed IP %s is the gateway of %s"):format(l.ip, g.name))
		end
	end
	local ipCount = {}
	for i, l in ipairs(c.staticLeases) do
		ipCount[l.ip] = (ipCount[l.ip] or 0) + 1
		if ipCount[l.ip] == 2 then p.add(("staticLeases[%d].ip"):format(i - 1), ("Fixed IP %s is used twice"):format(l.ip)) end
	end
	local macCount = {}
	for i, l in ipairs(c.staticLeases) do
		local mm = M.normalizeMAC(l.mac)
		if mm then
			macCount[mm] = (macCount[mm] or 0) + 1
			if macCount[mm] == 2 then
				p.add(("staticLeases[%d].mac"):format(i - 1), ("Device %s has more than one fixed IP"):format(mm))
			end
		end
	end
	for i, mac in ipairs(c.blockedMacs) do
		if not M.normalizeMAC(mac) then
			p.add(("blockedMacs[%d]"):format(i - 1), ("Blocked device '%s' is not a MAC address"):format(mac))
		end
	end
end

local function profileName(name, others)
	local n = U.trim(name)
	if n == "" then return "Give the profile a name" end
	if U.runes(n) > 30 then return "At most 30 characters" end
	for _, o in ipairs(others) do
		if o:lower() == n:lower() then return "There is already a profile with that name" end
	end
	return ""
end

local function validateProfiles(c, p)
	local inUse = ""
	for _, pr in ipairs(c.profiles) do
		if pr.id == c.activeProfile then inUse = pr.id end
	end
	if inUse == "" and #c.profiles > 0 then inUse = c.profiles[1].id end
	for i, pr in ipairs(c.profiles) do
		if U.trim(pr.id) == "" then p.add(("profiles[%d].id"):format(i - 1), "Profile " .. pr.name .. ": no id") end
	end
	local count = {}
	for i, pr in ipairs(c.profiles) do
		count[pr.id] = (count[pr.id] or 0) + 1
		if U.trim(pr.id) ~= "" and count[pr.id] == 2 then
			p.add(("profiles[%d].id"):format(i - 1), "Duplicate profile id " .. pr.id)
		end
	end
	for i, pr in ipairs(c.profiles) do
		local label = "Profile " .. pr.name
		if U.trim(pr.name) == "" then label = "Profile " .. pr.id end
		local others = {}
		for k = 1, i - 1 do others[#others + 1] = c.profiles[k].name end
		local m = profileName(pr.name, others)
		if m ~= "" then p.add(("profiles[%d].name"):format(i - 1), label .. ": " .. m) end
		if pr.id ~= inUse then
			local ssid = type(pr.raw.ssid) == "string" and pr.raw.ssid or ""
			local sm = M.validateSSID(ssid)
			if sm ~= "" then p.add(("profiles[%d].ssid"):format(i - 1), label .. ": " .. sm) end
		end
	end
end

local function rc32LanOctets()
	local out = { 4, 110, 150 }
	for o = 170, 249 do out[#out + 1] = o end
	return out
end

-- remoteSubnet checks a network behind an RC32: a private subnet, /16../30, written as its network address.
function M.remoteSubnet(s)
	local ip, pr = M.parseCIDR(s)
	if not ip then return ("network behind the RC32 '%s' is not a subnet (like 192.168.150.0/24)"):format(s) end
	if pr < 16 or pr > 30 then return ("network behind the RC32 %s: prefix must be between /16 and /30"):format(s) end
	if not M.isPrivate(ip) then return ("network behind the RC32 %s must be private (10.x, 172.16-31.x, 192.168.x)"):format(s) end
	if M.network(ip, pr) ~= ip then
		return ("network behind the RC32 %s: use its network address (%s/%d)"):format(s, M.fmtIPv4(M.network(ip, pr)), pr)
	end
	return ""
end

local function validateUsbLinks(c, p)
	local links = c.usbLinks
	if #links > M.MaxUsbLinks then p.add("usbLinks", ("At most %d USB links"):format(M.MaxUsbLinks)) end
	local allIDs = {}
	for _, g in ipairs(c.groups) do allIDs[#allIDs + 1] = g.id end
	for _, l in ipairs(links) do allIDs[#allIDs + 1] = l.id end
	local groupNets, phoneNets, remotes = {}, {}, {}
	for _, g in ipairs(c.groups) do
		local ip = M.parseIPv4(g.gateway)
		if ip then groupNets[#groupNets + 1] = { link = -1, text = g.name, ip = ip, prefix = g.prefix } end
	end
	for i, l in ipairs(links) do
		if l:isPhone() and l.prefix >= 16 and l.prefix <= 30 then
			local ip = M.parseIPv4(l.gateway)
			if ip then phoneNets[#phoneNets + 1] = { link = i, text = l:cidr(), ip = ip, prefix = l.prefix } end
		end
	end
	for i, l in ipairs(links) do
		local seen = {}
		for _, s in ipairs(l.remoteSubnets) do
			if M.remoteSubnet(s) == "" and not seen[s] then
				seen[s] = true
				local ip, pr = M.parseCIDR(s)
				remotes[#remotes + 1] = { link = i, text = U.trim(s), ip = ip, prefix = pr }
			end
		end
	end
	local function ov(a, b) return M.overlaps(a.ip, a.prefix, b.ip, b.prefix) end
	for i, l in ipairs(links) do
		local path = ("usbLinks[%d]"):format(i - 1)
		local name = l:label()
		local function err(msg) p.add(path, name .. ": " .. msg) end
		if U.trim(l.name) == "" then err("Name is empty") end
		if not l.id:match("^[a-z0-9]+$") or #l.id > 16 then err("bad internal id") end
		local n = 0
		for _, id in ipairs(allIDs) do if id == l.id then n = n + 1 end end
		local first
		for k, x in ipairs(links) do
			if x.id == l.id then first = k break end
		end
		if n > 1 and first == i then err(("internal id %s is used twice"):format(l.id)) end
		if not l.serial:match("^%x+$") or #l.serial ~= 12 or l.serial:find("[a-f]") then
			err(("'%s' is not an RC32 serial number (12 hex digits)"):format(l.serial))
		end
		for k = i + 1, #links do
			if links[k].serial == l.serial then err("is the same RC32 as " .. links[k]:label() .. " - each RC32 has one USB link") end
		end
		for _, id in ipairs(l.canReach) do
			if id == l.id or not U.contains(allIDs, id) then err("allowed to reach a network that no longer exists") end
		end
		local cnt, order = {}, {}
		for _, s in ipairs(l.remoteSubnets) do
			local t = U.trim(s)
			if not cnt[t] then order[#order + 1] = t end
			cnt[t] = (cnt[t] or 0) + 1
		end
		for _, t in ipairs(order) do
			if cnt[t] > 1 then err("network behind the RC32 " .. t .. " is listed twice") end
		end
		for _, s in ipairs(l.remoteSubnets) do
			local m = M.remoteSubnet(s)
			if m ~= "" then err(m) end
		end
		for _, r in ipairs(remotes) do
			if r.link == i then
				for _, g in ipairs(groupNets) do
					if ov(r, g) then err("network behind the RC32 " .. r.text .. " overlaps " .. g.text) end
				end
				for _, pn in ipairs(phoneNets) do
					if ov(r, pn) then
						if pn.link == i then
							err("network behind the RC32 " .. r.text .. " overlaps the link's own subnet")
						else
							err("network behind the RC32 " .. r.text .. " overlaps " .. links[pn.link]:label())
						end
					end
				end
				for _, o in ipairs(remotes) do
					if o.link > i and ov(r, o) then
						err("network behind the RC32 " .. r.text .. " overlaps " .. o.text .. " behind " .. links[o.link]:label())
					end
				end
			end
		end
		if l:isPhone() then
			for _, e in ipairs(gatewayProblems(l.gateway, l.prefix)) do err(e[2]) end
			local gw, peer = M.parseIPv4(l.gateway), M.parseIPv4(l.peerIp)
			if not peer then err("RC32 address is not a valid IPv4 address") end
			if gw and peer and l.prefix >= 16 and l.prefix <= 30 then
				if not M.inSubnet(peer, gw, l.prefix) then
					err("RC32 address must be inside " .. l:cidr())
				elseif peer == gw then
					err("RC32 address can't be the phone's address (the gateway)")
				elseif peer == M.network(gw, l.prefix) or peer == M.broadcast(gw, l.prefix) then
					err("RC32 address can't be the network or broadcast address")
				end
			end
			if U.trim(l.dns1) ~= "" and not M.validIPv4(l.dns1) then err("DNS 1 is not a valid IPv4 address") end
			if U.trim(l.dns2) ~= "" and not M.validIPv4(l.dns2) then err("DNS 2 is not a valid IPv4 address") end
			local own
			for _, pn in ipairs(phoneNets) do
				if pn.link == i then own = pn break end
			end
			if own then
				for _, g in ipairs(groupNets) do
					if ov(own, g) then err("subnet " .. own.text .. " overlaps " .. g.text) end
				end
				for _, pn in ipairs(phoneNets) do
					if pn.link > i and ov(own, pn) then err("subnet " .. own.text .. " overlaps " .. links[pn.link]:label()) end
				end
				for _, o in ipairs(rc32LanOctets()) do
					if M.overlaps(own.ip, own.prefix, M.parseIPv4("192.168." .. o .. ".0"), 24) then
						err(l:cidr() .. " is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet")
						break
					end
				end
			end
		end
	end
end

-- usbWarnings: groups in the range RC32 boards pick their USB network from.
function M.usbWarnings(c)
	local any = false
	for _, l in ipairs(c.usbLinks) do
		if l.enabled and not l:isPhone() then any = true end
	end
	if not any then return {} end
	local out = {}
	for _, g in ipairs(c.groups) do
		local gw = M.parseIPv4(g.gateway)
		if gw then
			for o = 170, 249 do
				if M.overlaps(gw, clamp(g.prefix), M.parseIPv4("192.168." .. o .. ".0"), 24) then
					out[#out + 1] = g.name .. ": " .. g:cidr() .. " is in the range RC32 boards pick their USB network from (192.168.170-249.x) - if an RC32 picks the same one, its USB link can't work"
					break
				end
			end
		end
	end
	return out
end

local function storageProblem(c)
	local raw = c.raw.tailscaleStorage
	if raw == nil or raw == null then return "" end
	if type(raw) ~= "string" then return "Tailscale storage must be a folder path such as /mnt/sda1" end
	local ts = U.trim(raw)
	local p = ts:gsub("/+$", "")
	if ts == "" then return "" end
	if not ts:match("^/[A-Za-z0-9._/%-]+$") or #ts > 201 or p:find("/..", 1, true) or p:find("/./", 1, true) or p:find("//", 1, true) then
		return "Tailscale storage must be an absolute folder path of letters, digits and . _ - / (such as /mnt/sda1)"
	end
	local roots = { "/etc", "/tmp", "/var", "/proc", "/sys", "/dev", "/overlay", "/rom", "/usr", "/bin", "/sbin", "/lib", "/www", "/root" }
	local under = p == ""
	for _, r in ipairs(roots) do
		if p == r or U.has(p, r .. "/") then under = true end
	end
	if under then
		return "Tailscale storage must be an SD card or USB drive (such as /mnt/sda1), not the router's own flash or memory"
	end
	return ""
end

local function validateRouter(c, p)
	for _, tp in ipairs(c.typeProblems) do p.add(tp.path, tp.message) end
	for _, r in U.codes(c.ssid) do
		if r < 32 or r == 127 or r == 0xFFFD then
			p.add("ssid", "Network name can't contain control characters")
			break
		end
	end
	if c.bands then
		local seen, bad = {}, #c.bands == 0
		for _, b in ipairs(c.bands) do
			if (b ~= "2g" and b ~= "5g") or seen[b] then bad = true end
			seen[b] = true
		end
		if bad then p.add("bands", 'Bands must be "2g", "5g" or both') end
	end
	if c.width5 and c.width5 ~= 20 and c.width5 ~= 40 and c.width5 ~= 80 then
		p.add("width5", "5 GHz width must be 20, 40 or 80 MHz")
	end
	for i, g in ipairs(c.groups) do
		local u = g.uplink
		if u ~= nil and u ~= "" and u ~= "auto" then
			if U.has(u, "usb:") then
				local id = u:sub(5)
				local l = c:usbLink(id)
				if not l then
					p.add(gpath(i - 1, "uplink"), g.name .. ": the uplink USB link " .. id .. " doesn't exist")
				elseif l:isPhone() or not l.internetSource then
					p.add(gpath(i - 1, "uplink"), g.name .. ": the USB link " .. l:label() ..
						' is not an internet source (the board must be the router, with "Internet source" on)')
				end
			elseif not u:match("^[A-Za-z0-9_][A-Za-z0-9_.%-]*$") or #u > 32 then
				p.add(gpath(i - 1, "uplink"), g.name .. ": uplink '" .. u .. "' is not an interface name")
			elseif u == "lan" or u == "loopback" or U.has(u, "segap") then
				p.add(gpath(i - 1, "uplink"), g.name .. ": " .. u .. " can't be an uplink")
			end
		end
	end
	local sp = storageProblem(c)
	if sp ~= "" then p.add("tailscaleStorage", sp) end
	local loc = c.raw.location
	if loc ~= nil and loc ~= null then
		local ok = kind(loc) == "o" and type(loc.lat) == "number" and type(loc.lon) == "number" and
			loc.lat >= -90 and loc.lat <= 90 and loc.lon >= -180 and loc.lon <= 180
		if not ok then p.add("location", "Location must be {lat, lon} in degrees, or null") end
	end
end

-- validate is what the app checks when a whole config is saved and started. Empty: OK to apply.
function M.validate(c)
	local p = problems()
	local any = false
	for _, g in ipairs(c.groups) do any = any or g.enabled end
	if #c.groups > 0 and not any then p.add("groups", "All networks are switched off - switch one on (Networks tab)") end
	validateConfig(c, p)
	validateProfiles(c, p)
	validateUsbLinks(c, p)
	validateRouter(c, p)
	-- the access policy's share: syntax only (what this router can't enforce is skipped by the renderer)
	for _, ap in ipairs(c.aclProblems or {}) do p.add(ap.path, ap.message) end
	return p.list
end

function Config:sortedBlocked()
	local seen, out = {}, {}
	for _, m in ipairs(self.blockedMacs) do
		local n = M.normalizeMAC(m)
		if n and not seen[n] then
			seen[n] = true
			out[#out + 1] = n
		end
	end
	table.sort(out)
	return out
end

-- ---------------------------------------------------------------- USB link editing (the app's UsbOps)

function M.normalizeSerial(text)
	if type(text) ~= "string" then return "" end
	local s = U.trim(text):gsub("[:%-]", ""):upper()
	if not s:match("^%x+$") or #s ~= 12 then return "" end
	return s
end

function Config:nextUsbLinkId()
	local n = #self.usbLinks + 1
	while self:idTaken("u" .. n) do n = n + 1 end
	return "u" .. n
end

function Config:setUsbLink(l)
	for i, x in ipairs(self.usbLinks) do
		if x.id == l.id then
			self.usbLinks[i] = l
			return
		end
	end
	self.usbLinks[#self.usbLinks + 1] = l
end

function Config:removeUsbLink(id)
	local found, keep = false, {}
	for _, l in ipairs(self.usbLinks) do
		if l.id == id then
			found = true
		else
			l.canReach = U.without(l.canReach, id)
			keep[#keep + 1] = l
		end
	end
	self.usbLinks = keep
	for _, g in ipairs(self.groups) do
		g.canReach = U.without(g.canReach, id)
		if g.uplink == "usb:" .. id then g.uplink = "auto" end
	end
	return found
end

function Config:setReachFrom(id, groups)
	local want = {}
	for _, g in ipairs(groups) do want[g] = true end
	for _, g in ipairs(self.groups) do
		local hasIt = U.contains(g.canReach, id)
		if want[g.id] and not hasIt then
			g.canReach[#g.canReach + 1] = id
		elseif not want[g.id] and hasIt then
			g.canReach = U.without(g.canReach, id)
		end
	end
end

function Config:usedSubnets()
	local out = {}
	for _, g in ipairs(self.groups) do
		local gw = M.parseIPv4(g.gateway)
		if gw then out[#out + 1] = { gw, clamp(g.prefix) } end
	end
	for _, l in ipairs(self.usbLinks) do
		local gw = M.parseIPv4(l.gateway)
		if gw then out[#out + 1] = { gw, clamp(l.prefix) } end
		for _, r in ipairs(l.remoteSubnets) do
			local ip, p = M.parseCIDR(r)
			if ip then out[#out + 1] = { ip, p } end
		end
	end
	return out
end

function Config:suggestUsbLink(serial, name, mode, extra)
	local taken = self:usedSubnets()
	for _, s in ipairs(extra or {}) do
		local ip, p = M.parseCIDR(s)
		if ip then taken[#taken + 1] = { ip, p } end
	end
	local k = 1
	for n = 1, 254 do
		local base = M.parseIPv4("10.48." .. n .. ".0")
		local free = true
		for _, t in ipairs(taken) do
			if M.overlaps(base, 24, t[1], t[2]) then free = false break end
		end
		if free then k = n break end
	end
	if mode ~= M.PHONE then mode = M.RC32 end
	local s = M.normalizeSerial(serial)
	if s ~= "" then serial = s end
	local id = self:nextUsbLinkId()
	if U.trim(name or "") == "" then name = id end
	return M.parseLink(json.obj({ { "id", id }, { "name", name }, { "serial", serial }, { "mode", mode }, { "enabled", true },
		{ "gateway", "10.48." .. k .. ".1" }, { "prefix", 24 }, { "peerIp", "10.48." .. k .. ".2" }, { "dns1", "1.1.1.1" },
		{ "dns2", "8.8.8.8" }, { "internet", true }, { "tailscale", false }, { "canReach", json.arr() },
		{ "remoteSubnets", json.arr() }, { "internetSource", false }, { "otherAppsMayReach", false } }))
end

function M.addressingChanged(old, new)
	return old == nil or old.gateway ~= new.gateway or old.prefix ~= new.prefix or old.peerIp ~= new.peerIp or
		old.dns1 ~= new.dns1 or old.dns2 ~= new.dns2
end

-- ---------------------------------------------------------------- the address plan (the config key addressing)

-- The management server gives each SegAP device a block of its pool (server/ADDRESS-PLAN.md) in the key
-- {"managed": true, "block": "10.192.8.0/21", "prefix": 24}, kept as it came and read leniently (never a problem). A new
-- network takes the lowest /24 of the block that overlaps none of the config's networks. The Go edition's
-- config/addressing.go; LuCI's common.js suggestNewGroup does the same.

-- addressBlock is the managed block (network, prefix), or nil (no key, not managed, or not what the plan writes).
function Config:addressBlock()
	local a = self.raw.addressing
	if kind(a) ~= "o" or a.managed ~= true or type(a.block) ~= "string" then return nil end
	if has(a, "prefix") and a.prefix ~= 24 then return nil end
	local ip, pfx = M.parseCIDR(a.block)
	if not ip or pfx < 8 or pfx > 24 or not M.isPrivate(M.network(ip, pfx)) then return nil end
	return M.network(ip, pfx), pfx
end

-- newNetworkSubnet is a new network's addressing in the block ({gateway, prefix, dhcpStart, dhcpEnd}): the lowest /24
-- overlapping none of the networks (switched-off ones too), the USB links' subnets and the networks behind their boards,
-- or extra (the router's own subnets). nil without a managed block or when it is full: today's defaults then.
function Config:newNetworkSubnet(extra)
	local base, bp = self:addressBlock()
	if not base then return nil end
	local taken = self:usedSubnets()
	for _, s in ipairs(extra or {}) do
		local ip, p = M.parseCIDR(s)
		if ip then taken[#taken + 1] = { ip, p } end
	end
	for i = 0, (1 << (24 - bp)) - 1 do
		local net = base + (i << 8)
		local free = true
		for _, t in ipairs(taken) do
			if M.overlaps(net, 24, t[1], t[2]) then free = false break end
		end
		if free then
			return { gateway = M.fmtIPv4(net + 1), prefix = 24, dhcpStart = M.fmtIPv4(net + 100), dhcpEnd = M.fmtIPv4(net + 200) }
		end
	end
end

-- ---------------------------------------------------------------- the access policy's share (the config key acl)

-- The management server compiles one fleet-wide policy into each device's share (server/ACCESS-POLICY.md). The key
-- is kept as it came; this reads it. Malformed syntax is a config problem; a rule naming a network or link this
-- router doesn't have, or a pair it can't enforce, is skipped by the renderer and reported. The Go edition's
-- config/acl.go, message for message.

local aclKinds = { "group", "link", "self", "internet", "tailnet", "cidr" }

-- aclPort reads a destination port ("631") or range ("8000-8100") within 1-65535.
function M.aclPort(text)
	if type(text) ~= "string" then return nil end
	local function n(s)
		if s == "" or #s > 5 or (#s > 1 and s:sub(1, 1) == "0") or s:find("%D") then return nil end
		local v = tonumber(s)
		if v < 1 or v > 65535 then return nil end
		return math.tointeger(v)
	end
	local t = U.trim(text)
	local dash = t:find("-", 1, true)
	local a = n(dash and t:sub(1, dash - 1) or t)
	if not a then return nil end
	if not dash then return tostring(a) end
	local b = n(t:sub(dash + 1))
	if not b or b < a then return nil end
	if a == b then return tostring(a) end
	return ("%d-%d"):format(a, b)
end

-- aclCIDR reads an IPv4 subnet ("a.b.c.d/p", or an address alone: /32) as "network/prefix".
function M.aclCIDR(text)
	if type(text) ~= "string" then return nil end
	local t = U.trim(text)
	if not t:find("/", 1, true) then
		local ip = M.parseIPv4(t)
		if not ip then return nil end
		return M.fmtIPv4(ip) .. "/32"
	end
	local ip, pfx = M.parseCIDR(t)
	if not ip then return nil end
	return ("%s/%d"):format(M.fmtIPv4(M.network(ip, pfx)), pfx)
end

local function numText(n)
	if n ~= n or n == math.huge or n == -math.huge then return "" end
	if n == math.floor(n) and math.abs(n) < 1e15 then return ("%d"):format(math.tointeger(n) or math.floor(n)) end
	return json.encode(n)
end

local function idOk(t) return type(t) == "string" and t:match("^[a-z0-9]+$") ~= nil and #t <= 16 end

local function aclSelector(v, path, label, note)
	if kind(v) ~= "o" then
		note(path, label .. " must be an object")
		return nil
	end
	local so = v
	local kinds = {}
	for _, k in ipairs(aclKinds) do
		if has(so, k) and not (k == "cidr" and has(so, "link")) then kinds[#kinds + 1] = k end
	end
	if #kinds ~= 1 then
		note(path, label .. " must have exactly one of group, link, self, internet, tailnet or cidr")
		return nil
	end
	local s = { kind = kinds[1], group = "", mac = "", ip = "", link = "", cidr = "" }
	local ok = true
	local function fail(field, msg)
		ok = false
		note(path .. "." .. field, label .. ": " .. msg)
	end
	local function cidr(field, example)
		local t = so[field]
		local c = M.aclCIDR(t)
		if type(t) == "string" and c then return c end
		if type(t) == "string" then
			fail(field, ("'%s' is not an IPv4 subnet (like %s)"):format(t, example))
		else
			fail(field, ("%s must be an IPv4 subnet (like %s)"):format(field, example))
		end
		return ""
	end
	local function id(field, what)
		local t = so[field]
		if idOk(t) then return t end
		if type(t) == "string" then
			fail(field, ("'%s' is not a %s id"):format(t, what))
		else
			fail(field, ("%s must be a %s id"):format(field, what))
		end
		return ""
	end
	if s.kind == "group" then
		s.group = id("group", "network")
	elseif s.kind == "link" then
		s.link = id("link", "USB link")
		if has(so, "cidr") then s.cidr = cidr("cidr", "192.168.150.0/24") end
	elseif s.kind == "self" or s.kind == "internet" then
		if so[s.kind] ~= true then fail(s.kind, s.kind .. " must be true") end
	elseif s.kind == "tailnet" then
		s.cidr = cidr("tailnet", "100.64.0.0/10")
	else
		s.cidr = cidr("cidr", "192.168.1.0/24")
	end
	if has(so, "mac") then
		local m = so.mac
		local norm = M.normalizeMAC(m)
		if s.kind ~= "group" then
			fail("mac", "mac goes only with group")
		elseif type(m) == "string" and norm then
			s.mac = norm
		elseif type(m) == "string" then
			fail("mac", ("'%s' is not a MAC address"):format(m))
		else
			fail("mac", "mac must be a MAC address")
		end
	end
	if has(so, "ip") then
		local ip = so.ip
		local v = M.parseIPv4(ip)
		if s.kind ~= "group" or not has(so, "mac") then
			fail("ip", "ip goes only with group and mac")
		elseif type(ip) == "string" and v then
			s.ip = M.fmtIPv4(v)
		elseif type(ip) == "string" then
			fail("ip", ("'%s' is not an IPv4 address"):format(ip))
		else
			fail("ip", "ip must be an IPv4 address")
		end
	end
	if not ok then return nil end
	return s
end

local function aclRule(ro, i, path, add)
	local bad = false
	local function note(p, msg)
		bad = true
		add(p, msg)
	end
	local r = { id = "", action = "", src = {}, dst = {}, proto = "any", ports = {} }
	local label = ("Access policy rule %d"):format(i + 1)
	local idv = ro.id
	if idv == nil or idv == null or idv == "" then
		note(path .. ".id", label .. ": id is missing")
	elseif type(idv) ~= "string" or not idv:match("^[%w_%.:#@%+%-]+$") or #idv > 64 then
		note(path .. ".id", label .. ": id must be 1-64 letters, digits or _ . : # @ + -")
	else
		r.id = idv
		label = "Access policy rule " .. r.id
	end
	r.action = str(ro, "action", "")
	if r.action ~= "allow" and r.action ~= "deny" then note(path .. ".action", label .. ": action must be allow or deny") end
	if has(ro, "proto") then
		local p = str(ro, "proto", "")
		if p == "any" or p == "tcp" or p == "udp" or p == "icmp" then
			r.proto = p
		elseif p == "tcp udp" or p == "udp tcp" then
			r.proto = "tcp udp"
		else
			note(path .. ".proto", label .. ': proto must be any, tcp, udp, "tcp udp" or icmp')
		end
	end
	if has(ro, "ports") then
		if kind(ro.ports) ~= "a" then
			note(path .. ".ports", label .. ": ports must be a list")
		else
			for k, pv in ipairs(ro.ports) do
				local pp = ("%s.ports[%d]"):format(path, k - 1)
				if type(pv) ~= "string" then
					note(pp, label .. ': each port must be a string such as "631" or "8000-8100"')
				else
					local port = M.aclPort(pv)
					if port then
						r.ports[#r.ports + 1] = port
					else
						note(pp, label .. (": port '%s' must be a port or a range such as 8000-8100 (1-65535)"):format(pv))
					end
				end
			end
			if #ro.ports > 0 and r.proto ~= "tcp" and r.proto ~= "udp" and r.proto ~= "tcp udp" then
				note(path .. ".ports", label .. ': ports need proto tcp, udp or "tcp udp"')
			end
		end
	end
	for _, side in ipairs({ "src", "dst" }) do
		local list = ro[side]
		if kind(list) ~= "a" or #list == 0 then
			note(path .. "." .. side, label .. ": " .. side .. " must be a list of at least one selector")
		else
			for k, sv in ipairs(list) do
				local sel = aclSelector(sv, ("%s.%s[%d]"):format(path, side, k - 1), ("%s: %s[%d]"):format(label, side, k - 1), note)
				if sel then r[side][#r[side] + 1] = sel end
			end
		end
	end
	if bad then return nil end
	return r
end

-- parseAcl reads the `acl` key into c.acl ({rev, rules}); its syntax problems go to c.aclProblems.
function M.parseAcl(c, o)
	c.aclProblems = {}
	local raw = o.acl
	if raw == nil or raw == null then return end
	local function add(path, msg) c.aclProblems[#c.aclProblems + 1] = { path = path, message = msg } end
	if kind(raw) ~= "o" then
		add("acl", "The access policy (acl) must be an object")
		return
	end
	local acl = { rev = "", rules = {} }
	c.acl = acl
	local rev = raw.rev
	if rev ~= nil and rev ~= null then
		if type(rev) == "string" then
			acl.rev = rev
		elseif type(rev) == "number" then
			acl.rev = numText(rev)
		else
			add("acl.rev", "The access policy's rev must be a string")
		end
	end
	local rules = raw.rules
	if rules == nil or rules == null then return end
	if kind(rules) ~= "a" then
		add("acl.rules", "The access policy's rules must be a list")
		return
	end
	for i, ro in ipairs(rules) do
		local path = ("acl.rules[%d]"):format(i - 1)
		if kind(ro) ~= "o" then
			add(path, ("Access policy rule %d must be an object"):format(i))
		else
			local r = aclRule(ro, i - 1, path, add)
			if r then acl.rules[#acl.rules + 1] = r end
		end
	end
end

M.Group, M.Link, M.Config = Group, Link, Config
return M
