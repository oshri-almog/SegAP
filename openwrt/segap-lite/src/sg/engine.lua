-- The engine puts a plan on the router: it compares the plan with what is applied and changes only what differs,
-- in the Go edition's order (the same commands: the golden commands.sh). Hard rules: no netifd interfaces and no
-- netifd reload; `wifi reload <radio>` only for radios whose SegAP part changed; `fw4 reload` only when SegAP's
-- firewall sections changed; only segap_* sections, ip rules and tables SegAP owns. Stop works from what the router
-- holds (after a crash, a reboot, without the daemon).
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local R = require "sg.render"
local uci = require "sg.uci"
local collect = require "sg.collect"
local portfilter = require "sg.portfilter"

local M = {}

function M.defaultPaths()
	return {
		configFile = "/etc/segap/config.json", prevConfigFile = "/etc/segap/config.prev.json",
		stoppedMarker = "/etc/segap/stopped", pendingFile = "/etc/segap/pending.json",
		radioOrigFile = "/etc/segap/radio-orig.json", radioOrderFile = "/etc/segap/radio-order.json",
		runDir = "/tmp/segap", stateFile = "/tmp/segap/state.json",
		portsFile = "/tmp/segap/ports.json", dirtyFile = "/tmp/segap/dirty", nftFile = "/tmp/segap/segap.nft",
		uciSaveDir = "/tmp/segap/.uci", socket = "/var/run/segapd.sock", leaseFile = "/tmp/dhcp.leases",
	}
end

local E = {}
E.__index = E

local function emptyPlan()
	return { bands = {}, wireless = {}, radioOpts = {}, firewall = {}, dnsmasqPath = "", dnsmasq = "", nft = "", sets = {},
		bridges = {}, ports = {}, rules = {}, tables = {}, routes = {}, groups = {}, warnings = {} }
end
M.emptyPlan = emptyPlan

-- the plan as kept in the state file (lists stay lists)
local function planJSON(p)
	local function arrs(v)
		if type(v) ~= "table" then return v end
		if v[1] ~= nil or next(v) == nil then
			local out = json.arr()
			for i, x in ipairs(v) do out[i] = arrs(x) end
			return out
		end
		local o = {}
		for k, x in pairs(v) do o[k] = arrs(x) end
		return o
	end
	local o = {}
	for k, v in pairs(p) do o[k] = (k == "radioOrig") and v or arrs(v) end
	return o
end

function M.new(sys, paths, logf)
	local e = setmetatable({ sys = sys, paths = paths, logf = logf or function() end, leaseFile = paths.leaseFile,
		leasesSig = "", quietUntil = 0, ports = {}, now = U.uptime, savedState = "", aclSig = "" }, E)
	local data = sys:readFile(paths.stateFile)
	if data then
		local st = json.decode(data)
		if type(st) == "table" and type(st.plan) == "table" then
			e.applied = st.plan
			e.savedState = data
			if type(st.leaseFile) == "string" and st.leaseFile ~= "" then e.leaseFile = st.leaseFile end
		end
	end
	return e
end

function E:setLeaseFile(f)
	if f and f ~= "" then self.leaseFile = f end
end

function E:saveState()
	local data = json.encode({ plan = planJSON(self.applied), leaseFile = self.leaseFile })
	if data == self.savedState then return end
	local ok, err = self.sys:writeFile(self.paths.stateFile, data)
	if not ok then
		self.logf("can't save state: %s", err)
		return
	end
	self.savedState = data
end

-- run executes argv; an error containing one of ok is not one (already as wanted).
function E:run(ok, argv)
	local err = self.sys:exec(argv)
	if not err then return nil end
	for _, s in ipairs(ok or {}) do
		if err:find(s, 1, true) then return nil end
	end
	return err
end

function E:write(path, value)
	local ok, err, notExist = self.sys:writeFile(path, value)
	if not ok and U.has(path, "/proc/sys/net/ipv6/") and notExist then return nil end
	return not ok and err or nil
end

function E:isDirty()
	if not self.paths.dirtyFile or self.paths.dirtyFile == "" then return false end
	return self.sys:readFile(self.paths.dirtyFile) ~= nil
end

-- apply makes the router run plan n. On error the applied state becomes unknown, so the next apply compares with
-- the router itself.
function E:apply(n)
	local dirty = self:isDirty()
	local rep, err = self:doApply(n, dirty)
	if err then
		self.applied = nil
		self.savedState = ""
		self.sys:remove(self.paths.stateFile)
		if not dirty then self.sys:writeFile(self.paths.dirtyFile, "1\n") end
		return rep, err
	end
	if dirty then self.sys:remove(self.paths.dirtyFile) end
	self.applied = n
	self:saveState()
	return rep
end

local function union(a, b)
	local seen, out = {}, {}
	for _, list in ipairs({ a, b }) do
		for _, x in ipairs(list) do
			if not seen[x] then
				seen[x] = true
				out[#out + 1] = x
			end
		end
	end
	table.sort(out)
	return out
end

function E:doApply(n, dirty)
	local rep = { changed = false, reloadedRadios = {}, warnings = {} }
	local prev = self.applied
	local observed = prev == nil
	if observed then prev = self:observe(n) end
	local sys = self.sys

	-- 0. Routing between interfaces (on by default in OpenWrt and on GL).
	if #n.bridges > 0 then
		local v = sys:readFile("/proc/sys/net/ipv4/ip_forward")
		if v and U.trim(v) == "0" then
			self.logf("net.ipv4.ip_forward was off: turning it on")
			local ok, err = sys:writeFile("/proc/sys/net/ipv4/ip_forward", "1")
			if not ok then return rep, err end
		end
	end

	-- 1. Bridges with their gateway addresses, before anything refers to them.
	local prevBr = {}
	for _, b in ipairs(prev.bridges or {}) do prevBr[b.name] = b end
	local newBridge = {}
	for _, b in ipairs(n.bridges) do
		local pb = prevBr[b.name]
		if not (pb and pb.addr == b.addr) then
			rep.changed = true
			if not pb then newBridge[b.name] = true end
			local err = self:bridgeUp(b, pb and pb.addr or "", pb ~= nil)
			if err then return rep, err end
		end
	end

	-- 2. VLAN ports whose group is gone or changed leave their bridge before the Wi-Fi changes.
	local err = self:detachPorts(prev, n)
	if err then return rep, err end

	-- 3. DHCP: the dnsmasq drop-in, then a restart (dnsmasq reads its conf-dir only at start).
	if (prev.dnsmasqPath or "") ~= n.dnsmasqPath or (prev.dnsmasq or "") ~= n.dnsmasq then
		rep.changed = true
		if (prev.dnsmasqPath or "") ~= "" and prev.dnsmasqPath ~= n.dnsmasqPath then
			local ok, rerr = sys:remove(prev.dnsmasqPath)
			if not ok then return rep, rerr end
		end
		local ok, werr
		if n.dnsmasq == "" then
			ok, werr = sys:remove(n.dnsmasqPath)
		else
			ok, werr = sys:writeFile(n.dnsmasqPath, n.dnsmasq)
		end
		if not ok then return rep, werr end
		err = sys:exec({ "/etc/init.d/dnsmasq", "restart" })
		if err then return rep, err end
		rep.dnsmasqRestarted = true
	end

	-- 4. Firewall: only SegAP's sections, then fw4 reload (no ifup, unlike netifd). The access policy's client sets
	-- get their files first: fw4 reads them at its reload.
	local aclAddrs = self:aclAddresses(n)
	err = self:writeAclFiles(n, aclAddrs)
	if err then return rep, err end
	if R.firewallCanon(prev) ~= R.firewallCanon(n) or (dirty and #n.firewall > 0) then
		rep.changed = true
		local b = {}
		for _, name in ipairs(self:ownSections("firewall")) do b[#b + 1] = "delete firewall." .. name end
		for _, s in ipairs(n.firewall) do U.append(b, R.sectionLines(s)) end
		b[#b + 1] = "commit firewall"
		err = self:uciBatch(table.concat(b, "\n") .. "\n")
		if err then return rep, err end
		err = sys:exec({ "fw4", "reload" })
		if err then return rep, err end
		rep.firewallReloaded = true
	elseif M.aclSig(aclAddrs) ~= self.aclSig then
		-- no reload (which reads the files): the client sets change in place
		err = self:aclLive(n, aclAddrs)
		if err then return rep, err end
	end
	self.aclSig, self.aclAddrs = M.aclSig(aclAddrs), aclAddrs
	self:removeStaleAclFiles(n)

	-- 5. SegAP's own nft table. fw4 reload leaves other tables alone.
	if observed or (prev.nft or "") ~= n.nft then
		rep.changed = true
		err = self:loadNft(n, observed or (prev.nft or "") ~= "")
		if err then return rep, err end
	end

	-- 6. Wi-Fi: the segap_* sections and radio options, then `wifi reload` of the radios whose part changed.
	-- hostapd reads the password and VLAN lists when the radio starts: a radio whose lists were not as they should be
	-- starts again.
	local stale
	stale, err = self:writeWifiFiles(n)
	if err then return rep, err end
	local changed = {}
	for _, r in ipairs(union(R.radios(prev), R.radios(n))) do
		if R.radioCanon(prev, r) ~= R.radioCanon(n, r) or dirty or stale[r] then changed[#changed + 1] = r end
	end
	err = self:writePorts(n)
	if err then return rep, err end
	local reloaded = {}
	if #changed > 0 then
		rep.changed = true
		err = self:wireless(n)
		if err then return rep, err end
		self.quietUntil = U.uptime() + 10
		local shared = {}
		for _, list in ipairs({ prev.bands or {}, n.bands }) do
			for _, b in ipairs(list) do
				if b.shared then shared[b.radio] = true end
			end
		end
		for _, r in ipairs(changed) do
			err = sys:exec({ "wifi", "reload", r })
			if err then return rep, err end
			rep.reloadedRadios[#rep.reloadedRadios + 1] = r
			reloaded[r] = true
			if shared[r] then rep.warnings[#rep.warnings + 1] = "Reloading " .. r .. " briefly drops the router's Wi-Fi uplink on it" end
		end
	end

	-- 6b. Ports of radios that were not reloaded, with new settings (or a new bridge).
	err = self:syncPorts(prev, n, newBridge, reloaded)
	if err then return rep, err end

	-- 7. ip rules and the pinned groups' tables.
	err = self:syncRules(prev, n, rep)
	if err then return rep, err end
	err = self:syncRoutes(prev, n, observed, rep)
	if err then return rep, err end

	-- 8. Bridges of groups that are gone (their ports went with the Wi-Fi reload).
	local want = {}
	for _, b in ipairs(n.bridges) do want[b.name] = true end
	for _, b in ipairs(prev.bridges or {}) do
		if not want[b.name] then
			rep.changed = true
			err = self:run({ "Cannot find device" }, { "ip", "link", "del", b.name })
			if err then return rep, err end
		end
	end
	return rep
end

function E:uciBatch(text)
	local d = self.paths.uciSaveDir
	local ok, err = self.sys:mkdirAll(d)
	if not ok then return err end
	for _, cfg in ipairs({ "wireless", "firewall" }) do self.sys:remove(d .. "/" .. cfg) end
	return uci.commit(self.sys, d, text)
end

function E:bridgeUp(b, oldAddr, had)
	local sys = self.sys
	local created = false
	if not had and not sys:exists("/sys/class/net/" .. b.name) then
		local argv = { "ip", "link", "add", "name", b.name }
		if (b.mac or "") ~= "" then U.append(argv, { "address", b.mac }) end
		U.append(argv, { "type", "bridge" })
		local err = self:run({ "File exists" }, argv)
		if err then return err end
		created = true
	elseif (b.mac or "") ~= "" then
		local err = sys:exec({ "ip", "link", "set", "dev", b.name, "address", b.mac })
		if err then return err end
	end
	local err = self:write("/proc/sys/net/ipv6/conf/" .. b.name .. "/disable_ipv6", "1")
	if err then return err end
	err = self:write("/proc/sys/net/ipv4/conf/" .. b.name .. "/send_redirects", "0")
	if err then return err end
	if had and oldAddr ~= "" and oldAddr ~= "?" then
		err = self:run({ "Cannot assign" }, { "ip", "addr", "del", oldAddr, "dev", b.name })
		if err then return err end
	elseif not created then
		err = sys:exec({ "ip", "-4", "addr", "flush", "dev", b.name })
		if err then return err end
	end
	err = sys:exec({ "ip", "addr", "replace", b.addr, "dev", b.name })
	if err then return err end
	return sys:exec({ "ip", "link", "set", "dev", b.name, "up" })
end

-- attachPort puts a VLAN port in its group's bridge with the group's port settings, its filter first: its devices
-- reach each other as soon as they are connected, bridge or not. Returns an error or nil, and why the filter isn't as
-- it should be: the port is attached all the same (the network works, and the status says so).
function M.attachPort(sys, p)
	local filter = portfilter.set(sys, p.name, p.dropLocal == true)
	local err = sys:exec({ "ip", "link", "set", "dev", p.name, "master", p.bridge })
	if err then return err, filter end
	local brport = "/sys/class/net/" .. p.name .. "/brport/"
	local ok, werr = sys:writeFile(brport .. "hairpin_mode", R.b01(p.hairpin))
	if not ok then return werr, filter end
	ok, werr = sys:writeFile(brport .. "isolated", R.b01(p.isolated))
	if not ok then return werr, filter end
	local nok, nerr, notExist = sys:writeFile("/proc/sys/net/ipv6/conf/" .. p.name .. "/disable_ipv6", "1")
	if not nok and not notExist then return nerr, filter end
	return sys:exec({ "ip", "link", "set", "dev", p.name, "up" }), filter
end

-- filterNewPort puts the filter on a port hostapd has just made, before anything else happens to it. Without a port
-- map (at boot the Wi-Fi is up before segapd) the port gets it too; segapd takes it off where devices may see each
-- other.
function M.filterNewPort(sys, portsFile, dev)
	if not sys:readFile(portsFile) then return portfilter.set(sys, dev, true) end
	for _, p in ipairs(M.loadPorts(sys, portsFile)) do
		if p.name == dev and p.dropLocal then return portfilter.set(sys, dev, true) end
	end
end

-- What is known of a port's filter (self.ports): for which interface (hostapd's next one has another number), when it
-- was looked at, and why it isn't as it should be. Looking takes a process or two on a slow router: every 30 s.
local portRecheck = 30

function E:ifindex(dev) return U.trim(self.sys:readFile("/sys/class/net/" .. dev .. "/ifindex") or "") end

function E:attach(p)
	local err, filter = M.attachPort(self.sys, p)
	self:noteFilter(p, filter)
	return err
end

-- noteFilter keeps the state of a port's filter, and logs when it changes.
function E:noteFilter(p, filter)
	local old = self.ports[p.name] or {}
	self.ports[p.name] = { ifindex = self:ifindex(p.name), at = self.now(), err = filter }
	if filter and filter ~= old.err then
		self.logf("%s: the filter that keeps its devices apart is not as it should be: %s", p.name, filter)
	elseif old.err and not filter then
		self.logf("%s: the filter that keeps its devices apart is right now", p.name)
	end
end

-- brportRight: a port in its bridge has its settings there.
function E:brportRight(p)
	local brport = "/sys/class/net/" .. p.name .. "/brport/"
	for f, want in pairs({ hairpin_mode = R.b01(p.hairpin), isolated = R.b01(p.isolated) }) do
		local v = self.sys:readFile(brport .. f)
		if v and U.trim(v) ~= want then return false end
	end
	return true
end

-- keepFilter sees to the filter of a port that is in its bridge (none where devices may see each other). What failed
-- is tried again every 30 s, the filter alone and without a log line each time: on a router without tc that goes on
-- for good.
function E:keepFilter(p)
	local st, want = self.ports[p.name], p.dropLocal == true
	if st and st.ifindex == self:ifindex(p.name) and self.now() - st.at < portRecheck then return end
	local failed = st and st.err
	if not failed and portfilter.has(self.sys, p.name) == want then return self:noteFilter(p) end
	self:noteFilter(p, portfilter.set(failed and self.sys.raw or self.sys, p.name, want))
end

-- openBridges are the networks (by bridge) whose devices should be kept apart and aren't, and why.
function E:openBridges()
	local out = {}
	if not self.applied then return out end
	local have = self:presentDevs()
	for _, p in ipairs(self.applied.ports or {}) do
		local st = self.ports[p.name]
		if have[p.name] and p.dropLocal and st and st.err and not out[p.bridge] then out[p.bridge] = portfilter.reason(st.err) end
	end
	return out
end

function E:presentDevs()
	local have = {}
	for _, d in ipairs(self.sys:listDir("/sys/class/net")) do have[d] = true end
	return have
end

local function portOf(p, name)
	for _, x in ipairs(p.ports or {}) do
		if x.name == name then return x end
	end
end

local function portRadio(p, port)
	for _, b in ipairs(p.bands or {}) do
		if U.has(port, R.apIfname(b.band) .. "-v") then return b.radio end
	end
	return ""
end

function E:detachPorts(prev, n)
	local todo = {}
	for _, p in ipairs(prev.ports or {}) do
		local np = portOf(n, p.name)
		if not np or np.bridge ~= p.bridge then todo[#todo + 1] = p.name end
	end
	if #todo == 0 then return nil end
	local have = self:presentDevs()
	for _, name in ipairs(todo) do
		if have[name] then
			local err = self:run({ "Cannot find device" }, { "ip", "link", "set", "dev", name, "nomaster" })
			if err then return err end
		end
	end
end

local function samePort(a, b)
	return a.name == b.name and a.bridge == b.bridge and (a.hairpin == true) == (b.hairpin == true) and
		(a.isolated == true) == (b.isolated == true) and (a.dropLocal == true) == (b.dropLocal == true)
end

function E:syncPorts(prev, n, newBridge, reloaded)
	local todo = {}
	for _, p in ipairs(n.ports) do
		if not reloaded[portRadio(n, p.name)] then
			local o = portOf(prev, p.name)
			if not (o and samePort(o, p) and not newBridge[p.bridge]) then todo[#todo + 1] = p end
		end
	end
	if #todo == 0 then return nil end
	local have = self:presentDevs()
	for _, p in ipairs(todo) do
		if have[p.name] then
			-- gone or made anew in the middle (hostapd restarted by itself): no fault of this apply; the hotplug script
			-- and ensurePorts see to the next one
			local idx = self:ifindex(p.name)
			local err = self:attach(p)
			if err and self:ifindex(p.name) == idx then return err end
		end
	end
end

local function portsJSON(ports)
	local out = json.arr()
	for i, p in ipairs(ports) do
		out[i] = json.obj({ { "name", p.name }, { "bridge", p.bridge }, { "hairpin", p.hairpin == true }, { "isolated", p.isolated == true },
			{ "dropLocal", p.dropLocal == true } })
	end
	return json.encode(out)
end

function E:writePorts(n)
	local data = portsJSON(n.ports)
	if self.sys:readFile(self.paths.portsFile) == data then return nil end
	local ok, err = self.sys:writeFile(self.paths.portsFile, data)
	return not ok and err or nil
end

function M.loadPorts(sys, file)
	local data = sys:readFile(file)
	local p = data and json.decode(data)
	return type(p) == "table" and p or {}
end

-- ensurePorts puts right the VLAN ports that exist but aren't in their bridge (a missed hotplug event), or lost their
-- filter, isolation or hairpin setting.
function E:ensurePorts()
	local p = self.applied
	if not p or #(p.ports or {}) == 0 or U.uptime() < self.quietUntil then return end
	local have = self:presentDevs()
	local members = {}
	for _, port in ipairs(p.ports) do
		if have[port.name] and have[port.bridge] then
			if not members[port.bridge] then
				local m = {}
				for _, x in ipairs(self.sys:listDir("/sys/class/net/" .. port.bridge .. "/brif")) do m[x] = true end
				members[port.bridge] = m
			end
			local member = members[port.bridge][port.name]
			if member and self:brportRight(port) then
				self:keepFilter(port)
			else
				local err = self:attach(port)
				if err then
					self.logf("attach %s to %s: %s", port.name, port.bridge, err)
				elseif not member then
					self.logf("attached %s to %s", port.name, port.bridge)
				end
			end
		end
	end
end

function E:uciNow(cfg)
	local out = self.sys:query({ "uci", "-q", "show", cfg })
	if not out then return {} end
	return uci.parseShow(out)
end

function E:ownSections(cfg)
	local names = {}
	for _, s in ipairs(self:uciNow(cfg)) do
		if U.has(s.name, "segap_") then names[#names + 1] = s.name end
	end
	return names
end

local function radioValues(secs)
	local out = {}
	for _, s in ipairs(secs) do
		if s.type == "wifi-device" then
			local m = {}
			for _, name in ipairs(R.RadioOptionNames) do m[name] = s:get(name) end
			out[s.name] = m
		end
	end
	return out
end

local function radioLine(o, now)
	if o.value == "" and ((now[o.radio] or {})[o.option] or "") == "" then return nil end
	return R.radioOptLine(o)
end

local function restoreLines(radio, s, now)
	local out = {}
	for _, name in ipairs(R.RadioOptionNames) do
		local l = radioLine({ radio = radio, option = name, value = s[name] or "" }, now)
		if l then out[#out + 1] = l end
	end
	return out
end

function M.loadRadioOrig(sys, file)
	local out = {}
	local data = sys:readFile(file)
	local m = data and json.decode(data)
	if type(m) == "table" then
		for k, v in pairs(m) do
			if type(v) == "table" then
				out[k] = { channel = v.channel or "", htmode = v.htmode or "", txpower = v.txpower or "" }
			end
		end
	end
	return out
end

function E:saveRadioOrig(m)
	local old = self.sys:readFile(self.paths.radioOrigFile)
	if next(m) == nil then
		if old then
			local ok, err = self.sys:remove(self.paths.radioOrigFile)
			return not ok and err or nil
		end
		return nil
	end
	local o = json.obj()
	for _, k in ipairs(U.keys(m)) do
		json.set(o, k, json.obj({ { "channel", m[k].channel or "" }, { "htmode", m[k].htmode or "" }, { "txpower", m[k].txpower or "" } }))
	end
	local data = json.encode(o, "  ") .. "\n"
	if old == data then return nil end
	local ok, err = self.sys:writeFile(self.paths.radioOrigFile, data)
	return not ok and err or nil
end

-- writeWifiFiles puts the password and VLAN lists in place (those of a band no longer used go) and returns whose
-- radios had others, or nil and the error.
function E:writeWifiFiles(n)
	local stale, want = {}, {}
	for _, f in ipairs(n.wifiFiles or {}) do
		want[f.path:match("[^/]*$")] = true
		if self.sys:readFile(f.path) ~= f.text then
			local err = self:write(f.path, f.text)
			if err then return nil, err end
			stale[f.radio] = true
		end
	end
	self:removeWifiFiles(want)
	return stale
end

function E:removeWifiFiles(except)
	for _, name in ipairs(self.sys:listDir(R.WifiDir) or {}) do
		if not except[name] then self.sys:remove(R.WifiDir .. "/" .. name) end
	end
end

function E:wireless(n)
	local orig = M.loadRadioOrig(self.sys, self.paths.radioOrigFile)
	local managed = {}
	for r, s in pairs(n.radioOrig or {}) do
		managed[r] = true
		if not orig[r] then orig[r] = s end
	end
	local secs = self:uciNow("wireless")
	local now = radioValues(secs)
	local b = {}
	for _, s in ipairs(secs) do
		if U.has(s.name, "segap_") then b[#b + 1] = "delete wireless." .. s.name end
	end
	for _, s in ipairs(n.wireless) do U.append(b, R.sectionLines(s)) end
	for _, o in ipairs(n.radioOpts) do
		local l = radioLine(o, now)
		if l then b[#b + 1] = l end
	end
	local restored = {}
	for _, r in ipairs(U.keys(orig)) do
		if not managed[r] then
			U.append(b, restoreLines(r, orig[r], now))
			restored[#restored + 1] = r
		end
	end
	b[#b + 1] = "commit wireless"
	for _, r in ipairs(restored) do orig[r] = nil end
	local err = self:saveRadioOrig(orig)
	if err then return err end
	return self:uciBatch(table.concat(b, "\n") .. "\n")
end

local function ruleKey(r) return table.concat(R.ruleArgs(r), " ") end

function E:syncRules(prev, n, rep)
	local want, had = {}, {}
	for _, r in ipairs(n.rules) do want[ruleKey(r)] = true end
	for _, r in ipairs(prev.rules or {}) do
		had[ruleKey(r)] = true
		if not want[ruleKey(r)] then
			rep.changed = true
			local err = self:run({ "No such file" }, U.append({ "ip", "rule", "del" }, R.ruleArgs(r)))
			if err then return err end
		end
	end
	for _, r in ipairs(n.rules) do
		if not had[ruleKey(r)] then
			rep.changed = true
			local err = self:run({ "File exists" }, U.append({ "ip", "rule", "add" }, R.ruleArgs(r)))
			if err then return err end
		end
	end
end

local function routeOf(p, t)
	for _, r in ipairs(p.routes or {}) do
		if r.table == t then return r end
	end
end

local function sameRoute(a, b)
	return a.table == b.table and a.type == b.type and (a.via or "") == (b.via or "") and (a.dev or "") == (b.dev or "")
end

function E:syncRoutes(prev, n, observed, rep)
	local tables = {}
	for _, list in ipairs({ prev.tables or {}, n.tables }) do
		for _, t in ipairs(list) do
			if not U.contains(tables, t) then tables[#tables + 1] = t end
		end
	end
	table.sort(tables)
	for _, t in ipairs(tables) do
		local nr, pr = routeOf(n, t), routeOf(prev, t)
		if not nr then
			local inPrev, inNew = U.contains(prev.tables or {}, t), U.contains(n.tables, t)
			if pr or (observed and inPrev) or (inPrev and not inNew) then
				rep.changed = true
				local err = self.sys:exec({ "ip", "route", "flush", "table", tostring(t) })
				if err then return err end
			end
		elseif not pr or not sameRoute(pr, nr) then
			rep.changed = true
			local err = self.sys:exec(U.append({ "ip", "route", "replace" }, R.routeArgs(nr)))
			if err then return err end
		end
	end
end

-- ---------------------------------------------------------------- nft and the anti-spoof sets

function E:leaseElems(p)
	local out = {}
	local data = self.sys:readFile(self.leaseFile)
	if not data then return out end
	local leases = collect.parseLeases(data)
	for _, s in ipairs(p.sets or {}) do
		local ip, pfx = C.parseCIDR(s.subnet)
		if ip then
			local fixed = {}
			for _, f in ipairs(s.fixed or {}) do fixed[f.mac .. " " .. f.ip] = true end
			local list = {}
			for _, l in ipairs(leases) do
				local v = C.parseIPv4(l.ip)
				local key = l.mac .. " " .. l.ip
				if C.inSubnet(v, ip, pfx) and not fixed[key] then
					fixed[key] = true
					list[#list + 1] = { mac = l.mac, ip = l.ip }
				end
			end
			table.sort(list, function(a, b) return a.mac .. a.ip < b.mac .. b.ip end)
			if #list > 0 then out[s.name] = list end
		end
	end
	return out
end

local function elemList(el)
	local parts = {}
	for i, x in ipairs(el) do parts[i] = x.mac .. " . " .. x.ip end
	return table.concat(parts, ", ")
end

local function leaseSig(m)
	local b = {}
	for _, k in ipairs(U.keys(m)) do b[#b + 1] = k .. ":" .. elemList(m[k]) .. ";" end
	return table.concat(b)
end

function E:loadNft(n, mayExist)
	if n.nft == "" then
		if not mayExist then return nil end
		return self:run({ "No such file" }, { "nft", "delete", "table", "inet", "segap" })
	end
	local elems = self:leaseElems(n)
	local text = { n.nft }
	for _, s in ipairs(n.sets) do
		if elems[s.name] then text[#text + 1] = ("add element inet segap %s { %s }\n"):format(s.name, elemList(elems[s.name])) end
	end
	local ok, err = self.sys:writeFile(self.paths.nftFile, table.concat(text))
	if not ok then return err end
	err = self.sys:exec({ "nft", "-f", self.paths.nftFile })
	if err then return err end
	self.leasesSig = leaseSig(elems)
end

-- syncLeases puts the current DHCP leases in the anti-spoof sets, and the access policy's client sets, when they
-- changed.
function E:syncLeases(force)
	local p = self.applied
	if not p or (p.nft or "") == "" then return nil end
	local err = self:syncAntiSpoof(p, force)
	local aerr = self:syncAcl(p, force)
	return err or aerr
end

function E:syncAntiSpoof(p, force)
	local elems = self:leaseElems(p)
	local sig = leaseSig(elems)
	if sig == self.leasesSig and not force then return nil end
	local b = {}
	for _, s in ipairs(p.sets or {}) do
		b[#b + 1] = "flush set inet segap " .. s.name .. "\n"
		local all = U.append(U.copy(s.fixed or {}), elems[s.name] or {})
		if #all > 0 then b[#b + 1] = ("add element inet segap %s { %s }\n"):format(s.name, elemList(all)) end
	end
	local err = self.sys:execInput(table.concat(b), { "nft", "-f", "-" })
	if err then return err end
	self.leasesSig = sig
end

-- ---------------------------------------------------------------- the access policy's client sets

-- A client as a destination is an fw4 ipset of its addresses in its network (its fixed IP and its DHCP leases). fw4
-- reads each set's file (render.AclDir) at every reload; between reloads the sets change in place with nft. The Go
-- edition's apply/acl.go.

function E:aclAddresses(p)
	local out = {}
	if not p or not p.acl or #(p.acl.sets or {}) == 0 then return out end
	local leases = {}
	local data = self.sys:readFile(self.leaseFile)
	if data then leases = collect.parseLeases(data) end
	for _, s in ipairs(p.acl.sets) do
		local net, pfx = C.parseCIDR(s.subnet)
		local seen, ips = {}, {}
		local function add(ip)
			local v = C.parseIPv4(ip)
			if v and net and C.inSubnet(v, net, pfx) and not seen[v] then
				seen[v] = true
				ips[#ips + 1] = v
			end
		end
		for _, ip in ipairs(s.fixed or {}) do add(ip) end
		for _, l in ipairs(leases) do
			if l.mac == s.mac then add(l.ip) end
		end
		table.sort(ips)
		local list = {}
		for i, v in ipairs(ips) do list[i] = C.fmtIPv4(v) end
		out[s.name] = list
	end
	return out
end

function M.aclSig(m)
	local b = {}
	for _, k in ipairs(U.keys(m)) do b[#b + 1] = k .. ":" .. table.concat(m[k], ",") .. ";" end
	return table.concat(b)
end

local function aclFileText(ips)
	if #ips == 0 then return "" end
	return table.concat(ips, "\n") .. "\n"
end

function E:writeAclFiles(p, addrs)
	if not p or not p.acl then return nil end
	self.aclFiles = self.aclFiles or {}
	for _, s in ipairs(p.acl.sets or {}) do
		local text = aclFileText(addrs[s.name] or {})
		if self.aclFiles[s.file] ~= text then
			local ok, err = self.sys:writeFile(s.file, text)
			if not ok then return err end
			self.aclFiles[s.file] = text
		end
	end
end

function E:removeStaleAclFiles(p)
	local want = {}
	for _, s in ipairs(p and p.acl and p.acl.sets or {}) do want[s.file] = true end
	for _, name in ipairs(self.sys:listDir(R.AclDir)) do
		local f = R.AclDir .. "/" .. name
		if not want[f] then
			self.sys:remove(f)
			if self.aclFiles then self.aclFiles[f] = nil end
		end
	end
end

local function aclNft(sets, addrs)
	local b = {}
	for _, s in ipairs(sets) do
		b[#b + 1] = "flush set inet fw4 " .. s.name .. "\n"
		local ips = addrs[s.name] or {}
		if #ips > 0 then b[#b + 1] = ("add element inet fw4 %s { %s }\n"):format(s.name, table.concat(ips, ", ")) end
	end
	return table.concat(b)
end

-- aclLive puts the addresses in fw4's sets in one transaction; a set fw4 doesn't have is left to its file.
function E:aclLive(p, addrs)
	if not p or not p.acl or #(p.acl.sets or {}) == 0 then return nil end
	local err = self.sys:execInput(aclNft(p.acl.sets, addrs), { "nft", "-f", "-" })
	if not err or not err:find("No such file", 1, true) then return err end
	for _, s in ipairs(p.acl.sets) do
		err = self.sys:execInput(aclNft({ s }, addrs), { "nft", "-f", "-" })
		if err and not err:find("No such file", 1, true) then return err end
		if err then self.logf("access policy: fw4 has no set %s yet (it is filled at fw4's next reload)", s.name) end
	end
end

function E:syncAcl(p, force)
	if not p.acl or #(p.acl.sets or {}) == 0 then return nil end
	local addrs = self:aclAddresses(p)
	local sig = M.aclSig(addrs)
	if sig == self.aclSig and not force then return nil end
	local err = self:writeAclFiles(p, addrs) or self:aclLive(p, addrs)
	if err then return err end
	self.aclSig, self.aclAddrs = sig, addrs
end

-- aclAddrs are the client sets' addresses as last put in place (set name -> addresses).
function E:aclAddrsNow() return self.aclAddrs or {} end

-- ensureWifi brings up again a radio of SegAP's whose setup failed. netifd gives up for good when hostapd takes over
-- 30 s to answer, as on a busy GL-AR300M: no hotspot, and no Wi-Fi uplink on that radio either. The next setup can leave
-- the uplink out: that radio too. The pause doubles from 45 s to 30 min while it doesn't help. now: seconds.
function E:ensureWifi(now)
	if not self.applied or #(self.applied.bands or {}) == 0 then return end
	local out = self.sys:query({ "ubus", "call", "network.wireless", "status" })
	local good, st = pcall(json.decode, out or "")
	if not good or type(st) ~= "table" then return end
	self.radioTried = self.radioTried or {}
	for r, d in pairs(st) do
		if type(d) == "table" and not d.pending then
			local own, partly = false, false
			for _, i in ipairs(d.interfaces or {}) do
				own = own or U.has(i.section or "", "segap_")
				partly = partly or ((i.ifname or "") == "" and not (i.config or {}).disabled)
			end
			local bad = own and not d.disabled and (d.up and partly or not d.up and d.retry_setup_failed == true)
			local t = self.radioTried[r]
			if not bad then
				self.radioTried[r] = nil
			elseif not t or now - t.at >= t.gap then
				self.radioTried[r] = { at = now, gap = t and math.min(2 * t.gap, 1800) or 45 }
				self.logf("the setup of %s failed: bringing it up again", r)
				local err = self.sys:exec({ "wifi", "up", r })
				if err then self.logf("wifi up %s: %s", r, err) end
			end
		end
	end
end

-- ensureNft reloads SegAP's table if something removed it (a `fw4 restart`, `nft flush ruleset`).
function E:ensureNft()
	local p = self.applied
	if not p or (p.nft or "") == "" then return end
	local out = self.sys:query({ "nft", "list", "tables" })
	if not out or out:find("inet segap", 1, true) then return end
	self.logf("table inet segap is gone: loading it again")
	local err = self:loadNft(p, false)
	if err then self.logf("nft: %s", err) end
end

-- ---------------------------------------------------------------- what the router holds

local function ownRule(r)
	if r.pref >= R.LocalPrefFirst and r.pref <= R.LocalPrefLast then
		return (r.iif or "") == "" and (r.to or "") ~= "" and r.table == "main"
	end
	local inRange = (r.pref >= R.MainPrefFirst and r.pref <= R.MainPrefLast) or (r.pref >= R.PrefFirst and r.pref <= R.PrefLast)
	if inRange and U.has(r.iif, "br-sg") then return true end
	-- a USB link's access to the tailnet
	if r.pref == R.TsUsbPref then return (r.iif or "") ~= "" and r.to == R.TsTailnet and r.table == R.TsMainTable end
	-- the Tailscale rules (900+n access, and the full edition's 910+n, 920+n with br-sg*, 930+n, 970+n with sg<N>)
	local function inR(base) return r.pref > base and r.pref <= base + 8 end
	if inR(900) or inR(910) or inR(920) then return U.has(r.iif, "br-sg") end
	if inR(930) or inR(970) then
		local n = tonumber(r.iif:match("^sg(%d+)$") or "")
		return n ~= nil and n >= 1 and n <= 250
	end
	return false
end
M.ownRule = ownRule

local function ownTable(t) return t >= R.TableFirst and t <= R.TableLast end

function E:usedTables()
	local out = self.sys:query({ "ip", "-4", "route", "show", "table", "all" })
	if not out then return {} end
	local tables = {}
	for _, line in ipairs(U.split(out, "\n")) do
		local f = U.fields(line)
		for i = 1, #f - 1 do
			if f[i] == "table" then
				local t = tonumber(f[i + 1])
				if t and ownTable(t) and not U.contains(tables, t) then tables[#tables + 1] = t end
			end
		end
	end
	table.sort(tables)
	return tables
end

function E:observe(n)
	local p = emptyPlan()
	p.nft = "\0unknown"
	local out = self.sys:query({ "uci", "-q", "show", "wireless" })
	if out then
		local secs = uci.parseShow(out)
		local device = {}
		for _, s in ipairs(secs) do
			if s.type == "wifi-iface" then device[s.name] = s:get("device") end
		end
		local managed = {}
		for r in pairs(M.loadRadioOrig(self.sys, self.paths.radioOrigFile)) do managed[r] = true end
		for r in pairs(n.radioOrig or {}) do managed[r] = true end
		for _, s in ipairs(secs) do
			if U.has(s.name, "segap_") then
				local sec = s:section()
				sec.radio = s.type == "wifi-iface" and s:get("device") or (device[s:get("iface")] or "")
				p.wireless[#p.wireless + 1] = sec
			elseif s.type == "wifi-device" and managed[s.name] then
				for _, name in ipairs(R.RadioOptionNames) do
					p.radioOpts[#p.radioOpts + 1] = { radio = s.name, option = name, value = s:get(name) }
				end
			end
		end
	end
	out = self.sys:query({ "uci", "-q", "show", "firewall" })
	if out then
		for _, s in ipairs(uci.parseShow(out)) do
			if U.has(s.name, "segap_") then p.firewall[#p.firewall + 1] = s:section() end
		end
	end
	local data = self.sys:readFile(n.dnsmasqPath)
	if data then p.dnsmasqPath, p.dnsmasq = n.dnsmasqPath, data end
	for _, d in ipairs(self.sys:listDir("/sys/class/net")) do
		if U.has(d, "br-sg") then p.bridges[#p.bridges + 1] = { name = d, addr = "?" } end
	end
	out = self.sys:query({ "ip", "-4", "rule", "show" })
	if out then
		for _, r in ipairs(collect.parseIPRules(out)) do
			if ownRule(r) then
				p.rules[#p.rules + 1] = { pref = r.pref, to = r.to, iif = r.iif, table = r.table, suppress = r.suppress }
			end
		end
	end
	p.tables = self:usedTables()
	return p
end

-- ---------------------------------------------------------------- the radios' option order

-- UCI's `set` of a changed value moves the option to the end of its section. noteRadioOrder keeps the order of
-- each radio SegAP is about to manage (before its first change: not yet in radio-orig.json), so stop can put the
-- options back in it and `uci show wireless` is as before, byte for byte. The controller calls it before an
-- apply (the golden commands.sh stays the Go edition's).
function E:noteRadioOrder(n)
	local file = self.paths.radioOrderFile
	if not file or not n.radioOrig or next(n.radioOrig) == nil then return end
	local known = M.loadRadioOrig(self.sys, self.paths.radioOrigFile)
	local data = self.sys:readFile(file)
	local order = data and json.decode(data) or {}
	if type(order) ~= "table" then order = {} end
	local changed = false
	local secs
	for r in pairs(n.radioOrig) do
		if not known[r] and order[r] == nil then
			secs = secs or self:uciNow("wireless")
			for _, s in ipairs(secs) do
				if s.name == r and s.type == "wifi-device" then
					order[r] = json.arr(U.copy(s.order))
					changed = true
				end
			end
		end
	end
	if changed then self.sys:writeFile(file, json.encode(json.sorted(order)) .. "\n") end
end

-- restoreRadioOrder puts each saved radio's options back in their order (delete + set from the first one out of
-- place: each goes to the end, in order). The values are those UCI holds now.
function E:restoreRadioOrder()
	local file = self.paths.radioOrderFile
	local data = file and self.sys:readFile(file)
	if not data then return nil end
	local order = json.decode(data)
	local b = {}
	for _, s in ipairs(type(order) == "table" and self:uciNow("wireless") or {}) do
		local want = order[s.name]
		if s.type == "wifi-device" and type(want) == "table" then
			local target, seen = {}, {}
			for _, o in ipairs(want) do
				if s.opts[o] and not seen[o] then
					target[#target + 1] = o
					seen[o] = true
				end
			end
			for _, o in ipairs(s.order) do
				if not seen[o] then target[#target + 1] = o end
			end
			local from
			for i, o in ipairs(target) do
				if s.order[i] ~= o then from = i break end
			end
			for i = from or #target + 1, #target do
				local o, path = target[i], "wireless." .. s.name .. "." .. target[i]
				b[#b + 1] = "delete " .. path
				if #s.opts[o] > 1 then
					for _, v in ipairs(s.opts[o]) do b[#b + 1] = "add_list " .. path .. "=" .. U.uq(v) end
				else
					b[#b + 1] = "set " .. path .. "=" .. U.uq(s.opts[o][1] or "")
				end
			end
		end
	end
	if #b > 0 then
		b[#b + 1] = "commit wireless"
		local err = self:uciBatch(table.concat(b, "\n") .. "\n")
		if err then return err end
	end
	self.sys:remove(file)
end

-- ---------------------------------------------------------------- stop

function E:dnsmasqFiles()
	local files = { "/tmp/dnsmasq.d/segap.conf" }
	local function add(f)
		if not U.contains(files, f) then files[#files + 1] = f end
	end
	if self.applied and (self.applied.dnsmasqPath or "") ~= "" then add(self.applied.dnsmasqPath) end
	add((collect.dnsmasqInfo(self.sys).confDir:gsub("/+$", "")) .. "/segap.conf")
	return files
end

-- stop removes everything SegAP created, from what the router holds, and gives the radios their settings back.
function E:stop()
	local errs = {}
	local function fail(err)
		if err then errs[#errs + 1] = err end
	end
	local sys = self.sys
	local radios = {}
	local out, qerr = sys:query({ "uci", "-q", "show", "wireless" })
	if out then
		local secs = uci.parseShow(out)
		local device = {}
		for _, s in ipairs(secs) do
			if s.type == "wifi-iface" then device[s.name] = s:get("device") end
		end
		local b = {}
		for _, s in ipairs(secs) do
			if U.has(s.name, "segap_") then
				b[#b + 1] = "delete wireless." .. s.name
				local r = s.type == "wifi-iface" and s:get("device") or (device[s:get("iface")] or "")
				if r ~= "" then radios[r] = true end
			end
		end
		local orig = M.loadRadioOrig(sys, self.paths.radioOrigFile)
		local now = radioValues(secs)
		for _, r in ipairs(U.keys(orig)) do
			if now[r] then
				U.append(b, restoreLines(r, orig[r], now))
				radios[r] = true
			end
		end
		if #b > 0 then
			b[#b + 1] = "commit wireless"
			local err = self:uciBatch(table.concat(b, "\n") .. "\n")
			if err then
				fail(err)
			else
				fail(self:saveRadioOrig({}))
				fail(self:restoreRadioOrder())
				for _, r in ipairs(U.keys(radios)) do fail(sys:exec({ "wifi", "reload", r })) end
			end
		end
	else
		self.logf("no wireless config (%s)", tostring(qerr))
	end
	for _, d in ipairs(sys:listDir("/sys/class/net")) do
		if U.has(d, "br-sg") then fail(self:run({ "Cannot find device" }, { "ip", "link", "del", d })) end
	end
	out = sys:query({ "ip", "-4", "rule", "show" })
	if out then
		for _, r in ipairs(collect.parseIPRules(out)) do
			if ownRule(r) then fail(self:run({ "No such file" }, U.append({ "ip", "rule", "del" }, R.ruleArgs(r)))) end
		end
	end
	for _, t in ipairs(self:usedTables()) do fail(sys:exec({ "ip", "route", "flush", "table", tostring(t) })) end
	local removed = false
	for _, f in ipairs(self:dnsmasqFiles()) do
		if sys:readFile(f) then
			local ok, err = sys:remove(f)
			if not ok then fail(err) end
			removed = true
		end
	end
	if removed then fail(sys:exec({ "/etc/init.d/dnsmasq", "restart" })) end
	local names = self:ownSections("firewall")
	if #names > 0 then
		local b = {}
		for _, n in ipairs(names) do b[#b + 1] = "delete firewall." .. n end
		b[#b + 1] = "commit firewall"
		local err = self:uciBatch(table.concat(b, "\n") .. "\n")
		if err then fail(err) else fail(sys:exec({ "fw4", "reload" })) end
	end
	out = sys:query({ "nft", "list", "tables" })
	if not out or out:find("inet segap", 1, true) then
		fail(self:run({ "No such file" }, { "nft", "delete", "table", "inet", "segap" }))
	end
	-- the ports' filters go with the ports; nftables' table for them stays
	if out and out:find("netdev " .. portfilter.table, 1, true) then
		fail(self:run({ "No such file" }, { "nft", "delete", "table", "netdev", portfilter.table }))
	end
	self.ports = {}
	self:removeWifiFiles({})
	sys:remove(R.WifiDir)
	sys:remove(self.paths.nftFile)
	sys:remove(self.paths.portsFile)
	sys:remove(self.paths.stateFile)
	-- the access policy's client sets' files (their fw4 sections went with the others)
	for _, name in ipairs(sys:listDir(R.AclDir)) do sys:remove(R.AclDir .. "/" .. name) end
	sys:remove(R.AclDir)
	if #errs == 0 then sys:remove(self.paths.dirtyFile) end
	self.savedState = ""
	self.applied = emptyPlan()
	self.leasesSig = ""
	self.aclSig, self.aclAddrs, self.aclFiles = "", nil, nil
	if #errs > 0 then return "stop: " .. table.concat(errs, "; ") end
end

return M
