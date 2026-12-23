-- Small helpers: strings, lists, hashes (SHA-256, SHA-1), base64, shell quoting, time, random.
local M = {}

-- ---------------------------------------------------------------- strings

function M.trim(s)
	return (s:gsub("^[ \t\r\n]+", ""):gsub("[ \t\r\n]+$", ""))
end

function M.has(s, prefix) return s:sub(1, #prefix) == prefix end
function M.ends(s, suffix) return suffix == "" or s:sub(-#suffix) == suffix end

-- split on a plain separator (Go's strings.Split).
function M.split(s, sep)
	local out, i = {}, 1
	while true do
		local a, b = s:find(sep, i, true)
		if not a then
			out[#out + 1] = s:sub(i)
			return out
		end
		out[#out + 1] = s:sub(i, a - 1)
		i = b + 1
	end
end

-- fields splits on runs of white space (Go's strings.Fields).
function M.fields(s)
	local out = {}
	for w in s:gmatch("%S+") do out[#out + 1] = w end
	return out
end

function M.lines(s)
	local out = M.split(s, "\n")
	return out
end

function M.contains(list, v)
	for _, x in ipairs(list or {}) do
		if x == v then return true end
	end
	return false
end

function M.without(list, v)
	local out = {}
	for _, x in ipairs(list or {}) do
		if x ~= v then out[#out + 1] = x end
	end
	return out
end

function M.copy(list)
	local out = {}
	for i, x in ipairs(list or {}) do out[i] = x end
	return out
end

function M.append(a, b)
	for _, x in ipairs(b or {}) do a[#a + 1] = x end
	return a
end

function M.keys(t)
	local out = {}
	for k in pairs(t) do out[#out + 1] = k end
	table.sort(out, function(a, b)
		if type(a) == type(b) then return a < b end
		return tostring(a) < tostring(b)
	end)
	return out
end

function M.join(list, sep) return table.concat(list, sep) end

function M.lower(s) return s:lower() end

-- clip is at most n bytes, trimmed, never cut inside a UTF-8 sequence.
function M.clip(s, n)
	s = M.trim(s or "")
	if #s <= n then return s end
	while n > 0 and (s:byte(n + 1) or 0) & 0xC0 == 0x80 do n = n - 1 end
	return s:sub(1, n)
end

-- shq quotes a word for sh only when needed (Go's ShellLine).
function M.shq(s)
	if s == "" then return "''" end
	if s:find("[^%w_%-%./:=@%%+,]") then
		return "'" .. s:gsub("'", "'\\''") .. "'"
	end
	return s
end

function M.shline(argv)
	local q = {}
	for i, a in ipairs(argv) do q[i] = M.shq(a) end
	return table.concat(q, " ")
end

-- uci batch quoting: single quotes, a quote inside becomes '\''.
function M.uq(v) return "'" .. v:gsub("'", "'\\''") .. "'" end

function M.ensurenl(s)
	if s == "" or s:sub(-1) == "\n" then return s end
	return s .. "\n"
end

function M.tostr(v)
	if math.type(v) == "float" and v == math.floor(v) and math.abs(v) < 2^53 then
		return string.format("%d", v)
	end
	return tostring(v)
end

-- toint reads a decimal integer ("" or junk: nil).
function M.toint(s)
	if type(s) == "number" then return math.tointeger(s) end
	if type(s) ~= "string" or not s:match("^%s*-?%d+%s*$") then return nil end
	return math.tointeger(tonumber(s))
end

-- runes counts UTF-8 characters, an invalid byte counting as one (Go's []rune).
function M.runes(s)
	local n = utf8.len(s)
	if n then return n end
	local count, i = 0, 1
	for _, c in M.codes(s) do count = count + 1 end
	return count
end

-- codes iterates the code points of s; an invalid byte gives 0xFFFD (Go's range over a string).
function M.codes(s)
	local i, n = 1, #s
	return function()
		if i > n then return nil end
		local c = s:byte(i)
		local len = c < 0x80 and 1 or (c >= 0xC2 and c <= 0xDF) and 2 or (c >= 0xE0 and c <= 0xEF) and 3
			or (c >= 0xF0 and c <= 0xF4) and 4 or 0
		local pos = i
		if len > 0 then
			local piece = s:sub(i, i + len - 1)
			if #piece == len and utf8.len(piece) then
				i = i + len
				return pos, utf8.codepoint(piece)
			end
		end
		i = i + 1
		return pos, 0xFFFD
	end
end

-- ---------------------------------------------------------------- hashes

local function rrot(x, n) return ((x >> n) | (x << (32 - n))) & 0xffffffff end

local K256 = {
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
}

local function pad(msg)
	local len = #msg
	local extra = 64 - ((len + 9) % 64)
	if extra == 64 then extra = 0 end
	return msg .. "\128" .. string.rep("\0", extra) .. string.pack(">I8", len * 8)
end

-- sha256stream hashes data given in parts: update(data) as often as needed, then digest() (32 raw bytes) or hex().
function M.sha256stream()
	local h = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 }
	local w, buf, total = {}, "", 0
	local function blocks(msg, last)
		for blk = 1, last, 64 do
			for i = 1, 16 do w[i] = string.unpack(">I4", msg, blk + (i - 1) * 4) end
			for i = 17, 64 do
				local a, b = w[i - 15], w[i - 2]
				local s0 = rrot(a, 7) ~ rrot(a, 18) ~ (a >> 3)
				local s1 = rrot(b, 17) ~ rrot(b, 19) ~ (b >> 10)
				w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & 0xffffffff
			end
			local a, b, c, d, e, f, g, hh = h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8]
			for i = 1, 64 do
				local S1 = rrot(e, 6) ~ rrot(e, 11) ~ rrot(e, 25)
				local ch = (e & f) ~ (~e & g)
				local t1 = (hh + S1 + ch + K256[i] + w[i]) & 0xffffffff
				local S0 = rrot(a, 2) ~ rrot(a, 13) ~ rrot(a, 22)
				local maj = (a & b) ~ (a & c) ~ (b & c)
				local t2 = (S0 + maj) & 0xffffffff
				hh, g, f, e, d, c, b, a = g, f, e, (d + t1) & 0xffffffff, c, b, a, (t1 + t2) & 0xffffffff
			end
			h[1], h[2], h[3], h[4] = (h[1] + a) & 0xffffffff, (h[2] + b) & 0xffffffff, (h[3] + c) & 0xffffffff, (h[4] + d) & 0xffffffff
			h[5], h[6], h[7], h[8] = (h[5] + e) & 0xffffffff, (h[6] + f) & 0xffffffff, (h[7] + g) & 0xffffffff, (h[8] + hh) & 0xffffffff
		end
	end
	local o = {}
	function o.update(data)
		total = total + #data
		if #buf > 0 then data = buf .. data end
		local n = #data - #data % 64
		blocks(data, n)
		buf = data:sub(n + 1)
	end
	function o.digest()
		local tail = buf .. "\128" .. string.rep("\0", (55 - #buf) % 64) .. string.pack(">I8", total * 8)
		blocks(tail, #tail)
		return string.pack(">I4I4I4I4I4I4I4I4", table.unpack(h))
	end
	function o.hex() return M.hex(o.digest()) end
	return o
end

-- sha256 returns the digest as 32 raw bytes.
function M.sha256(msg)
	local h = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 }
	msg = pad(msg)
	local w = {}
	for blk = 1, #msg, 64 do
		for i = 1, 16 do w[i] = string.unpack(">I4", msg, blk + (i - 1) * 4) end
		for i = 17, 64 do
			local a, b = w[i - 15], w[i - 2]
			local s0 = rrot(a, 7) ~ rrot(a, 18) ~ (a >> 3)
			local s1 = rrot(b, 17) ~ rrot(b, 19) ~ (b >> 10)
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & 0xffffffff
		end
		local a, b, c, d, e, f, g, hh = h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8]
		for i = 1, 64 do
			local S1 = rrot(e, 6) ~ rrot(e, 11) ~ rrot(e, 25)
			local ch = (e & f) ~ (~e & g)
			local t1 = (hh + S1 + ch + K256[i] + w[i]) & 0xffffffff
			local S0 = rrot(a, 2) ~ rrot(a, 13) ~ rrot(a, 22)
			local maj = (a & b) ~ (a & c) ~ (b & c)
			local t2 = (S0 + maj) & 0xffffffff
			hh, g, f, e, d, c, b, a = g, f, e, (d + t1) & 0xffffffff, c, b, a, (t1 + t2) & 0xffffffff
		end
		h[1], h[2], h[3], h[4] = (h[1] + a) & 0xffffffff, (h[2] + b) & 0xffffffff, (h[3] + c) & 0xffffffff, (h[4] + d) & 0xffffffff
		h[5], h[6], h[7], h[8] = (h[5] + e) & 0xffffffff, (h[6] + f) & 0xffffffff, (h[7] + g) & 0xffffffff, (h[8] + hh) & 0xffffffff
	end
	return string.pack(">I4I4I4I4I4I4I4I4", table.unpack(h))
end

-- sha1 returns the digest as 20 raw bytes (the WebSocket handshake).
function M.sha1(msg)
	local h0, h1, h2, h3, h4 = 0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0
	msg = pad(msg)
	local w = {}
	local function lrot(x, n) return ((x << n) | (x >> (32 - n))) & 0xffffffff end
	for blk = 1, #msg, 64 do
		for i = 0, 15 do w[i] = string.unpack(">I4", msg, blk + i * 4) end
		for i = 16, 79 do w[i] = lrot(w[i - 3] ~ w[i - 8] ~ w[i - 14] ~ w[i - 16], 1) end
		local a, b, c, d, e = h0, h1, h2, h3, h4
		for i = 0, 79 do
			local f, k
			if i < 20 then
				f, k = (b & c) | (~b & d), 0x5A827999
			elseif i < 40 then
				f, k = b ~ c ~ d, 0x6ED9EBA1
			elseif i < 60 then
				f, k = (b & c) | (b & d) | (c & d), 0x8F1BBCDC
			else
				f, k = b ~ c ~ d, 0xCA62C1D6
			end
			local t = (lrot(a, 5) + (f & 0xffffffff) + e + k + w[i]) & 0xffffffff
			e, d, c, b, a = d, c, lrot(b, 30), a, t
		end
		h0, h1, h2 = (h0 + a) & 0xffffffff, (h1 + b) & 0xffffffff, (h2 + c) & 0xffffffff
		h3, h4 = (h3 + d) & 0xffffffff, (h4 + e) & 0xffffffff
	end
	return string.pack(">I4I4I4I4I4", h0, h1, h2, h3, h4)
end

function M.hex(s)
	return (s:gsub(".", function(c) return string.format("%02x", c:byte()) end))
end

function M.sha256hex(s) return M.hex(M.sha256(s)) end

local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function M.b64(s)
	local out = {}
	for i = 1, #s, 3 do
		local a, b, c = s:byte(i, i + 2)
		local n = (a << 16) | ((b or 0) << 8) | (c or 0)
		out[#out + 1] = B64:sub((n >> 18) + 1, (n >> 18) + 1) .. B64:sub(((n >> 12) & 63) + 1, ((n >> 12) & 63) + 1)
			.. (b and B64:sub(((n >> 6) & 63) + 1, ((n >> 6) & 63) + 1) or "=")
			.. (c and B64:sub((n & 63) + 1, (n & 63) + 1) or "=")
	end
	return table.concat(out)
end

-- b64decode decodes standard base64 (with padding); nil when it isn't.
function M.b64decode(s)
	if #s % 4 ~= 0 or not s:match("^[A-Za-z0-9+/]*=?=?$") then return nil end
	local val = {}
	for i = 1, 64 do val[B64:byte(i)] = i - 1 end
	local out = {}
	for i = 1, #s, 4 do
		local a, b, c, d = s:byte(i, i + 3)
		local n = (val[a] << 18) | (val[b] << 12) | ((val[c] or 0) << 6) | (val[d] or 0)
		if c == 61 then
			out[#out + 1] = string.char(n >> 16)
		elseif d == 61 then
			out[#out + 1] = string.char(n >> 16, (n >> 8) & 255)
		else
			out[#out + 1] = string.char(n >> 16, (n >> 8) & 255, n & 255)
		end
	end
	return table.concat(out)
end

-- ---------------------------------------------------------------- randomness

-- random returns n random bytes (/dev/urandom; math.random if it can't be read).
function M.random(n)
	local f = io.open("/dev/urandom", "rb")
	if f then
		local b = f:read(n)
		f:close()
		if b and #b == n then return b end
	end
	local t = {}
	for i = 1, n do t[i] = string.char(math.random(0, 255)) end
	return table.concat(t)
end

function M.randhex(n) return M.hex(M.random(n)) end

-- ---------------------------------------------------------------- coroutines (lua-eco), with plain-Lua fallbacks

M.eco = rawget(_G, "eco") -- the eco interpreter's global (nil under plain Lua: tests)

-- go runs fn in its own coroutine (eco), or at once (plain Lua).
function M.go(fn, ...)
	if M.eco then return M.eco.run(fn, ...) end
	return fn(...)
end

function M.sleep(s)
	if M.eco then return require("eco.time").sleep(s) end
end

-- mutex is re-entrant per coroutine: one controller operation at a time, the others wait their turn.
function M.mutex()
	local m = { depth = 0, waiters = {} }
	function m.lock()
		local co = coroutine.running()
		if m.owner == co then
			m.depth = m.depth + 1
			return
		end
		while m.owner do
			if not M.eco then error("mutex: deadlock") end
			local w = M.eco.watcher(M.eco.ASYNC)
			m.waiters[#m.waiters + 1] = w
			w:wait()
		end
		m.owner, m.depth = co, 1
	end
	function m.unlock()
		m.depth = m.depth - 1
		if m.depth == 0 then
			m.owner = nil
			local w = table.remove(m.waiters, 1)
			if w then w:send() end
		end
	end
	-- with runs fn holding the lock (released on error too).
	function m.with(fn, ...)
		m.lock()
		local r = table.pack(pcall(fn, ...))
		m.unlock()
		if not r[1] then error(r[2], 0) end
		return table.unpack(r, 2, r.n)
	end
	return m
end

-- ---------------------------------------------------------------- time (replaceable in tests)

-- uptime: seconds since boot (monotonic: routers often have no clock at boot).
function M.uptime()
	local f = io.open("/proc/uptime")
	if f then
		local s = f:read("*l")
		f:close()
		local v = s and tonumber(s:match("^[%d.]+"))
		if v then return v end
	end
	return os.time()
end

-- nowms: wall clock, epoch ms.
function M.nowms()
	local ok, t = pcall(function() return require("eco.time").now() end)
	if ok and type(t) == "number" then return math.floor(t * 1000) end
	return os.time() * 1000
end

return M
