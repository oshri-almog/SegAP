#!/usr/bin/python3 -I
"""A stand-in for Tailscale, with no account and no control server: one file, by its name either program of it, or the exit node.

  tailscaled --tun=tailscale0 --statedir=<folder> --socket=<path> ...
  tailscale --socket=<path> up | set | logout | status ...         what segapd runs, with the flags it gives
  exit-node                                                         in the namespace "inet": the other end

It does with the network what the real one does: an interface tailscale0 with an address, table 52 and the rules 5210 to 5270, its
own packets marked, every other packet in a UDP packet to the exit node. The "login" is a file in the state folder, in the form of the real
one (segapd/internal/linux/logins): a new one gives the machine a new ID. Nothing is encrypted. POST /run on the socket runs a command as tailscaled, for tests of what that may do.
"""
import base64, fcntl, http.client, http.server, json, os, random, select, socket, socketserver, struct, subprocess, sys, threading, time, urllib.parse

EXIT, EXIT_AT = "100.101.102.103", ("198.51.100.10", 41641)
NAME = os.path.basename(sys.argv[0])


def tun(name):
    f = os.open("/dev/net/tun", os.O_RDWR)
    fcntl.ioctl(f, 0x400454CA, struct.pack("16sH", name.encode(), 0x1001))  # IFF_TUN | IFF_NO_PI
    return f


def ip(line):
    r = subprocess.run(["ip", *line.split()], capture_output=True, text=True)
    if r.returncode:
        print("ip", line, r.stderr.strip(), flush=True)


def relay(dev, sock, known, heard):
    """Packets of dev go to where their address is known, those of sock into dev. A packet of 1 byte only says "I am here"."""
    while True:
        for f in select.select([dev, sock], [], [])[0]:
            try:
                if f == dev:
                    p = os.read(dev, 4096)
                    to = known(socket.inet_ntoa(p[16:20])) if p[0] >> 4 == 4 else None
                    if to:
                        sock.sendto(p, to)
                else:
                    p, frm = sock.recvfrom(4096)
                    heard(p, frm)
                    if len(p) > 20:
                        os.write(dev, p)
            except OSError as e:
                print("relay:", e, flush=True)


def exit_node():
    dev = tun("ts-exit")
    ip("addr add " + EXIT + "/32 dev ts-exit")
    ip("link set dev ts-exit mtu 1280 up")
    ip("route replace 100.64.0.0/10 dev ts-exit")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(EXIT_AT)
    where = {}

    def heard(p, frm):
        if len(p) > 20:
            where[socket.inet_ntoa(p[12:16])] = frm
        else:
            sock.sendto(b"!", frm)
    relay(dev, sock, where.get, heard)


class Node:
    def __init__(self, args):
        self.file = args["statedir"] + "/tailscaled.state"
        self.seen = 0
        self.url = ""
        self.st = {"id": "", "ip": "", "prefs": {"Hostname": "", "ExitNodeIP": "", "AdvertiseRoutes": None, "CorpDNS": True}}
        try:
            prefs = json.loads(base64.b64decode(json.load(open(self.file))["profile-1ab0"]))
            login = prefs.pop("Config")
            self.st.update(id=login["NodeID"], ip=login["IP"])
            self.st["prefs"].update(prefs)
        except OSError:
            pass
        self.dev = tun(args["tun"])
        ip("link set dev %s mtu 1280 up" % args["tun"])
        for r in "5210 fwmark 0x80000/0xff0000 lookup main", "5230 fwmark 0x80000/0xff0000 lookup default", \
                 "5250 fwmark 0x80000/0xff0000 unreachable", "5270 lookup 52":
            ip("rule del pref " + r.split()[0])
            ip("rule add pref " + r)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setsockopt(socket.SOL_SOCKET, 36, 0x80000)  # SO_MARK
        self.name = args["tun"]
        self.network()
        threading.Thread(target=self.hello, daemon=True).start()
        threading.Thread(target=relay, args=(self.dev, self.sock, lambda _: EXIT_AT, self.heard), daemon=True).start()

    def heard(self, p, frm):
        self.seen = time.monotonic()

    def hello(self):
        while True:
            if self.st["id"]:
                try:
                    self.sock.sendto(b"?", EXIT_AT)
                except OSError as e:
                    print("no way out:", e, flush=True)
            time.sleep(1)

    def network(self):
        ip("-4 addr flush dev " + self.name)
        ip("route flush table 52")
        if self.st["id"]:
            ip("addr add %s/32 dev %s" % (self.st["ip"], self.name))
            ip("route replace 100.64.0.0/10 dev %s table 52" % self.name)
            if self.st["prefs"]["ExitNodeIP"]:
                ip("route replace default dev %s table 52" % self.name)

    def save(self):
        prefs = dict(self.st["prefs"], Config={"NodeID": self.st["id"], "IP": self.st["ip"]})
        table = {"_machinekey": "privkey:" + "0" * 64, "_current-profile": "profile-1ab0", "profile-1ab0": json.dumps(prefs),
                 "_profiles": json.dumps({"1ab0": {"ID": "1ab0", "Key": "profile-1ab0", "NodeID": self.st["id"]}})}
        with open(self.file + ".new", "w") as f:
            json.dump({k: base64.b64encode(v.encode()).decode() for k, v in table.items()}, f)
        os.chmod(self.file + ".new", 0o600)
        os.rename(self.file + ".new", self.file)
        self.network()

    def login(self):
        if not self.st["id"]:
            self.st["id"] = "n%08xCNTRL" % random.getrandbits(32)
            self.st["ip"] = "100.90.%d.%d" % (random.randint(1, 250), random.randint(1, 250))
        self.url = ""
        self.save()

    def status(self):
        p, online = self.st["prefs"], time.monotonic() - self.seen < 4
        exit = {"ID": "nEXIT", "HostName": "office", "DNSName": "office.lab.ts.net.", "TailscaleIPs": [EXIT], "Online": online, "ExitNodeOption": True,
                "ExitNode": p["ExitNodeIP"] == EXIT}
        out = {"Version": "1.106.6", "BackendState": "Running" if self.st["id"] else "NeedsLogin", "AuthURL": self.url,
               "Self": {"ID": self.st["id"], "HostName": p["Hostname"], "DNSName": p["Hostname"] + ".lab.ts.net.",
                        "TailscaleIPs": [self.st["ip"]] if self.st["id"] else None, "PrimaryRoutes": p["AdvertiseRoutes"]}}
        if self.st["id"]:
            out["Peer"] = {"exit": exit}
            if p["ExitNodeIP"] == EXIT:
                out["ExitNodeStatus"] = {"ID": "nEXIT", "Online": online, "TailscaleIPs": [EXIT + "/32"]}
        return out


def daemon(args):
    node = Node(args)

    class H(http.server.BaseHTTPRequestHandler):
        def address_string(self):
            return "local"

        def log_message(self, *_):
            pass

        def answer(self, v):
            data = json.dumps(v).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            path = urllib.parse.urlparse(self.path).path
            self.answer(node.status() if path.endswith("/status") else node.st["prefs"])

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path == "/run":
                r = subprocess.run(["sh", "-c", body.decode()], capture_output=True, text=True, timeout=20)
                return self.answer({"exit": r.returncode, "text": r.stdout + r.stderr})
            want = json.loads(body)
            if "prefs" in want:
                node.st["prefs"].update(want["prefs"])
                node.save()
            if want.get("login") == "key":
                node.login()
            elif want.get("login"):
                node.url = "https://login.example.com/a/%08x" % random.getrandbits(32)
            if want.get("logout"):
                node.st.update(id="", ip="")
                node.save()
            self.answer(node.status())

    class S(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
        daemon_threads = True
    if os.path.exists(args["socket"]):
        os.remove(args["socket"])
    s = S(args["socket"], H)
    os.chmod(args["socket"], 0o666)
    print("the stand-in runs as", os.getuid(), flush=True)
    s.serve_forever()


def ask(sock, method, path, body=None):
    c = http.client.HTTPConnection("local-tailscaled.sock", timeout=30)
    c.sock = socket.socket(socket.AF_UNIX)
    c.sock.settimeout(30)
    c.sock.connect(sock)
    c.request(method, path, body)
    return json.loads(c.getresponse().read())


def cli(words, args):
    what = words[0] if words else ""
    if what == "version":
        return print("1.106.6\n  the lab's stand-in")
    if "help" in args:
        return print('USAGE\n  tailscale %s [flags]\n  --json, --json=false\n  --timeout value\n  --auth-key value\n    \tif it begins with "file:", a path' % what)
    sock, prefs = args["socket"], {}
    for flag, pref in ("hostname", "Hostname"), ("exit-node", "ExitNodeIP"), ("accept-dns", "CorpDNS"), ("advertise-routes", "AdvertiseRoutes"):
        if flag in args:
            prefs[pref] = args[flag]
        elif "reset" in args and flag in ("exit-node", "advertise-routes"):
            prefs[pref] = ""
    if "CorpDNS" in prefs:
        prefs["CorpDNS"] = prefs["CorpDNS"] != "false"
    if "AdvertiseRoutes" in prefs:
        prefs["AdvertiseRoutes"] = prefs["AdvertiseRoutes"].split(",") if prefs["AdvertiseRoutes"] else None
    if what == "run":
        r = ask(sock, "POST", "/run", " ".join(words[1:]))
        sys.stdout.write(r["text"])
        sys.exit(r["exit"])
    if what == "logout":
        return ask(sock, "POST", "/", '{"logout": true}')
    if what == "set":
        return ask(sock, "POST", "/", json.dumps({"prefs": prefs}))
    if what == "up":
        key = args.get("auth-key", "")
        if key.startswith("file:"):
            key = open(key[5:]).read().strip()
        ask(sock, "POST", "/", json.dumps({"prefs": prefs, "login": "key" if key.startswith("tskey-") else "link"}))
        while ask(sock, "GET", "/localapi/v0/status")["BackendState"] != "Running":
            time.sleep(1)
        return None
    print(json.dumps(ask(sock, "GET", "/localapi/v0/status"), indent=1))


args, words = {}, []
for a in sys.argv[1:]:
    if a.startswith("--") and not (words and words[0] == "run"):
        k, _, v = a[2:].partition("=")
        args[k] = v
    else:
        words.append(a)
if NAME == "exit-node":
    exit_node()
elif NAME == "tailscale":
    cli(words, args)
elif "help" in args:
    print("Usage of tailscaled:\n  -statedir string\n  -no-logs-no-support\n")
elif "version" in args:
    print("1.106.6")
else:
    daemon(args)
