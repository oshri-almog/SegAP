'use strict';

/*
 * rpcd plugin: the ubus object "segap" for LuCI (rpcd-mod-ucode).
 *
 * Each method runs `/usr/sbin/segapd ctl <method>` with its arguments as JSON on stdin and returns segapd's
 * JSON answer. ubus method names can't contain '-', so config_get runs `ctl config-get`. Any failure (segapd
 * missing, a non-JSON answer, a time-out) is returned as { error: "..." }, like segapd's own errors.
 *
 * The call blocks rpcd while segapd works, so every method has a time limit: 10 s, and 45 s for apply, rollback,
 * start and stop (they reload the firewall and radios, and may start segapd first; the LuCI pages wait 60 s).
 */

import { access, mkdir, readfile, writefile, unlink, chmod } from 'fs';

const SEGAPD = '/usr/sbin/segapd';
const RUNDIR = '/var/run/segap-rpc';

/* ubus method: segapd ctl method, argument types (by example, as rpcd-mod-ucode wants them), time limit in ms. */
const METHODS = {
	status:     { ctl: 'status',     args: null,                         timeout: 10000 },
	config_get: { ctl: 'config-get', args: null,                         timeout: 10000 },
	validate:   { ctl: 'validate',   args: { config: {} },               timeout: 10000 },
	apply:      { ctl: 'apply',      args: { config: {}, rollbackS: 0 }, timeout: 45000 },
	confirm:    { ctl: 'confirm',    args: { token: '' },                timeout: 10000 },
	rollback:   { ctl: 'rollback',   args: null,                         timeout: 45000 },
	start:      { ctl: 'start',      args: null,                         timeout: 45000 },
	stop:       { ctl: 'stop',       args: null,                         timeout: 45000 },
	logs:       { ctl: 'logs',       args: { lines: 0 },                 timeout: 10000 }
};

function clip(s, n) {
	s = trim(s ?? '');
	return length(s) > n ? substr(s, 0, n) + '…' : s;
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

	let stdin = '/dev/null';
	if (m.args != null) {
		/* Only the declared arguments: calls through LuCI also carry the caller's ubus_rpc_session. */
		const params = {};
		for (let k in m.args)
			if (args?.[k] != null)
				params[k] = args[k];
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
