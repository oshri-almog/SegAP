-- A fake SegAP management server for the container test (lua-eco, plain HTTP on 127.0.0.1:18080):
--   POST /agent/v1/enroll   200 {deviceId, token, serverName} (403 for the code "BADCODE")
--   GET  /agent/v1/ws       the agent's WebSocket (Bearer tok-abc, else 401): after hello it sends welcome, then
--                           scripted requests (config.get, config.put with the new SSID, ts.authkey, an unknown
--                           op, status.get, watch.set, node.blob.put/drop, node.confirm.arm/cancel), answers pings
--                           with pongs, and logs every message the agent sends, one JSON line each, to
--                           /tmp/fake-mgmt.log.
--   eco fake-mgmt.lua <segap-lite/src>
package.path = arg[1] .. "/?.lua;" .. package.path
local socket = require "eco.socket"
local json = require "sg.json"
local WS = require "sg.ws"
local U = require "sg.util"

local LOG = "/tmp/fake-mgmt.log"
local function log(kind, data)
	local f = io.open(LOG, "a")
	f:write(json.encode(json.obj({ { "kind", kind }, { "data", data } })), "\n")
	f:close()
end

local function readHead(c)
	local line = c:recv("l", 10)
	if not line then return nil end
	local method, path = line:match("^(%S+) (%S+)")
	local h = {}
	while true do
		local l = c:recv("l", 10)
		if not l then return nil end
		l = l:gsub("\r$", "")
		if l == "" then break end
		local k, v = l:match("^([^:]+):%s*(.-)%s*$")
		if k then h[k:lower()] = v end
	end
	return method, path, h
end

local function reply(c, code, body)
	c:send(("HTTP/1.1 %d X\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s"):format(code, #body, body))
end

local function wsSession(c, h)
	if h["authorization"] ~= "Bearer tok-abc" then
		reply(c, 401, '{"error":"unauthorized"}')
		log("ws-refused", h["authorization"] or "")
		return
	end
	c:send("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " ..
		WS.acceptKey(h["sec-websocket-key"] or "") .. "\r\n\r\n")
	local function send(obj) c:send(WS.encodeFrame(WS.OP_TEXT, json.encode(obj), false)) end
	local function readfull(n) return c:recvfull(n, 120) end
	local reqN, pending, rev = 0, {}, nil
	local function req(op, args)
		reqN = reqN + 1
		local id = "r" .. reqN
		pending[id] = op
		send(json.obj({ { "t", "req" }, { "id", id }, { "op", op }, { "args", args or json.obj() }, { "timeoutMs", 20000 } }))
	end
	while true do
		local f = WS.readFrame(readfull)
		if not f then
			log("ws-closed", "")
			return
		end
		if f.op == WS.OP_PING then
			c:send(WS.encodeFrame(WS.OP_PONG, f.payload, false))
			log("ping", f.payload)
		elseif f.op == WS.OP_CLOSE then
			log("close", tostring((WS.parseClose(f.payload))))
			return
		elseif f.op == WS.OP_TEXT then
			local m = json.decode(f.payload)
			if m.t == "res" then m.op = pending[m.id] end
			log(m.t or "?", m)
			if m.t == "hello" then
				send(json.obj({ { "t", "welcome" }, { "deviceId", "dev-1" }, { "name", "AR300M test" }, { "time", U.nowms() },
					{ "telemetry", json.obj({ { "intervalS", 5 }, { "watchIntervalS", 2 }, { "location", true } }) } }))
				req("config.get")
			elseif m.t == "res" and m.id == "r1" and m.ok then
				rev = m.data.rev
				local cfg = m.data.config
				cfg.ssid = "FromServer"
				req("config.put", json.obj({ { "config", cfg }, { "baseRev", rev } }))
			elseif m.t == "res" and m.id == "r2" then
				req("config.put", json.obj({ { "config", json.obj({ { "ssid", "" }, { "groups", json.arr() } }) },
					{ "baseRev", m.ok and m.data.rev or "" } }))
			elseif m.t == "res" and m.id == "r3" then
				req("ts.authkey", json.obj({ { "group", "g1" }, { "key", "tskey-auth-secret" } }))
			elseif m.t == "res" and m.id == "r4" then
				req("bogus.op")
			elseif m.t == "res" and m.id == "r5" then
				req("status.get")
			elseif m.t == "res" and m.id == "r6" then
				req("watch.set", json.obj({ { "seconds", 30 } }))
			elseif m.t == "res" and m.id == "r7" then
				local img = "a tiny fictional image"
				req("node.blob.put", json.obj({ { "blobId", "tiny" }, { "size", #img }, { "sha256", U.sha256hex(img) }, { "offset", 0 },
					{ "data", U.b64(img) } }))
			elseif m.t == "res" and m.id == "r8" then
				req("node.blob.drop", json.obj({ { "blobId", "tiny" } }))
			elseif m.t == "res" and m.id == "r9" then
				-- a confirm for a board this router doesn't have on USB: the whole arm is invalid
				req("node.confirm.arm", json.obj({ { "armId", "job1-x" }, { "downMs", 15000 }, { "validMs", 60000 }, { "confirms", json.arr({
					json.obj({ { "target", json.obj({ { "serial", "0E5EA1000042" } }) }, { "method", "POST" }, { "path", "/api/config/confirm" },
						{ "query", json.obj({ { "rev", "1a2b3c4d5e6f7081" } }) },
						{ "headers", json.obj({ { "X-HLR-Auth", "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=" .. ("c"):rep(64) } }) } }) }) } }))
			elseif m.t == "res" and m.id == "r10" then
				req("node.confirm.cancel", json.obj({ { "armId", "job1-x" } }))
			end
		end
	end
end

local ln = assert(socket.listen_tcp("127.0.0.1", 18080, { reuseaddr = true }))
os.remove(LOG)
log("listening", "127.0.0.1:18080")
while true do
	local c = ln:accept()
	if c then
		eco.run(function()
			local method, path, h = readHead(c)
			if method == "POST" and path == "/agent/v1/enroll" then
				local body = c:recvfull(tonumber(h["content-length"] or "0") or 0, 10) or ""
				local o = json.decode(body) or {}
				log("enroll", o)
				if o.code == "BADCODE" then
					reply(c, 403, '{"error":"unknown code"}')
				else
					reply(c, 200, '{"deviceId":"dev-1","token":"tok-abc","serverName":"Test server"}')
				end
			elseif method == "GET" and path == "/agent/v1/ws" then
				wsSession(c, h)
			else
				reply(c, 404, "{}")
			end
			c:close()
		end)
	end
end
