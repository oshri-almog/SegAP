// The few things of a browser's document that map.js uses. No innerHTML and no style on purpose: map.js may not need them.
"use strict";
class Node_ {
  constructor(tag, ns) { this.tagName = tag; this.ns = ns; this.childNodes = []; this.attrs = {}; this.parentNode = null; this.dataset = {}; this.scrollLeft = this.scrollTop = 0; this.clientWidth = 1000; this.clientHeight = 600; this.value = ""; this.made = ++Node_.made; }
  setAttribute(k, v) {
    if (k === "style" || k.startsWith("on") && k !== "on") throw new Error("the CSP forbids " + k);
    this.attrs[k] = String(v); this.sets = (this.sets || 0) + 1;
    if (k.startsWith("data-")) this.dataset[k.slice(5)] = String(v);
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  remove() { const p = this.parentNode; if (p) p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null; }
  insertBefore(n, before) { n.remove(); const i = before ? this.childNodes.indexOf(before) : this.childNodes.length; this.childNodes.splice(i, 0, n); n.parentNode = this; return n; }
  append(...list) { for (const n of list) this.insertBefore(n, null); }
  replaceChildren(...list) { for (const n of [...this.childNodes]) n.remove(); this.append(...list); }
  get textContent() { return this.own != null ? this.own : this.childNodes.map(n => n.textContent).join(""); }
  set textContent(v) { this.replaceChildren(); this.own = String(v); }
  all(f, out = []) { for (const n of this.childNodes) { if (f(n)) out.push(n); n.all(f, out); } return out; }
  querySelectorAll(q) { return this.all(n => q === "[data-id]" ? n.dataset.id : n.tagName === q); }
  querySelector(q) { return this.querySelectorAll(q)[0] || null; }
  closest() { for (let n = this; n; n = n.parentNode) if (n.dataset.id) return n; return null; }
  focus() { document.activeElement = this; }
}
Node_.made = 0;
const document = { createElementNS: (ns, tag) => new Node_(tag, ns), createElement: tag => new Node_(tag, "html"), activeElement: null };
module.exports = { document, Node_ };
