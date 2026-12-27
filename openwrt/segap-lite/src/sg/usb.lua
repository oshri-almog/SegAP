-- HaLowRouter boards on the router's USB (P2-SPEC.md), as the Go edition's usb package: boards found in sysfs,
-- GL's USB tethering kept off them, each link run in its direction (a DHCP client when the board is the router, a
-- static address when the router is), the boards' internet followed, their console and API, their HaLow devices.
-- The links' firewall comes from the renderer (facts); their own addresses, routes and rules are applied here.
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local R = require "sg.render"
local uci = require "sg.uci"
local collect = require "sg.collect"
local B = require "sg.board"

local M = {}
local null = json.null

M.Vendor, M.ProductNet, M.ProductConsole, M.SysUSB = "303a", "4071", "1001", "/sys/bus/usb/devices"
local PeerFresh, PeerGrace, LeaseGrace, PingEvery, DhcpStartup = 15, 20, 20, 10, 10
local MaxSlots, clientsEvery, statusEvery, statusFast, pollSlack = 4, 5, 15, 5, 1
-- without a board GL gets its tethering back: after NoBoardGrace with a phone or modem to use it, else after RestartGrace
-- (a restarting board comes back within it; giving it back restarts GL's Tailscale)
local NoBoardGrace, RestartGrace, PendingGrace = 15, 120, 120
-- A board that is the router and holds a lease but answers neither ARP nor ping this long: the link starts over (a
-- new DHCP client and lease), at most every BoardRestart, doubling up to BoardRestartMax while it stays silent.
local BoardSilent, BoardRestart, BoardRestartMax = 60, 60, 960
M.BoardSilent, M.BoardRestart = BoardSilent, BoardRestart

function M.defaultPaths()
	return { runDir = "/tmp/segap", stateFile = "/tmp/segap/usb.json", loginsFile = "/etc/segap/rc32.json",
		tetherMarker = "/etc/segap/state/tethering-off", uciSaveDir = "/tmp/segap/.uci", dhcpScript = "/usr/libexec/segap/udhcpc.sh" }
end

-- ---------------------------------------------------------------- sysfs

local function readTrim(sys, p)
	local d = sys:readFile(p)
	return d and U.trim(d) or ""
end

function M.fwFromBCD(b)
	if #b ~= 4 or b:find("%D") then return "" end
	local major = b:sub(1, 2):gsub("^0+", "")
	if major == "" then major = "0" end
	return major .. "." .. b:sub(3, 3) .. "." .. b:sub(4, 4)
end

local function networking(b) return b.product == M.ProductNet and (b.iface or "") ~= "" end
M.networking = networking

-- scan walks /sys/bus/usb/devices: boards by vendor 303a and product 4071 or 1001 (serial = the factory MAC).
function M.scan(sys)
	local out = { boards = {}, others = {} }
	for _, d in ipairs(sys:listDir(M.SysUSB)) do
		local base = M.SysUSB .. "/" .. d
		local vendor = readTrim(sys, base .. "/idVendor")
		if vendor ~= "" and not d:find(":", 1, true) then
			local product = readTrim(sys, base .. "/idProduct")
			local nets, ttys = {}, {}
			for _, e in ipairs(sys:listDir(base)) do
				if U.has(e, d .. ":") then
					for _, n in ipairs(sys:listDir(base .. "/" .. e .. "/net")) do
						nets[#nets + 1] = { name = n, path = base .. "/" .. e .. "/net/" .. n }
					end
					U.append(ttys, sys:listDir(base .. "/" .. e .. "/tty"))
				end
			end
			if vendor ~= M.Vendor or (product ~= M.ProductNet and product ~= M.ProductConsole) then
				for _, n in ipairs(nets) do out.others[#out.others + 1] = n.name end
			else
				local serial = C.normalizeSerial(readTrim(sys, base .. "/serial"))
				if serial ~= "" then
					local b = { serial = serial, product = product, dev = d, tty = ttys[1] }
					if product == M.ProductNet then
						b.fw = M.fwFromBCD(readTrim(sys, base .. "/bcdDevice"))
						if nets[1] then
							b.iface = nets[1].name
							b.ifindex = tonumber(readTrim(sys, nets[1].path .. "/ifindex")) or 0
							b.mac = readTrim(sys, nets[1].path .. "/address"):lower()
						end
					end
					out.boards[#out.boards + 1] = b
				end
			end
		end
	end
	return out
end

local function boardOf(scan, serial)
	local found
	for _, b in ipairs(scan.boards) do
		if b.serial == serial and (not found or (not networking(found) and networking(b))) then found = b end
	end
	return found
end
M.boardOf = boardOf

local function netdevs(scan)
	local out = {}
	for _, b in ipairs(scan.boards) do
		if (b.iface or "") ~= "" then out[#out + 1] = b.iface end
	end
	table.sort(out)
	return out
end

local function isBoardNetdev(scan, name)
	for _, b in ipairs(scan.boards) do
		if b.iface == name then return true end
	end
	return false
end

-- ---------------------------------------------------------------- GL's tethering (decision 4)

function M.decideTethering(t)
	if not t.exists then
		if t.marker then return { kind = "forget" } end
		return { kind = "" }
	end
	if t.ifname ~= "" and U.contains(t.boards, t.ifname) then
		-- also when it is off already: fw4 counts the interface it names as GL's wan, and refuses the board's traffic there
		if #t.others > 0 and not t.disabled then return { kind = "switch", ifname = t.others[#t.others] } end
		return { kind = "disable" }
	end
	if t.marker and not t.disabled then return { kind = "forget" } end
	if t.marker and t.disabled and #t.boards == 0 and (t.noBoardFor >= RestartGrace or #t.others > 0 and t.noBoardFor >= NoBoardGrace) then return { kind = "restore" } end
	if t.marker and t.disabled and t.ifname ~= "" and not U.contains(t.boards, t.ifname) and U.contains(t.others, t.ifname) then
		return { kind = "restore" }
	end
	return { kind = "" }
end

local function readTether(sys)
	local t = { option = "ifname", ifname = "", exists = false, disabled = false }
	local out = sys:query({ "uci", "-q", "show", "network.tethering" })
	if not out then return t end
	for _, sec in ipairs(uci.parseShow(out)) do
		if sec.name == "tethering" then
			t.exists = true
			t.disabled = sec:get("disabled") == "1"
			if sec:get("device") ~= "" and sec:get("ifname") == "" then
				t.option, t.ifname = "device", sec:get("device")
			else
				t.ifname = sec:get("ifname")
			end
		end
	end
	return t
end

local function tetherBatch(sys, saveDir, text)
	sys:mkdirAll(saveDir)
	sys:remove(saveDir .. "/network")
	return uci.commit(sys, saveDir, text)
end

-- linkKey is a link's settings as one text.
local function linkKey(l)
	local b = {}
	for k, v in pairs(l) do
		b[#b + 1] = k .. "=" .. (type(v) == "table" and table.concat(v, ",") or tostring(v))
	end
	table.sort(b)
	return table.concat(b, "|")
end

local function netdevExists(sys, name) return name ~= "" and sys:exists("/sys/class/net/" .. name) end

local function glUsbNetdev(sys)
	local pick = ""
	for _, n in ipairs(sys:listDir("/sys/class/net")) do
		if not n:find("wwan", 1, true) then
			local target = sys:readlink("/sys/class/net/" .. n)
			if target and target:find("usb", 1, true) then pick = n end
		end
	end
	return pick
end

local function restoreTether(sys, p)
	local data = sys:readFile(p.tetherMarker)
	if not data then return nil end
	local mk = json.decode(data) or {}
	local t = readTether(sys)
	if not t.exists then
		sys:remove(p.tetherMarker)
		return nil
	end
	local ifname, repaired = t.ifname, false
	local b = {}
	if not netdevExists(sys, ifname) then
		ifname = netdevExists(sys, type(mk.ifname) == "string" and mk.ifname or "") and mk.ifname or glUsbNetdev(sys)
		if ifname ~= "" then
			repaired = true
			b[#b + 1] = "set network.tethering." .. t.option .. "=" .. U.uq(ifname) .. "\n"
		end
	end
	if t.disabled and not mk.off then b[#b + 1] = "delete network.tethering.disabled\n" end
	if #b > 0 then
		b[#b + 1] = "commit network\n"
		local err = tetherBatch(sys, p.uciSaveDir, table.concat(b))
		if err then return err end
	end
	if ifname ~= "" and (t.disabled or repaired) and not mk.off then
		if repaired then
			local err = sys:exec({ "ip", "link", "set", "dev", ifname, "up" })
			if err then return err end
		end
		local err = sys:exec({ "ifup", "tethering" })
		if err then return err end
	end
	sys:remove(p.tetherMarker)
end
M.restoreTether = restoreTether

local function applyTether(sys, p, t, a, logf)
	if a.kind == "switch" then
		logf("GL's USB tethering was on a HaLow board (%s): moved to %s", t.ifname, a.ifname)
		local err = tetherBatch(sys, p.uciSaveDir, "set network.tethering." .. t.option .. "=" .. U.uq(a.ifname) .. "\ncommit network\n")
		if err then return err end
		return sys:exec({ "ifup", "tethering" })
	elseif a.kind == "disable" then
		logf(t.disabled and "GL's USB tethering is off but names a HaLow board (%s): the name is taken out"
			or "GL's USB tethering was on a HaLow board (%s): turned off (SegAP runs the board)", t.ifname)
		local orig, off = t.ifname, t.disabled and not t.marker -- off: it was before SegAP, and stays so when given back
		local old = json.decode(sys:readFile(p.tetherMarker) or "")
		if type(old) == "table" and type(old.ifname) == "string" and old.ifname ~= "" then orig, off = old.ifname, old.off == true end
		local ok, err = sys:writeFile(p.tetherMarker, json.encode(json.obj({ { "ifname", orig },
			{ "at", os.date("!%Y-%m-%dT%H:%M:%SZ") }, off and { "off", true } or nil })) .. "\n")
		if not ok then return err end
		err = tetherBatch(sys, p.uciSaveDir, "set network.tethering.disabled='1'\ndelete network.tethering." .. t.option .. "\ncommit network\n")
		if not err and not t.disabled then err = sys:exec({ "ifdown", "tethering" }) end
		-- netifd forgets the name, then the firewall does
		return err or sys:exec({ "ubus", "call", "network", "reload" }) or sys:exec({ "fw4", "reload" })
	elseif a.kind == "restore" then
		logf("GL's USB tethering given back (%s)", U.trim(t.ifname))
		return restoreTether(sys, p)
	elseif a.kind == "forget" then
		sys:remove(p.tetherMarker)
	end
end

-- ---------------------------------------------------------------- the manager

local Mgr = {}
Mgr.__index = Mgr

function M.new(sys, paths, logf)
	local m = setmetatable({ sys = sys, paths = paths, logf = logf or function() end, now = U.uptime,
		logins = B.logins(sys, paths.loginsFile), plugs = {}, probes = {}, ops = {}, pending = {}, consoles = {},
		watchUntil = 0, savedState = "", tetherErr = "", boardSeen = 0 }, Mgr)
	m.talk = function(tty, line, wait, done) return B.talk(sys, tty, line, wait, done) end
	m.api = function(host, serial) return B.api(host, serial, m.logins) end
	m:reset()
	m.scanRes = { boards = {}, others = {} }
	return m
end

function Mgr:reset()
	self.links, self.slots, self.orig, self.boards = {}, {}, {}, {}
	self.factsV, self.factsKey = { netdevs = {}, links = {} }, ""
end

-- facts are the links as the renderer needs them (nil when none).
function Mgr:facts()
	local f = self.factsV
	if #f.netdevs == 0 and #f.links == 0 then return nil end
	local c = { netdevs = U.copy(f.netdevs), links = {} }
	for i, l in ipairs(f.links) do
		local x = {}
		for k, v in pairs(l) do x[k] = type(v) == "table" and U.copy(v) or v end
		c.links[i] = x
	end
	return c
end

function Mgr:udhcpcPath()
	if not self.udhcpc then
		for _, p in ipairs({ "/sbin/udhcpc", "/usr/sbin/udhcpc", "/bin/udhcpc", "/usr/bin/udhcpc" }) do
			if self.sys:exists(p) then
				self.udhcpc = p
				break
			end
		end
	end
	return self.udhcpc or ""
end

local function infoKey(f)
	local b = { table.concat(f.netdevs, ",") }
	for _, l in ipairs(f.links) do
		b[#b + 1] = table.concat({ l.id, l.mode, l.state, l.reason or "", l.iface or "", l.ip or "", tostring(l.prefix or 0),
			l.peer or "", l.subnet or "", table.concat(l.remotes or {}, ","), tostring(l.inet == true), tostring(l.table or 0) }, "|")
	end
	return table.concat(b, "\n")
end

-- pass is one round of the USB loop (every 2 s). running: SegAP is set up (else every link is taken down).
function Mgr:pass(cfg, running)
	local now = self.now()
	self.cfg = cfg
	self.scanRes = M.scan(self.sys)
	self:pruneOrig()
	self:logPlugs(now)
	if #self.scanRes.boards > 0 then self.boardSeen = now end
	if not running or not cfg then
		if self.active then self:stopLocked(true) end
		return {}
	end
	self.active = true
	self:ipv6Off()
	self:tether(now)
	local nets = self:liveNets()
	local seen = {}
	for _, l in ipairs(cfg.usbLinks) do
		seen[l.id] = true
		local rt = self.links[l.id]
		if not rt then
			rt = { id = l.id, gen = 0 }
			self.links[l.id] = rt
		end
		if not l.enabled then
			if (rt.iface or "") ~= "" then self:linkDown(rt, true) end
			rt.info = { id = l.id, mode = l.mode, state = "stopped" }
		else
			self:linkPass(l, rt, nets, now)
		end
		self:logState(rt)
	end
	for id, rt in pairs(self.links) do
		if not seen[id] then
			self:linkDown(rt, true)
			self.links[id], self.slots[id] = nil, nil
			self.logf("usb %s: removed", id)
		end
	end
	self:buildFacts()
	self:applyNet(R.usbNetFor(cfg, self.factsV))
	self:holdFacts(now)
	self:saveState()
	local res = { addLinks = self:pendingReady(now) }
	self:trackOps(now)
	self:probeBoards()
	self:poll(now)
	local key = infoKey(self.factsV)
	if key ~= self.factsKey then
		self.factsKey = key
		res.changed = true
	end
	return res
end

function Mgr:logPlugs(now)
	local cur = {}
	for _, b in ipairs(self.scanRes.boards) do
		local sig = b.product .. ((b.iface or "") ~= "" and (" " .. b.iface) or "")
		if not cur[b.serial] or #sig > #cur[b.serial] then cur[b.serial] = sig end
	end
	local function say(serial, text)
		local p = self.plugs[serial] or { at = -1e9, count = 0, sig = "" }
		if now - p.at < 60 then
			p.count = p.count + 1
		else
			if p.count > 0 then self.logf("usb board %s: %d more changes in the last minute", serial, p.count) end
			self.logf("usb board %s %s", serial, text)
			p.at, p.count = now, 0
		end
		p.sig = cur[serial] or ""
		self.plugs[serial] = p
	end
	for serial, sig in pairs(cur) do
		local p = self.plugs[serial]
		local net = U.has(sig, M.ProductNet)
		if not p or p.sig == "" then
			say(serial, net and ("plugged in (" .. sig:sub(6) .. ")") or "plugged in with USB networking off (or in flashing/safe mode)")
		elseif p.sig ~= sig then
			say(serial, net and ("re-enumerated (" .. sig:sub(6) .. ")") or "restarted with USB networking off (or in flashing/safe mode)")
		end
	end
	for serial, p in pairs(self.plugs) do
		if not cur[serial] and p.sig ~= "" then
			say(serial, "unplugged")
			self.plugs[serial].sig = ""
		end
	end
end

-- pruneOrig forgets the settings of board interfaces that are gone: a board that restarts or is replugged comes back
-- as a new interface (a new index), the old one has nothing left to restore, and the record would grow with every
-- re-enumeration. Gone only when sysfs says so (the name missing, or another index), never because a scan missed it.
function Mgr:pruneOrig()
	for key, o in pairs(self.orig) do
		if readTrim(self.sys, "/sys/class/net/" .. o.iface .. "/ifindex") ~= tostring(o.ifindex) then self.orig[key] = nil end
	end
end

function Mgr:origOf(iface, ifindex)
	local key = iface .. "/" .. tostring(ifindex or 0)
	if self.orig[key] then return self.orig[key], false end
	local o = { iface = iface, ifindex = ifindex or 0 }
	self.orig[key] = o
	return o, true
end

function Mgr:write(path, value)
	local ok, err, notExist = self.sys:writeFile(path, value)
	if not ok and not notExist then self.logf("usb: %s: %s", path, err) end
	return ok
end

function Mgr:ipv6Off()
	for _, b in ipairs(self.scanRes.boards) do
		if (b.iface or "") ~= "" then
			local o, first = self:origOf(b.iface, b.ifindex)
			if first then
				local path = "/proc/sys/net/ipv6/conf/" .. b.iface .. "/disable_ipv6"
				o.disableIpv6 = readTrim(self.sys, path)
				self:write(path, "1")
			end
		end
	end
end

function Mgr:tether(now)
	local marker = self.sys:readFile(self.paths.tetherMarker) ~= nil
	if #self.scanRes.boards == 0 and not marker then
		self.lastTether = nil
		return
	end
	local t = readTether(self.sys)
	t.marker = marker
	t.boards = netdevs(self.scanRes)
	t.others = self.scanRes.others
	t.noBoardFor = 0
	if #self.scanRes.boards == 0 then if self.boardSeen == 0 then self.boardSeen = now end t.noBoardFor = now - self.boardSeen end
	local a = M.decideTethering(t)
	self.lastTether = t
	if a.kind == "" or (not t.exists and a.kind ~= "forget") then return end
	local err = applyTether(self.sys, self.paths, t, a, self.logf)
	if err then
		if err ~= self.tetherErr then
			self.logf("usb: GL's tethering: %s", err)
			self.tetherErr = err
		end
		return
	end
	self.tetherErr = ""
	if a.kind == "switch" then t.ifname = a.ifname
	elseif a.kind == "disable" then t.disabled, t.marker = true, true
	elseif a.kind == "restore" then t.disabled, t.marker = false, false
	elseif a.kind == "forget" then t.marker = false end
end

-- liveNets: the networks the router uses now (subnet_conflict).
function Mgr:liveNets()
	local out = {}
	local function add(cidr, owner, kind, link)
		local ip, p = C.parseCIDR(cidr)
		if ip then out[#out + 1] = { ip = ip, prefix = p, cidr = cidr, owner = owner, kind = kind, link = link or "" } end
	end
	local on = false
	for _, l in ipairs(self.cfg.usbLinks) do on = on or l.enabled end
	if not on then return out end
	local text = self.sys:query({ "ip", "-4", "-o", "addr", "show" })
	for _, line in ipairs(U.split(text or "", "\n")) do
		local f = U.fields(line)
		if #f >= 4 and f[3] == "inet" then
			local name = f[2]:gsub("@.*$", "")
			if name ~= "lo" and not U.has(name, "br-sg") and not isBoardNetdev(self.scanRes, name) then
				add(f[4], "the router's " .. name, "if")
			end
		end
	end
	for _, g in ipairs(self.cfg.groups) do
		if g.enabled then add(g:cidr(), "network " .. g.name, "group") end
	end
	for _, l in ipairs(self.cfg.usbLinks) do
		if l.enabled then
			if l:isPhone() then add(l:cidr(), "link " .. l:label(), "net", l.id) end
			for _, r in ipairs(l.remoteSubnets) do add(U.trim(r), "behind " .. l:label(), "remote", l.id) end
			local rt = self.links[l.id]
			if rt and rt.lease and rt.mode == C.RC32 then add(rt.lease.net, "the lease of " .. l:label(), "lease", l.id) end
		end
	end
	return out
end

function Mgr:rank(id)
	for i, l in ipairs(self.cfg.usbLinks) do
		if l.id == id then return i end
	end
	return #self.cfg.usbLinks + 1
end

function Mgr:conflict(nets, cidr, me, rc32)
	local ip, p = C.parseCIDR(cidr)
	if not ip then return "" end
	for _, n in ipairs(nets) do
		if n.link ~= me and not (n.kind == "lease" and (not rc32 or self:rank(n.link) >= self:rank(me))) then
			if C.overlaps(ip, p, n.ip, n.prefix) then return n.cidr .. " (" .. n.owner .. ")" end
		end
	end
	return ""
end

function Mgr:remotes(nets, l, linkNet, rc32)
	local lip, lp = C.parseCIDR(linkNet)
	local ok, bad = {}, {}
	for _, r in ipairs(l.remoteSubnets) do
		r = U.trim(r)
		local ip, p = C.parseCIDR(r)
		if ip and not U.contains(ok, r) and not U.contains(bad, r) then
			if (lip and C.overlaps(ip, p, lip, lp)) or self:conflict(nets, r, l.id, rc32) ~= "" then
				bad[#bad + 1] = r
			else
				ok[#ok + 1] = r
			end
		end
	end
	return ok, bad
end

function Mgr:linkPass(l, rt, nets, now)
	local b = boardOf(self.scanRes, l.serial)
	if not b or not networking(b) then
		if (rt.iface or "") ~= "" or (rt.dhcpPid or 0) ~= 0 or rt.lease then self:linkDown(rt, false) end
		rt.info = { id = l.id, mode = l.mode, state = "absent" }
		return
	end
	if rt.mode ~= l.mode or rt.iface ~= b.iface or rt.ifindex ~= b.ifindex then
		if (rt.iface or "") ~= "" then self:linkDown(rt, false) end
		if rt.ifindex ~= b.ifindex then -- the same name can be a new interface: a board that restarted between two passes
			self.fresh = self.fresh or {}
			self.fresh[b.iface] = true
		end
		self:prepare(rt, b)
		rt.mode, rt.iface, rt.ifindex, rt.since = l.mode, b.iface, b.ifindex, now
	end
	local flags = readTrim(self.sys, "/sys/class/net/" .. b.iface .. "/flags")
	if flags ~= "" then
		local v = tonumber((flags:gsub("^0x", "")), 16)
		if v and v & 1 == 0 then
			self.logf("usb %s: %s is down: bringing it up", rt.id, b.iface)
			local err = self.sys:exec({ "ip", "link", "set", "dev", b.iface, "up" })
			if err then self.logf("usb %s: %s", rt.id, err) end
		end
	end
	if l:isPhone() then self:phonePass(l, rt, nets, now) else self:rc32Pass(l, rt, nets, now) end
end

function Mgr:prepare(rt, b)
	local base4 = "/proc/sys/net/ipv4/conf/" .. b.iface .. "/rp_filter"
	local base6 = "/proc/sys/net/ipv6/conf/" .. b.iface .. "/disable_ipv6"
	local o, first = self:origOf(b.iface, b.ifindex)
	if first then o.disableIpv6 = readTrim(self.sys, base6) end
	if (o.rpFilter or "") == "" then o.rpFilter = readTrim(self.sys, base4) end
	self:write(base6, "1")
	self:write(base4, "2")
	local err = self.sys:exec({ "ip", "link", "set", "dev", b.iface, "up" })
	if err then self.logf("usb %s: %s", rt.id, err) end
end

function Mgr:linkDown(rt, down)
	self:killDhcp(rt)
	if down and (rt.iface or "") ~= "" then
		if readTrim(self.sys, "/sys/class/net/" .. rt.iface .. "/ifindex") == tostring(rt.ifindex) then
			self.sys:exec({ "ip", "link", "set", "dev", rt.iface, "down" })
		end
	end
	local id, gen, logged, held = rt.id, (rt.gen or 0) + 1, rt.logged, rt.held
	for k in pairs(rt) do rt[k] = nil end
	rt.id, rt.gen, rt.logged, rt.held = id, gen, logged, held
end

-- holdFacts keeps a link in the facts, as it was, while its board restarts (PHONE_ROUTER, for at most RestartGrace):
-- the firewall is not written to flash and reloaded twice for every restart, and the board has internet as soon as it
-- is back. Only while nothing else on the router has the interface's name, and with the same settings.
function Mgr:holdFacts(now)
	local cfgs = {}
	for _, l in ipairs(self.cfg.usbLinks) do
		cfgs[l.id] = linkKey(l)
		if not l.enabled and self.links[l.id] then self.links[l.id].held = nil end
	end
	local f = self.factsV
	for i, info in ipairs(f.links) do
		local rt = self.links[info.id]
		if info.mode ~= "PHONE_ROUTER" then
			rt.held = nil
		elseif info.state == "up" and (info.iface or "") ~= "" then
			rt.held = { info = info, at = now, cfg = cfgs[info.id] }
		elseif rt.held then
			local h = rt.held
			if info.state ~= "absent" or now - h.at >= RestartGrace or h.cfg ~= cfgs[info.id] or netdevExists(self.sys, h.info.iface) then
				rt.held = nil
			else
				f.links[i] = h.info
				f.netdevs[#f.netdevs + 1] = h.info.iface
				table.sort(f.netdevs)
			end
		end
	end
end

function Mgr:noteConflict(rt, text)
	if rt.logged ~= "conflict " .. text then
		self.logf("usb %s: %s - not used", rt.id, text)
		rt.logged = "conflict " .. text
	end
end

function Mgr:ping(iface, dst, wait)
	return self.sys:query({ "ping", "-c", "1", "-W", tostring(wait), "-I", iface, dst }) ~= nil
end

function Mgr:phonePass(l, rt, nets, now)
	local gw = C.parseIPv4(l.gateway)
	local subnet = l:cidr()
	local ok, bad = self:remotes(nets, l, subnet, false)
	rt.skipped = bad
	rt.info = { id = l.id, mode = l.mode, iface = rt.iface, ip = gw and C.fmtIPv4(gw) or "", prefix = l.prefix,
		peer = U.trim(l.peerIp), subnet = subnet, remotes = ok }
	local c = self:conflict(nets, subnet, l.id, false)
	if c ~= "" then
		rt.info.state, rt.info.reason, rt.info.remotes = "error", "subnet_conflict", nil
		self:noteConflict(rt, subnet .. " overlaps " .. c)
		return
	end
	self:peerAnswers(rt, rt.info.peer, now, false)
	local reason = ""
	if now - (rt.peerSeen or -1e9) > PeerFresh then
		local from = rt.since or now
		if (rt.peerSeen or -1e9) > from then from = rt.peerSeen end
		reason = (now - from < PeerGrace) and "no_peer_yet" or "no_peer_wrong_mode"
	end
	if reason == "" and #bad > 0 then reason = "remote_conflict" end
	rt.info.state, rt.info.reason = "up", reason ~= "" and reason or nil
end

-- peerAnswers notes when the board at [peer] answers: a neighbour entry, or a ping in the background at most every
-- PingEvery. [strict]: only a confirmed entry (REACHABLE, PERMANENT) counts, not a STALE or DELAY one.
function Mgr:peerAnswers(rt, peer, now, strict)
	local out = self.sys:query({ "ip", "neigh", "show", peer, "dev", rt.iface })
	if out and (out:find("REACHABLE") or out:find("PERMANENT") or (not strict and (out:find("STALE") or out:find("DELAY")))) then
		rt.peerSeen, rt.answered = now, true
		return
	end
	if now - (rt.pingAt or -1e9) < PingEvery or rt.pinging then return end
	rt.pingAt, rt.pinging = now, true
	local iface, gen = rt.iface, rt.gen
	U.go(function()
		local okp = self:ping(iface, peer, 1)
		if self.links[rt.id] == rt and rt.gen == gen then
			rt.pinging = false
			if okp then rt.peerSeen, rt.answered = self.now(), true end
		end
	end)
end

-- boardSilent watches a board that is the router and holds a lease (segapd's Manager.boardSilent): silent for
-- BoardSilent, the link starts over, at most every BoardRestart doubling up to BoardRestartMax. True when it did.
function Mgr:boardSilent(rt, router, now)
	rt.peerSeen = rt.peerSeen or now -- the lease itself: the board just answered DHCP
	self:peerAnswers(rt, router, now, true)
	if rt.answered and (rt.silentRestarts or 0) > 0 then
		self.logf("usb %s: the board answers again at %s", rt.id, router)
		rt.silentRestarts, rt.silentAt = 0, nil
	end
	local silent = now - rt.peerSeen
	if silent < BoardSilent then return false end
	local wait = math.min(BoardRestart * (2 ^ math.min(rt.silentRestarts or 0, 4)), BoardRestartMax)
	if rt.silentAt and now - rt.silentAt < wait then return false end
	local n = (rt.silentRestarts or 0) + 1
	self.logf("usb %s: the board has not answered at %s for %ds: starting the link over (%d)", rt.id, router, math.floor(silent + 0.5), n)
	local info = rt.info or {}
	self:linkDown(rt, false)
	rt.silentRestarts, rt.silentAt = n, now
	rt.info = { id = info.id, mode = info.mode, iface = info.iface, state = "starting" }
	return true
end

function Mgr:slot(id)
	if self.slots[id] then return self.slots[id] end
	local used = {}
	for _, k in pairs(self.slots) do used[k] = true end
	for k = 0, MaxSlots - 1 do
		if not used[k] then
			self.slots[id] = k
			return k
		end
	end
	return -1
end

function Mgr:rc32Pass(l, rt, nets, now)
	rt.info = { id = l.id, mode = l.mode, iface = rt.iface }
	local k = self:slot(l.id)
	if k < 0 then
		rt.info.state = "error"
		return
	end
	rt.info.table = R.UsbTableFirst + k
	if not self:dhcpAlive(rt, now) then
		if self:udhcpcPath() == "" then
			rt.info.state, rt.info.reason = "error", "no_dhcp_client"
			return
		end
		self:startDhcp(rt, now)
	end
	local ls = rt.lease
	if ls then
		rt.noLease = nil
		local ok, bad = self:remotes(nets, l, ls.net, true)
		rt.skipped = bad
		rt.info.ip, rt.info.prefix, rt.info.peer, rt.info.subnet, rt.info.remotes = ls.ip, ls.prefix, ls.router, ls.net, ok
		local c = self:conflict(nets, ls.net, l.id, true)
		if c ~= "" then
			rt.info.state, rt.info.reason, rt.info.remotes = "error", "subnet_conflict", nil
			self:noteConflict(rt, ls.net .. " overlaps " .. c)
			return
		end
		rt.hadLease = true
		if self:boardSilent(rt, ls.router, now) then return end
		if l.internetSource then rt.info.inet = self:health(rt, now) end
		rt.info.state = "up"
		if #bad > 0 then rt.info.reason = "remote_conflict" end
		return
	end
	rt.probeRes, rt.inetOK, rt.inetFail = nil, false, 0
	rt.noLease = rt.noLease or now
	if now - rt.noLease >= LeaseGrace then
		rt.info.state, rt.info.reason = "noaddr", "no_lease_wrong_mode"
	elseif rt.hadLease then
		rt.info.state, rt.info.reason = "noaddr", "no_lease"
	else
		rt.info.state = "starting"
	end
end

function Mgr:health(rt, now)
	if rt.probeRes ~= nil then
		local was = rt.inetOK
		if rt.probeRes then
			rt.inetOK, rt.inetFail = true, 0
		else
			rt.inetFail = (rt.inetFail or 0) + 1
			if rt.inetFail >= 2 then rt.inetOK = false end
		end
		rt.probeRes = nil
		if was ~= rt.inetOK then
			self.logf("usb %s: the board %s", rt.id, rt.inetOK and "has internet" or "has no internet")
		end
	end
	if now - (rt.probeAt or -1e9) >= PingEvery and not rt.probing then
		rt.probeAt, rt.probing = now, true
		local iface, gen = rt.iface, rt.gen
		U.go(function()
			local ok = self:ping(iface, "1.1.1.1", 2) or self:ping(iface, "8.8.8.8", 2)
			if self.links[rt.id] == rt and rt.gen == gen then
				rt.probing = false
				rt.probeRes = ok
			end
		end)
	end
	return rt.inetOK == true
end

function Mgr:pidFile(id) return self.paths.runDir .. "/udhcpc." .. id .. ".pid" end

local function cmdline(sys, pid)
	local d = sys:readFile("/proc/" .. pid .. "/cmdline")
	if not d then return nil end
	local args = {}
	for a in (d .. "\0"):gmatch("([^%z]*)%z") do args[#args + 1] = a end
	return args
end

local function isUdhcpc(sys, pid)
	local args = cmdline(sys, pid)
	return args ~= nil and U.ends(args[1] or "", "udhcpc")
end

function Mgr:dhcpAlive(rt, now)
	if rt.dhcpAt and now - rt.dhcpAt < DhcpStartup then return true end
	local pid = rt.dhcpPid or 0
	local p = tonumber(readTrim(self.sys, self:pidFile(rt.id)))
	if p then pid = p end
	if pid <= 0 then return false end
	local args = cmdline(self.sys, pid)
	return args ~= nil and U.ends(args[1] or "", "udhcpc") and U.contains(args, rt.iface)
end

function Mgr:startDhcp(rt, now)
	local argv = { self:udhcpcPath(), "-i", rt.iface, "-s", self.paths.dhcpScript, "-p", self:pidFile(rt.id), "-b", "-t", "5",
		"-T", "3", "-A", "10", "-x", "hostname:segap" }
	if rt.dhcpAt then self:killDhcp(rt) end
	local pid, err = self.sys:spawn(argv)
	if not pid then
		self.logf("usb %s: %s", rt.id, err)
		return
	end
	rt.dhcpPid, rt.dhcpAt = pid, now
end

function Mgr:killDhcp(rt)
	local pids = {}
	if (rt.dhcpPid or 0) > 0 then pids[rt.dhcpPid] = true end
	local p = tonumber(readTrim(self.sys, self:pidFile(rt.id)))
	if p and p > 0 then pids[p] = true end
	for pid in pairs(pids) do
		if isUdhcpc(self.sys, pid) then self.sys:exec({ "kill", tostring(pid) }) end
	end
	self.sys:remove(self:pidFile(rt.id))
	rt.dhcpPid, rt.dhcpAt = 0, nil
end

function Mgr:logState(rt)
	local i = rt.info or {}
	local s = (i.state or "") .. ((i.reason or "") ~= "" and (" (" .. i.reason .. ")") or "") ..
		((i.iface or "") ~= "" and (" on " .. i.iface) or "")
	if U.has(rt.logged or "", "conflict ") and i.reason == "subnet_conflict" then return end
	if s ~= rt.logged then
		self.logf("usb %s: %s", rt.id, s)
		rt.logged = s
	end
end

function Mgr:buildFacts()
	local f = { netdevs = netdevs(self.scanRes), links = {} }
	for _, l in ipairs(self.cfg.usbLinks) do
		local rt = self.links[l.id]
		if rt and l.enabled and rt.info then f.links[#f.links + 1] = rt.info end
	end
	self.factsV = f
end

-- dhcp takes a DHCP client's event (udhcpc's environment); true when the lease changed.
function Mgr:dhcp(ev)
	if not self.active or type(ev) ~= "table" or (ev.interface or "") == "" then return false end
	local rt
	for _, x in pairs(self.links) do
		if x.iface == ev.interface and x.mode == C.RC32 then rt = x end
	end
	if not rt then return false end
	if readTrim(self.sys, "/sys/class/net/" .. rt.iface .. "/ifindex") ~= tostring(rt.ifindex) then return false end
	local e = ev.event
	if e == "bound" or e == "renew" then
		local ip = U.trim(ev.ip or "")
		local router = U.fields((ev.router or "") .. " ")[1]
		if not B.canonicalIPv4(ip) or not router or not B.canonicalIPv4(router) then
			self.logf("usb %s: a lease with a bad address was ignored", rt.id)
			return false
		end
		local p = tonumber(U.trim(ev.mask or "")) or B.maskPrefix(U.trim(ev.subnet or "")) or 0
		p = math.tointeger(p) or 0
		if p < 16 or p > 30 then
			self.logf("usb %s: lease %s/%d ignored (the prefix must be /16../30)", rt.id, ip, p)
			return false
		end
		local v = C.parseIPv4(ip)
		local n = { ip = ip, prefix = p, net = ("%s/%d"):format(C.fmtIPv4(C.network(v, p)), p), router = router, dns = {} }
		for _, d in ipairs(U.fields(ev.dns or "")) do
			if B.canonicalIPv4(d) then n.dns[#n.dns + 1] = d end
		end
		local old = rt.lease
		rt.lease = n
		if old and old.ip == n.ip and old.prefix == n.prefix and old.router == n.router then return false end
		self.logf("usb %s: lease %s/%d from %s", rt.id, ip, p, n.router)
		return true
	elseif e == "deconfig" or e == "leasefail" or e == "nak" then
		if not rt.lease then return false end
		self.logf("usb %s: lease lost (%s)", rt.id, e)
		rt.lease = nil
		return true
	end
	return false
end

-- ---------------------------------------------------------------- the links' routing (item by item)

local function items(n)
	local a, r, u = {}, {}, {}
	for _, x in ipairs(n and n.addrs or {}) do a[x.dev .. " " .. x.addr] = x end
	for _, x in ipairs(n and n.routes or {}) do r[table.concat(R.usbRouteArgs(x), " ")] = x end
	for _, x in ipairs(n and n.rules or {}) do u[table.concat(R.usbRuleArgs(x), " ")] = x end
	return a, r, u
end

local function gone(err)
	if not err then return true end
	for _, x in ipairs({ "Cannot assign", "Cannot find device", "No such process", "No such file", "No such device", "not found" }) do
		if err:find(x, 1, true) then return true end
	end
	return false
end

function Mgr:applyNet(nextNet)
	local pa, pr, pu = items(self.applied)
	local na, nr, nu = items(nextNet)
	local now = { addrs = {}, routes = {}, rules = {} }
	local sys = self.sys
	local fresh = self.fresh or {} -- new interfaces: the kernel has none of their addresses and routes
	self.fresh = nil
	for _, key in ipairs(U.keys(pu)) do
		if not nu[key] then
			local err = sys:exec(U.append({ "ip", "rule", "del" }, R.usbRuleArgs(pu[key])))
			if not gone(err) then
				self.logf("usb: %s", err)
				now.rules[#now.rules + 1] = pu[key]
			end
		end
	end
	local rkeys = U.keys(pr)
	table.sort(rkeys, function(x, y)
		local dx, dy = pr[x].dst == "default", pr[y].dst == "default"
		if dx ~= dy then return dx end
		return x < y
	end)
	for _, key in ipairs(rkeys) do
		if not nr[key] then
			local err = sys:exec(U.append({ "ip", "route", "del" }, R.usbRouteArgs(pr[key])))
			if not gone(err) then
				self.logf("usb: %s", err)
				now.routes[#now.routes + 1] = pr[key]
			end
		end
	end
	for _, key in ipairs(U.keys(pa)) do
		if not na[key] then
			local a = pa[key]
			local err = sys:exec({ "ip", "addr", "del", a.addr, "dev", a.dev })
			if not gone(err) then
				self.logf("usb: %s", err)
				now.addrs[#now.addrs + 1] = a
			end
		end
	end
	for _, a in ipairs(nextNet.addrs) do
		local ok = true
		if fresh[a.dev] or not pa[a.dev .. " " .. a.addr] then
			local err = sys:exec({ "ip", "addr", "replace", a.addr, "dev", a.dev })
			if err then
				self.logf("usb: %s", err)
				ok = false
			end
		end
		if ok then now.addrs[#now.addrs + 1] = a end
	end
	for _, r in ipairs(nextNet.routes) do
		local ok = true
		if fresh[r.dev] or not pr[table.concat(R.usbRouteArgs(r), " ")] then
			local err = sys:exec(U.append({ "ip", "route", "replace" }, R.usbRouteArgs(r)))
			if err then
				self.logf("usb: %s", err)
				ok = false
				-- the link's address may be gone although the saved state has it (the board came back while segapd was
				-- not running): the next pass sets it again
				for i = #now.addrs, 1, -1 do
					if now.addrs[i].dev == r.dev then table.remove(now.addrs, i) end
				end
			end
		end
		if ok then now.routes[#now.routes + 1] = r end
	end
	for _, r in ipairs(nextNet.rules) do
		local ok = true
		if not pu[table.concat(R.usbRuleArgs(r), " ")] then
			local err = sys:exec(U.append({ "ip", "rule", "add" }, R.usbRuleArgs(r)))
			if err and not err:find("File exists", 1, true) then
				self.logf("usb: %s", err)
				ok = false
			end
		end
		if ok then now.rules[#now.rules + 1] = r end
	end
	self.applied = now
end

-- ---------------------------------------------------------------- state file, stop, cleanup

function Mgr:saveState()
	local st = json.obj()
	local a = self.applied
	if a and #a.addrs + #a.routes + #a.rules > 0 then
		local addrs = json.arr()
		for i, x in ipairs(a.addrs) do addrs[i] = json.obj({ { "dev", x.dev }, { "addr", x.addr } }) end
		json.set(st, "applied", json.obj({ { "addrs", addrs } }))
	end
	local sysctls = json.arr()
	local keys = U.keys(self.orig)
	for _, k in ipairs(keys) do
		local o = self.orig[k]
		sysctls[#sysctls + 1] = json.obj({ { "iface", o.iface }, { "ifindex", o.ifindex }, { "rpFilter", (o.rpFilter or "") ~= "" and o.rpFilter or nil },
			{ "disableIpv6", (o.disableIpv6 or "") ~= "" and o.disableIpv6 or nil } })
	end
	if #sysctls > 0 then json.set(st, "sysctls", sysctls) end
	local data = json.encode(st)
	if data == self.savedState then return end
	if not st.applied and not st.sysctls then
		self.sys:remove(self.paths.stateFile)
	else
		local ok, err = self.sys:writeFile(self.paths.stateFile, data)
		if not ok then
			self.logf("usb: can't save state: %s", err)
			return
		end
	end
	self.savedState = data
end

function Mgr:stop() return self:stopLocked(true) end

function Mgr:stopLocked(restoreTethering)
	for _, rt in pairs(self.links) do self:linkDown(rt, false) end
	self:applyNet({ addrs = {}, routes = {}, rules = {} })
	self:saveState()
	local err = M.cleanup(self.sys, self.paths, restoreTethering, self.logf)
	self.active, self.applied, self.savedState = false, nil, ""
	self:reset()
	self.logf("usb: links stopped")
	return err
end

-- cleanup removes what the USB part may have set up, from what the router holds.
function M.cleanup(sys, p, restoreTethering, logf)
	logf = logf or function() end
	local errs = {}
	local function fail(err)
		if err and not gone(err) then errs[#errs + 1] = err end
	end
	for _, f in ipairs(sys:listDir(p.runDir)) do
		if U.has(f, "udhcpc.") and U.ends(f, ".pid") then
			local path = p.runDir .. "/" .. f
			local pid = tonumber(readTrim(sys, path))
			if pid and isUdhcpc(sys, pid) then fail(sys:exec({ "kill", tostring(pid) })) end
			sys:remove(path)
		end
	end
	local st = json.decode(sys:readFile(p.stateFile) or "") or {}
	if type(st.applied) == "table" then
		for _, a in ipairs(st.applied.addrs or {}) do fail(sys:exec({ "ip", "addr", "del", a.addr, "dev", a.dev })) end
	end
	for _, o in ipairs(type(st.sysctls) == "table" and st.sysctls or {}) do
		if readTrim(sys, "/sys/class/net/" .. o.iface .. "/ifindex") == tostring(o.ifindex) then
			if (o.rpFilter or "") ~= "" then
				local ok, err = sys:writeFile("/proc/sys/net/ipv4/conf/" .. o.iface .. "/rp_filter", o.rpFilter)
				if not ok then fail(err) end
			end
			if (o.disableIpv6 or "") ~= "" then
				local ok, err = sys:writeFile("/proc/sys/net/ipv6/conf/" .. o.iface .. "/disable_ipv6", o.disableIpv6)
				if not ok then fail(err) end
			end
		end
	end
	local out = sys:query({ "ip", "-4", "rule", "show" })
	for _, r in ipairs(out and collect.parseIPRules(out) or {}) do
		if r.pref >= R.UsbPrefFirst and r.pref <= R.UsbPrefLast then
			local argv = { "ip", "rule", "del", "pref", tostring(r.pref) }
			local f = U.fields(r.text)
			for i = 1, #f - 1 do
				if (f[i] == "from" and f[i + 1] ~= "all") or f[i] == "oif" or f[i] == "lookup" then U.append(argv, { f[i], f[i + 1] }) end
			end
			fail(sys:exec(argv))
		end
	end
	out = sys:query({ "ip", "-4", "route", "show", "table", "all" })
	if out then
		local seen, proto = {}, false
		for _, line in ipairs(U.split(out, "\n")) do
			local f = U.fields(line)
			for i = 1, #f - 1 do
				local t = f[i] == "table" and tonumber(f[i + 1])
				if t and t >= R.UsbTableFirst and t <= R.UsbTableLast then seen[t] = true end
				if f[i] == "proto" and f[i + 1] == R.UsbRouteProto then proto = true end
			end
		end
		for t = R.UsbTableFirst, R.UsbTableLast do
			if seen[t] then fail(sys:exec({ "ip", "route", "flush", "table", tostring(t) })) end
		end
		if proto then fail(sys:exec({ "ip", "-4", "route", "flush", "table", "main", "proto", R.UsbRouteProto })) end
	end
	sys:remove(p.stateFile)
	if restoreTethering then fail(restoreTether(sys, p)) end
	if #errs > 0 then
		logf("usb cleanup: %s", table.concat(errs, "; "))
		return "usb cleanup: " .. table.concat(errs, "; ")
	end
end

-- ---------------------------------------------------------------- polling the boards' API

local function pollable(rt)
	local i = rt and rt.info
	return i ~= nil and R.linkUp(i) and (i.peer or "") ~= "" and B.canonicalIPv4(i.peer) and not U.has(i.reason or "", "no_peer")
end

function Mgr:poll(now)
	local want = {}
	for _, l in ipairs(self.cfg.usbLinks) do
		local rt = self.links[l.id]
		if l.enabled and pollable(rt) then
			want[l.id] = true
			local bs = self.boards[l.id]
			if not bs or bs.peer ~= rt.info.peer then
				bs = { peer = rt.info.peer }
				self.boards[l.id] = bs
			end
			if not bs.inFlight then
				local fast = now < self.watchUntil
				local every = fast and statusFast or statusEvery
				local wantStatus = not bs.askedStatus or now - bs.askedStatus >= every - pollSlack
				local wantClients = not bs.askedClients or now - bs.askedClients >= clientsEvery - pollSlack
				if wantStatus or wantClients then
					if wantStatus then bs.askedStatus = now end
					if wantClients then bs.askedClients = now end
					bs.inFlight = true
					local api, id, watch = self.api(rt.info.peer, l.serial), l.id, wantClients and fast
					U.go(function()
						local st, stText, errS, cl, clText, errC
						if wantStatus then st, errS, stText = api:get("/api/status") end
						if wantClients then cl, errC, clText = api:get("/api/clients" .. (watch and "?watch=1" or "")) end
						if self.boards[id] ~= bs then return end
						bs.inFlight = false
						local at, wall = self.now(), os.time()
						local function note(err)
							if not err then
								bs.err, bs.wrongPass, bs.lastOK = nil, false, wall
							else
								bs.err, bs.wrongPass = err.message, err.kind == "unauthorized"
							end
						end
						if wantStatus then
							note(errS)
							if st then
								bs.status, bs.statusText, bs.statusAt = st, stText, wall
								bs.summary = B.summarize(B.parseStatus(st))
							end
						end
						if wantClients then
							note(errC)
							if cl then
								local c = B.parseClients(cl)
								if c then bs.clients, bs.clientsText, bs.clientsAt = c, clText, wall end
							end
						end
						bs.at = at
					end)
				end
			end
		end
	end
	for id in pairs(self.boards) do
		if not want[id] then self.boards[id] = nil end
	end
end

function Mgr:watch(on, seconds)
	local now = self.now()
	if not on then
		self.watchUntil = 0
		return
	end
	seconds = math.tointeger(seconds) or 0
	if seconds <= 0 then seconds = 60 end
	if seconds > 600 then seconds = 600 end
	if now >= self.watchUntil then
		for _, bs in pairs(self.boards) do bs.askedStatus, bs.askedClients = nil, nil end
	end
	if now + seconds > self.watchUntil then self.watchUntil = now + seconds end
end

function Mgr:refreshNow(id)
	local bs = self.boards[id]
	if bs then bs.askedStatus, bs.askedClients = nil, nil end
end

-- boardAPI is the API of link id's board, while it can be reached.
function Mgr:boardAPI(id)
	local l = self.cfg and self.cfg:usbLink(id)
	if not l then return nil, ("there is no USB link %q"):format(id or "") end
	local rt = self.links[id]
	if not self.active then return nil, ("SegAP is stopped: the board of %s isn't set up"):format(l:label()) end
	if not rt or not rt.info or not R.linkUp(rt.info) or not B.canonicalIPv4(rt.info.peer or "") then
		local state = "not set up"
		if rt and rt.info and (rt.info.state or "") ~= "" then
			state = rt.info.state .. ((rt.info.reason or "") ~= "" and (" (" .. rt.info.reason .. ")") or "")
		end
		return nil, ("the board of %s can't be reached now: its link is %s"):format(l:label(), state)
	end
	if U.has(rt.info.reason or "", "no_peer") then
		return nil, ("the board of %s doesn't answer on the link (%s)"):format(l:label(), rt.info.reason)
	end
	return self.api(rt.info.peer, l.serial)
end

-- ---------------------------------------------------------------- console operations (one per board at a time)

function Mgr:withConsole(serial, f)
	local lk = self.consoles[serial]
	if not lk then
		lk = U.mutex()
		self.consoles[serial] = lk
	end
	return lk.with(function()
		local function talk(line, wantJSON)
			local b = boardOf(self.scanRes, serial)
			if not b or (b.tty or "") == "" then return nil, "SegAP can't find the board's USB console - is it plugged in?" end
			local out, err = self.talk(b.tty, line, B.ConsoleWait, wantJSON and B.doneJSON or B.doneResult)
			if not out then return nil, "the board's USB console: " .. tostring(err) end
			return B.parseReply(out)
		end
		return f(talk)
	end)
end

local function readStatus(talk)
	local r, err = talk("status", true)
	if not r then return nil, err end
	local st = B.parseStatus(r.json)
	if not st then return nil, "the board on USB didn't answer like a HaLowRouter board" end
	return st, r
end

local function confirmed(r)
	if B.replyOK(r) then return nil end
	local errs = 0
	for l in (r.raw .. "\n"):gmatch("([^\n]*)\n") do
		l = U.trim(l)
		if l == "ERR" or U.has(l, "ERR ") then errs = errs + 1 end
	end
	local msg, isErr = B.replyErr(r)
	if isErr and (errs >= 2 or not U.has(msg, "unknown command")) then
		return "the board refused: " .. (msg ~= "" and msg or "no reason given")
	end
	return "the board didn't confirm the change (no answer on its USB console)"
end

function Mgr:set(talk, line)
	local r, err = talk(line, false)
	if not r then return err end
	return confirmed(r)
end

function Mgr:talkSet(serial, line)
	return self:withConsole(serial, function(talk) return self:set(talk, line) end)
end

function Mgr:pushMode(l, known, talk)
	local st = known
	if not st then
		local err
		st, err = readStatus(talk)
		if not st then return err end
	end
	if B.paused(st) then return "the board is in flashing/safe mode - unplug it and plug it in again, then try again" end
	local sendWanAdmin = false
	if l:isPhone() then
		if not B.supportsUplink(st) then return "this board's firmware has no USB uplink mode - update it first" end
		local r, err = talk("config", true)
		if not r then return err end
		local usbCfg = type(r.json) == "table" and r.json.usb
		sendWanAdmin = not (type(usbCfg) == "table" and usbCfg.wan_admin ~= nil)
	end
	return self:set(talk, B.modeCommand(l.mode, l.peerIp, l:netmask(), l.gateway, l.dns1, l.dns2, sendWanAdmin))
end

function Mgr:startOp(key, msg, fn)
	local o = self.ops[key]
	if o and o.busy then
		return ("wait until the board has finished: %s"):format((o.message:match("^(.-)%.%.%.") or o.message):gsub("%.$", ""):lower())
	end
	o = { message = msg, busy = true, at = self.now() }
	self.ops[key] = o
	self.logf("usb %s: %s", key, msg)
	U.go(function()
		local ok, err = pcall(fn)
		if not ok then err = tostring(err) elseif err == true then err = nil end
		if self.ops[key] ~= o then return end
		if err then
			o.busy, o.err, o.at = false, err, self.now()
			self.logf("usb %s: %s", key, err)
			return
		end
		o.confirmed = self.now()
	end)
end

function Mgr:trackOps(now)
	for key, o in pairs(self.ops) do
		if not o.busy then
			if now - o.at > 600 then self.ops[key] = nil end
		elseif o.confirmed then
			local down, ready
			if self.cfg and self.cfg:usbLink(key) then
				local rt = self.links[key]
				down = not rt or not R.linkUp(rt.info)
				ready = pollable(rt)
			else
				local b = boardOf(self.scanRes, key)
				ready = b ~= nil and networking(b)
				down = not ready
			end
			if down then o.seenDown = true end
			if now - o.confirmed > 60 or (ready and (o.seenDown or now - o.confirmed > 20)) then self.ops[key] = nil end
		end
	end
end

function Mgr:direction(target)
	local msg = target:isPhone() and "Switching the board to uplink mode... (about 15 s)" or "Switching the board to LAN mode... (about 15 s)"
	return self:startOp(target.id, msg, function()
		local err = self:withConsole(target.serial, function(talk) return self:pushMode(target, nil, talk) end)
		if err then return err end
		if self.onLinkMode then return self.onLinkMode(target.id, target.mode) end
	end)
end

function Mgr:setUp(l)
	local msg = l:isPhone() and "Setting up the board... (about 15 s)" or "Switching the board to LAN mode... (about 15 s)"
	return self:startOp(l.id, msg, function()
		return self:withConsole(l.serial, function(talk) return self:pushMode(l, nil, talk) end)
	end)
end

function Mgr:enableNetworking(serial, existing, suggested)
	local key = existing and existing.id or serial
	return self:startOp(key, "Turning on the board's USB networking... (about 15 s)", function()
		local link
		local err = self:withConsole(serial, function(talk)
			local st, serr = readStatus(talk)
			if not st then return serr end
			link = existing
			if not link then
				link = suggested:clone()
				if U.trim(st.hostname) ~= "" and (link.name == "" or link.name == link.id) then link.name = st.hostname end
			end
			return self:pushMode(link, st, talk)
		end)
		if err or existing then return err end
		self.pending[serial] = { link = link, at = self.now() }
	end)
end

function Mgr:pendingReady(now)
	local out = {}
	for serial, p in pairs(self.pending) do
		if now - p.at > PendingGrace then
			self.pending[serial] = nil
		else
			local b = boardOf(self.scanRes, serial)
			if b and networking(b) then
				self.pending[serial] = nil
				out[#out + 1] = p.link
			end
		end
	end
	return out
end

function Mgr:resetPassword(serial, key, pass)
	local p = B.adminPassProblem(pass)
	if p ~= "" then return p end
	return self:startOp(key, "Setting the board's password... (it restarts, about 15 s)", function()
		local err = self:talkSet(serial, B.passwordCommand(pass))
		if err then return err end
		self.logins:set(serial, self.logins:get(serial).user, pass)
	end)
end

function Mgr:moveSubnet(l, k)
	return self:startOp(l.id, ("Moving the board to 192.168.%d.0/24... (about 15 s)"):format(k), function()
		return self:talkSet(l.serial, B.moveSubnetCommand(k))
	end)
end

function Mgr:freeOctet(id)
	if not self.cfg then return nil, "SegAP is not running" end
	local taken = {}
	local function add(cidr)
		local ip, p = C.parseCIDR(cidr)
		if ip then taken[#taken + 1] = { ip = ip, prefix = p } end
	end
	for _, g in ipairs(self.cfg.groups) do add(g:cidr()) end
	for _, l in ipairs(self.cfg.usbLinks) do
		add(l:cidr())
		for _, r in ipairs(l.remoteSubnets) do add(r) end
	end
	for _, rt in pairs(self.links) do
		if rt.info and (rt.info.ip or "") ~= "" and (rt.info.prefix or 0) > 0 then add(rt.info.ip .. "/" .. rt.info.prefix) end
	end
	U.append(taken, self:liveNets())
	for k = 170, 249 do
		if k ~= 178 then
			local base = C.parseIPv4("192.168." .. k .. ".0")
			local free = true
			for _, t in ipairs(taken) do
				if C.overlaps(base, 24, t.ip, t.prefix) then free = false break end
			end
			if free then return k end
		end
	end
	return nil, "no free subnet in 192.168.170-249.x"
end

function Mgr:probeBoards()
	local present = {}
	for _, b in ipairs(self.scanRes.boards) do
		present[b.serial] = true
		if not ((self.cfg:usbLinkBySerial(b.serial) and networking(b)) or (b.tty or "") == "") then
			local p = self.probes[b.serial]
			if p and p.product ~= b.product then p = nil end
			if not p then
				p = { product = b.product, tries = 0 }
				self.probes[b.serial] = p
			end
			local o = self.ops[b.serial]
			if not p.inFlight and not p.status and p.tries < 2 and not (o and o.busy) then
				p.inFlight, p.tries = true, p.tries + 1
				local serial = b.serial
				U.go(function()
					local st, r
					local err = self:withConsole(serial, function(talk)
						local e
						st, e = readStatus(talk)
						if not st then return e end
						r = e
					end)
					if self.probes[serial] ~= p then return end
					p.inFlight = false
					if st then p.status, p.raw, p.err = st, r.json, nil else p.err = err end
				end)
			end
		end
	end
	for serial in pairs(self.probes) do
		if not present[serial] then self.probes[serial] = nil end
	end
end

function Mgr:consoleLine(serial, line)
	local s = C.normalizeSerial(serial)
	if s == "" then return nil, ("'%s' is not a board serial number"):format(serial or "") end
	if type(line) ~= "string" or line:find("[\r\n]") or U.trim(line) == "" then return nil, "one line, not empty" end
	if #self.scanRes.boards == 0 then self.scanRes = M.scan(self.sys) end
	local res, rerr
	local err = self:withConsole(s, function(talk)
		local want = U.has(line, "status") or line == "config" or U.has(line, "clients") or U.has(line, "config get")
		local r, e = talk(line, want)
		if not r then return e end
		res = json.obj({ { "result", r.result }, { "json", r.json }, { "raw", r.raw } })
	end)
	if err then return nil, err end
	return res
end

-- ---------------------------------------------------------------- Manage board (the API with the stored login)

function Mgr:plugged(serial) return boardOf(self.scanRes, serial) ~= nil end

function Mgr:boardGet(id, what)
	local paths = { status = "/api/status", config = "/api/config", fwup = "/api/fwup", clients = "/api/clients" }
	local p = paths[what or ""]
	if not p then return nil, "what must be status, config, fwup or clients" end
	local api, err = self:boardAPI(id)
	if not api then return nil, err end
	local data, aerr = api:get(p)
	if not data then return nil, aerr.message end
	local l = self.logins:get(api.serial)
	return json.obj({ { "data", data }, { "user", l.user }, { "pendingPassword", (l.pendingPass or "") ~= "" } })
end

function Mgr:boardSet(id, changes)
	local body, adminPass, cerr = B.checkChanges(changes)
	if not body then return nil, cerr end
	local api, err = self:boardAPI(id)
	if not api then return nil, err end
	if adminPass then
		local ok, perr = self.logins:setPending(api.serial, adminPass)
		if not ok then return nil, perr end
	end
	local out, aerr = api:post("/api/config", body)
	if not out then
		if adminPass then self.logins:clearPending(api.serial) end
		return nil, aerr.message
	end
	local keys = {}
	for sec, kv in pairs(json.decode(body)) do
		for k in pairs(kv) do keys[#keys + 1] = sec .. "." .. k end
	end
	table.sort(keys)
	self.logf("usb %s: board settings changed (%s)", id, table.concat(keys, ", "))
	self:refreshNow(id)
	return out
end

function Mgr:boardReboot(id)
	local api, err = self:boardAPI(id)
	if not api then return nil, err end
	self.logf("usb %s: restarting the board", id)
	local out, aerr = api:post("/api/reboot")
	if not out then return nil, aerr.message end
	return out
end

function Mgr:boardFw(id, action, version)
	local api, err = self:boardAPI(id)
	if not api then return nil, err end
	local out, aerr
	if action == nil or action == "" or action == "status" then
		out, aerr = api:get("/api/fwup")
	elseif action == "check" then
		out, aerr = api:post("/api/fwup/check")
	elseif action == "install" then
		if type(version) ~= "string" or not version:match("^%d+%.%d+[.%d]*$") or select(2, version:gsub("%.", "")) > 3 then
			return nil, ("'%s' is not a firmware version"):format(tostring(version))
		end
		self.logf("usb %s: installing firmware %s on the board", id, version)
		out, aerr = api:post("/api/fwup/install?version=" .. version)
	else
		return nil, "action must be status, check or install"
	end
	if not out then return nil, aerr.message end
	return out
end

function Mgr:boardLogin(linkID, serial, user, pass, test)
	if U.trim(pass or "") == "" then return nil, "the password is empty" end
	if test then
		local api, err = self:boardAPI(linkID)
		if not api then return nil, err end
		local tmp = B.logins(self.sys, nil)
		tmp:set(api.serial, user, pass)
		local probe = B.api(api.host, api.serial, tmp)
		local _, perr = probe:get("/api/status")
		if perr then return nil, perr.message end
	end
	local ok, werr = self.logins:set(serial, user, pass)
	if not ok then return nil, werr end
	self:refreshNow(linkID)
	return true
end

-- ---------------------------------------------------------------- status (usb_status, status.usb)

local function ne(v) if v ~= nil and v ~= "" then return v end end

function Mgr:status(cfg)
	cfg = cfg or self.cfg
	local st = json.obj({ { "running", self.active == true }, { "links", json.arr() }, { "boards", json.arr() },
		{ "devices", json.arr() } })
	local function opOf(key)
		local o = self.ops[key]
		if not o then return nil, nil end
		if o.busy then return o.message, nil end
		return nil, o.err
	end
	local perLink = {}
	for _, l in ipairs(cfg and cfg.usbLinks or {}) do
		local ls = json.obj({ { "id", l.id }, { "name", l.name }, { "serial", l.serial }, { "mode", l.mode }, { "enabled", l.enabled },
			{ "state", "stopped" } })
		local rt = self.links[l.id]
		if self.active and rt and rt.info then
			local i = rt.info
			ls.state = i.state
			json.set(ls, "reason", ne(i.reason))
			json.set(ls, "iface", ne(i.iface))
			json.set(ls, "ip", ne(i.ip))
			json.set(ls, "prefix", (i.prefix or 0) ~= 0 and i.prefix or nil)
			json.set(ls, "peer", ne(i.peer))
			json.set(ls, "subnet", ne(i.subnet))
			json.set(ls, "remotes", i.remotes and #i.remotes > 0 and json.arr(U.copy(i.remotes)) or nil)
			json.set(ls, "skippedRemotes", rt.skipped and #rt.skipped > 0 and json.arr(U.copy(rt.skipped)) or nil)
		end
		local inet = null
		if self.active and rt and rt.info and l.mode == C.RC32 and l.internetSource and l.enabled then inet = rt.info.inet == true end
		json.set(ls, "inet", inet)
		if self.active and rt and rt.info then json.set(ls, "table", (rt.info.table or 0) ~= 0 and rt.info.table or nil) end
		local b = boardOf(self.scanRes, l.serial)
		if b then json.set(ls, "fw", ne(b.fw)) end
		local bs = self.boards[l.id]
		if bs then
			local v = json.obj({ { "summary", bs.summary }, { "status", bs.status } })
			if bs.clients then
				json.set(v, "units", #bs.clients.units > 0 and json.arr(bs.clients.units) or nil)
				perLink[#perLink + 1] = { id = l.id, clients = bs.clients }
			end
			json.set(v, "devices", bs.clients and #bs.clients.devices or 0)
			json.set(v, "error", bs.err)
			json.set(v, "wrongPassword", bs.wrongPass or nil)
			json.set(v, "statusAt", bs.statusAt)
			json.set(v, "clientsAt", bs.clientsAt)
			json.set(v, "lastOk", bs.lastOK)
			json.set(ls, "board", v)
		end
		local op, opErr = opOf(l.id)
		json.set(ls, "op", op)
		json.set(ls, "opError", opErr)
		st.links[#st.links + 1] = ls
	end
	local hostMACs = {}
	for _, b in ipairs(self.scanRes.boards) do
		local bi = json.obj({ { "serial", b.serial }, { "product", b.product }, { "fw", ne(b.fw) }, { "iface", ne(b.iface) },
			{ "ifindex", (b.ifindex or 0) ~= 0 and b.ifindex or nil }, { "mac", ne(b.mac) }, { "tty", ne(b.tty) }, { "dev", b.dev },
			{ "networking", networking(b) } })
		local l = cfg and cfg:usbLinkBySerial(b.serial)
		if l then json.set(bi, "linkId", l.id) end
		local p = self.probes[b.serial]
		if p then
			json.set(bi, "probe", json.obj({ { "summary", B.summarize(p.status) }, { "status", p.raw }, { "error", p.err },
				{ "busy", p.inFlight or nil } }))
		end
		local op, opErr = opOf(b.serial)
		json.set(bi, "op", op)
		json.set(bi, "opError", opErr)
		if (b.mac or "") ~= "" then hostMACs[#hostMACs + 1] = b.mac end
		st.boards[#st.boards + 1] = bi
	end
	st.devices = B.mergeDevices(perLink, hostMACs)
	if self.lastTether then
		local t = self.lastTether
		json.set(st, "tethering", json.obj({ { "ifname", t.ifname }, { "disabled", t.disabled == true }, { "bySegap", t.marker == true } }))
	end
	json.set(st, "watching", self.now() < self.watchUntil)
	return st
end

-- ---------------------------------------------------------------- what the management agent reads

function Mgr:linkTelemetry(cfg)
	cfg = cfg or self.cfg
	local out = {}
	for _, l in ipairs(cfg and cfg.usbLinks or {}) do
		local t = { id = l.id, serial = l.serial, name = l.name, mode = l.mode, enabled = l.enabled }
		local rt = self.links[l.id]
		if not l.enabled then
			t.error = "switched off"
		elseif not self.active then
			t.error = "SegAP is stopped"
		elseif not rt or not rt.info then
			t.error = "not running"
		else
			t.iface, t.peer, t.ownIP = rt.info.iface, rt.info.peer, rt.info.ip
			t.up = R.linkUp(rt.info) and (rt.info.peer or "") ~= ""
			if not t.up then t.error = (rt.info.reason or "") ~= "" and rt.info.reason or rt.info.state end
		end
		local bs = self.boards[l.id]
		if bs then
			if bs.err then t.error = bs.err end
			if bs.status then t.status, t.statusAt = bs.status, (bs.statusAt or 0) * 1000 end
			if bs.clientsText then t.clients, t.clientsAt = json.decode(bs.clientsText), (bs.clientsAt or 0) * 1000 end
		end
		out[#out + 1] = t
	end
	return out
end

function Mgr:relayBoards()
	local out = {}
	if not self.cfg or not self.active then return out end
	for _, l in ipairs(self.cfg.usbLinks) do
		if l.enabled then
			-- remotes: only what is routed behind the board now (node.http's targets), not the settings' list
			local b = { linkId = l.id, serial = l.serial, remotes = {}, listed = {} }
			local rt = self.links[l.id]
			if rt and rt.info then
				b.peer, b.ownIP, b.subnet = rt.info.peer or "", rt.info.ip or "", rt.info.subnet or ""
				b.up = R.linkUp(rt.info) and B.canonicalIPv4(rt.info.peer or "")
				if rt.info.remotes and #rt.info.remotes > 0 then b.remotes = U.copy(rt.info.remotes) end
			end
			if (b.subnet or "") == "" and l:isPhone() then b.subnet = l:cidr() end
			local bs = self.boards[l.id]
			if bs and bs.clients then
				local seen = {}
				for _, u in ipairs(bs.clients.units) do
					if u.ip and not seen[u.ip] then
						seen[u.ip] = true
						b.listed[#b.listed + 1] = u.ip
					end
				end
				for _, d in ipairs(bs.clients.devices) do
					if d.ip ~= "" and not seen[d.ip] then
						seen[d.ip] = true
						b.listed[#b.listed + 1] = d.ip
					end
				end
			end
			out[#out + 1] = b
		end
	end
	return out
end

function Mgr:boardSerials()
	local out = {}
	for _, b in ipairs(self.scanRes.boards) do out[#out + 1] = b.serial end
	table.sort(out)
	return out
end

-- offlineStatus is the status without the daemon: the boards on USB, every link stopped.
function M.offlineStatus(sys, cfg)
	local m = M.new(sys, M.defaultPaths())
	m.scanRes = M.scan(sys)
	return m:status(cfg)
end

return M
