// qrMatrix(text): a QR code (ISO/IEC 18004) as rows of booleans, true = dark: byte mode, error correction M, versions 1-10 (213 bytes),
// the mask with the lowest penalty. null: the text is too long. From openwrt/luci-app-segap (segap/qr.js), after Project Nayuki's QR Code
// generator: Copyright (c) Project Nayuki, MIT licence, https://www.nayuki.io/page/qr-code-generator-library
"use strict";
var qrMatrix = (() => {
  const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26], BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];      // by version: codewords per block, blocks
  const raw = v => { const a = Math.floor(v / 7) + 2; return (16 * v + 128) * v + 64 - (v > 1 ? (25 * a - 10) * a - 55 + (v > 6 ? 36 : 0) : 0); };
  const capacity = v => Math.floor(raw(v) / 8) - ECC[v] * BLOCKS[v];
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) z = (z << 1 ^ (z >>> 7) * 0x11d) ^ (y >>> i & 1) * x; return z & 255; };
  function divisor(n) {
    const r = [...Array(n - 1).fill(0), 1];
    for (let i = 0, root = 1; i < n; i++, root = mul(root, 2)) for (let j = 0; j < n; j++) r[j] = mul(r[j], root) ^ (r[j + 1] || 0);
    return r;
  }
  function remainder(data, div) {
    const r = div.map(() => 0);
    for (const b of data) { const k = b ^ r.shift(); r.push(0); div.forEach((d, i) => { r[i] ^= mul(d, k); }); }
    return r;
  }
  function codewords(bytes, v) {
    const bits = [], add = (x, n) => { for (let i = n - 1; i >= 0; i--) bits.push(x >>> i & 1); }, room = capacity(v) * 8;
    add(4, 4); add(bytes.length, v < 10 ? 8 : 16);
    bytes.forEach(b => add(b, 8));
    add(0, Math.min(4, room - bits.length)); add(0, (8 - bits.length % 8) % 8);
    for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) add(pad, 8);
    const data = Array.from({ length: bits.length / 8 }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((a, b) => a << 1 | b, 0));
    const all = Math.floor(raw(v) / 8), n = BLOCKS[v], small = n - all % n, len = Math.floor(all / n) - ECC[v], div = divisor(ECC[v]), blocks = [], out = [];
    for (let i = 0, k = 0; i < n; i++) { const d = data.slice(k, k += len + (i >= small)); blocks.push([d, remainder(d, div)]); }
    for (let i = 0; i <= len; i++) for (const [d] of blocks) if (i < d.length) out.push(d[i]);
    for (let i = 0; i < ECC[v]; i++) for (const [, e] of blocks) out.push(e[i]);
    return out;
  }
  const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, x => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
    (x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2];
  function penalty(m) {
    const n = m.length, at = [(a, b) => m[a][b], (a, b) => m[b][a]];
    let p = 0, dark = 0;
    for (const get of at) for (let a = 0; a < n; a++) {
      let line = "";
      for (let b = 0; b < n; b++) line += get(a, b) ? 1 : 0;
      for (const r of line.match(/(.)\1{4,}/g) || []) p += r.length - 2;
      for (const find of [/(?=10111010000)/g, /(?=00001011101)/g]) p += 40 * ("0000" + line + "0000").match(find)?.length || 0;
    }
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      dark += m[y][x];
      if (y && x && m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) p += 3;
    }
    return p + (Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1) * 10;
  }
  return text => {
    const bytes = [...new TextEncoder().encode(text)];
    let v = 1;
    while (v <= 10 && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 > capacity(v) * 8) v++;
    if (v > 10) return null;
    const n = v * 4 + 17, m = Array.from({ length: n }, () => Array(n).fill(false)), fixed = Array.from({ length: n }, () => Array(n).fill(false));
    const set = (x, y, on) => { m[y][x] = !!on; fixed[y][x] = true; };
    for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) for (let dy = -4; dy < 5; dy++) for (let dx = -4; dx < 5; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
      if (x >= 0 && x < n && y >= 0 && y < n) set(x, y, d !== 2 && d !== 4);
    }
    const marks = v < 2 ? [] : v < 7 ? [6, n - 7] : [6, n - 7 - (v * 2 + 2), n - 7], last = marks.length - 1;
    marks.forEach((x, i) => marks.forEach((y, j) => {
      if (i + j === 0 || i === 0 && j === last || i === last && j === 0) return;
      for (let dy = -2; dy < 3; dy++) for (let dx = -2; dx < 3; dx++) set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
    const format = mask => {
      let rem = mask;
      for (let i = 0; i < 10; i++) rem = rem << 1 ^ (rem >>> 9) * 0x537;
      const bits = (mask << 10 | rem) ^ 0x5412, bit = k => bits >>> k & 1;
      for (let i = 0; i < 15; i++) {
        if (i < 6) set(8, i, bit(i)); else if (i < 8) set(8, i + 1, bit(i)); else if (i === 8) set(7, 8, bit(i)); else set(14 - i, 8, bit(i));
        if (i < 8) set(n - 1 - i, 8, bit(i)); else set(8, n - 15 + i, bit(i));
      }
      set(8, n - 8, true);
    };
    format(0);
    if (v > 6) {
      let rem = v;
      for (let i = 0; i < 12; i++) rem = rem << 1 ^ (rem >>> 11) * 0x1f25;
      for (let i = 0, bits = v << 12 | rem; i < 18; i++) { const a = n - 11 + i % 3, b = Math.floor(i / 3); set(a, b, bits >>> i & 1); set(b, a, bits >>> i & 1); }
    }
    const data = codewords(bytes, v);
    let i = 0;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let k = 0; k < n; k++) for (const x of [right, right - 1]) {
        const y = right + 1 & 2 ? k : n - 1 - k;
        if (!fixed[y][x] && i < data.length * 8) { m[y][x] = !!(data[i >>> 3] >>> 7 - (i & 7) & 1); i++; }
      }
    }
    const flip = k => m.forEach((r, y) => r.forEach((_, x) => { if (!fixed[y][x] && !MASKS[k](x, y)) r[x] = !r[x]; }));
    let best = 0, least = Infinity;
    for (let k = 0; k < 8; k++) { flip(k); format(k); const p = penalty(m); if (p < least) { least = p; best = k; } flip(k); }
    flip(best);
    format(best);
    return m;
  };
})();
