// The page's API for move.sh, on the old server and on the board; settings in the environment, one JSON line as the answer.
//   DO=seed   the first data of the old server: a site, a stored key, one code for each simulated device
//   DO=look   what there is: devices, those online, units, sites
//   DO=site   one more site, NAME
//   DO=login  a login of an admin who was changed (PW); the HTTP code
const base = `http://${process.env.AT}/api/v1`;
const head = { "x-requested-with": "segap-ui" };
const call = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { ...head, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const sid = r.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("segap_sid="));
  if (sid) head.cookie = sid;
  const json = await r.json().catch(() => ({}));
  if (!r.ok && process.env.DO !== "login") throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(json)}`);
  return { status: r.status, json };
};
const say = (o) => console.log(JSON.stringify(o));

const login = await call("POST", "/auth/login", { username: "anna", password: process.env.PW });
switch (process.env.DO) {
  case "login": say({ status: login.status }); break;
  case "site": say((await call("POST", "/sites", { name: process.env.NAME })).json); break;
  case "seed": {
    await call("POST", "/sites", { name: "before the move" });
    await call("PUT", "/tailscale/credentials/authkey", { key: "tskey-auth-madeUpForThisTest-madeUpForThisTest0000" });
    const codes = [];
    for (const kind of ["device", "router", "router"]) codes.push((await call("POST", "/enrollments", { kind, name: `made-up ${codes.length + 1}`, hours: 1 })).json.code);
    say({ codes });
    break;
  }
  case "look": {
    const { devices } = (await call("GET", "/devices")).json;
    const { nodes } = (await call("GET", "/nodes")).json;
    const { sites } = (await call("GET", "/sites")).json;
    // a unit's login, which is stored encrypted
    if (process.env.UNIT_LOGIN) await call("PATCH", `/nodes/${nodes[0].id}`, { credentials: { user: "admin", pass: "made-up-unit-password" } });
    say({ devices: devices.length, online: devices.filter((d) => d.online).length, nodes: nodes.length, sites: sites.map((s) => s.name).sort() });
    break;
  }
}
