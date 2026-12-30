-- The controller owns SegAP's state: the config files, the engine, the rollback timer, the USB loop. One operation
-- at a time (a coroutine mutex). Methods return their result, or nil and an error: a string, or for the
-- management server's changes a table {code, message, details} with the protocol's error code.
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local R = require "sg.render"
local E = require "sg.engine"
local collect = require "sg.collect"
local status = require "sg.status"

local M = {}
M.DefaultRollbackS = 60

local Ctl = {}
Ctl.__index = Ctl

local function readTrim(sys, path)
	local d = sys:readFile(path)
	return d and U.trim(d) or ""
end

function M.new(sys, paths, logf, usb)
	local c = setmetatable({ sys = sys, paths = paths, logf = logf or function() end, firstSeen = {}, tickN = 0,
		lock = U.mutex() }, Ctl)
	c.engine = E.new(sys, paths, c.logf)
	c.uptime = function()
		local v = tonumber(readTrim(sys, "/proc/uptime"):match("^[%d.]+") or "")
		return v or 0
	end
	c.bootId = function() return readTrim(sys, "/proc/sys/kernel/random/boot_id") end
	c.collect = function() return collect.collect(sys, E.loadRadioOrig(sys, paths.radioOrigFile)) end
	c.newToken = function() return U.randhex(16) end
	c.usb = usb
	if usb then usb.onLinkMode = function(id, mode) return c:saveLinkMode(id, mode) end end
	return c
end

local function locked(f)
	return function(self, ...)
		return self.lock.with(f, self, ...)
	end
end

-- ---------------------------------------------------------------- config files

function Ctl:loadConfigFile()
	local data, err, notExist = self.sys:readFile(self.paths.configFile)
	if data then return data end
	if not notExist then return nil, err end
	data = C.default():marshal()
	local ok, werr = self.sys:writeFile(self.paths.configFile, data)
	if not ok then return nil, werr end
	ok, werr = self.sys:writeFile(self.paths.stoppedMarker, "default config\n")
	if not ok then return nil, werr end
	self.logf("created the default config %s", self.paths.configFile)
	return data
end

function Ctl:loadPending()
	local data = self.sys:readFile(self.paths.pendingFile)
	local p = data and json.decode(data)
	if type(p) ~= "table" or type(p.token) ~= "string" or p.token == "" then return nil end
	return { token = p.token, bootId = p.bootId or "", deadline = tonumber(p.deadline) or 0, prevRunning = p.prevRunning == true,
		prevExisted = p.prevExisted == true }
end

function Ctl:savePending(p)
	return self.sys:writeFile(self.paths.pendingFile, json.encode(json.obj({ { "token", p.token }, { "bootId", p.bootId },
		{ "deadline", p.deadline }, { "prevRunning", p.prevRunning }, { "prevExisted", p.prevExisted } })))
end

function Ctl:clearPending()
	self.pending = nil
	self.sys:remove(self.paths.pendingFile)
end

local function ifaceUp(sys, dev)
	local v = tonumber(readTrim(sys, "/sys/class/net/" .. dev .. "/flags"):gsub("^0x", ""), 16)
	return v ~= nil and v & 1 == 1
end

function Ctl:tsFacts() return { mainUp = ifaceUp(self.sys, R.TsMainIface) } end

function Ctl:doCollect()
	local si, err = self.collect()
	if not si then return nil, "can't read the router's settings: " .. tostring(err) end
	si.usb = self.usb and self.usb:facts() or nil
	si.ts = self:tsFacts()
	self.si = si
	self.engine:setLeaseFile(si.dnsmasq and si.dnsmasq.leaseFile)
	return si
end

-- prepare parses, normalizes, validates and renders a config.
function Ctl:prepare(data)
	local cfg, err = C.parse(data)
	if not cfg then return nil, err end
	cfg:normalize()
	local si, cerr = self:doCollect()
	if not si then return nil, cerr end
	local plan = R.render(cfg, si)
	local probs = C.validate(cfg)
	U.append(probs, plan.problems)
	return cfg, plan, probs
end

local function problemsError(probs)
	local msgs = {}
	for _, p in ipairs(probs) do msgs[#msgs + 1] = p.message end
	return "the config has problems: " .. table.concat(msgs, "; ")
end

function Ctl:exists(p) return self.sys:exists(p) end

-- applyPlan: the engine's apply, after noting the option order of radios SegAP starts to manage.
function Ctl:applyPlan(plan)
	self.engine:noteRadioOrder(plan)
	return self.engine:apply(plan)
end

-- ---------------------------------------------------------------- lifecycle

Ctl.init = locked(function(self)
	local _, err = self:loadConfigFile()
	if err then self.logf("config: %s", err) end
	if self.usb then require("sg.usb").cleanup(self.sys, self.usb.paths, self:exists(self.paths.stoppedMarker), self.logf) end
	local p = self:loadPending()
	if p then
		self.pending = p
		if p.bootId ~= self.bootId() or self.uptime() >= p.deadline then
			self.logf("the last apply was not confirmed: rolling back")
			local rerr = self:rollbackLocked()
			if rerr then self.logf("rollback: %s", rerr) end
			return
		end
		self.logf("an apply is waiting for confirm (%.0f s left)", p.deadline - self.uptime())
	end
	if self:exists(self.paths.stoppedMarker) then
		self.logf("stopped (start it from LuCI or with segapd ctl start)")
		return
	end
	local serr = self:startLocked()
	if serr then self.logf("start: %s", serr) end
end)

function Ctl:startLocked()
	local data, err = self:loadConfigFile()
	if not data then return err end
	local cfg, plan, probs = self:prepare(data)
	if not cfg then
		self.lastErr = plan
		return plan
	end
	if #probs > 0 then
		self.lastErr = problemsError(probs)
		return self.lastErr
	end
	self.sys:remove(self.paths.stoppedMarker)
	local rep, aerr = self:applyPlan(plan)
	if aerr then
		self.lastErr, self.running = aerr, false
		return "start failed: " .. aerr
	end
	self.cfg, self.running, self.lastErr = cfg, true, nil
	self:logReport("started", rep)
end

Ctl.start = locked(function(self) return self:startLocked() end)

function Ctl:logReport(what, rep)
	if not rep or not rep.changed then
		self.logf("%s (nothing to change)", what)
		return
	end
	local parts = {}
	if #rep.reloadedRadios > 0 then parts[#parts + 1] = "reloaded " .. table.concat(rep.reloadedRadios, ", ") end
	if rep.firewallReloaded then parts[#parts + 1] = "firewall reloaded" end
	if rep.dnsmasqRestarted then parts[#parts + 1] = "dnsmasq restarted" end
	if #parts == 0 then parts[1] = "bridges, rules or routes updated" end
	self.logf("%s: %s", what, table.concat(parts, ", "))
end

-- stop removes everything SegAP set up. persist: stay stopped across reboots (LuCI's Stop).
function Ctl:stopLocked(persist)
	self:clearPending()
	local uerr = self.usb and self.usb:stop() or nil
	local err = self.engine:stop() or uerr
	self.running = false
	if persist then
		local ok, werr = self.sys:writeFile(self.paths.stoppedMarker, "stopped\n")
		if not ok and not err then err = werr end
	end
	if err then
		self.lastErr = err
		self.logf("%s", err)
	else
		self.lastErr = nil
		self.logf("stopped")
	end
	return err
end

Ctl.stop = locked(function(self, persist) return self:stopLocked(persist) end)

-- ---------------------------------------------------------------- apply / confirm / rollback

Ctl.apply = locked(function(self, params) return self:applyLocked(params) end)

function Ctl:applyLocked(params)
	if type(params) ~= "table" or params.config == nil or params.config == json.null then return nil, "apply needs {config}" end
	local cfg, plan, probs = self:prepare(params.config)
	if not cfg then return nil, plan end
	if #probs > 0 then return { ok = false, problems = probs, warnings = plan.warnings } end
	local pend = self.pending
	if not pend then
		pend = { prevRunning = self.running == true }
		local prev = self.sys:readFile(self.paths.configFile)
		pend.prevExisted = prev ~= nil
		local ok, err
		if prev then
			ok, err = self.sys:writeFile(self.paths.prevConfigFile, prev)
		else
			ok, err = self.sys:remove(self.paths.prevConfigFile)
		end
		if not ok then return nil, err end
	end
	local ok, werr = self.sys:writeFile(self.paths.configFile, cfg:marshal())
	if not ok then return nil, werr end
	self.sys:remove(self.paths.stoppedMarker)
	local rep, aerr = self:applyPlan(plan)
	if aerr then
		self.logf("apply failed: %s; restoring the previous config", aerr)
		self:clearPending()
		local rerr = self:restoreLocked(pend)
		if rerr then self.logf("restore: %s", rerr) end
		return nil, "apply failed (the previous config is back): " .. aerr
	end
	self.cfg, self.running, self.lastErr = cfg, true, nil
	self:logReport("applied", rep)
	local warnings = U.append(U.copy(plan.warnings), rep.warnings)
	local res = { ok = true, token = self.newToken(), warnings = warnings, report = rep }
	local secs = M.DefaultRollbackS
	if type(params.rollbackS) == "number" then secs = math.tointeger(math.floor(params.rollbackS)) or secs end
	if secs > 0 then
		self.pending = { token = res.token, bootId = self.bootId(), deadline = self.uptime() + secs,
			prevRunning = pend.prevRunning, prevExisted = pend.prevExisted }
		local sok, serr = self:savePending(self.pending)
		if not sok then self.logf("can't save the pending apply: %s", serr) end
	else
		self:clearPending()
	end
	return res
end

Ctl.confirm = locked(function(self, token)
	if not self.pending then
		if token and token ~= "" and token == self.rolledBack then return nil, "too late: that change was rolled back" end
		return true
	end
	if token ~= self.pending.token then return nil, "unknown token" end
	self:clearPending()
	self.logf("apply confirmed")
	return true
end)

Ctl.rollback = locked(function(self)
	local err = self:rollbackLocked()
	if err then return nil, err end
	return true
end)

function Ctl:rollbackLocked()
	local pend = self.pending
	if not pend then
		if not self.sys:readFile(self.paths.prevConfigFile) then return "there is no previous config" end
		pend = { prevExisted = true, prevRunning = true }
	end
	self.rolledBack = pend.token
	self:clearPending()
	local err = self:restoreLocked(pend)
	if not err then self.logf("rolled back to the previous config") end
	return err
end

function Ctl:restoreLocked(p)
	if p.prevExisted then
		local data, err = self.sys:readFile(self.paths.prevConfigFile)
		if not data then return err end
		local ok, werr = self.sys:writeFile(self.paths.configFile, data)
		if not ok then return werr end
	end
	if not p.prevRunning then
		local err = self.engine:stop()
		self.running = false
		local ok, werr = self.sys:writeFile(self.paths.stoppedMarker, "rolled back\n")
		if not ok and not err then err = werr end
		return err
	end
	local err = self:startLocked()
	if err then
		self.logf("the previous config doesn't start (%s): stopping", err)
		local serr = self.engine:stop()
		self.running = false
		if serr then return err .. "; stop: " .. serr end
		return err
	end
end

-- ---------------------------------------------------------------- read-only methods

local function compact(data)
	local v = json.decode(data)
	if v == nil then return nil end
	return v
end

function Ctl:configGetLocal()
	local data, err = self:loadConfigFile()
	if not data then return nil, err end
	local v = compact(data)
	if v == nil then return nil, self.paths.configFile .. " is not valid JSON" end
	local applied = false
	local p = self.engine.applied
	if self.running and p then applied = p.configSha == C.shaBytes(data) end
	return json.obj({ { "config", v }, { "applied", applied } })
end

Ctl.configGet = locked(function(self) return self:configGetLocal() end)

Ctl.validate = locked(function(self, cfg)
	if cfg == nil or cfg == json.null then return nil, "validate needs {config}" end
	local c, plan, probs = self:prepare(cfg)
	if not c then return nil, plan end
	return json.obj({ { "ok", #probs == 0 }, { "problems", M.problemsJSON(probs) },
		{ "warnings", #plan.warnings > 0 and json.arr(plan.warnings) or nil } })
end)

function M.problemsJSON(probs)
	local out = json.arr()
	for i, p in ipairs(probs or {}) do out[i] = json.obj({ { "path", p.path }, { "message", p.message } }) end
	return out
end

function Ctl:statusConfig()
	if self.running and self.cfg then return self.cfg end
	local data = self.sys:readFile(self.paths.configFile)
	return data and C.parse(data) or nil
end

Ctl.status = locked(function(self)
	local p = self.engine.applied
	local inp = { running = true, error = self.lastErr, pending = self.pending ~= nil, sysinfo = self.si, apClients = {},
		assoc = {}, fdb = {}, bridgeUp = {}, apUp = {}, channels = {} }
	inp.state = self.running and "running" or (self.lastErr and "error" or "stopped")
	if self.usb then inp.usb = self.usb:status(self:statusConfig()) end
	inp.acl = self:aclStatus(self:statusConfig(), p)
	if not self.running or not p then return status.build(inp) end
	inp.plan, inp.applied = p, p.configSha
	inp.open = self.engine:openBridges()
	local needAssoc, seen = false, {}
	for _, b in ipairs(p.bands or {}) do
		local out = self.sys:query({ "ubus", "call", "hostapd." .. b.ifname, "get_clients" })
		local cl = out and status.parseGetClients(out)
		if cl then
			inp.apUp[b.band] = true
			inp.apClients[b.band] = cl
			for _, x in ipairs(cl) do
				seen[x.mac] = true
				if not x.signal or not x.txRate then needAssoc = true end
			end
			local info = self.sys:query({ "iwinfo", b.ifname, "info" })
			if info then inp.channels[b.band] = status.parseIwinfoChannel(info) end
		end
	end
	local devs = {}
	for _, d in ipairs(self.sys:listDir("/sys/class/net")) do devs[d] = true end
	if needAssoc then
		for _, port in ipairs(p.ports or {}) do
			if devs[port.name] then
				local out = self.sys:query({ "iwinfo", port.name, "assoclist" })
				if out then
					for mac, a in pairs(status.parseAssoclist(out)) do inp.assoc[mac] = a end
				end
			end
		end
	end
	local leases = self.sys:readFile(self.engine.leaseFile)
	if leases then inp.leases = collect.parseLeases(leases) end
	for _, br in ipairs(p.bridges or {}) do
		local flags = self.sys:readFile("/sys/class/net/" .. br.name .. "/flags")
		if flags then
			local v = tonumber(U.trim(flags):gsub("^0x", ""), 16)
			inp.bridgeUp[br.name] = v ~= nil and v & 1 == 1
		end
		local fdb = self.sys:readFile("/sys/class/net/" .. br.name .. "/brforward")
		if fdb then
			for _, f in ipairs(status.parseBrforward(fdb)) do
				if not f["local"] then inp.fdb[f.mac] = br.name end
			end
		end
	end
	local now = self.uptime()
	self:trackSeen(seen, now)
	inp.firstSeen = function(mac) return math.floor(now - (self.firstSeen[mac] or now)) end
	return status.build(inp)
end)

-- aclStatus is the access policy's report: what the plan in effect applied of the config's share, with the client
-- sets that have no address yet (their rules match nothing until the client has a fixed IP or a lease). nil without a
-- share. The Go edition's Controller.aclStatus.
function Ctl:aclStatus(cfg, p)
	if not cfg or not cfg.acl then return nil end
	local acl = cfg.acl
	local st = { rev = acl.rev, rules = #acl.rules, applied = false, skipped = {}, error = "" }
	if not self.running then
		st.error = "SegAP isn't running"
		return st
	end
	if not p or not p.acl then
		st.error = "not applied yet"
		return st
	end
	st.rev, st.rules = p.acl.rev, p.acl.rules
	U.append(st.skipped, p.acl.skipped or {})
	local addrs, seen = self.engine:aclAddrsNow(), {}
	for _, s in ipairs(p.acl.sets or {}) do
		if #(addrs[s.name] or {}) == 0 then
			for _, id in ipairs(s.rules or {}) do
				local line = id .. ": no fixed IP or lease for " .. s.mac .. " yet"
				if not seen[line] then
					seen[line] = true
					st.skipped[#st.skipped + 1] = line
				end
			end
		end
	end
	st.applied = (p.acl.sections or 0) > 0 or (p.acl.rules or 0) == 0
	if not st.applied then st.error = "no rule of the share applies on this router" end
	return st
end

function Ctl:trackSeen(seen, now)
	for mac in pairs(seen) do
		if not self.firstSeen[mac] then self.firstSeen[mac] = now end
	end
	for mac in pairs(self.firstSeen) do
		if not seen[mac] then self.firstSeen[mac] = nil end
	end
end

-- ---------------------------------------------------------------- periodic work (once a second)

Ctl.tick = locked(function(self)
	self.tickN = self.tickN + 1
	local p = self.pending
	if p and (self.uptime() >= p.deadline or p.bootId ~= self.bootId()) then
		self.logf("not confirmed within the rollback time: rolling back")
		local err = self:rollbackLocked()
		if err then self.logf("rollback: %s", err) end
		return
	end
	if self.tickN % 2 == 0 then self:usbPass() end
	if not self.running or not self.cfg then return end
	if self.tickN % 2 == 0 then
		local err = self.engine:syncLeases(false)
		if err then self.logf("anti-spoof sets: %s", err) end
	end
	if self.tickN % 5 == 0 then
		self:refreshUplinks()
		self.engine:ensurePorts()
		self:trackClients()
		self:followTailscale()
	end
	if self.tickN % 10 == 0 then
		self.engine:ensureNft()
		self.engine:ensureWifi(self.uptime())
	end
	if self.tickN % 30 == 0 and self.si and collect.refreshRadios(self.sys, self.si) then
		self:reapplyLocked("a radio was switched on or off")
	end
end)

function Ctl:refreshUplinks()
	if not self.si then return end
	local names = {}
	for _, g in ipairs(self.cfg.groups) do
		local u = g:uplinkName()
		if g.enabled and u ~= "auto" and not U.has(u, "usb:") and not U.contains(names, u) then names[#names + 1] = u end
	end
	if #names == 0 or not collect.refreshUplinks(self.sys, self.si, names) then return end
	self:reapplyLocked("uplink change")
end

-- followTailscale: the tailnet access follows the router's own Tailscale (its warning and nothing else change).
function Ctl:followTailscale()
	if not self.si then return end
	local up = self:tsFacts().mainUp
	if (self.si.ts and self.si.ts.mainUp) ~= up then
		self.si.ts = { mainUp = up }
		self:reapplyLocked("the router's Tailscale is " .. (up and "up" or "down"))
	end
end

function Ctl:trackClients()
	local p = self.engine.applied
	if not p then return end
	local seen = {}
	for _, b in ipairs(p.bands or {}) do
		local out = self.sys:query({ "ubus", "call", "hostapd." .. b.ifname, "get_clients" })
		for _, x in ipairs(out and status.parseGetClients(out) or {}) do seen[x.mac] = true end
	end
	self:trackSeen(seen, self.uptime())
end

-- ---------------------------------------------------------------- USB links (applied at once, no rollback)

function Ctl:usbPass()
	if not self.usb then return end
	local cfg = self.running and self.cfg or nil
	local res = self.usb:pass(cfg, self.running and cfg ~= nil)
	if res.addLinks and #res.addLinks > 0 then self:addLinksLocked(res.addLinks) end
	if res.changed and self.running then self:reapplyLocked("USB links changed") end
end

function Ctl:reapplyLocked(what)
	if not self.si or not self.cfg then return end
	self.si.usb = self.usb and self.usb:facts() or nil
	local plan = R.render(self.cfg, self.si)
	if #plan.problems > 0 then
		self.logf("%s: not applied: %s", what, problemsError(plan.problems))
		return
	end
	local rep, err = self:applyPlan(plan)
	if err then
		self.logf("%s: %s", what, err)
		return
	end
	self:logReport(what, rep)
end

function Ctl:fileConfig()
	local data, err = self:loadConfigFile()
	if not data then return nil, err end
	return C.parse(data)
end

-- saveConfigLocked checks cfg, applies it if SegAP runs, and writes config.json.
function Ctl:saveConfigLocked(cfg, what)
	cfg:normalize()
	local probs = C.validate(cfg)
	local plan
	if self.running then
		local si, err = self:doCollect()
		if not si then return nil, nil, err end
		plan = R.render(cfg, si)
		U.append(probs, plan.problems)
	end
	if #probs > 0 then return probs end
	local warnings = {}
	if plan then
		local rep, err = self:applyPlan(plan)
		if err then
			self.logf("%s failed: %s; putting the previous config back", what, err)
			if self.cfg then
				local rep2, err2 = self:applyPlan(R.render(self.cfg, self.si))
				if err2 then self.logf("restore: %s", err2) else self:logReport("restored", rep2) end
			end
			return nil, nil, what .. " failed: " .. err
		end
		self.cfg = cfg
		self:logReport(what, rep)
		warnings = U.append(U.copy(plan.warnings), rep.warnings)
	end
	local ok, werr = self.sys:writeFile(self.paths.configFile, cfg:marshal())
	if not ok then return nil, nil, werr end
	if self.running then self:usbPass() end
	return nil, warnings
end

local errPending = "new settings are waiting for confirmation: keep them or roll them back first"

Ctl.usbLinkSave = locked(function(self, p)
	if self.pending then return nil, errPending end
	if type(p) ~= "table" or type(p.link) ~= "table" then return nil, "usb_link_save needs {link}" end
	local link, lerr = C.parseLink(p.link)
	if not link then return nil, lerr end
	local s = C.normalizeSerial(link.serial)
	if s ~= "" then link.serial = s end
	local cfg, err = self:fileConfig()
	if not cfg then return nil, err end
	local old = cfg:usbLink(link.id)
	old = old and old:clone() or nil
	local plugged = self.usb and self.usb:plugged(link.serial)
	if old and old.mode ~= link.mode and plugged then
		return nil, 'the direction changes with "Switch direction": the board is told first'
	end
	if cfg:group(link.id) then
		return { ok = false, problems = { { path = "usbLinks", message = link:label() .. ": internal id " .. link.id .. " is used by a network" } } }
	end
	cfg:setUsbLink(link)
	if type(p.reachFrom) == "table" then cfg:setReachFrom(link.id, p.reachFrom) end
	local probs, warnings, serr = self:saveConfigLocked(cfg, "USB link " .. link.id .. " saved")
	if serr then return nil, serr end
	if probs then return { ok = false, id = link.id, problems = probs } end
	local res = { ok = true, id = link.id, warnings = warnings }
	if self.running and plugged and link.enabled and link:isPhone() and old and old:isPhone() and C.addressingChanged(old, link) then
		local uerr = self.usb:setUp(link:clone())
		if uerr then
			res.warnings[#res.warnings + 1] = uerr
		else
			res.op = "Setting up the board with the new addresses"
		end
	end
	return res
end)

Ctl.usbLinkDelete = locked(function(self, id)
	if self.pending then return nil, errPending end
	local cfg, err = self:fileConfig()
	if not cfg then return nil, err end
	if not cfg:removeUsbLink(id) then return nil, ("there is no USB link %q"):format(id or "") end
	local probs, warnings, serr = self:saveConfigLocked(cfg, "USB link " .. id .. " deleted")
	if serr then return nil, serr end
	return { ok = probs == nil, id = id, problems = probs, warnings = warnings }
end)

-- saveLinkMode: the USB loop's callback once a board confirmed a new direction.
Ctl.saveLinkMode = locked(function(self, id, mode)
	local cfg, err = self:fileConfig()
	if not cfg then return err end
	local l = cfg:usbLink(id)
	if not l then return ("the USB link %s no longer exists"):format(id) end
	l.mode = mode
	local probs, _, serr = self:saveConfigLocked(cfg, "USB link " .. id .. " switched to " .. mode)
	if serr then return serr end
	if probs then return problemsError(probs) end
end)

local function linkProblems(cfg, l)
	local msgs = {}
	for _, p in ipairs(C.validate(cfg)) do
		if U.has(p.path, "usbLinks") or p.message:find(l:label(), 1, true) or p.message:find(l.id, 1, true) then
			msgs[#msgs + 1] = p.message
		end
	end
	if #msgs > 0 then return table.concat(msgs, "; ") end
end

Ctl.usbDirection = locked(function(self, id, mode)
	if self.pending then return nil, errPending end
	if mode ~= C.PHONE and mode ~= C.RC32 then return nil, ("mode must be %s or %s"):format(C.PHONE, C.RC32) end
	local cfg, err = self:fileConfig()
	if not cfg then return nil, err end
	local l = cfg:usbLink(id)
	if not l then return nil, ("there is no USB link %q"):format(id or "") end
	if not self.usb:plugged(l.serial) then return nil, ("the board of %s isn't on USB"):format(l:label()) end
	if l.mode == mode then return self:okOr(self.usb:setUp(l:clone())) end
	local target = l:clone()
	target.mode = mode
	cfg:setUsbLink(target)
	local perr = linkProblems(cfg, target)
	if perr then return nil, perr end
	return self:okOr(self.usb:direction(target))
end)

function Ctl:okOr(err)
	if err then return nil, err end
	return { ok = true }
end

function Ctl:routerSubnets()
	local out = {}
	for _, i in ipairs(self.si and self.si.interfaces or {}) do U.append(out, i.addrs or {}) end
	return out
end

Ctl.usbEnableNetworking = locked(function(self, serial, mode)
	local s = C.normalizeSerial(serial)
	if s == "" then return nil, ("'%s' is not a board serial number"):format(serial or "") end
	if not self.usb:plugged(s) then return nil, "that board isn't on USB" end
	local cfg, err = self:fileConfig()
	if not cfg then return nil, err end
	local existing = cfg:usbLinkBySerial(s)
	if not existing and #cfg.usbLinks >= C.MaxUsbLinks then return nil, ("at most %d USB links"):format(C.MaxUsbLinks) end
	if existing then existing = existing:clone() end
	return self:okOr(self.usb:enableNetworking(s, existing, cfg:suggestUsbLink(s, "", mode, self:routerSubnets())))
end)

function Ctl:addLinksLocked(links)
	local cfg, err = self:fileConfig()
	if not cfg then
		self.logf("usb: %s", err)
		return
	end
	local added = 0
	for _, l in ipairs(links) do
		if not cfg:usbLinkBySerial(l.serial) and #cfg.usbLinks < C.MaxUsbLinks then
			if cfg:idTaken(l.id) then l.id = cfg:nextUsbLinkId() end
			cfg:setUsbLink(l)
			local perr = linkProblems(cfg, l)
			if perr then
				self.logf("usb: the link for board %s was not added: %s", l.serial, perr)
				cfg:removeUsbLink(l.id)
			else
				added = added + 1
			end
		end
	end
	if added == 0 then return end
	local probs, _, serr = self:saveConfigLocked(cfg, "USB link added")
	if serr or probs then self.logf("usb: links not added: %s", serr or problemsError(probs)) end
end

Ctl.usbMoveSubnet = locked(function(self, id)
	local cfg, err = self:fileConfig()
	if not cfg then return nil, err end
	local l = cfg:usbLink(id)
	if not l then return nil, ("there is no USB link %q"):format(id or "") end
	if l:isPhone() then return nil, "only a board that is the router has its own subnet" end
	if not self.usb:plugged(l.serial) then return nil, ("the board of %s isn't on USB"):format(l:label()) end
	local k, ferr = self.usb:freeOctet(id)
	if not k then return nil, ferr end
	return self:okOr(self.usb:moveSubnet(l:clone(), k))
end)

Ctl.boardPasswordReset = locked(function(self, serial, password)
	local s = C.normalizeSerial(serial)
	if s == "" then return nil, ("'%s' is not a board serial number"):format(serial or "") end
	local key = s
	local cfg = self:fileConfig()
	if cfg then
		local l = cfg:usbLinkBySerial(s)
		if l then key = l.id end
	end
	return self:okOr(self.usb:resetPassword(s, key, password or ""))
end)

Ctl.usbDhcpEvent = locked(function(self, ev)
	if self.usb and self.usb:dhcp(ev) then self:usbPass() end
	return { ok = true }
end)

Ctl.usbHotplug = locked(function(self)
	self:usbPass()
	return { ok = true }
end)

Ctl.usbStatus = locked(function(self) return self.usb:status(self:statusConfig()) end)

Ctl.usbStatusLink = locked(function(self, id)
	if not id or id == "" then return nil end
	local cfg = self:statusConfig()
	return cfg and cfg:usbLink(id) or nil
end)

-- portHotplug attaches a VLAN port hostapd just created to its group's bridge.
Ctl.portHotplug = locked(function(self, action, dev)
	if action ~= "add" or type(dev) ~= "string" or not U.has(dev, "segap-") or not dev:find("-v", 1, true) then return { ok = true } end
	local p = self.engine.applied
	if not p then return { ok = true } end
	for _, port in ipairs(p.ports or {}) do
		if port.name == dev then
			if not self:exists("/sys/class/net/" .. port.bridge) then return { ok = true } end
			local err = self.engine:attach(port)
			if err then return nil, err end
			return { ok = true }
		end
	end
	return { ok = true }
end)

-- ---------------------------------------------------------------- the management server's changes (P5)

local function remoteErr(code, message, details) return { code = code, message = message, details = details } end
local function busyPending()
	return remoteErr("busy", "New settings are waiting for their confirmation on the router (LuCI's Save & Apply): keep them or roll them back first")
end
local function invalid(head, problems)
	return remoteErr("invalid", head .. ":\n" .. table.concat(problems, "\n"), json.arr(problems))
end

local function problemMessages(probs)
	local out, seen = {}, {}
	for _, p in ipairs(probs) do
		if not seen[p.message] then
			seen[p.message] = true
			out[#out + 1] = p.message
		end
	end
	return out
end

function Ctl:configRev()
	local data = self.sys:readFile(self.paths.configFile)
	return data and C.shaBytes(data) or ""
end

Ctl.remoteConfig = locked(function(self)
	local data, err = self:loadConfigFile()
	if not data then return nil, err end
	local v = compact(data)
	if v == nil then return nil, self.paths.configFile .. " is not valid JSON" end
	return v, C.shaBytes(data)
end)

function Ctl:appliedLocked(data)
	if not self.running then return true end
	local p = self.engine.applied
	return p ~= nil and p.configSha == C.shaBytes(data)
end

local function directionChanges(cur, cand)
	local out = {}
	for _, l in ipairs(cand.usbLinks) do
		local o = cur:usbLink(l.id)
		if o and o.mode ~= l.mode then
			out[#out + 1] = l:label() .. ": change the direction on the router (LuCI, HaLow (USB), Switch direction): the board is switched first"
		end
	end
	return out
end

function Ctl:remoteSaveLocked(cur, cand, rollbackS)
	local old = C.parse(cur)
	if old then
		local probs = directionChanges(old, cand)
		if #probs > 0 then return nil, invalid("The router refuses this config", probs) end
	end
	local data = cand:marshal()
	local res = {}
	if self.running then
		local ar, err = self:applyLocked({ config = json.decode(data), rollbackS = rollbackS })
		if not ar then return nil, remoteErr("failed", err) end
		if not ar.ok then return nil, invalid("The router refuses this config", problemMessages(ar.problems)) end
		res.token = ar.token
	else
		local cfg, plan, probs = self:prepare(data)
		if not cfg then return nil, remoteErr("failed", plan) end
		if #probs > 0 then return nil, invalid("The router refuses this config", problemMessages(probs)) end
		local ok, werr = self.sys:writeFile(self.paths.configFile, cfg:marshal())
		if not ok then return nil, remoteErr("failed", werr) end
		self.logf("config saved from the management server (SegAP is stopped: not applied)")
	end
	local saved, rerr = self.sys:readFile(self.paths.configFile)
	if not saved then return nil, rerr end
	res.config, res.rev, res.applied = compact(saved), C.shaBytes(saved), self:appliedLocked(saved)
	return res
end

Ctl.remotePut = locked(function(self, data, baseRev, rollbackS)
	if self.pending then return nil, busyPending() end
	local cur, err = self:loadConfigFile()
	if not cur then return nil, err end
	local rev = C.shaBytes(cur)
	-- an empty or damaged config.json (a power cut while it was written) is replaced by the server's
	if baseRev ~= rev and C.parse(cur) then
		return nil, remoteErr("conflict", "The config on the router changed since that revision",
			json.obj({ { "config", compact(cur) }, { "rev", rev } }))
	end
	local cand, perr = C.parse(data)
	if not cand then
		local p = "The config can't be read: " .. perr
		return nil, remoteErr("invalid", p, json.arr({ p }))
	end
	return self:remoteSaveLocked(cur, cand, rollbackS)
end)

-- remoteChange: change(cfg) returns the new config and whether it differs, or nil and the refusal's message.
Ctl.remoteChange = locked(function(self, change, rollbackS)
	if self.pending then return nil, busyPending() end
	local cur, err = self:loadConfigFile()
	if not cur then return nil, err end
	local cfg, perr = C.parse(cur)
	if not cfg then return nil, perr end
	local nextCfg, changed = change(cfg)
	if not nextCfg then return nil, remoteErr("invalid", changed, json.arr({ changed })) end
	if not changed then
		return { config = compact(cur), rev = C.shaBytes(cur), applied = self:appliedLocked(cur) }
	end
	return self:remoteSaveLocked(cur, nextCfg, rollbackS)
end)

Ctl.remoteStart = locked(function(self)
	if self.pending then return nil, busyPending() end
	local data, err = self:loadConfigFile()
	if not data then return nil, err end
	local cfg, plan, probs = self:prepare(data)
	if not cfg then return nil, remoteErr("failed", plan) end
	if #probs > 0 then return nil, invalid("Fix before starting", problemMessages(probs)) end
	local serr = self:startLocked()
	if serr then return nil, remoteErr("failed", serr, json.obj({ { "state", "FAILED" } })) end
	return "RUNNING"
end)

Ctl.remoteStop = locked(function(self)
	if self.pending then return nil, busyPending() end
	local err = self:stopLocked(true)
	if err then return nil, remoteErr("failed", err, json.obj({ { "state", "FAILED" } })) end
	return "STOPPED"
end)

function Ctl:engineState()
	if self.running then return "RUNNING", "" end
	if self.lastErr then return "FAILED", self.lastErr end
	return "STOPPED", ""
end

function Ctl:currentConfig() return self:statusConfig() end

function Ctl:pendingToken() return self.pending and self.pending.token or "" end

Ctl.radios = locked(function(self)
	if not self.si then self:doCollect() end
	return self.si and self.si.radios or {}
end)

M.Ctl = Ctl
return M
