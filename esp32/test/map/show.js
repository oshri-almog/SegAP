// node test/map/show.js <out.html> [devices] [list] [board]: a page that shows the map with the rig's data and the real styles and CSP, for looking at it
// without a server. list: opens the list. board: opens a board's details.
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { rig, client } = require("./data.js");
const [out, ...more] = process.argv.slice(2), page = path.join(__dirname, "..", "..", "components", "segap_web", "page"), read = f => fs.readFileSync(path.join(page, f), "utf8").replace(/\r\n/g, "\n");
const data = rig(), n = Number(more.find(x => /^\d+$/.test(x)) || 0), own = fs.existsSync(path.join(page, "style.css")) ? read("style.css") : read("index.html").match(/<style>([^]*?)<\/style>/)[1];
for (let i = 0; i < n; i++) data.clients.push(client(10 + i, { rttMs: i * 9, loss: i % 7 ? 0 : 20, rssi: -40 - i }));
const style = own + read("map.css"), script = `${read("map.js")}
const view = mapView(document.getElementById("map"), { actions: n => n.serial ? [{ text: "Manage board", run() {} }] : n.own ? [{ text: "Give fixed IP", run() {} }, { text: "Block", run() {} }] : [] });
view.show(${JSON.stringify(data).replace(/</g, "\\u003c")});
${more.includes("list") ? 'document.querySelectorAll(".m-bar button")[1].click();' : ""}${more.includes("board") ? 'view.select("board:0E5EA1000003");' : ""}`;
const sum = s => `'sha256-${crypto.createHash("sha256").update(s).digest("base64")}'`;
fs.writeFileSync(out, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${sum(script)}; style-src ${sum(style)}"><title>Network map</title><style>${style}</style></head><body><main><div id="map"></div></main><script>${script}</script></body></html>`);
