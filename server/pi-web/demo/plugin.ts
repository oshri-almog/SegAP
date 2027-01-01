/* `--mode demo`: index.html starts at demo/main.ts, with the strip above the page and a policy that forbids every request but the page's own files. */
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'";

/** [strip]: the file with the strip. */
export function demoPage(strip: string): Plugin {
  const change = (html: string, from: string, to: string) => {
    if (html.split(from).length !== 2) throw new Error(`index.html has no ${from}, or several`);
    return html.replace(from, () => to);
  };
  return {
    name: "segap-demo-page",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        html = change(html, "/src/main.tsx", "/demo/main.ts");
        html = change(html, "<body>", `<body>\n${readFileSync(strip, "utf8")}`);
        html = change(html, "<title>SegAP</title>", '<title>SegAP on a Raspberry Pi: live demo</title>\n    <meta name="description" content="Live demo of SegAP\'s web page on a Raspberry Pi, with fictional networks and devices." />');
        return change(html, '<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
      },
    },
  };
}
