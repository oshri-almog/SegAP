'use strict';

/*
 * rpcd plugin: the ubus object "segap" for LuCI (rpcd-mod-ucode).
 *
 * Each method asks segapd's local API over HTTP on 127.0.0.1: the whole request, with the arguments and the token
 * segapd wrote at its start (/var/run/segapd/token), goes in a 0600 file piped into BusyBox nc (about 10 ms on a
 * MIPS router; uclient-fetch, the second choice, loads its TLS libraries: 0.3-0.4 s; running segapd, the last one,
 * 0.7 s while UPX unpacks it). When segapd's daemon isn't listening (stopped, crashed), can't be connected to, or
 * refuses the request (a stale token: 4xx, nothing ran), the method runs `/usr/sbin/segapd ctl <method>` with its
 * arguments as JSON on stdin instead. A call that may have run (a time-out, a connection cut after the request
 * went out) is never sent twice. ubus method names can't contain '-', so config_get runs `ctl config-get`. Any
 * failure (segapd missing, a non-JSON answer, a time-out) is returned as { error: "..." }, like segapd's own
 * errors.
 *
 * The call blocks rpcd while segapd works, so every method has a time limit: 10 s; 45 s for apply, rollback,
 * start, stop and the USB link edits (they reload the firewall and radios, and may start segapd first; the LuCI
 * pages wait 60 s); 30 s for the calls to a HaLow board's API (board_*: two logins of up to 8 s each).
 * The console operations on a board (usb_direction, usb_enable_networking, usb_move_subnet,
 * board_password_reset) only start in segapd; usb_status follows them. So do ts_install (the download runs in
 * segapd; ts_info and status follow it) and the Tailscale logins (ts_login, ts_auth_key; status shows the link).
 * mgmt_enroll (the management server, P5) gets 45 s: it talks to the server over HTTPS (its own address, then its
 * public one). mgmt_remove gets 30 s: it waits a few seconds for the router's Tailscale node to sign out (P5b).
 */

import { access, mkdir, readfile, writefile, unlink, chmod } from 'fs';

const SEGAPD = '/usr/sbin/segapd';
const RUNDIR = '/var/run/segap-rpc';
const FETCH = '/bin/uclient-fetch';
const NCS = [ '/usr/bin/nc', '/bin/nc' ];
const APIDIR = '/var/run/segapd';
const APIPORT = 7380;

/* ubus method: segapd ctl method, argument types (by example, as rpcd-mod-ucode wants them), time limit in ms. */
const METHODS = {
	status:     { ctl: 'status',     args: null,                         timeout: 10000 },
	config_get: { ctl: 'config-get', args: null,                         timeout: 10000 },
	validate:   { ctl: 'validate',   args: { config: {} },               timeout: 10000 },
	apply:      { ctl: 'apply',      args: { config: {}, rollbackS: 0 }, timeout: 200000 },
	confirm:    { ctl: 'confirm',    args: { token: '' },                timeout: 10000 },
	rollback:   { ctl: 'rollback',   args: null,                         timeout: 200000 },
	start:      { ctl: 'start',      args: null,                         timeout: 200000 },
	stop:       { ctl: 'stop',       args: null,                         timeout: 200000 },
	logs:       { ctl: 'logs',       args: { lines: 0 },                 timeout: 10000 },

	/* HaLow boards on USB (P2) */
	usb_status:            { ctl: 'usb_status',            args: null,                                 timeout: 10000 },
	usb_link_save:         { ctl: 'usb_link_save',         args: { link: {}, reachFrom: [] },          timeout: 45000 },
	usb_link_delete:       { ctl: 'usb_link_delete',       args: { id: '' },                           timeout: 45000 },
	usb_direction:         { ctl: 'usb_direction',         args: { id: '', mode: '' },                 timeout: 10000 },
	usb_enable_networking: { ctl: 'usb_enable_networking', args: { serial: '', mode: '' },             timeout: 10000 },
	usb_move_subnet:       { ctl: 'usb_move_subnet',       args: { id: '' },                           timeout: 10000 },
	board_get:             { ctl: 'board_get',             args: { id: '', what: '' },                 timeout: 30000 },
	board_set:             { ctl: 'board_set',             args: { id: '', changes: {} },              timeout: 30000 },
	board_reboot:          { ctl: 'board_reboot',          args: { id: '' },                           timeout: 30000 },
	board_fw:              { ctl: 'board_fw',              args: { id: '', action: '', version: '' },  timeout: 30000 },
	board_login:           { ctl: 'board_login',           args: { id: '', serial: '', user: '', pass: '', test: false }, timeout: 30000 },
	board_password_reset:  { ctl: 'board_password_reset',  args: { id: '', serial: '', password: '' }, timeout: 10000 },
	watch:                 { ctl: 'watch',                 args: { on: false, seconds: 0 },            timeout: 10000 },

	/* Tailscale per network (P3). ts_info may run the Tailscale binary once to see what it can do (a few seconds on a
	 * MIPS router); ts_exit_nodes asks the network's node. ts_auth_key's key goes to segapd only (never logged). */
	ts_info:       { ctl: 'ts_info',       args: null,                    timeout: 20000 },
	ts_install:    { ctl: 'ts_install',    args: { version: '' },         timeout: 10000 },
	ts_login:      { ctl: 'ts_login',      args: { id: '' },              timeout: 10000 },
	ts_logout:     { ctl: 'ts_logout',     args: { id: '' },              timeout: 10000 },
	ts_auth_key:   { ctl: 'ts_auth_key',   args: { id: '', key: '' },     timeout: 10000 },
	ts_exit_nodes: { ctl: 'ts_exit_nodes', args: { id: '' },              timeout: 15000 },
	ts_restart:    { ctl: 'ts_restart',    args: { id: '' },              timeout: 10000 },
	ts_gc:         { ctl: 'ts_gc',         args: null,                    timeout: 10000 },

	/* The management server (P5). mgmt_enroll posts to the server over HTTPS (TLS on a MIPS router: seconds); the
	 * token it gets back stays in segapd (/etc/segap/mgmt.json) and is never in an answer. */
	mgmt_status:     { ctl: 'mgmt_status',     args: null,                                   timeout: 10000 },
	mgmt_enroll:     { ctl: 'mgmt_enroll',     args: { serverUrl: '', code: '', link: '', publicUrl: '' }, timeout: 45000 },
	mgmt_connect:    { ctl: 'mgmt_connect',    args: null,                                   timeout: 10000 },
	mgmt_disconnect: { ctl: 'mgmt_disconnect', args: null,                                   timeout: 10000 },
	mgmt_remove:     { ctl: 'mgmt_remove',     args: null,                                   timeout: 30000 },

	/* Upgrades from a release: upgrade_releases asks GitHub (seconds); upgrade_release checks and starts it in
	 * segapd (the fetch and the install go on in the background; upgrade_status follows them). */
	upgrade_releases: { ctl: 'upgrade_releases', args: null,                       timeout: 25000 },
	upgrade_release:  { ctl: 'upgrade_release',  args: { version: '', base: '' }, timeout: 20000 },
	upgrade_status:   { ctl: 'upgrade_status',   args: null,                       timeout: 10000 }
};

function clip(s, n) {
	s = trim(s ?? '');
	return length(s) > n ? substr(s, 0, n) + '…' : s;
}

/* Only the declared arguments: calls through LuCI also carry the caller's ubus_rpc_session. */
function declared(m, args) {
	if (m.args == null)
		return null;
	const params = {};
	for (let k in m.args)
		if (args?.[k] != null)
			params[k] = args[k];
	return params;
}

/* segapd's daemon listens on 127.0.0.1:port (/proc/net/tcp: the address in host byte order, state 0A). */
function listening(port) {
	const tcp = readfile('/proc/net/tcp') ?? '', p = sprintf(':%04X 00000000:0000 0A', port);
	return index(tcp, '0100007F' + p) >= 0 || index(tcp, '7F000001' + p) >= 0;
}

/* The local API's answer ({"result"} or {"error"}) as the method's. */
function envelope(m, out) {
	let env = null;
	try {
		env = json(out);
	}
	catch (e) {
		env = null;
	}
	if (type(env) != 'object')
		return { error: `segapd's local API sent no JSON (${m.ctl})` };
	if (env.error != null)
		return { error: env.error };
	if (type(env.result) != 'object')
		return { error: `segapd's local API sent no result (${m.ctl})` };
	return env.result;
}

/*
 * Through BusyBox nc: the request in a file, nc's output (the daemon closes after its answer, nc exits then)
 * parsed here. ucode's system() bounds it: nc has no time-out of its own.
 */
function viaNc(nc, m, port, body, inFile, outFile, errFile) {
	const req = `POST /ctl/${m.ctl} HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n` +
		`Content-Length: ${length(body)}\r\n\r\n${body}`;
	if (writefile(inFile, req) == null)
		return null;
	chmod(inFile, 0600);
	const rc = system(`${nc} 127.0.0.1 ${port} <${inFile} >${outFile} 2>${errFile}`, m.timeout + 2000);
	const out = readfile(outFile) ?? '', err = readfile(errFile) ?? '';
	unlink(inFile);
	unlink(outFile);
	unlink(errFile);
	if (rc < 0)
		return { error: `segapd did not answer within ${int(m.timeout / 1000)} s (${m.ctl})` };
	if (out == '')
		/* Not connected: nothing went out. Otherwise the request may have run. */
		return index(err, "can't connect") >= 0 ? null : { error: `segapd closed the connection without an answer (${m.ctl})` };
	const status = match(out, /^HTTP\/1\.[01] ([0-9][0-9][0-9])/);
	const code = status ? +status[1] : 0;
	if (code >= 400 && code < 500)
		return null; /* refused (a stale token): nothing ran */
	const i = index(out, '\r\n\r\n');
	if (code != 200 || i < 0)
		return { error: `segapd's local API answered ${code || 'something else than HTTP'} (${m.ctl})` };
	return envelope(m, substr(out, i + 4));
}

/* Through uclient-fetch (when there is no nc). Exit 8 is an HTTP error: refused, nothing ran. */
function viaFetch(m, port, body, inFile, outFile) {
	if (writefile(inFile, body) == null)
		return null;
	chmod(inFile, 0600);
	const secs = int(m.timeout / 1000);
	const rc = system(`${FETCH} -q -T ${secs} -O ${outFile} --post-file=${inFile} http://127.0.0.1:${port}/ctl/${m.ctl} 2>/dev/null`,
		m.timeout + 2000);
	const out = readfile(outFile) ?? '';
	unlink(inFile);
	unlink(outFile);
	if (rc == 8)
		return null;
	if (rc != 0)
		return { error: (rc < 0 || rc == 4)
			? `segapd did not answer within ${secs} s (${m.ctl})`
			: `segapd's local API failed (uclient-fetch exit ${rc})` };
	return envelope(m, out);
}

/*
 * The local API. Returns segapd's answer, or null when the call didn't run there (no daemon, no token, no client,
 * not connected, or refused) and may run through `segapd ctl`.
 */
function fast(m, params, inFile, outFile, errFile) {
	const token = trim(readfile(`${APIDIR}/token`) ?? '');
	let port = +trim(readfile(`${APIDIR}/port`) ?? '');
	if (!port || port < 1 || port > 65535)
		port = APIPORT;
	if (!match(token, /^[0-9a-f]{16,128}$/) || !listening(port))
		return null;
	const body = sprintf('%J', { token: token, params: params });
	for (let nc in NCS)
		if (access(nc, 'x'))
			return viaNc(nc, m, port, body, inFile, outFile, errFile);
	if (access(FETCH, 'x'))
		return viaFetch(m, port, body, inFile, outFile);
	return null;
}

function run(name, args) {
	const m = METHODS[name];

	if (!access(SEGAPD, 'x'))
		return { error: `SegAP is not installed: ${SEGAPD} is missing` };

	/* The arguments may hold Wi-Fi passwords: a root-only directory, and the file goes right after use. */
	mkdir(RUNDIR, 0700);
	chmod(RUNDIR, 0700);
	const inFile = `${RUNDIR}/in.json`, outFile = `${RUNDIR}/out.json`, errFile = `${RUNDIR}/err.txt`;
	unlink(inFile);
	unlink(outFile);
	unlink(errFile);

	const params = declared(m, args);
	const answer = fast(m, params, inFile, outFile, errFile);
	if (answer != null)
		return answer;

	let stdin = '/dev/null';
	if (params != null) {
		if (writefile(inFile, sprintf('%J', params)) == null)
			return { error: `Could not pass the request to segapd (${RUNDIR} is not writable)` };
		chmod(inFile, 0600);
		stdin = inFile;
	}

	const rc = system(`${SEGAPD} ctl ${m.ctl} <${stdin} >${outFile} 2>${errFile}`, m.timeout);
	const out = readfile(outFile) ?? '', err = readfile(errFile) ?? '';
	unlink(inFile);
	unlink(outFile);
	unlink(errFile);

	if (rc < 0)
		return { error: (rc == -9)
			? `segapd did not answer within ${m.timeout / 1000} s (ctl ${m.ctl})`
			: `segapd ctl ${m.ctl} was killed by signal ${-rc}` };

	let reply = null;
	try {
		reply = json(out);
	}
	catch (e) {
		reply = null;
	}

	if (type(reply) != 'object')
		return { error: `segapd ctl ${m.ctl} failed (exit ${rc}): ${clip(err != '' ? err : out, 400) || 'no output'}` };

	if (rc != 0 && reply.error == null)
		reply.error = `segapd ctl ${m.ctl} failed (exit ${rc})` + (trim(err) != '' ? `: ${clip(err, 400)}` : '');

	return reply;
}

const object = {};

for (let name, m in METHODS) {
	const method = name;
	object[method] = {
		call: function(req) {
			return run(method, req.args);
		}
	};
	if (m.args != null)
		object[method].args = m.args;
}

return { segap: object };
