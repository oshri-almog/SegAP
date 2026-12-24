-- What `segapd render` writes for a config on a router, without touching any router (the golden files):
-- uci.batch, dnsmasq.conf, segap.nft, commands.sh (every command segapd runs where SegAP isn't set up yet),
-- usb.sh, warnings.txt; or only problems.txt for a config with problems.
local C = require "sg.config"
local R = require "sg.render"
local S = require "sg.sys"
local E = require "sg.engine"

local M = {}

M.outputNames = { "uci.batch", "dnsmasq.conf", "segap.nft", "commands.sh", "usb.sh", "ts.sh", "warnings.txt", "problems.txt" }

local function lines(list)
	if #list == 0 then return "" end
	return table.concat(list, "\n") .. "\n"
end

function M.render(c, si)
	local plan = R.render(c, si)
	local probs = C.validate(c)
	for _, p in ipairs(plan.problems) do probs[#probs + 1] = p end
	if #probs > 0 then
		local b = {}
		for _, p in ipairs(probs) do b[#b + 1] = ("%s: %s\n"):format(p.path, p.message) end
		return { ["problems.txt"] = table.concat(b) }
	end
	local files = { ["uci.batch"] = R.uciBatch(plan), ["dnsmasq.conf"] = plan.dnsmasq, ["segap.nft"] = plan.nft,
		["warnings.txt"] = lines(plan.warnings) }
	local f = S.fake()
	f:seed(si)
	local paths = E.defaultPaths()
	local e = E.new(f, paths)
	e.applied = E.emptyPlan()
	e:setLeaseFile(si.dnsmasq and si.dnsmasq.leaseFile)
	local rep, err = e:apply(plan)
	local b = { "#!/bin/sh\n# What segapd runs to apply this config on a router where SegAP is not set up yet.\n\n" }
	for _, call in ipairs(f.calls) do
		if not (call:sub(1, #("cat > " .. paths.stateFile)) == "cat > " .. paths.stateFile or
			call:sub(1, #("cat > " .. paths.portsFile)) == "cat > " .. paths.portsFile) then
			b[#b + 1] = call .. "\n"
		end
	end
	if err then b[#b + 1] = ("# apply failed: %s\n"):format(err) end
	if rep and #rep.warnings > 0 then files["warnings.txt"] = files["warnings.txt"] .. lines(rep.warnings) end
	files["commands.sh"] = table.concat(b)
	local usb = R.usbNetScript(R.usbNetFor(c, si.usb))
	if usb ~= "" then files["usb.sh"] = usb end
	return files
end

return M
