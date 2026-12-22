/*
 * tshelper: the root helper that is the only part of SegAP allowed to change Tailscale (see
 * tailscale/helper.ts for what it offers). docker-compose.yml runs it from the server image as uid 0, with no
 * network, no capabilities and a read-only filesystem:
 *
 *   node api/dist/tools/tshelper.js
 *
 * TSH_TAILSCALED_SOCKET  tailscaled's socket (default /var/run/tailscale/tailscaled.sock, the tailscale-sock volume)
 * TSH_LISTEN             the helper's socket (default /run/segap-tshelper/helper.sock, the tshelper-sock volume;
 *                        the image makes that directory root:node 0750, so only root and the server get in)
 */
import { unlinkSync } from "node:fs";
import { installProcessHandlers } from "../background.js";
import { createHelperServer } from "../tailscale/helper.js";
import { LocalApi } from "../tailscale/localapi.js";
import { redactSecrets } from "../tailscale/types.js";

const tailscaled = process.env.TSH_TAILSCALED_SOCKET || "/var/run/tailscale/tailscaled.sock";
const listen = process.env.TSH_LISTEN || "/run/segap-tshelper/helper.sock";

const line = (s: string) => console.log(`${new Date().toISOString()} ${redactSecrets(s)}`);
const errText = (o: unknown) => {
  const e = (o as { err?: unknown } | null)?.err ?? o;
  return e instanceof Error ? e.message : String(e);
};
installProcessHandlers(() => ({
  warn: (o, msg) => line(`${msg ?? "warning"}: ${errText(o)}`),
  error: (o, msg) => line(`${msg ?? "error"}: ${errText(o)}`),
}));

// a socket left over from a previous run would make listen() fail with EADDRINUSE (named pipes have no file)
if (!listen.startsWith("\\\\.\\pipe\\")) {
  try {
    unlinkSync(listen);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

const server = createHelperServer({ local: new LocalApi({ socketPath: tailscaled }), log: line });
server.on("error", (err) => {
  line(`tshelper cannot listen on ${listen}: ${err.message}`);
  process.exit(1);
});
// 0666: the directory around it decides who gets in (root and the node group)
server.listen({ path: listen, readableAll: true, writableAll: true }, () => {
  line(`tshelper uid=${process.getuid?.() ?? "?"} listening on ${listen}; tailscaled at ${tailscaled}`);
});

function shutdown(signal: string) {
  line(`tshelper stopping (${signal})`);
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // a key login can take 30 s; Docker would kill the process after 10 s anyway
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
