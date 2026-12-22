/**
 * Registers the service worker (public/sw.js) that makes the UI installable as an app. Production builds in a
 * secure context only (HTTPS, or localhost): the Vite dev server serves no sw.js, and browsers refuse it over
 * plain HTTP anyway. A failure only means the UI can't be installed; the page works the same.
 *
 * Not on a loopback name: that is the local console on the Docker host (or a server tried out on this computer).
 * The worker's page for an unreachable server says the server is only reachable over Tailscale, which is wrong
 * there once the console is stopped, so none is registered, and one left from an earlier visit is removed.
 */
export function registerServiceWorker(win: Window = window, prod: boolean = import.meta.env.PROD): boolean {
  if (!prod || !win.isSecureContext || !("serviceWorker" in win.navigator)) return false;
  if (isLoopbackHost(win.location?.hostname ?? "")) {
    const sw = win.navigator.serviceWorker;
    if (typeof sw.getRegistrations === "function") {
      sw.getRegistrations()
        .then((regs) => regs.forEach((r) => void r.unregister().catch(() => undefined)))
        .catch(() => undefined);
    }
    return false;
  }
  win.navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  return true;
}

/** The names the local console is opened as (it refuses any other Host). `location.hostname` keeps IPv6 brackets. */
export function isLoopbackHost(hostname: string): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(hostname);
}
