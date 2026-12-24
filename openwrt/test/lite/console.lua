-- The board console on a real pseudo-terminal (console.sh starts it: socat links /dev/ttyACM7 to a fake HaLowRouter
-- console). Checks the tty settings segap-lite makes (115200 raw, no echo), the replies it picks out of the log
-- lines, and the direction switch over the console (status, config, then "config set" with the uplink settings).
--   eco console.lua <segap-lite/src> <termios|stty>
package.path = arg[1] .. "/?.lua;" .. package.path
local mode = arg[2]
local B = require "sg.board"
local S = require "sg.sys"
local C = require "sg.config"
local json = require "sg.json"

local sys = S.real()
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

local okT = pcall(require, "eco.termios")
check(("the tty is set up with %s"):format(mode), (mode == "termios") == okT, "eco.termios loaded: " .. tostring(okT))

local out, err = B.talk(sys, "ttyACM7", "status", 4, B.doneJSON)
check("status: the JSON answer among the log lines", out and B.parseReply(out).json and B.parseReply(out).json.sys.fw == "1.8.1", err or out)
local st = B.parseStatus(B.parseReply(out or "").json)
check("status parsed: HaLowRouter with the uplink mode", st and B.supportsUplink(st) and st.hostname == "rc32-test", out)
local f = io.popen("stty -F /dev/ttyACM7 -a 2>&1")
local stty = f:read("a")
f:close()
check("the tty: 115200, -echo, -icanon, -opost, cs8 (never 1200)", stty:find("speed 115200", 1, true) and stty:find("-echo ", 1, true)
	and stty:find("-icanon", 1, true) and stty:find("-opost", 1, true) and stty:find("cs8", 1, true), stty)
out = B.talk(sys, "ttyACM7", "bogus", 4, B.doneResult)
local r = B.parseReply(out or "")
check("an unknown command: ERR (the leading newline's ERR and the command's)", r.result == "ERR unknown command" and select(2, B.replyErr(r)), out)

-- the direction switch: a USB manager whose scan has the board on ttyACM7
local usb = require "sg.usb"
local m = usb.new(sys, usb.defaultPaths(), function(fmt, ...) io.stderr:write(fmt:format(...), "\n") end)
m.scanRes = { boards = { { serial = "0E5EA100DD60", product = "4071", tty = "ttyACM7", iface = "eth9", dev = "1-1" } }, others = {} }
local link = assert(C.parseLink({ id = "u1", name = "Board", serial = "0E5EA100DD60", mode = "PHONE_ROUTER", gateway = "10.48.3.1",
	prefix = 24, peerIp = "10.48.3.2", dns1 = "1.1.1.1", dns2 = "8.8.8.8" }))
local perr = m:withConsole("0E5EA100DD60", function(talk) return m:pushMode(link, nil, talk) end)
check("pushMode (router is the router): status, config, config set confirmed", perr == nil, perr)
local logf = io.open("/tmp/board-commands.log")
local cmds = logf and logf:read("a") or ""
if logf then logf:close() end
check("the board got the uplink settings, wan_admin on (it had none)", cmds:find('config set {"usb":{"mode":"wan","wan_admin":true},"wan":{"ifs":{"usb":{"dhcp":false,"dns1":"1.1.1.1","dns2":"8.8.8.8","gw":"10.48.3.1","ip":"10.48.3.2","mask":"255.255.255.0"}}}}', 1, true), cmds)
link.mode = "RC32_ROUTER"
perr = m:withConsole("0E5EA100DD60", function(talk) return m:pushMode(link, nil, talk) end)
check('pushMode (the board is the router): config set {"usb":{"mode":"lan"}}', perr == nil, perr)
-- The board's HTTP API (port 80 here, as on a board): Basic auth with the stored login, a pending password after
-- a 401, chunked answers, X-Requested-With.
if mode == "termios" then
	local socket = require "eco.socket"
	local U = require "sg.util"
	local ln = assert(socket.listen_tcp("127.0.0.1", 80, { reuseaddr = true }))
	local seen = {}
	eco.run(function()
		while true do
			local c = ln:accept()
			if c then
				local line = c:recv("l", 5) or ""
				local h = {}
				while true do
					local l = (c:recv("l", 5) or ""):gsub("\r$", "")
					if l == "" then break end
					local k, v = l:match("^([^:]+):%s*(.*)$")
					if k then h[k:lower()] = v end
				end
				seen[#seen + 1] = line .. " " .. (h["authorization"] or "") .. " " .. (h["x-requested-with"] or "")
				if h["authorization"] ~= "Basic " .. U.b64("admin:newpass1") then
					c:send("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
				else
					local body = '{"sys":{"fw":"1.8.1"},"usb":{"mode":"lan"}}'
					c:send("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" .. string.format("%x", 10) .. "\r\n" .. body:sub(1, 10) ..
						"\r\n" .. string.format("%x", #body - 10) .. "\r\n" .. body:sub(11) .. "\r\n0\r\n\r\n")
				end
				c:close()
			end
		end
	end)
	local logins = B.logins(sys, "/tmp/rc32.json")
	logins:setPending("0E5EA100DD60", "newpass1")
	local api = B.api("127.0.0.1", "0E5EA100DD60", logins)
	local v, aerr = api:get("/api/status")
	check("board API: 401 with the saved login, then the pending password works", v and v.sys.fw == "1.8.1", aerr and aerr.message)
	local l = logins:get("0E5EA100DD60")
	check("the pending password became the login (rc32.json 0600)", l.pass == "newpass1" and l.pendingPass == "" and
		io.popen("ls -l /tmp/rc32.json"):read("a"):sub(1, 10) == "-rw-------", json.encode(l))
	check("Basic auth and X-Requested-With: SegAP on every call", #seen == 2 and seen[1]:find("Basic " .. U.b64("admin:admin"), 1, true)
		and seen[2]:find("SegAP", 1, true), table.concat(seen, "\n"))
	logins:set("0E5EA100DD60", "admin", "wrong")
	local _, werr = api:get("/api/status")
	check("a wrong password: 'Wrong board password'", werr and werr.message == "Wrong board password", werr and werr.message)
	local _, uerr = B.api("127.0.0.9", "X", logins):get("/api/status")
	check("nothing listening: 'Can't reach the board'", uerr and uerr.kind == "unreachable", uerr and uerr.message)
end
print(("console checks (%s): %d passed, %d failed"):format(mode, n - failed, failed))
os.exit(failed == 0 and 0 or 1)
