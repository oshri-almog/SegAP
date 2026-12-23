-- A HaLowRouter board: its HTTP API (a small HTTP/1.1 client, Basic auth with the logins SegAP keeps per serial),
-- its serial console (BusyBox stty + non-blocking tty I/O, 115200 raw, never 1200 baud), and the parsers of its
-- status and clients answers (every key optional: firmware versions differ).
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"

local M = {}
local null = json.null

-- ---------------------------------------------------------------- HTTP/1.1 client (one request per connection)

M.MaxBody = 2 * 1024 * 1024

-- readTimeout: 5 s, 8 s on the slow big-endian MIPS routers (the GL-AR300M class).
local function defaultRead()
	local f = io.open("/etc/openwrt_release")
	local arch = f and f:read("a") or ""
	if f then f:close() end
	if arch:find("DISTRIB_ARCH='mips_", 1, true) then return 8 end
	return 5
end
M.readTimeout = defaultRead()

-- exchange sends one request; it returns head {code, headers (lower-case names)} and the body, or nil and an error
-- (a "timeout" error is a time-out).
function M.exchange(method, host, port, path, headers, body, max, readTimeout)
	local socket = require "eco.socket"
	local sock, err = socket.connect_tcp(host, port or 80)
	if not sock then return nil, ("dial tcp %s:%d: %s"):format(host, port or 80, tostring(err)) end
	return M.exchangeOn(sock, method, host, path, headers, body, max, readTimeout)
end

-- sendWithin writes data to sock, waiting at most secs each time it has to wait for room. lua-eco's send has no time
-- limit: a unit that stops reading (a zero window) would hold it, the socket and whatever the call holds (a firmware
-- image in use) forever. So the bytes go with write(2) on the socket's fd (lua-eco's sockets are non-blocking), and an
-- eco io watcher with a timeout waits for room (stopped by eco on its timeout: nothing is left waiting).
function M.sendWithin(sock, data, secs)
	local efile = require "eco.file"
	local fd = sock:getfd()
	local w
	local off = 1
	while off <= #data do
		local n, err = efile.write(fd, off == 1 and data or data:sub(off))
		if n then
			off = off + n
		elseif type(err) == "string" and (err:lower():find("temporarily", 1, true) or err:lower():find("again", 1, true)) then
			w = w or U.eco.watcher(U.eco.IO, fd, U.eco.WRITE)
			local ok, werr = w:wait(secs)
			if not ok then return nil, werr == "timeout" and "timeout" or tostring(werr) end
		else
			return nil, tostring(err)
		end
	end
	return #data
end

-- exchangeOn is exchange over a connected socket (a tunnel's). body: a string, or a streamed one {length = n, parts =
-- {string or {file = path, length = n}, ...}} (a firmware image, never held in memory whole). Every write is bounded
-- (sendWithin: the read timeout for each wait for room); a stalled unit fails the call with "timeout".
function M.exchangeOn(sock, method, host, path, headers, body, max, readTimeout)
	local wt = readTimeout or M.readTimeout
	local req = { ("%s %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n"):format(method, path, host) }
	for _, h in ipairs(headers or {}) do req[#req + 1] = h[1] .. ": " .. h[2] .. "\r\n" end
	local streamed = type(body) == "table"
	if body then req[#req + 1] = "Content-Length: " .. (streamed and body.length or #body) .. "\r\n" end
	req[#req + 1] = "\r\n"
	if body and not streamed then req[#req + 1] = body end
	local data = table.concat(req)
	local _, serr = M.sendWithin(sock, data, wt)
	if streamed and not serr then
		for _, part in ipairs(body.parts) do
			if type(part) == "string" then
				_, serr = M.sendWithin(sock, part, wt)
			else
				local f, ferr = io.open(part.file, "rb")
				if not f then serr = ferr end
				local left = part.length
				while f and not serr and left > 0 do
					local d = f:read(math.min(left, 65536))
					if not d then serr = "the image is shorter than its size" break end
					left = left - #d
					_, serr = M.sendWithin(sock, d, wt)
				end
				if f then f:close() end
			end
			if serr then break end
		end
	end
	if serr then
		sock:close()
		if serr == "timeout" then return nil, "timeout" end
		return nil, "write: " .. tostring(serr)
	end
	local rt = readTimeout or M.readTimeout
	local line, rerr = sock:recv("l", rt)
	if not line then
		sock:close()
		return nil, rerr == "timeout" and "timeout" or ("read: " .. tostring(rerr))
	end
	local code = tonumber(line:match("^HTTP/1%.%d (%d%d%d)"))
	if not code then
		sock:close()
		return nil, "not an HTTP answer"
	end
	local head = { code = code, headers = {} }
	for _ = 1, 100 do
		local h, herr = sock:recv("l", rt)
		if not h then
			sock:close()
			return nil, herr == "timeout" and "timeout" or ("read: " .. tostring(herr))
		end
		h = h:gsub("\r$", "")
		if h == "" then break end
		local k, v = h:match("^([^:]+):%s*(.-)%s*$")
		if k then head.headers[k:lower()] = v end
	end
	max = max or M.MaxBody
	local chunks, total = {}, 0
	local function add(d)
		total = total + #d
		if total > max then return "the answer is too large" end
		chunks[#chunks + 1] = d
	end
	local te, cl = (head.headers["transfer-encoding"] or ""):lower(), tonumber(head.headers["content-length"] or "")
	local perr
	if method == "HEAD" or code == 204 or code == 304 then
		-- no body
	elseif te:find("chunked", 1, true) then
		while true do
			local sz, e = sock:recv("l", rt)
			if not sz then perr = e break end
			local n = tonumber((sz:gsub(";.*", "")):match("^%s*(%x+)"), 16)
			if not n then perr = "bad chunk" break end
			if n == 0 then break end
			local d, e2 = sock:recvfull(n, rt)
			if not d then perr = e2 break end
			perr = add(d)
			if perr then break end
			sock:recv("l", rt)
		end
	elseif cl then
		if cl > max then
			perr = "the answer is too large"
		elseif cl > 0 then
			local d, e = sock:recvfull(cl, rt)
			if d then perr = add(d) else perr = e end
		end
	else
		while true do
			local d, e = sock:recv(16384, rt)
			if not d then
				if e ~= "closed" and e ~= "eof" then perr = e end
				break
			end
			perr = add(d)
			if perr then break end
		end
	end
	sock:close()
	if perr then return nil, perr == "timeout" and "timeout" or tostring(perr) end
	return head, table.concat(chunks)
end

-- ---------------------------------------------------------------- logins (Rc32Store): /etc/segap/rc32.json, 0600

local Logins = {}
Logins.__index = Logins
M.DefaultLogin = "admin"

function M.logins(sys, file) return setmetatable({ sys = sys, file = file, mem = {} }, Logins) end

function Logins:read()
	if not self.file then return self.mem end
	local data = self.sys:readFile(self.file)
	local m = data and json.decode(data)
	local out = {}
	if type(m) == "table" then
		for k, v in pairs(m) do
			if type(v) == "table" then
				out[k] = { user = type(v.user) == "string" and v.user or "", pass = type(v.pass) == "string" and v.pass or "",
					pendingPass = type(v.pendingPass) == "string" and v.pendingPass or "" }
			end
		end
	end
	return out
end

function Logins:write(all)
	if not self.file then
		self.mem = all
		return true
	end
	local o = json.obj()
	for _, k in ipairs(U.keys(all)) do
		local l = all[k]
		json.set(o, k, json.obj({ { "user", l.user }, { "pass", l.pass }, { "pendingPass", (l.pendingPass or "") ~= "" and l.pendingPass or nil } }))
	end
	return self.sys:writeFile(self.file, json.encode(o, "  ") .. "\n", "0600")
end

function Logins:get(serial)
	local l = self:read()[serial]
	if not l then return { user = M.DefaultLogin, pass = M.DefaultLogin, pendingPass = "" } end
	if l.user == "" then l.user = M.DefaultLogin end
	return l
end

function Logins:update(serial, f)
	local all = self:read()
	local old = all[serial]
	local base = old or { user = M.DefaultLogin, pass = M.DefaultLogin, pendingPass = "" }
	local n = f({ user = base.user, pass = base.pass, pendingPass = base.pendingPass or "" })
	if old and n.user == old.user and n.pass == old.pass and (n.pendingPass or "") == (old.pendingPass or "") then return true end
	all[serial] = n
	return self:write(all)
end

function Logins:set(serial, user, pass)
	user = U.trim(user or "")
	if user == "" then user = M.DefaultLogin end
	return self:update(serial, function() return { user = user, pass = pass, pendingPass = "" } end)
end

function Logins:setPending(serial, pass)
	return self:update(serial, function(l) l.pendingPass = pass return l end)
end

function Logins:clearPending(serial)
	return self:update(serial, function(l) l.pendingPass = "" return l end)
end

function Logins:confirm(serial, pass)
	return self:update(serial, function(l)
		if pass == l.pass then
		elseif pass == l.pendingPass then
			l.pass, l.pendingPass = pass, ""
		else
			l.pass = pass
		end
		return l
	end)
end

local function passwords(l)
	if (l.pendingPass or "") ~= "" and l.pendingPass ~= l.pass then return { l.pass, l.pendingPass } end
	return { l.pass }
end

-- ---------------------------------------------------------------- the board's API (Rc32Api)

-- apiError: what the UIs show (the app's Rc32Error.friendly); kind: unauthorized, forbidden, unreachable, http, bad.
local function apiError(kind, code, msg)
	local text
	if kind == "unauthorized" then
		text = "Wrong board password"
	elseif kind == "forbidden" then
		text = "The board refuses SegAP: " .. (U.trim(msg or "") ~= "" and msg or "access denied")
	elseif kind == "unreachable" then
		text = "Can't reach the board"
	elseif kind == "http" then
		text = U.trim(msg or "") ~= "" and msg or ("The board answered with an error (HTTP %d)"):format(code or 0)
	else
		text = "The board sent an answer SegAP doesn't understand"
	end
	return { kind = kind, code = code, message = text }
end

local function errorText(body)
	local o = json.decode(body or "")
	if type(o) == "table" and type(o.error) == "string" and U.trim(o.error) ~= "" then return o.error end
	return U.trim(body or ""):sub(1, 200)
end

local API = {}
API.__index = API

function M.api(host, serial, logins) return setmetatable({ host = host, serial = serial, logins = logins }, API) end

function API:request(method, path, body)
	local login = self.logins:get(self.serial)
	for _, pass in ipairs(passwords(login)) do
		local headers = { { "Authorization", "Basic " .. U.b64(login.user .. ":" .. pass) }, { "X-Requested-With", "SegAP" },
			{ "Cache-Control", "no-cache" } }
		if method == "POST" then headers[#headers + 1] = { "Content-Type", "application/json" } end
		local head, resp = M.exchange(method, self.host, 80, path, headers, body)
		if not head then return nil, apiError("unreachable", 0, resp) end
		local code = head.code
		if code ~= 401 then
			if code >= 200 and code <= 299 then
				self.logins:confirm(self.serial, pass)
				local t = U.trim(resp)
				local v = json.decode(t)
				if t:sub(1, 1) ~= "{" or type(v) ~= "table" then return nil, apiError("bad") end
				return v, nil, t
			elseif code == 403 then
				return nil, apiError("forbidden", code, U.trim(resp):sub(1, 200))
			end
			return nil, apiError("http", code, errorText(resp))
		end
	end
	return nil, apiError("unauthorized", 401)
end

function API:get(path) return self:request("GET", path, nil) end
function API:post(path, body) return self:request("POST", path, body or "") end

function M.canonicalIPv4(s)
	local v = C.parseIPv4(s)
	return v ~= nil and v ~= 0 and C.fmtIPv4(v) == s
end

-- ---------------------------------------------------------------- the console

M.ConsoleWait = 4

local function lineList(out)
	local t = {}
	for l in (out:gsub("\r", "") .. "\n"):gmatch("([^\n]*)\n") do t[#t + 1] = U.trim(l) end
	return t
end

local function jsonObject(line)
	if line:sub(-1) ~= "}" then return nil end
	local i = line:find("{", 1, true)
	if not i then return nil end
	local t = line:sub(i)
	local v = json.decode(t)
	if type(v) ~= "table" or json.isarr(v) then return nil end
	return t, v
end

-- parseReply picks the answer: the last OK/ERR line, the last JSON line.
function M.parseReply(out)
	local r = { raw = out:gsub("\r", "") }
	for _, line in ipairs(lineList(out)) do
		if line ~= "" then
			if line == "OK" or U.has(line, "OK ") or line == "ERR" or U.has(line, "ERR ") then r.result = line end
			local t, v = jsonObject(line)
			if t then r.jsonText, r.json = t, v end
		end
	end
	return r
end

function M.replyOK(r) return r.result == "OK" or U.has(r.result or "", "OK ") end

function M.replyErr(r)
	local res = r.result or ""
	if res == "ERR" or U.has(res, "ERR ") then return U.trim(res:sub(4)), true end
	return "", false
end

local function doneJSON(out)
	for _, line in ipairs(lineList(out)) do
		if jsonObject(line) then return true end
	end
	return false
end

local function doneResult(out)
	local errs = 0
	for _, line in ipairs(lineList(out)) do
		if line == "OK" or U.has(line, "OK ") then return true end
		if line == "ERR" or U.has(line, "ERR ") then errs = errs + 1 end
	end
	return errs >= 2
end
M.doneJSON, M.doneResult = doneJSON, doneResult

-- rawTTY sets the open tty to 115200 raw 8N1, no echo, no hang-up on close (never 1200 baud: that reboots the
-- ESP32-S3 into its bootloader). With lua-eco's termios module (lua-eco-termios) in code; else with stty
-- (BusyBox's, or coreutils-stty). Stock OpenWrt 22.03 BusyBox has no stty: one of the two must be installed.
function M.rawTTY(sys, fd, path)
	local ok, termios = pcall(require, "eco.termios")
	if ok then
		local attr, err = termios.tcgetattr(fd)
		if not attr then return path .. " is not a terminal: " .. tostring(err) end
		local t = attr:clone()
		t:clr_flag("i", termios.IGNBRK | termios.BRKINT | termios.PARMRK | termios.ISTRIP | termios.INLCR | termios.IGNCR |
			termios.ICRNL | termios.IXON | termios.IXOFF)
		t:clr_flag("o", termios.OPOST)
		t:clr_flag("l", termios.ECHO | termios.ECHONL | termios.ICANON | termios.ISIG | termios.IEXTEN)
		t:clr_flag("c", termios.CSIZE | termios.PARENB | termios.CSTOPB | termios.HUPCL)
		t:set_flag("c", termios.CSIZE | termios.CREAD | termios.CLOCAL) -- CSIZE all set = CS8
		t:set_cc(termios.VMIN, 1)
		t:set_cc(termios.VTIME, 0)
		t:set_speed(termios.B115200)
		local sok, serr = termios.tcsetattr(fd, termios.TCSANOW, t)
		if not sok then return path .. ": can't set 115200 raw: " .. tostring(serr) end
		termios.tcflush(fd, termios.TCIFLUSH)
		return nil
	end
	local err = sys:exec({ "stty", "-F", path, "115200", "raw", "-echo", "-echoe", "-echok", "cs8", "-parenb", "-cstopb",
		"clocal", "cread", "-hupcl" })
	if err then
		if err:find("not found", 1, true) or err:find("No such file", 1, true) or err:find("status 127", 1, true) then
			return "the board's USB console needs lua-eco's termios module or stty: opkg install lua-eco-termios (or coreutils-stty)"
		end
		return path .. ": can't set 115200 raw: " .. err
	end
end

-- talk is one conversation on /dev/<tty>: "\n<line>\n" out, then what the board prints for up to wait seconds
-- (less once done says the answer is complete).
function M.talk(sys, tty, line, wait, done)
	local file = require "eco.file"
	local bufio = require "eco.bufio"
	local path = "/dev/" .. tty
	local fd, err = file.open(path, file.O_RDWR | file.O_NOCTTY | file.O_NONBLOCK | file.O_CLOEXEC)
	if not fd then return nil, path .. ": " .. tostring(err) end
	local serr = M.rawTTY(sys, fd, path)
	if serr then
		file.close(fd)
		return nil, serr
	end
	local b = bufio.new(fd)
	-- What the board printed before (log lines) is not this answer.
	for _ = 1, 50 do
		if not b:read(4096, 0.05) then break end
	end
	local msg, off = "\n" .. line .. "\n", 1
	local deadline = U.uptime() + wait
	while off <= #msg do
		local n, werr = file.write(fd, msg:sub(off))
		if n then
			off = off + n
		elseif not (tostring(werr):find("temporarily", 1, true) or tostring(werr):find("again", 1, true)) then
			file.close(fd)
			return nil, path .. ": " .. tostring(werr)
		else
			U.sleep(0.01)
		end
		if U.uptime() > deadline then
			file.close(fd)
			return nil, path .. ": write timed out"
		end
	end
	local out = {}
	while true do
		local left = deadline - U.uptime()
		if left <= 0 then break end
		local d, rerr = b:read(4096, left)
		if d then
			out[#out + 1] = d
			if done and done(table.concat(out)) then break end
		elseif rerr ~= "timeout" then
			if #out > 0 then break end -- the board restarted while answering ("OK saved, rebooting")
			file.close(fd)
			return nil, path .. ": " .. tostring(rerr)
		end
	end
	file.close(fd)
	return table.concat(out)
end

-- Console commands (UsbOps): the direction, the USB LAN subnet, the admin password.
function M.modeCommand(mode, peerIP, netmask, gateway, dns1, dns2, sendWanAdmin)
	if mode == C.PHONE then
		local usbo = json.obj({ { "mode", "wan" } })
		if sendWanAdmin then json.set(usbo, "wan_admin", true) end
		return "config set " .. json.encode(json.sorted({ usb = json.sorted(usbo), wan = json.obj({ { "ifs", json.obj({ { "usb",
			json.sorted({ dhcp = false, ip = peerIP, mask = netmask, gw = gateway, dns1 = dns1, dns2 = dns2 }) } }) } }) }))
	end
	return 'config set {"usb":{"mode":"lan"}}'
end

function M.moveSubnetCommand(k)
	local function n(x) return ("192.168.%d.%d"):format(k, x) end
	return "config set " .. json.encode(json.obj({ { "usb", json.obj({ { "lan", json.sorted({ ip = n(1), mask = "255.255.255.0",
		dhcp_start = n(100), dhcp_end = n(199) }) } }) } }))
end

function M.passwordCommand(pass)
	return "config set " .. json.encode(json.obj({ { "sys", json.obj({ { "admin_pass", pass } }) } }))
end

function M.adminPassProblem(pass)
	if #pass < 4 then return "At least 4 characters" end
	if #pass > 63 then return "At most 63 characters" end
	if pass:find("[^\32-\126]") then return "Use plain ASCII characters only" end
	return ""
end

-- ---------------------------------------------------------------- status and clients (Rc32Status.kt)

local function s(v) return type(v) == "string" and v or "" end
local function int(v) return type(v) == "number" and math.tointeger(v >= 0 and math.floor(v) or math.ceil(v)) or nil end
local function strs(v)
	if type(v) ~= "table" then return nil end
	local out = {}
	for _, x in ipairs(v) do
		if type(x) == "string" then out[#out + 1] = x end
	end
	return out
end

function M.maskPrefix(mask)
	local m = C.parseIPv4(mask)
	if not m then return nil end
	local p, bit = 0, 1 << 31
	while bit ~= 0 and m & bit ~= 0 do
		p = p + 1
		bit = bit >> 1
	end
	if C.mask(p) ~= m then return nil end
	return p
end

-- parseStatus reads a status answer (a decoded object); nil unless it is HaLowRouter's (sys.fw and a usb object).
function M.parseStatus(o)
	if type(o) ~= "table" or type(o.sys) ~= "table" or U.trim(s(o.sys.fw)) == "" or type(o.usb) ~= "table" then return nil end
	local caps = type(o.sys.caps) == "table" and o.sys.caps or {}
	local st = { fw = o.sys.fw, hostname = s(o.sys.hostname), board = s(o.sys.board), uptimeS = int(o.sys.uptime),
		defaultPass = type(o.sys.default_pass) == "boolean" and o.sys.default_pass or nil,
		usbModes = strs(caps.usb_modes), halowModes = strs(caps.halow_modes), regions = strs(caps.regions) }
	local u = o.usb
	st.usb = { mode = s(u.mode) ~= "" and u.mode or "off", link = u.link == true, ip = s(u.ip), mask = s(u.mask), gw = s(u.gw),
		hostMac = s(u.host_mac), paused = s(u.paused), error = s(u.error), lanDefault = s(u.lan_default),
		wanAdmin = type(u.wan_admin) == "boolean" and u.wan_admin or nil }
	local h = type(o.halow) == "table" and o.halow or {}
	st.halow = { mode = s(h.mode), connected = h.connected == true, ssid = s(h.ssid), region = s(h.region),
		channel = int(h.channel), rssi = int(h.rssi) }
	local w = type(o.wifi) == "table" and o.wifi or {}
	st.wifi = { mode = s(w.mode), apSsid = s(w.ap_ssid) }
	st.lans = {}
	for _, l in ipairs(type(o.lans) == "table" and o.lans or {}) do
		if type(l) == "table" then
			st.lans[#st.lans + 1] = { iface = s(l.iface), up = l.up == true, ip = s(l.ip), mask = s(l.mask) }
		end
	end
	return st
end

function M.supportsUplink(st) return U.contains(st.usbModes, "wan") end
function M.paused(st) return st.usb.paused ~= "" end

function M.lanSubnets(st)
	local out = json.arr()
	for _, l in ipairs(st.lans) do
		if l.iface ~= "usb" and l.up then
			local ip, p = C.parseIPv4(l.ip), M.maskPrefix(l.mask)
			if ip and p then
				local c = ("%s/%d"):format(C.fmtIPv4(C.network(ip, p)), p)
				if not U.contains(out, c) then out[#out + 1] = c end
			end
		end
	end
	return out
end

function M.summarize(st)
	if not st then return nil end
	local function nonEmpty(v) if v and v ~= "" then return v end end
	return json.obj({ { "hostname", nonEmpty(st.hostname) }, { "fw", nonEmpty(st.fw) }, { "board", nonEmpty(st.board) },
		{ "usbMode", nonEmpty(st.usb.mode) }, { "uplinkMode", M.supportsUplink(st) }, { "paused", M.paused(st) or nil },
		{ "defaultPass", st.defaultPass }, { "halowMode", nonEmpty(st.halow.mode) }, { "halowSsid", nonEmpty(st.halow.ssid) },
		{ "halowConnected", st.halow.connected }, { "halowRssi", st.halow.rssi }, { "lanSubnets", M.lanSubnets(st) },
		{ "halowModes", st.halowModes and #st.halowModes > 0 and json.arr(st.halowModes) or nil },
		{ "regions", st.regions and #st.regions > 0 and json.arr(st.regions) or nil }, { "uptimeS", st.uptimeS } })
end

-- parseClients reads /api/clients (a decoded object): units and devices.
function M.parseClients(o)
	if type(o) ~= "table" or json.isarr(o) then return nil end
	local c = { self = s(o.self), units = {}, devices = {} }
	for _, u in ipairs(type(o.units) == "table" and o.units or {}) do
		if type(u) == "table" and s(u.name) ~= "" then
			local un = json.obj({ { "name", u.name }, { "ip", s(u.ip) ~= "" and u.ip or nil }, { "mac", s(u.mac) ~= "" and u.mac or nil },
				{ "parent", s(u.parent) ~= "" and u.parent or nil }, { "fw", s(u.fw) ~= "" and u.fw or nil }, { "self", u.self == true },
				{ "ageS", int(u.age_s) }, { "upRssi", int(u.up_rssi) }, { "upRttMs", int(u.up_rtt_ms) }, { "upLoss", int(u.up_loss) },
				{ "battery", int(u.battery) } })
			if type(u.gps) == "table" and s(u.gps.state) ~= "" then
				json.set(un, "gps", json.obj({ { "state", u.gps.state }, { "sats", int(u.gps.sats) } }))
			end
			json.set(un, "uptimeS", int(u.uptime_s))
			if type(u.ifs) == "table" then
				local ifs = json.arr()
				for _, e in ipairs(u.ifs) do
					if type(e) == "table" and s(e[1]) ~= "" then
						ifs[#ifs + 1] = json.obj({ { "iface", e[1] }, { "role", s(e[2]) }, { "up", e[3] == true } })
					end
				end
				if #ifs > 0 then json.set(un, "ifs", ifs) end
				json.set(un, "hasIfs", true)
			else
				json.set(un, "hasIfs", false)
			end
			c.units[#c.units + 1] = un
		end
	end
	for _, d in ipairs(type(o.devices) == "table" and o.devices or {}) do
		if type(d) == "table" and s(d.mac) ~= "" then
			local host = s(d.host) ~= "" and d.host or s(d.name)
			c.devices[#c.devices + 1] = { mac = d.mac, ip = s(d.ip), host = host, iface = s(d.iface), unit = s(d.unit),
				rssi = int(d.rssi), router = d.router == true or s(d.kind) == "router",
				active = type(d.active) ~= "boolean" or d.active, lastSeenS = int(d.last_seen_s), ["local"] = d["local"] == true,
				rttMs = int(d.rtt_ms), loss = int(d.loss) }
		end
	end
	return c
end

local function better(a, b)
	if a.active ~= b.active then return a.active end
	if a.unit == b.unit and a["local"] ~= b["local"] then return a["local"] end
	return (a.lastSeenS or (1 << 62)) < (b.lastSeenS or (1 << 62))
end

-- mergeDevices is one list from every link's view: each MAC once, without the router's own USB ends.
function M.mergeDevices(perLink, hostMACs)
	local own, index, out = {}, {}, {}
	for _, m in ipairs(hostMACs or {}) do own[m:lower()] = true end
	for _, pl in ipairs(perLink) do
		for _, d in ipairs(pl.clients and pl.clients.devices or {}) do
			local key = d.mac:lower()
			if not own[key] then
				local i = index[key]
				if i then
					if better(d, out[i].d) then out[i] = { id = pl.id, d = d } end
				else
					index[key] = #out + 1
					out[#out + 1] = { id = pl.id, d = d }
				end
			end
		end
	end
	local res = json.arr()
	for _, x in ipairs(out) do
		local d = x.d
		local function ne(v) if v ~= "" then return v end end
		res[#res + 1] = json.obj({ { "linkId", x.id }, { "mac", d.mac }, { "ip", ne(d.ip) }, { "host", ne(d.host) },
			{ "iface", ne(d.iface) }, { "unit", ne(d.unit) }, { "rssi", d.rssi }, { "router", d.router }, { "active", d.active },
			{ "lastSeenS", d.lastSeenS }, { "local", d["local"] }, { "rttMs", d.rttMs }, { "loss", d.loss } })
	end
	return res
end

-- ---------------------------------------------------------------- Manage board: the settings SegAP may change

local function oneOf(...)
	local vals = { ... }
	return function(v)
		if U.contains(vals, v) then return "" end
		return "must be one of " .. table.concat(vals, ", ")
	end
end

local function ssidCheck(v)
	if #v > 32 then return "a network name is at most 32 bytes" end
	if v:find("[%z\n\r\t]") then return "a network name can't contain control characters" end
	return ""
end

local function wpaCheck(v)
	if v ~= "" and (#v < 8 or #v > 63 or v:find("[^\32-\126]")) then
		return "a password is 8-63 plain ASCII characters (empty: an open network)"
	end
	return ""
end

local settable = {
	sys = {
		hostname = function(v)
			if not v:match("^[A-Za-z0-9%-]+$") or #v > 31 then return "the name must be 1-31 letters, digits or '-'" end
			return ""
		end,
		admin_pass = M.adminPassProblem,
	},
	halow = { mode = oneOf("off", "ap", "sta", "mesh_gw", "mesh_point"), ssid = ssidCheck, pass = wpaCheck,
		region = function(v)
			if not v:match("^%u%u%u?$") then return "a region is 2-3 capital letters (US, EU, JP...)" end
			return ""
		end },
	wifi = { mode = oneOf("off", "ap", "sta", "apsta"), ap_ssid = ssidCheck, ap_pass = wpaCheck },
}

-- checkChanges checks a partial board config; it returns the body to post and the new admin password, if any.
function M.checkChanges(changes)
	if type(changes) ~= "table" or json.isarr(changes) or next(changes) == nil then
		return nil, nil, 'changes must look like {"sys":{"hostname":"..."}}'
	end
	local out, probs, adminPass = {}, {}, nil
	for _, sec in ipairs(U.keys(changes)) do
		local keys = settable[sec] or {}
		local kv = changes[sec]
		if type(kv) ~= "table" then
			probs[#probs + 1] = ("SegAP can't change %s on the board"):format(sec)
		else
			for _, k in ipairs(U.keys(kv)) do
				local check, v = keys[k], kv[k]
				if not check then
					probs[#probs + 1] = ("SegAP can't change %s.%s on the board"):format(sec, k)
				elseif type(v) ~= "string" then
					probs[#probs + 1] = ("%s.%s must be text"):format(sec, k)
				else
					local p = check(v)
					if p ~= "" then
						probs[#probs + 1] = sec .. "." .. k .. ": " .. p
					else
						out[sec] = out[sec] or {}
						out[sec][k] = v
						if sec == "sys" and k == "admin_pass" then adminPass = v end
					end
				end
			end
		end
	end
	table.sort(probs)
	if #probs > 0 then return nil, nil, table.concat(probs, "; ") end
	local o = json.obj()
	for _, sec in ipairs(U.keys(out)) do json.set(o, sec, json.sorted(out[sec])) end
	return json.encode(o), adminPass
end

return M
