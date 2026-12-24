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
