// luci-test.js <base-url> <out-dir> [lite]: drives the SegAP LuCI pages in headless Chromium (check-luci.sh runs it).
// "lite": the stub answers like segap-lite (edition "lite", no Tailscale nodes, ts_* refused): the pages must hide
// the per-network Tailscale node UI, make no ts_* calls and leave no promise rejected.
// The router side is the OpenWrt container with the packages installed and the stub segapd; the stub's call
// log is checked by check-luci.sh afterwards. Saves a screenshot of every page in <out-dir>.
'use strict';
const puppeteer = require('puppeteer-core');
const path = require('path');

const base = (process.argv[2] || 'http://segap-owrt').replace(/\/$/, '');
const out = process.argv[3] || '/out';
const LITE = process.argv[4] === 'lite';
const PASSWORD = 'segap-test';

let failed = 0;
const ok = (m) => console.log('  PASS  ' + m);
const bad = (m, d) => {
	failed++;
	console.log('  FAIL  ' + m);
	if (d) console.log(String(d).split('\n').map((l) => '        | ' + l).join('\n'));
};

async function main() {
	const browser = await puppeteer.launch({
		executablePath: process.env.CHROMIUM || '/usr/bin/chromium-browser',
		args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,1000'],
		defaultViewport: { width: 1280, height: 1000 },
	});
	const page = await browser.newPage();
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => {
		if (m.type() === 'error') errors.push('console: ' + m.text());
	});
	page.on('dialog', (d) => d.dismiss());
	// A promise nobody handled counts as an error.
	await page.evaluateOnNewDocument(() => window.addEventListener('unhandledrejection', (e) =>
		console.error('unhandled rejection: ' + ((e.reason && (e.reason.message || e.reason)) || '?'))));
	page.on('response', (r) => {
		if (r.status() >= 400) errors.push('HTTP ' + r.status() + ' ' + r.request().method() + ' ' + r.url());
	});

	const shot = (name) => page.screenshot({ path: path.join(out, name + '.png'), fullPage: true });
	const text = () => page.evaluate(() => document.body.innerText);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	// Clicks the first visible button whose text is `label` (inside `scope`, default the whole page).
	const click = async (label, scope) => {
		const done = await page.evaluate((label, scope) => {
			const root = scope ? document.querySelector(scope) : document;
			if (!root) return false;
			const b = [...root.querySelectorAll('button')].find((x) => x.innerText.trim() === label && x.offsetParent !== null && !x.disabled);
			if (!b) return false;
			b.click();
			return true;
		}, label, scope || null);
		if (!done) throw new Error('no button "' + label + '"' + (scope ? ' in ' + scope : ''));
	};
	const modalOpen = () => page.evaluate(() => document.body.classList.contains('modal-overlay-active'));
	const waitView = async (title) => {
		await page.waitForFunction((t) => {
			const h = document.querySelector('#view h2');
			return h && h.innerText.indexOf(t) > -1 && !document.querySelector('#view > .spinning');
		}, { timeout: 20000 }, title);
		await sleep(500);
	};
	const visit = async (p, title) => {
		errors.length = 0;
		await page.goto(base + '/cgi-bin/luci/admin/services/segap/' + p, { waitUntil: 'networkidle2' });
		await waitView(title);
	};
	const noErrors = (what) => {
		if (errors.length) bad(what + ': JavaScript errors', errors.join('\n'));
		else ok(what + ': no JavaScript errors');
		errors.length = 0;
	};
	const expectText = async (what, needles) => {
		const t = (await text()).toLowerCase(); // badges are upper-cased by the theme's CSS
		const missing = needles.filter((n) => !t.includes(n.toLowerCase()));
		if (missing.length) bad(what + ': missing ' + missing.map((m) => JSON.stringify(m)).join(', '));
		else ok(what + ': shows ' + needles.join(', '));
	};

	// ---- login
	await page.goto(base + '/cgi-bin/luci/', { waitUntil: 'networkidle2' });
	await page.type('input[name=luci_password]', PASSWORD);
	await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.keyboard.press('Enter')]);
	errors.length = 0; // the login page itself comes with LuCI's 403
	const menu = await text();
	if (/SegAP/.test(menu)) ok('logged in; the menu has SegAP');
	else bad('no SegAP in the menu after login', menu.slice(0, 400));

	if (LITE) {
		const absent = async (what, needles, scope) => {
			const t = (await page.evaluate((s) => (s ? document.querySelector(s) : document.body).innerText, scope || null)).toLowerCase();
			const found = needles.filter((n) => t.includes(n.toLowerCase()));
			if (found.length) bad(what + ': still shows ' + found.map((m) => JSON.stringify(m)).join(', '));
			else ok(what + ': no ' + needles.join(', '));
		};
		await visit('status', 'SegAP: Status');
		await expectText('lite status', ['Edition', 'SegAP lite', 'SegAP lite has no Tailscale node per network',
			"Access to the tailnet through the router's own Tailscale: Home", 'Home', 'br-sg-g1',
			'Guest: its devices are not kept apart', 'Install the package tc-tiny']);
		await absent('lite status', ['New login link', 'QR code', 'Network Home', 'Install Tailscale', 'segap-home']);
		await shot('lite-status');
		await sleep(6000);
		noErrors('lite status after a 5 s refresh');
		await visit('networks', 'SegAP: Networks');
		await expectText('lite networks', ['exit node: not in SegAP lite', 'sharing: not in SegAP lite', 'tailnet', 'devices NOT separated']);
		await click('Edit', '#view table tr:nth-child(2)');
		await page.waitForFunction(() => document.body.classList.contains('modal-overlay-active'));
		await sleep(1500);
		await shot('lite-networks-edit');
		await expectText('lite network editor', ['Access to the tailnet', 'Wi-Fi password', 'Uplink']);
		await absent('lite network editor', ['Use a Tailscale exit node', 'Share this network with your tailnet', "This network's node",
			'exit nodes of your tailnet'], '#modal_overlay');
		await page.evaluate(() => {
			const rows = [...document.querySelectorAll('#modal_overlay .cbi-value')];
			const r = rows.find((x) => x.querySelector('.cbi-value-title') && x.querySelector('.cbi-value-title').innerText.trim() === 'Name');
			const input = r.querySelector('input');
			input.value = 'Home lite';
			['keyup', 'change', 'blur'].forEach((e) => input.dispatchEvent(new Event(e, { bubbles: true })));
		});
		await click('Save', '#modal_overlay');
		await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'));
		await click('Save & Apply');
		await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 });
		await waitView('SegAP: Networks');
		await expectText('lite networks after Save & Apply', ['SegAP settings applied', 'Home lite']);
		noErrors('lite networks');
		for (const p of [['wifi', 'SegAP: Wi-Fi'], ['fixedips', 'SegAP: Fixed IPs'], ['usb', 'SegAP: HaLow (USB)'], ['logs', 'SegAP: Logs'],
			['management', 'SegAP: Management']]) {
			await visit(p[0], p[1]);
			await sleep(1500);
			noErrors('lite ' + p[0]);
		}
		await browser.close();
		return;
	}

	// ---- menu: Services -> SegAP -> its five pages
	await page.goto(base + '/cgi-bin/luci/admin/services/segap', { waitUntil: 'networkidle2' });
	await waitView('SegAP: Status');
	ok('Services → SegAP opens the Status page');
	const tabs = await page.evaluate(() => [...document.querySelectorAll('ul.tabs li, .cbi-tabmenu li')].map((li) => li.innerText.trim()));
	if (['Status', 'Networks', 'Wi-Fi', 'Fixed IPs', 'Logs'].every((t) => tabs.includes(t))) ok('tabs: ' + tabs.join(', '));
	else bad('tabs are not Status, Networks, Wi-Fi, Fixed IPs, Logs', tabs.join(', '));

	// ---- Status
	await expectText('status', ['running', 'Home', 'Guest', 'br-sg-g1', 'aa:bb:cc:00:00:02', 'laptop', '433.3 Mbit/s', '-61 dBm',
		'1h 2m 5s', 'radio1', 'shared', "also carries the router's Wi-Fi uplink"]);
	await shot('status');
	noErrors('status');
	await sleep(6000); // one poll round
	noErrors('status after a 5 s refresh');
	await click('Stop');
	await page.waitForFunction(() => document.body.classList.contains('modal-overlay-active'));
	await click('Stop SegAP', '#modal_overlay');
	await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'), { timeout: 30000 });
	ok('Stop asks first, then calls stop');
	noErrors('status stop');

	// ---- Status: Tailscale (P3): the Home network's node needs a sign-in (link and QR code), then an auth key
	await expectText('status: Tailscale', ['Tailscale', 'Network Home', 'segap-home', 'needs sign-in', 'QR code', 'New login link',
		'https://login.tailscale.com/a/stub1234abcd', 'Exit node home-server (100.101.102.103)', 'not in use', 'not approved yet',
		'1.106.6', 'on the SegAP storage', '/mnt/segap', '29400 MB free', 'Not enough for another node',
		'74 MB available, 40 MB of swap free (20 MB of it counted: 94 MB in all)',
		"Access to the tailnet through the router's own Tailscale: Home"]);
	const signIn = await page.evaluate(() => [...document.querySelectorAll('.segap-ts-node a')].some((a) => a.innerText.trim() === 'Sign in' &&
		a.href === 'https://login.tailscale.com/a/stub1234abcd' && a.target === '_blank'));
	if (signIn) ok('"Sign in" opens the node\'s login link in a new tab');
	else bad('no "Sign in" link to the login URL');
	await click('QR code');
	await sleep(300);
	const qrShown = await page.evaluate(() => {
		const i = document.querySelector('.segap-ts-node img');
		return !!i && i.offsetParent !== null && i.naturalWidth > 0 && i.src.startsWith('data:image/svg+xml;base64,');
	});
	if (qrShown) ok('"QR code" shows the login link\'s QR code');
	else bad('no QR code image');
	await shot('status-tailscale');
	await click('New login link');
	await sleep(500);
	await page.evaluate(() => {
		const i = document.querySelector('.segap-ts-node input[type=password]');
		i.value = 'tskey-auth-kStub123456';
		i.dispatchEvent(new Event('input', { bubbles: true }));
		i.dispatchEvent(new Event('change', { bubbles: true }));
	});
	await click('Sign in with the key');
	await page.waitForFunction(() => document.body.innerText.toLowerCase().includes('your tailnet can reach this network'), { timeout: 20000 });
	await expectText('status: Tailscale signed in', ['signed in', 'in use', 'approved', 'Restart node', 'Sign this network out of Tailscale']);
	await shot('status-tailscale-signed-in');
	noErrors('status tailscale');

	// ---- Networks: edit Home, add a network, Save & Apply
	await visit('networks', 'SegAP: Networks');
	await expectText('networks', ['Home', 'Guest', '10.211.1.0/24', '10.211.2.100 – 10.211.2.200', 'wan (strict)', '→ Guest']);
	await shot('networks');
	noErrors('networks');

	await click('Edit', '#view table tr:nth-child(2)');
	await page.waitForFunction(() => document.body.classList.contains('modal-overlay-active'));
	await shot('networks-edit');
	await expectText('network editor', ['Wi-Fi password', 'Gateway (router) IP', 'DHCP from', 'Uplink', 'Guest · 10.211.2.0/24',
		'Access to the tailnet', 'Use a Tailscale exit node', 'Share this network with your tailnet', 'segap-home', "This network's node"]);
	try {
		await page.waitForFunction(() => [...document.querySelectorAll('#modal_overlay select option')].some((o) => o.innerText.includes('home-server (100.101.102.103) · online')),
			{ timeout: 20000 });
		ok('the exit node picker lists the tailnet\'s exit nodes (ts_exit_nodes)');
	} catch (e) {
		bad('no exit nodes in the picker');
	}
	await page.evaluate(() => {
		const h = [...document.querySelectorAll('#modal_overlay h4')].find((x) => x.innerText.trim() === 'Tailscale');
		if (h) h.scrollIntoView();
	});
	await sleep(300);
	await shot('networks-edit-tailscale');
	// a bad gateway is refused with the app's message
	const setField = async (row, value) => {
		await page.evaluate((row, value) => {
			const rows = [...document.querySelectorAll('#modal_overlay .cbi-value')];
			const r = rows.find((x) => x.querySelector('.cbi-value-title') && x.querySelector('.cbi-value-title').innerText.trim() === row);
			const input = r.querySelector('input[type=text], input[type=password], input:not([type])');
			input.value = value;
			input.dispatchEvent(new Event('keyup', { bubbles: true }));
			input.dispatchEvent(new Event('change', { bubbles: true }));
			input.dispatchEvent(new Event('blur', { bubbles: true }));
		}, row, value);
	};
	await setField('Gateway (router) IP', '8.8.8.1');
	await click('Save', '#modal_overlay');
	await sleep(300);
	await expectText('network editor problems', ['Gateway must be a private address']);
	await setField('Gateway (router) IP', '10.211.1.1');
	await setField('Name', 'Home LAN');
	await click('Save', '#modal_overlay');
	await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'));
	await expectText('networks after the edit', ['Home LAN', 'unsaved SegAP changes']);
	noErrors('network edit');

	await click('Add network');
	await page.waitForFunction(() => document.body.classList.contains('modal-overlay-active'));
	await setField('Gateway (router) IP', '10.211.7.1');
	await sleep(300);
	const range = await page.evaluate(() => {
		const rows = [...document.querySelectorAll('#modal_overlay .cbi-value')];
		const v = (t) => rows.find((x) => x.querySelector('.cbi-value-title').innerText.trim() === t).querySelector('input').value;
		return v('DHCP from') + '-' + v('DHCP to');
	});
	if (range === '10.211.7.100-10.211.7.200') ok('changing the gateway moves the DHCP range (' + range + ')');
	else bad('DHCP range after the gateway changed: ' + range);
	await click('Add network', '#modal_overlay');
	await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'));
	await expectText('networks after adding one', ['Network 3', '10.211.7.0/24']);
	noErrors('network add');

	// the draft survives a page change
	await visit('wifi', 'SegAP: Wi-Fi');
	await visit('networks', 'SegAP: Networks');
	await expectText('networks draft after a page change', ['Home LAN', 'Network 3']);

	await click('Save & Apply');
	await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 });
	await waitView('SegAP: Networks');
	await expectText('networks after Save & Apply', ['SegAP settings applied', 'Home LAN', 'Network 3']);
	const dirty = (await text()).includes('unsaved SegAP changes');
	if (dirty) bad('the draft is still there after Save & Apply');
	else ok('the draft is gone after Save & Apply');
	await shot('networks-applied');
	noErrors('networks apply');

	// ---- Wi-Fi
	await visit('wifi', 'SegAP: Wi-Fi');
	const ssid = await page.evaluate(() => document.querySelector('#view .cbi-value input').value);
	if (ssid === 'SegAP-Test') ok('Wi-Fi name field holds SegAP-Test');
	else bad('Wi-Fi name field: ' + ssid);
	await expectText('wifi', ['Both (2.4 and 5 GHz)', "radio1 (5 GHz) also carries the router's Wi-Fi uplink", 'Blocked devices', 'de:ad:be:ef:00:01']);
	await shot('wifi');
	noErrors('wifi');
	await page.evaluate(() => {
		const i = document.querySelector('#view .cbi-value input');
		i.value = 'SegAP-Renamed';
		i.dispatchEvent(new Event('keyup', { bubbles: true }));
		i.dispatchEvent(new Event('change', { bubbles: true }));
	});
	await sleep(300);
	await expectText('wifi after an edit', ['Unsaved changes']);
	await click('Save & Apply');
	await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 });
	await waitView('SegAP: Wi-Fi');
	await expectText('wifi after Save & Apply', ['SegAP settings applied']);
	noErrors('wifi apply');

	// ---- Fixed IPs: add one from a connected device
	await visit('fixedips', 'SegAP: Fixed IPs');
	await expectText('fixed IPs', ['aa:bb:cc:00:00:01', 'printer', '10.211.1.50']);
	await click('Add fixed IP');
	await page.waitForFunction(() => document.body.classList.contains('modal-overlay-active'));
	await page.evaluate(() => {
		const sel = document.querySelector('#modal_overlay select');
		sel.value = 'aa:bb:cc:00:00:02';
		sel.dispatchEvent(new Event('change', { bubbles: true }));
	});
	await sleep(300);
	await shot('fixedips-add');
	await click('Add', '#modal_overlay');
	await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'));
	await expectText('fixed IPs after adding one', ['aa:bb:cc:00:00:02', 'laptop', '10.211.1.137']);
	await shot('fixedips');
	noErrors('fixed IPs');
	await click('Reset');
	await sleep(500);
	const reset = (await text()).includes('aa:bb:cc:00:00:02');
	if (reset) bad('Reset kept the new fixed IP');
	else ok('Reset drops the unsaved fixed IP');

	// ---- Logs
	await visit('logs', 'SegAP: Logs');
	const log = await page.evaluate(() => document.querySelector('#view textarea').value);
	if (log.includes('stub log line 1')) ok('logs show segapd\'s lines');
	else bad('logs: ' + log.slice(0, 200));
	await shot('logs');
	noErrors('logs');

	// ---- Management (P5): enroll (a refused code, then a good one), the connection switch, remove
	await visit('management', 'SegAP: Management');
	await expectText('management', ['not enrolled', 'This router is not enrolled', 'Server address', 'Enrollment code']);
	await shot('management-off');
	await page.type('#segap-mgmt-url', 'segap-mgmt.tail1234.ts.net');
	await page.type('#segap-mgmt-code', 'WRONG-CODE');
	await click('Enroll');
	await page.waitForFunction(() => document.body.innerText.includes("doesn't accept this code"), { timeout: 30000 });
	ok("a refused code shows the server's reason");
	await page.evaluate(() => { document.querySelector('#segap-mgmt-code').value = ''; });
	await page.type('#segap-mgmt-code', 'K7Q2-M9XD-4H');
	await click('Enroll');
	await page.waitForFunction(() => document.body.innerText.includes('Depot router'), { timeout: 30000 });
	await expectText('management: enrolled', ['connected', 'SegAP management', 'https://segap-mgmt.tail1234.ts.net', 'Depot router',
		'dev-0001', 'Keep connected', 'Enroll again', 'Remove the enrollment']);
	await shot('management');
	await page.click('#segap-mgmt-keep');
	await page.waitForFunction(() => document.body.innerText.toLowerCase().includes('switched off'), { timeout: 20000 });
	ok('"Keep connected" off disconnects (the router shows as switched off)');
	await sleep(5500); // a refresh keeps the page as it is
	await click('Remove the enrollment…');
	await click('Remove');
	await page.waitForFunction(() => document.body.innerText.includes('This router is not enrolled'), { timeout: 20000 });
	ok('Remove forgets the server');
	// P5b: through the public address (Tailscale Funnel): the router's Tailscale, started by SegAP.
	await page.type('#segap-mgmt-url', 'segap-mgmt.tail1234.ts.net');
	await page.type('#segap-mgmt-code', 'K7Q2-M9XD-4H');
	await page.type('#segap-mgmt-public', 'https://segap-mgmt.tail1234.ts.net:8443/api/v1/agent/enroll');
	await click('Enroll');
	await page.waitForFunction(() => document.body.innerText.includes('Router Tailscale'), { timeout: 30000 });
	await expectText('management: router Tailscale', ['through its public address', 'Router Tailscale', 'started by SegAP', 'signed in',
		'100.70.1.2', 'gl-ar300m.tail1234.ts.net']);
	await shot('management-router-ts');
	await click('Remove the enrollment…');
	await click('Remove');
	await page.waitForFunction(() => document.body.innerText.includes('This router is not enrolled'), { timeout: 20000 });
	noErrors('management');

	// ---- HaLow (USB): links, boards, the HaLow network; the link editor, direction, Manage board, add, USB networking
	const waitModal = () => page.waitForFunction(() => document.body.classList.contains('modal-overlay-active'), { timeout: 20000 });
	const modalText = (t, ms) => page.waitForFunction((t) => {
		const m = document.querySelector('#modal_overlay');
		return m && document.body.classList.contains('modal-overlay-active') && m.innerText.includes(t);
	}, { timeout: ms || 20000 }, t);
	const reloaded = async (fn, title) => {
		await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }), fn()]);
		await waitView(title);
	};
	await visit('usb', 'SegAP: HaLow (USB)');
	await expectText('usb', ['Field board', 'Car board', 'Board is the router', 'Router is the router', 'internet source',
		'eth1 · 192.168.172.100/24', 'board at 192.168.172.1', "The board doesn't answer - it isn't in uplink mode",
		'rc32-0f1e · fw 1.8.1 · HaLow sta "HaLowRouter" · -61 dBm', '2A84859D0F3A', 'rc32-0f3a', 'networking off', 'Turn on USB networking',
		'Units seen by Field board', 'halow-ap-0060', 'halow sta ✓ · usb lan ✓', '93 %', 'fix, 9 satellites', 'Devices via HaLow', 'camera',
		"GL's USB tethering is off while SegAP runs the HaLow boards"]);
	await shot('usb');
	noErrors('usb');
	await sleep(3500); // one poll round
	noErrors('usb after a 3 s refresh');

	await click('Edit', '#segap-usb-links table tr:nth-child(2)');
	await waitModal();
	await expectText('usb link editor', ['Edit Field board', 'Networks behind the board', 'Internet source', 'Can be reached from',
		'To change it, use "Switch direction"', '192.168.150.0/24']);
	const routerRowsHidden = await page.evaluate(() => {
		const rows = [...document.querySelectorAll('#modal_overlay .cbi-value')];
		const r = rows.find((x) => x.querySelector('.cbi-value-title') && x.querySelector('.cbi-value-title').innerText.trim() === "Board's address");
		return r && r.offsetParent === null;
	});
	if (routerRowsHidden) ok('the editor hides the router-is-the-router fields for a board that is the router');
	else bad('the router-is-the-router fields show for a board that is the router');
	await shot('usb-edit');
	await setField('Name', 'Field board 2');
	await reloaded(() => click('Save', '#modal_overlay'), 'SegAP: HaLow (USB)');
	await expectText('usb link saved', ['USB link Field board 2 saved']);
	noErrors('usb link edit');

	await click('Switch direction', '#segap-usb-links table tr:nth-child(3)');
	await modalText('The board switches to LAN mode');
	await click('Board is the router', '#modal_overlay');
	await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'));
	await click('Set up the board', '#segap-usb-links');
	await sleep(500);
	noErrors('usb direction');

	await click('Manage board', '#segap-usb-links table tr:nth-child(2)');
	await modalText('Firmware');
	await expectText('manage board', ['HaLow', 'Network name (SSID)', '2.4 GHz Wi-Fi of the board', 'Admin password',
		'Installed 1.8.1 · newer release: 1.8.2', 'Install 1.8.2', "SegAP's login for this board"]);
	await shot('usb-manage');
	await setField('Name', 'field-1');
	await reloaded(() => click('Save to the board', '#modal_overlay'), 'SegAP: HaLow (USB)');
	await expectText('board settings saved', ['Saved to the board', 'The board restarts to use the new settings']);
	noErrors('manage board');

	await click('Add link', '#segap-usb-boards');
	await waitModal();
	const added = await page.evaluate(() => {
		const rows = [...document.querySelectorAll('#modal_overlay .cbi-value')];
		const row = (t) => rows.find((x) => x.querySelector('.cbi-value-title') && x.querySelector('.cbi-value-title').innerText.trim() === t);
		return { name: row('Name').querySelector('input').value, serial: row('Board serial').querySelector('input').value,
			remotes: row('Networks behind the board').innerText };
	});
	if (added.name === 'rc32-0f3a' && added.serial === '2A84859D0F3A' && added.remotes.includes('192.168.150.0/24') && added.remotes.includes('192.168.4.0/24'))
		ok('"Add link" fills the name, the serial and the networks behind the board from the board');
	else bad('"Add link" from a board: ' + JSON.stringify(added));
	await shot('usb-add');
	await reloaded(() => click('Add link', '#modal_overlay'), 'SegAP: HaLow (USB)');
	await expectText('usb link added', ['USB link rc32-0f3a saved']);

	await click('Turn on USB networking', '#segap-usb-boards');
	await modalText('A link is added for it');
	await click('Turn on', '#modal_overlay');
	await page.waitForFunction(() => !document.body.classList.contains('modal-overlay-active'));
	await sleep(500);
	noErrors('usb networking');

	await visit('status', 'SegAP: Status');
	await expectText('status: HaLow', ['HaLow boards (USB)', 'Field board', 'Router is the router', 'detected', 'Devices via HaLow', 'camera']);
	noErrors('status with HaLow');

	await visit('networks', 'SegAP: Networks');
	await click('Edit', '#view table tr:nth-child(2)');
	await waitModal();
	const usbUplink = await page.evaluate(() => [...document.querySelectorAll('#modal_overlay select option')].some((o) => o.value === 'usb:u1'));
	if (usbUplink) ok('the network editor offers the HaLow board that is an internet source as uplink');
	else bad('no usb:u1 uplink in the network editor');
	await click('Cancel', '#modal_overlay');

	// ---- Save & Apply when segapd finds problems, and when the confirm is refused
	await visit('wifi', 'SegAP: Wi-Fi');
	const setSsid = (v) => page.evaluate((v) => {
		const i = document.querySelector('#view .cbi-value input');
		i.value = v;
		i.dispatchEvent(new Event('keyup', { bubbles: true }));
		i.dispatchEvent(new Event('change', { bubbles: true }));
	}, v);
	const modalHas = (t, ms) => page.waitForFunction((t) => {
		const m = document.querySelector('#modal_overlay');
		return m && document.body.classList.contains('modal-overlay-active') && m.innerText.includes(t);
	}, { timeout: ms || 20000 }, t);
	await setSsid('SSID-PROBLEM');
	await click('Save & Apply');
	await modalHas('found problems');
	await expectText('segapd problems', ['The router found problems in these settings', 'stub: the Wi-Fi name has a PROBLEM']);
	await shot('apply-problems');
	await click('Close', '#modal_overlay');
	noErrors('apply with problems');

	await setSsid('SSID-REJECT');
	await click('Save & Apply');
	await modalHas('could not be confirmed', 60000);
	await expectText('refused confirm', ['The new settings could not be confirmed', 'unknown token',
		'restores the previous settings by itself within 60 seconds']);
	await shot('apply-unconfirmed');
	await click('Close', '#modal_overlay');
	noErrors('apply with a refused confirm');

	await visit('status', 'SegAP: Status');
	await expectText('pending apply', ['New settings are applied but not confirmed yet', 'Keep the new settings', 'Roll back now']);
	await shot('status-pending');
	await click('Roll back now');
	await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 });
	await waitView('SegAP: Status');
	await expectText('after Roll back now', ['Rolled back to the previous settings']);
	if ((await text()).includes('not confirmed yet')) bad('still pending after Roll back now');
	else ok('the pending apply is gone after Roll back now');
	noErrors('roll back');

	await browser.close();
}

main().then(() => {
	console.log(failed ? `browser checks: ${failed} FAILED` : 'browser checks: all passed');
	process.exit(failed ? 1 : 0);
}, (e) => {
	console.log('  FAIL  ' + (e && e.stack || e));
	console.log('browser checks: aborted');
	process.exit(1);
});
