-- The filter that keeps the devices of one network apart on one radio (a port's dropLocal). mac80211 forwards a
-- frame from one device of a VLAN port to another by itself: it leaves through the port again and never enters the
-- bridge, so neither the port's isolation nor a bridge filter sees it. Only such frames carry the protocol number
-- 0x0001 (802_3); they are dropped at the port's egress. Two ways, the same effect:
--   - tc: every kernel, but it and its kernel modules are packages (tc-tiny brings kmod-sched-core), which a plain
--     OpenWrt doesn't have (GL's firmware has them, for its QoS);
--   - nftables: from kernel 5.16 on, and OpenWrt 24.10's own kernel has it built in: nothing to install there.
-- The filter goes with the port: hostapd makes its ports anew at every start. The Go edition's portfilter.go and
-- tcdrop.go.
local U = require "sg.util"

local M = {}

M.handle = "0x5e6a" -- marks SegAP's own tc filter; tc numbers a matchall filter 1 by itself
M.table = "segap" -- family netdev; the table inet segap is another one
local maxPref = 16

M.foreign = "another program's traffic filter on this port comes before SegAP's"

-- parse reads `tc filter show dev X egress`: the filters { pref, proto, handle, kind, drop } (of chain 0).
function M.parse(text)
	local list, cur = {}, nil
	for line in (text or ""):gmatch("[^\n]+") do
		local proto, pref, kind = line:match("^filter .*protocol (%S+) pref (%d+) (%S+)")
		if proto then
			cur = { proto = proto, pref = tonumber(pref), kind = kind, handle = line:match(" handle (%S+)") or line:match(" fh (%S+)") }
			local chain = line:match(" chain (%d+)")
			if not chain or chain == "0" then list[#list + 1] = cur end
		elseif cur and line:find("action order 1: gact action drop", 1, true) then
			cur.drop = true
		end
	end
	return list
end

local function own(f)
	return f.kind == "matchall" and f.proto == "802_3" and f.handle == M.handle and f.drop
end

-- place is where SegAP's filter is (the second result true) or can go: the first preference nobody uses; another
-- program's filter keeps its own. The third: a filter before it also gets these frames, and may let them through.
function M.place(list)
	local used, pref, have, blocked = {}, nil, false, false
	for _, f in ipairs(list) do
		used[f.pref] = true
		if own(f) then pref, have = f.pref, true end
	end
	for p = 1, maxPref do
		if pref then break end
		if not used[p] then pref = p end
	end
	for _, f in ipairs(list) do
		if not own(f) and f.handle and (not pref or f.pref < pref) and (f.proto == "802_3" or f.proto == "all") then blocked = true end
	end
	return pref, have, blocked or not pref
end

local function tcList(sys, dev)
	local out, err = sys:query({ "tc", "filter", "show", "dev", dev, "egress" })
	if not out then return nil, err end
	return M.parse(out)
end

-- tcState: SegAP's filter is there and first; or false and why it can't count.
local function tcState(sys, dev)
	local list, err = tcList(sys, dev)
	if not list then return false, err end
	local _, have, blocked = M.place(list)
	if have and blocked then return false, M.foreign end
	return have
end

local function setTc(sys, dev)
	local list, err = tcList(sys, dev)
	if not list then return err end
	local pref, have, blocked = M.place(list)
	if blocked then return M.foreign end
	if have then return nil end
	-- a clsact that is there stays as it is; another qdisc in its place (ingress) makes this fail
	err = sys:exec({ "tc", "qdisc", "replace", "dev", dev, "clsact" })
	if err then return err end
	err = sys:exec({ "tc", "filter", "add", "dev", dev, "egress", "protocol", "802_3", "pref", tostring(pref),
		"handle", M.handle, "matchall", "action", "drop" })
	-- "File exists" or "Filter already exists": the hotplug script set it at the same moment; what counts is what is there
	local ok, why = tcState(sys, dev)
	if not ok then return why or err or "tc: the filter isn't there after setting it" end
end

local function nftHas(sys, dev)
	local out = sys:query({ "nft", "list", "chain", "netdev", M.table, dev })
	-- the device's name too: some kernels keep the chain when its interface goes, bound to nothing
	return out ~= nil and out:find("hook egress", 1, true) ~= nil and out:find('"' .. dev .. '"', 1, true) ~= nil and
		out:find("drop", 1, true) ~= nil
end

-- one transaction, and the same however often it runs
local function setNft(sys, dev)
	local t = "netdev " .. M.table
	local err = sys:execInput(("add table %s\nadd chain %s %s { type filter hook egress device \"%s\" priority 0; policy accept; }\n"):format(t, t, dev, dev)
		.. ("flush chain %s %s\nadd rule %s %s meta protocol 0x0001 drop\n"):format(t, dev, t, dev), { "nft", "-f", "-" })
	if err then return err end
	if not nftHas(sys, dev) then return "nft: the rule isn't there after setting it" end
end

function M.has(sys, dev) return tcState(sys, dev) or nftHas(sys, dev) end

-- set puts the filter on a port, or takes it off, and makes sure of it; returns an error or nil.
function M.set(sys, dev, on)
	if on then
		local err = setTc(sys, dev)
		if err and not setNft(sys, dev) then return nil end
		return err
	end
	local err
	local pref, have = M.place(tcList(sys, dev) or {})
	if have then
		-- by preference: older kernels can't delete a single matchall filter, and it is the only one there; the clsact
		-- qdisc stays (QoS uses it too)
		err = sys:exec({ "tc", "filter", "del", "dev", dev, "egress", "protocol", "802_3", "pref", tostring(pref) })
	end
	if nftHas(sys, dev) then err = sys:exec({ "nft", "delete", "chain", "netdev", M.table, dev }) or err end
	return err
end

-- missing: tc's error means that it or a kernel module isn't installed.
local function missing(err)
	for _, s in ipairs({ "not found", "No such file", "is unknown", "Unknown", "not supported", "not available", "status 127",
		"Failed to load TC action" }) do
		if err:find(s, 1, true) then return true end
	end
	return false
end

-- reason says why the devices aren't kept apart, and what to do (for the status).
function M.reason(err)
	if missing(err) then
		return "the router lacks tc and its kernel modules. Install the package tc-tiny (with kmod-sched-core about 200 KB of flash): " ..
			"LuCI, System, Software, or: opkg update && opkg install tc-tiny. SegAP then separates them within a minute " ..
			"(if it is installed already, restart the router)"
	end
	return ("the filter for it can't be set (%s). SegAP keeps trying"):format(U.trim(err))
end

return M
