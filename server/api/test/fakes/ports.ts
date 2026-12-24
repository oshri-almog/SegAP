/**
 * Test servers listen on a port the system picks, and tests call them with Node's fetch. fetch refuses the
 * Fetch standard's "bad ports" outright ("bad port", nothing sent), and on Windows the system hands out ports
 * from 1024 up in turn, so a long run can land on one (1719, 5060, 6000, 10080, ...). These helpers never use one.
 */
import net from "node:net";
import type { AddressInfo } from "node:net";

/** The Fetch standard's bad ports (https://fetch.spec.whatwg.org/#port-blocking), as Node's fetch (undici) blocks them. */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Listens [server] on 127.0.0.1 at a system-picked port that fetch accepts (closing and trying again otherwise). */
export async function listenFetchable(server: net.Server): Promise<number> {
  for (let i = 0; i < 50; i++) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const port = (server.address() as AddressInfo).port;
    if (!FETCH_BAD_PORTS.has(port)) return port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  throw new Error("no port that fetch accepts after 50 tries");
}

/** A port that was free a moment ago and that fetch accepts (for a server that listens itself, or a refused port). */
export async function fetchablePort(): Promise<number> {
  const probe = net.createServer();
  const port = await listenFetchable(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}
