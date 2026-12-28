/* The pretend Pi (pi.ts) on Vite's own server, for `npm run dev:mock` and, on the built page, `npm run preview:mock`. */
import type { Connect, Plugin } from "vite";
import { createPi } from "./pi";

export function mockPi(): Plugin {
  const pi = createPi();
  const serve: Connect.NextHandleFunction = (req, res, next) => {
    const path = (req.url ?? "").replace(/\?.*$/, "");
    if (!path.startsWith("/api/")) return next();
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const a = pi.handle(req.method ?? "GET", path, text ? JSON.parse(text) : {}, req.headers["x-requested-with"]);
      res.statusCode = a.status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(a.body));
    });
  };
  return {
    name: "segap-mock-pi",
    configureServer: (server) => void server.middlewares.use(serve),
    configurePreviewServer: (server) => void server.middlewares.use(serve),
  };
}
