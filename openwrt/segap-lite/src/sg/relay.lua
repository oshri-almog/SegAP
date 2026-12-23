-- HaLowRouter 1.10 relaying (server/PROTOCOL.md), as segapd does it: tunnels through a via unit (cap node.tunnel),
-- firmware images handed over in pieces (node.blob), pre-signed confirms held in memory and delivered when the server
-- goes silent (node.confirm). The lease's token and the X-HLR-Auth values are secrets: never logged.
local json = require "sg.json"
local U = require "sg.util"

local M = {}
local null = json.null

M.MaxBlobs, M.MaxBlobSize, M.MaxPiece, M.BlobIdle = 2, 8 * 1024 * 1024, 196608, 900
M.MaxArms, M.MaxConfirms, M.MaxEvents, M.DoneKeep = 8, 16, 8, 300
M.ConfirmPaths = { ["/api/config/confirm"] = true, ["/api/fwup/confirm"] = true }

local function opErr(code, message, details) return { code = code, message = message, details = details } end
local function invalid(fmt, ...) return opErr("invalid", fmt:format(...)) end

function M.idOK(s) return type(s) == "string" and #s >= 1 and #s <= 64 and s:match("^[A-Za-z0-9._:%-]+$") ~= nil end
function M.tokenOK(s) return type(s) == "string" and #s == 32 and s:match("^[0-9a-f]+$") ~= nil end
local function nameOK(s, max) return type(s) == "string" and #s >= 1 and #s <= max and s:match("^[A-Za-z0-9._%-]+$") ~= nil end
function M.tunnelDetails(code) return json.obj({ { "tunnel", code } }) end

-- ---------------------------------------------------------------- tunnels

function M.tunnelLine(token, ip, port) return ("HLRT1 %s %s %d\r\n"):format(token, ip, port) end

-- parseTunnelAnswer: nil for "HLRT1 OK", else the refusal {code, text} (a line that isn't HLRT1's is code "via").
function M.parseTunnelAnswer(line)
	line = (line or ""):gsub("[\r\n]+$", "")
	if line == "HLRT1 OK" then return nil end
	local rest = line:match("^HLRT1 ERR (.*)$")
	if not rest then return { code = "via", text = "The tunnel unit's answer isn't HLRT1's" } end
	local code, text = rest:match("^(%S+) ?(.*)$")
	if not code or #code > 16 or not code:match("^[a-z_]+$") then return { code = "via", text = "The tunnel unit's answer isn't valid" } end
	text = U.trim((text or ""):gsub("[^\32-\126]", "")):sub(1, 200)
	if text == "" then text = "The tunnel unit refused the connection (" .. code .. ")" end
	return { code = code, text = text }
end

-- openTunnel connects to the via unit at peer:via.port, sends the HLRT1 line and returns the stream once it said OK;
-- else nil and the refusal {code, text}. The connect is lua-eco's own, which gives up after 5 s by itself (its C core
-- times every connect out: no coroutine is left waiting on a socket closed under it).
function M.openTunnel(peer, via, ip, port, lineS)
	local s, err = require("eco.socket").connect_tcp(peer, via.port)
	if not s then
		return nil, { code = "via", text = "Can't reach the tunnel unit " .. via.serial .. ": " .. (err == "timeout" and "no answer within 5 s" or tostring(err)) }
	end
	local _, serr = require("sg.board").sendWithin(s, M.tunnelLine(via.token, ip, port), lineS or 5)
	local line = not serr and s:recv("l", lineS or 5)
	if not line then
		s:close()
		return nil, { code = "via", text = "The tunnel unit " .. via.serial .. " didn't answer within 5 s" }
	end
	local refused = M.parseTunnelAnswer(line)
	if refused then
		s:close()
		return nil, refused
	end
	return s
end

-- ---------------------------------------------------------------- firmware images

-- multipart is the framing of an image as multipart/form-data (as segapd and the app write it).
function M.multipart(boundary, field, filename)
	return ('--%s\r\nContent-Disposition: form-data; name="%s"; filename="%s"\r\nContent-Type: application/octet-stream\r\n\r\n')
		:format(boundary, field, filename), "\r\n--" .. boundary .. "--\r\n", "multipart/form-data; boundary=" .. boundary
end

function M.parseBlobRef(b)
	if type(b) ~= "table" or json.isarr(b) then return nil, invalid("bodyBlob must be {blobId, field, filename}") end
	if not M.idOK(b.blobId) then return nil, invalid("bodyBlob.blobId must be 1-64 letters, digits or . _ : -") end
	if not nameOK(b.field, 64) then return nil, invalid("bodyBlob.field must be 1-64 letters, digits or . _ -") end
	if not nameOK(b.filename, 128) then return nil, invalid("bodyBlob.filename must be 1-128 letters, digits or . _ -") end
	return { id = b.blobId, field = b.field, filename = b.filename }
end

local function whole(a, k, lo, hi)
	local v = a[k]
	if type(v) ~= "number" then return nil, invalid("%s must be a number", k) end
	if v ~= math.floor(v) or v < lo or v > hi then return nil, invalid("%s must be %d-%d", k, lo, hi) end
	return math.tointeger(v)
end

local function b64decode(s)
	local ok, b64 = pcall(require, "eco.encoding.base64")
	if ok and b64 and b64.decode then return b64.decode(s) end
	return U.b64decode(s)
end

-- parsePut reads node.blob.put's args.
function M.parsePut(a)
	if not M.idOK(a.blobId) then return nil, invalid("blobId must be 1-64 letters, digits or . _ : -") end
	local size, e1 = whole(a, "size", 1, M.MaxBlobSize)
	if not size then return nil, e1 end
	if type(a.sha256) ~= "string" or #a.sha256 ~= 64 or not a.sha256:match("^[0-9a-f]+$") then return nil, invalid("sha256 must be 64 lowercase hex digits") end
	local offset, e2 = whole(a, "offset", 0, M.MaxBlobSize)
	if not offset then return nil, e2 end
	if type(a.data) ~= "string" or not a.data:match("^[A-Za-z0-9+/]*=?=?$") or #a.data % 4 ~= 0 then return nil, invalid("data must be base64") end
	if #a.data // 4 * 3 > M.MaxPiece + 3 then return nil, invalid("data is larger than %d bytes", M.MaxPiece) end
	local data = b64decode(a.data)
	if type(data) ~= "string" then return nil, invalid("data must be base64") end
	if #data == 0 then return nil, invalid("data is empty") end
	if #data > M.MaxPiece then return nil, invalid("data is larger than %d bytes", M.MaxPiece) end
	return { id = a.blobId, size = size, sha256 = a.sha256, offset = offset, data = data }
end

-- hashFile is a file's SHA-256 in hex: BusyBox sha256sum (fast), else in Lua a piece at a time (yielding between).
function M.hashFile(sys, path)
	local out = sys and sys:query({ "sha256sum", path }, 120)
	local h = out and out:match("^(%x+)%s")
	if h and #h == 64 then return h:lower() end
	local f = io.open(path, "rb")
	if not f then return nil end
	local st = U.sha256stream()
	while true do
		local d = f:read(65536)
		if not d then break end
		st.update(d)
		U.sleep(0)
	end
	f:close()
	return st.hex()
end

-- blobs is the image store: opts.dir(size, pending) → the folder for a new image (or nil, err; pending: the bytes the
-- images held still have to write, by folder), opts.mkdir(dir), opts.hash(path) → hex, opts.now() → seconds.
function M.blobs(opts)
	local s = { items = {} }
	local now = opts.now or U.uptime
	-- an image's file: its id in hex, one file per id (ids may hold "." and ":")
	local function fileOf(dir, id) return dir .. "/blob-" .. U.hex(id) end
	local function drop(id)
		local b = s.items[id]
		if not b then return false end
		s.items[id] = nil
		os.remove(b.path)
		return true
	end
	local function invalidAt(received, fmt, ...) return opErr("invalid", fmt:format(...), json.obj({ { "received", received } })) end
	function s.count()
		local n = 0
		for _ in pairs(s.items) do n = n + 1 end
		return n
	end
	function s.put(p)
		local b = s.items[p.id]
		if not b then
			if p.offset + #p.data > p.size then return nil, invalidAt(0, "blob %s: the piece goes past its size (%d bytes)", p.id, p.size) end
			if p.offset ~= 0 then return nil, invalidAt(0, "blob %s starts at offset 0", p.id) end
			if s.count() >= M.MaxBlobs then return nil, opErr("busy", ("This router holds %d firmware images already: drop one first"):format(M.MaxBlobs)) end
			-- the images held may not be written whole yet: their declared sizes still need the room
			local pending = {}
			for _, o in pairs(s.items) do pending[o.dir] = (pending[o.dir] or 0) + o.size - o.received end
			local dir, derr = opts.dir(p.size, pending)
			if not dir then return nil, derr end
			opts.mkdir(dir)
			local path = fileOf(dir, p.id)
			local f, ferr = io.open(path, "wb")
			if not f then return nil, opErr("failed", "Can't keep the image: " .. tostring(ferr)) end
			f:close()
			b = { id = p.id, size = p.size, sha256 = p.sha256, dir = dir, path = path, received = 0, complete = false, users = 0 }
			s.items[p.id] = b
		end
		b.last = now()
		if b.size ~= p.size or b.sha256 ~= p.sha256 then return nil, invalidAt(b.received, "blob %s is held with another size or SHA-256", p.id) end
		if b.complete or p.offset ~= b.received then return nil, invalidAt(b.received, "blob %s: the next piece starts at offset %d", p.id, b.received) end
		if p.offset + #p.data > b.size then return nil, invalidAt(b.received, "blob %s: the piece goes past its size (%d bytes)", p.id, b.size) end
		local f, ferr = io.open(b.path, "ab")
		local ok, werr = f and f:write(p.data)
		if f then f:close() end
		if not ok then
			drop(p.id)
			return nil, opErr("failed", "Can't keep the image (dropped): " .. tostring(werr or ferr))
		end
		b.received = b.received + #p.data
		if b.received == b.size then
			if opts.hash(b.path) ~= b.sha256 then
				drop(p.id)
				return nil, opErr("invalid", ("blob %s: the image's SHA-256 doesn't match (dropped)"):format(p.id))
			end
			b.complete = true
		end
		return json.obj({ { "blobId", p.id }, { "received", b.received }, { "complete", b.complete } })
	end
	s.drop = drop
	-- open: a complete image for an upload (else invalid); release(b) once the call is over.
	function s.open(id)
		local b = s.items[id]
		if not b then return nil, invalid("bodyBlob: no blob %s on this router", tostring(id):sub(1, 64)) end
		if not b.complete then return nil, invalid("bodyBlob: blob %s isn't complete (%d of %d bytes)", id, b.received, b.size) end
		b.users, b.last = b.users + 1, now()
		return b
	end
	function s.release(b) b.users, b.last = b.users - 1, now() end
	function s.sweep()
		local t = now()
		for _, id in ipairs(U.keys(s.items)) do
			local b = s.items[id]
			if b.users == 0 and t - b.last >= M.BlobIdle then drop(id) end
		end
	end
	function s.reset(dirs)
		s.items = {}
		for _, d in ipairs(dirs or {}) do
			if d ~= "" and d ~= "/" then os.execute("rm -rf " .. U.shq(d)) end
		end
	end
	return s
end

-- ---------------------------------------------------------------- pre-signed confirms

-- arms is what the agent holds (seconds on now's clock, which only goes forward).
function M.arms(now)
	local s = { held = {}, done = {}, events = {}, lastFrame = nil, delivering = false }
	function s.frame() s.lastFrame = now() end
	function s.count()
		local n = 0
		for _ in pairs(s.held) do n = n + 1 end
		return n
	end
	-- pingEvery: a third of the shortest downMs (the server pings only every 30 s; its pongs count), nil when none.
	function s.pingEvery()
		local d
		for _, a in pairs(s.held) do
			if not d or a.down / 3 < d then d = a.down / 3 end
		end
		return d
	end
	function s.arm(a)
		if not s.held[a.id] and s.count() >= M.MaxArms then return nil, opErr("busy", ("This router holds %d arms already"):format(M.MaxArms)) end
		a.received = now()
		s.held[a.id] = a
		return #a.reqs
	end
	function s.cancel(id)
		local a = s.held[id]
		if a and now() - a.received < a.valid then
			s.held[id] = nil
			return json.obj({ { "cancelled", true } })
		end
		local d = s.done[id]
		if d then return json.obj({ { "cancelled", false }, { "delivered", d.delivered } }) end
		return json.obj({ { "cancelled", false }, { "delivered", null } })
	end
	-- due drops the arms past their validity and takes out those to deliver now (they are delivering from here on).
	function s.due()
		local t = now()
		for id, d in pairs(s.done) do
			if t > d.untilT then s.done[id] = nil end
		end
		if s.delivering then return {} end
		local out = {}
		for _, id in ipairs(U.keys(s.held)) do
			local a = s.held[id]
			if t - a.received >= a.valid then
				s.held[id] = nil
			elseif s.lastFrame and t - s.lastFrame >= a.down then
				out[#out + 1] = a
			end
		end
		table.sort(out, function(x, y) return x.received < y.received end)
		for _, a in ipairs(out) do
			s.held[a.id] = nil
			s.done[a.id] = { delivered = 0, untilT = t + M.DoneKeep }
		end
		if #out > 0 then s.delivering = true end
		return out
	end
	function s.delivered(a, n) if s.done[a.id] then s.done[a.id].delivered = n end end
	function s.stillValid(a) return now() - a.received < a.valid end
	function s.dropAll()
		local n = s.count()
		s.held, s.events = {}, {}
		return n
	end
	-- queueEvent keeps a node.confirm.delivered for the next welcome: the newest per arm, at most MaxEvents.
	function s.queueEvent(id, text)
		local kept = {}
		for _, e in ipairs(s.events) do
			if e.id ~= id then kept[#kept + 1] = e end
		end
		kept[#kept + 1] = { id = id, text = text }
		while #kept > M.MaxEvents do table.remove(kept, 1) end
		s.events = kept
	end
	return s
end

-- answerResult / errorResult: one entry of node.confirm.delivered's results.
function M.answerResult(i, data)
	local o = json.obj({ { "index", i }, { "status", data.status } })
	if data.body ~= nil then json.set(o, "body", data.body:sub(1, 65536)) end
	if data.bodyB64 ~= nil then json.set(o, "bodyB64", data.bodyB64) end
	json.set(o, "headers", data.headers or json.obj())
	return o
end

function M.errorResult(i, code, message)
	return json.obj({ { "index", i }, { "status", null }, { "error", json.obj({ { "code", code }, { "message", U.clip(message or "", 400) } }) } })
end

return M
