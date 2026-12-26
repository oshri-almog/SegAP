'use strict';
'require baseclass';
'require rpc';
'require ui';
'require dom';
'require network';
'require segap.qr as qr';

/*
 * Shared code of the SegAP LuCI pages: the rpcd calls (ubus object "segap", see
 * /usr/share/rpcd/ucode/segap.uc), the config model with the app's defaults (ConfigStore / the server's
 * phoneConfig.ts), the app's validation rules (model/Validation.kt), a draft kept in sessionStorage so edits
 * survive moving between pages, and the apply-with-rollback flow.
 *
 * segapd is the final validator: these checks only catch mistakes early, with the app's own messages.
 */

var callStatus = rpc.declare({ object: 'segap', method: 'status', reject: true });
var callConfigGet = rpc.declare({ object: 'segap', method: 'config_get', reject: true });
var callValidate = rpc.declare({ object: 'segap', method: 'validate', params: [ 'config' ], reject: true });
var callApplyRaw = rpc.declare({ object: 'segap', method: 'apply', params: [ 'config', 'rollbackS' ], reject: true });
var callConfirm = rpc.declare({ object: 'segap', method: 'confirm', params: [ 'token' ], reject: true });
var callRollbackRaw = rpc.declare({ object: 'segap', method: 'rollback', reject: true });
var callStartRaw = rpc.declare({ object: 'segap', method: 'start', reject: true });
var callStopRaw = rpc.declare({ object: 'segap', method: 'stop', reject: true });

/*
 * apply, start, stop and rollback reload the firewall and radios, and start segapd first if it isn't running:
 * that can take longer than LuCI's 20 s RPC timeout on a slow router. The rpcd plugin allows them 120 s
 * (a GL-AR300M whose one radio also carries its Wi-Fi uplink needs about a minute).
 */
var SLOW_RPC_S = 130;
function slow(fn) {
	return function() {
		var args = arguments, saved = L.env.rpctimeout;
		L.env.rpctimeout = Math.max(saved || 20, SLOW_RPC_S);
		var p = fn.apply(null, args);
		L.env.rpctimeout = saved;
		return p;
	};
}
var callApply = slow(callApplyRaw);
var callRollback = slow(callRollbackRaw);
var callStart = slow(callStartRaw);
var callStop = slow(callStopRaw);

/*
 * HaLow boards on USB (P2). Link edits apply at once (as in the app: no Save & Apply, no rollback); operations
 * over a board's console (direction, USB networking, password reset, subnet move) run in the background and
 * show in usb_status; the board's API calls (board_*) wait for the board, so they get the slow time-out.
 */
var callUsbStatus = rpc.declare({ object: 'segap', method: 'usb_status', reject: true });
var callUsbLinkSave = slow(rpc.declare({ object: 'segap', method: 'usb_link_save', params: [ 'link', 'reachFrom' ], reject: true }));
var callUsbLinkDelete = slow(rpc.declare({ object: 'segap', method: 'usb_link_delete', params: [ 'id' ], reject: true }));
var callUsbDirection = rpc.declare({ object: 'segap', method: 'usb_direction', params: [ 'id', 'mode' ], reject: true });
var callUsbEnableNetworking = rpc.declare({ object: 'segap', method: 'usb_enable_networking', params: [ 'serial', 'mode' ], reject: true });
var callUsbMoveSubnet = rpc.declare({ object: 'segap', method: 'usb_move_subnet', params: [ 'id' ], reject: true });
var callBoardGet = slow(rpc.declare({ object: 'segap', method: 'board_get', params: [ 'id', 'what' ], reject: true }));
var callBoardSet = slow(rpc.declare({ object: 'segap', method: 'board_set', params: [ 'id', 'changes' ], reject: true }));
var callBoardReboot = slow(rpc.declare({ object: 'segap', method: 'board_reboot', params: [ 'id' ], reject: true }));
var callBoardFw = slow(rpc.declare({ object: 'segap', method: 'board_fw', params: [ 'id', 'action', 'version' ], reject: true }));
var callBoardLogin = slow(rpc.declare({ object: 'segap', method: 'board_login', params: [ 'id', 'serial', 'user', 'pass', 'test' ], reject: true }));
var callBoardPasswordReset = rpc.declare({ object: 'segap', method: 'board_password_reset', params: [ 'id', 'serial', 'password' ], reject: true });
var callWatch = rpc.declare({ object: 'segap', method: 'watch', params: [ 'on', 'seconds' ], reject: true });

/*
 * Tailscale per network (P3). A network that uses an exit node or shares its subnet has its own Tailscale node on
 * the router; its state is in status.groups[].ts, the binary and storage in status.tailscale (ts_info). Logins run
 * in segapd (the link shows in the status); ts_info may run the binary once (slow call).
 */
var callTsInfo = slow(rpc.declare({ object: 'segap', method: 'ts_info', reject: true }));
var callTsInstall = rpc.declare({ object: 'segap', method: 'ts_install', params: [ 'version' ], reject: true });
var callTsLogin = rpc.declare({ object: 'segap', method: 'ts_login', params: [ 'id' ], reject: true });
var callTsLogout = rpc.declare({ object: 'segap', method: 'ts_logout', params: [ 'id' ], reject: true });
var callTsAuthKey = rpc.declare({ object: 'segap', method: 'ts_auth_key', params: [ 'id', 'key' ], reject: true });
var callTsExitNodes = slow(rpc.declare({ object: 'segap', method: 'ts_exit_nodes', params: [ 'id' ], reject: true }));
var callTsRestart = rpc.declare({ object: 'segap', method: 'ts_restart', params: [ 'id' ], reject: true });
var TS_ADMIN = 'https://login.tailscale.com/admin/machines';

/* A status from segapd (it has running/state), as opposed to an {error} from the rpcd plugin. */
function isStatus(st) {
	return L.isObject(st) && (typeof(st.running) == 'boolean' || typeof(st.state) == 'string');
}

/* SegAP's own state: running | stopped | error (segapd's daemon may run while SegAP is stopped). */
function stateOf(st) {
	if (!isStatus(st)) return 'unknown';
	if (typeof(st.state) == 'string' && st.state !== '') return st.state;
	return st.running ? 'running' : 'stopped';
}

/*
 * The lite edition (segap-lite: segapd in Lua, for routers with little flash) says so in its status. It has no
 * Tailscale node per network (exit node, sharing): the pages make no ts_* calls and hide that UI there. Access to
 * the tailnet through the router's own Tailscale works in both editions.
 */
function isLite(st) {
	return isStatus(st) && st.edition === 'lite';
}
var callLogs = rpc.declare({ object: 'segap', method: 'logs', params: [ 'lines' ], reject: true });
var callUpgradeReleases = rpc.declare({ object: 'segap', method: 'upgrade_releases', reject: true });
var callUpgradeRelease = rpc.declare({ object: 'segap', method: 'upgrade_release', params: [ 'version' ], reject: true });
var callUpgradeStatus = rpc.declare({ object: 'segap', method: 'upgrade_status', reject: true });

var CHANNELS_24 = [ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13 ];
/* Non-DFS 5 GHz channels (DFS channels make the access point wait for radar checks or move). */
var CHANNELS_5 = [ 36, 40, 44, 48, 149, 153, 157, 161, 165 ];
/* Transmit power limits offered (dBm); 0 = no limit. */
var TX_POWERS = [ 17, 14, 11, 8, 5 ];
var WIDTHS_5 = [ 20, 40, 80 ];
var MAX_GROUPS = 8;
var MAX_CLIENTS = 10;
var ROLLBACK_S = 60;
var ID_RE = /^[a-z0-9]{1,16}$/;
var UPLINK_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;
/* Third octets of 192.168.x.0/24 subnets HaLowRouter boards use by default (LAN 110, AP 4, HaLow 150, USB 170-249). */
var RC32_LAN_OCTETS = [ 4, 110, 150 ];
for (var o = 170; o <= 249; o++) RC32_LAN_OCTETS.push(o);

var DRAFT_KEY = 'segap.draft';
var PENDING_KEY = 'segap.pending';
var FLASH_KEY = 'segap.flash';

/* ------------------------------------------------------------------ IPv4 and MAC (model/Ipv4.kt) */

function parseIpv4(text) {
	if (typeof(text) != 'string')
		return null;
	var parts = text.trim().split('.');
	if (parts.length != 4)
		return null;
	var value = 0;
	for (var i = 0; i < 4; i++) {
		var p = parts[i];
		if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.charAt(0) == '0'))
			return null;
		var n = +p;
		if (n > 255)
			return null;
		value = value * 256 + n;
	}
	return value;
}

function formatIpv4(v) {
	v = v >>> 0;
	return [ (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255 ].join('.');
}

function maskOf(prefix) {
	if (prefix <= 0) return 0;
	if (prefix >= 32) return 0xffffffff;
	return (0xffffffff << (32 - prefix)) >>> 0;
}

function networkOf(ip, prefix) { return (ip & maskOf(prefix)) >>> 0; }
function broadcastOf(ip, prefix) { return (networkOf(ip, prefix) | (~maskOf(prefix) >>> 0)) >>> 0; }
function inSubnet(ip, net, prefix) { return networkOf(ip, prefix) === networkOf(net, prefix); }

function overlaps(a, ap, b, bp) {
	var p = Math.min(ap, bp);
	return networkOf(a, p) === networkOf(b, p);
}

function isPrivate(ip) {
	var a = (ip >>> 24) & 255, b = (ip >>> 16) & 255;
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isPublic(ip) {
	var blocked = [ [ '0.0.0.0', 8 ], [ '10.0.0.0', 8 ], [ '100.64.0.0', 10 ], [ '127.0.0.0', 8 ], [ '169.254.0.0', 16 ],
		[ '172.16.0.0', 12 ], [ '192.168.0.0', 16 ], [ '198.18.0.0', 15 ], [ '224.0.0.0', 3 ] ];
	return blocked.every(function(b) { return !inSubnet(ip, parseIpv4(b[0]), b[1]); });
}

function parseCidr(text) {
	if (typeof(text) != 'string')
		return null;
	var parts = text.trim().split('/');
	if (parts.length != 2 || !/^\d{1,2}$/.test(parts[1]))
		return null;
	var ip = parseIpv4(parts[0]), p = +parts[1];
	return (ip !== null && p <= 32) ? [ ip, p ] : null;
}

/* "192.168.10.0/24" for a gateway and prefix, "" when the gateway isn't valid. */
function networkCidr(gateway, prefix) {
	var gw = parseIpv4(gateway);
	if (gw === null || !isInt(prefix) || prefix < 0 || prefix > 32)
		return '';
	return formatIpv4(networkOf(gw, prefix)) + '/' + prefix;
}

function netmaskText(prefix) {
	return formatIpv4(maskOf(Math.min(32, Math.max(0, prefix))));
}

function normalizeMac(text) {
	if (typeof(text) != 'string')
		return null;
	var t = text.trim().toLowerCase().replace(/-/g, ':');
	return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(t) ? t : null;
}

function isInt(v) {
	return typeof(v) == 'number' && isFinite(v) && Math.floor(v) === v;
}

/* An integer from a form value; anything else is kept as given, so validation can name it. */
function toInt(v) {
	if (typeof(v) == 'number')
		return v;
	var s = String(v == null ? '' : v).trim();
	return /^-?\d+$/.test(s) ? +s : s;
}

var PW_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* A Wi-Fi password like the app generates (no look-alike characters). */
function generatePassword(length) {
	length = length || 12;
	var out = '', limit = 256 - (256 % PW_ALPHABET.length);
	while (out.length < length) {
		var bytes = new Uint8Array(length * 2);
		window.crypto.getRandomValues(bytes);
		for (var i = 0; i < bytes.length && out.length < length; i++)
			if (bytes[i] < limit)
				out += PW_ALPHABET.charAt(bytes[i] % PW_ALPHABET.length);
	}
	return out;
}

/* ------------------------------------------------------------------ reading the config (ConfigStore defaults) */

function str(o, k, def) { return typeof(o[k]) == 'string' ? o[k] : def; }
function num(o, k, def) { return (typeof(o[k]) == 'number' && isFinite(o[k])) ? Math.trunc(o[k]) : def; }
function bool(o, k, def) { return typeof(o[k]) == 'boolean' ? o[k] : def; }
function strings(o, k) { return Array.isArray(o[k]) ? o[k].filter(function(x) { return typeof(x) == 'string'; }) : []; }
function objects(o, k) { return Array.isArray(o[k]) ? o[k].filter(L.isObject) : []; }
function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

function readGroup(g) {
	g = clone(g);
	return Object.assign(g, {
		id: str(g, 'id', ''),
		name: str(g, 'name', ''),
		password: str(g, 'password', ''),
		gateway: str(g, 'gateway', ''),
		prefix: num(g, 'prefix', 24),
		dhcpStart: str(g, 'dhcpStart', ''),
		dhcpEnd: str(g, 'dhcpEnd', ''),
		leaseHours: num(g, 'leaseHours', 12),
		internet: bool(g, 'internet', true),
		devicesSeeEachOther: bool(g, 'devicesSeeEachOther', true),
		dns1: str(g, 'dns1', '1.1.1.1'),
		dns2: str(g, 'dns2', ''),
		tailscale: bool(g, 'tailscale', false),
		canReach: strings(g, 'canReach'),
		exitNodeIp: str(g, 'exitNodeIp', ''),
		exitNodeName: str(g, 'exitNodeName', ''),
		shareSubnet: bool(g, 'shareSubnet', false),
		enabled: bool(g, 'enabled', true),
		/* router fields */
		uplink: (typeof(g.uplink) == 'string' && g.uplink !== '') ? g.uplink : 'auto',
		uplinkStrict: bool(g, 'uplinkStrict', false)
	});
}

function defaultBands(c) {
	return c.band5 ? [ '5g' ] : [ '2g' ];
}

function readBands(c) {
	var b = Array.isArray(c.bands) ? c.bands.filter(function(x) { return x === '2g' || x === '5g'; }) : [];
	if (!b.length)
		return defaultBands(c);
	return [ '2g', '5g' ].filter(function(x) { return b.indexOf(x) > -1; });
}

/*
 * The config as the pages edit it: the fields they use, with the app's defaults. Every other key (profiles,
 * usbLinks, Android-only settings, location, unknown keys) is kept as it is.
 */
function readConfig(raw) {
	var c = L.isObject(raw) ? clone(raw) : {};
	var out = Object.assign(c, {
		ssid: str(c, 'ssid', ''),
		channel: num(c, 'channel', 6),
		hidden: bool(c, 'hidden', false),
		maxClients: num(c, 'maxClients', 10),
		strictIsolation: bool(c, 'strictIsolation', true),
		band5: bool(c, 'band5', false),
		channel5: num(c, 'channel5', 0),
		txPower: num(c, 'txPower', 0),
		bandwidth40: bool(c, 'bandwidth40', false),
		groups: objects(c, 'groups').map(readGroup),
		staticLeases: objects(c, 'staticLeases').map(function(l) {
			return Object.assign(clone(l), {
				mac: str(l, 'mac', ''), groupId: str(l, 'groupId', ''), ip: str(l, 'ip', ''), label: str(l, 'label', '')
			});
		}),
		blockedMacs: strings(c, 'blockedMacs')
	});
	out.bands = readBands(c);
	/* width5 (absent = the radio's current width), keepWidth24 (true = the same on 2.4 GHz) and every other key are kept as given. */
	return out;
}

var SETTING_KEYS = [ 'ssid', 'channel', 'hidden', 'maxClients', 'bssid', 'iface', 'wifiMode', 'strictIsolation', 'band5',
	'channel5', 'txPower', 'bandwidth40', 'macMode', 'engineMode', 'bands', 'width5', 'keepWidth24' ];

/*
 * What is sent to the router. The profile in use holds the current hotspot settings, as the app keeps it
 * (syncedProfiles); profiles themselves are not edited here.
 */
function forSave(c) {
	var out = clone(c);
	if (Array.isArray(out.profiles) && out.profiles.length) {
		var active = null;
		for (var i = 0; i < out.profiles.length; i++)
			if (L.isObject(out.profiles[i]) && out.profiles[i].id === out.activeProfile)
				active = out.profiles[i];
		if (!active && L.isObject(out.profiles[0]))
			active = out.profiles[0];
		if (active) {
			SETTING_KEYS.forEach(function(k) {
				if (out[k] !== undefined) active[k] = clone(out[k]);
				else delete active[k];
			});
			out.activeProfile = active.id;
		}
	}
	return out;
}

/* ------------------------------------------------------------------ editing (Models.kt, phoneConfig.ts) */

function idTaken(c, id) {
	return c.groups.some(function(g) { return g.id === id; }) ||
		objects(c, 'usbLinks').some(function(l) { return l.id === id; });
}

function nextGroupId(c) {
	var i = c.groups.length + 1;
	while (idTaken(c, 'g' + i)) i++;
	return 'g' + i;
}

/*
 * The address plan's block (server/ADDRESS-PLAN.md): the management server gives a managed router the config key
 * addressing = { managed: true, block: "10.192.8.0/21", prefix: 24 }. [network, prefix] of the block, or null: no key,
 * not managed, or not what the plan writes (ignored, never a problem). segapd's config.AddressBlock.
 */
function addressBlock(c) {
	var a = c && c.addressing;
	if (!L.isObject(a) || a.managed !== true || typeof(a.block) != 'string')
		return null;
	if (a.prefix != null && a.prefix !== 24)
		return null;
	var x = parseCidr(a.block);
	if (!x || x[1] < 8 || x[1] > 24 || !isPrivate(networkOf(x[0], x[1])))
		return null;
	return [ networkOf(x[0], x[1]), x[1] ];
}

/*
 * A new network. With the address plan's block: the lowest /24 of the block that overlaps none of the networks
 * (switched-off ones too), the USB links and the networks behind their boards, or the router's own networks
 * (segapd's config.NewNetworkSubnet). Otherwise (or with the block full) the next free 192.168.N.0/24: not used by
 * another network, a USB link, the router's own networks (LAN, uplinks), or a subnet HaLowRouter boards use by default.
 */
function suggestNewGroup(c, name, routerSubnets) {
	var taken = [];
	c.groups.forEach(function(g) { var gw = parseIpv4(g.gateway); if (gw !== null && isInt(g.prefix)) taken.push([ gw, g.prefix ]); });
	objects(c, 'usbLinks').forEach(function(l) {
		var gw = parseIpv4(l.gateway);
		if (gw !== null && isInt(l.prefix)) taken.push([ gw, l.prefix ]);
		strings(l, 'remoteSubnets').forEach(function(r) { var x = parseCidr(r); if (x) taken.push(x); });
	});
	(routerSubnets || []).forEach(function(s) { var x = parseCidr(s.cidr); if (x) taken.push(x); });

	function freeNet(net) {
		return taken.every(function(t) { return !overlaps(net, 24, t[0], Math.min(Math.max(t[1], 0), 32)); });
	}
	var net = null, block = addressBlock(c);
	if (block)
		for (var i = 0; i < Math.pow(2, 24 - block[1]) && net === null; i++)
			if (freeNet((block[0] + i * 256) >>> 0)) net = (block[0] + i * 256) >>> 0;

	function free(third) {
		return RC32_LAN_OCTETS.indexOf(third) < 0 && freeNet(parseIpv4('192.168.' + third + '.0'));
	}
	if (net === null) {
		var third = null;
		for (var t = 10; t <= 250 && third === null; t += 10) if (free(t)) third = t;
		for (var u = 1; u <= 254 && third === null; u++) if (free(u)) third = u;
		net = parseIpv4('192.168.' + (third === null ? 1 : third) + '.0');
	}

	return readGroup({
		id: nextGroupId(c), name: name, password: generatePassword(),
		gateway: formatIpv4(net + 1), prefix: 24,
		dhcpStart: formatIpv4(net + 100), dhcpEnd: formatIpv4(net + 200),
		leaseHours: 12, internet: true, devicesSeeEachOther: true, dns1: '1.1.1.1', dns2: '8.8.8.8',
		tailscale: false, canReach: [], exitNodeIp: '', exitNodeName: '', shareSubnet: false, enabled: true,
		uplink: 'auto'
	});
}

/* Without network `id`: its fixed IPs go, and so does access to it from other networks and USB links. */
function withoutGroup(c, id) {
	var out = clone(c);
	out.groups = out.groups.filter(function(g) { return g.id !== id; });
	out.groups.forEach(function(g) { g.canReach = g.canReach.filter(function(x) { return x !== id; }); });
	out.staticLeases = out.staticLeases.filter(function(l) { return l.groupId !== id; });
	if (Array.isArray(out.usbLinks))
		out.usbLinks.forEach(function(l) {
			if (L.isObject(l) && Array.isArray(l.canReach))
				l.canReach = l.canReach.filter(function(x) { return x !== id; });
		});
	return out;
}

/* Keeps the DHCP range inside the subnet when the gateway or prefix changes (GroupEditScreen.syncRange). */
function syncDhcpRange(gateway, prefix, dhcpStart, dhcpEnd) {
	var g = parseIpv4(gateway);
	if (g === null || !(prefix >= 16 && prefix <= 30))
		return { dhcpStart: dhcpStart, dhcpEnd: dhcpEnd };
	var st = parseIpv4(dhcpStart), en = parseIpv4(dhcpEnd);
	if (st !== null && en !== null && inSubnet(st, g, prefix) && inSubnet(en, g, prefix) && !(g >= st && g <= en))
		return { dhcpStart: dhcpStart, dhcpEnd: dhcpEnd };
	var net = networkOf(g, prefix), bc = broadcastOf(g, prefix), size = bc - net - 1;
	var start = size >= 200 ? net + 100 : net + 2;
	var end = size >= 200 ? Math.min(net + 200, bc - 1) : bc - 1;
	if (g >= start && g <= end && g + 1 <= end)
		start = g + 1;
	return { dhcpStart: formatIpv4(start), dhcpEnd: formatIpv4(end) };
}

function groupName(c, id) {
	for (var i = 0; i < c.groups.length; i++)
		if (c.groups[i].id === id) return c.groups[i].name;
	var links = objects(c, 'usbLinks');
	for (var j = 0; j < links.length; j++)
		if (links[j].id === id) return str(links[j], 'name', id);
	return null;
}

/* ------------------------------------------------------------------ validation (Validation.kt) */

function validateSsid(ssid) {
	if (ssid === '') return _('Network name is empty');
	if (new TextEncoder().encode(ssid).length > 32) return _('Network name is longer than 32 bytes');
	if (/[\x00-\x1f\x7f]/.test(ssid)) return _("Network name can't contain control characters");
	return null;
}

/* segapd's uplink rule: "auto", an interface name (not lan, loopback or SegAP's own), or usb:<link id> (P2). */
function uplinkProblem(u) {
	if (u === 'auto' || u === '') return null;
	if (u.indexOf('usb:') === 0) return null;
	if (!UPLINK_RE.test(u)) return _("uplink '%s' is not an interface name").format(u);
	if (u === 'lan' || u === 'loopback' || u.indexOf('segap') === 0) return _("%s can't be an uplink").format(u);
	return null;
}

function validatePassword(pw) {
	if (pw.length < 8) return _('Password must be at least 8 characters');
	if (pw.length > 63) return _('Password must be at most 63 characters');
	for (var i = 0; i < pw.length; i++) {
		var code = pw.charCodeAt(i);
		if (code < 32 || code > 126) return _('Use plain ASCII characters only');
	}
	if (pw.charAt(0) == ' ' || pw.charAt(pw.length - 1) == ' ') return _("Password can't start or end with a space");
	return null;
}

/* The router's own address and prefix on a network it serves. */
function gatewayProblems(gateway, prefix) {
	var errors = [];
	if (!(isInt(prefix) && prefix >= 16 && prefix <= 30)) errors.push(_('Prefix must be between /16 and /30'));
	var gw = parseIpv4(gateway);
	if (gw === null) return errors.concat([ _('Gateway is not a valid IPv4 address') ]);
	if (!isPrivate(gw)) errors.push(_('Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)'));
	var p = isInt(prefix) ? Math.min(32, Math.max(0, prefix)) : 24;
	if (gw === networkOf(gw, p) || gw === broadcastOf(gw, p)) errors.push(_("Gateway can't be the network or broadcast address"));
	return errors;
}

/* Field-level problems of one network (empty = valid). */
function validateGroup(g) {
	var errors = [];
	if (g.name.trim() === '') errors.push(_('Name is empty'));
	var pw = validatePassword(g.password);
	if (pw) errors.push(pw);
	errors = errors.concat(gatewayProblems(g.gateway, g.prefix));
	var gw = parseIpv4(g.gateway);
	if (gw !== null && isInt(g.prefix)) {
		var net = networkOf(gw, g.prefix), bc = broadcastOf(gw, g.prefix);
		var ds = parseIpv4(g.dhcpStart), de = parseIpv4(g.dhcpEnd);
		if (ds === null || de === null) errors.push(_('DHCP range is not valid'));
		else if (!inSubnet(ds, gw, g.prefix) || !inSubnet(de, gw, g.prefix)) errors.push(_('DHCP range must be inside %s').format(networkCidr(g.gateway, g.prefix)));
		else if (ds > de) errors.push(_('DHCP start must be before DHCP end'));
		else if (ds === net || de === bc) errors.push(_("DHCP range can't include the network or broadcast address"));
		else if (gw >= ds && gw <= de) errors.push(_('Gateway must be outside the DHCP range'));
	}
	if (!(isInt(g.leaseHours) && g.leaseHours >= 1 && g.leaseHours <= 168)) errors.push(_('Lease time must be 1-168 hours'));
	if (parseIpv4(g.dns1) === null) errors.push(_('DNS 1 is not a valid IPv4 address'));
	if (g.dns2.trim() !== '' && parseIpv4(g.dns2) === null) errors.push(_('DNS 2 is not a valid IPv4 address'));
	if (g.exitNodeIp.trim() !== '') {
		var ip = parseIpv4(g.exitNodeIp);
		if (ip === null || !inSubnet(ip, parseIpv4('100.64.0.0'), 10)) errors.push(_('Exit node must be a Tailscale address (100.64.0.0/10)'));
		if (!g.internet) errors.push(_('An exit node needs Internet access turned on'));
		[ g.dns1, g.dns2 ].filter(function(d) { return d.trim() !== ''; }).forEach(function(d) {
			var a = parseIpv4(d);
			if (a !== null && !isPublic(a))
				errors.push(_("With an exit node, use public DNS servers (like 1.1.1.1): %s wouldn't go through it").format(d));
		});
	}
	var up = uplinkProblem(g.uplink);
	if (up) errors.push(up);
	return errors;
}

/* Whole-config check (Validation.config, without the Android-only settings, plus the router's fields). */
function validateConfig(c) {
	var errors = [];
	if (c.groups.length && !c.groups.some(function(g) { return g.enabled; }))
		errors.push(_('All networks are switched off - switch one on'));
	var ss = validateSsid(c.ssid);
	if (ss) errors.push(ss);
	/* 0: automatic */
	if (c.channel !== 0 && CHANNELS_24.indexOf(c.channel) < 0) errors.push(_('Channel must be 1-13'));
	if (c.channel5 !== 0 && CHANNELS_5.indexOf(c.channel5) < 0) errors.push(_("5 GHz channel %s isn't supported").format(c.channel5));
	if (c.txPower !== 0 && TX_POWERS.indexOf(c.txPower) < 0) errors.push(_("Transmit power %s dBm isn't one of the choices").format(c.txPower));
	if (!(isInt(c.maxClients) && c.maxClients >= 1 && c.maxClients <= MAX_CLIENTS)) errors.push(_('Max devices must be 1-%d').format(MAX_CLIENTS));
	if (!c.bands.length) errors.push(_('Choose at least one band'));
	if (c.width5 != null && WIDTHS_5.indexOf(c.width5) < 0) errors.push(_('5 GHz width must be 20, 40 or 80 MHz'));
	if (c.groups.length === 0) errors.push(_('Add at least one network'));
	if (c.groups.length > MAX_GROUPS) errors.push(_('At most %d networks').format(MAX_GROUPS));

	var links = objects(c, 'usbLinks');
	c.groups.forEach(function(g) {
		validateGroup(g).forEach(function(e) { errors.push(g.name + ': ' + e); });
	});
	c.groups.forEach(function(g) {
		g.canReach.forEach(function(id) {
			if (id === g.id || (!c.groups.some(function(x) { return x.id === id; }) && !links.some(function(l) { return l.id === id; })))
				errors.push(_('%s: allowed to reach a network that no longer exists').format(g.name));
		});
	});

	var ids = {};
	c.groups.forEach(function(g) { ids[g.id] = (ids[g.id] || 0) + 1; });
	Object.keys(ids).forEach(function(id) { if (ids[id] > 1) errors.push(_('Duplicate network id %s').format(id)); });
	c.groups.forEach(function(g) { if (!ID_RE.test(g.id)) errors.push(_('%s: bad internal id').format(g.name)); });

	var byPw = {};
	c.groups.forEach(function(g) { (byPw[g.password] = byPw[g.password] || []).push(g.name); });
	Object.keys(byPw).forEach(function(pw) {
		if (byPw[pw].length > 1)
			errors.push(_('%s use the same password - each network needs its own').format(byPw[pw].join(' & ')));
	});

	for (var i = 0; i < c.groups.length; i++) {
		for (var j = i + 1; j < c.groups.length; j++) {
			var a = c.groups[i], b = c.groups[j], ga = parseIpv4(a.gateway), gb = parseIpv4(b.gateway);
			if (ga === null || gb === null || !isInt(a.prefix) || !isInt(b.prefix)) continue;
			if (overlaps(ga, a.prefix, gb, b.prefix)) errors.push(_('%s and %s have overlapping subnets').format(a.name, b.name));
		}
	}

	c.staticLeases.forEach(function(l) {
		var g = null, ip = parseIpv4(l.ip);
		c.groups.forEach(function(x) { if (x.id === l.groupId) g = x; });
		if (normalizeMac(l.mac) === null) errors.push(_("Fixed IP: '%s' is not a MAC address").format(l.mac));
		else if (!g && links.some(function(x) { return x.id === l.groupId; })) errors.push(_('Fixed IP for %s: fixed IPs are only for Wi-Fi networks').format(l.mac));
		else if (!g) errors.push(_('Fixed IP for %s: its network no longer exists').format(l.mac));
		else if (ip === null) errors.push(_("Fixed IP for %s: '%s' is not valid").format(l.mac, l.ip));
		else if (!inSubnet(ip, parseIpv4(g.gateway) || 0, g.prefix)) errors.push(_('Fixed IP %s is outside %s (%s)').format(l.ip, g.name, networkCidr(g.gateway, g.prefix)));
		else if (l.ip === g.gateway) errors.push(_('Fixed IP %s is the gateway of %s').format(l.ip, g.name));
	});
	var ipCount = {}, macCount = {};
	c.staticLeases.forEach(function(l) {
		ipCount[l.ip] = (ipCount[l.ip] || 0) + 1;
		var m = normalizeMac(l.mac);
		if (m) macCount[m] = (macCount[m] || 0) + 1;
	});
	Object.keys(ipCount).forEach(function(ip) { if (ipCount[ip] > 1) errors.push(_('Fixed IP %s is used twice').format(ip)); });
	Object.keys(macCount).forEach(function(m) { if (macCount[m] > 1) errors.push(_('Device %s has more than one fixed IP').format(m)); });
	c.blockedMacs.forEach(function(m) { if (normalizeMac(m) === null) errors.push(_("Blocked device '%s' is not a MAC address").format(m)); });
	return errors;
}

/* A network's subnet against the router's own networks (LAN, uplinks): sharing one would break routing. */
function routerOverlaps(g, routerSubnets) {
	var gw = parseIpv4(g.gateway);
	if (gw === null || !isInt(g.prefix))
		return [];
	return (routerSubnets || []).filter(function(s) {
		var x = parseCidr(s.cidr);
		return x && overlaps(gw, g.prefix, x[0], x[1]);
	}).map(function(s) {
		return _("%s overlaps the router's network %s (%s)").format(networkCidr(g.gateway, g.prefix), s.name, s.cidr);
	});
}

/* Problems a network edit brings (the app's GroupEditScreen.save checks). */
function groupSaveProblems(candidate, g, routerSubnets) {
	var own = validateGroup(g).concat(routerOverlaps(g, routerSubnets));
	if (own.length)
		return own;
	return validateConfig(candidate).filter(function(p) {
		return p.indexOf(g.name) > -1 || p.indexOf('Fixed IP') === 0 || p.indexOf('Device') === 0;
	});
}

/* The add/edit dialog's checks for one fixed IP (the app's FixedIpsTab). */
function leaseProblem(c, l, editingMac) {
	var m = normalizeMac(l.mac);
	if (m === null) return _('MAC must look like aa:bb:cc:dd:ee:ff');
	var g = null;
	c.groups.forEach(function(x) { if (x.id === l.groupId) g = x; });
	if (!g) return _('Pick a network');
	var ip = parseIpv4(l.ip);
	if (ip === null) return _('Not a valid IPv4 address');
	var gw = parseIpv4(g.gateway);
	if (gw === null || !inSubnet(ip, gw, g.prefix)) return _('Must be inside %s').format(networkCidr(g.gateway, g.prefix));
	if (l.ip === g.gateway) return _("That's the gateway address");
	var others = c.staticLeases.filter(function(x) { return normalizeMac(x.mac) !== normalizeMac(editingMac || ''); });
	if (others.some(function(x) { return normalizeMac(x.mac) === m; })) return _('This device already has a fixed IP');
	if (others.some(function(x) { return x.ip === l.ip; })) return _('Another device already has this address');
	return null;
}

/* ------------------------------------------------------------------ USB links (model/Models.kt UsbLink) */

var MODE_RC32 = 'RC32_ROUTER', MODE_ROUTER = 'PHONE_ROUTER';
var SERIAL_RE = /^[0-9A-F]{12}$/;

function normalizeSerial(text) {
	var s = String(text || '').trim().toUpperCase().replace(/[:-]/g, '');
	return SERIAL_RE.test(s) ? s : null;
}

/* A link with the app's defaults; every other key is kept. */
function readLink(l) {
	l = clone(L.isObject(l) ? l : {});
	var id = str(l, 'id', '').trim();
	return Object.assign(l, {
		id: id, name: str(l, 'name', id), serial: str(l, 'serial', ''),
		mode: str(l, 'mode', MODE_RC32) === MODE_ROUTER ? MODE_ROUTER : MODE_RC32,
		enabled: bool(l, 'enabled', true), gateway: str(l, 'gateway', ''), prefix: num(l, 'prefix', 24),
		peerIp: str(l, 'peerIp', ''), dns1: str(l, 'dns1', '1.1.1.1'), dns2: str(l, 'dns2', '8.8.8.8'),
		internet: bool(l, 'internet', true), tailscale: bool(l, 'tailscale', false), canReach: strings(l, 'canReach'),
		remoteSubnets: strings(l, 'remoteSubnets'), internetSource: bool(l, 'internetSource', false),
		otherAppsMayReach: bool(l, 'otherAppsMayReach', false)
	});
}

function nextUsbLinkId(c) {
	var n = objects(c, 'usbLinks').length + 1;
	while (idTaken(c, 'u' + n)) n++;
	return 'u' + n;
}

/*
 * A new link for a board (the app's suggestUsbLink): the next free id; for the router-is-the-router direction the
 * first free 10.48.K.0/24 (router .1, board .2), kept for the other direction too so a switch needs no
 * addressing step. remotes: the board's own networks ("fill from the board").
 */
function suggestUsbLink(c, serial, name, mode, routerSubnets, remotes) {
	var taken = [];
	c.groups.forEach(function(g) { var gw = parseIpv4(g.gateway); if (gw !== null) taken.push([ gw, g.prefix ]); });
	objects(c, 'usbLinks').forEach(function(l) {
		var gw = parseIpv4(l.gateway);
		if (gw !== null && isInt(l.prefix)) taken.push([ gw, l.prefix ]);
		strings(l, 'remoteSubnets').forEach(function(r) { var x = parseCidr(r); if (x) taken.push(x); });
	});
	(routerSubnets || []).forEach(function(s) { var x = parseCidr(s.cidr || s); if (x) taken.push(x); });
	var k = 1;
	for (var n = 1; n <= 254; n++) {
		var base = parseIpv4('10.48.' + n + '.0');
		if (taken.every(function(t) { return !overlaps(base, 24, t[0], Math.min(t[1], 32)); })) { k = n; break; }
	}
	var id = nextUsbLinkId(c);
	return readLink({
		id: id, name: name || id, serial: normalizeSerial(serial) || serial, mode: mode === MODE_ROUTER ? MODE_ROUTER : MODE_RC32,
		enabled: true, gateway: '10.48.' + k + '.1', prefix: 24, peerIp: '10.48.' + k + '.2', dns1: '1.1.1.1', dns2: '8.8.8.8',
		internet: true, tailscale: false, canReach: [], remoteSubnets: (remotes || []).slice(), internetSource: false, otherAppsMayReach: false
	});
}

/* A network behind a board: private, /16-/30, written as its network address (Validation.kt). */
function remoteSubnetProblem(s) {
	var x = parseCidr(s);
	if (!x) return _("'%s' is not a subnet (like 192.168.150.0/24)").format(s);
	if (x[1] < 16 || x[1] > 30) return _('%s: prefix must be between /16 and /30').format(s);
	if (!isPrivate(x[0])) return _('%s must be private (10.x, 172.16-31.x, 192.168.x)').format(s);
	if (networkOf(x[0], x[1]) !== x[0]) return _('%s: use its network address (%s/%d)').format(s, formatIpv4(networkOf(x[0], x[1])), x[1]);
	return null;
}

/* Field problems of one link (segapd checks the whole config again). */
function linkProblems(l) {
	var errors = [];
	if (l.name.trim() === '') errors.push(_('Name is empty'));
	if (!SERIAL_RE.test(l.serial)) errors.push(_("'%s' is not a board serial number (12 hex digits)").format(l.serial));
	l.remoteSubnets.forEach(function(r) { var p = remoteSubnetProblem(r); if (p) errors.push(p); });
	if (l.mode === MODE_ROUTER) {
		errors = errors.concat(gatewayProblems(l.gateway, l.prefix));
		var gw = parseIpv4(l.gateway), peer = parseIpv4(l.peerIp);
		if (peer === null) errors.push(_('Board address is not a valid IPv4 address'));
		else if (gw !== null && isInt(l.prefix)) {
			if (!inSubnet(peer, gw, l.prefix)) errors.push(_('Board address must be inside %s').format(networkCidr(l.gateway, l.prefix)));
			else if (peer === gw) errors.push(_("Board address can't be the router's address"));
		}
		if (l.dns1.trim() !== '' && parseIpv4(l.dns1) === null) errors.push(_('DNS 1 is not a valid IPv4 address'));
		if (l.dns2.trim() !== '' && parseIpv4(l.dns2) === null) errors.push(_('DNS 2 is not a valid IPv4 address'));
	}
	return errors;
}

function modeLabel(mode) {
	return mode === MODE_ROUTER ? _('Router is the router') : _('Board is the router');
}

/* The link's state line, in the app's words (UsbText.usbLinkLine): { text, problem, action, busy, ok }. */
function linkLine(l, st) {
	if (!st) return { text: _('Not set up'), problem: false };
	if (st.op) return { text: st.op, problem: false, busy: true };
	if (!l.enabled) return { text: _('Switched off'), problem: false };
	var at = [ st.iface, st.ip ? st.ip + '/' + st.prefix : null ].filter(function(x) { return x; }).join(' · ');
	switch (st.state) {
	case 'stopped': return { text: _('SegAP is stopped'), problem: false };
	case 'absent': return { text: _('Not plugged in (or its USB networking is off)'), problem: false };
	case 'starting': return { text: l.mode === MODE_ROUTER ? _('Setting up…') : _('Getting an address…'), problem: false };
	case 'noaddr':
		if (st.reason === 'no_lease_wrong_mode')
			return { text: _("No address from the board - it isn't running its USB LAN"), problem: true, action: 'lan' };
		if (st.reason === 'no_lease') return { text: _('Lost its address from the board - asking again…'), problem: false };
		return { text: _('Getting an address…'), problem: false };
	case 'up':
		if (st.reason === 'no_peer_yet') return { text: at + ' · ' + _('waiting for the board…'), problem: false };
		if (st.reason === 'no_peer_wrong_mode')
			return { text: _("The board doesn't answer - it isn't in uplink mode, or it has another address"), problem: true, action: 'setup' };
		var parts = [ at, st.peer ? _('board at %s').format(st.peer) : null ];
		if (st.inet === false) parts.push(_('no internet'));
		if (st.reason === 'remote_conflict') parts.push(_("a network behind the board clashes with the router's - not routed"));
		return { text: parts.filter(function(x) { return x; }).join(' · '), problem: st.reason === 'remote_conflict', ok: true };
	case 'error':
		if (st.reason === 'subnet_conflict')
			return l.mode === MODE_ROUTER
				? { text: _('Its subnet clashes with one the router already uses - pick another one (Edit)'), problem: true }
				: { text: _("The board's subnet clashes with one the router already uses"), problem: true, action: 'move' };
		if (st.reason === 'no_dhcp_client') return { text: _('The router has no DHCP client (udhcpc)'), problem: true };
		return { text: _("SegAP can't set up this link - check its settings (Edit)"), problem: true };
	}
	return { text: st.state || '-', problem: false };
}

/* "rc32-0f1e · fw 1.8.1 · HaLow sta "HaLowRouter" · -61 dBm". */
function boardSummaryText(s) {
	if (!L.isObject(s)) return '';
	var parts = [];
	if (s.hostname) parts.push(s.hostname);
	if (s.fw) parts.push('fw ' + s.fw);
	if (s.halowMode) parts.push('HaLow ' + s.halowMode + (s.halowSsid ? ' "' + s.halowSsid + '"' : ''));
	if (typeof(s.halowRssi) == 'number') parts.push(_('%d dBm').format(s.halowRssi));
	if (s.paused) parts.push(_('flashing / safe mode'));
	return parts.join(' · ');
}

function isUsbStatus(st) {
	return L.isObject(st) && Array.isArray(st.links) && Array.isArray(st.boards);
}

/* ------------------------------------------------------------------ formatting */

function bandLabel(b) {
	return b === '2g' ? _('2.4 GHz') : b === '5g' ? _('5 GHz') : (b || '-');
}

/* PHY rate in kbit/s. */
function rateText(kbps) {
	if (!isInt(kbps) || kbps <= 0) return '-';
	return kbps >= 1000 ? '%.1f Mbit/s'.format(kbps / 1000) : '%d kbit/s'.format(kbps);
}

function bytesText(b) {
	return isInt(b) ? '%1024.2mB'.format(b) : '-';
}

function durationText(s) {
	return isInt(s) && s >= 0 ? '%t'.format(s) : '-';
}

function errText(e) {
	if (e == null) return _('unknown error');
	if (typeof(e) == 'string') return e;
	return e.message || String(e);
}

/* A problem from segapd ({path, message}) or a plain string. */
function problemText(p) {
	if (L.isObject(p))
		return (p.path ? p.path + ': ' : '') + (p.message || '');
	return String(p);
}

/* ------------------------------------------------------------------ UI pieces */

function row(title, field, desc) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, title),
		E('div', { 'class': 'cbi-value-field' }, [
			field,
			desc ? E('div', { 'class': 'cbi-value-description' }, desc) : ''
		])
	]);
}

function problemList(title, problems, cls) {
	if (!problems || !problems.length)
		return E([]);
	return E('div', { 'class': 'alert-message ' + (cls || 'error') }, [
		title ? E('strong', {}, title) : '',
		E('ul', {}, problems.map(function(p) { return E('li', {}, problemText(p)); }))
	]);
}

function badge(text, color) {
	return E('span', {
		'class': 'label',
		'style': 'display:inline-block;margin:1px 2px;padding:0 6px;border-radius:3px;color:#fff;background:' + (color || '#777')
	}, text);
}

function sleep(ms) {
	return new Promise(function(resolve) { window.setTimeout(resolve, ms); });
}

function storageGet(key) {
	try { return JSON.parse(window.sessionStorage.getItem(key)); }
	catch (e) { return null; }
}

function storageSet(key, value) {
	try {
		if (value == null) window.sessionStorage.removeItem(key);
		else window.sessionStorage.setItem(key, JSON.stringify(value));
	}
	catch (e) { /* private mode: the draft simply doesn't survive a page change */ }
}

/* ------------------------------------------------------------------ Tailscale (P3) */

/* The device name of a network's node: "segap-" + its name as a DNS label, else its id (Group.tailscaleHostname). */
function tsHostname(name, id) {
	var slug = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
	slug = slug.substring(0, 50).replace(/-+$/, '');
	return 'segap-' + (slug || id);
}

/* A network has its own node when it uses an exit node (with internet on) or shares its subnet. */
function hasTsNode(g) {
	return (String(g.exitNodeIp || '').trim() !== '' && g.internet) || !!g.shareSubnet;
}

var TS_STATES = {
	Running: [ 'signed in', '#4a4' ],
	NeedsLogin: [ 'needs sign-in', '#c80' ],
	NeedsMachineAuth: [ 'waiting for approval', '#c80' ],
	Starting: [ 'starting', '#48a' ],
	NoState: [ 'starting', '#48a' ],
	starting: [ 'starting', '#48a' ],
	Stopped: [ 'stopped', '#a44' ],
	stopped: [ 'SegAP stopped', '#777' ],
	down: [ 'not running', '#a44' ],
	refused: [ 'not enough memory', '#a44' ],
	error: [ 'error', '#c00' ],
	notInstalled: [ 'Tailscale not installed', '#a44' ],
	signingOut: [ 'signing out', '#777' ],
	installing: [ 'installing Tailscale', '#48a' ],
	removing: [ 'being removed', '#777' ]
};

function tsBadge(state) {
	var s = TS_STATES[state] || [ state || 'unknown', '#777' ];
	return badge(_(s[0]), s[1]);
}

function link(href, text) {
	return E('a', { 'href': href, 'target': '_blank', 'rel': 'noopener noreferrer', 'class': 'cbi-button cbi-button-action', 'style': 'text-decoration:none' }, text);
}

/* Runs a Tailscale call and reports its error; resolves to true on success. */
function tsRun(call, args, failTitle) {
	return call.apply(null, args).then(function(r) {
		if (!L.isObject(r) || r.error || r.ok === false) {
			ui.addNotification(failTitle, E('p', {}, (r && r.error) || _('no answer from segapd')), 'danger');
			return false;
		}
		return true;
	}, function(err) {
		ui.addNotification(failTitle, E('p', {}, errText(err)), 'danger');
		return false;
	});
}

/*
 * A network's node as the status shows it (status.groups[].ts), with what can be done: the login link and its QR
 * code, a new link, an auth key, the admin console while waiting for approval, the exit node in use or not, the
 * shared subnet's approval, restart and sign-out. opts: { id, readonly, refresh(), onSignOut() }: refresh after an
 * action, onSignOut once the node was signed out.
 */
function tsNodeView(ns, opts) {
	opts = opts || {};
	var id = opts.id, ro = opts.readonly, out = [];
	if (!L.isObject(ns))
		return E('em', {}, _('This network\'s Tailscale node starts after "Save & Apply".'));
	var host = ns.hostname || '';
	out.push(E('div', {}, [
		E('strong', {}, host), ' ', tsBadge(ns.state),
		ns.ip ? E('span', {}, [ ' ', E('code', {}, ns.ip) ]) : '',
		ns.version ? E('small', { 'style': 'color:#777' }, ' · tailscaled ' + ns.version + (ns.memMB ? ' · %.1f MB'.format(ns.memMB) : '')) : ''
	]));
	if (ns.error)
		out.push(E('div', { 'style': 'color:#c00' }, ns.error));
	var refresh = function(ok) { if (ok && opts.refresh) opts.refresh(); return ok; };
	if (ns.state === 'NeedsLogin') {
		out.push(E('p', {}, _('Sign in to add this network to your tailnet. It appears as the device "%s"; approving it on Tailscale\'s sign-in page is enough, and the login is kept.').format(host)));
		if (ns.authUrl) {
			var qrBox = E('div', { 'style': 'display:none;margin:6px 0' }, [
				qr.img(ns.authUrl, 220, _('QR code of the Tailscale sign-in link')) || '',
				E('div', { 'class': 'cbi-value-description' }, _('Scan with a device where you can sign in to Tailscale, then approve "%s".').format(host))
			]);
			out.push(E('div', { 'style': 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' }, [
				link(ns.authUrl, _('Sign in')),
				E('button', { 'class': 'cbi-button', 'click': function(ev) {
					ev.preventDefault();
					qrBox.style.display = qrBox.style.display === 'none' ? '' : 'none';
				} }, _('QR code')),
				ro ? '' : E('button', { 'class': 'cbi-button', 'click': ui.createHandlerFn(this, function() {
					return tsRun(callTsLogin, [ id ], _('No new login link')).then(refresh);
				}) }, _('New login link'))
			]), qrBox, E('div', { 'class': 'cbi-value-description', 'style': 'word-break:break-all' }, ns.authUrl));
		}
		else
			out.push(E('em', {}, _('Getting a sign-in link…')));
		if (!ro) {
			var key = new ui.Textfield('', { password: true, placeholder: 'tskey-auth-…' });
			out.push(E('div', { 'style': 'display:flex;gap:6px;align-items:center;margin-top:6px' }, [
				E('span', {}, _('Or an auth key:')), key.render(),
				E('button', { 'class': 'cbi-button cbi-button-apply', 'click': ui.createHandlerFn(this, function() {
					var v = String(key.getValue() || '').trim();
					if (!/^tskey-[A-Za-z0-9_-]{8,200}$/.test(v)) {
						ui.addNotification(null, E('p', {}, _('That is not a Tailscale auth key (tskey-…).')), 'warning');
						return;
					}
					key.setValue('');
					return tsRun(callTsAuthKey, [ id, v ], _('Signing in with the auth key failed')).then(refresh);
				}) }, _('Sign in with the key'))
			]));
		}
	}
	else if (ns.state === 'NeedsMachineAuth') {
		out.push(E('p', {}, _('Waiting for approval: your tailnet requires new devices to be approved. Approve "%s" in the Tailscale admin console (Machines).').format(host)),
			link(TS_ADMIN, _('Open admin console')));
	}
	if (L.isObject(ns.exit)) {
		var en = (ns.exit.name ? ns.exit.name + ' ' : '') + '(' + ns.exit.ip + ')';
		out.push(E('div', {}, [ _('Exit node %s: ').format(en),
			ns.exit.active ? badge(_('in use'), '#4a4')
				: E('span', {}, [ badge(_('not in use'), '#a44'), ' ', ns.exit.online ? _('(online, but not usable now)') : _('(offline or not offered)'),
					': ', _('devices use the router\'s normal internet meanwhile') ]) ]));
	}
	if (L.isObject(ns.subnet)) {
		out.push(ns.subnet.approved
			? E('div', {}, [ _('Shared subnet %s: ').format(ns.subnet.cidr), badge(_('approved'), '#4a4'), ' ', _('your tailnet can reach this network') ])
			: E('div', {}, [ _('Shared subnet %s: ').format(ns.subnet.cidr), badge(_('not approved yet'), '#c80'), ' ',
				_('approve it once in the Tailscale admin console: Machines → %s → Edit route settings (or with autoApprovers).').format(host), ' ',
				ns.state === 'Running' ? link(TS_ADMIN, _('Open admin console')) : '' ]));
	}
	if (!ro && ns.state && ns.state !== 'stopped' && ns.state !== 'signingOut' && ns.state !== 'notInstalled') {
		/* Confirmed inline: the network editor is itself a modal, and LuCI shows one modal at a time. */
		var confirmBox = E('div', { 'class': 'alert-message warning', 'style': 'display:none' }, [
			E('p', {}, _('Sign %s out? This network\'s Tailscale node leaves your tailnet and its login is deleted. You can sign in again later.').format(host) +
				(opts.onSignOut ? ' ' + _('Its exit node and sharing are turned off here.') : '')),
			E('button', { 'class': 'cbi-button', 'click': function(ev) { ev.preventDefault(); confirmBox.style.display = 'none'; } }, _('Cancel')), ' ',
			E('button', { 'class': 'cbi-button cbi-button-negative', 'click': ui.createHandlerFn(this, function() {
				return tsRun(callTsLogout, [ id ], _('Signing out failed')).then(function(ok) {
					confirmBox.style.display = 'none';
					if (ok && opts.onSignOut) opts.onSignOut();
					return refresh(ok);
				});
			}) }, _('Sign out'))
		]);
		out.push(E('div', { 'style': 'display:flex;gap:6px;margin-top:6px' }, [
			E('button', { 'class': 'cbi-button', 'click': ui.createHandlerFn(this, function() {
				return tsRun(callTsRestart, [ id ], _('Restarting the node failed')).then(refresh);
			}) }, _('Restart node')),
			E('button', { 'class': 'cbi-button cbi-button-negative', 'click': function(ev) {
				ev.preventDefault();
				confirmBox.style.display = '';
			} }, _('Sign this network out of Tailscale'))
		]), confirmBox);
	}
	return E('div', { 'class': 'segap-ts-node' }, out);
}

/* The Tailscale binary, SegAP storage, an install, the router's own Tailscale and the memory (status.tailscale). */
function tsInfoView(info, opts) {
	opts = opts || {};
	if (!L.isObject(info))
		return E('em', {}, _('No information'));
	var rows = [], b = info.binary, st = info.storage, inst = info.install;
	rows.push(row(_('Tailscale for the networks'), b
		? E('span', {}, [ E('strong', {}, b.version || '?'), ' ', b.source === 'storage' ? _('on the SegAP storage') : _('the router\'s own'),
			' · ', E('code', {}, b.daemon || ''), b.detected && !b.set ? E('span', {}, [ ' · ', _('no "tailscale set": changes go through "tailscale up --reset"') ]) : '' ])
		: E('span', { 'style': 'color:#a44' }, _('not installed')),
		_('SegAP installs Tailscale %s (the official static build, checked against its SHA-256) on an SD card or USB drive; without one it uses the router\'s own Tailscale.').format(info.pinned)));
	rows.push(row(_('SegAP storage'), L.isObject(st)
		? (st.error ? E('span', { 'style': 'color:#c00' }, st.error)
			: E('span', {}, [ E('code', {}, st.path), ' ', st.fs ? '(' + st.fs + (st.device ? ', ' + st.device : '') + ')' : '',
				typeof(st.freeMB) == 'number' && st.freeMB >= 0 ? ' · ' + _('%d MB free').format(st.freeMB) : '' ]))
		: E('em', {}, _('none: an SD card or USB drive mounted under /mnt with a folder "segap" (ext4 recommended)'))));
	if (L.isObject(inst))
		rows.push(row(_('Install'), inst.state === 'failed' ? E('span', { 'style': 'color:#c00' }, _('Tailscale %s: failed: %s').format(inst.version, inst.error))
			: inst.state === 'done' ? _('Tailscale %s installed').format(inst.version)
			: E('span', {}, [ E('em', { 'class': 'spinning' }, ' '), _('Tailscale %s: %s').format(inst.version, inst.step || ''), inst.percent ? ' (' + inst.percent + ' %)' : '' ])));
	var canInstall = !opts.readonly && L.isObject(st) && !st.error && !(L.isObject(inst) && inst.state === 'running') &&
		!(b && b.source === 'storage' && b.version === info.pinned);
	if (canInstall)
		rows.push(row('', E('button', { 'class': 'cbi-button cbi-button-action', 'click': ui.createHandlerFn(this, function() {
			return tsRun(callTsInstall, [ '' ], _('The install did not start')).then(function(ok) { if (ok && opts.refresh) opts.refresh(); });
		}) }, _('Install Tailscale %s on %s').format(info.pinned, st.path)), _('About 37 MB from pkgs.tailscale.com, 77 MB unpacked.')));
	rows.push(row(_('The router\'s own Tailscale'), info.routerUp ? badge(_('up'), '#4a4') : badge(_('not running'), '#a44'),
		_('Networks with "access to the tailnet" go through it.')));
	/* The guard counts half the free swap (at most 64 MB) on top of MemAvailable: memEffectiveMB. */
	var avail = info.memAvailableMB || 0, onSwap = info.swapCreditMB > 0 && avail - info.nodeMB < info.reserveMB;
	var memText = info.swapFreeMB > 0
		? _('%d MB available, %d MB of swap free (%d MB of it counted: %d MB in all)').format(avail, info.swapFreeMB,
			info.swapCreditMB || 0, info.memEffectiveMB || avail)
		: _('%d MB available').format(avail);
	rows.push(row(_('Memory'), memText,
		!info.canStartNode
			? E('span', { 'style': 'color:#a44' }, _('Not enough for another node: each needs about %d MB and %d MB must remain.').format(info.nodeMB, info.reserveMB))
			: onSwap
				? E('span', { 'style': 'color:#c80' }, _('Another node (about %d MB) can start, counting swap: swap on USB storage is slow.').format(info.nodeMB))
				: _('Another node (about %d MB) can start.').format(info.nodeMB)));
	return E('div', {}, rows);
}

return baseclass.extend({
	CHANNELS_24: CHANNELS_24,
	CHANNELS_5: CHANNELS_5,
	TX_POWERS: TX_POWERS,
	WIDTHS_5: WIDTHS_5,
	MAX_GROUPS: MAX_GROUPS,
	MAX_CLIENTS: MAX_CLIENTS,
	ROLLBACK_S: ROLLBACK_S,

	callStatus: callStatus,
	isStatus: isStatus,
	isLite: isLite,
	callUsbStatus: callUsbStatus,
	callUsbLinkSave: callUsbLinkSave,
	callUsbLinkDelete: callUsbLinkDelete,
	callUsbDirection: callUsbDirection,
	callUsbEnableNetworking: callUsbEnableNetworking,
	callUsbMoveSubnet: callUsbMoveSubnet,
	callBoardGet: callBoardGet,
	callBoardSet: callBoardSet,
	callBoardReboot: callBoardReboot,
	callBoardFw: callBoardFw,
	callBoardLogin: callBoardLogin,
	callBoardPasswordReset: callBoardPasswordReset,
	callWatch: callWatch,
	callTsInfo: callTsInfo,
	callTsInstall: callTsInstall,
	callTsLogin: callTsLogin,
	callTsLogout: callTsLogout,
	callTsAuthKey: callTsAuthKey,
	callTsExitNodes: callTsExitNodes,
	callTsRestart: callTsRestart,
	TS_ADMIN: TS_ADMIN,
	tsHostname: tsHostname,
	hasTsNode: hasTsNode,
	tsBadge: tsBadge,
	tsNodeView: tsNodeView,
	tsInfoView: tsInfoView,
	qr: qr,
	isUsbStatus: isUsbStatus,
	MODE_RC32: MODE_RC32,
	MODE_ROUTER: MODE_ROUTER,
	normalizeSerial: normalizeSerial,
	readLink: readLink,
	suggestUsbLink: suggestUsbLink,
	remoteSubnetProblem: remoteSubnetProblem,
	linkProblems: linkProblems,
	modeLabel: modeLabel,
	linkLine: linkLine,
	boardSummaryText: boardSummaryText,
	stateOf: stateOf,
	callConfigGet: callConfigGet,
	callValidate: callValidate,
	callApply: callApply,
	callConfirm: callConfirm,
	callRollback: callRollback,
	callStart: callStart,
	callStop: callStop,
	callLogs: callLogs,
	callUpgradeReleases: callUpgradeReleases,
	callUpgradeRelease: callUpgradeRelease,
	callUpgradeStatus: callUpgradeStatus,

	parseIpv4: parseIpv4,
	isInt: isInt,
	formatIpv4: formatIpv4,
	parseCidr: parseCidr,
	networkCidr: networkCidr,
	netmaskText: netmaskText,
	inSubnet: inSubnet,
	isPrivate: isPrivate,
	normalizeMac: normalizeMac,
	toInt: toInt,
	clone: clone,
	generatePassword: generatePassword,

	readConfig: readConfig,
	readGroup: readGroup,
	forSave: forSave,
	suggestNewGroup: suggestNewGroup,
	addressBlock: addressBlock,
	withoutGroup: withoutGroup,
	syncDhcpRange: syncDhcpRange,
	groupName: groupName,

	validateSsid: validateSsid,
	validatePassword: validatePassword,
	gatewayProblems: gatewayProblems,
	validateGroup: validateGroup,
	validateConfig: validateConfig,
	groupSaveProblems: groupSaveProblems,
	routerOverlaps: routerOverlaps,
	leaseProblem: leaseProblem,

	bandLabel: bandLabel,
	rateText: rateText,
	bytesText: bytesText,
	durationText: durationText,
	errText: errText,
	problemText: problemText,

	row: row,
	problemList: problemList,
	badge: badge,

	/*
	 * Reads the saved config (and, if asked, the status and the router's own networks). The config the pages
	 * edit is the draft from sessionStorage when it was made from the same saved config, else the saved one.
	 * Resolves to { config, pristine, dirty, error, status, statusError, routerNets, draftDropped }.
	 */
	load: function(opts) {
		opts = opts || {};
		var self = this;
		return Promise.all([
			callConfigGet().catch(function(e) { return { error: errText(e) }; }),
			opts.status ? callStatus().catch(function(e) { return { error: errText(e) }; }) : Promise.resolve(null),
			opts.routerNets ? this.getRouterNets() : Promise.resolve(null)
		]).then(function(r) {
			var cg = L.isObject(r[0]) ? r[0] : { error: _('no answer') };
			var st = r[1];
			var data = {
				error: cg.error || null,
				savedApplied: cg.applied,
				status: isStatus(st) ? st : null,
				statusError: (st && !isStatus(st)) ? (st.error || _('no answer')) : null,
				routerNets: r[2] || { uplinks: [], subnets: [] },
				draftDropped: false
			};
			if (data.error)
				return data;

			self.base = JSON.stringify(L.isObject(cg.config) ? cg.config : {});
			self.pristine = readConfig(JSON.parse(self.base));
			var d = storageGet(DRAFT_KEY);
			if (d && d.base === self.base && L.isObject(d.config)) {
				data.config = readConfig(d.config);
			}
			else {
				if (d) {
					storageSet(DRAFT_KEY, null);
					data.draftDropped = true;
				}
				data.config = readConfig(JSON.parse(self.base));
			}
			data.pristine = self.pristine;
			data.dirty = self.isDirty(data.config);
			return data;
		});
	},

	isDirty: function(config) {
		return this.pristine != null && JSON.stringify(config) !== JSON.stringify(this.pristine);
	},

	saveDraft: function(config) {
		if (this.isDirty(config))
			storageSet(DRAFT_KEY, { base: this.base, config: config });
		else
			storageSet(DRAFT_KEY, null);
	},

	clearDraft: function() {
		storageSet(DRAFT_KEY, null);
	},

	/*
	 * The router's own networks: subnets (to keep SegAP's apart from them) and uplinks (interfaces holding a
	 * default route: wan, wwan, tethering, modems...). Errors give empty lists: these are only hints.
	 */
	getRouterNets: function() {
		return L.resolveDefault(network.getNetworks(), []).then(function(nets) {
			var subnets = [], uplinks = [];
			(nets || []).forEach(function(n) {
				var name = n.getName();
				if (name === 'loopback')
					return;
				L.toArray(n.getIPAddrs()).forEach(function(a) {
					if (parseCidr(a)) subnets.push({ name: name, cidr: a });
				});
				var gw = null;
				try { gw = n.getGatewayAddr(); } catch (e) { gw = null; }
				if (gw)
					uplinks.push({ name: name, up: n.isUp(), device: n.getIfname ? n.getIfname() : null });
			});
			return { subnets: subnets, uplinks: uplinks };
		}).catch(function() { return { subnets: [], uplinks: [] }; });
	},

	/* Uplink names to offer: from segapd's status, the router's default-route interfaces, and those in use. */
	uplinkChoices: function(status, routerNets, config) {
		var names = [];
		function add(n) { if (typeof(n) == 'string' && n !== '' && names.indexOf(n) < 0 && !uplinkProblem(n) && n !== 'auto') names.push(n); }
		if (status && Array.isArray(status.uplinks))
			status.uplinks.forEach(function(u) { add(L.isObject(u) ? u.name : u); });
		((routerNets && routerNets.uplinks) || []).forEach(function(u) { add(u.name); });
		if (config) config.groups.forEach(function(g) { add(g.uplink); });
		return names;
	},

	/* ---------------------------------------------------------------- notices */

	flash: function(cls, title, lines) {
		storageSet(FLASH_KEY, { cls: cls, title: title, lines: lines || [] });
	},

	/* A message left by the previous page (after Save & Apply reloads it). */
	showFlash: function() {
		var f = storageGet(FLASH_KEY);
		storageSet(FLASH_KEY, null);
		if (!f)
			return;
		ui.addNotification(f.title || null, (f.lines || []).map(function(l) { return E('p', {}, l); }), f.cls || 'info');
	},

	/*
	 * Notices on top of every page: errors, a dropped draft, an apply waiting for confirmation and (unless
	 * opts.dirty is false) unsaved changes.
	 */
	renderNotices: function(data, opts) {
		var nodes = [];
		opts = opts || {};
		if (data.error)
			nodes.push(E('div', { 'class': 'alert-message error' }, [
				E('strong', {}, _('Could not read the SegAP settings')), E('p', {}, data.error),
				E('p', {}, _('Is the segap package installed, and is segapd working? See Services → SegAP → Logs.'))
			]));
		if (data.draftDropped)
			nodes.push(E('div', { 'class': 'alert-message warning' },
				_('The settings on the router changed since you started editing (another session or the management server), so your unsaved changes were dropped.')));
		if (data.status && data.status.pendingApply)
			nodes.push(this.renderPending(data.status));
		if (data.dirty && opts.dirty !== false)
			nodes.push(E('div', { 'class': 'alert-message notice' }, [
				_('You have unsaved SegAP changes. They are kept while you move between the SegAP pages; use "Save & Apply" to send them to the router, or "Reset" to drop them.')
			]));
		return E('div', { 'class': 'segap-notices' }, nodes);
	},

	/* An apply waiting for confirmation: keep it (this browser has its token) or roll back now. */
	renderPending: function(status) {
		var self = this, p = storageGet(PENDING_KEY);
		var buttons = [];
		if (p && p.token && p.deadline > Date.now())
			buttons.push(E('button', {
				'class': 'cbi-button cbi-button-positive',
				'click': ui.createHandlerFn(this, function() {
					return callConfirm(p.token).then(function(r) {
						storageSet(PENDING_KEY, null);
						if (!r || !r.ok) throw new Error((r && r.error) || _('the router did not accept the confirmation'));
						self.flash('info', _('Settings kept'), []);
						window.location.reload();
					}).catch(function(e) { ui.addNotification(null, E('p', {}, _('Could not confirm: %s').format(errText(e))), 'danger'); });
				})
			}, _('Keep the new settings')));
		buttons.push(E('button', {
			'class': 'cbi-button cbi-button-negative',
			'click': ui.createHandlerFn(this, function() {
				return callRollback().then(function(r) {
					storageSet(PENDING_KEY, null);
					if (r && r.error) throw new Error(r.error);
					self.flash('info', _('Rolled back to the previous settings'), []);
					window.location.reload();
				}).catch(function(e) { ui.addNotification(null, E('p', {}, _('Could not roll back: %s').format(errText(e))), 'danger'); });
			})
		}, _('Roll back now')));
		return E('div', { 'class': 'alert-message warning' }, [
			E('strong', {}, _('New settings are applied but not confirmed yet.')),
			E('p', {}, _('Unless they are confirmed, the router restores the previous settings by itself within %d seconds of applying.').format(ROLLBACK_S)),
			E('div', {}, buttons)
		]);
	},

	/* The page's Save & Apply / Reset bar. `getConfig` returns the edited config; `onReset` re-renders. */
	renderActions: function(view, getConfig, onReset) {
		var self = this, readonly = !L.hasViewPermission();
		return E('div', { 'class': 'cbi-page-actions' }, [
			E('button', {
				'class': 'cbi-button cbi-button-apply',
				'disabled': readonly ? '' : null,
				'click': ui.createHandlerFn(view, function() { return self.saveApply(getConfig()); })
			}, _('Save & Apply')),
			' ',
			E('button', {
				'class': 'cbi-button cbi-button-reset',
				'disabled': readonly ? '' : null,
				'click': ui.createHandlerFn(view, function() {
					self.clearDraft();
					return onReset();
				})
			}, _('Reset'))
		]);
	},

	/* ---------------------------------------------------------------- apply with rollback */

	/*
	 * Save & Apply: segapd checks the config, applies it and arms the rollback; this page then reloads the
	 * status (the router is still reachable) and confirms. Without the confirmation the router restores the
	 * previous settings by itself, ROLLBACK_S seconds after applying.
	 */
	saveApply: function(config) {
		var self = this, body = E('p', { 'class': 'spinning' }, _('Checking the settings…'));
		var cfg = forSave(config);
		ui.showModal(_('Save & Apply'), [ body ]);

		function say(text) { dom.content(body, text); }

		function fail(title, lines, cls) {
			dom.content(body, '');
			body.classList.remove('spinning');
			ui.showModal(_('Save & Apply'), [
				problemList(title, lines, cls || 'error'),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Close'))
				])
			]);
		}

		return callValidate(cfg).then(function(v) {
			if (!L.isObject(v) || v.error)
				return fail(_('Could not check the settings'), [ (v && v.error) || _('no answer from segapd') ]);
			if (!v.ok)
				return fail(_('The router found problems in these settings'), v.problems || []);

			say(_('Applying… the router keeps the new settings only after this page confirms them.'));
			return callApply(cfg, ROLLBACK_S).then(function(a) {
				if (!L.isObject(a) || a.error)
					return fail(_('The settings were not applied'), [ (a && a.error) || _('no answer from segapd') ]);
				if (!a.ok)
					return fail(_('The settings were not applied'), a.problems && a.problems.length ? a.problems : [ _('segapd refused them') ]);

				var deadline = Date.now() + ROLLBACK_S * 1000;
				storageSet(PENDING_KEY, { token: a.token, deadline: deadline });
				say(_('Applied. Checking that the router is still reachable…'));
				return self.confirmWhenReachable(a.token, deadline).then(function() {
					storageSet(PENDING_KEY, null);
					self.clearDraft();
					self.flash('info', _('SegAP settings applied'), (a.warnings || []).map(problemText));
					ui.hideModal();
					window.location.reload();
				}, function(err) {
					var lines = [ errText(err) ];
					lines.push(_('The router restores the previous settings by itself within %d seconds of applying, unless they are confirmed. Reload this page to see the current state.').format(ROLLBACK_S));
					return fail(_('The new settings could not be confirmed'), lines, 'warning');
				});
			}, function(err) {
				return fail(_('Lost contact with the router while applying'), [
					errText(err),
					_('If the router applied the new settings, it restores the previous ones by itself within %d seconds, because this page could not confirm them.').format(ROLLBACK_S)
				], 'warning');
			});
		}).catch(function(err) {
			return fail(_('Could not reach SegAP on the router'), [ errText(err) ]);
		});
	},

	/* Polls the status until the router answers, then confirms. Rejects when it can't before the deadline. */
	confirmWhenReachable: function(token, deadline) {
		function attempt() {
			return callStatus().then(function() {
				return callConfirm(token).then(function(r) {
					if (!r || !r.ok)
						throw new Error(_('The router did not accept the confirmation: %s').format((r && r.error) || _('rollback time is over?')));
				});
			}, function() {
				if (Date.now() + 4000 > deadline)
					throw new Error(_('The router could not be reached to confirm the new settings.'));
				return sleep(2000).then(attempt);
			});
		}
		return sleep(1000).then(attempt);
	}
});
