-- A minimal RFC 6455 WebSocket client (and one-shot HTTPS POST) over lua-eco's socket and ssl modules: the
-- HTTP/1.1 upgrade written by hand, TLS with SNI and the router's CA bundle, masked client frames, ping/pong,
-- fragmentation, close codes. The frame codec is pure (unit-tested without a network).
local U = require "sg.util"

local M = {}
M.OP_CONT, M.OP_TEXT, M.OP_BIN, M.OP_CLOSE, M.OP_PING, M.OP_PONG = 0, 1, 2, 8, 9, 10
M.MaxMessage = 4 * 1024 * 1024
local GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

-- ---------------------------------------------------------------- the codec

-- encodeFrame is one frame; client frames are masked (maskKey: 4 bytes, random when nil).
function M.encodeFrame(op, payload, mask, maskKey)
	local n = #payload
	local b1 = 0x80 | op
	local head
	local m = mask and 0x80 or 0
	if n < 126 then
		head = string.char(b1, m | n)
	elseif n < 65536 then
		head = string.char(b1, m | 126) .. string.pack(">I2", n)
	else
		head = string.char(b1, m | 127) .. string.pack(">I8", n)
	end
	if not mask then return head .. payload end
	maskKey = maskKey or U.random(4)
	return head .. maskKey .. M.xormask(payload, maskKey)
end

function M.xormask(payload, key)
	local k = { key:byte(1, 4) }
	local out = {}
	local n = #payload
	for i = 1, n, 4096 do
		local chunk = { payload:byte(i, math.min(i + 4095, n)) }
		for j = 1, #chunk do chunk[j] = chunk[j] ~ k[((i + j - 2) % 4) + 1] end
		out[#out + 1] = string.char(table.unpack(chunk))
	end
	return table.concat(out)
end

-- readFrame reads one frame through readfull(n) (which returns n bytes or nil, err).
function M.readFrame(readfull, max)
	local h, err = readfull(2)
	if not h then return nil, err end
	local b1, b2 = h:byte(1, 2)
	local f = { fin = b1 & 0x80 ~= 0, op = b1 & 0x0F, rsv = b1 & 0x70 }
	local masked, n = b2 & 0x80 ~= 0, b2 & 0x7F
	if n == 126 then
		local x, e = readfull(2)
		if not x then return nil, e end
		n = string.unpack(">I2", x)
	elseif n == 127 then
		local x, e = readfull(8)
		if not x then return nil, e end
		n = string.unpack(">I8", x)
		if n < 0 then return nil, "protocol" end
	end
	if f.rsv ~= 0 then return nil, "protocol" end
	if f.op >= 8 and (n > 125 or not f.fin) then return nil, "protocol" end
	if n > (max or M.MaxMessage) then return nil, "too big" end
	local key
	if masked then
		key, err = readfull(4)
		if not key then return nil, err end
	end
	local p = ""
	if n > 0 then
		p, err = readfull(n)
		if not p then return nil, err end
	end
	if masked then p = M.xormask(p, key) end
	f.payload = p
	return f
end

function M.closePayload(code, reason)
	if not code then return "" end
	return string.pack(">I2", code) .. (reason or ""):sub(1, 120)
end

function M.parseClose(p)
	if #p < 2 then return 1005, "" end
	return string.unpack(">I2", p), p:sub(3)
end

function M.acceptKey(key) return U.b64(U.sha1(key .. GUID)) end

-- ---------------------------------------------------------------- URLs and connections

function M.parseURL(raw)
	local scheme, rest = raw:match("^(%a[%w+.-]*)://(.*)$")
	if not scheme then return nil, "not a URL: " .. raw end
	scheme = scheme:lower()
	local tls = scheme == "https" or scheme == "wss"
	if not tls and scheme ~= "http" and scheme ~= "ws" then return nil, "unsupported scheme " .. scheme end
	local hostport, path = rest:match("^([^/?#]*)(.*)$")
	if path == "" then path = "/" end
	path = path:gsub("#.*$", "")
	local host, port = hostport:match("^%[(.-)%]:?(%d*)$")
	if not host then host, port = hostport:match("^([^:]*):?(%d*)$") end
	if not host or host == "" then return nil, "no host in " .. raw end
	local p = tonumber(port ~= "" and port or nil) or (tls and 443 or 80)
	local hdr = host
	if (tls and p ~= 443) or (not tls and p ~= 80) then hdr = host .. ":" .. p end
	return { tls = tls, host = host, port = p, path = path, hostHeader = hdr }
end

local function resolve(host)
	if host:match("^%d+%.%d+%.%d+%.%d+$") then return host end
	local ok, dns = pcall(require, "eco.dns")
	if not ok then return nil, "no DNS resolver (eco.dns)" end
	local answers, err = dns.query(host, { type = dns.TYPE_A })
	if not answers then return nil, "lookup " .. host .. ": " .. tostring(err) end
	for _, a in ipairs(answers) do
		if a.type == dns.TYPE_A then return a.address end
	end
	return nil, "lookup " .. host .. ": no such host"
end

-- connect opens a TCP (or TLS, with SNI) connection; the object has send, recv, recvfull and close.
function M.connect(t)
	local socket = require "eco.socket"
	local addr, err = resolve(t.host)
	if not addr then return nil, err, "dns" end
	local sock, cerr = socket.connect_tcp(addr, t.port)
	if not sock then return nil, ("dial %s:%d: %s"):format(t.host, t.port, tostring(cerr)), "connect" end
	if not t.tls then return sock end
	local essl = require "eco.ssl"
	local bufio = require "eco.bufio"
	sock.b = nil
	local ctx = essl.context()
	local ssock = ctx:new(sock:getfd(), false)
	if not t.host:match("^%d+%.%d+%.%d+%.%d+$") then ssock:set_server_name(t.host) end
	local ok, herr = ssock:handshake()
	if not ok then
		ssock:free()
		ctx:free()
		sock:close()
		return nil, "tls: " .. tostring(herr), "tls"
	end
	local b = bufio.new(sock:getfd(), { eof_error = "closed", fill = essl.bufio_fill, ctx = ssock:pointer() })
	return {
		send = function(_, d) return ssock:send(d) end,
		recv = function(_, p, to) return b:read(p, to) end,
		recvfull = function(_, n, to) return b:readfull(n, to) end,
		close = function()
			pcall(function() ssock:free() end)
			pcall(function() ctx:free() end)
			sock:close()
		end,
	}
end

-- readHead reads an HTTP answer's status line and headers.
local function readHead(c, timeout)
	local line, err = c:recv("l", timeout)
	if not line then return nil, err end
	local code = tonumber(line:match("^HTTP/1%.%d (%d%d%d)"))
	if not code then return nil, "not an HTTP answer" end
	local h = {}
	for _ = 1, 100 do
		local l, e = c:recv("l", timeout)
		if not l then return nil, e end
		l = l:gsub("\r$", "")
		if l == "" then break end
		local k, v = l:match("^([^:]+):%s*(.-)%s*$")
		if k then h[k:lower()] = v end
	end
	return code, h
end

-- postJSON posts body to url; it returns the status and the answer's body (at most 64 KB).
function M.postJSON(url, body, headers, timeout)
	local t, err = M.parseURL(url)
	if not t then return nil, err end
	local c, cerr, kind = M.connect(t)
	if not c then return nil, cerr, kind end
	local req = { ("POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n")
		:format(t.path, t.hostHeader, #body) }
	for _, h in ipairs(headers or {}) do req[#req + 1] = h[1] .. ": " .. h[2] .. "\r\n" end
	req[#req + 1] = "\r\n" .. body
	local _, serr = c:send(table.concat(req))
	if serr then
		c:close()
		return nil, tostring(serr)
	end
	local code, h = readHead(c, timeout or 20)
	if not code then
		c:close()
		return nil, tostring(h)
	end
	local data = ""
	local cl = tonumber(h["content-length"] or "")
	if (h["transfer-encoding"] or ""):lower():find("chunked", 1, true) then
		local parts = {}
		while true do
			local sz = c:recv("l", timeout or 20)
			local n = sz and tonumber((sz:gsub(";.*", "")):match("^%s*(%x+)"), 16)
			if not n or n == 0 then break end
			parts[#parts + 1] = c:recvfull(n, timeout or 20) or ""
			c:recv("l", timeout or 20)
		end
		data = table.concat(parts)
	elseif cl then
		data = cl > 0 and (c:recvfull(math.min(cl, 65536), timeout or 20) or "") or ""
	else
		local parts = {}
		while true do
			local d = c:recv(16384, timeout or 20)
			if not d then break end
			parts[#parts + 1] = d
		end
		data = table.concat(parts):sub(1, 65536)
	end
	c:close()
	return code, data
end

-- ---------------------------------------------------------------- the connection

local Conn = {}
Conn.__index = Conn

-- dial opens a WebSocket to url (http(s) or ws(s)) with extra headers. A refusal: nil, err, "handshake", code.
function M.dial(url, headers, timeout)
	local t, err = M.parseURL(url)
	if not t then return nil, err end
	local c, cerr, kind = M.connect(t)
	if not c then return nil, cerr, kind end
	local key = U.b64(U.random(16))
	local req = { ("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n")
		:format(t.path, t.hostHeader, key) }
	for _, h in ipairs(headers or {}) do req[#req + 1] = h[1] .. ": " .. h[2] .. "\r\n" end
	req[#req + 1] = "\r\n"
	local _, serr = c:send(table.concat(req))
	if serr then
		c:close()
		return nil, tostring(serr), "connect"
	end
	local code, h = readHead(c, timeout or 20)
	if not code then
		c:close()
		return nil, tostring(h), "connect"
	end
	if code ~= 101 then
		c:close()
		return nil, ("the server refused the WebSocket (HTTP %d)"):format(code), "handshake", code
	end
	if (h["upgrade"] or ""):lower() ~= "websocket" or h["sec-websocket-accept"] ~= M.acceptKey(key) then
		c:close()
		return nil, "the server's WebSocket handshake is not valid", "handshake", 0
	end
	return setmetatable({ c = c, wlock = U.mutex(), readTimeout = 90 }, Conn)
end

function Conn:write(op, payload)
	if self.closed then return "closed" end
	local frame = M.encodeFrame(op, payload or "", true)
	return self.wlock.with(function()
		local _, err = self.c:send(frame)
		if err then return tostring(err) end
	end)
end

function Conn:writeText(data) return self:write(M.OP_TEXT, data) end
function Conn:ping(data) return self:write(M.OP_PING, data) end

-- close starts the close handshake; the connection is cut 2 s later at most.
function Conn:close(code, reason)
	if self.closing then return end
	self.closing = true
	self:write(M.OP_CLOSE, M.closePayload(code or 1000, reason))
	U.go(function()
		U.sleep(2)
		self:closeNow()
	end)
end

function Conn:closeNow()
	if self.closed then return end
	self.closed = true
	pcall(function() self.c:close() end)
end

-- readMessage returns the next text or binary message (op, data); pings are answered and pongs passed to
-- onPong. A close frame gives nil, {close = code, reason}; anything else nil, error string.
function Conn:readMessage()
	local msgOp, parts, size = nil, {}, 0
	local function readfull(n) return self.c:recvfull(n, self.readTimeout) end
	while true do
		local f, err = M.readFrame(readfull, M.MaxMessage)
		if not f then
			if err == "protocol" then self:close(1002, "protocol error") elseif err == "too big" then self:close(1009, "too big") end
			return nil, err
		end
		if self.onFrame then self.onFrame() end -- every frame, control frames too (pre-signed confirms)
		if f.op == M.OP_PING then
			self:write(M.OP_PONG, f.payload)
		elseif f.op == M.OP_PONG then
			if self.onPong then self.onPong(f.payload) end
		elseif f.op == M.OP_CLOSE then
			local code, reason = M.parseClose(f.payload)
			if not self.closing then
				self.closing = true
				self:write(M.OP_CLOSE, M.closePayload(code ~= 1005 and code or nil, ""))
			end
			self:closeNow()
			return nil, { close = code, reason = reason }
		elseif f.op == M.OP_TEXT or f.op == M.OP_BIN or f.op == M.OP_CONT then
			if f.op ~= M.OP_CONT then
				if msgOp then return nil, "protocol" end
				msgOp = f.op
			elseif not msgOp then
				return nil, "protocol"
			end
			size = size + #f.payload
			if size > M.MaxMessage then
				self:close(1009, "too big")
				return nil, "too big"
			end
			parts[#parts + 1] = f.payload
			if f.fin then return msgOp, table.concat(parts) end
		else
			self:close(1002, "protocol error")
			return nil, "protocol"
		end
	end
end

return M
