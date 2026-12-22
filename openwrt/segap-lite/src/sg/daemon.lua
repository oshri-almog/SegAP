-- `segapd run`: the local API on the unix socket /var/run/segapd.sock (newline-delimited JSON {method, params} ->
-- {result} | {error}) and over HTTP on 127.0.0.1 (POST /ctl/<method>, the token from /var/run/segapd/token), the
-- once-a-second tick, the log ring. The same methods and answers as the Go edition; ts_* answer that segap-lite
-- has no Tailscale nodes.
local json = require "sg.json"
local U = require "sg.util"
local C = require "sg.config"
local Ctl = require "sg.controller"

local M = {}
M.DefaultHTTPPort = 7380
M.Socket = "/var/run/segapd.sock"
M.RunDir = "/var/run/segapd"

-- ---------------------------------------------------------------- the log

function M.logbuf(max, echo)
	local lb = { lines = {}, max = max or 1000 }
	function lb.logf(fmt, ...)
		local ok, msg = pcall(string.format, fmt, ...)
		if not ok then msg = fmt end
		local line = os.date("%Y-%m-%d %H:%M:%S") .. " " .. msg
		lb.lines[#lb.lines + 1] = line
		if #lb.lines > lb.max then table.remove(lb.lines, 1) end
		if echo then io.stderr:write(line, "\n") end
	end
	function lb.last(n)
		local total = #lb.lines
		if not n or n <= 0 or n > total then n = total end
		local out = json.arr()
		for i = total - n + 1, total do out[#out + 1] = lb.lines[i] end
		return out
	end
	return lb
end

-- ---------------------------------------------------------------- results in the Go edition's shapes

local function ok() return json.obj({ { "ok", true } }) end

local function strArr(list)
	if not list or #list == 0 then return nil end
	return json.arr(U.copy(list))
end

local function reportJSON(rep)
	if not rep then return nil end
	return json.obj({ { "changed", rep.changed == true }, { "reloadedRadios", strArr(rep.reloadedRadios) },
		{ "firewallReloaded", rep.firewallReloaded or nil }, { "dnsmasqRestarted", rep.dnsmasqRestarted or nil },
		{ "warnings", strArr(rep.warnings) } })
end

local function applyJSON(r)
	return json.obj({ { "ok", r.ok == true }, { "token", r.token }, { "problems", r.problems and #r.problems > 0 and Ctl.problemsJSON(r.problems) or nil },
		{ "warnings", strArr(r.warnings) }, { "report", reportJSON(r.report) } })
end

local function linkSaveJSON(r)
	return json.obj({ { "ok", r.ok == true }, { "id", r.id }, { "problems", r.problems and #r.problems > 0 and Ctl.problemsJSON(r.problems) or nil },
		{ "warnings", strArr(r.warnings) }, { "op", r.op } })
end

local function errText(err)
	if type(err) == "table" then return err.message or "failed" end
	return tostring(err)
end

-- ---------------------------------------------------------------- dispatch

local D = {}
D.__index = D

function M.new(ctl, log, agent)
	return setmetatable({ ctl = ctl, log = log, agent = agent }, D)
end

local tsMethods = { ts_info = true, ts_install = true, ts_login = true, ts_logout = true, ts_auth_key = true,
	ts_exit_nodes = true, ts_restart = true, ts_gc = true }
M.liteNoTs = "not available in segap-lite: per-network Tailscale nodes need the full SegAP edition (segapd)"

local function str(p, k) return type(p[k]) == "string" and p[k] or "" end

-- handle runs one method: result, or nil and an error message.
function D:handle(method, p)
	if type(p) ~= "table" then p = {} end
	local m = (method or ""):gsub("-", "_")
	local c = self.ctl
	if m == "ping" then return ok() end
	if m == "status" then return require("sg.status").toJSON(c:status()) end
	if m == "config_get" then return c:configGet() end
	if m == "validate" then return c:validate(p.config) end
	if m == "apply" then
		local r, err = c:apply(p)
		if not r then return nil, err end
		return applyJSON(r)
	end
	if m == "confirm" then
		local r, err = c:confirm(str(p, "token"))
		if not r then return nil, err end
		return ok()
	end
	if m == "rollback" then
		local r, err = c:rollback()
		if not r then return nil, err end
		return ok()
	end
	if m == "start" then
		local err = c:start()
		if err then return nil, err end
		return ok()
	end
	if m == "stop" or m == "teardown" then
		local err = c:stop(m == "stop")
		if err then return nil, err end
		return ok()
	end
	if m == "port_hotplug" then return c:portHotplug(str(p, "action"), str(p, "device")) end
	if m == "logs" then
		local n = math.tointeger(p.lines) or 0
		if n == 0 then n = 200 end
		return json.obj({ { "lines", self.log.last(n) } })
	end
	if tsMethods[m] then return nil, M.liteNoTs end
	if U.has(m, "mgmt_") then return self:handleMgmt(m, p) end
	local r, err, handled = self:handleUsb(m, p)
	if handled then return r, err end
	return nil, ("unknown method %q"):format(method or "")
end

function D:handleUsb(m, p)
	local c, u = self.ctl, self.ctl.usb
	local function okOr(r, err)
		if r == nil and err then return nil, err, true end
		return r == true and ok() or r, nil, true
	end
	if m == "usb_status" then return c:usbStatus(), nil, true end
	if m == "usb_link_save" then
		local r, err = c:usbLinkSave({ link = p.link, reachFrom = type(p.reachFrom) == "table" and p.reachFrom or nil })
		if not r then return nil, err, true end
		return linkSaveJSON(r), nil, true
	end
	if m == "usb_link_delete" then
		local r, err = c:usbLinkDelete(str(p, "id"))
		if not r then return nil, err, true end
		return linkSaveJSON(r), nil, true
	end
	if m == "usb_direction" then return okOr(c:usbDirection(str(p, "id"), str(p, "mode"))) end
	if m == "usb_enable_networking" then
		local mode = str(p, "mode")
		if mode == "" then mode = C.RC32 end
		return okOr(c:usbEnableNetworking(str(p, "serial"), mode))
	end
	if m == "usb_move_subnet" then return okOr(c:usbMoveSubnet(str(p, "id"))) end
	if m == "board_get" then return okOr(u:boardGet(str(p, "id"), str(p, "what"))) end
	if m == "board_set" then return okOr(u:boardSet(str(p, "id"), p.changes)) end
	if m == "board_reboot" then return okOr(u:boardReboot(str(p, "id"))) end
	if m == "board_fw" then
		return okOr(u:boardFw(str(p, "id"), str(p, "action"), str(p, "version")))
	end
	if m == "board_login" then
		local serial = str(p, "serial")
		local l = c:usbStatusLink(str(p, "id"))
		if l then serial = l.serial end
		if serial == "" then return nil, "board_login needs {id} or {serial}", true end
		return okOr(u:boardLogin(str(p, "id"), serial, str(p, "user"), str(p, "pass"), p.test == true))
	end
	if m == "board_password_reset" then
		local serial = str(p, "serial")
		local l = c:usbStatusLink(str(p, "id"))
		if l and serial == "" then serial = l.serial end
		return okOr(c:boardPasswordReset(serial, str(p, "password")))
	end
	if m == "watch" then
		local on = p.on ~= false
		u:watch(on, math.tointeger(p.seconds) or 0)
		return json.obj({ { "ok", true }, { "watching", on } }), nil, true
	end
	if m == "usb_dhcp_event" then return okOr(c:usbDhcpEvent(p)) end
	if m == "usb_hotplug" then return okOr(c:usbHotplug()) end
	if m == "usb_console" then return okOr(u:consoleLine(str(p, "serial"), str(p, "line"))) end
	return nil, nil, false
end

function D:handleMgmt(m, p)
	local a = self.agent
	if not a then return nil, "the management agent is not running" end
	if m == "mgmt_status" then return a:status() end
	if m == "mgmt_enroll" then return a:enroll(p) end
	if m == "mgmt_connect" or m == "mgmt_disconnect" then
		local err = a:setEnabled(m == "mgmt_connect")
		if err then return nil, err end
		return ok()
	end
	if m == "mgmt_remove" then
		local err = a:remove()
		if err then return nil, err end
		return ok()
	end
	return nil, ("unknown method %q"):format(m)
end

-- call runs a method safely and returns the answer line's object.
function D:call(method, params)
	local okc, res, err = pcall(self.handle, self, method, params)
	if not okc then
		self.log.logf("%s: %s", method, tostring(res))
		return json.obj({ { "error", "internal error: " .. tostring(res) } })
	end
	if res == nil then return json.obj({ { "error", errText(err or "failed") } }) end
	return json.obj({ { "result", res } })
end

-- ---------------------------------------------------------------- the servers

local function writeHTTP(sock, code, body)
	local text = ({ [200] = "OK", [400] = "Bad Request", [403] = "Forbidden", [404] = "Not Found", [405] = "Method Not Allowed",
		[413] = "Payload Too Large" })[code]
	sock:send(("HTTP/1.1 %d %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n%s")
		:format(code, text, #body, body))
end

local function httpError(sock, code, msg)
	writeHTTP(sock, code, json.encode(json.obj({ { "error", msg } })))
end

local maxBody = 2 * 1024 * 1024

local function readRequest(sock)
	local line, err = sock:recv("l", 10)
	if not line then return nil, err end
	local method, path, ver = line:gsub("\r$", ""):match("^(%S+) (%S+) (%S+)$")
	if not method or not U.has(ver, "HTTP/1.") then return nil, "bad request line" end
	local req = { method = method, path = path }
	local length, chunked = -1, false
	for n = 0, 65 do
		if n > 64 then return nil, "too large" end
		local h, herr = sock:recv("l", 10)
		if not h then return nil, herr end
		h = h:gsub("\r$", "")
		if h == "" then break end
		local k, v = h:match("^([^:]+):(.*)$")
		if not k then return nil, "bad header" end
		k, v = U.trim(k):lower(), U.trim(v)
		if k == "content-length" then
			length = tonumber(v)
			if not length or length < 0 then return nil, "bad content-length" end
		elseif k == "transfer-encoding" then
			chunked = v:lower():find("chunked", 1, true) ~= nil
		elseif k == "x-segapd-token" then
			req.token = v
		end
	end
	if chunked then
		local parts, total = {}, 0
		while true do
			local l, e = sock:recv("l", 10)
			if not l then return nil, e end
			local n = tonumber((l:gsub(";.*", "")):match("^%s*(%x+)"), 16)
			if not n then return nil, "bad chunk" end
			if n == 0 then
				repeat
					local t = sock:recv("l", 10)
				until not t or U.trim(t) == ""
				break
			end
			total = total + n
			if total > maxBody then return nil, "too large" end
			local d, e2 = sock:recvfull(n, 10)
			if not d then return nil, e2 end
			parts[#parts + 1] = d
			sock:recv("l", 10)
		end
		req.body = table.concat(parts)
	elseif length > maxBody then
		return nil, "too large"
	elseif length > 0 then
		local d, e = sock:recvfull(length, 10)
		if not d then return nil, e end
		req.body = d
	end
	return req
end

local function constEq(a, b)
	if #a ~= #b then return false end
	local r = 0
	for i = 1, #a do r = r | (a:byte(i) ~ b:byte(i)) end
	return r == 0
end

function D:serveHTTP(sock)
	local req, err = readRequest(sock)
	if not req then
		if err == "too large" then httpError(sock, 413, "request too large") else httpError(sock, 400, "bad request") end
		return
	end
	local name = req.path:gsub("%?.*$", ""):match("^/ctl/(.*)$")
	if not name or not name:match("^[a-z][a-z_%-]*$") or #name > 40 then return httpError(sock, 404, "not found") end
	if req.method ~= "POST" and req.method ~= "GET" then return httpError(sock, 405, "POST /ctl/<method>") end
	local token, body = req.token, U.trim(req.body or "")
	local params
	if (token or "") == "" and body ~= "" then
		local env = json.decode(body)
		if type(env) ~= "table" or json.isarr(env) then return httpError(sock, 403, "no token") end
		token, params = env.token, env.params
		if type(token) ~= "string" then token = "" end
	elseif body ~= "" then
		params = json.decode(body)
		if params == nil then return httpError(sock, 400, "the params are not JSON") end
	end
	if (token or "") == "" or not constEq(token, self.token or "\0") then return httpError(sock, 403, "wrong or missing token") end
	if params == json.null then params = nil end
	writeHTTP(sock, 200, json.encode(self:call(name, params)))
end

function D:serveUnix(sock)
	while true do
		local line = sock:recv("l", 600)
		if not line then return end
		if U.trim(line) ~= "" then
			local req = json.decode(line)
			local resp
			if type(req) ~= "table" then
				resp = json.obj({ { "error", "bad request: not JSON" } })
			else
				local params = req.params
				if params == json.null then params = nil end
				resp = self:call(type(req.method) == "string" and req.method or "", params)
			end
			local _, err = sock:send(json.encode(resp) .. "\n")
			if err then return end
		end
	end
end

-- run serves until SIGTERM/SIGINT.
function D:run(opts)
	local socket = require "eco.socket"
	local esys = require "eco.sys"
	local time = require "eco.time"
	local sys, log = self.ctl.sys, self.log
	local path = opts.socket or M.Socket
	local probe = socket.connect_unix(path)
	if probe then
		probe:close()
		return "segapd is already running"
	end
	os.remove(path)
	sys:mkdirAll(path:match("^(.*)/[^/]+$"))
	local ln, err = socket.listen_unix(path)
	if not ln then return "listen " .. path .. ": " .. tostring(err) end
	sys:exec({ "chmod", "600", path })
	sys:mkdirAll(self.ctl.paths.runDir)
	local hl
	local port = opts.httpPort or M.DefaultHTTPPort
	local runDir = opts.runDir or M.RunDir
	if port > 0 then
		hl, err = socket.listen_tcp("127.0.0.1", port, { reuseaddr = true })
		if not hl then
			log.logf("local API on 127.0.0.1:%d: %s", port, tostring(err))
		else
			self.token = U.randhex(16)
			sys:mkdirAll(runDir)
			sys:exec({ "chmod", "700", runDir })
			sys:writeFile(runDir .. "/token", self.token .. "\n", "0600")
			sys:writeFile(runDir .. "/port", tostring(port) .. "\n", "0600")
			log.logf("local API on http://127.0.0.1:%d", port)
		end
	end
	local function cleanup()
		pcall(function() ln:close() end)
		os.remove(path)
		if hl then
			pcall(function() hl:close() end)
			os.remove(runDir .. "/token")
			os.remove(runDir .. "/port")
		end
	end
	local function quit(sig)
		log.logf("segapd exiting (%s)", sig)
		cleanup()
		os.exit(0)
	end
	esys.signal(esys.SIGTERM, quit, "SIGTERM")
	esys.signal(esys.SIGINT, quit, "SIGINT")
	esys.signal(esys.SIGHUP, function() end)
	log.logf("segapd running (segap-lite)")
	eco.run(function()
		while true do
			local s = ln:accept()
			if s then eco.run(function()
				local okc, e = pcall(self.serveUnix, self, s)
				if not okc then log.logf("local API: %s", tostring(e)) end
				s:close()
			end) end
		end
	end)
	if hl then
		eco.run(function()
			while true do
				local s = hl:accept()
				if s then eco.run(function()
					local okc, e = pcall(self.serveHTTP, self, s)
					if not okc then log.logf("local API: %s", tostring(e)) end
					s:close()
				end) end
			end
		end)
	end
	local okc, e = pcall(self.ctl.init, self.ctl)
	if not okc then log.logf("init: %s", tostring(e)) end
	if self.agent then eco.run(function() self.agent:run() end) end
	eco.run(function()
		while true do
			time.sleep(1)
			local okt, te = pcall(self.ctl.tick, self.ctl)
			if not okt then log.logf("tick: %s", tostring(te)) end
		end
	end)
end

return M
