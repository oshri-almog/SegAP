-- HaLowRouter 1.10 relaying on real sockets (console.sh runs it under lua-eco): node.http through a via unit's tunnel
-- (the HLRT1 line, its refusals), and a firmware image handed over in pieces then uploaded as multipart through it.
-- A fake via unit listens on 127.0.0.1. Test data is fictional.
--   eco relay.lua <segap-lite/src>
package.path = arg[1] .. "/?.lua;" .. package.path
local mg = require "sg.mgmt"
local B = require "sg.board"
local S = require "sg.sys"
local U = require "sg.util"
local json = require "sg.json"
local socket = require "eco.socket"

local failed, n = 0, 0
local function check(name, ok, info)
	n = n + 1
	if ok then
		print("  PASS  " .. name)
	else
		failed = failed + 1
		print("  FAIL  " .. name .. (info and ("\n        | " .. tostring(info)) or ""))
	end
end

local VIA, TOKEN = "0E5EA1000042", "00112233445566778899aabbccddeeff"
local SIG = "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=" .. ("c"):rep(64)
local PORT = 18080

-- the fake via unit: mode "ok" (then one HTTP request answered), "refuse", "silent"
local mode = "ok"
local seen = {}
local ln = assert(socket.listen_tcp("127.0.0.1", PORT, { reuseaddr = true }))
eco.run(function()
	while true do
		local c = ln:accept()
		if c then
			eco.run(function()
				local line = c:recv("l", 5)
				local s = { line = line }
				seen[#seen + 1] = s
				if mode == "silent" then
					require("eco.time").sleep(7)
				elseif mode == "refuse" then
					c:send("HLRT1 ERR token no such lease (" .. TOKEN .. ")\r\n")
				else
					c:send("HLRT1 OK\r\n")
					s.request = c:recv("l", 5)
					s.headers = {}
					while true do
						local l = (c:recv("l", 5) or ""):gsub("\r$", "")
						if l == "" then break end
						local k, v = l:match("^([^:]+):%s*(.*)$")
						if k then s.headers[k:lower()] = v end
					end
					local len = tonumber(s.headers["content-length"] or "0")
					s.body = len > 0 and c:recvfull(len, 10) or ""
					local answer = '{"ok":true}'
					c:send("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: " .. ("e"):rep(64) ..
						"\r\nX-HLR-Next: 112233445566778899aabbcc\r\nContent-Length: " .. #answer .. "\r\nConnection: close\r\n\r\n" .. answer)
				end
				c:close()
			end)
		end
	end
end)

local sys = S.real()
local ctl = { usb = { logins = B.logins(sys, "/tmp/relay-rc32.json"),
	relayBoards = function() return { { serial = VIA, up = true, peer = "127.0.0.1", ownIP = "127.0.0.2", subnet = "127.0.0.0/8", remotes = {} } } end } }
function ctl:currentConfig() return nil end
local host = mg.host(ctl, sys, function() return {} end)
local logs = {}
local a = mg.agent(host, sys, { settings = "/tmp/relay-mgmt.json", seq = "/tmp/relay-seq" }, function(fmt, ...) logs[#logs + 1] = fmt:format(...) end, "0.7.0")
local function run(op, args, timeoutMs)
	return a:runOp({ id = "r1", op = op, args = args, timeoutMs = timeoutMs or 15000 }, { finished = false, expired = false })
end
local function viaTarget(port) return { via = { serial = VIA, port = port or PORT, token = TOKEN }, ip = "192.168.150.7", port = 80 } end

local res, err = run("node.http", { target = viaTarget(), method = "POST", path = "/api/config/confirm", query = { rev = "1a2b3c4d5e6f7081", a = "x y" },
	headers = { ["X-HLR-Auth"] = SIG }, timeoutMs = 5000 })
check("node.http through the tunnel: the unit's answer", res and res.status == 200 and res.headers["X-HLR-RSig"] == ("e"):rep(64), err and err.message)
local s = seen[#seen] or {}
check("the HLRT1 line: token, destination, port 80", s.line == "HLRT1 " .. TOKEN .. " 192.168.150.7 80\r" or s.line == "HLRT1 " .. TOKEN .. " 192.168.150.7 80",
	s.line)
check("the request over the stream: path, sorted query, Host, X-HLR-Auth, no Basic, Content-Length 0",
	s.request == "POST /api/config/confirm?a=x%20y&rev=1a2b3c4d5e6f7081 HTTP/1.1\r" and s.headers["host"] == "192.168.150.7" and
	s.headers["x-hlr-auth"] == SIG and s.headers["authorization"] == nil and s.headers["content-length"] == "0" and
	s.headers["accept-encoding"] == "identity", json.encode(s.headers) .. " " .. tostring(s.request))

mode = "refuse"
res, err = run("node.http", { target = viaTarget(), path = "/api/status", headers = { ["X-HLR-Auth"] = SIG } })
check("a refusal: unavailable, details.tunnel = its code, the text without the token", not res and err.code == "unavailable" and
	err.details.tunnel == "token" and err.message:find("no such lease", 1, true) and not err.message:find(TOKEN, 1, true), err and err.message)

res, err = run("node.http", { target = viaTarget(PORT + 1), path = "/api/status", headers = { ["X-HLR-Auth"] = SIG } })
check("nothing listening: unavailable, details.tunnel = via", not res and err.code == "unavailable" and err.details.tunnel == "via", err and err.message)

-- an image in pieces, then uploaded through the tunnel
mode = "ok"
local parts = {}
for i = 1, 300000 do parts[i] = string.char((i * 7) % 256) end
local img = table.concat(parts)
local sha = U.sha256hex(img)
local okPut = true
for off = 0, #img - 1, 196608 do
	local piece = img:sub(off + 1, off + 196608)
	local r, perr = run("node.blob.put", { blobId = "rc32-1.10.0", size = #img, sha256 = sha, offset = off, data = U.b64(piece) })
	if not r then okPut = false check("node.blob.put", false, perr.message) end
	if r and off + #piece == #img then okPut = okPut and r.complete == true end
end
check("node.blob.put in pieces: complete, SHA-256 checked (sha256sum)", okPut)
res, err = run("node.http", { target = viaTarget(), method = "POST", path = "/api/ota", query = { size = tostring(#img), sha256 = sha, confirm_s = "300" },
	headers = { ["X-HLR-Auth"] = SIG }, bodyBlob = { blobId = "rc32-1.10.0", field = "firmware", filename = "rc32-1.10.0.bin" }, timeoutMs = 60000 }, 70000)
s = seen[#seen] or {}
local boundary = (s.headers and s.headers["content-type"] or ""):match("^multipart/form%-data; boundary=(segap%-%x+)$")
local head = boundary and ('--%s\r\nContent-Disposition: form-data; name="firmware"; filename="rc32-1.10.0.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'):format(boundary)
check("the upload: the unit's answer", res and res.status == 200, err and err.message)
check("multipart/form-data with segap's boundary, the image as the file part, Content-Length right",
	boundary and s.body == head .. img .. "\r\n--" .. boundary .. "--\r\n" and tonumber(s.headers["content-length"]) == #s.body,
	s.headers and json.encode(s.headers))
check("the query is the server's, sorted", s.request == "POST /api/ota?confirm_s=300&sha256=" .. sha .. "&size=300000 HTTP/1.1\r", s.request)
check("the image stays after the upload (the server drops it)", a.blobs.count() == 1)
check("node.blob.drop", run("node.blob.drop", { blobId = "rc32-1.10.0" }).dropped == true and a.blobs.count() == 0)

mode = "silent"
local t0 = U.uptime()
res, err = run("node.http", { target = viaTarget(), path = "/api/status", headers = { ["X-HLR-Auth"] = SIG } })
check("no answer line within 5 s: unavailable, details.tunnel = via", not res and err.details and err.details.tunnel == "via" and U.uptime() - t0 < 7,
	err and err.message)
-- a unit that stops reading (a zero window): a write gives up after its time instead of waiting forever
local stallLn = assert(socket.listen_tcp("127.0.0.1", PORT + 2, { reuseaddr = true }))
local stalled = {}
eco.run(function()
	while true do
		local c = stallLn:accept()
		if c then stalled[#stalled + 1] = c end -- accepted, never read
	end
end)
local cs = assert(socket.connect_tcp("127.0.0.1", PORT + 2))
cs:setoption("sndbuf", 4096)
t0 = U.uptime()
local sent, serr = B.sendWithin(cs, ("x"):rep(4 * 1024 * 1024), 1)
check("a write to a unit that stopped reading gives up (timeout), not an endless wait", not sent and serr == "timeout" and U.uptime() - t0 < 5,
	tostring(serr))
cs:close()
local cs2 = assert(socket.connect_tcp("127.0.0.1", PORT + 2))
cs2:setoption("sndbuf", 4096)
local head2, herr = B.exchangeOn(cs2, "POST", "192.168.150.7", "/api/ota", { { "X-HLR-Auth", SIG } }, ("x"):rep(4 * 1024 * 1024), 1000, 1)
check("an upload to a stalled unit fails with timeout (the socket closed)", not head2 and herr == "timeout", tostring(herr))

check("the token is never logged", not table.concat(logs, "\n"):find(TOKEN, 1, true) and not table.concat(logs, "\n"):find(SIG, 1, true))

print(("relay checks: %d passed, %d failed"):format(n - failed, failed))
os.exit(failed == 0 and 0 or 1)
