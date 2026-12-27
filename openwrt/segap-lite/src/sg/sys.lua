-- How segap-lite touches the router: commands and files. Real runs under lua-eco (commands in the background,
-- so the daemon keeps serving); Fake records every change as a shell line (as the Go edition's fake does: the
-- golden commands.sh), keeps files in memory, runs `uci batch` on an in-memory UCI and simulates bridges.
--
-- Every function returns its result, or nil and an error string; errors of a command carry its output, so callers
-- can look for "File exists" and the like. readFile's third result is true when the file doesn't exist.
local U = require "sg.util"
local uci = require "sg.uci"

local M = {}

local function shlineErr(argv, status, out)
	return ("%s: exit status %s: %s"):format(table.concat(argv, " "), tostring(status), U.trim(out or ""))
end

-- ---------------------------------------------------------------- real

local Real = {}
Real.__index = Real

local eco_ok, esys = pcall(require, "eco.sys")
local efile = eco_ok and require("eco.file") or nil

function M.real(opts)
	return setmetatable({ timeout = opts and opts.timeout or 60, tmpdir = "/tmp/segap", n = 0 }, Real)
end

-- run executes argv; stdin text goes through a 0600 file (eco's exec has no stdin pipe).
function Real:run(argv, stdin, combined, timeout)
	local args = argv
	local infile
	if stdin then
		self.n = self.n + 1
		infile = ("%s/.in.%d.%d"):format(self.tmpdir, esys and esys.getpid() or 0, self.n)
		local ok, err = self:writeFile(infile, stdin, "0600")
		if not ok then
			os.execute("mkdir -p " .. self.tmpdir)
			ok, err = self:writeFile(infile, stdin, "0600")
			if not ok then return nil, err end
		end
		args = { "/bin/sh", "-c", 'f=$1; shift; exec "$@" < "$f"', "sh", infile }
		U.append(args, argv)
	end
	local out, errout, status
	if esys then
		local p, err = esys.exec(table.unpack(args))
		if not p then
			if infile then os.remove(infile) end
			return nil, table.concat(argv, " ") .. ": " .. tostring(err)
		end
		-- The child watcher starts now, before the loop can reap the child (libev drops a status nobody waits for).
		local limit = timeout or self.timeout
		local done
		eco.run(function()
			local pid, st = p:wait(limit + 5)
			done = pid and st or { status = "timeout" }
		end)
		-- Read until the end of the output, or the child exited and nothing more comes (a daemon it started may keep
		-- the pipe open), or the time is up.
		local function drain(read, deadline)
			local chunks = {}
			while true do
				local d, e = read(p, 16384, 0.5)
				if d then
					chunks[#chunks + 1] = d
				elseif e ~= "timeout" or done or U.uptime() > deadline then
					break
				end
			end
			return table.concat(chunks)
		end
		local deadline = U.uptime() + limit
		out = drain(p.read_stdout, deadline)
		errout = drain(p.read_stderr, U.uptime() + 2)
		while not done and U.uptime() < deadline do require("eco.time").sleep(0.05) end
		if not done then
			esys.kill(p:pid(), 9)
			done = { status = "timeout" }
		end
		p:release()
		status = done.signaled and ("signal " .. tostring(done.status)) or done.status
	else
		local q = {}
		for i, a in ipairs(args) do q[i] = U.shq(a) end
		local errf = os.tmpname()
		local f = io.popen(table.concat(q, " ") .. " 2>" .. errf .. "; echo \"#rc=$?\"")
		local all = f:read("a")
		f:close()
		local ef = io.open(errf)
		errout = ef and ef:read("a") or ""
		if ef then ef:close() end
		os.remove(errf)
		local rc = all:match("#rc=(%d+)\n?$")
		out = all:gsub("#rc=%d+\n?$", "")
		status = tonumber(rc)
	end
	if infile then os.remove(infile) end
	if status ~= 0 then
		return nil, shlineErr(argv, status, combined and (out .. errout) or errout), out
	end
	if combined then return out .. errout end
	return out
end

function Real:query(argv, timeout)
	local out, err, partial = self:run(argv, nil, false, timeout)
	if not out then return nil, err, partial end
	return out
end

function Real:exec(argv)
	local _, err = self:run(argv, nil, true)
	return err
end

function Real:execInput(stdin, argv)
	local _, err = self:run(argv, stdin, true)
	return err
end

function Real:readFile(path)
	local f, err, code = io.open(path, "rb")
	if not f then return nil, err, code == 2 end
	local data = f:read("a")
	f:close()
	if not data then return nil, "read error" end
	return data
end

local function isProcSys(path) return U.has(path, "/proc/") or U.has(path, "/sys/") end

-- writeFile replaces a file atomically (in place under /proc and /sys). /etc/segap and /var/run/segap* are 0600.
function Real:writeFile(path, data, mode)
	if isProcSys(path) then
		local f, err, code = io.open(path, "w")
		if not f then return nil, err, code == 2 end
		local ok, werr = f:write(data)
		local cok, cerr = f:close()
		if not ok then return nil, werr end
		if not cok then return nil, cerr end
		return true
	end
	local dir = path:match("^(.*)/[^/]*$")
	if dir and dir ~= "" then self:mkdirAll(dir) end
	local private = mode == "0600" or U.has(path, "/etc/segap/") or U.has(path, "/var/run/segap")
		or U.has(path, "/etc/segap-wifi/")
	local tmp = path .. ".tmp"
	os.remove(tmp)
	if efile then
		local fd, err = efile.open(tmp, efile.O_WRONLY | efile.O_CREAT | efile.O_TRUNC | efile.O_CLOEXEC, private and 384 or 420)
		if not fd then return nil, tmp .. ": " .. tostring(err) end
		local off = 1
		while off <= #data do
			local n, werr = efile.write(fd, data:sub(off))
			if not n then
				efile.close(fd)
				return nil, tmp .. ": " .. tostring(werr)
			end
			off = off + n
		end
		efile.close(fd)
	else
		local f, err = io.open(tmp, "wb")
		if not f then return nil, err end
		f:write(data)
		f:close()
		if private then os.execute("chmod 600 " .. U.shq(tmp)) end
	end
	-- hostapd's password and VLAN lists: hostapd runs as the user network (as root on an older OpenWrt)
	if U.has(path, "/etc/segap-wifi/") then
		os.execute("chgrp network " .. U.shq(tmp) .. " 2>/dev/null && chmod 640 " .. U.shq(tmp))
	end
	-- the settings are on the flash before they replace the old ones: a power cut would leave an empty file otherwise
	if U.has(path, "/etc/segap/") then os.execute("sync") end
	local ok, err = os.rename(tmp, path)
	if not ok then return nil, err end
	return true
end

function Real:remove(path)
	local ok, err, code = os.remove(path)
	if ok or code == 2 then return true end
	return nil, err
end

function Real:listDir(path)
	local out = {}
	if efile then
		for name in efile.dir(path) do
			if name ~= "." and name ~= ".." then out[#out + 1] = name end
		end
	else
		local f = io.popen("ls -1a " .. U.shq(path) .. " 2>/dev/null")
		for name in f:lines() do
			if name ~= "." and name ~= ".." then out[#out + 1] = name end
		end
		f:close()
	end
	table.sort(out)
	return out
end

function Real:exists(path)
	if efile then return efile.access(path) end
	local f = io.open(path)
	if f then f:close() return true end
	return self:readlink(path) ~= nil
end

function Real:mkdirAll(path)
	if self:exists(path) then return true end
	local err = self:exec({ "mkdir", "-p", path })
	if err then return nil, err end
	return true
end

function Real:readlink(path)
	if efile then return efile.readlink(path) end
	local f = io.popen("readlink " .. U.shq(path) .. " 2>/dev/null")
	local t = f:read("l")
	f:close()
	if not t or t == "" then return nil, "not a link" end
	return t
end

-- spawn starts a command in the background (a DHCP client, a ping) and returns its pid without waiting.
function Real:spawn(argv)
	if esys then
		-- No pipes to segapd: a daemonizing child (udhcpc -b) must never write into a pipe nobody reads.
		local args = { "/bin/sh", "-c", 'exec "$@" </dev/null >/dev/null 2>&1', "sh" }
		U.append(args, argv)
		local p, err = esys.exec(table.unpack(args))
		if not p then return nil, table.concat(argv, " ") .. ": " .. tostring(err) end
		eco.run(function()
			p:wait(1e9)
			p:release()
		end)
		return p:pid()
	end
	os.execute(U.shline(argv) .. " >/dev/null 2>&1 &")
	return 0
end

-- ---------------------------------------------------------------- logged (every change goes to the log)

function M.logged(sys, logf)
	local L = setmetatable({}, { __index = function(_, k)
		local v = sys[k]
		if type(v) == "function" then return function(_, ...) return v(sys, ...) end end
		return v
	end })
	function L:exec(argv)
		logf("run: %s", U.shline(argv))
		return sys:exec(argv)
	end
	function L:execInput(stdin, argv)
		local n = select(2, stdin:gsub("\n", ""))
		logf("run: %s (%d input lines)", U.shline(argv), n)
		return sys:execInput(stdin, argv)
	end
	function L:spawn(argv)
		logf("run: %s &", U.shline(argv))
		return sys:spawn(argv)
	end
	function L:writeFile(path, data, mode)
		if isProcSys(path) then
			logf("write: %s = %s", path, U.trim(data))
		else
			logf("write: %s (%d bytes)", path, #data)
		end
		return sys:writeFile(path, data, mode)
	end
	L.raw = sys
	return L
end

-- ---------------------------------------------------------------- fake

local Fake = {}
Fake.__index = Fake

function M.fake()
	return setmetatable({ uci = uci.store(), files = {}, dirs = {}, links = {}, queries = {}, fail = {}, calls = {},
		nextPID = 0 }, Fake)
end

function Fake:reset() self.calls = {} end

function Fake:query(argv)
	if #argv == 4 and argv[1] == "uci" and argv[2] == "-q" and argv[3] == "show" then
		local cfg, sec = argv[4]:match("^([^.]+)%.(.+)$")
		if not cfg then return self.uci:show(argv[4]) end
		local out = {}
		for line in self.uci:show(cfg):gmatch("[^\n]*\n") do
			if U.has(line, cfg .. "." .. sec .. "=") or U.has(line, cfg .. "." .. sec .. ".") then out[#out + 1] = line end
		end
		if #out == 0 then return nil, "uci: Entry not found" end
		return table.concat(out)
	end
	if self.onQuery then
		local out = self.onQuery(argv)
		if out then return out end
	end
	local q = self.queries[table.concat(argv, " ")]
	if q then return q end
	return nil, table.concat(argv, " ") .. ": not available"
end

function Fake:failure(argv)
	local line = table.concat(argv, " ")
	for prefix, err in pairs(self.fail) do
		if U.has(line, prefix) then return err end
	end
end

function Fake:addDir(dir, name)
	self.dirs[dir] = self.dirs[dir] or {}
	if not U.contains(self.dirs[dir], name) then table.insert(self.dirs[dir], name) end
end

function Fake:removeDir(dir, name)
	local list = self.dirs[dir] or {}
	for i, n in ipairs(list) do
		if n == name then table.remove(list, i) return end
	end
end

function Fake:simulate(argv)
	if #argv >= 4 and argv[1] == "ip" and argv[2] == "netns" then
		if argv[3] == "add" then self:addDir("/var/run/netns", argv[4]) end
		if argv[3] == "del" then self:removeDir("/var/run/netns", argv[4]) end
		return
	end
	if #argv < 3 or argv[1] ~= "ip" or argv[2] ~= "link" then return end
	if argv[3] == "add" and #argv >= 6 and argv[5] == "type" and argv[6] == "veth" then
		self:addDir("/sys/class/net", argv[4])
	elseif argv[3] == "add" and #argv >= 5 and argv[4] == "name" then
		self:addDir("/sys/class/net", argv[5])
	elseif argv[3] == "del" and #argv >= 4 then
		local name = argv[#argv]
		self:removeDir("/sys/class/net", name)
		self.dirs["/sys/class/net/" .. name .. "/brif"] = nil
	elseif argv[3] == "set" and #argv >= 6 and argv[4] == "dev" and argv[6] == "master" then
		self:addDir("/sys/class/net/" .. argv[7] .. "/brif", argv[5])
	end
end

function Fake:exec(argv)
	self.calls[#self.calls + 1] = U.shline(argv)
	local f = self:failure(argv)
	if f then return f end
	self:simulate(argv)
	if self.onExec then return self.onExec(argv) end
	return nil
end

function Fake:spawn(argv)
	self.calls[#self.calls + 1] = U.shline(argv) .. " &"
	local f = self:failure(argv)
	if f then return nil, f end
	if self.onSpawn then return self.onSpawn(argv) end
	self.nextPID = self.nextPID + 1
	return 999 + self.nextPID
end

function Fake:execInput(stdin, argv)
	self.calls[#self.calls + 1] = U.shline(argv) .. " <<'EOF'\n" .. U.ensurenl(stdin) .. "EOF"
	local f = self:failure(argv)
	if f then return f end
	if #argv >= 2 and argv[1] == "uci" and argv[#argv] == "batch" then return self.uci:batch(stdin) end
	return nil
end

function Fake:readFile(path)
	local d = self.files[path]
	if d then return d end
	return nil, "open " .. path .. ": file does not exist", true
end

function Fake:writeFile(path, data)
	if isProcSys(path) then
		self.calls[#self.calls + 1] = "echo " .. U.shq(U.trim(data)) .. " > " .. U.shq(path)
	else
		self.calls[#self.calls + 1] = "cat > " .. U.shq(path) .. " <<'EOF'\n" .. U.ensurenl(data) .. "EOF"
	end
	local f = self:failure({ "write", path })
	if f then return nil, f, f:find("does not exist") ~= nil end
	self.files[path] = data
	return true
end

function Fake:remove(path)
	if self.files[path] then
		self.calls[#self.calls + 1] = "rm -f " .. U.shq(path)
		self.files[path] = nil
	end
	return true
end

function Fake:listDir(path)
	local seen = {}
	for _, n in ipairs(self.dirs[path] or {}) do seen[n] = true end
	local prefix = path:gsub("/$", "") .. "/"
	for p in pairs(self.files) do
		if U.has(p, prefix) then
			seen[(p:sub(#prefix + 1):match("^[^/]+"))] = true
		end
	end
	return U.keys(seen)
end

function Fake:exists(path)
	local dir, base = path:match("^(.*)/([^/]+)$")
	return U.contains(self:listDir(dir or "/"), base)
end

function Fake:readlink(path)
	if self.links[path] then return self.links[path] end
	return nil, "readlink " .. path .. ": no such file"
end

function Fake:mkdirAll() return true end

function Fake:changes()
	if #self.calls == 0 then return "" end
	return table.concat(self.calls, "\n") .. "\n"
end

function Fake:hasCall(prefix)
	for _, c in ipairs(self.calls) do
		if U.has(c, prefix) then return true end
	end
	return false
end

-- seed fills the fake's UCI with what a sysinfo describes (radios, the router's own wifi-ifaces, zones).
function Fake:seed(si)
	local b = {}
	for _, r in ipairs(si.radios or {}) do
		b[#b + 1] = ("wireless.%s=wifi-device\nwireless.%s.type='mac80211'\nwireless.%s.band=%s\n"):format(r.name, r.name, r.name, U.uq(r.band))
		for _, kv in ipairs({ { "channel", r.channel }, { "htmode", r.htmode }, { "txpower", r.txpower } }) do
			if kv[2] and kv[2] ~= "" then b[#b + 1] = ("wireless.%s.%s=%s\n"):format(r.name, kv[1], U.uq(kv[2])) end
		end
		if r.disabled then b[#b + 1] = ("wireless.%s.disabled='1'\n"):format(r.name) end
		for _, i in ipairs(r.ifaces or {}) do
			b[#b + 1] = ("wireless.%s=wifi-iface\nwireless.%s.device=%s\nwireless.%s.mode=%s\n"):format(i.section, i.section,
				U.uq(r.name), i.section, U.uq(i.mode))
			if (i.network or "") ~= "" then b[#b + 1] = ("wireless.%s.network=%s\n"):format(i.section, U.uq(i.network)) end
		end
	end
	for k, z in ipairs(si.zones or {}) do
		b[#b + 1] = ("firewall.@zone[%d]=zone\nfirewall.@zone[%d].name=%s\n"):format(k - 1, k - 1, U.uq(z.name))
		if z.networks and #z.networks > 0 then
			local q = {}
			for _, n in ipairs(z.networks) do q[#q + 1] = U.uq(n) end
			b[#b + 1] = ("firewall.@zone[%d].network=%s\n"):format(k - 1, table.concat(q, " "))
		end
	end
	self.uci = uci.store(table.concat(b))
end

return M
