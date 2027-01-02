// node browser.js [folder for pictures]: the setup page in a real browser without a window (Edge, Chrome or Chromium; $BROWSER), with the pretended device of
// segap_web/dev/mock.js. Every page at 320 px and at 1100 px: no script error, no refusal by the Content-Security-Policy, nothing wider than the screen. Every field
// writes its key (inpage.js), every row of SETTINGS.md has its place (keys.js), and the bar for a change on trial. No browser: says so and is content.
// $SCENARIOS, $ONLY (pages, with commas): less.
"use strict";
const fs = require("fs"), os = require("os"), path = require("path"), { spawn } = require("child_process");
const mock = require("../../components/segap_web/dev/mock.js"), { KEYS, ROWS, MORE } = require("./keys.js");
const PATHS = [process.env.BROWSER, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
const VISITS = process.env.VISITS === "0" ? [] : ["status", "map", "networks", "networks/g1", "networks/new", "hotspot", "hotspot/p1", "usb", "usb/u1", "usb/u2", "usb/u4", "usb/u2/manage", "ethernet", "uplinks", "things", "things/n%3A0e5ea1000051", "things/n%3A0e5ea1000053", "fixed", "location", "tailscale", "server", "system", "card", "logs", "more"];
const FIELDS = ["networks", "networks/g1", "networks/g2", "hotspot", "hotspot/p1", "hotspot/p2", "usb", "usb/u1", "usb/u2", "usb/u3", "usb/u4", "ethernet", "uplinks", "fixed", "fixed/0E%3A5E%3AA1%3A00%3A01%3A01", "location", "card", "things", "system"];
const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const exe = PATHS.find(p => p && fs.existsSync(p)), shots = process.argv[2];
  if (!exe || typeof WebSocket === "undefined") { console.log("page in a browser: not checked, " + (exe ? "node is older than 22" : "no browser found")); return; }
  const scenarios = (process.env.SCENARIOS || "mesh,trouble").split(","), only = process.env.ONLY?.split(","), home = fs.mkdtempSync(path.join(os.tmpdir(), "segap-page-")), bad = [];
  const browser = spawn(exe, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-features=msSleepingTabs,CalculateNativeWinOcclusion", "--remote-debugging-port=0", "--user-data-dir=" + home, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const address = await new Promise((yes, no) => { let text = ""; browser.stderr.on("data", d => { text += d; const m = /ws:\/\/\S+/.exec(text); if (m) yes(m[0]); }); browser.on("exit", () => no(new Error("the browser ended: " + text))); setTimeout(() => no(new Error("the browser doesn't start")), 30000); });
  const port = new URL(address).port, tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === "page");
  const ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map();
  let id = 0, where = "", visited = 0;
  await new Promise(r => { ws.onopen = r; });
  const send = (method, params = {}) => new Promise((yes, no) => { waiting.set(++id, [yes, no]); ws.send(JSON.stringify({ id, method, params })); });
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { const [yes, no] = waiting.get(d.id); waiting.delete(d.id); if (d.error) no(new Error(d.error.message)); else yes(d.result); }
    if (d.method === "Runtime.exceptionThrown") bad.push(where + ": " + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
    if (d.method === "Log.entryAdded" && d.params.entry.level === "error" && !/status of 40[19]|CONNECTION_REFUSED/.test(d.params.entry.text)) bad.push(where + ": " + d.params.entry.text + " " + (d.params.entry.url || ""));
    if (d.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: false });
  };
  const run = async expression => { const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), pause(40000).then(() => { throw new Error(where + ": the page hangs at " + expression.slice(0, 60)); })]); if (r.exceptionDetails) throw new Error(where + ": " + r.exceptionDetails.exception?.description); return r.result.value; };
  for (const m of ["Runtime.enable", "Log.enable", "Page.enable"]) await send(m);
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const visit = to => run(`location.hash = "#/${to}"; (async () => { for (let i = 0; i < 200 && opened.hash !== location.hash; i++) await pause(50); await busy; await pause(250); for (const d of document.querySelectorAll("#page details")) d.open = true; await pause(150); })()`);
  const enter = async (url, name) => {
    where = name + " login";
    await send("Page.navigate", { url });
    for (let i = 0; i < 200 && !await run(`typeof view !== "undefined" && (view === "login" || view === "app")`); i++) await pause(50);
    if (await run(`view === "login"`)) await run(`api("POST", "login", { password: "password1" }).then(() => { location.reload(); })`);
    for (let i = 0; i < 200 && !await run(`typeof opened !== "undefined" && !!opened.page`).catch(() => false); i++) await pause(50);
  };
  const start = async scenario => { const server = mock.serve(0, scenario); await new Promise(r => server.on("listening", r)); return [server, `http://127.0.0.1:${server.address().port}/`]; };
  const stop = server => { server.close(); server.closeAllConnections(); };
  // Every key has a field that writes it; every row of the settings' table has its place; a change on trial
  async function contents() {
    let [server, url] = await start("mesh"), n = 0, loaded = "mesh";
    const done = new Set(), texts = () => run(`[...document.querySelectorAll("#app h2, #app h3, #app button, #page a, #page summary, #page label, #page legend, #page b")].map(e => e.textContent)`).then(all => t => all.some(x => x === t || x.startsWith(t)));
    await enter(url, "fields");
    await run(fs.readFileSync(path.join(__dirname, "inpage.js"), "utf8") + "; 0");
    for (const page of [...FIELDS, "c5 hotspot/p1", "c5 ethernet", "c5 usb", "many usb", "many things"]) {
      where = "fields #/" + page;
      const [other, there] = page.split(" ");
      if (there && other !== loaded) { stop(server); [server, url] = await start(loaded = other); await enter(url, other); await run(fs.readFileSync(path.join(__dirname, "inpage.js"), "utf8") + "; 0"); }
      await visit(there || page);
      const r = await run("tryFields()");
      n += r.done.length;
      r.bad.forEach(x => bad.push(where + ": " + x));
      r.changed.forEach(x => done.add(x));
    }
    for (const k of KEYS) if (!done.has(k) && !(k.startsWith("esp32.wifi[].") && done.has("esp32.wifi[]"))) bad.push("no form writes " + k);
    const table = path.join(__dirname, "../../components/segap_web/SETTINGS.md");
    if (fs.existsSync(table)) for (const line of fs.readFileSync(table, "utf8").split(/\r?\n/)) { const first = /^\| *([^|]+?) *\|/.exec(line)?.[1]; if (first && !/^(Setting|-)/.test(first) && !ROWS.some(r => first.startsWith(r[0]))) bad.push("SETTINGS.md has a row that test/page/keys.js doesn't know: " + first); }
    stop(server);
    let scenario = "mesh";
    [server, url] = await start(scenario);
    await enter(url, scenario);
    for (const [page, want, other = "mesh"] of [...ROWS.map(r => r.slice(1)), ...MORE].sort((a, b) => (a[2] || "mesh").localeCompare(b[2] || "mesh"))) {
      if (other !== scenario) { stop(server); [server, url] = await start(scenario = other); await enter(url, other); }
      where = other + " #/" + page;
      await visit(page);
      await run(`(async () => { for (let i = 0; i < 40 && /Loading/.test(document.querySelector("#page").textContent); i++) await pause(50); })()`);
      const has = await texts();
      for (const t of want) if (!has(t)) bad.push(`${where}: "${t}" isn't there`);
    }
    stop(server);
    // Saved, the bar with its steps, then the question, Keep; somebody else's change in between
    [server, url] = await start("mesh");
    await enter(url, "trial");
    await visit("networks/g2");
    const flow = await run(`(async () => {
      const until = async f => { for (let i = 0; i < 300; i++) { if (f()) return true; await pause(50); } return false; }, bars = () => $("bars").textContent, out = [];
      await cfg.get();
      await api("POST", "network", { id: "fabcdefghi", on: false });                       // somebody else
      const f = document.querySelector("#page form"), name = f.querySelector("[data-key$=name]");
      name.value = "Doors"; name.dispatchEvent(new Event("input", { bubbles: true })); f.requestSubmit();
      if (!await until(() => /taking effect/.test(bars()))) out.push("no bar with steps: " + bars() + f.textContent.slice(-80));
      if (!await until(() => /Keep these settings/.test(bars()))) out.push("no question: " + bars());
      const c = (await api("GET", "config")).config;
      if (c.groups[1].name !== "Doors" || c.groups[2].enabled !== false) out.push("a change was lost: " + f.textContent.slice(-90));
      [...$("bars").querySelectorAll("button")].find(b => b.textContent === "Keep").click();
      if (!await until(() => !bars())) out.push("the bar stays: " + bars());
      return out;
    })()`);
    flow.forEach(x => bad.push("trial: " + x));
    // The password and its QR code; a board's HaLow networks, from the search to what is saved
    const helpers = `const until = async f => { for (let i = 0; i < 300; i++) { if (f()) return true; await pause(50); } return false; }, out = [], page = () => $("page"), press = (text, root = page()) => [...root.querySelectorAll("button")].find(b => b.textContent === text).click(), type = (e, v) => { e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); };`;
    await visit("networks/g1");
    const qr = await run(`(async () => { ${helpers}
      const f = page().querySelector("[name=page]");
      type(f, "wrong"); f.form.requestSubmit();
      if (!await until(() => /Wrong password/.test(page().textContent))) out.push("a wrong password isn't refused");
      type(f, "password1"); f.form.requestSubmit();
      if (!await until(() => page().querySelector(".qr path")?.getAttribute("d").length > 900) || !/secret-g1-1/.test(page().textContent)) out.push("no QR code");
      return out; })()`);
    await visit("usb/u4");
    const scan = await run(`(async () => { ${helpers}
      const over = [...page().querySelectorAll("select")].find(s => [...s.options].some(o => o.value === "asis"));
      over.value = "halow"; over.dispatchEvent(new Event("change", { bubbles: true }));
      press("Search for HaLow networks");
      if (!await until(() => [...page().querySelectorAll("button")].some(b => b.ariaLabel === "Choose Field"))) out.push("no network found");
      else {
        [...page().querySelectorAll("button")].find(b => b.ariaLabel === "Choose Field").click();
        page().querySelector("[data-key='usbLinks[].halow.bases'] input").click();
        type(page().querySelector("[data-key='usbLinks[].halow.password']"), "field-password");
        page().querySelector("[name=job]").form.requestSubmit();
        if (!await until(() => location.hash === "#/usb")) out.push("not saved: " + page().querySelector("form > .msg").textContent);
        const h = (await api("GET", "config")).config.usbLinks[3].halow;
        if (h?.mode !== "sta" || h.ssid !== "Field" || h.bases[0] !== "0E:5E:A1:00:00:77") out.push("saved: " + JSON.stringify(h));
      }
      return out; })()`);
    // A sensor: found, added with a key; a switch. Then automatic updates from the server with its switch, and an install up to the restart
    await visit("things");
    const sensor = await run(`(async () => { ${helpers}
      press("Add a device");
      if (!await until(() => /new, /.test(page().textContent))) return ["the new sensor doesn't appear"];
      [...page().querySelectorAll("a.button")].find(a => a.textContent === "Add").click();
      if (!await until(() => /Add this device/.test(page().textContent))) return ["no form for it"];
      type(page().querySelector("[name=name]"), "Cellar"); type(page().querySelector("[name=fields]"), "temp:f32"); type(page().querySelector("[name=everyMin]"), "15");
      page().querySelector("[name=format]").form.requestSubmit();
      if (!await until(() => /Save device/.test(page().textContent))) out.push("not added: " + page().textContent.slice(-200));
      let d = (await api("GET", "things")).devices.find(x => x.name === "Cellar");
      if (!d?.listed || d.fields !== "temp:f32" || d.everyMin !== 15) out.push("stored: " + JSON.stringify(d));
      location.hash = "#/things/n%3A0e5ea1000052";
      if (!await until(() => /Forget this device/.test(page().textContent) && /Pump/.test(page().textContent))) return [...out, "no page for the pump"];
      press("Make a new key");
      const key = page().querySelector("[name=key]");
      if (!/^[0-9a-f]{32}$/.test(key.value) || key.type !== "text") out.push("no key to see: " + key.type);
      key.form.requestSubmit();
      if (!await until(() => /The key is stored/.test(page().textContent))) out.push("the key isn't stored");
      [...page().querySelectorAll("button")].find(b => b.ariaLabel === "on on").click();
      if (!await until(() => /on: on/.test(page().textContent))) out.push("the pump isn't on");
      return out; })()`);
    await visit("system");
    const update = await run(`(async () => { ${helpers}
      await api("POST", "remote", { on: false }); await pause(100);
      const auto = page().querySelector("[name='esp32.update.auto']");
      say($("said"), ""); auto.value = '"server"'; auto.dispatchEvent(new Event("change", { bubbles: true })); auto.form.requestSubmit();
      if (!await until(() => /Saved/.test($("said").textContent))) out.push("automatic isn't saved: " + auto.form.textContent.slice(-90));
      const u = await api("GET", "updates");
      if (u.auto.mode !== "server" || !u.server.allowed) out.push("automatic: " + JSON.stringify(u.auto) + u.server.allowed);
      await pause(300);
      const b = [...page().querySelectorAll("button")].find(x => /^Install 0.4.1-1 from GitHub/.test(x.ariaLabel));
      b.click();
      if (!await until(() => /Loading SegAP 0.4.1-1, \\d+ %/.test(page().textContent))) out.push("no progress");
      if (!await until(() => view === "wait")) out.push("no restart");
      return out; })()`);
    [...qr, ...scan, ...sensor, ...update].forEach(x => bad.push("flow: " + x));
    stop(server);
    // A new device: the first password, then the next step
    [server, url] = await start("new");
    where = "new";
    await send("Page.navigate", { url });
    const first = await run(`(async () => { for (let i = 0; i < 200 && (typeof view === "undefined" || view !== "first"); i++) await new Promise(r => setTimeout(r, 50)); ${helpers}
      const f = $("first-form");
      type(f.elements.password, "password2"); type(f.elements.again, "password2"); f.requestSubmit();
      if (!await until(() => view === "app" && /Next step: give SegAP internet/.test(page().textContent))) out.push("stays at " + view + ": " + document.body.innerText.slice(0, 200));
      return out; })()`);
    first.forEach(x => bad.push("new device: " + x));
    stop(server);
    return n;
  }
  for (const scenario of scenarios) {
    const [server, url] = await start(scenario);
    for (const width of [320, 1100]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: width < 900 ? 640 : 900, deviceScaleFactor: 1, mobile: width < 900 });
      await enter(url, scenario);
      for (const page of only || VISITS.filter(v => scenario !== "trouble" || !/^(usb.u[14]$|things.)/.test(v))) {
        where = `${scenario} ${width} #/${page}`;
        await visit(page);
        const r = await run(`(() => { const out = []; for (const e of document.querySelectorAll("body *")) { const b = e.getBoundingClientRect(); if (b.width && b.right > innerWidth + 1 && !e.closest(".m-scroll, pre")) out.push(e.tagName + "." + (e.className.baseVal ?? e.className) + " " + Math.round(b.right)); }
          return { wide: document.documentElement.scrollWidth > innerWidth ? document.documentElement.scrollWidth : 0, out: out.slice(0, 4), hash: opened.hash, error: document.querySelector("#page > div > .note.bad")?.textContent || "", size: document.querySelector("#page").textContent.length }; })()`);
        if (r.wide || r.out.length) bad.push(`${where}: wider than the screen (${r.wide}): ${r.out.join(", ")}`);
        if (r.error || r.size < 30 || r.hash !== "#/" + page) bad.push(`${where}: ${r.error || "the page didn't open (" + r.hash + ", " + r.size + ")"}`);
        visited++;
        if (shots) { const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(3600, await run("document.documentElement.scrollHeight")), scale: 1 } }); fs.writeFileSync(path.join(shots, `${scenario}-${width}-${page.replace(/\//g, "_")}.png`), Buffer.from(data, "base64")); }
      }
    }
    stop(server);
  }
  const fields = only ? 0 : await contents();
  await send("Browser.close").catch(() => {});
  ws.close();
  if (browser.exitCode === null) await Promise.race([new Promise(r => browser.on("exit", r)), pause(8000)]);
  browser.kill();
  for (let i = 0; i < 20 && fs.existsSync(home); i++) { await pause(500); try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* its other processes still hold a file */ } }
  const all = [...new Set(bad)];
  for (const b of all) console.log("BAD  " + b);
  console.log(`page in a browser: ${visited} visits at 320 and 1100 px, ${fields} fields tried, ${ROWS.length} rows, ${all.length} bad`);
  process.exit(all.length ? 1 : 0);
}
main().catch(e => { console.log(e.stack || String(e)); process.exit(1); });
