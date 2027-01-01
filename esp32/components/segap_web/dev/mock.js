// node dev/mock.js [port] [scenario]: the setup page with a pretended SegAP, for working on page/. The tests (esp32/test/page) use it too.
// Scenarios: mesh (default: four boards, two give internet, two carry networks), ready (one board), new (first use), away (new, but not on the
// hotspot), offline, trouble (safe mode, crash, failed settings, trial firmware), locked (a board refuses the login), many (50 devices, a network on the main USB port), c5 (a radio with
// 5 GHz that carries several networks; every port is an uplink).
// The password is "password1". What the device answers stands in device.js.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const { make, clone } = require("./device.js"), PAGE = path.join(__dirname, "..", "page");
const read = name => fs.readFileSync(path.join(PAGE, name), "utf8").replace(/\r\n/g, "\n");

// As pack.py joins it
function page() {
  let html = read("index.html");
  for (const [tag, names] of Object.entries(JSON.parse(read("parts.json")))) html = html.replace(`<!--${tag}-->`, () => `<${tag}>\n${names.map(n => read(n).replace(/^\n+|\n+$/g, "")).join("\n")}\n</${tag}>`);
  return html;
}
const hash = (html, tag) => "'sha256-" + crypto.createHash("sha256").update(html.match(new RegExp(`<${tag}>([^]*?)</${tag}>`))[1]).digest("base64") + "'";
const script = () => page().match(/<script>([^]*?)<\/script>/)[1];

function serve(port, scenario) {
  const device = make(scenario);
  return http.createServer((q, r) => {
    const url = new URL(q.url, "http://x"), parts = [];
    q.on("data", d => parts.push(d));
    q.on("end", () => {
      if (url.pathname === "/") {
        const html = page();
        r.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": `default-src 'none'; script-src ${hash(html, "script")}; style-src ${hash(html, "style")}; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'` });
        return r.end(html);
      }
      if (!url.pathname.startsWith("/api/v1/")) { r.writeHead(404); return r.end(); }
      const what = q.method + " " + url.pathname.slice(8);
      let b = {};
      if (what !== "POST firmware") try { b = JSON.parse(Buffer.concat(parts).toString() || "{}"); } catch { /* {} */ }
      const a = q.method !== "GET" && q.headers["x-requested-with"] !== "segap" ? { status: 403, body: { error: { code: "forbidden", message: "Send the header X-Requested-With: segap" } } } : device.call(what, Object.fromEntries(url.searchParams), b, q.headers.cookie);
      r.writeHead(a.status || 200, { "Content-Type": a.text ? "text/plain; charset=utf-8" : "application/json", "Cache-Control": "no-store", ...(a.cookie ? { "Set-Cookie": a.cookie } : {}) });
      r.end(a.text || JSON.stringify(a.body));
    });
  }).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/ (${scenario})`));
}
module.exports = { make, page, script, serve, clone };
if (require.main === module) serve(Number(process.argv[2] || 8099), process.argv[3] || "mesh");
