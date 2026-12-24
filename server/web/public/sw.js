// SegAP management's service worker: it lets Chrome and Android install the UI as an app. It caches nothing:
// pages, the API and live data always come from the server. Only when the server can't be reached at all does
// it answer a page load itself, with a short "can't reach the server" page instead of the browser's error.
const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>SegAP management</title>
<style>body{font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box}
main{max-width:28rem}h1{font-size:1.25rem}button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:0;background:#1c7ed6;color:#fff}</style>
</head><body><main><h1>Can't reach the SegAP management server</h1>
<p>It is only reachable over Tailscale: check that Tailscale is on, on this device.</p>
<button onclick="location.reload()">Try again</button></main></body></html>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  // Page loads only; everything else (the API, its WebSocket, scripts, images) goes to the network untouched.
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(
      () => new Response(OFFLINE_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } }),
    ),
  );
});
