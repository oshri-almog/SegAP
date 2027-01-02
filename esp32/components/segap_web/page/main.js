// The list of all pages on a phone, and the start.
"use strict";
pages.add({
  id: "more", title: "All pages", short: "More", bar: true, icon: "M1.5 2.5h7M1.5 5h7M1.5 7.5h7",
  async open(root) {
    if (live.links?.length) root.append(card("This device", el("nav", { ariaLabel: "This device" }, live.links.map(l => el("a", { href: l.uri }, icon(LINK_ICON), l.title)))));
    for (const g of GROUPS) root.append(card(g, el("nav", { ariaLabel: g }, pages.list.filter(p => p.group === g).map(p => { const why = p.needs?.(live); return el("a", { href: "#/" + p.id, className: why ? "cant" : "", title: why || "" }, icon(p.icon), p.title); }))));
  },
});
wire($("first-form"), async f => { twice(f); await api("POST", "password", { password: f.password.value }); wipe(f); begin(); });
wire($("login-form"), async f => { await api("POST", "login", { password: f.password.value }); wipe(f); begin(); });
$("logout").addEventListener("click", async () => { try { await api("POST", "logout"); } catch { /* then the page asks anyway */ } location.reload(); });
for (const i of document.querySelectorAll("input[type=password]")) { const mark = el("span"); i.replaceWith(mark); mark.replaceWith(secret(i)); }
addEventListener("hashchange", () => { if (view === "app") { scrollTo(0, 0); refresh(); } });
document.addEventListener("visibilitychange", () => { if (!document.hidden && view === "app") refresh(); });
begin();
