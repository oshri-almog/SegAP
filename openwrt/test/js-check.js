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

console.log(failed ? `js-check: ${failed} problem(s)` : 'js-check: all files OK');
process.exit(failed ? 1 : 0);
