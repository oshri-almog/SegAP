-- strip.lua <in.lua> <out.lua>: the Lua source without comments, indentation, trailing spaces and blank lines.
-- Strings and long strings are copied as they are; only the code between them is touched. The package keeps the
-- code readable in the repository and small on the router's flash. The result must compile (load) to be written.
local inp, outp = arg[1], arg[2]
local f = assert(io.open(inp, "rb"))
local s = f:read("a"):gsub("\r\n", "\n")
f:close()

local segs, i, n = {}, 1, #s
local function code(x)
	local last = segs[#segs]
	if last and last.code then last.text = last.text .. x else segs[#segs + 1] = { code = true, text = x } end
end
local function str(x) segs[#segs + 1] = { code = false, text = x } end

local function longBracket(pos)
	local eq = s:match("^%[(=*)%[", pos)
	if not eq then return nil end
	local _, b = s:find("]" .. eq .. "]", pos + #eq + 2, true)
	if not b then error(inp .. ": unterminated long bracket at " .. pos) end
	return b
end

while i <= n do
	local c = s:sub(i, i)
	if c == "-" and s:sub(i + 1, i + 1) == "-" then
		local e = longBracket(i + 2)
		i = e and e + 1 or (s:find("\n", i, true) or n + 1)
	elseif c == '"' or c == "'" then
		local j = i + 1
		while j <= n do
			local d = s:sub(j, j)
			if d == "\\" then
				j = j + 2
			elseif d == c then
				break
			else
				j = j + 1
			end
		end
		str(s:sub(i, j))
		i = j + 1
	elseif c == "[" and s:match("^%[=*%[", i) then
		local e = longBracket(i)
		str(s:sub(i, e))
		i = e + 1
	else
		local j = s:find("[%-\"'%[]", i + 1) or n + 1
		code(s:sub(i, j - 1))
		i = j
	end
end

local out = {}
for k, seg in ipairs(segs) do
	local t = seg.text
	if seg.code then
		t = t:gsub("[ \t]*\n[ \t\n]*", "\n")
		if k == 1 then t = t:gsub("^[ \t\n]+", "") end
	end
	out[#out + 1] = t
end
local result = table.concat(out):gsub("[ \t\n]*$", "") .. "\n"
assert(load(result, "=" .. inp))
local o = assert(io.open(outp, "wb"))
o:write(result)
o:close()
