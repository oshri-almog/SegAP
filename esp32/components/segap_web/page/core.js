// What every page uses: building nodes, the API, the configuration, forms, the frame with menu and bars.
"use strict";
const $ = id => document.getElementById(id);
let live = null, view = "", timer = 0, waiting = false;       // live: the last GET status

// ---- nodes
// Texts from outside (network names, host names) only ever become text, never HTML. data: for dataset
function el(tag, { data, ...props } = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  Object.assign(e.dataset, data);
  e.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== "" && k !== false));
  return e;
}
function svgEl(tag, props = {}, ...kids) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(props)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}
const add = (root, ...kids) => root.append(...kids.flat().filter(Boolean));
const icon = d => svgEl("svg", { viewBox: "0 0 10 10", "aria-hidden": "true", class: "icon" }, svgEl("path", { d }));
const word = s => String(s ?? "").toLowerCase().replace(/_/g, "");      // state words, whatever their case
const list = (...parts) => parts.flat().filter(Boolean).join(", ");
const dot = kind => el("span", { className: "dot " + kind });
const para = (text, className = "") => el("p", { textContent: text, className });
const hint = text => para(text, "hint");
const note = (kind, ...kids) => el("div", { className: "note " + kind }, ...kids.map(k => typeof k === "string" ? para(k) : k));
const card = (title, ...kids) => el("section", {}, title && el("h2", { textContent: title }), ...kids);
const fold = (title, ...kids) => el("details", {}, el("summary", { textContent: title }), ...kids);
const heading = (root, text) => { root.querySelector(".top h2").textContent = text; };     // instead of the page's title
const row = (...kids) => el("div", { className: "row" }, ...kids);
const tag = (text, kind = "") => el("span", { className: "tag " + kind, textContent: text });
const link = (text, hash, className = "button") => el("a", { href: "#/" + hash, textContent: text, className });
const item = (kind, title, text, ...more) => el("li", { className: more.some(Boolean) ? "wrap" : "" }, kind === null ? null : dot(kind), el("div", {}, el("b", { textContent: title }), el("small", { textContent: text })), more.some(Boolean) && el("span", { className: "acts" }, more));
const empty = text => el("li", { className: "dim", textContent: text });
const pairs = rows => el("dl", {}, rows.filter(r => r[1] !== "" && r[1] !== null && r[1] !== undefined)
  .flatMap(([k, v]) => [el("dt", { textContent: k }), el("dd", { textContent: v })]));
// Draws again only when what it shows has changed, so that nothing is replaced under the finger
function redraw(node, shows, make) {
  const key = JSON.stringify(shows);
  if (node.drawn === key) return;
  node.drawn = key;
  node.replaceChildren(...[make()].flat().filter(Boolean));
}
function say(node, text, kind = "") { node.textContent = text; node.className = "msg " + kind; }
let quiet = 0;
function said(text, kind = "good") {        // above the page: outlives it
  clearTimeout(quiet);
  say($("said"), text, kind);
  quiet = setTimeout(() => say($("said"), ""), 15000);
}

function duration(s) {
  if (!(s >= 0)) return "";
  if (s < 60) return Math.floor(s) + " s";
  if (s < 3600) return Math.floor(s / 60) + " min";
  if (s < 86400) return Math.floor(s / 3600) + " h " + Math.floor(s % 3600 / 60) + " min";
  return Math.floor(s / 86400) + " d " + Math.floor(s % 86400 / 3600) + " h";
}
const size = b => b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : b >= 1024 ? Math.round(b / 1024) + " KB" : b + " bytes";
const signal = r => !r ? "" : (r >= -55 ? "excellent" : r >= -65 ? "good" : r >= -75 ? "fair" : "weak") + " signal (" + r + " dBm)";
const count = (n, one, many) => n ? n + " " + (n === 1 ? one : many || one + "s") : "no " + (many || one + "s");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pause = ms => new Promise(r => setTimeout(r, ms));

// ---- talking to SegAP
async function api(method, path, body, seconds = 15) {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), seconds * 1000);
  let r, text;
  try {
    r = await fetch("/api/v1/" + path, { method, signal: stop.signal, cache: "no-store",
      headers: { "X-Requested-With": "segap", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    text = await r.text();
  } catch { throw { code: "lost", message: "SegAP didn't answer" }; } finally { clearTimeout(t); }
  if (r.ok && (r.headers.get("Content-Type") || "").startsWith("text/plain")) return text;
  let j = null;
  try { j = JSON.parse(text); } catch { throw { code: "failed", message: "SegAP gave an answer this page doesn't understand (" + r.status + ")" }; }
  if (r.ok) return j;
  const e = j.error || { code: "failed", message: "It failed (" + r.status + ")" };
  if (r.status === 401 && e.code !== "wrong_password") begin();
  throw e;
}
const reason = e => e.problems && e.problems.length > 1 ? e.problems.join(". ") : e.message || String(e);
// Work that goes on after the answer: asks with `again` until it is no longer "running"
async function job(first, again, seconds = 60) {
  let j = await first();
  for (const end = Date.now() + seconds * 1000; j.state === "running"; ) {
    if (Date.now() > end) throw { message: "It takes too long. Look at the log." };
    await pause(1000);
    try { j = await again(); } catch (e) { if (e.code !== "lost") throw e; }     // the network may pause meanwhile
  }
  if (j.state === "failed") throw { message: j.error || j.message || "It failed. Look at the log." };
  return j;
}

// ---- the configuration
const cfg = {
  cache: null,
  async get() {
    if (!cfg.cache || live?.config && live.config.rev !== cfg.cache.rev) cfg.cache = await api("GET", "config");
    return cfg.cache;
  },
  // fn changes a copy. When somebody else changed the configuration meanwhile, it is read again and fn repeated, once.
  async change(fn) {
    for (let again = false; ; again = true) {
      const { rev, config } = await cfg.get(), copy = structuredClone(config);
      fn(copy);
      if (same(copy, config)) throw { message: "Nothing is changed" };
      cfg.cache = null;
      try { return await api("PUT", "config", { baseRev: rev, config: copy }, 30); } catch (e) {
        if (e.code === "conflict" && !again) continue;
        if (e.code === "lost") throw { message: "The connection broke off while saving. Join SegAP's network again if your device lost it. This page then asks whether to keep the change, if it arrived." };
        throw e;
      }
    }
  },
};
const ON_TRIAL = " Keep it or take it back in the bar above.";
// Saves, and shows the page `to` (or this one) as it is then
async function save(fn, text = "Saved.", to) {
  const r = await cfg.change(fn);
  return follow(r, text, to);
}
async function follow(r, text = "Saved.", to) {
  cfg.cache = null;
  opened.dirty = false;
  said(text + (r.trialS ? ON_TRIAL : ""));
  if (to !== undefined) location.hash = "#/" + to;
  await refresh(true);
}

// ---- forms
// One at a time, with the message below it. work returns the text to show, or throws { message }.
function wire(f, work) {
  const msg = f.querySelector(":scope > .msg");
  f.addEventListener("submit", async ev => {
    ev.preventDefault();
    const b = [...f.querySelectorAll("button")].filter(x => !x.disabled);
    b.forEach(x => x.disabled = true);
    say(msg, "One moment...");
    try { say(msg, await work(f.elements, msg) || "", "good"); } catch (e) { say(msg, reason(e), "bad"); }
    b.forEach(x => x.disabled = false);
  });
  return f;
}
const form = (rows, label, work, kind = "main") => wire(el("form", {}, rows, el("button", { className: kind, textContent: label }), el("p", { className: "msg", role: "status" })), work);
// A button with work behind it; what goes wrong is said in msg, else above the page
function button(label, work, { kind = "", msg, ...props } = {}) {
  const b = el("button", { type: "button", className: kind, textContent: label, ...props });
  b.addEventListener("click", async () => {
    b.disabled = true;
    try { await work(b); } catch (e) { if (msg) say(msg, reason(e), "bad"); else said(reason(e), "bad"); }
    b.disabled = false;
  });
  return b;
}
function secret(input) {        // with a button that shows it
  const b = el("button", { type: "button", textContent: "Show", ariaLabel: "Show the password" });
  b.addEventListener("click", () => { const hide = input.type === "text"; input.type = hide ? "password" : "text"; b.textContent = hide ? "Show" : "Hide"; });
  return el("span", { className: "secret" }, input, b);
}
const wipe = f => { for (const i of f) if (i.type === "password" || i.closest?.(".secret")) i.value = ""; };
const twice = f => { if (f.password.value !== f.again.value) throw { message: "The two passwords are not the same" }; };

const at = (o, path) => path.split(".").reduce((x, k) => x === null || x === undefined ? undefined : x[k], o);
function put(o, path, v) {
  const keys = path.split("."), last = keys.pop();
  for (const k of keys) o = o[k] ??= {};
  if (v === undefined) delete o[last]; else o[last] = v;
}
const PLAIN = { autocomplete: "off", autocapitalize: "none", spellcheck: false };
// The fields of one object of the configuration (or of a board's settings). store() writes only what the user changed, so absent keys stay
// absent and somebody else's change isn't undone. scope: where the object stands ("groups[]."), for the tests. lock(key): why not to change.
function fields(scope, source, lock = () => "") {
  const all = [];
  const own = (key, node, read) => {
    node.dataset.key = scope + key;
    if ("name" in node) node.name = key;
    all.push({ key, read, first: JSON.stringify(read()) });
    return node;
  };
  const label = (text, small, input, before) => el("label", {}, before ? [text, before] : text, input, small && el("small", { textContent: small }));
  const f = {
    own, get: (key, def) => at(source, key) ?? def,
    text(key, name, { def = "", hint: small, raw, ...props } = {}) {
      const i = el("input", { ...PLAIN, value: f.get(key, def), disabled: !!lock(key), ...props });
      return label(name, lock(key) || small, own(key, i, () => raw ? i.value : i.value.trim()));
    },
    num(key, name, { def = 0, hint: small, ...props } = {}) {
      const i = el("input", { type: "number", inputMode: "numeric", value: f.get(key, def), disabled: !!lock(key), ...props });
      return label(name, lock(key) || small, own(key, i, () => i.value === "" ? undefined : Number(i.value)));
    },
    check(key, name, { def = false, hint: small } = {}) {
      const i = el("input", { type: "checkbox", checked: f.get(key, def), disabled: !!lock(key) });
      own(key, i, () => i.checked);
      return el("label", { className: "check" }, i, el("span", {}, name, (lock(key) || small) && el("small", { textContent: lock(key) || small })));
    },
    // options: [value, text, disabled?]; the value keeps its type
    pick(key, name, options, { def, hint: small, onchange } = {}) {
      const is = f.get(key, def);
      if (!options.some(o => same(o[0], is))) options = [[is, String(is) + " (as it is set)"], ...options];
      const s = el("select", { onchange, disabled: !!lock(key) }, options.map(([v, text, off]) => el("option", { value: JSON.stringify(v), textContent: text, disabled: !!off, selected: same(v, is) })));
      return label(name, lock(key) || small, own(key, s, () => JSON.parse(s.value)));
    },
    password(key, name, { hint: small, ...props } = {}) {
      const i = el("input", { type: "password", ...PLAIN, disabled: !!lock(key), ...props });
      own(key, i, () => i.value || f.get(key));
      return el("label", {}, name, secret(i), (lock(key) || small) && el("small", { textContent: lock(key) || small }));
    },
    // Several of a list, as ticks. What is set but not offered stays, until it is taken out.
    many(key, name, options, { def = [], hint: small } = {}) {
      const is = f.get(key, def), lost = is.filter(v => !options.some(o => o[0] === v)).map(v => [v, v + " (no longer there)"]);
      const ticks = [...options, ...lost].map(([v, text, off]) => [v, el("input", { type: "checkbox", checked: is.includes(v), disabled: !!off && !is.includes(v) }), text, off]);
      const read = () => { const on = ticks.filter(t => t[1].checked).map(t => t[0]); return [...is.filter(v => on.includes(v)), ...on.filter(v => !is.includes(v))]; };
      const line = ([, i, text, off]) => el("label", { className: "check" }, i, el("span", {}, text, off && el("small", { textContent: off }))), cant = ticks.filter(t => t[1].disabled);
      return own(key, el("fieldset", {}, el("legend", { textContent: name }), ticks.filter(t => !t[1].disabled).map(line), cant.length > 0 && fold("Not possible now (" + cant.length + ")", ...cant.map(line)), small && hint(small)), read);
    },
    value: key => all.find(x => x.key === key).read(),
    store(target) { for (const x of all) { const v = x.read(); if (JSON.stringify(v) !== x.first) put(target, x.key, structuredClone(v)); } },
    get changed() { return all.some(x => JSON.stringify(x.read()) !== x.first); },
  };
  return f;
}
// A fixed address or DHCP (esp32.<port>.address); null = DHCP
function addressFields(f, key) {
  const is = f.get(key, null) || {}, part = (name, text, def = "") => { const i = el("input", { ...PLAIN, name, value: is[name] ?? def, inputMode: "decimal" }); return [i, el("label", {}, text, i)]; };
  const [ip, a] = part("ip", "Address"), [prefix, b] = part("prefix", "Prefix length", 24), [gateway, c] = part("gateway", "Gateway"), [dns1, d] = part("dns1", "DNS 1"), [dns2, e] = part("dns2", "DNS 2 (optional)");
  const how = el("select", {}, el("option", { value: "dhcp", textContent: "Automatic (DHCP)", selected: !is.ip }), el("option", { value: "fixed", textContent: "Fixed address", selected: !!is.ip }));
  const more = el("div", { className: "two", hidden: !is.ip }, a, b, c, d, e);
  how.addEventListener("change", () => { more.hidden = how.value === "dhcp"; });
  return f.own(key, el("div", {}, el("label", {}, "Address on this port", how), more), () => how.value === "dhcp" ? null
    : { ...is, ip: ip.value.trim(), prefix: Number(prefix.value), gateway: gateway.value.trim(), dns1: dns1.value.trim(), dns2: dns2.value.trim() });
}

// ---- pages
const GROUPS = ["Status", "Network", "System"];
const LINK_ICON = "M4 1.5h4.5v4.5M8.5 1.5l-5 5M1.5 3v5.5H7";
const pages = {
  list: [],
  // needs(status): a text = the entry is grey, with this reason. open(root, ...parts of the address) builds; draw(status) after it and every 3 s;
  // poll() every 5 s; close(). bar: also at the bottom on a phone.
  add(page) { pages.list.push(page); },
};
let opened = { page: null };        // { page, hash, rev, dirty, polled }
const here = () => location.hash.replace(/^#\//, "").split("/").filter(Boolean).map(decodeURIComponent);

async function openPage() {
  const [id, ...args] = here(), page = pages.list.find(p => p.id === id) || pages.list[0], root = el("div"), box = $("page");
  const folds = opened.hash === location.hash ? [...box.querySelectorAll("details[open] > summary")].map(s => s.textContent) : [];
  if (opened.page) opened.page.close?.();
  const why = page.needs?.(live);
  opened = { page, hash: location.hash, rev: live.config?.rev, dirty: false, polled: 0 };
  root.addEventListener("input", () => { opened.dirty = true; });
  const back = args.length ? page.id : page.id === "more" || page.bar ? null : "more";
  root.append(el("div", { className: "top" }, back && link("Back", back), el("h2", { textContent: page.title })));
  try {
    if (why) { root.append(card("", para(why))); opened.page = { ...page, draw: null, poll: null }; } else await page.open(root, ...args);
  } catch (e) { root.append(note("bad", reason(e))); opened.page = { ...page, draw: null, poll: null }; }
  for (const d of root.querySelectorAll("details")) if (folds.includes(d.firstElementChild.textContent)) d.open = true;
  box.replaceChildren(root);
  for (const a of document.querySelectorAll("nav a")) if (a.dataset.id === page.id) a.ariaCurrent = "page"; else a.removeAttribute("aria-current");
}
function drawMenu() {
  const shown = pages.list.filter(p => p.group).map(p => [p.id, p.needs?.(live) || ""]);
  const entry = (p, why) => el("a", { href: "#/" + p.id, title: why || "", className: why ? "cant" : "", data: { id: p.id } }, icon(p.icon), p.short || p.title);
  const links = live.links || [];       // pages of the project this firmware is for
  redraw($("menu"), [shown, links], () => [...links.length ? [el("h2", { textContent: "This device" })] : [], ...links.map(l => el("a", { href: l.uri }, icon(LINK_ICON), l.title)), ...GROUPS.flatMap(g => [el("h2", { textContent: g }), ...pages.list.filter(p => p.group === g).map(p => entry(p, p.needs?.(live)))])]);
  redraw($("bar"), 1, () => pages.list.filter(p => p.bar).map(p => entry(p)));
}

// ---- what goes on: one request at a time
let busy = Promise.resolve();
const refresh = again => busy = busy.then(() => round(again));
async function round(again) {
  clearTimeout(timer);
  if (view !== "app" || waiting) return;
  if (!document.hidden) {
    try {
      live = await api("GET", "status", null, 8);
      $("lost").hidden = true;
      drawFrame(live);
      const moved = opened.hash !== location.hash, newer = opened.rev !== live.config?.rev;
      if (!opened.page || moved || newer && !opened.dirty || again === true) await openPage();
      else if (newer) { opened.rev = live.config?.rev; said("The settings were changed elsewhere. What you typed stays; saving changes only that.", ""); }
      opened.page.draw?.(live);
      if (opened.page.poll && Date.now() - opened.polled > 4900) { opened.polled = Date.now(); await opened.page.poll(); }
    } catch (e) {
      if (view !== "app") return;
      if (e.code === "lost") $("lost").hidden = false; else $("state").textContent = reason(e);
    }
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, 3000);
}

// ---- the frame
const STEPS = { net: "network", boards: "HaLow boards", tailnet: "Tailscale", restart: "restart", radio: "ESP-NOW" };
const clock = s => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
let trial = null;       // the change on trial: { rev }
function trialBar(s) {
  const c = s.config || {}, steps = c.steps || [], by = word(c.trialBy), server = by === "server", port = by === "port";
  if (trial && !c.trialS && !steps.length) {
    if (trial.rev !== c.rev) said("The change was taken back: the settings are as before it. The log says why.", "bad");
    trial = null;
  }
  if (!c.trialS && !steps.length) return null;
  trial = { rev: c.rev };
  const msg = el("p", { className: "msg", role: "status" });
  const revert = button("Revert now", async () => { trial = null; await api("POST", "settings/revert"); said("Taken back: the settings are as before."); await refresh(); }, { msg });
  const keep = button("Keep", async () => { await api("POST", "settings/keep"); trial = null; said("The settings are kept."); await refresh(); }, { kind: "main", msg });
  const open = steps.map(x => typeof x === "string" ? STEPS[word(x)] || x : x.text || STEPS[word(x.step || x.name)] || "").filter(Boolean);
  const boards = (s.boards || []).filter(b => b.pending || word(b.state) === "busy").map(b => b.name + (word(b.state) === "busy" ? " restarts" : " waits for its turn"));
  const failed = (s.boards || []).filter(b => b.failed).map(b => b.name + ": " + b.failed);
  return note(server ? "" : "warn",
    el("p", {}, el("b", { textContent: server ? "The management server is changing the settings. They go back in " + clock(c.trialS || 0) + " unless the server confirms them."
      : port ? "The main USB port takes its new job. The settings go back in " + clock(c.trialS || 0) + " if it can't."
      : open.length ? "One moment: the change is taking effect." : "Keep these settings?  " + clock(c.trialS) })),
    open.length ? "Still to do: " + list(open) + (boards.length ? " (" + list(boards) + ")" : "") + "." : server || port ? "" : "Without an answer they go back by themselves, in case they cut you off.",
    ...failed, row(!server && !port && !open.length && keep, c.trialS ? revert : null), msg);
}
function firmwareBar(s) {
  if (!s.update?.trial) return null;
  const msg = el("p", { className: "msg", role: "status" });
  return note("", "This firmware is new and on trial. It is kept once SegAP has been " + (s.server?.enrolled ? "connected to its management server" : "online") +
    " for a minute. Without that, the one before comes back, by itself or with the next restart.",
    row(button("Keep it now", async () => { await api("POST", "firmware/keep"); await refresh(); }, { msg })), msg);
}
function safeBar(s) {
  if (!s.safeMode) return null;
  const msg = el("p", { className: "msg", role: "status" });
  return note("bad", el("p", {}, el("b", { textContent: "Safe mode. " }), "SegAP crashed several times, so only what is needed to reach it runs. Install another firmware, or start it normally again. " + (s.safeMode === 2 ? "It uses the settings before the last change. What you save now is stored and counts after safe mode." : "HaLow boards and the main USB port follow a change only after safe mode.")),
    row(button("Leave safe mode (restarts)", async () => { await api("POST", "console", { line: "safe off", dangerous: true }); restarting("SegAP restarts", "It starts normally again. This takes about 20 seconds."); }, { msg })), msg);
}
function drawFrame(s) {
  const up = (s.uplinks || []).find(u => u.current);
  $("name").textContent = s.name || s.product;
  $("dot").className = "dot " + (s.online ? "good" : "bad");
  $("state").textContent = s.online && up ? "Online through " + uplinkLabel(up) : s.online ? "Online" : "Offline";
  drawMenu();
  redraw($("bars"), [s.safeMode, s.config, s.update?.trial, s.server?.enrolled, (s.boards || []).map(b => [b.state, b.pending, b.failed])], () => [safeBar(s), trialBar(s), firmwareBar(s)]);
}

// ---- before the pages: first password, login, restart
let visitor = "";       // who opened the page over Tailscale without the password
function show(name) {
  view = name;
  for (const v of ["away", "first", "login", "wait", "app"]) $(v).hidden = v !== name;
  $("logout").hidden = name !== "app";
  const input = name === "first" || name === "login" ? $(name).querySelector("input[type=password]") : null;
  if (input) input.focus();
}
async function begin() {
  clearTimeout(timer);
  let s;
  try { s = await api("GET", "session"); } catch (e) {
    $("lost").hidden = e.code !== "lost";
    if (e.code !== "lost") $("state").textContent = reason(e);
    timer = setTimeout(begin, 3000);
    return;
  }
  $("lost").hidden = true;
  $("name").textContent = s.name;
  document.title = s.name;
  $("dot").className = "dot";
  if (s.loggedIn) { show("app"); visitor = s.tailnet || ""; $("logout").hidden = !!visitor; refresh(); return; }
  $("state").textContent = s.setup ? "New" : "Locked";
  if (s.setup && !s.admitted) {
    $("away-ssid").textContent = s.hotspot || "its hotspot";
    $("away-url").textContent = "http://" + (s.address || "192.168.4.1");
    show("away");
    timer = setTimeout(begin, 5000);
  } else show(s.setup ? "first" : "login");
}
// SegAP restarts: wait until it is gone and back
function restarting(title, text) {
  waiting = true;
  clearTimeout(timer);
  $("wait-title").textContent = title;
  $("wait-text").textContent = text;
  show("wait");
  $("state").textContent = "Restarting";
  $("dot").className = "dot warn";
  const again = async () => { try { await api("GET", "session", null, 4); location.reload(); } catch { setTimeout(again, 2000); } };
  setTimeout(again, 8000);
}
