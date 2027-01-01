/*
 * The pretend Pi (pi.ts) on Vite's own server, for `npm run dev:mock` and, on the built page, `npm run preview:mock`.
 * /mock lists its scenarios; opening one starts the Pi anew in that state.
 */
import type { Connect, Plugin } from "vite";
import { createPi } from "./pi";
import { SCENARIOS, isScenario } from "./world";

const list = () =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Pretend Pi</title><h1>Pretend Pi</h1><ul>${Object.entries(SCENARIOS)
    .map(([key, name]) => `<li><a href="/mock?scenario=${key}">${name}</a> (${key})</li>`)
    .join("")}</ul>`;

/** segapd's own rules for the browser (internal/web): what the built page may load and do. */
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function mockPi(): Plugin {
  let pi = createPi();
  const serve: Connect.NextHandleFunction = (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://pi");
    if (url.pathname === "/mock") {
      const scenario = url.searchParams.get("scenario");
      if (!isScenario(scenario)) {
        res.setHeader("Content-Type", "text/html");
        return void res.end(list());
      }
      pi = createPi({ scenario });
      res.statusCode = 302;
      res.setHeader("Location", `/${url.searchParams.get("page") ? `#/${url.searchParams.get("page")}` : ""}`);
      return void res.end();
    }
    if (!url.pathname.startsWith("/api/")) return next();
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const a = pi.handle(req.method ?? "GET", url.pathname, text ? JSON.parse(text) : {}, req.headers["x-requested-with"]);
      if (a.status === 0) return void res.destroy(); // no answer
      res.statusCode = a.status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(a.body));
    });
  };
  return {
    name: "segap-mock-pi",
    configureServer: (server) => void server.middlewares.use(serve),
    configurePreviewServer: (server) => {
      server.middlewares.use((_req, res, next) => {
        res.setHeader("Content-Security-Policy", CSP);
        next();
      });
      server.middlewares.use(serve);
    },
  };
}
