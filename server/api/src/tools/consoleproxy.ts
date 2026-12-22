/*
 * The local console's forwarder: docker-compose.yml's `console` service (profile "console", off by default) runs
 * it from the server image and publishes its port on the Docker host's loopback only:
 *
 *   node api/dist/tools/consoleproxy.js <host> <port> [listen port, default 8081]
 *
 * It listens on 0.0.0.0 and pipes each TCP connection to <host>:<port> (the server's local console listener in
 * the netns namespace), closing both sides on an error. It reads nothing: the server checks the Host name and
 * the console code itself (localConsole.ts).
 */
import net from "node:net";

const [host, portArg, listenArg] = process.argv.slice(2);
const port = Number(portArg);
const listenPort = listenArg === undefined ? 8081 : Number(listenArg);
const isPort = (n: number, min: number) => Number.isInteger(n) && n >= min && n <= 65535;
if (!host || !isPort(port, 1) || !isPort(listenPort, 0)) {
  console.error("usage: node api/dist/tools/consoleproxy.js <host> <port> [listen port]");
  process.exit(2);
}

const line = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
// one line per kind of failure and minute: a browser retries often
const told = new Map<string, number>();
const tell = (what: string) => {
  const t = Date.now();
  if (t - (told.get(what) ?? 0) < 60_000) return;
  told.set(what, t);
  line(`console proxy: ${host}:${port} ${what} (is the server running with MGMT_LOCAL_PORT set?)`);
};

const server = net.createServer({ allowHalfOpen: true }, (client) => {
  const upstream = net.connect({ host, port, allowHalfOpen: true });
  const end = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", end);
  upstream.on("error", (err: NodeJS.ErrnoException) => {
    tell(`not answering (${err.code ?? err.message})`);
    end();
  });
  client.on("close", end);
  upstream.on("close", end);
  client.pipe(upstream).pipe(client);
});
server.on("error", (err) => {
  line(`console proxy cannot listen on port ${listenPort}: ${err.message}`);
  process.exit(1);
});
server.listen(listenPort, "0.0.0.0", () => {
  line(`console proxy listening on 0.0.0.0:${(server.address() as net.AddressInfo).port}, forwarding to ${host}:${port}`);
});

// Docker stops the container with SIGTERM; node as PID 1 would otherwise wait for the 10 s kill
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    line(`console proxy stopping (${sig})`);
    process.exit(0);
  });
}
