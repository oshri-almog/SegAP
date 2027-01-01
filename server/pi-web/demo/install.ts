/*
 * The public demo (https://oshri-almog.github.io/SegAP/raspberry-pi/): the pretend Pi inside the page answers in place of the
 * network, and the strip above the page. Nothing leaves the browser; changes stand in sessionStorage and end with the tab.
 */
import "./strip.css";
import { PASSWORD, SETUP_CODE } from "../mock/pi";
import { LOGIN_LINK, type Scenario, isScenario } from "../mock/world";
import type { Json, Session } from "../src/types";
import { type Kept, SITUATIONS, demoPi } from "./pi";

const KEY = "segap-pi-demo-1";

function stored(): Kept | null {
  try {
    const k = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Kept | null;
    return k && isScenario(k.scenario) ? k : null;
  } catch {
    return null;
  }
}
const begin = (scenario: Scenario): Kept => ({ scenario, start: Date.now(), calls: [] });
/** Another beginning is stored: an answer that is still on its way must not put the old one in its place. */
let leaving = false;
function store(k: Kept) {
  if (leaving) return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(k));
  } catch {
    // then a reload starts again
  }
}

let pi = demoPi(begin("usbport"));
try {
  const k = stored();
  if (k) pi = demoPi(k);
} catch {
  // kept by an older demo
}
store(pi.kept);

/* ---- in place of the network */

const network = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
  if (!path.startsWith("/api/")) return network(input, init);
  await new Promise((r) => setTimeout(r, 40 + Math.random() * 90));
  const a = pi.handle(init?.method ?? "GET", path, JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Json);
  store(pi.kept);
  paint();
  if (a.status === 0) throw new TypeError("no answer");
  return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
};

/** Links that would lead to made-up addresses. */
document.addEventListener(
  "click",
  (ev) => {
    const a = (ev.target as Element).closest?.<HTMLAnchorElement>("a[href]");
    if (!a || a.closest("#demo")) return;
    if (a.href === LOGIN_LINK) {
      // signing in to Tailscale: the next answer says that it worked
      ev.preventDefault();
      const status = pi.handle("POST", "/api/rpc/status", {}).body as { groups: { id: string; ts?: { hostname: string } }[] };
      let text: Element | null = a; // the text beside the link names the device
      while (text && !/"segap-[^"]+"/.test(text.textContent)) text = text.parentElement;
      const host = /"(segap-[^"]+)"/.exec(text?.textContent ?? "")?.[1];
      const network = status.groups.find((g) => g.ts?.hostname === host);
      if (network) pi.handle("POST", "/api/rpc/ts_auth_key", { id: network.id, key: "tskey-demo" });
      store(pi.kept);
    } else if (a.hostname.endsWith(".example.ts.net")) {
      ev.preventDefault();
      window.open(new URL("../", location.href.replace(/#.*/, "")), "_blank", "noopener");
    } else if (/^(10|192\.168)\.[\d.]+$/.test(a.hostname)) {
      ev.preventDefault(); // the Pi's page at another address is this page
    }
  },
  true,
);

/* ---- the strip */

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const choice = byId<HTMLSelectElement>("demo-scenario");
const hint = byId("demo-hint");
for (const [value, textContent] of Object.entries(SITUATIONS)) choice.append(Object.assign(document.createElement("option"), { value, textContent }));

const HINTS: Partial<Record<Scenario, string>> = {
  builtin: "The built-in Wi-Fi can run one network. More need a USB Wi-Fi adapter.",
  unsure: "Change something and save it. The Pi then says that something is wrong, and you decide: keep the change or roll it back.",
  undone: "Change something and save it. The Pi then finds that its connection is gone, and undoes the change within seconds.",
};

function paint() {
  const { state } = pi.handle("GET", "/api/session", {}).body as Session;
  const own = pi.kept.calls.some((c) => c.path === "/api/password" || c.path === "/api/setup");
  const text =
    state === "setup"
      ? `The setup code is ${SETUP_CODE}. Choose any password with 10 characters or more, for example ${PASSWORD}. Don't use a real one.`
      : state === "login"
        ? own ? 'The password is the one you chose here. "Reset" starts again without it.' : `The password is ${PASSWORD}`
        : (HINTS[pi.kept.scenario] ?? "");
  if (hint.textContent !== text) hint.textContent = text;
  choice.value = pi.kept.scenario;
}
function again(scenario: Scenario) {
  store(begin(scenario));
  leaving = true;
  history.replaceState(null, "", location.pathname);
  location.reload();
}
choice.addEventListener("change", () => again(choice.value as Scenario));
byId("demo-reset").addEventListener("click", () => again(pi.kept.scenario));

const strip = byId("demo");
const place = () => document.documentElement.style.setProperty("--demo-top", `${Math.max(0, strip.offsetHeight - window.scrollY)}px`);
window.addEventListener("scroll", place, { passive: true });
new ResizeObserver(place).observe(strip);
place();
paint();
