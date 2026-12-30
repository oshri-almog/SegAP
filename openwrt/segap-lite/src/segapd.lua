-- segapd (segap-lite): SegAP for OpenWrt routers with little flash, on lua-eco. The same CLI, local API, files and
-- config as the Go edition, for the features lite has (see the package's description).
--   segapd run [--http-port 7380]    the daemon (procd: /etc/init.d/segap)
--   segapd ctl <method> [json]       the local API (JSON params on stdin or as the argument; JSON out)
--   segapd stop                      remove everything SegAP set up (works without the daemon)
--   segapd hotplug                   /etc/hotplug.d/net/30-segap: attach a new VLAN port to its bridge
--   segapd usb-hotplug               /etc/hotplug.d/usb/32-segap: a USB device came or went
--   segapd usb-dhcp-event <event>    /usr/libexec/segap/udhcpc.sh: a USB link's DHCP event
--   segapd render --config F --sysinfo F --out DIR
--   segapd sysinfo | version
local dir = (arg and arg[0] or ""):match("^(.*)/[^/]*$") or "."
package.path = dir .. "/?.lua;" .. package.path
package.path = package.path .. ";/usr/local/lib/lua/5.3/?.lua;/usr/lib/lua/5.3/?.lua;/usr/share/lua/5.3/?.lua"
package.cpath = package.cpath .. ";/usr/local/lib/lua/5.3/?.so;/usr/lib/lua/5.3/?.so"

local json = require "sg.json"
local U = require "sg.util"
local S = require "sg.sys"
local function E() return require "sg.engine" end

local okv, VERSION = pcall(require, "sg.version")
if not okv then VERSION = "dev-lite" end

local INIT = "/etc/init.d/segap"
local SOCKET = "/var/run/segapd.sock"

local function out(s) io.stdout:write(s, "\n") io.stdout:flush() end
local function errf(fmt, ...) io.stderr:write(fmt:format(...), "\n") end

local function usage()
	io.stderr:write("usage: segapd <command>   (segap-lite " .. VERSION .. ")\n", [[
  run [--http-port 7380]      run the daemon (the local API also on http://127.0.0.1:<port>; 0: off)
  ctl <method> [json]         status | config-get | validate | apply | confirm | rollback | start | stop | logs
                              usb_status | usb_link_save | usb_link_delete | usb_direction | usb_enable_networking
                              usb_move_subnet | board_get | board_set | board_reboot | board_fw | board_login
                              board_password_reset | watch | usb_console (root only)
                              mgmt_status | mgmt_enroll | mgmt_connect | mgmt_disconnect | mgmt_remove
                              (ts_* are not available in segap-lite)
  stop                        remove everything SegAP set up
  hotplug                     attach a new VLAN port (env ACTION, DEVICENAME)
  usb-hotplug                 a USB device came or went (hotplug.d/usb)
  usb-dhcp-event <event>      a USB link's DHCP event (udhcpc's environment)
  render --config F --sysinfo F --out DIR
  sysinfo                     print this router's sysinfo JSON
  version
]])
end

-- ---------------------------------------------------------------- the socket client

local function call(method, params, timeout)
	local socket = require "eco.socket"
	local sock = socket.connect_unix(SOCKET)
	if not sock then return nil, "segapd is not running", true end
	local req = json.obj({ { "method", method } })
	if params ~= nil then json.set(req, "params", params) end
	local _, serr = sock:send(json.encode(req) .. "\n")
	if serr then
		sock:close()
		return nil, "segapd: " .. tostring(serr)
	end
	local line, rerr = sock:recv("l", timeout or 30)
	sock:close()
	if not line then return nil, "no answer from segapd: " .. tostring(rerr) end
	local resp = json.decode(line)
	if type(resp) ~= "table" then return nil, "segapd sent no JSON" end
	if resp.error then return nil, tostring(resp.error) end
	return resp.result
end

local withParams = { apply = true, validate = true, confirm = true, logs = true, usb_link_save = true, usb_link_delete = true,
	usb_direction = true, usb_enable_networking = true, usb_move_subnet = true, board_get = true, board_set = true,
	board_reboot = true, board_fw = true, board_login = true, board_password_reset = true, watch = true, usb_console = true,
	mgmt_enroll = true, port_hotplug = true }
local slow = { apply = true, start = true, stop = true, rollback = true, usb_link_save = true, usb_link_delete = true,
	board_get = true, board_set = true, board_reboot = true, board_fw = true, board_login = true, mgmt_enroll = true }
local needsDaemon = { apply = true, confirm = true, rollback = true, start = true, mgmt_enroll = true, mgmt_connect = true }

local function readParams(method, args)
	if args[1] then
		local v = json.decode(args[1])
		if v == nil then return nil, "the argument is not JSON" end
		return v
	end
	if not withParams[method] then return nil end
	local okf, file = pcall(require, "eco.file")
	if okf then
		local st = file.fstat(0)
		if st and st.type == "CHR" then return nil end
	end
	local data = U.trim(io.read("a") or "")
	if data == "" then return nil end
	local v = json.decode(data)
	if v == nil then return nil, "stdin is not JSON" end
	return v
end

local function localParts(logf)
	local sys = S.real()
	local paths = E().defaultPaths()
	local usbm = require("sg.usb").new(sys, require("sg.usb").defaultPaths(), logf)
	local ctl = require("sg.controller").new(sys, paths, logf, usbm)
	return sys, paths, ctl, usbm
end

local function fileConfig()
	local f = io.open("/etc/segap/config.json")
	if not f then return nil end
	local d = f:read("a")
	f:close()
	return require("sg.config").parse(d)
end

-- notRunning answers what it can without the daemon, and starts the service for the rest.
local function notRunning(method, params, timeout)
	local logf = function(fmt, ...) errf(fmt, ...) end
	local p = type(params) == "table" and params or {}
	local usb = require "sg.usb"
	if method == "status" then
		local st = require("sg.status").notRunning()
		st.usb = usb.offlineStatus(S.real(), fileConfig())
		return require("sg.status").toJSON(st)
	elseif method == "usb_status" then
		return usb.offlineStatus(S.real(), fileConfig())
	elseif method == "usb_console" then
		local _, _, _, m = localParts(logf)
		return m:consoleLine(p.serial, p.line)
	elseif method == "config-get" or method == "config_get" then
		local _, _, ctl = localParts(logf)
		return ctl:configGet()
	elseif method == "validate" then
		local _, _, ctl = localParts(logf)
		return ctl:validate(p.config)
	elseif method == "logs" then
		return json.obj({ { "lines", json.arr() } })
	elseif method == "usb_link_save" or method == "usb_link_delete" then
		local _, _, ctl = localParts(logf)
		local d = require("sg.daemon").new(ctl, require("sg.daemon").logbuf(10), nil)
		return d:handle(method, p)
	elseif method == "stop" then
		local _, _, ctl = localParts(logf)
		local err = ctl:stop(true)
		if err then return nil, err end
		return json.obj({ { "ok", true } })
	elseif method == "mgmt_status" then
		return require("sg.mgmt").offlineStatus(S.real())
	elseif method == "mgmt_disconnect" or method == "mgmt_remove" then
		local mg = require "sg.mgmt"
		local sys, file = S.real(), mg.defaultPaths().settings
		if method == "mgmt_remove" then
			sys:remove(file)
			return json.obj({ { "ok", true } })
		end
		local s = mg.loadSettings(sys, file)
		if not s then return nil, "this router is not enrolled with a management server" end
		s.enabled = false
		local ok, err = mg.saveSettings(sys, file, s)
		if not ok then return nil, err end
		return json.obj({ { "ok", true } })
	elseif U.has(method, "ts_") then
		return nil, require("sg.daemon").liteNoTs
	end
	if not needsDaemon[method] then return nil, "segapd is not running" end
	local sys = S.real()
	if not sys:exists(INIT) then return nil, "segapd is not running" end
	local err = sys:exec({ INIT, "start" })
	if err then return nil, INIT .. " start: " .. err end
	local deadline = U.uptime() + 15
	while U.uptime() < deadline do
		local r, _, down = call("ping", nil, 5)
		if r then return call(method, params, timeout) end
		require("eco.time").sleep(0.3)
	end
	return nil, "segapd is not running"
end

local function cmdCtl(args)
	if not args[1] then
		usage()
		return 2
	end
	local method = args[1]:gsub("-", "_")
	if method == "config_get" then method = "config-get" end
	local params, perr = readParams(method, { table.unpack(args, 2) })
	if perr then
		out(json.encode(json.obj({ { "error", perr } })))
		return 1
	end
	local timeout = slow[method] and 180 or 30
	local res, err, down = call(method, params, timeout)
	if down then res, err = notRunning(method, params, timeout) end
	if res == nil then
		out(json.encode(json.obj({ { "error", type(err) == "table" and err.message or tostring(err or "failed") } })))
		return 1
	end
	out(json.encode(res))
	return 0
end

-- ---------------------------------------------------------------- the daemon

local function cmdRun(args)
	local port = 7380
	local i = 1
	while args[i] do
		local a = args[i]
		local v = a:match("^%-%-http%-port=(%d+)$")
		if v then
			port = tonumber(v)
		elseif a == "--http-port" or a == "-http-port" then
			port = tonumber(args[i + 1] or "")
			i = i + 1
		else
			usage()
			return 2
		end
		i = i + 1
	end
	if not port or port < 0 or port > 65535 then
		errf("segapd run: --http-port must be 0-65535")
		return 2
	end
	local D = require "sg.daemon"
	local log = D.logbuf(1000, true)
	log.logf("segapd %s (segap-lite)", VERSION)
	local paths = E().defaultPaths()
	local real = S.real()
	local sys = S.logged(real, log.logf)
	local usb = require "sg.usb"
	local usbm = usb.new(sys, usb.defaultPaths(), log.logf)
	local ctl = require("sg.controller").new(sys, paths, log.logf, usbm)
	local mg = require "sg.mgmt"
	local host = mg.host(ctl, real, log.last)
	local agent = mg.agent(host, sys, mg.defaultPaths(), log.logf, VERSION)
	local d = D.new(ctl, log, agent)
	local err = d:run({ httpPort = port })
	if err then
		errf("segapd: %s", err)
		return 1
	end
	return nil -- the event loop goes on
end

local function cmdStop()
	local _, err, down = call("teardown", nil, 180)
	if down then
		local logf = function(fmt, ...) errf(fmt, ...) end
		local sys, paths, ctl, usbm = localParts(logf)
		local uerr = require("sg.usb").cleanup(sys, usbm.paths, true, logf)
		err = ctl.engine:stop() or uerr
	end
	if err then
		errf("segapd stop: %s", err)
		return 1
	end
	return 0
end

local function cmdHotplug()
	local dev = os.getenv("DEVICENAME") or ""
	if dev == "" then dev = os.getenv("INTERFACE") or "" end
	if os.getenv("ACTION") ~= "add" or not U.has(dev, "segap-") or not dev:find("-v", 1, true) then return 0 end
	local sys = S.real({ timeout = 10 })
	E().filterNewPort(sys, E().defaultPaths().portsFile, dev)
	for _, p in ipairs(E().loadPorts(sys, E().defaultPaths().portsFile)) do
		if p.name == dev then
			if not sys:exists("/sys/class/net/" .. p.bridge) then return 0 end
			local err, filter = E().attachPort(sys, p)
			err = err or filter
			if err then
				sys:exec({ "logger", "-t", "segapd", "hotplug: " .. err })
				return 1
			end
			return 0
		end
	end
	return 0
end

local function cmdDhcpEvent(args)
	if not args[1] then return 2 end
	local ev = json.obj({ { "event", args[1] }, { "interface", os.getenv("interface") or "" }, { "ip", os.getenv("ip") or "" },
		{ "mask", os.getenv("mask") or "" }, { "subnet", os.getenv("subnet") or "" }, { "router", os.getenv("router") or "" },
		{ "dns", os.getenv("dns") or "" } })
	local _, err, down = call("usb_dhcp_event", ev, 30)
	if err and not down then errf("segapd usb-dhcp-event: %s", err) end
	return 0
end

local function readFile(p)
	local f = io.open(p, "rb")
	if not f then return nil end
	local d = f:read("a")
	f:close()
	return d
end

local function cmdRender(args)
	local opts = {}
	local i = 1
	while args[i] do
		local k = args[i]:gsub("^%-%-?", "")
		local key, val = k:match("^(%w+)=(.*)$")
		if key then
			opts[key] = val
		else
			opts[k] = args[i + 1]
			i = i + 1
		end
		i = i + 1
	end
	if not opts.config or not opts.sysinfo or not opts.out then
		usage()
		return 2
	end
	local cfg, err = require("sg.config").parse(readFile(opts.config) or "")
	if not cfg then
		errf("%s", err)
		return 1
	end
	local si, serr = require("sg.collect").fromJSON(readFile(opts.sysinfo) or "")
	if not si then
		errf("%s: %s", opts.sysinfo, tostring(serr))
		return 1
	end
	local F = require "sg.files"
	local files = F.render(cfg, si)
	os.execute("mkdir -p " .. U.shq(opts.out))
	local names = {}
	for _, n in ipairs(F.outputNames) do
		local path = opts.out .. "/" .. n
		if files[n] then
			local f = io.open(path, "wb")
			f:write(files[n])
			f:close()
			names[#names + 1] = n
		else
			os.remove(path)
		end
	end
	errf("wrote %s: %s", opts.out, table.concat(names, ", "))
	if files["problems.txt"] then
		errf("%s", U.trim(files["problems.txt"]))
		return 1
	end
	return 0
end

local function cmdSysinfo()
	local sys = S.real()
	local si, err = require("sg.collect").collect(sys, E().loadRadioOrig(sys, E().defaultPaths().radioOrigFile))
	if not si then
		errf("%s", tostring(err))
		return 1
	end
	io.stdout:write(require("sg.collect").toJSON(si))
	return 0
end

-- ---------------------------------------------------------------- main

local cmds = {
	run = cmdRun, ctl = cmdCtl, stop = cmdStop, hotplug = cmdHotplug,
	["usb-hotplug"] = function()
		call("usb_hotplug", nil, 20)
		return 0
	end,
	["usb-dhcp-event"] = cmdDhcpEvent, render = cmdRender, sysinfo = cmdSysinfo,
	version = function() out(VERSION) return 0 end,
}
cmds["--version"], cmds["-v"] = cmds.version, cmds.version

local args = {}
for i = 1, #arg do args[i] = arg[i] end
local cmd = table.remove(args, 1)
local f = cmd and cmds[cmd]
if not f then
	usage()
	os.exit(2)
end
local okm, code = pcall(f, args)
if not okm then
	errf("segapd: %s", tostring(code))
	os.exit(1)
end
if code ~= nil then
	io.stdout:flush()
	os.exit(code)
end
