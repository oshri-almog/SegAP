-- `segapd ctl status`: hostapd's get_clients, iwinfo, the dnsmasq leases and the bridges' forwarding tables.
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"

local M = {}
local null = json.null

function M.notRunning()
	return { running = false, state = "stopped", applied = "", pendingApply = false, groups = json.arr(), clients = json.arr(),
		radios = json.arr(), warnings = json.arr({ "segapd is not running" }) }
end

local function num(v)
	if type(v) == "number" and v == v then return v end
end

local function toint(v) return v and math.tointeger(v >= 0 and math.floor(v) or math.ceil(v)) end

-- parseGetClients reads `ubus call hostapd.<if> get_clients`.
function M.parseGetClients(text)
	local d, err = json.decode(text)
	if type(d) ~= "table" then return nil, "get_clients: " .. tostring(err) end
	local out = {}
	for mac, f in pairs(type(d.clients) == "table" and d.clients or {}) do
		local m = C.normalizeMAC(mac)
		if m and type(f) == "table" then
			local c = { mac = m, connectedSec = -1, authorized = true, vlanid = 0 }
			if type(f.authorized) == "boolean" then c.authorized = f.authorized end
			if num(f.vlanid) then c.vlanid = toint(f.vlanid) end
			local s = num(f.signal)
			if s and s ~= 0 then
				s = toint(s) & 0xffffffff
				if s >= 0x80000000 then s = s - 0x100000000 end
				if s <= 0 and s >= -120 then c.signal = s end
			end
			if num(f.connected_time) then c.connectedSec = toint(f.connected_time) end
			if type(f.bytes) == "table" then c.rxBytes, c.txBytes = toint(num(f.bytes.rx)), toint(num(f.bytes.tx)) end
			if type(f.rate) == "table" then c.rxRate, c.txRate = toint(num(f.rate.rx)), toint(num(f.rate.tx)) end
			out[#out + 1] = c
		end
	end
	table.sort(out, function(a, b) return a.mac < b.mac end)
	return out
end

-- parseAssoclist reads iwinfo's assoclist.
function M.parseAssoclist(text)
	local out, cur = {}, nil
	for _, line in ipairs(U.split(text or "", "\n")) do
		local t = U.trim(line)
		local mac, sig = t:match("^(%x%x:%x%x:%x%x:%x%x:%x%x:%x%x)%s+(%-?%d+)%s*dBm")
		if mac then
			cur = { mac = C.normalizeMAC(mac) }
			local s = tonumber(sig)
			if s and s < 0 then cur.signal = s end
			out[cur.mac] = cur
		elseif cur then
			local dir, rate = t:match("^(RX):%s*([%d.]+)%s*MBit/s")
			if not dir then dir, rate = t:match("^(TX):%s*([%d.]+)%s*MBit/s") end
			local f = rate and tonumber(rate)
			if f then
				local kbps = math.floor(f * 1000 + 0.5)
				if dir == "RX" then cur.rxRate = kbps else cur.txRate = kbps end
			end
		end
	end
	return out
end

function M.parseIwinfoChannel(text)
	return tonumber((text or ""):match("Channel:%s*(%d+)")) or 0
end

-- parseBrforward reads the binary brforward file (16-byte __fdb_entry records).
function M.parseBrforward(data)
	local out = {}
	for i = 1, #data - 15, 16 do
		local b = { data:byte(i, i + 15) }
		out[#out + 1] = { mac = ("%02x:%02x:%02x:%02x:%02x:%02x"):format(b[1], b[2], b[3], b[4], b[5], b[6]),
			port = b[7] | (b[13] << 8), ["local"] = b[8] ~= 0 }
	end
	return out
end

local function bestLease(leases, mac, g)
	local function inGroup(l)
		if not g then return false end
		local v = C.parseIPv4(l.ip)
		local n, p = C.parseCIDR(g.subnet)
		return v and n and C.inSubnet(v, n, p)
	end
	local best
	for _, l in ipairs(leases or {}) do
		if l.mac == mac then
			if not best then
				best = l
			elseif inGroup(l) and not inGroup(best) then
				best = l
			elseif inGroup(l) == inGroup(best) and l.expiry > best.expiry then
				best = l
			end
		end
	end
	return best
end

local function uplinkUp(si, uplink)
	if not si then return false end
	if uplink == "auto" or uplink == "" then
		for _, i in ipairs(si.interfaces or {}) do
			if i.up and i.default then return true end
		end
		return false
	end
	for _, i in ipairs(si.interfaces or {}) do
		if i.name == uplink then return i.up and (i.device or "") ~= "" end
	end
	return false
end

local function orNull(v) if v == nil then return null end return v end

-- build makes the status from what the controller gathered.
function M.build(inp)
	local st = { running = inp.running, state = inp.state, error = (inp.error or "") ~= "" and inp.error or nil,
		applied = inp.applied or "", pendingApply = inp.pending == true, groups = json.arr(), clients = json.arr(),
		radios = json.arr(), warnings = json.arr(), usb = inp.usb, edition = "lite", acl = inp.acl }
	local p = inp.plan or { groups = {}, bands = {}, warnings = {} }
	local byIndex, byBridge = {}, {}
	for _, g in ipairs(p.groups or {}) do
		byIndex[g.index] = g
		byBridge[g.bridge] = g
	end
	local function groupOfIP(ip)
		local v = C.parseIPv4(ip)
		if not v then return nil end
		for _, g in ipairs(p.groups or {}) do
			local n, pfx = C.parseCIDR(g.subnet)
			if n and C.inSubnet(v, n, pfx) then return g end
		end
	end
	local count = {}
	for _, band in ipairs(p.bands or {}) do
		for _, c in ipairs((inp.apClients or {})[band.band] or {}) do
			if c.authorized then
				local g = byIndex[c.vlanid] or byBridge[(inp.fdb or {})[c.mac] or ""]
				local lease = bestLease(inp.leases, c.mac, g)
				if not g and lease then g = groupOfIP(lease.ip) end
				local cl = { mac = c.mac, band = band.band, rssi = c.signal, txRate = c.txRate, rxRate = c.rxRate,
					txBytes = c.txBytes, rxBytes = c.rxBytes, connectedSec = c.connectedSec, group = "", ip = "", hostname = "" }
				local a = (inp.assoc or {})[c.mac]
				if a then
					cl.rssi = cl.rssi or a.signal
					cl.txRate = cl.txRate or a.txRate
					cl.rxRate = cl.rxRate or a.rxRate
				end
				if cl.connectedSec < 0 then cl.connectedSec = inp.firstSeen and inp.firstSeen(c.mac) or 0 end
				if g then
					cl.group = g.id
					count[g.id] = (count[g.id] or 0) + 1
				end
				if lease then cl.ip, cl.hostname = lease.ip, lease.hostname end
				st.clients[#st.clients + 1] = cl
			end
		end
	end
	table.sort(st.clients, function(a, b)
		if a.group ~= b.group then return a.group < b.group end
		return a.mac < b.mac
	end)
	for _, cl in ipairs(st.clients) do
		st.clients[_] = json.obj({ { "mac", cl.mac }, { "group", cl.group }, { "ip", cl.ip }, { "hostname", cl.hostname },
			{ "band", cl.band }, { "rssi", orNull(cl.rssi) }, { "txRate", orNull(cl.txRate) }, { "rxRate", orNull(cl.rxRate) },
			{ "txBytes", orNull(cl.txBytes) }, { "rxBytes", orNull(cl.rxBytes) }, { "connectedSec", cl.connectedSec } })
	end
	for _, g in ipairs(p.groups or {}) do
		local why = (inp.open or {})[g.bridge]
		st.groups[#st.groups + 1] = json.obj({ { "id", g.id }, { "name", g.name }, { "bridge", g.bridge },
			{ "up", (inp.bridgeUp or {})[g.bridge] == true }, { "clients", count[g.id] or 0 }, { "subnet", g.subnet },
			{ "uplink", g.uplink }, { "uplinkUp", uplinkUp(inp.sysinfo, g.uplink) },
			{ "notSeparated", why and true or nil }, { "tailnet", g.tailnet or nil } })
		if why then
			st.warnings[#st.warnings + 1] = ("%s: its devices are not kept apart: those on the same Wi-Fi band can reach " ..
				"each other although \"Devices can see each other\" is off. Reason: %s"):format(g.name, why)
		end
	end
	for _, b in ipairs(p.bands or {}) do
		local up = (inp.apUp or {})[b.band] == true
		st.radios[#st.radios + 1] = json.obj({ { "radio", b.radio }, { "band", b.band }, { "channel", (inp.channels or {})[b.band] or 0 },
			{ "sharedWithUplink", b.shared == true }, { "up", up } })
		if inp.running and not up then
			st.warnings[#st.warnings + 1] = ("SegAP's %s access point (%s on %s) is not up"):format(b.band, b.ifname, b.radio)
		end
	end
	U.append(st.warnings, p.warnings or {})
	U.append(st.warnings, inp.warnings or {})
	return st
end

-- aclJSON is the access policy's report ({rev, rules, applied, skipped, error}, server/ACCESS-POLICY.md).
function M.aclJSON(a)
	if not a then return nil end
	return json.obj({ { "rev", a.rev or "" }, { "rules", a.rules or 0 }, { "applied", a.applied == true },
		{ "skipped", json.arr(U.copy(a.skipped or {})) }, { "error", a.error or "" } })
end

-- toJSON orders a status as the Go edition writes it.
function M.toJSON(st)
	return json.obj({ { "running", st.running == true }, { "state", st.state }, { "error", st.error }, { "edition", "lite" },
		{ "applied", st.applied or "" }, { "pendingApply", st.pendingApply == true }, { "groups", st.groups },
		{ "clients", st.clients }, { "radios", st.radios }, { "warnings", st.warnings }, { "usb", st.usb },
		{ "acl", M.aclJSON(st.acl) } })
end

return M
