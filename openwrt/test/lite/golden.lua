-- Golden parity: segap-lite's renderer and engine against the Go edition's golden files.
--   lua5.3 golden.lua <segap-lite/src> <segapd/testdata/golden>
-- Every case's config.json + sysinfo.json is rendered and each output file compared byte for byte. Cases that need
-- what segap-lite leaves out (a Tailscale node per network) are skipped, with the reason.
local src, root = arg[1], arg[2]
package.path = src .. "/?.lua;" .. package.path

local files = require "sg.files"
local C = require "sg.config"
local collect = require "sg.collect"

local skip = {
	["ts-exit-share"] = "a Tailscale node per network (exit node, subnet sharing): not in segap-lite",
	["ts-flash-router"] = "a Tailscale node per network (the router's own binary, state on flash): not in segap-lite",
}

local function read(p)
	local f = io.open(p, "rb")
	if not f then return nil end
	local d = f:read("a")
	f:close()
	return d
end

local function firstDiff(a, b)
	local la, lb = {}, {}
	for l in (a .. "\n"):gmatch("([^\n]*)\n") do la[#la + 1] = l end
	for l in (b .. "\n"):gmatch("([^\n]*)\n") do lb[#lb + 1] = l end
	for i = 1, math.max(#la, #lb) do
		if la[i] ~= lb[i] then
			return ("line %d:\n      want: %s\n      got:  %s"):format(i, tostring(la[i]), tostring(lb[i]))
		end
	end
	return "(lengths differ)"
end

local cases = {}
for name in io.popen("ls -1 " .. root):lines() do
	if name:sub(1, 1) ~= "_" then cases[#cases + 1] = name end
end
table.sort(cases)

local pass, fail, skipped = 0, 0, 0
for _, name in ipairs(cases) do
	local dir = root .. "/" .. name
	if skip[name] then
		skipped = skipped + 1
		print(("  SKIP  %-26s %s"):format(name, skip[name]))
	else
		local cfg, err = C.parse(read(dir .. "/config.json"))
		local si = cfg and collect.fromJSON(read(dir .. "/sysinfo.json"))
		local out = cfg and si and files.render(cfg, si) or {}
		local problems = {}
		if not cfg then problems[#problems + 1] = "config: " .. tostring(err) end
		for _, f in ipairs(files.outputNames) do
			local want, got = read(dir .. "/" .. f), out[f]
			if want and not got then
				problems[#problems + 1] = f .. ": in the golden files but not produced"
			elseif got and not want then
				problems[#problems + 1] = f .. ": produced but not in the golden files"
			elseif want and want ~= got then
				problems[#problems + 1] = f .. " differs at " .. firstDiff(want, got)
			end
		end
		if #problems == 0 then
			pass = pass + 1
			print(("  PASS  %s"):format(name))
		else
			fail = fail + 1
			print(("  FAIL  %s"):format(name))
			for _, p in ipairs(problems) do print("        " .. p) end
		end
	end
end
print(("golden parity: %d passed, %d failed, %d skipped (of %d)"):format(pass, fail, skipped, #cases))
os.exit(fail == 0 and 0 or 1)
