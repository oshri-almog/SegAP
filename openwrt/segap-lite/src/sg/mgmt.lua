-- The management agent (P5): enrollment with a SegAP management server, the WebSocket to it (backoff to 300 s),
-- telemetry every intervalS (and while offline: kept, sent later as tel.batch), events, and the requests the
-- lite edition handles. The protocol is the phone's (server/PROTOCOL.md) with the router additions: platform
-- "openwrt", caps without "tailscale-nodes", `ts: []` in every tel, config.put refusals as code "invalid" with
-- details = a list of strings.
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local B = require "sg.board"
local WS = require "sg.ws"
local R = require "sg.relay"
local collect = require "sg.collect"

local M = {}
local null = json.null

M.Proto = 1
-- "node.sign": node.http passes X-HLR-Auth through and returns the X-HLR-* answer headers (HaLowRouter signed management).
-- HaLowRouter 1.10 (sg.relay): "node.tunnel", "node.confirm", "node.blob".
-- "acl": the access policy's share (the config key acl) is enforced, and tel carries what was applied. "addressing": the
-- config key addressing is kept and new networks take their subnet from its block. "radio.auto24": channel 0 (automatic)
-- and keepWidth24 (the width as the radio is set) on 2.4 GHz.
M.Caps = { "config", "hotspot", "rc32", "node.http", "diag.ping", "logs", "location", "watch", "node.sign", "node.tunnel", "node.confirm",
	"node.blob", "openwrt", "usb-boards", "uplinks", "acl", "addressing", "radio.auto24" }
M.RemovedMessage = "This router was removed from the management server: enroll it again"
local DefaultIntervalS, DefaultWatchIntervalS, DefaultReqTimeoutMs = 60, 5, 15000
local MaxBatchItems, MaxBatchBytes = 300, 1000000
local telWindowMs, telKeepMs, telMaxBytes = 300000, 86400000, 1024 * 1024
local MaxRelayBody = 256 * 1024

function M.defaultPaths() return { settings = "/etc/segap/mgmt.json", seq = "/etc/segap/mgmt-seq" } end

local function clip(s, n) return U.clip(s or "", n) end
local function strOrNil(s, n)
	s = clip(s, n)
	if s == "" then return nil end
	return s
end

-- ---------------------------------------------------------------- addresses (the app's MgmtUrls)

function M.normalizeURL(input)
	local t = U.trim(input or "")
	if t == "" or t:find("%s") then return "" end
	if not t:match("^%a[%w+.-]*://") then t = "https://" .. t end
	local scheme, rest = t:match("^(%a[%w+.-]*)://(.*)$")
	scheme = scheme:lower()
	if scheme ~= "http" and scheme ~= "https" then return "" end
	local auth, path = rest:match("^([^/?#]*)([^?#]*)")
	if not auth or auth == "" or auth:find("@", 1, true) then return "" end
	local host, port = auth:match("^%[(.-)%]:?(%d*)$")
	local v6 = host ~= nil
	if not host then host, port = auth:match("^([^:]*):?(%d*)$") end
	if not host or host == "" then return "" end
	host = host:lower()
	if v6 then host = "[" .. host .. "]" end
	if port ~= "" then
		local n = tonumber(port)
		if not n or n < 1 or n > 65535 then return "" end
		if not ((scheme == "https" and n == 443) or (scheme == "http" and n == 80)) then host = host .. ":" .. n end
	end
	return scheme .. "://" .. host .. (path:gsub("/+$", ""))
end

function M.hostOf(base)
	local h = (base or ""):match("^%a[%w+.-]*://%[?([^/%]:]+)")
	return h or base
end

local function urlDecode(s) return (s:gsub("+", " "):gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end)) end

function M.parseDeepLink(link)
	local t = U.trim(link or "")
	local scheme, host, path, query = t:match("^(%a+)://([^/?#]*)([^?#]*)%??([^#]*)")
	if not scheme or scheme:lower() ~= "segap" or host:lower() ~= "mgmt" or path:gsub("/+$", "") ~= "/enroll" then
		return nil, "that is not a SegAP enrollment link (segap://mgmt/enroll?u=...&c=...)"
	end
	local q = {}
	for k, v in query:gmatch("([^&=]+)=([^&]*)") do q[urlDecode(k)] = urlDecode(v) end
	local u, c = M.normalizeURL(q.u), U.trim(q.c or "")
	if u == "" or #c < 4 or #c > 64 then return nil, "the enrollment link lacks the server's address or the code" end
	return u, c
end

-- ---------------------------------------------------------------- settings, report numbers, the offline buffer

local function loadSettings(sys, file)
	local data = sys:readFile(file)
	local s = data and json.decode(data)
	if type(s) ~= "table" then return nil end
	local out = { serverUrl = s.serverUrl, deviceId = s.deviceId, token = s.token, serverName = s.serverName,
		deviceName = s.deviceName, enabled = s.enabled ~= false, removed = s.removed == true }
	for _, k in ipairs({ "serverUrl", "deviceId", "token" }) do
		if type(out[k]) ~= "string" or U.trim(out[k]) == "" then return nil end
	end
	return out
end

local function saveSettings(sys, file, s)
	local o = json.obj({ { "serverUrl", s.serverUrl }, { "deviceId", s.deviceId }, { "token", s.token },
		{ "serverName", (s.serverName or "") ~= "" and s.serverName or nil }, { "deviceName", (s.deviceName or "") ~= "" and s.deviceName or nil },
		{ "enabled", s.enabled == true }, { "removed", s.removed or nil } })
	return sys:writeFile(file, json.encode(o, "  ") .. "\n", "0600")
end

-- telBuffer keeps reports while the server can't be reached: 24 h, one per 5-minute window, at most 1 MB (RAM).
function M.telBuffer(now)
	local b = { items = {} }
	function b.prune()
		local oldest = (now() - telKeepMs + telWindowMs - 1) // telWindowMs
		local kept, total = {}, 0
		for _, it in ipairs(b.items) do
			if it.window >= oldest then
				kept[#kept + 1] = it
				total = total + #it.text
			end
		end
		while #kept > 0 and (#kept > telKeepMs // telWindowMs or total > telMaxBytes) do
			total = total - #kept[1].text
			table.remove(kept, 1)
		end
		b.items = kept
	end
	function b.add(text, timeMs)
		local w = timeMs // telWindowMs
		local kept = {}
		for _, it in ipairs(b.items) do
			if it.window ~= w then kept[#kept + 1] = it end
		end
		kept[#kept + 1] = { window = w, text = text }
		b.items = kept
		b.prune()
	end
	function b.list()
		b.prune()
		local out = {}
		for i, it in ipairs(b.items) do out[i] = it.text end
		return out
	end
	function b.removeFirst(n)
		for _ = 1, math.min(n, #b.items) do table.remove(b.items, 1) end
	end
	function b.clear() b.items = {} end
	return b
end

-- batchRanges splits reports (sizes, oldest first) into tel.batch messages: {start, end} (1-based, inclusive).
function M.batchRanges(sizes, maxItems, maxBytes)
	local out, start, bytes = {}, 1, 0
	for i, sz in ipairs(sizes) do
		local n = i - start
		if n > 0 and (n >= maxItems or bytes + sz > maxBytes) then
			out[#out + 1] = { start, i - 1 }
			start, bytes = i, 0
		end
		bytes = bytes + sz
	end
	if start <= #sizes then out[#out + 1] = { start, #sizes } end
	return out
end

-- delayFor is the wait after attempt failures: 2 s doubling, at most 300 s, +-20 %.
function M.delayFor(attempt, r)
	attempt = math.max(0, math.min(attempt, 20))
	local base = math.min(2 * (1 << attempt), 300)
	r = math.max(0, math.min(r, 1))
	return math.min(base * (0.8 + 0.4 * r), 300)
end

-- ---------------------------------------------------------------- messages

function M.deviceJSON(d, version, withApp)
	local o = json.obj({ { "platform", "openwrt" }, { "name", strOrNil(d.name, 80) }, { "model", strOrNil(d.model, 80) },
		{ "os", strOrNil(d.os, 120) }, { "arch", strOrNil(d.arch, 40) }, { "mac", strOrNil(d.mac, 17) } })
	if withApp then
		json.set(o, "appVersion", clip(version, 20))
		json.set(o, "appCode", 0)
	end
	return o
end

function M.hello(time, d, version, rev)
	return json.encode(json.obj({ { "t", "hello" }, { "proto", M.Proto }, { "time", time },
		{ "app", json.obj({ { "version", clip(version, 20) }, { "code", 0 } }) }, { "device", M.deviceJSON(d, version, false) },
		{ "caps", json.arr(U.copy(M.Caps)) }, { "configRev", rev ~= "" and rev or null } }))
end

function M.res(id, data)
	return json.encode(json.obj({ { "t", "res" }, { "id", id }, { "ok", true }, { "data", data or json.obj() } }))
end

function M.resError(id, code, message, details)
	return json.encode(json.obj({ { "t", "res" }, { "id", id }, { "ok", false }, { "error", json.obj({ { "code", code },
		{ "message", clip(message, 4000) }, { "details", details } }) } }))
end

function M.evt(time, kind, data)
	return json.encode(json.obj({ { "t", "evt" }, { "time", time }, { "kind", kind }, { "data", data } }))
end

function M.parseWelcome(o)
	local w = { deviceId = o.deviceId, name = type(o.name) == "string" and o.name or "", intervalS = DefaultIntervalS,
		watchIntervalS = DefaultWatchIntervalS }
	local t = type(o.telemetry) == "table" and o.telemetry or {}
	if type(t.intervalS) == "number" and t.intervalS >= 5 and t.intervalS <= 3600 then w.intervalS = math.floor(t.intervalS) end
	if type(t.watchIntervalS) == "number" and t.watchIntervalS >= 1 and t.watchIntervalS <= 60 then
		w.watchIntervalS = math.floor(t.watchIntervalS)
	end
	return w
end

function M.parseReq(o)
	local id = o.id
	if type(id) == "number" then id = U.tostr(id) end
	if type(id) ~= "string" or id == "" or #id > 64 then return nil end
	local r = { id = id, op = type(o.op) == "string" and o.op or "", args = type(o.args) == "table" and o.args or {},
		timeoutMs = DefaultReqTimeoutMs }
	if type(o.timeoutMs) == "number" and o.timeoutMs > 0 then r.timeoutMs = o.timeoutMs end
	return r
end

function M.enrollError(code, body)
	local o = json.decode(body or "")
	local msg = ""
	if type(o) == "table" then msg = U.trim(type(o.message) == "string" and o.message or (type(o.error) == "string" and o.error or "")) end
	msg = clip(msg, 200)
	if code == 403 then return "The server doesn't accept this code: it is unknown, already used or expired. Create a new one on the server." end
	if code == 429 then return "Too many attempts. Wait a few minutes, then try again." end
	if code == 400 then
		return msg ~= "" and ("The server refused the request: " .. msg) or "The server refused the request (HTTP 400)"
	end
	if code == 404 then return "No SegAP management server at this address (HTTP 404)" end
	return "The server answered HTTP " .. code .. (msg ~= "" and (": " .. msg) or "")
end

function M.connectProblem(err, kind, serverURL, connected)
	local host = M.hostOf(serverURL)
	local e = tostring(err or "")
	if kind == "dns" then
		return "Can't find " .. host .. ". The server is reachable only over Tailscale: check the router's own Tailscale and its DNS"
	end
	if connected and e == "timeout" then return "The connection went silent" end
	if kind == "tls" then
		local msg = "The secure connection to " .. host .. " failed: " .. e
		if e:lower():find("expire") or e:lower():find("not yet valid") then
			msg = msg .. " (is the router's clock right? it says " .. os.date("!%Y-%m-%d %H:%M") .. " UTC)"
		end
		return clip(msg, 400)
	end
	if kind == "connect" or e:find("refused") or e:find("unreachable") or e == "timeout" then
		if not connected then return "Can't reach " .. host .. ". The server is reachable only over Tailscale: check the router's own Tailscale" end
	end
	if connected then return "The connection was lost" end
	return clip("Can't reach " .. host .. ": " .. e, 400)
end

-- ---------------------------------------------------------------- request arguments

local function opErr(code, message, details) return { code = code, message = message, details = details } end
local function invalid(fmt, ...) return opErr("invalid", fmt:format(...)) end

local function argString(a, k)
	if type(a[k]) ~= "string" or U.trim(a[k]) == "" then return nil, invalid("%s is missing", k) end
	return a[k]
end

local function argInt(a, k, lo, hi, def)
	local v = a[k]
	if v == nil or v == null then
		if def < 0 then return nil, invalid("%s is missing", k) end
		return def
	end
	if type(v) ~= "number" then return nil, invalid("%s must be a number", k) end
	if v ~= math.floor(v) or v < lo or v > hi then return nil, invalid("%s must be %d-%d", k, lo, hi) end
	return math.tointeger(v)
end

function M.pingTargetOK(t)
	if B.canonicalIPv4(t) then return true end
	if #t > 253 or t == "" then return false end
	for label in (t:gsub("%.$", "") .. "."):gmatch("([^.]*)%.") do
		if not label:match("^[A-Za-z0-9]$") and not label:match("^[A-Za-z0-9][A-Za-z0-9%-]*[A-Za-z0-9]$") or #label > 63 then
			return false
		end
	end
	return true
end

function M.pingResult(out, count)
	local sent, received = out:match("(%d+) packets transmitted, (%d+) ")
	sent, received = tonumber(sent), tonumber(received)
	if not sent then
		local n = 0
		for _ in out:gmatch("bytes from [^\n]*time[=<][%d.]+ ?ms") do n = n + 1 end
		received, sent = n, math.max(count, n)
		if n == 0 then sent = 0 end
	end
	local mn, avg, mx = out:match("min/avg/max[%w/]* = ([%d.]+)/([%d.]+)/([%d.]+)")
	local function ms(s)
		local f = tonumber(s)
		if not f then return null end
		return math.floor(f * 1000 + 0.5) / 1000
	end
	local loss = 100.0
	if sent > 0 then loss = math.floor(math.max(sent - received, 0) * 1000 / sent + 0.5) / 10 end
	if #out > 16000 then out = out:sub(-16000) end
	return json.obj({ { "sent", sent }, { "received", received }, { "lossPct", loss }, { "rttMinMs", ms(mn) },
		{ "rttAvgMs", ms(avg) }, { "rttMaxMs", ms(mx) }, { "output", out } })
end

function M.relayPathOK(p)
	if type(p) ~= "string" or not U.has(p, "/api/") or #p > 200 or not p:match("^/api/[A-Za-z0-9._~%-/]*$") then return false end
	local segs = U.split(p:sub(2), "/")
	for i, s in ipairs(segs) do
		if s == "." or s == ".." or (s == "" and i < #segs) then return false end
	end
	return true
end

-- AuthHeader is HaLowRouter's signed-management header: the only request header the server may pass through
-- node.http (docs/MGMT.md in the firmware repo). The dangerous paths wipe or strand a unit: relayed only when the
-- server marks the call dangerous.
M.AuthHeader = "X-HLR-Auth"
local dangerous = { ["/api/factory"] = true, ["/api/usb/flashmode"] = true, ["/api/mgmt/unpair"] = true }
function M.isDangerousPath(p)
	return dangerous[((p or ""):gsub("/+$", "")):lower()] == true
end

local function printable(s, max)
	return type(s) == "string" and s ~= "" and #s <= max and not s:find("[^\32-\126]")
end

-- replyHeaders: the answer's X-HLR-* headers (names in lower case from the board's reply), X-HLR-RSig and
-- X-HLR-Next under those names, others in lower case; at most 16, printable values up to 1024.
function M.replyHeaders(h)
	local out, n = json.obj(), 0
	for _, k in ipairs(U.keys(h or {})) do
		local lower, v = k:lower(), U.trim(tostring(h[k]))
		if lower:sub(1, 6) == "x-hlr-" and n < 16 and #v <= 1024 and not v:find("[^\32-\126]") then
			if lower == "x-hlr-rsig" then lower = "X-HLR-RSig" elseif lower == "x-hlr-next" then lower = "X-HLR-Next" end
			json.set(out, lower, v)
			n = n + 1
		end
	end
	return out
end

local function qesc(s)
	return (s:gsub("[^A-Za-z0-9%-._~]", function(c) return ("%%%02X"):format(c:byte()) end))
end

local function ctrl(s) return s:find("%c") ~= nil end

function M.parseRelay(a, reqTimeoutS)
	local t = a.target
	if type(t) ~= "table" or json.isarr(t) then return nil, invalid("target is missing") end
	local r = { port = 80, method = "GET" }
	if t.via ~= nil and t.via ~= null then
		-- a tunnel (PROTOCOL.md "Tunnels"): the via unit decides what it reaches, so the routed-set rule doesn't apply
		local v = t.via
		if type(v) ~= "table" or json.isarr(v) then return nil, invalid("target.via must be {serial, port, token}") end
		local serial = C.normalizeSerial(type(v.serial) == "string" and v.serial or "")
		if serial == "" then return nil, invalid("target.via.serial is not an RC32 serial number") end
		if type(v.port) ~= "number" or v.port ~= math.floor(v.port) or v.port < 1 or v.port > 65535 then
			return nil, invalid("target.via.port must be 1-65535")
		end
		if not R.tokenOK(v.token) then return nil, invalid("target.via.token must be 32 lowercase hex digits") end
		r.via = { serial = serial, port = math.tointeger(v.port), token = v.token }
		r.ip = type(t.ip) == "string" and t.ip or ""
		if not B.canonicalIPv4(r.ip) or not C.isPrivate(C.parseIPv4(r.ip)) then return nil, invalid("target.ip must be a private IPv4 address") end
		if t.port ~= nil and t.port ~= null and t.port ~= 80 then return nil, invalid("target.port must be 80 through a tunnel") end
	elseif t.serial ~= nil then
		r.serial = C.normalizeSerial(type(t.serial) == "string" and t.serial or "")
		if r.serial == "" then return nil, invalid("target.serial is not an RC32 serial number") end
	elseif t.ip ~= nil then
		r.ip = type(t.ip) == "string" and t.ip or ""
		if not B.canonicalIPv4(r.ip) then return nil, invalid("target.ip must be an IPv4 address") end
		if t.port ~= nil and t.port ~= null then
			if type(t.port) ~= "number" or t.port ~= math.floor(t.port) or t.port < 1 or t.port > 65535 then
				return nil, invalid("target.port must be 1-65535")
			end
			r.port = math.tointeger(t.port)
		end
	else
		return nil, invalid("target needs serial or ip")
	end
	if a.method ~= nil then r.method = (type(a.method) == "string" and a.method or ""):upper() end
	if r.method ~= "GET" and r.method ~= "POST" then return nil, invalid("method must be GET or POST") end
	r.path = a.path
	if not M.relayPathOK(r.path) then return nil, invalid("path must be an /api/ path") end
	if a.query ~= nil and a.query ~= null then
		if type(a.query) ~= "table" or json.isarr(a.query) then return nil, invalid("query must be an object") end
		local parts, n = {}, 0
		for _, k in ipairs(U.keys(a.query)) do
			n = n + 1
			local x = a.query[k]
			local s
			if type(x) == "string" then s = x elseif type(x) == "number" then s = U.tostr(x) elseif type(x) == "boolean" then s = tostring(x)
			else return nil, invalid("query.%s must be a string", k) end
			if k == "" or #k > 64 or #s > 1024 then return nil, invalid("query parameter too long") end
			parts[#parts + 1] = qesc(k) .. "=" .. qesc(s)
		end
		if n > 32 then return nil, invalid("at most %d query parameters", 32) end
		r.query = table.concat(parts, "&")
	end
	if a.bodyBlob ~= nil and a.bodyBlob ~= null then
		local ref, berr = R.parseBlobRef(a.bodyBlob)
		if not ref then return nil, berr end
		if r.method ~= "POST" or r.path ~= "/api/ota" then return nil, invalid("bodyBlob goes only with POST /api/ota") end
		if a.body ~= nil and a.body ~= null then return nil, invalid("bodyBlob goes instead of body") end
		r.blob = ref
	end
	if a.body ~= nil and a.body ~= null then
		if type(a.body) ~= "string" then return nil, invalid("body must be a string") end
		if #a.body > MaxRelayBody then return nil, invalid("body is larger than 256 KB") end
		r.body = a.body
	end
	if a.contentType ~= nil and a.contentType ~= null then
		r.contentType = type(a.contentType) == "string" and a.contentType or ""
		if #r.contentType > 100 or ctrl(r.contentType) then return nil, invalid("contentType is not valid") end
	end
	if a.auth ~= nil and a.auth ~= null then
		local au = a.auth
		local u, p = type(au) == "table" and au.user, type(au) == "table" and au.pass
		if type(u) ~= "string" then u = "" end
		if type(p) ~= "string" then p = "" end
		if type(au) ~= "table" or u:find(":", 1, true) or #u > 64 or #p > 128 or ctrl(u .. p) then
			return nil, invalid("auth is not valid")
		end
		r.auth = { u, p }
	end
	r.timeout = 10
	if a.timeoutMs ~= nil then
		if type(a.timeoutMs) ~= "number" or a.timeoutMs <= 0 then return nil, invalid("timeoutMs must be positive") end
		r.timeout = a.timeoutMs / 1000
	end
	r.timeout = math.max(1, math.min(r.timeout, r.blob and 300 or 60, reqTimeoutS - 1))
	if a.headers ~= nil and a.headers ~= null then
		if type(a.headers) ~= "table" or json.isarr(a.headers) then return nil, invalid("headers must be an object") end
		local n = 0
		for _, k in ipairs(U.keys(a.headers)) do
			if type(k) ~= "string" or k:lower() ~= M.AuthHeader:lower() then
				return nil, invalid("headers.%s isn't passed on (only %s)", clip(tostring(k), 64), M.AuthHeader)
			end
			n = n + 1
			if not printable(a.headers[k], 512) then return nil, invalid("headers.%s is not valid", M.AuthHeader) end
			r.authHeader = a.headers[k]
		end
		if n > 1 then return nil, invalid("headers.%s is given twice", M.AuthHeader) end
	end
	if r.via and not r.authHeader then return nil, invalid("a request through a tunnel must carry %s", M.AuthHeader) end
	if r.blob and not r.authHeader then return nil, invalid("an upload with bodyBlob must carry %s", M.AuthHeader) end
	if r.authHeader and r.auth then return nil, invalid("auth (Basic) can't go with a signed request (%s)", M.AuthHeader) end
	if a.dangerous ~= nil and a.dangerous ~= null then
		if type(a.dangerous) ~= "boolean" then return nil, invalid("dangerous must be true or false") end
		r.dangerous = a.dangerous
	end
	if M.isDangerousPath(r.path) and not r.dangerous then
		return nil, opErr("forbidden", r.path .. " is refused unless the server marks the call dangerous")
	end
	return r
end

local function inCIDR(ip, cidr)
	local v = C.parseIPv4(ip)
	local n, p = C.parseCIDR(cidr or "")
	return v and n and C.inSubnet(v, n, p)
end

function M.resolveRelay(r, boards)
	if r.serial then
		for _, b in ipairs(boards) do
			if b.serial == r.serial then
				if not b.up or not B.canonicalIPv4(b.peer or "") then
					return nil, opErr("unavailable", "The board " .. r.serial .. " isn't up on its USB link (not plugged in, or not answering)")
				end
				return b.peer, 80, b.serial
			end
		end
		return nil, opErr("unavailable", "No USB link on this router has the board " .. r.serial)
	end
	local v = C.parseIPv4(r.ip)
	if not C.isPrivate(v) then return nil, opErr("forbidden", r.ip .. " is not a private address") end
	for _, b in ipairs(boards) do
		if b.up and b.ownIP == r.ip then return nil, opErr("forbidden", r.ip .. " is this router") end
	end
	for _, b in ipairs(boards) do
		-- the board's own address: its saved login on port 80 only
		if b.up and b.peer == r.ip then return r.ip, r.port, r.port == 80 and b.serial or "" end
	end
	-- inside a link's subnet or a network segap-lite routes behind the board now (never what a board merely lists)
	for _, b in ipairs(boards) do
		if b.up then
			local ok = inCIDR(r.ip, b.subnet)
			for _, s in ipairs(b.remotes or {}) do ok = ok or inCIDR(r.ip, s) end
			if ok then return r.ip, r.port, "" end
		end
	end
	return nil, opErr("forbidden", r.ip .. " isn't on one of this router's board links or the networks routed behind them")
end

-- resolveTarget is resolveRelay with tunnel targets: {host, port, loginSerial} or {host, port, via, peer}. The via
-- board must be on one of the router's USB links (else invalid) and up (else unavailable, details.tunnel "via").
function M.resolveTarget(r, boards)
	if not r.via then
		local host, port, login = M.resolveRelay(r, boards)
		if not host then return nil, port end
		return { host = host, port = port, loginSerial = login }
	end
	for _, b in ipairs(boards) do
		if b.serial == r.via.serial then
			if not b.up or not B.canonicalIPv4(b.peer or "") then
				return nil, opErr("unavailable", "The tunnel unit " .. r.via.serial .. " isn't up on its USB link (not plugged in, or not answering)",
					R.tunnelDetails("via"))
			end
			return { host = r.ip, port = r.port, via = r.via, peer = b.peer }
		end
	end
	return nil, invalid("target.via.serial: no USB link on this router has the board %s", r.via.serial)
end

local function isText(ct, body)
	local t = U.trim((ct or ""):match("^[^;]*")):lower()
	local textual = t == "" or U.has(t, "text/") or t == "application/json" or U.ends(t, "+json") or t == "application/xml" or
		U.ends(t, "+xml") or t == "application/javascript" or t == "application/x-www-form-urlencoded"
	return textual and utf8.len(body) ~= nil and not body:find("%z")
end

function M.relayResult(status, ct, body, headers)
	local o = json.obj({ { "status", status }, { "contentType", (ct or "") ~= "" and ct or null } })
	if isText(ct, body) then json.set(o, "body", body) else json.set(o, "bodyB64", U.b64(body)) end
	json.set(o, "headers", M.replyHeaders(headers))
	return o
end

-- ---------------------------------------------------------------- telemetry

local function isUplink(i)
	local n = i.name or ""
	if n == "" or n == "lan" or n == "loopback" or U.has(n, "segap") or U.has(n, "tailscale") or U.has(n, "guest") then return false end
	if i.default then return true end
	return n == "wan" or n == "wwan" or n == "tethering" or U.has(n, "modem") or U.has(n, "wan")
end

-- rateTracker turns the clients' byte counters into bytes per second (the app's RateTracker).
function M.rateTracker()
	local samples = {}
	return function(nowMs, clients)
		local out, seen = {}, {}
		for _, c in ipairs(clients) do
			seen[c.mac] = true
			if c.rxBytes and c.rxBytes ~= null and c.txBytes and c.txBytes ~= null then
				local up, down = c.rxBytes, c.txBytes
				local prev = samples[c.mac]
				local dt = prev and nowMs - prev.at
				if prev and dt >= 0 and dt < 1500 then
					out[c.mac] = prev.rates
				else
					local rates = { 0, 0 }
					if prev and dt >= 1500 and dt <= 900000 and up >= prev.up and down >= prev.down then
						rates = { (up - prev.up) * 1000 // dt, (down - prev.down) * 1000 // dt }
					end
					samples[c.mac] = { at = nowMs, up = up, down = down, rates = rates }
					out[c.mac] = rates
				end
			end
		end
		for mac in pairs(samples) do
			if not seen[mac] then samples[mac] = nil end
		end
		return out
	end
end

local function engineState(st)
	return ({ running = "RUNNING", stopped = "STOPPED", error = "FAILED" })[st.state or ""] or "UNKNOWN"
end

-- buildTel makes a report body (without t/seq) from what the host gathered.
function M.buildTel(inp)
	local st, cfg = inp.status, inp.config
	local engine = json.obj({ { "state", engineState(st) }, { "backend", "segapd" }, { "profileId", cfg and strOrNil(cfg.activeProfile, 64) or null },
		{ "ssid", cfg and strOrNil(cfg.ssid, 64) or null }, { "channel", null }, { "frequencyMhz", null }, { "iface", null },
		{ "upstream", null }, { "reason", strOrNil(st.error, 400) or null } })
	local r1 = st.radios and st.radios[1]
	if r1 then
		if (r1.channel or 0) > 0 then engine.channel = r1.channel end
		engine.iface = "segap-" .. r1.band
	end
	local loc = null
	if cfg then
		local lat, lon = cfg:location()
		if lat then loc = json.obj({ { "lat", lat }, { "lon", lon }, { "source", "fixed" } }) end
	end
	local clients = json.arr()
	local rates = inp.rates and inp.rates(inp.nowMs, st.clients or {}) or {}
	for _, c in ipairs(st.clients or {}) do
		if #clients >= 256 then break end
		local r = rates[c.mac]
		local function v(x) if x == nil then return null end return x end
		clients[#clients + 1] = json.obj({ { "mac", c.mac:upper() }, { "groupId", strOrNil(c.group, 64) or null },
			{ "ip", strOrNil(c.ip, 64) or null }, { "hostname", strOrNil(c.hostname, 128) or null }, { "rssi", v(c.rssi) },
			{ "linkDownKbps", v(c.txRate) }, { "linkUpKbps", v(c.rxRate) }, { "uploadBytes", v(c.rxBytes) },
			{ "downloadBytes", v(c.txBytes) }, { "uploadRate", r and r[1] or null }, { "downloadRate", r and r[2] or null },
			{ "connectedSince", (c.connectedSec or 0) > 0 and inp.nowMs - c.connectedSec * 1000 or null } })
	end
	local phone = json.obj({ { "configRev", inp.configRev ~= "" and inp.configRev or null }, { "engine", engine },
		{ "clients", clients }, { "battery", null }, { "location", loc } })
	local rc32 = json.arr()
	for _, l in ipairs(inp.links or {}) do
		if #rc32 >= 8 then break end
		local o = json.obj({ { "linkId", l.id }, { "serial", strOrNil(l.serial, 64) or null }, { "name", strOrNil(l.name, 80) or null },
			{ "mode", strOrNil(l.mode, 32) or null }, { "enabled", l.enabled == true }, { "iface", strOrNil(l.iface, 32) or null },
			{ "ip", strOrNil(l.peer, 64) or null }, { "phoneIp", strOrNil(l.ownIP, 64) or null }, { "up", l.up == true },
			{ "error", strOrNil(l.error, 400) or null }, { "statusAt", null }, { "status", null }, { "clientsAt", null }, { "clients", null } })
		if json.isobj(l.status) then o.status, o.statusAt = l.status, l.statusAt end
		if json.isobj(l.clients) then o.clients, o.clientsAt = l.clients, l.clientsAt end
		rc32[#rc32 + 1] = o
	end
	local radios, seen = json.arr(), {}
	for _, x in ipairs(st.radios or {}) do
		if #radios < 8 and not seen[x.radio] then
			seen[x.radio] = true
			radios[#radios + 1] = json.obj({ { "name", clip(x.radio, 32) }, { "band", strOrNil(x.band, 8) or null },
				{ "channel", (x.channel or 0) > 0 and x.channel or null }, { "sharedWithUplink", x.sharedWithUplink == true }, { "up", x.up == true } })
		end
	end
	for _, x in ipairs(inp.radios or {}) do
		if #radios < 8 and not seen[x.name] then
			seen[x.name] = true
			local ch = tonumber(x.channel or "")
			radios[#radios + 1] = json.obj({ { "name", clip(x.name, 32) }, { "band", strOrNil(x.band, 8) or null },
				{ "channel", ch and ch > 0 and math.tointeger(ch) or null }, { "sharedWithUplink", require("sg.render").sta(x) ~= nil },
				{ "up", not x.disabled } })
		end
	end
	local warnings = json.arr() -- the status page's
	for i, w in ipairs(st.warnings or {}) do
		if i <= 16 then warnings[i] = clip(w, 600) end
	end
	local router = json.obj({ { "uptimeS", inp.uptimeS or null }, { "memAvailMB", inp.memMB or null }, { "flashFreeKB", inp.flashKB or null },
		{ "storage", null }, { "radios", radios }, { "warnings", warnings } })
	local uplinks = json.arr()
	for _, i in ipairs(inp.ifaces or {}) do
		if #uplinks >= 16 then break end
		if isUplink(i) and #i.name <= 32 then
			local ip
			for _, a in ipairs(i.addrs or {}) do
				ip = a:match("^([^/]+)")
				if ip then break end
			end
			uplinks[#uplinks + 1] = json.obj({ { "name", i.name }, { "device", strOrNil(i.device, 32) or null }, { "up", i.up == true },
				{ "gateway", strOrNil(i.gateway, 64) or null }, { "metric", ((i.metric or 0) > 0 or i.default) and (i.metric or 0) or null },
				{ "internet", null }, { "ip", ip and strOrNil(ip, 64) or null } })
		end
	end
	return json.obj({ { "time", inp.nowMs }, { "watch", inp.watch == true }, { "phone", phone }, { "rc32", rc32 },
		{ "router", router }, { "uplinks", uplinks }, { "ts", json.arr() }, { "acl", M.aclTel(st.acl) } })
end

-- aclTel is the access policy's report within limits: the first 64 skipped rules (the last line says how many more).
function M.aclTel(a)
	if not a then return nil end
	local skipped = json.arr()
	local list = a.skipped or {}
	for i, s in ipairs(list) do
		if i == 64 and #list > 64 then
			skipped[#skipped + 1] = ("%d more"):format(#list - 63)
			break
		end
		skipped[#skipped + 1] = clip(s, 300)
	end
	return json.obj({ { "rev", clip(a.rev, 64) }, { "rules", a.rules or 0 }, { "applied", a.applied == true }, { "skipped", skipped },
		{ "error", clip(a.error, 400) } })
end

-- ---------------------------------------------------------------- the router as the agent's host

local Host = {}
Host.__index = Host

function M.host(ctl, sys, applog)
	return setmetatable({ ctl = ctl, sys = sys, applog = applog, rates = M.rateTracker() }, Host)
end

-- Where firmware images (node.blob) go: /tmp while the router has RAM to spare (tmpfs is RAM), else SegAP storage
-- (an SD card or USB drive: tailscaleStorage, else /mnt/*/segap), else /tmp while it still fits.
local blobTmp = "/tmp/segap-blobs"

function Host:storage()
	local cfg = self.ctl:currentConfig()
	local p = cfg and type(cfg.raw) == "table" and type(cfg.raw.tailscaleStorage) == "string" and U.trim(cfg.raw.tailscaleStorage) or ""
	if p ~= "" then
		p = p:gsub("/+$", "")
		return self.sys:exists(p) and p or nil
	end
	for _, d in ipairs(self.sys:listDir("/mnt") or {}) do
		if self.sys:exists("/mnt/" .. d .. "/segap") then return "/mnt/" .. d end
	end
end

function Host:freeMB(path)
	local out = self.sys:query({ "df", "-Pk", path })
	local lines = out and U.split(U.trim(out), "\n") or {}
	local kb = #lines >= 2 and tonumber(U.fields(lines[#lines])[4] or "")
	return kb and kb // 1024
end

-- blobDir chooses the folder for a new image of size bytes; the images already held there count with what they still
-- have to write (pending, by folder): two images started together must not both take the same room.
function Host:blobDir(size, pending)
	pending = pending or {}
	local function mb(b) return (b + 1048575) // 1048576 end
	local needMB = mb(size)
	local tmpNeed = mb(size + (pending[blobTmp] or 0))
	local mem = tonumber((self.sys:readFile("/proc/meminfo") or ""):match("MemAvailable:%s*(%d+)") or "")
	mem = mem and mem // 1024
	local tmpFree = self:freeMB("/tmp")
	local tmpFits = not tmpFree or tmpFree >= tmpNeed + 1
	if tmpFits and (not mem or mem - tmpNeed >= 48) then return blobTmp end
	local st = self:storage()
	if st then
		local dir = st .. "/segap/blobs"
		local free = self:freeMB(st)
		if not free or free >= mb(size + (pending[dir] or 0)) + 1 then return dir end
	end
	if tmpFits and mem and mem - tmpNeed >= 16 then return blobTmp end
	return nil, opErr("unavailable", ("Not enough memory or SegAP storage on this router for a firmware image of %d MB"):format(needMB))
end

function Host:blobDirs()
	local st = self:storage()
	return { blobTmp, st and (st .. "/segap/blobs") or nil }
end

local function readTrim(sys, p)
	local d = sys:readFile(p)
	return d and U.trim(d) or ""
end

function Host:device()
	if self.dev then
		-- the LAN MAC again while it isn't known (the LAN may not be up yet at boot)
		if (self.dev.mac or "") == "" then self.dev.mac = collect.lanMAC(self.sys) end
		return self.dev
	end
	local sys = self.sys
	local d = { name = readTrim(sys, "/proc/sys/kernel/hostname"), model = readTrim(sys, "/tmp/sysinfo/model") }
	local rel = {}
	for k, v in readTrim(sys, "/etc/openwrt_release"):gmatch("(DISTRIB_[A-Z]+)=['\"]?([^'\"\n]*)['\"]?") do rel[k] = U.trim(v) end
	d.os = rel.DISTRIB_DESCRIPTION or ""
	if d.os == "" and (rel.DISTRIB_RELEASE or "") ~= "" then
		d.os = U.trim((rel.DISTRIB_ID or "") .. " " .. rel.DISTRIB_RELEASE .. " " .. (rel.DISTRIB_REVISION or ""))
	end
	local gl = readTrim(sys, "/etc/glversion")
	if gl ~= "" then d.os = U.trim(d.os .. " / GL " .. gl) end
	d.arch = rel.DISTRIB_ARCH or ""
	if d.model == "" then d.model = readTrim(sys, "/tmp/sysinfo/board_name") end
	if d.name == "" then d.name = d.model end
	-- the LAN MAC: the server names the router's Tailscale machines with its last four hex digits
	d.mac = collect.lanMAC(sys)
	self.dev = d
	return d
end

function Host:snapshot(watch)
	local ctl = self.ctl
	local st = ctl:status()
	local cfg = ctl:currentConfig()
	local inp = { nowMs = U.nowms(), configRev = ctl:configRev(), config = cfg, status = st, watch = watch,
		links = ctl.usb and ctl.usb:linkTelemetry(cfg) or {}, radios = ctl:radios(), rates = self.rates }
	local out = self.sys:query({ "ubus", "call", "network.interface", "dump" })
	if out then inp.ifaces = collect.parseInterfaceDump(out) end
	inp.uptimeS = math.tointeger(math.floor(tonumber(readTrim(self.sys, "/proc/uptime"):match("^[%d.]+") or "") or -1))
	if inp.uptimeS and inp.uptimeS < 0 then inp.uptimeS = nil end
	local mem = (self.sys:readFile("/proc/meminfo") or ""):match("MemAvailable:%s*(%d+)")
	if mem then inp.memMB = tonumber(mem) // 1024 end
	local df = self.sys:query({ "df", "-Pk", "/overlay" })
	if df then
		local lines = U.split(U.trim(df), "\n")
		local f = U.fields(lines[#lines] or "")
		inp.flashKB = #lines >= 2 and math.tointeger(tonumber(f[4] or "")) or nil
	end
	return M.buildTel(inp)
end

local radioWords = { "hostapd", "wpa_supplicant", "wpad", "mac80211", "cfg80211", "netifd: radio", "segap%-[256]g", "wifi" }
local usbWords = { "usb", "cdc_", "rndis", "udhcpc", "tether", "halow", "rc32", "board" }

function Host:systemLog(kind, lines)
	local words = kind == "usb" and usbWords or radioWords
	local src
	local out, err = self.sys:query({ "logread" })
	if out then
		src = U.split(out, "\n")
	elseif kind == "usb" then
		src = self.applog(1000)
	else
		return nil, err
	end
	local keep = {}
	for _, l in ipairs(src) do
		local low = kind == "usb" and l:lower() or l
		for _, w in ipairs(words) do
			if l ~= "" and low:find(w) then
				keep[#keep + 1] = l
				break
			end
		end
	end
	while #keep > lines do table.remove(keep, 1) end
	return table.concat(keep, "\n")
end

-- ---------------------------------------------------------------- the agent

local Agent = {}
Agent.__index = Agent

function M.agent(host, sys, paths, logf, version)
	local a = setmetatable({ host = host, sys = sys, paths = paths or M.defaultPaths(), logf = logf or function() end,
		version = version or "lite", phase = "off", message = "", watchUntil = 0, lastRev = "", slots = 0 }, Agent)
	a.buf = M.telBuffer(U.nowms)
	a.settings = loadSettings(sys, a.paths.settings)
	a.phase = a:idlePhase()
	a.cfgLock = U.mutex()
	-- held in memory only: the pre-signed confirms (sg.relay), the firmware images (gone with a restart)
	a.arms = R.arms(U.uptime)
	a.blobs = R.blobs({ dir = function(size, pending) return host:blobDir(size, pending) end, mkdir = function(d) return sys:mkdirAll(d) end,
		hash = function(p) return R.hashFile(sys, p) end })
	if host.blobDirs then a.blobs.reset(host:blobDirs()) end
	return a
end

function Agent:idlePhase()
	local s = self.settings
	if not s then return "off" end
	if s.removed then return "removed" end
	if not s.enabled then return "paused" end
	return "connecting"
end

function Agent:save(s)
	local ok, err = saveSettings(self.sys, self.paths.settings, s)
	if not ok then return err end
	self.settings = s
end

local function copy(s)
	if not s then return nil end
	local c = {}
	for k, v in pairs(s) do c[k] = v end
	return c
end

-- wake: the connection loop or the report loop waits on one of these.
function Agent:waiter(name)
	local w = self[name]
	if w then return w end
	w = { waiting = nil }
	self[name] = w
	return w
end

function Agent:sleepOn(name, secs)
	if not U.eco then return end
	local w = U.eco.watcher(U.eco.ASYNC)
	self[name] = w
	w:wait(secs)
	if self[name] == w then self[name] = nil end
end

function Agent:poke(name)
	local w = self[name]
	if w then
		self[name] = nil
		w:send()
	end
end

function Agent:nextSeq()
	if not self.seqLoaded then
		self.seqLoaded = true
		local v = tonumber(readTrim(self.sys, self.paths.seq)) or 0
		self.seqLast, self.seqReserved = v, v
	end
	self.seqLast = self.seqLast + 1
	if self.seqLast > self.seqReserved then
		self.seqReserved = self.seqLast + 999
		self.sys:writeFile(self.paths.seq, tostring(self.seqReserved) .. "\n", "0600")
	end
	return self.seqLast
end

-- run keeps the connection while enrolled and switched on (a coroutine of its own).
function Agent:run()
	U.go(function() self:telLoop() end)
	U.go(function() self:watchLoop() end)
	U.go(function() self:armLoop() end)
	local attempt = 0
	while true do
		local s = copy(self.settings)
		if not s or not s.enabled or s.removed then
			self.phase, self.message, self.retryAt = self:idlePhase(), "", nil
			if self.phase == "removed" then self.message = M.RemovedMessage end
			self:sleepOn("kick", 3600)
			attempt = 0
		else
			self.phase, self.message = "connecting", "Connecting to " .. self:displayName(s) .. "..."
			local fin = self:session(s)
			if fin.up and fin.up >= 60 then attempt = 0 end
			if fin.removed then
				self.logf("mgmt: the server refused this router's login: it was removed from the management server")
				local n = self.arms.dropAll()
				if n > 0 then self.logf("mgmt: dropped %d arm(s) of pre-signed confirms without sending them", n) end
				local cur = copy(self.settings)
				if cur and cur.token == s.token then
					cur.removed = true
					local err = self:save(cur)
					if err then self.logf("mgmt: %s", err) end
				end
			else
				local cur = self.settings
				if not cur or not cur.enabled or cur.removed or cur.token ~= s.token or cur.serverUrl ~= s.serverUrl then
					attempt = 0
				else
					local wait = M.delayFor(attempt, math.random())
					attempt = math.min(attempt + 1, 20)
					if self:confirmPending() and wait > 2 then wait = 2 end
					self.phase, self.message, self.retryAt = "waiting", fin.message, U.nowms() + math.floor(wait * 1000)
					self.logf("mgmt: not connected (%s); next attempt in %d s", fin.message, math.floor(wait + 0.5))
					local before = self.kicked
					self:sleepOn("kick", wait)
					if self.kicked ~= before then attempt = 0 end
				end
			end
		end
	end
end

function Agent:displayName(s)
	if U.trim(s.serverName or "") ~= "" then return s.serverName end
	return M.hostOf(s.serverUrl)
end

function Agent:session(s)
	local conn, err, kind, code = WS.dial(s.serverUrl .. "/agent/v1/ws", { { "Authorization", "Bearer " .. s.token },
		{ "User-Agent", "segapd/" .. clip(self.version, 20) } }, 20)
	if not conn then
		if kind == "handshake" and code == 401 then return { message = M.RemovedMessage, removed = true } end
		if kind == "handshake" then return { message = ("The server refused the connection (HTTP %d)"):format(code or 0) } end
		return { message = M.connectProblem(err, kind, s.serverUrl, false) }
	end
	local ses = { conn = conn, welcomed = false }
	local opened = U.uptime()
	conn.onPong = function(p) self:onPong(p) end
	-- every frame of a welcomed connection (pings and pongs too): the server isn't silent (pre-signed confirms)
	conn.onFrame = function() if ses.welcomed then self.arms.frame() end end
	self.ses = ses
	self.phase, self.message = "connecting", "Signing in to " .. self:displayName(s) .. "..."
	local rev = self.cfgLock.with(function()
		local r = self.host.ctl:configRev()
		self.lastRev = r
		return r
	end)
	local function finish(f)
		if self.ses == ses then self.ses = nil end
		conn:closeNow()
		self:endWatch()
		f.up = U.uptime() - opened
		return f
	end
	if conn:writeText(M.hello(U.nowms(), self.host:device(), self.version, rev)) then return finish({ message = "The connection was lost" }) end
	U.go(function()
		U.sleep(30)
		if not ses.welcomed and not conn.closed then
			ses.problem = "The server didn't answer the sign-in"
			conn:close(1000, "no welcome")
		end
	end)
	while true do
		local op, data = conn:readMessage()
		if not op then
			local e = data
			if type(e) == "table" then
				if e.close == 4001 then return finish({ message = M.RemovedMessage, removed = true }) end
				if e.close == 4000 then return finish({ message = "Another connection with this router's login replaced this one" }) end
				if ses.problem then return finish({ message = ses.problem }) end
				local r = clip(e.reason, 120)
				return finish({ message = "The server closed the connection" .. (r ~= "" and (": " .. r) or "") })
			end
			if ses.problem then return finish({ message = ses.problem }) end
			return finish({ message = M.connectProblem(e, nil, s.serverUrl, true) })
		end
		if op == WS.OP_TEXT then
			local okh, herr = pcall(self.onText, self, s, ses, data)
			if not okh then self.logf("mgmt: %s", tostring(herr)) end
		end
	end
end

function Agent:send(ses, text)
	return ses.conn:writeText(text)
end

function Agent:onText(s, ses, data)
	local m = json.decode(data)
	if type(m) ~= "table" then return end
	if m.t == "welcome" then
		local w = M.parseWelcome(m)
		self.arms.frame() -- the welcome is a frame, counted before the connection is welcomed (see armLoop)
		ses.welcomed = true
		self.welcome = w
		local cur = copy(self.settings)
		if cur and cur.token == s.token and w.name ~= "" and cur.deviceName ~= w.name then
			cur.deviceName = w.name
			local err = self:save(cur)
			if err then self.logf("mgmt: %s", err) end
		end
		self.phase, self.message, self.since = "connected", "", U.nowms()
		self.logf("mgmt: connected to %s", self:displayName(s))
		self:confirmNow("the server answered again")
		self:watchBaseline()
		U.go(function() self:flush(ses) end)
		U.go(function() self:flushArmEvents(ses) end)
	elseif m.t == "req" then
		local r = M.parseReq(m)
		if not r or not ses.welcomed then return end
		if self.slots >= 8 then
			self:send(ses, M.resError(r.id, "busy", "Too many requests at once"))
			return
		end
		self.slots = self.slots + 1
		U.go(function()
			local okr, e = pcall(self.answer, self, ses, r)
			self.slots = self.slots - 1
			if not okr then
				self.logf("mgmt: %s: %s", r.op, tostring(e))
				self:send(ses, M.resError(r.id, "failed", tostring(e)))
			end
		end)
	end
end

function Agent:flush(ses)
	local items = self.buf.list()
	local sizes = {}
	for i, it in ipairs(items) do sizes[i] = #it end
	local sent = 0
	for _, r in ipairs(M.batchRanges(sizes, MaxBatchItems, MaxBatchBytes)) do
		local slice = {}
		for i = r[1], r[2] do slice[#slice + 1] = items[i] end
		if self:send(ses, '{"t":"tel.batch","items":[' .. table.concat(slice, ",") .. "]}") then break end
		sent = r[2]
	end
	if sent > 0 then
		self.buf.removeFirst(sent)
		self.logf("mgmt: sent %d report(s) kept while offline", sent)
	end
	self:poke("wakeTel")
end

-- answer runs a request and sends its one answer, a little before the server gives up waiting.
function Agent:answer(ses, r)
	local budget = math.max(1, r.timeoutMs / 1000 - 0.5)
	local st = { finished = false, expired = false }
	local outcome
	local w = U.eco and U.eco.watcher(U.eco.ASYNC)
	U.go(function()
		local okr, data, err, token = pcall(self.runOp, self, r, st)
		if not okr then data, err = nil, opErr("failed", tostring(data)) end
		if not st.expired then st.finished = true end
		outcome = { data = data, err = err, token = token }
		if w then w:send() end
	end)
	if not outcome and w then w:wait(budget) end
	if not outcome then
		if not st.finished then
			st.expired = true
			self:send(ses, M.resError(r.id, "timeout", ("No result within %d ms"):format(math.floor(r.timeoutMs))))
			return
		end
		while not outcome do U.sleep(0.05) end
	end
	if outcome.err then
		local e = outcome.err
		if type(e) ~= "table" then e = opErr("failed", tostring(e)) end
		self:send(ses, M.resError(r.id, e.code or "failed", e.message or "failed", e.details))
		return
	end
	local err = self:send(ses, M.res(r.id, outcome.data))
	if outcome.token and outcome.token ~= "" then self:armConfirm(ses, outcome.token, err == nil) end
end

local function changeResult(res, withApplied)
	return json.obj({ { "rev", res.rev }, { "config", res.config }, { "applied", withApplied and res.applied or nil } })
end

-- change runs a config change of the server's: its revision is the server's only when the answer goes out in time.
function Agent:change(st, f)
	self:waitOwnConfirm(10)
	return self.cfgLock.with(function()
		local res, err = f()
		local inTime = not st.expired
		if inTime then st.finished = true end
		if not res then return nil, err end
		if not inTime then
			self.logf("mgmt: a change from the server finished after its request timed out: it is not confirmed")
			return res, nil, nil
		end
		self.lastRev = res.rev
		return res, nil, res.token
	end)
end

function Agent:runOp(r, st)
	local ctl, a = self.host.ctl, r.args
	local op = r.op
	if op == "config.get" then
		local cfg, rev = self.cfgLock.with(function()
			local c, rv = ctl:remoteConfig()
			if c then self.lastRev = rv end
			return c, rv
		end)
		if not cfg then return nil, rev end
		return json.obj({ { "config", cfg }, { "rev", rev } })
	elseif op == "config.put" then
		if not json.isobj(a.config) then return nil, invalid("config is missing") end
		if type(a.baseRev) ~= "string" then return nil, invalid("baseRev is missing") end
		local res, err, token = self:change(st, function() return ctl:remotePut(a.config, a.baseRev, 60) end)
		if not res then return nil, err end
		return changeResult(res, true), nil, token
	elseif op == "profile.select" or op == "network.enable" then
		local change
		if op == "profile.select" then
			local id, e = argString(a, "id")
			if not id then return nil, e end
			change = function(c)
				if c.activeProfile == id then
					for _, p in ipairs(c.profiles) do
						if p.id == id then return c, false end
					end
				end
				local n, perr = c:selectProfile(id)
				if not n then return nil, perr end
				return n, true
			end
		else
			local id, e = argString(a, "groupId")
			if not id then return nil, e end
			if type(a.on) ~= "boolean" then return nil, invalid("on must be true or false") end
			change = function(c)
				local changed, perr = c:setGroupEnabled(id, a.on)
				if changed == nil then return nil, perr end
				return c, changed
			end
		end
		local res, err, token = self:change(st, function() return ctl:remoteChange(change, 60) end)
		if not res then return nil, err end
		return changeResult(res, false), nil, token
	elseif op == "hotspot.start" or op == "hotspot.stop" then
		self:waitOwnConfirm(10)
		local state, err
		if op == "hotspot.start" then state, err = ctl:remoteStart() else state, err = ctl:remoteStop() end
		if not state then return nil, err end
		return json.obj({ { "state", state } })
	elseif op == "status.get" then
		return self:snapshot()
	elseif op == "watch.set" then
		local secs, e = argInt(a, "seconds", 0, 300, -1)
		if not secs then return nil, e end
		return json.obj({ { "until", self:setWatch(secs) } })
	elseif op == "logs.get" then
		local kind, e = argString(a, "kind")
		if not kind then return nil, e end
		local lines, le = argInt(a, "lines", 1, 2000, 500)
		if not lines then return nil, le end
		if kind == "app" then return json.obj({ { "text", table.concat(self.host.applog(lines), "\n") } }) end
		if kind == "radio" or kind == "usb" then
			local text, lerr = self.host:systemLog(kind, lines)
			if not text then return nil, opErr("unavailable", "The router's log can't be read: " .. tostring(lerr):match("^[^\n]*")) end
			return json.obj({ { "text", text } })
		end
		return nil, invalid("kind must be app, radio or usb")
	elseif op == "diag.ping" then
		local target, e = argString(a, "target")
		if not target then return nil, e end
		target = U.trim(target)
		if not M.pingTargetOK(target) then return nil, invalid("target must be an IPv4 address or a host name") end
		local count, ce = argInt(a, "count", 1, 10, 4)
		if not count then return nil, ce end
		local secs, se = argInt(a, "timeoutS", 1, 10, 2)
		if not secs then return nil, se end
		local out, perr, partial = self.sys:query({ "ping", "-c", tostring(count), "-W", tostring(secs), target }, count * secs + 5)
		out = out or partial
		if not out or out == "" then return nil, opErr("unavailable", "ping can't run on this router: " .. tostring(perr)) end
		return M.pingResult(out, count)
	elseif op == "node.http" then
		return self:nodeHTTP(a, r.timeoutMs / 1000)
	elseif op == "node.confirm.arm" then
		return self:confirmArm(a)
	elseif op == "node.confirm.cancel" then
		if not R.idOK(a.armId) then return nil, invalid("armId must be 1-64 letters, digits or . _ : -") end
		return self.arms.cancel(a.armId)
	elseif op == "node.blob.put" then
		local p, perr = R.parsePut(a)
		if not p then return nil, perr end
		local res, berr = self.blobs.put(p)
		if not res then return nil, berr end
		if res.complete then self.logf("mgmt: firmware image %s received (%d bytes, SHA-256 checked)", p.id, res.received) end
		return res
	elseif op == "node.blob.drop" then
		if not R.idOK(a.blobId) then return nil, invalid("blobId must be 1-64 letters, digits or . _ : -") end
		return json.obj({ { "dropped", self.blobs.drop(a.blobId) } })
	elseif op == "rc32.login.set" then
		local serial = C.normalizeSerial(type(a.serial) == "string" and a.serial or "")
		if serial == "" then return nil, invalid("serial is not an RC32 serial number") end
		local user = U.trim(type(a.user) == "string" and a.user or "")
		if type(a.pass) ~= "string" then return nil, invalid("pass is missing") end
		if #user > 64 or #a.pass > 128 or user:find(":", 1, true) or ctrl(user .. a.pass) then
			return nil, invalid("user or pass is not valid")
		end
		local ok, err = ctl.usb.logins:set(serial, user, a.pass)
		if not ok then return nil, err end
		return json.obj()
	elseif op == "ts.authkey" or op == "ts.logout" then
		return nil, opErr("unavailable", "This router runs segap-lite: per-network Tailscale nodes need the full SegAP edition")
	end
	return nil, opErr("unknown_op", "Unknown op '" .. clip(op, 64) .. "'")
end

function Agent:nodeHTTP(a, reqTimeoutS)
	local r, err = M.parseRelay(a, reqTimeoutS)
	if not r then return nil, err end
	return self:relay(r)
end

-- relay sends a node.http call (also an armed confirm being delivered): its data, or nil and the refusal.
function Agent:relay(r)
	local usb = self.host.ctl.usb
	local blob
	if r.blob then
		local berr
		blob, berr = self.blobs.open(r.blob.id)
		if not blob then return nil, berr end
	end
	local ok, data, err = pcall(function()
		local dest, derr = M.resolveTarget(r, usb:relayBoards())
		if not dest then return nil, derr end
		local headers = { { "X-Requested-With", "SegAP" }, { "Cache-Control", "no-cache" }, { "Accept-Encoding", "identity" } }
		local login = r.auth
		if r.authHeader then
			headers[#headers + 1] = { M.AuthHeader, r.authHeader } -- signed: never with Basic auth
		elseif not login and (dest.loginSerial or "") ~= "" then
			local l = usb.logins:get(dest.loginSerial)
			login = { l.user, l.pass }
		end
		if login then headers[#headers + 1] = { "Authorization", "Basic " .. U.b64(login[1] .. ":" .. login[2]) } end
		local body
		if r.method == "POST" then
			local ct = (r.contentType or "") ~= "" and r.contentType or "application/json"
			if blob then
				local head, tail
				head, tail, ct = R.multipart("segap-" .. U.randhex(16), r.blob.field, r.blob.filename)
				body = { length = #head + blob.size + #tail, parts = { head, { file = blob.path, length = blob.size }, tail } }
			else
				body = r.body or ""
			end
			headers[#headers + 1] = { "Content-Type", ct }
		end
		local path = r.path .. ((r.query or "") ~= "" and ("?" .. r.query) or "")
		local head, resp
		if dest.via then
			local sock, refused = R.openTunnel(dest.peer, dest.via, dest.host, dest.port)
			if not sock then
				return nil, opErr("unavailable", (refused.text:gsub(dest.via.token, "...")), R.tunnelDetails(refused.code))
			end
			head, resp = B.exchangeOn(sock, r.method, dest.host, path, headers, body, MaxRelayBody + 1, r.timeout)
		else
			head, resp = B.exchange(r.method, dest.host, dest.port, path, headers, body, MaxRelayBody + 1, r.timeout)
		end
		if not head then
			if resp == "timeout" then return nil, opErr("timeout", ("The board didn't answer within %d ms"):format(math.floor(r.timeout * 1000))) end
			if tostring(resp):find("too large") then return nil, opErr("failed", "The board's answer is larger than 256 KB") end
			local msg = tostring(resp)
			if r.via then msg = msg:gsub(r.via.token, "...") end
			return nil, opErr("unavailable", "Can't reach the board: " .. msg)
		end
		if #resp > MaxRelayBody then return nil, opErr("failed", "The board's answer is larger than 256 KB") end
		return M.relayResult(head.code, head.headers["content-type"], resp, head.headers)
	end)
	if blob then self.blobs.release(blob) end
	if not ok then error(data, 0) end
	return data, err
end

-- ---------------------------------------------------------------- pre-signed confirms (sg.relay)

-- confirmArm is node.confirm.arm: every confirm is checked as node.http checks it (its target resolved too); an entry
-- node.http would refuse makes the whole arm invalid.
function Agent:confirmArm(a)
	if not R.idOK(a.armId) then return nil, invalid("armId must be 1-64 letters, digits or . _ : -") end
	local down, derr = argInt(a, "downMs", 1000, 60000, -1)
	if not down then return nil, derr end
	local valid, verr = argInt(a, "validMs", 1000, 120000, -1)
	if not valid then return nil, verr end
	local list = a.confirms
	if type(list) ~= "table" or not json.isarr(list) then return nil, invalid("confirms must be a list of node.http args") end
	if #list < 1 or #list > R.MaxConfirms then return nil, invalid("confirms must hold 1-%d entries", R.MaxConfirms) end
	local boards = self.host.ctl.usb:relayBoards()
	local reqs = {}
	for i, c in ipairs(list) do
		local r, err = M.parseArmedConfirm(c, boards)
		if not r then return nil, invalid("confirms[%d]: %s", i - 1, err.message) end
		reqs[#reqs + 1] = r
	end
	local n, aerr = self.arms.arm({ id = a.armId, down = down / 1000, valid = valid / 1000, reqs = reqs })
	if not n then return nil, aerr end
	self.logf("mgmt: holding %d pre-signed confirm(s) (%s) for %d s", n, a.armId, valid // 1000)
	self:poke("armWake")
	return json.obj({ { "armId", a.armId }, { "armed", n } })
end

-- parseArmedConfirm: a node.http POST to a confirm path, signed, without auth, dangerous or a body.
function M.parseArmedConfirm(c, boards)
	if type(c) ~= "table" or json.isarr(c) then return nil, invalid("not an object") end
	if c.method ~= "POST" then return nil, invalid("method must be POST") end
	if not R.ConfirmPaths[c.path] then return nil, invalid("path must be /api/config/confirm or /api/fwup/confirm") end
	for _, k in ipairs({ "auth", "dangerous", "bodyBlob" }) do
		if c[k] ~= nil and c[k] ~= null then return nil, invalid("%s isn't allowed in a confirm", k) end
	end
	if c.body ~= nil and c.body ~= null and c.body ~= "" then return nil, invalid("a confirm has no body") end
	local r, err = M.parseRelay(c, 62) -- its own timeoutMs (at most 60 s) applies
	if not r then return nil, err end
	if not r.authHeader then return nil, invalid("a confirm must carry %s", M.AuthHeader) end
	local dest, derr = M.resolveTarget(r, boards)
	if not dest then return nil, derr end
	return r
end

-- deliver sends an arm's confirms one by one, in order, stopping at the first that fails or isn't 2xx.
function Agent:deliver(ar)
	local results = json.arr()
	for i, r in ipairs(ar.reqs) do
		if not self.arms.stillValid(ar) then break end -- its nonces are about to expire: the rest would be refused anyway
		local okr, data, err = pcall(self.relay, self, r)
		if not okr then data, err = nil, opErr("failed", tostring(data)) end
		self.arms.delivered(ar, i)
		if not data then
			results[#results + 1] = R.errorResult(i - 1, err.code or "failed", err.message)
			self.logf("mgmt: pre-signed confirm %d of %s: %s", i, ar.id, err.code or "failed")
			break
		end
		results[#results + 1] = R.answerResult(i - 1, data)
		self.logf("mgmt: pre-signed confirm %d of %s: HTTP %d", i, ar.id, data.status)
		if data.status < 200 or data.status > 299 then break end
	end
	return json.obj({ { "armId", ar.id }, { "reason", "silent" }, { "results", results } })
end

-- armLoop watches the arms (every 0.25 s while any is held): pings the server every downMs / 3 (its pongs count as
-- frames: it pings only every 30 s), drops the arms past their validity and, once the server has been silent for an
-- arm's downMs, delivers the arms due and treats the silent connection as dead (closed; reconnected as usual). It
-- also sweeps the idle firmware images.
function Agent:armLoop()
	local swept, pinged = U.uptime(), 0
	while true do
		self:sleepOn("armWake", self.arms.count() > 0 and 0.25 or 5)
		local now = U.uptime()
		if now - swept >= 30 then
			swept = now
			self.blobs.sweep()
		end
		local ses = self:welcomedSession()
		local every = self.arms.pingEvery()
		if ses and every and now - pinged >= every then
			pinged = now
			ses.conn:ping("keepalive")
		end
		local due = self.arms.due()
		-- the connection that went silent: the welcomed one now (a welcome counts as a frame, before the connection
		-- is welcomed, so one welcomed since the last frame would have kept the arms from being due)
		if #due > 0 then self:deliverDue(due, self:welcomedSession()) end
	end
end

-- deliverDue delivers the arms due, queues their reports, then treats the connection that went silent (silent, nil if
-- none was open) as dead: closed, reconnected as usual. A connection welcomed during the delivery is left alone.
function Agent:deliverDue(due, silent)
	for _, ar in ipairs(due) do
		self.logf("mgmt: the server was silent for %d s: delivering %d pre-signed confirm(s) (%s)", math.floor(ar.down), #ar.reqs, ar.id)
		local okd, ev = pcall(self.deliver, self, ar)
		if okd then self.arms.queueEvent(ar.id, M.evt(U.nowms(), "node.confirm.delivered", ev)) else self.logf("mgmt: %s", tostring(ev)) end
	end
	self.arms.delivering = false
	if silent then silent.conn:closeNow() end
end

-- flushArmEvents sends the deliveries' reports after a welcome; each is forgotten once sent.
function Agent:flushArmEvents(ses)
	for _, e in ipairs(U.copy(self.arms.events)) do
		if self:send(ses, e.text) then return end
		for i, x in ipairs(self.arms.events) do
			if x == e then table.remove(self.arms.events, i) break end
		end
		self.logf("mgmt: reported the pre-signed confirms delivered (%s)", e.id)
	end
end

-- ---------------------------------------------------------------- confirming the server's changes

function Agent:armConfirm(ses, token, sent)
	local ping = ("confirm-" .. token):sub(1, 100)
	self.pc = { token = token, ping = ping, deadline = U.uptime() + 60 }
	if sent and not ses.conn:ping(ping) then return end
	self.logf("mgmt: a change from the server waits for the server to be reached again (else it is rolled back)")
end

function Agent:onPong(p)
	if self.pc and p == self.pc.ping then self:confirmNow("the server is still reachable") end
end

function Agent:confirmNow(why)
	local pc = self.pc
	self.pc = nil
	if not pc then return end
	if U.uptime() >= pc.deadline then
		self.logf("mgmt: the server's change was not confirmed in time: rolled back")
		return
	end
	local ok, err = self.host.ctl:confirm(pc.token)
	if not ok then
		self.logf("mgmt: confirming the server's change: %s", tostring(err))
		return
	end
	self.logf("mgmt: the server's change is kept (%s)", why)
end

function Agent:confirmPending() return self.pc ~= nil and U.uptime() < self.pc.deadline end

function Agent:waitOwnConfirm(max)
	local untilT = U.uptime() + max
	while self:confirmPending() and U.uptime() < untilT do U.sleep(0.1) end
end

-- ---------------------------------------------------------------- telemetry and events

function Agent:watching() return U.uptime() < self.watchUntil end

function Agent:setWatch(seconds)
	local now = U.nowms()
	if seconds == 0 then self.watchUntil = 0 else self.watchUntil = U.uptime() + seconds end
	local u = self.host.ctl.usb
	if u then u:watch(seconds > 0, seconds) end
	self:poke("wakeTel")
	if seconds == 0 then return now end
	return now + seconds * 1000
end

function Agent:endWatch()
	local was = self:watching()
	self.watchUntil = 0
	if was and self.host.ctl.usb then self.host.ctl.usb:watch(false, 0) end
end

function Agent:snapshot() return self.host:snapshot(self:watching()) end

function Agent:welcomedSession()
	local ses = self.ses
	if ses and ses.welcomed then return ses end
end

function Agent:telLoop()
	while true do
		local w = self.welcome or {}
		local wait = w.intervalS or DefaultIntervalS
		if self:watching() then wait = w.watchIntervalS or DefaultWatchIntervalS end
		self:sleepOn("wakeTel", wait)
		local s = self.settings
		if s and s.enabled and not s.removed then
			local okb, body = pcall(self.snapshot, self)
			if okb then
				json.set(body, "seq", self:nextSeq())
				local text = json.encode(json.obj({ { "t", "tel" }, { "seq", body.seq }, { "time", body.time }, { "watch", body.watch },
					{ "phone", body.phone }, { "rc32", body.rc32 }, { "router", body.router }, { "uplinks", body.uplinks }, { "ts", body.ts } }))
				local ses = self:welcomedSession()
				if not ses or self:send(ses, text) then self.buf.add(text, body.time) end
				self.lastTelAt = U.nowms()
			else
				self.logf("mgmt: report: %s", tostring(body))
			end
		end
	end
end

function Agent:watchBaseline()
	local state = self.host.ctl:engineState()
	local serials = {}
	for _, s in ipairs(self.host.ctl.usb and self.host.ctl.usb:boardSerials() or {}) do serials[s] = true end
	self.wst = { engine = state, serial = serials }
end

function Agent:linkOfSerial(serial)
	local c = self.host.ctl:currentConfig()
	local l = c and c:usbLinkBySerial(serial)
	return l and l.id or null
end

function Agent:watchLoop()
	while true do
		U.sleep(2)
		local ses = self:welcomedSession()
		if ses then
			local okw, err = pcall(self.watchOnce, self, ses)
			if not okw then self.logf("mgmt: events: %s", tostring(err)) end
		end
	end
end

function Agent:watchOnce(ses)
	local now = U.nowms()
	local ctl = self.host.ctl
	self.cfgLock.with(function()
		local rev = ctl:configRev()
		if rev ~= "" and rev ~= self.lastRev then
			local cfg, crev = ctl:remoteConfig()
			if cfg and not self:send(ses, M.evt(now, "config.changed", json.obj({ { "rev", crev }, { "config", cfg } }))) then
				self.lastRev = crev
			end
		end
	end)
	local last = self.wst
	if not last then return end
	local state, reason = ctl:engineState()
	if state ~= last.engine then
		if not self:send(ses, M.evt(now, "hotspot.state", json.obj({ { "state", state }, { "reason", reason } }))) then last.engine = state end
	end
	local serials = {}
	for _, s in ipairs(ctl.usb and ctl.usb:boardSerials() or {}) do
		serials[s] = true
		if not last.serial[s] then
			self:send(ses, M.evt(now, "rc32.attached", json.obj({ { "serial", s }, { "linkId", self:linkOfSerial(s) } })))
		end
	end
	for _, s in ipairs(U.keys(last.serial)) do
		if not serials[s] then
			self:send(ses, M.evt(now, "rc32.detached", json.obj({ { "serial", s }, { "linkId", self:linkOfSerial(s) } })))
		end
	end
	last.serial = serials
end

-- ---------------------------------------------------------------- the local methods (LuCI, segapd ctl)

function Agent:enroll(p)
	local addr = U.trim(type(p.serverUrl) == "string" and p.serverUrl or "")
	if addr == "" then addr = U.trim(type(p.server) == "string" and p.server or "") end
	local code = U.trim(type(p.code) == "string" and p.code or "")
	local link = U.trim(type(p.link) == "string" and p.link or "")
	if link == "" and addr:lower():sub(1, 6) == "segap:" then link = addr end
	if link ~= "" then
		local u, c = M.parseDeepLink(link)
		if not u then return nil, c end
		addr, code = u, c
	end
	local base = M.normalizeURL(addr)
	if base == "" then return nil, "Enter the server's address, like https://segap-mgmt.your-tailnet.ts.net" end
	if #code < 4 or #code > 64 then return nil, "Enter the enrollment code the server shows" end
	local body = json.encode(json.obj({ { "code", code }, { "device", M.deviceJSON(self.host:device(), self.version, true) } }))
	local status, resp, kind = WS.postJSON(base .. "/agent/v1/enroll", body, nil, 30)
	if not status then return nil, M.connectProblem(resp, kind, base, false) end
	if status ~= 200 then return nil, M.enrollError(status, resp) end
	local e = json.decode(resp)
	local id = type(e) == "table" and type(e.deviceId) == "string" and U.trim(e.deviceId) or ""
	local token = type(e) == "table" and type(e.token) == "string" and U.trim(e.token) or ""
	if id == "" or token == "" then return nil, "The server's answer isn't a SegAP enrollment" end
	local name = type(e.serverName) == "string" and U.trim(e.serverName) or ""
	self.buf.clear()
	self.arms.dropAll()
	local err = self:save({ serverUrl = base, deviceId = id, token = token, serverName = name, enabled = true })
	if err then return nil, err end
	self.logf("mgmt: enrolled with %s as %s", M.hostOf(base), id)
	if self.ses then self.ses.conn:close(1000, "enrolled again") end
	self.kicked = (self.kicked or 0) + 1
	self:poke("kick")
	return json.obj({ { "ok", true }, { "serverUrl", base }, { "serverName", name }, { "deviceId", id } })
end

function Agent:setEnabled(on)
	local s = copy(self.settings)
	if not s then return "this router is not enrolled with a management server" end
	s.enabled = on
	local err = self:save(s)
	if err then return err end
	self.phase, self.message, self.retryAt = self:idlePhase(), "", nil
	if not on then
		if self.ses then self.ses.conn:close(1000, "agent stopped") end
		self.logf("mgmt: connection switched off")
	else
		self.logf("mgmt: connection switched on")
	end
	self.kicked = (self.kicked or 0) + 1
	self:poke("kick")
end

function Agent:remove()
	if self.ses then self.ses.conn:close(1000, "agent removed") end
	self.sys:remove(self.paths.settings)
	local had = self.settings ~= nil
	self.settings = nil
	self.phase, self.message, self.retryAt = "off", "", nil
	self.buf.clear()
	self.arms.dropAll()
	if had then self.logf("mgmt: the enrollment was removed") end
	self.kicked = (self.kicked or 0) + 1
	self:poke("kick")
end

function M.statusView(s, extra)
	local v = json.obj({ { "enrolled", s ~= nil } })
	if s then
		json.set(v, "serverUrl", s.serverUrl)
		json.set(v, "serverName", (s.serverName or "") ~= "" and s.serverName or nil)
		json.set(v, "deviceId", s.deviceId)
		json.set(v, "deviceName", (s.deviceName or "") ~= "" and s.deviceName or nil)
	end
	json.set(v, "enabled", s ~= nil and s.enabled == true)
	json.set(v, "removed", s and s.removed or nil)
	for _, kv in ipairs(extra) do json.set(v, kv[1], kv[2]) end
	return v
end

function Agent:status()
	return M.statusView(self.settings, { { "phase", self.phase }, { "message", self.message ~= "" and self.message or nil },
		{ "retryAt", self.phase == "waiting" and self.retryAt or nil }, { "since", self.phase == "connected" and self.since or nil },
		{ "buffered", #self.buf.items }, { "lastTelAt", self.lastTelAt }, { "watched", self:watching() or nil }, { "running", true } })
end

-- offlineStatus is mgmt_status without the daemon.
function M.offlineStatus(sys, paths)
	return M.statusView(loadSettings(sys, (paths or M.defaultPaths()).settings),
		{ { "phase", "off" }, { "message", "segapd is not running" }, { "buffered", 0 }, { "running", false } })
end

M.loadSettings, M.saveSettings = loadSettings, saveSettings
return M
