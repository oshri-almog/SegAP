'use strict';
'require baseclass';

/*
 * A small QR code encoder (ISO/IEC 18004) for the Tailscale login links: byte mode (UTF-8), error correction
 * level M, versions 1-40, the mask with the lowest penalty. After Project Nayuki's QR Code generator (MIT
 * licence). LuCI 22.03 has no QR code of its own, and the router has no qrencode.
 *
 *   qr.matrix(text)        -> array of rows of booleans (true = dark), or null if the text is too long
 *   qr.svg(text, scale)    -> an SVG document (a 4-module quiet zone), or null
 *   qr.img(text, px, alt)  -> an <img> with that SVG, or null
 */

/* Error correction level M: codewords per block and number of blocks, by version (index 0 unused). */
var ECC_PER_BLOCK = [ -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28,
	28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28 ];
var NUM_BLOCKS = [ -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26,
	28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49 ];
var FORMAT_M = 0; /* the format bits of level M */

function rawModules(ver) {
	var n = (16 * ver + 128) * ver + 64;
	if (ver >= 2) {
		var a = Math.floor(ver / 7) + 2;
		n -= (25 * a - 10) * a - 55;
		if (ver >= 7)
			n -= 36;
	}
	return n;
}

function dataCodewords(ver) {
	return Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver] * NUM_BLOCKS[ver];
}

function utf8(text) {
	var s = unescape(encodeURIComponent(text)), out = [];
	for (var i = 0; i < s.length; i++)
		out.push(s.charCodeAt(i));
	return out;
}

/* Reed-Solomon over GF(2^8/0x11D). */
function gfMul(x, y) {
	var z = 0;
	for (var i = 7; i >= 0; i--) {
		z = (z << 1) ^ ((z >>> 7) * 0x11D);
		z ^= ((y >>> i) & 1) * x;
	}
	return z & 0xFF;
}

function rsDivisor(degree) {
	var res = [], root = 1, i, j;
	for (i = 0; i < degree - 1; i++)
		res.push(0);
	res.push(1);
	for (i = 0; i < degree; i++) {
		for (j = 0; j < res.length; j++) {
			res[j] = gfMul(res[j], root);
			if (j + 1 < res.length)
				res[j] ^= res[j + 1];
		}
		root = gfMul(root, 0x02);
	}
	return res;
}

function rsRemainder(data, divisor) {
	var res = divisor.map(function() { return 0; });
	data.forEach(function(b) {
		var factor = b ^ res.shift();
		res.push(0);
		divisor.forEach(function(c, i) { res[i] ^= gfMul(c, factor); });
	});
	return res;
}

function encodeData(bytes, ver) {
	var bits = [];
	function put(val, len) {
		for (var i = len - 1; i >= 0; i--)
			bits.push((val >>> i) & 1);
	}
	var capacity = dataCodewords(ver) * 8;
	put(4, 4);
	put(bytes.length, ver <= 9 ? 8 : 16);
	bytes.forEach(function(b) { put(b, 8); });
	put(0, Math.min(4, capacity - bits.length));
	put(0, (8 - bits.length % 8) % 8);
	for (var pad = 0xEC; bits.length < capacity; pad ^= 0xEC ^ 0x11)
		put(pad, 8);
	var words = [];
	for (var i = 0; i < bits.length; i += 8) {
		var w = 0;
		for (var j = 0; j < 8; j++)
			w = (w << 1) | bits[i + j];
		words.push(w);
	}
	return words;
}

function addEcc(data, ver) {
	var numBlocks = NUM_BLOCKS[ver], eccLen = ECC_PER_BLOCK[ver];
	var raw = Math.floor(rawModules(ver) / 8);
	var numShort = numBlocks - raw % numBlocks, shortLen = Math.floor(raw / numBlocks);
	var divisor = rsDivisor(eccLen), blocks = [], k = 0, i, j;
	for (i = 0; i < numBlocks; i++) {
		var dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
		k += dat.length;
		var ecc = rsRemainder(dat, divisor);
		if (i < numShort)
			dat.push(0);
		blocks.push(dat.concat(ecc));
	}
	var out = [];
	for (i = 0; i < blocks[0].length; i++)
		for (j = 0; j < blocks.length; j++)
			if (i != shortLen - eccLen || j >= numShort)
				out.push(blocks[j][i]);
	return out;
}

function Matrix(ver) {
	this.ver = ver;
	this.size = ver * 4 + 17;
	this.m = [];
	this.fn = [];
	for (var y = 0; y < this.size; y++) {
		this.m.push(new Array(this.size).fill(false));
		this.fn.push(new Array(this.size).fill(false));
	}
}

Matrix.prototype.set = function(x, y, dark) {
	this.m[y][x] = dark;
	this.fn[y][x] = true;
};

Matrix.prototype.alignPositions = function() {
	if (this.ver == 1)
		return [];
	var n = Math.floor(this.ver / 7) + 2;
	var step = Math.floor((this.ver * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
	var res = [ 6 ];
	for (var pos = this.size - 7; res.length < n; pos -= step)
		res.splice(1, 0, pos);
	return res;
};

Matrix.prototype.functionPatterns = function() {
	var s = this.size, i, j, self = this;
	for (i = 0; i < s; i++) {
		this.set(6, i, i % 2 == 0);
		this.set(i, 6, i % 2 == 0);
	}
	[ [ 3, 3 ], [ s - 4, 3 ], [ 3, s - 4 ] ].forEach(function(c) {
		for (var dy = -4; dy <= 4; dy++)
			for (var dx = -4; dx <= 4; dx++) {
				var d = Math.max(Math.abs(dx), Math.abs(dy)), x = c[0] + dx, y = c[1] + dy;
				if (x >= 0 && x < s && y >= 0 && y < s)
					self.set(x, y, d != 2 && d != 4);
			}
	});
	var al = this.alignPositions(), n = al.length;
	for (i = 0; i < n; i++)
		for (j = 0; j < n; j++) {
			if ((i == 0 && j == 0) || (i == 0 && j == n - 1) || (i == n - 1 && j == 0))
				continue;
			for (var dy = -2; dy <= 2; dy++)
				for (var dx = -2; dx <= 2; dx++)
					this.set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) != 1);
		}
	this.formatBits(0);
	if (this.ver >= 7) {
		var rem = this.ver;
		for (i = 0; i < 12; i++)
			rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
		var bits = this.ver << 12 | rem;
		for (i = 0; i < 18; i++) {
			var bit = ((bits >>> i) & 1) != 0, a = s - 11 + i % 3, b = Math.floor(i / 3);
			this.set(a, b, bit);
			this.set(b, a, bit);
		}
	}
};

Matrix.prototype.formatBits = function(mask) {
	var data = FORMAT_M << 3 | mask, rem = data, i, s = this.size;
	for (i = 0; i < 10; i++)
		rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
	var bits = (data << 10 | rem) ^ 0x5412;
	function bit(k) { return ((bits >>> k) & 1) != 0; }
	for (i = 0; i <= 5; i++)
		this.set(8, i, bit(i));
	this.set(8, 7, bit(6));
	this.set(8, 8, bit(7));
	this.set(7, 8, bit(8));
	for (i = 9; i < 15; i++)
		this.set(14 - i, 8, bit(i));
	for (i = 0; i < 8; i++)
		this.set(s - 1 - i, 8, bit(i));
	for (i = 8; i < 15; i++)
		this.set(8, s - 15 + i, bit(i));
	this.set(8, s - 8, true);
};

Matrix.prototype.codewords = function(data) {
	var s = this.size, i = 0;
	for (var right = s - 1; right >= 1; right -= 2) {
		if (right == 6)
			right = 5;
		for (var vert = 0; vert < s; vert++)
			for (var j = 0; j < 2; j++) {
				var x = right - j, up = ((right + 1) & 2) == 0, y = up ? s - 1 - vert : vert;
				if (!this.fn[y][x] && i < data.length * 8) {
					this.m[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) != 0;
					i++;
				}
			}
	}
};

var MASKS = [
	function(x, y) { return (x + y) % 2 == 0; },
	function(x, y) { return y % 2 == 0; },
	function(x, y) { return x % 3 == 0; },
	function(x, y) { return (x + y) % 3 == 0; },
	function(x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 == 0; },
	function(x, y) { return x * y % 2 + x * y % 3 == 0; },
	function(x, y) { return (x * y % 2 + x * y % 3) % 2 == 0; },
	function(x, y) { return ((x + y) % 2 + x * y % 3) % 2 == 0; }
];

Matrix.prototype.mask = function(k) {
	for (var y = 0; y < this.size; y++)
		for (var x = 0; x < this.size; x++)
			if (!this.fn[y][x] && MASKS[k](x, y))
				this.m[y][x] = !this.m[y][x];
};

Matrix.prototype.penalty = function() {
	var s = this.size, m = this.m, res = 0, x, y;
	function addHistory(len, h) {
		if (h[0] == 0)
			len += s;
		h.pop();
		h.unshift(len);
	}
	function count(h) {
		var n = h[1], core = n > 0 && h[2] == n && h[3] == n * 3 && h[4] == n && h[5] == n;
		return (core && h[0] >= n * 4 && h[6] >= n ? 1 : 0) + (core && h[6] >= n * 4 && h[0] >= n ? 1 : 0);
	}
	function terminate(color, len, h) {
		if (color) {
			addHistory(len, h);
			len = 0;
		}
		addHistory(len + s, h);
		return count(h);
	}
	function line(get) {
		var color = false, run = 0, h = [ 0, 0, 0, 0, 0, 0, 0 ];
		for (var i = 0; i < s; i++) {
			if (get(i) == color) {
				run++;
				if (run == 5)
					res += 3;
				else if (run > 5)
					res++;
			}
			else {
				addHistory(run, h);
				if (!color)
					res += count(h) * 40;
				color = get(i);
				run = 1;
			}
		}
		res += terminate(color, run, h) * 40;
	}
	for (y = 0; y < s; y++)
		line(function(i) { return m[y][i]; });
	for (x = 0; x < s; x++)
		line(function(i) { return m[i][x]; });
	for (y = 0; y < s - 1; y++)
		for (x = 0; x < s - 1; x++) {
			var c = m[y][x];
			if (c == m[y][x + 1] && c == m[y + 1][x] && c == m[y + 1][x + 1])
				res += 3;
		}
	var dark = 0;
	for (y = 0; y < s; y++)
		for (x = 0; x < s; x++)
			if (m[y][x])
				dark++;
	var total = s * s;
	res += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
	return res;
};

function matrix(text) {
	var bytes = utf8(String(text)), ver;
	for (ver = 1; ver <= 40; ver++)
		if (4 + (ver <= 9 ? 8 : 16) + bytes.length * 8 <= dataCodewords(ver) * 8)
			break;
	if (ver > 40)
		return null;
	var q = new Matrix(ver);
	q.functionPatterns();
	q.codewords(addEcc(encodeData(bytes, ver), ver));
	var best = 0, min = Infinity;
	for (var k = 0; k < 8; k++) {
		q.mask(k);
		q.formatBits(k);
		var p = q.penalty();
		if (p < min) {
			min = p;
			best = k;
		}
		q.mask(k);
	}
	q.mask(best);
	q.formatBits(best);
	return q.m;
}

function svg(text, scale) {
	var m = matrix(text);
	if (!m)
		return null;
	scale = scale || 4;
	var n = m.length + 8, parts = [];
	for (var y = 0; y < m.length; y++)
		for (var x = 0; x < m.length; x++)
			if (m[y][x])
				parts.push('M' + (x + 4) + ',' + (y + 4) + 'h1v1h-1z');
	return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + ' ' + n + '" width="' + n * scale + '" height="' + n * scale +
		'" shape-rendering="crispEdges"><rect width="' + n + '" height="' + n + '" fill="#fff"/><path fill="#000" d="' + parts.join('') + '"/></svg>';
}

return baseclass.extend({
	matrix: matrix,
	svg: svg,

	img: function(text, px, alt) {
		var s = svg(text, 1);
		if (!s)
			return null;
		return E('img', {
			'src': 'data:image/svg+xml;base64,' + window.btoa(s), 'width': px || 220, 'height': px || 220,
			'alt': alt || '', 'style': 'image-rendering:pixelated;background:#fff;padding:4px'
		});
	}
});
