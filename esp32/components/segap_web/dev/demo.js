// node dev/demo.js <folder>: the public demo of the setup page (https://oshri-almog.github.io/SegAP/esp32-p4/) as one index.html. It is the real page with the
// pretended device of device.js inside it (demo/inpage.js) and a strip above it (demo/strip.*). It needs no server, and its Content-Security-Policy
// forbids every request.
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { page } = require("./mock.js");
const read = name => fs.readFileSync(path.join(__dirname, name), "utf8").replace(/\r\n/g, "\n");
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" rx="2" fill="#1b63c6"/><path d="M2 4.6a4.2 4.2 0 0 1 6 0M3.3 6a2.4 2.4 0 0 1 3.4 0" stroke="#fff" fill="none" stroke-linecap="round"/><circle cx="5" cy="7.5" r=".7" fill="#fff"/></svg>`;

function build() {
  const script = `<script>\n(() => {\n"use strict";\nconst module = {};\n{\n${read("device.js")}}\nconst { make } = module.exports;\n${read("demo/inpage.js")}})();\n</script>`;
  const put = (html, mark, text) => { if (html.split(mark).length !== 2) throw new Error("the page has no " + mark + ", or several"); return html.replace(mark, () => text); };
  let html = put(page(), "</head>", `<style>\n${read("demo/strip.css")}</style>\n</head>`);
  html = put(html, "<body>", `<body>\n${read("demo/strip.html")}${script}`);
  html = put(html, "<title>SegAP setup</title>", `<title>SegAP for ESP32-P4: live demo</title>\n<meta name="description" content="Live demo of SegAP's setup page for ESP32-P4 boards, with a fictional device.">\n<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(ICON)}">`);
  const hashes = tag => [...html.matchAll(new RegExp(`<${tag}>([^]*?)</${tag}>`, "g"))].map(m => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`).join(" ");
  return put(html, `<meta charset="utf-8">`, `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hashes("script")}; style-src ${hashes("style")}; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">`);
}
module.exports = { build };
if (require.main === module) {
  const to = process.argv[2];
  if (!to) { console.error("node dev/demo.js <folder>"); process.exit(1); }
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(to, "index.html"), build());
  console.log(`${path.join(to, "index.html")}: ${fs.statSync(path.join(to, "index.html")).size} bytes`);
}
