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
 *
 * With the package (MGMT_INSTALL=deb) it is an ordinary user's process beside a tailscaled of the same user, which gives
 * that user the same rights as root. There it also keeps the page published on port 443 (tailscale/page.ts):
 *
 * MGMT_HOST              the server's loopback address (funnel.ts backendHost; default: 127.0.0.1)
 * TSH_PAGE_PORT          the server's port there (default: MGMT_PORT or 8080 with MGMT_INSTALL=deb, else 0: off,
 *                        because containerboot does it)
 */
import { unlinkSync } from "node:fs";
import { installProcessHandlers } from "../background.js";
import { backendHost } from "../tailscale/funnel.js";
import { createHelperServer, createPagePublisher } from "../tailscale/helper.js";
import { LocalApi } from "../tailscale/localapi.js";
import { redactSecrets } from "../tailscale/types.js";

const tailscaled = process.env.TSH_TAILSCALED_SOCKET || "/var/run/tailscale/tailscaled.sock";
const listen = process.env.TSH_LISTEN || "/run/segap-tshelper/helper.sock";

// not through config.ts: it would load all of the server's schemas into this small process
const deb = process.env.MGMT_INSTALL === "deb";
const pagePort = Number(process.env.TSH_PAGE_PORT || (deb ? process.env.MGMT_PORT || 8080 : 0));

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

const local = new LocalApi({ socketPath: tailscaled });
const server = createHelperServer({ local, log: line, backendHost: backendHost(process.env), ...(deb ? { tailscaled: "the server's Tailscale" } : {}) });
server.on("error", (err) => {
  line(`tshelper cannot listen on ${listen}: ${err.message}`);
  process.exit(1);
});
// 0666: the directory around it decides who gets in (root and the node group)
server.listen({ path: listen, readableAll: true, writableAll: true }, () => {
  line(`tshelper uid=${process.getuid?.() ?? "?"} listening on ${listen}; tailscaled at ${tailscaled}`);
});

if (pagePort > 0) {
  const publish = createPagePublisher({ local, backendPort: pagePort, backendHost: backendHost(process.env), log: line });
  const rounds = async () => {
    await publish();
    setTimeout(() => void rounds(), 10_000).unref();
  };
  void rounds();
}

function shutdown(signal: string) {
  line(`tshelper stopping (${signal})`);
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // a key login can take 30 s; Docker would kill the process after 10 s anyway
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
