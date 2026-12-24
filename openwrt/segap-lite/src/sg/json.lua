-- JSON for segap-lite: objects keep their key order (decode order, then insertion order), arrays are marked so
-- an empty one stays [], null is json.null, and the output is byte for byte what Go's encoding/json writes
-- (SetEscapeHTML(false)): compact, or indented with two spaces like MarshalIndent.
local M = {}

local OBJ, ARR = { __name = "json.obj" }, { __name = "json.arr" }
M.null = setmetatable({}, { __name = "json.null", __tostring = function() return "null" end })

local order = setmetatable({}, { __mode = "k" }) -- object -> its keys in order

-- obj makes an ordered object; keys given as a list of {k, v} pairs keep that order.
function M.obj(pairs_)
	local t = setmetatable({}, OBJ)
	local ks = {}
	order[t] = ks
	for _, kv in ipairs(pairs_ or {}) do
		if kv[2] ~= nil then
			ks[#ks + 1] = kv[1]
			t[kv[1]] = kv[2]
		end
	end
	return t
end

function M.arr(t)
	return setmetatable(t or {}, ARR)
end

function M.isarr(t) return type(t) == "table" and getmetatable(t) == ARR end
function M.isobj(t) return type(t) == "table" and getmetatable(t) == OBJ end

-- set puts k in object t, keeping its place when it exists, else at the end.
function M.set(t, k, v)
	local ks = order[t]
	if ks and t[k] == nil and v ~= nil then
		local found = false
		for _, x in ipairs(ks) do
			if x == k then found = true break end
		end
		if not found then ks[#ks + 1] = k end
	end
	t[k] = v
end

-- keys are an object's keys in order (keys set without M.set come after, sorted).
function M.keys(t)
	local out, seen = {}, {}
	for _, k in ipairs(order[t] or {}) do
		if t[k] ~= nil and not seen[k] then
			seen[k] = true
			out[#out + 1] = k
		end
	end
	local extra = {}
	for k in pairs(t) do
		if type(k) == "string" and not seen[k] then extra[#extra + 1] = k end
	end
	table.sort(extra)
	for _, k in ipairs(extra) do out[#out + 1] = k end
	return out
end

function M.sortedkeys(t)
	local out = {}
	for k in pairs(t) do
		if type(k) == "string" then out[#out + 1] = k end
	end
	table.sort(out)
	return out
end

-- ---------------------------------------------------------------- decode

local byte, sub, find, char = string.byte, string.sub, string.find, string.char

local function err(s, i, msg)
	error({ json = true, msg = msg .. " at offset " .. (i - 1) }, 0)
end

local function skip(s, i)
	local _, e = find(s, "^[ \t\r\n]*", i)
	return e + 1
end

local function utf8char(c)
	if c < 0x80 then return char(c) end
	if c < 0x800 then return char(0xC0 | (c >> 6), 0x80 | (c & 0x3F)) end
	if c < 0x10000 then return char(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F)) end
	return char(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F))
end

local esc = { ['"'] = '"', ["\\"] = "\\", ["/"] = "/", b = "\b", f = "\f", n = "\n", r = "\r", t = "\t" }

local function str(s, i)
	local out, j = {}, i + 1
	while true do
		local a = find(s, '["\\%c]', j)
		if not a then err(s, j, "unterminated string") end
		out[#out + 1] = sub(s, j, a - 1)
		local c = sub(s, a, a)
		if c == '"' then return table.concat(out), a + 1 end
		if c ~= "\\" then err(s, a, "control character in string") end
		local e = sub(s, a + 1, a + 1)
		if e == "u" then
			local h = sub(s, a + 2, a + 5)
			if not h:match("^%x%x%x%x$") then err(s, a, "bad \\u escape") end
			local cp = tonumber(h, 16)
			j = a + 6
			if cp >= 0xD800 and cp <= 0xDBFF and sub(s, j, j + 1) == "\\u" then
				local lo = tonumber(sub(s, j + 2, j + 5), 16)
				if lo and lo >= 0xDC00 and lo <= 0xDFFF then
					cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00)
					j = j + 6
				else
					cp = 0xFFFD
				end
			elseif cp >= 0xD800 and cp <= 0xDFFF then
				cp = 0xFFFD
			end
			out[#out + 1] = utf8char(cp)
		elseif esc[e] then
			out[#out + 1] = esc[e]
			j = a + 2
		else
			err(s, a, "bad escape")
		end
	end
end

local value

local function num(s, i)
	local a, e = find(s, "^-?%d+%.?%d*[eE]?[-+]?%d*", i)
	if not a then err(s, i, "bad value") end
	local t = sub(s, a, e)
	local n = tonumber(t)
	if not n or not t:match("^-?%d") or t:match("^-?0%d") then err(s, i, "bad number") end
	if math.type(n) == "float" and not t:find("[.eE]") then
		-- an integer too large for 64 bits: keep it as a float, as Go would read it
	end
	return n, e + 1
end

value = function(s, i, depth)
	if depth > 200 then err(s, i, "too deep") end
	i = skip(s, i)
	local c = byte(s, i)
	if c == 123 then -- {
		local t = M.obj()
		local ks = order[t]
		i = skip(s, i + 1)
		if byte(s, i) == 125 then return t, i + 1 end
		while true do
			if byte(s, i) ~= 34 then err(s, i, "expected a key") end
			local k
			k, i = str(s, i)
			i = skip(s, i)
			if byte(s, i) ~= 58 then err(s, i, "expected ':'") end
			local v
			v, i = value(s, i + 1, depth + 1)
			if t[k] == nil then ks[#ks + 1] = k end
			t[k] = v
			i = skip(s, i)
			c = byte(s, i)
			if c == 125 then return t, i + 1 end
			if c ~= 44 then err(s, i, "expected ',' or '}'") end
			i = skip(s, i + 1)
		end
	elseif c == 91 then -- [
		local t = M.arr()
		i = skip(s, i + 1)
		if byte(s, i) == 93 then return t, i + 1 end
		while true do
			local v
			v, i = value(s, i, depth + 1)
			t[#t + 1] = v
			i = skip(s, i)
			c = byte(s, i)
			if c == 93 then return t, i + 1 end
			if c ~= 44 then err(s, i, "expected ',' or ']'") end
			i = i + 1
		end
	elseif c == 34 then
		return str(s, i)
	elseif c == 116 and sub(s, i, i + 3) == "true" then
		return true, i + 4
	elseif c == 102 and sub(s, i, i + 4) == "false" then
		return false, i + 5
	elseif c == 110 and sub(s, i, i + 3) == "null" then
		return M.null, i + 4
	end
	return num(s, i)
end

-- decode returns the value, or nil and an error message.
function M.decode(s)
	if type(s) ~= "string" then return nil, "not a string" end
	local ok, v, i = pcall(value, s, 1, 0)
	if not ok then
		return nil, type(v) == "table" and v.msg or tostring(v)
	end
	i = skip(s, i)
	if i <= #s then return nil, "extra data at offset " .. (i - 1) end
	return v
end

-- ---------------------------------------------------------------- encode

local escapes = { ['"'] = '\\"', ["\\"] = "\\\\", ["\n"] = "\\n", ["\r"] = "\\r", ["\t"] = "\\t" }

local function fixutf8(s)
	-- Invalid UTF-8 becomes U+FFFD, as Go does.
	if utf8.len(s) then return s end
	local out, i, n = {}, 1, #s
	while i <= n do
		local c = byte(s, i)
		local len = c < 0x80 and 1 or c >= 0xF0 and c < 0xF5 and 4 or c >= 0xE0 and 3 or c >= 0xC2 and c < 0xE0 and 2 or 0
		local piece = len > 0 and sub(s, i, i + len - 1) or nil
		if piece and #piece == len and utf8.len(piece) then
			out[#out + 1] = piece
			i = i + len
		else
			out[#out + 1] = "\239\191\189"
			i = i + 1
		end
	end
	return table.concat(out)
end

local function quote(s)
	s = fixutf8(s)
	s = s:gsub('[%c"\\]', function(c)
		return escapes[c] or string.format("\\u%04x", byte(c))
	end)
	return '"' .. s:gsub("\226\128\168", "\\u2028"):gsub("\226\128\169", "\\u2029") .. '"'
end
M.quote = quote

local function fmtnum(n)
	if math.type(n) == "integer" then return string.format("%d", n) end
	if n ~= n or n == math.huge or n == -math.huge then error("json: unsupported number") end
	if n == math.floor(n) and math.abs(n) < 1e21 then
		return string.format("%.0f", n)
	end
	-- the shortest form that reads back the same, in Go's style ('e' only for large or tiny numbers)
	local s
	for p = 15, 17 do
		s = string.format("%." .. p .. "g", n)
		if tonumber(s) == n then break end
	end
	local abs = math.abs(n)
	if abs < 1e-6 or abs >= 1e21 then
		local m, e = s:match("^(-?[%d.]+)e([-+]%d+)$")
		if not m then
			m, e = string.format("%.16e", n):match("^(-?[%d.]+)e([-+]%d+)$")
		end
		local ev = tonumber(e)
		return m .. "e" .. (ev < 0 and "-" or "+") .. string.format("%02d", math.abs(ev))
	end
	if s:find("e") then s = string.format("%.17f", n):gsub("0+$", "") end
	return s
end

local function isarray(t)
	local mt = getmetatable(t)
	if mt == ARR then return true end
	if mt == OBJ then return false end
	return t[1] ~= nil or (next(t) == nil and false)
end

local function enc(v, out, indent, prefix)
	local tv = type(v)
	if v == nil or v == M.null then
		out[#out + 1] = "null"
	elseif tv == "boolean" then
		out[#out + 1] = v and "true" or "false"
	elseif tv == "number" then
		out[#out + 1] = fmtnum(v)
	elseif tv == "string" then
		out[#out + 1] = quote(v)
	elseif tv == "table" then
		local raw = rawget(v, "__rawjson")
		if raw then
			out[#out + 1] = raw
			return
		end
		local inner = indent and (prefix .. indent) or nil
		if isarray(v) then
			local n = #v
			if n == 0 then
				out[#out + 1] = "[]"
				return
			end
			out[#out + 1] = "["
			for i = 1, n do
				if i > 1 then out[#out + 1] = "," end
				if inner then out[#out + 1] = "\n" .. inner end
				enc(v[i], out, indent, inner)
			end
			if inner then out[#out + 1] = "\n" .. prefix end
			out[#out + 1] = "]"
		else
			local ks = M.keys(v)
			if #ks == 0 then
				out[#out + 1] = "{}"
				return
			end
			out[#out + 1] = "{"
			for i, k in ipairs(ks) do
				if i > 1 then out[#out + 1] = "," end
				if inner then out[#out + 1] = "\n" .. inner end
				out[#out + 1] = quote(k)
				out[#out + 1] = inner and ": " or ":"
				enc(v[k], out, indent, inner)
			end
			if inner then out[#out + 1] = "\n" .. prefix end
			out[#out + 1] = "}"
		end
	else
		error("json: can't encode a " .. tv)
	end
end

-- encode writes v compact, or indented with indent (e.g. "  ") like Go's MarshalIndent.
function M.encode(v, indent)
	local out = {}
	enc(v, out, indent, "")
	return table.concat(out)
end

-- raw wraps JSON text so encode copies it as it is.
function M.raw(text) return { __rawjson = text } end

-- sorted makes an ordered copy of a plain table with its keys sorted (Go's map[string]T).
function M.sorted(t)
	local o = M.obj()
	for _, k in ipairs(M.sortedkeys(t)) do M.set(o, k, t[k]) end
	return o
end

return M
