// qr-check.js <luci-app-segap dir>: the LuCI app's QR encoder (segap/qr.js) against an independent decoder
// (jsQR, installed by check-packages.sh into the node container). Every text must decode back exactly: login links
// of every length up to the largest versions, UTF-8, and the versions with several blocks and version bits.
'use strict';
const fs = require('fs');
const path = require('path');
const jsQR = require('jsqr');

const file = path.join(process.argv[2], 'htdocs', 'luci-static', 'resources', 'segap', 'qr.js');
const src = fs.readFileSync(file, 'utf8');
// luci.js compiles a class file as a function body; 'require' lines are plain strings there.
const qr = new Function('baseclass', 'E', 'window', src)({ extend: (o) => o }, () => null, { btoa: (s) => Buffer.from(s, 'binary').toString('base64') });

let failed = 0;
const texts = [
	'https://login.tailscale.com/a/1a2b3c4d5e6f7',
	'https://login.tailscale.com/a/' + 'abcdef0123456789'.repeat(2),
	'HELLO', 'a', 'Café ☕ – SegAP',
	'[Interface]\nPrivateKey = ' + 'A'.repeat(44) + '\nAddress = 10.77.0.2/32\nDNS = 1.1.1.1\n\n[Peer]\nPublicKey = ' + 'B'.repeat(44) +
		'\nEndpoint = vpn.example.com:51820\nAllowedIPs = 0.0.0.0/0\n',
];
for (let n = 1; n <= 1600; n = Math.ceil(n * 1.37) + 1) texts.push('x'.repeat(n));
const versions = new Set();
for (const t of texts) {
	const m = qr.matrix(t);
	if (!m) {
		failed++;
		console.log('  FAIL  no matrix for ' + t.length + ' chars');
		continue;
	}
	const ver = (m.length - 17) / 4;
	versions.add(ver);
	const scale = 4, q = 4, n = (m.length + 2 * q) * scale;
	const px = new Uint8ClampedArray(n * n * 4).fill(255);
	for (let y = 0; y < m.length; y++)
		for (let x = 0; x < m.length; x++)
			if (m[y][x])
				for (let dy = 0; dy < scale; dy++)
					for (let dx = 0; dx < scale; dx++) {
						const i = (((y + q) * scale + dy) * n + (x + q) * scale + dx) * 4;
						px[i] = px[i + 1] = px[i + 2] = 0;
					}
	const got = jsQR(px, n, n, { inversionAttempts: 'dontInvert' });
	if (!got || got.data !== t || got.version !== ver) {
		failed++;
		console.log('  FAIL  ' + JSON.stringify(t.slice(0, 40)) + ' (' + t.length + ' chars, version ' + ver + '): decoded ' +
			JSON.stringify(got && got.data.slice(0, 40)) + ' version ' + (got && got.version));
	}
}
const svg = qr.svg(texts[0], 4);
if (!/^<svg [^>]*viewBox="0 0 41 41"/.test(svg)) {
	failed++;
	console.log('  FAIL  svg: ' + svg.slice(0, 80));
}
if (qr.matrix('x'.repeat(2400)) !== null) {
	failed++;
	console.log('  FAIL  a text too long for version 40 gave a matrix');
}
if (failed) {
	console.log('qr check: ' + failed + ' FAILED');
	process.exit(1);
}
console.log('  PASS  qr.js: ' + texts.length + ' texts decode back exactly with jsQR (versions ' + [...versions].sort((a, b) => a - b).join(', ') + ')');
