// What the GUI does, in a real browser: real.sh reads the result out of the page. The password is only this test's.
const out = [];
const say = (name, value) => out.push(`${name}=${value}`);
const post = (path, body) =>
  fetch(path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Requested-With": "segap-ui" }, body: JSON.stringify(body) });
const query = new URLSearchParams(location.search);
const password = query.get("p");
try {
  say("inline-script", document.documentElement.dataset.inline ?? "blocked");
  const el = document.createElement("div");
  el.setAttribute("style", "width: 123px");
  document.body.append(el);
  const sheet = document.createElement("style");
  sheet.textContent = "#out { height: 77px }";
  document.head.append(sheet);
  say("inline-style", `${getComputedStyle(el).width} ${getComputedStyle(document.getElementById("out")).height}`);
  try {
    new Function("return 1")();
    say("eval", "ran");
  } catch {
    say("eval", "blocked");
  }
  say("other-host", await fetch("https://example.com/").then(() => "reached", () => "blocked"));
  say("before", (await (await fetch("/api/session")).json()).state);
  const login = await post("/api/login", { password });
  say("login", `${login.status} ${(await login.json()).state}`);
  say("after", (await (await fetch("/api/session")).json()).state);
  say("cookie-in-script", document.cookie === "" ? "hidden" : "visible");
  say("status", (await post("/api/rpc/status", {})).status);
  const config = await (await post("/api/rpc/config_get", {})).json();
  say("password", config.config.groups[0].password);
  const plain = await fetch("/api/rpc/status", { method: "POST", body: "{}" });
  say("no-header", plain.status);
  if (!query.has("stay")) {
    say("logout", (await post("/api/logout", {})).status);
    say("end", (await (await fetch("/api/session")).json()).state);
  }
} catch (e) {
  say("failed", e);
}
document.getElementById("out").textContent = out.join("\n");
