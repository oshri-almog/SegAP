-- `uci show` output: tokens, sections; and an in-memory UCI (the fake router's) that runs `uci batch`.
local U = require "sg.util"

local M = {}

-- tokens splits a uci value the way uci does (single and double quotes, backslash escapes).
function M.tokens(s)
	local out, cur, inTok, i, n = {}, {}, false, 1, #s
	while i <= n do
		local c = s:sub(i, i)
		if c == "'" then
			local j = s:find("'", i + 1, true)
			if not j then
				cur[#cur + 1] = s:sub(i + 1)
				i = n + 1
			else
				cur[#cur + 1] = s:sub(i + 1, j - 1)
				i = j + 1
			end
			inTok = true
		elseif c == '"' then
			i = i + 1
			while i <= n and s:sub(i, i) ~= '"' do
				if s:sub(i, i) == "\\" and i < n then i = i + 1 end
				cur[#cur + 1] = s:sub(i, i)
				i = i + 1
			end
			i = i + 1
			inTok = true
		elseif c == "\\" and i < n then
			cur[#cur + 1] = s:sub(i + 1, i + 1)
			i = i + 2
			inTok = true
		elseif c == " " or c == "\t" then
			if inTok then
				out[#out + 1] = table.concat(cur)
				cur = {}
				inTok = false
			end
			i = i + 1
		else
			cur[#cur + 1] = c
			i = i + 1
			inTok = true
		end
	end
	if inTok then out[#out + 1] = table.concat(cur) end
	return out
end

local Sec = {}
Sec.__index = Sec

function Sec:get(name) return table.concat(self.opts[name] or {}, " ") end

function Sec:fields(name)
	local out = {}
	for _, v in ipairs(self.opts[name] or {}) do U.append(out, U.fields(v)) end
	return out
end

-- section is the section as the renderer writes it (several values make a list).
function Sec:section()
	local out = { config = self.config, name = self.name, type = self.type, opts = {} }
	for _, o in ipairs(self.order) do
		local v = self.opts[o]
		out.opts[#out.opts + 1] = { name = o, values = U.copy(v), list = #v > 1 }
	end
	return out
end

local function newSec(config, name, type_)
	return setmetatable({ config = config, name = name, type = type_, opts = {}, order = {} }, Sec)
end

function M.parseShow(text)
	local out, byName = {}, {}
	for _, line in ipairs(U.split(text or "", "\n")) do
		line = line:gsub("\r$", "")
		local eq = line:find("=", 1, true)
		if eq then
			local path, value = line:sub(1, eq - 1), line:sub(eq + 1)
			local a, b = path:find(".", 1, true)
			if a then
				local cfg, rest = path:sub(1, a - 1), path:sub(a + 1)
				local d = rest:find(".", 1, true)
				if not d then
					local s = newSec(cfg, rest, value)
					byName[path] = s
					out[#out + 1] = s
				else
					local s = byName[cfg .. "." .. rest:sub(1, d - 1)]
					local opt = rest:sub(d + 1)
					if s then
						if not s.opts[opt] then s.order[#s.order + 1] = opt end
						local vals = M.tokens(value)
						if #vals == 0 then vals = { "" } end
						s.opts[opt] = vals
					end
				end
			end
		end
	end
	return out
end

-- ---------------------------------------------------------------- the in-memory UCI

local Store = {}
Store.__index = Store

-- commit runs uci batch with SegAP's own save dir and makes sure its commits were written (segapd's UCIBatch). On a full
-- flash uci says nothing and exits 0, and an older one leaves the config cut short or empty. So with little flash left
-- the room is tried first, and every section the batch makes is looked for afterwards; when one is missing the
-- config's file is put back as it was. Returns an error or nil.
local LowFlashKB, RoomFile = 512, "/etc/segap/room"

local function room(sys, need)
	local out = sys:query({ "df", "-k", "/etc" })
	local free = out and tonumber(out:match("(%d+)%s+%d+%%%s+%S+%s*$"))
	if not free or free >= LowFlashKB then return nil end
	local f = io.open("/dev/urandom", "rb") -- random: jffs2 compresses
	local data = f and f:read(need) or ("x"):rep(need)
	if f then f:close() end
	local ok, err = sys:writeFile(RoomFile, data)
	sys:remove(RoomFile)
	sys:remove(RoomFile .. ".tmp")
	if ok then return nil end
	return ("the router's flash is full (%d KB left): its settings were not changed; free some space on it: %s"):format(free, tostring(err))
end

function M.commit(sys, saveDir, text)
	local made, cfgs, old, need = {}, {}, {}, 4096 + #text
	for line in text:gmatch("[^\n]+") do
		local c = line:match("^commit%s+(%S+)")
		if c then cfgs[#cfgs + 1] = c end
		local cfg, sec = line:match("^set ([^.=]+)%.([^.=]+)=")
		if cfg then
			made[cfg] = made[cfg] or {}
			table.insert(made[cfg], sec)
		end
	end
	for _, c in ipairs(cfgs) do
		old[c] = sys:readFile("/etc/config/" .. c)
		need = need + #(old[c] or "")
	end
	local err = room(sys, need) or sys:execInput(text, { "uci", "-t", saveDir, "batch" })
	if err then return err end
	for _, c in ipairs(cfgs) do
		local file = "/etc/config/" .. c
		local now = sys:readFile(file)
		local bad = (old[c] or "") ~= "" and now and not now:find("%S")
		local out = not bad and sys:query({ "uci", "-q", "show", c })
		if out then
			local have = {}
			for _, s in ipairs(M.parseShow(out)) do have[s.name] = true end
			for _, s in ipairs(made[c] or {}) do bad = bad or not have[s] end
		end
		if bad then
			if old[c] and old[c] ~= now then
				local ok, werr = sys:writeFile(file, old[c])
				if not ok then return ("the router could not save %s, and its settings before could not be put back: %s"):format(file, tostring(werr)) end
			end
			return ("the router could not save %s (is its flash full?): it was left as it was"):format(file)
		end
	end
	return nil
end

function M.store(...)
	local st = setmetatable({ configs = {} }, Store)
	for _, t in ipairs({ ... }) do
		for _, s in ipairs(M.parseShow(t)) do
			st.configs[s.config] = st.configs[s.config] or {}
			table.insert(st.configs[s.config], s)
		end
	end
	return st
end

function Store:find(cfg, name)
	for _, s in ipairs(self.configs[cfg] or {}) do
		if s.name == name then return s end
	end
end

function Store:batch(text)
	for _, line in ipairs(U.split(text, "\n")) do
		line = U.trim(line)
		if line ~= "" and line:sub(1, 1) ~= "#" then
			local sp = line:find("[ \t]")
			if not sp then return ("uci batch: bad line %q"):format(line) end
			local cmd = line:sub(1, sp - 1)
			local toks = M.tokens(line:sub(sp + 1))
			if #toks == 0 then return ("uci batch: bad line %q"):format(line) end
			local arg = toks[1]
			if cmd == "commit" then
				-- nothing to do
			elseif cmd == "set" or cmd == "add_list" then
				local eq = arg:find("=", 1, true)
				if not eq then return ("uci batch: no value in %q"):format(line) end
				local path, value = arg:sub(1, eq - 1), arg:sub(eq + 1)
				local parts = {}
				local a = path:find(".", 1, true)
				if not a then return ("uci batch: bad path in %q"):format(line) end
				parts[1] = path:sub(1, a - 1)
				local rest = path:sub(a + 1)
				local d = rest:find(".", 1, true)
				if not d then
					if cmd ~= "set" then return ("uci batch: bad add_list %q"):format(line) end
					local s = self:find(parts[1], rest)
					if s then
						s.type = value
					else
						self.configs[parts[1]] = self.configs[parts[1]] or {}
						table.insert(self.configs[parts[1]], newSec(parts[1], rest, value))
					end
				else
					local s = self:find(parts[1], rest:sub(1, d - 1))
					if not s then return ("uci batch: %s: Invalid argument"):format(path) end
					local o = rest:sub(d + 1)
					if not s.opts[o] then s.order[#s.order + 1] = o end
					if cmd == "set" then
						s.opts[o] = { value }
					else
						s.opts[o] = s.opts[o] or {}
						table.insert(s.opts[o], value)
					end
				end
			elseif cmd == "delete" then
				local a = arg:find(".", 1, true)
				if not a then return ("uci batch: bad path in %q"):format(line) end
				local cfg, rest = arg:sub(1, a - 1), arg:sub(a + 1)
				local d = rest:find(".", 1, true)
				local s = self:find(cfg, d and rest:sub(1, d - 1) or rest)
				if not s then return ("uci batch: %s: Entry not found"):format(arg) end
				if not d then
					for i, x in ipairs(self.configs[cfg]) do
						if x == s then table.remove(self.configs[cfg], i) break end
					end
				else
					local o = rest:sub(d + 1)
					if not s.opts[o] then return ("uci batch: %s: Entry not found"):format(arg) end
					s.opts[o] = nil
					for i, x in ipairs(s.order) do
						if x == o then table.remove(s.order, i) break end
					end
				end
			else
				return ("uci batch: unknown command %q"):format(cmd)
			end
		end
	end
	return nil
end

function Store:show(cfg)
	local b = {}
	for _, s in ipairs(self.configs[cfg] or {}) do
		b[#b + 1] = ("%s.%s=%s\n"):format(s.config, s.name, s.type)
		for _, o in ipairs(s.order) do
			local q = {}
			for _, v in ipairs(s.opts[o]) do q[#q + 1] = U.uq(v) end
			b[#b + 1] = ("%s.%s.%s=%s\n"):format(s.config, s.name, o, table.concat(q, " "))
		end
	end
	return table.concat(b)
end

return M
