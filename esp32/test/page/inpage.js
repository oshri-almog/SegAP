// Runs inside the page (browser.js puts it there). Changes every field of the open page's forms, one at a time, saves, and looks into the configuration
// that would be stored: the field's own key must have changed. Nothing is stored. -> { done: [key], changed: [key], bad: [text] }
"use strict";
async function tryFields() {
  const real = window.api, done = [], changed = new Set(), bad = [];
  let sent = null, base = null;
  const paths = (a, b, at = "") => {
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    const list = Array.isArray(a) || Array.isArray(b), object = x => x && typeof x === "object";
    if (!object(a) && !object(b)) return [at];
    if (list && ![...(a || []), ...(b || [])].some(object)) return [at];
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]), name = k => list ? at + "[]" : (at ? at + "." : "") + (/^wifi:/.test(k) ? "*" : k);
    return [at, ...[...keys].flatMap(k => paths(a?.[k], b?.[k], name(k)))];
  };
  window.confirm = () => true;
  waiting = true;
  window.api = async (method, path, body, s) => {
    if (method === "GET" || path === "usb/console-computer") return real(method, path, body, s);
    if (path === "config") sent = body.config;
    if (path === "wifi") { sent = structuredClone(base); sent.esp32.wifi.push(body); }
    throw { code: "test", message: "stopped by the test" };
  };
  const all = () => [...document.querySelectorAll("#page form")].flatMap(f => [...f.querySelectorAll("[data-key]")].map(e => [f, e]));
  const fire = (e, type) => e.dispatchEvent(new Event(type, { bubbles: true }));
  const alter = e => {
    const key = e.dataset.key;
    if (e.matches("input[type=radio]")) { if (e.checked) return false; e.checked = true; }
    else if (e.matches("input[type=checkbox]")) e.checked = !e.checked;
    else if (e.matches("input[type=number]")) e.value = Number(e.value) === Number(e.max) ? Number(e.value) - 1 : Number(e.value) + 1;
    else if (e.matches("input")) e.value = /ip$|gateway|peerIp|dns|dhcp/i.test(key) ? e.value.replace(/\d+$/, n => Number(n) + 1) || "9.9.9.9" : /egion|ountry/.test(key) ? "CA" : /lat|lon/.test(key) ? "12.5" : /ubnets/.test(key) ? "192.168.150.0/24" : /password/.test(key) ? "another-pass" : /mac|Macs/.test(key) ? "0E:5E:A1:00:09:09" : e.value + "x";
    else if (e.matches("select")) { const o = ["wan", "off"].map(v => [...e.options].find(x => x.value === v && !x.selected)).find(Boolean) || [...e.options].find(x => !x.disabled && !x.selected && x.value !== ""); if (!o) return false; e.value = o.value; }
    else if (e.matches("fieldset") || /bases/.test(key)) { const i = e.querySelector("input[type=checkbox]:not(:disabled)"); if (!i) return false; i.checked = !i.checked; fire(i, "change"); return true; }
    else if (/address$/.test(key)) { e.querySelector("select").value = "fixed"; e.querySelector("[name=ip]").value = "192.168.77.2"; fire(e.querySelector("select"), "change"); return true; }
    else if (/hosts$/.test(key)) e.querySelector("input").value = "9.9.9.9";
    else { const b = [...e.querySelectorAll("button")].find(x => x.textContent === "Down"); if (!b) return false; b.click(); return true; }
    fire(e, "input"); fire(e, "change");
    return true;
  };
  for (let i = 0; ; i++) {
    await openPage();
    opened.page.draw?.(live);
    for (const d of document.querySelectorAll("#page details")) d.open = true;
    [...document.querySelectorAll("#page button")].find(b => b.textContent === "Type a name")?.click();
    const [form, e] = all()[i] || [];
    if (!e) break;
    const key = e.dataset.key;
    base = (await cfg.get()).config;
    if (e.disabled || !e.getClientRects().length || !alter(e)) continue;      // what the chosen job or role doesn't use is hidden
    // What goes with it
    if (/^location/.test(key)) for (const x of form.querySelectorAll("[data-key]")) x.value ||= "13.4";
    if (key === "esp32.wifi[].ssid") form.elements.open.checked = true;
    sent = null;
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    const msg = form.querySelector(":scope > .msg");
    for (let t = 0; t < 200 && (!sent && !/\.$|stopped|changed|Choose|Type/.test(msg.textContent) || msg.textContent === "One moment..."); t++) await new Promise(r => setTimeout(r, 5));
    const d = sent ? paths(base, sent) : [];
    d.forEach(x => changed.add(x));
    const wide = { "esp32.usbPort.use": 1, "usbLinks[].halow.mode": 1 }[key];       // one choice for several keys
    if (!sent) { if (!(e.type === "radio" && /^Choose/.test(msg.textContent))) bad.push(key + ": nothing was saved (" + msg.textContent + ")"); }
    else if (!wide && !d.some(x => x === key || key.startsWith(x + ".") && x.endsWith("[]"))) bad.push(key + ": not in what was saved (" + d.join(" ") + ")");
    done.push(key);
  }
  window.api = real;
  waiting = false;
  cfg.cache = null;
  await openPage();
  return { done, changed: [...changed], bad };
}
