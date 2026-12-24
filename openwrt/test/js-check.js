// js-check.js <luci-app-segap dir>: syntax checks of the LuCI app's files, run with node (check-packages.sh
// runs it in a node container).
//
// LuCI loads a view or class file as the body of a function (luci.js compileClass: new Function(...)), so a
// top-level "return view.extend(...)" is legal there and "node --check" would reject it. Each file is compiled
// the same way here, with its 'require' lines checked, and the menu and ACL JSON files are parsed.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = process.argv[2];
if (!root) {
	console.error('usage: node js-check.js <luci-app-segap dir>');
	process.exit(2);
}

let failed = 0;
const ok = (msg) => console.log('  PASS  ' + msg);
const bad = (msg, detail) => {
	failed++;
	console.log('  FAIL  ' + msg);
	if (detail) console.log(String(detail).split('\n').map((l) => '        | ' + l).join('\n'));
};

function walk(dir, out) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else out.push(p);
	}
	return out;
}

const files = walk(root, []);
const resources = path.join(root, 'htdocs', 'luci-static', 'resources');
const modules = new Set(['baseclass', 'dom', 'form', 'fs', 'network', 'poll', 'request', 'rpc', 'session', 'uci', 'ui',
	'validation', 'view', 'firewall', 'tools.widgets']);

for (const f of files.filter((x) => x.endsWith('.js'))) {
	const rel = path.relative(root, f);
	const src = fs.readFileSync(f, 'utf8');
	if (src.includes('\r')) bad(rel + ': has CR line endings');
	try {
		// luci.js: new Function(..., '"use strict";\n' + source) - compile it as a function body.
		new vm.Script('(function(L, _, N_, E, cbi_update_table) {\n' + src + '\n})', { filename: rel, lineOffset: -1 });
	} catch (e) {
		bad(rel + ': syntax error', e.stack.split('\n').slice(0, 5).join('\n'));
		continue;
	}
	const head = src.split('\n').slice(0, 20);
	if (head[0].trim() !== "'use strict';") bad(rel + ": first line must be 'use strict';");
	for (const line of head) {
		const m = line.match(/^'require\s+(\S+)(?:\s+as\s+(\S+))?';$/);
		if (!m) continue;
		const dep = m[1];
		const file = path.join(resources, ...dep.split('.')) + '.js';
		if (!modules.has(dep) && !fs.existsSync(file)) bad(rel + ": 'require " + dep + "' names no LuCI module and no file " + path.relative(root, file));
	}
	if (rel.includes(path.join('view', 'segap')) && !/\nreturn view\.extend\(\{/.test(src)) bad(rel + ': a view must end with "return view.extend({...})"');
	if (rel.endsWith(path.join('segap', 'common.js')) && !/\nreturn baseclass\.extend\(\{/.test(src)) bad(rel + ': a class must return baseclass.extend({...})');
	ok(rel + ': compiles as a LuCI module');
}

for (const f of files.filter((x) => x.endsWith('.json'))) {
	const rel = path.relative(root, f);
	try {
		const j = JSON.parse(fs.readFileSync(f, 'utf8'));
		if (rel.includes('menu.d')) {
			for (const [k, v] of Object.entries(j)) {
				if (v.action && v.action.type === 'view') {
					const view = path.join(resources, 'view', ...v.action.path.split('/')) + '.js';
					if (!fs.existsSync(view)) bad(rel + ': ' + k + ' points at a missing view ' + v.action.path);
				}
			}
		}
		if (rel.includes('acl.d')) {
			const acl = j['luci-app-segap'];
			if (!acl || !acl.read || !acl.write) bad(rel + ': no luci-app-segap read/write ACL');
		}
		ok(rel + ': valid JSON');
	} catch (e) {
		bad(rel + ': ' + e.message);
	}
}

// segap/common.js's new-network picker with the address plan's block (server/ADDRESS-PLAN.md), run on the class as
// LuCI loads it, with stubs for the modules it requires: the same rule as segapd's config.NewNetworkSubnet.
(function () {
	const f = path.join(resources, 'segap', 'common.js');
	let segap;
	try {
		const any = new Proxy(function () {}, { get: () => any, apply: () => any });
		const L = { isObject: (v) => v !== null && typeof v === 'object' && !Array.isArray(v), bind: (fn, self) => fn.bind(self) };
		const load = new Function('L', '_', 'N_', 'E', 'cbi_update_table', 'baseclass', 'rpc', 'ui', 'dom', 'network', 'qr', 'window',
			'"use strict";\n' + fs.readFileSync(f, 'utf8'));
		segap = load(L, (s) => s, (n, s) => s, any, any, { extend: (o) => o }, { declare: () => any }, any, any, any, any,
			{ crypto: require('crypto').webcrypto });
	} catch (e) {
		bad('segap/common.js: could not be loaded for the picker check', e.stack);
		return;
	}
	const cfg = (addressing, groups) => segap.readConfig(Object.assign({
		groups: groups || [
			{ id: 'g1', name: 'Home', gateway: '10.192.8.1', prefix: 24 },
			{ id: 'g2', name: 'Kids', gateway: '10.192.10.1', prefix: 24, enabled: false }],
		usbLinks: [{ id: 'u1', gateway: '10.192.9.1', prefix: 24, remoteSubnets: ['10.192.11.0/24'] }]
	}, addressing === undefined ? {} : { addressing: addressing }));
	const plan = { managed: true, block: '10.192.8.0/21', prefix: 24 };
	const cases = [
		['the first free /24 of the block (switched-off networks and links count)', cfg(plan), [], '10.192.12.1 10.192.12.100-10.192.12.200'],
		['the router\'s own subnets count', cfg(plan), [{ cidr: '10.192.12.0/23' }], '10.192.14.1 10.192.14.100-10.192.14.200'],
		['a full block: today\'s defaults', cfg({ managed: true, block: '10.192.8.0/22' }), [], '192.168.10.1 192.168.10.100-192.168.10.200'],
		['no key: today\'s defaults', cfg(undefined, [{ id: 'g1', name: 'Home', gateway: '192.168.10.1', prefix: 24 }]), [], '192.168.20.1 192.168.20.100-192.168.20.200'],
		['not managed: ignored', cfg({ managed: false, block: '10.192.8.0/21' }), [], '192.168.10.1 192.168.10.100-192.168.10.200'],
		['another network size: ignored', cfg({ managed: true, block: '10.192.8.0/21', prefix: 23 }), [], '192.168.10.1 192.168.10.100-192.168.10.200'],
		['a public block: ignored', cfg({ managed: true, block: '100.64.0.0/21' }), [], '192.168.10.1 192.168.10.100-192.168.10.200'],
	];
	for (const [what, c, routerNets, want] of cases) {
		const g = segap.suggestNewGroup(c, 'New', routerNets);
		const got = g.gateway + ' ' + g.dhcpStart + '-' + g.dhcpEnd;
		if (got !== want || g.prefix !== 24 || !/^g\d+$/.test(g.id)) bad('suggestNewGroup: ' + what + ': ' + got + ', want ' + want);
		else ok('suggestNewGroup: ' + what);
	}
	if (segap.readConfig({ addressing: plan }).addressing.block !== plan.block) bad('readConfig drops the addressing key');
	else ok('readConfig keeps the addressing key');
})();

console.log(failed ? `js-check: ${failed} problem(s)` : 'js-check: all files OK');
process.exit(failed ? 1 : 0);
