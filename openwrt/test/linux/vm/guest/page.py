"""A browser on a host of the lab, for the tests of the web page: real Chromium, real clicks and typing. It keeps running
between the calls. The tests call it as "page <command> ..." (lib.sh).

usage: page.py start | stop            in the namespace of the host whose browser it is; stop ends it
       page.py <command> [argument ...] one step. Exit code 1: it didn't work, with the reason

  open <url>             loads a page
  see <text> [seconds]   waits until the page shows the text (default 15)
  gone <text> [seconds]  waits until it doesn't
  click <name> [nth]     clicks the button, link, tab, switch or choice of that name; the last one if several are
                         visible (that is the one of an open dialog), or the nth
  fill <label> <text>    types into the field of that label, in place of what is in it
  key <key>              Enter or Escape
  text [selector]        what the page shows
  js <expression>        its value
  size <width> <height> [dark]
  shot <file.png>        a picture of the whole page
  complaints             what the page wrote to the console as errors, and what its content policy stopped
"""
import base64, json, os, select, socket, subprocess, sys, time

DOOR = "/run/lab/page"

# The elements a name can mean, and their names as a screen reader would say them.
FIND = """
(() => {
  const seen = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const flat = t => (t || '').replace(/\\s+/g, ' ').trim();
  const labels = e => [...(e.labels || [])].map(l => flat(l.innerText)).concat(flat(e.getAttribute('aria-label')));
  window.labFind = {
    button(name) {
      const all = [...document.querySelectorAll('button, a, summary, [role=button], [role=tab], [role=option], [role=menuitem], input[type=radio], input[type=checkbox]')];
      const named = all.map(e => [e, e.tagName === 'INPUT' ? labels(e) : [flat(e.innerText), flat(e.getAttribute('aria-label'))]]);
      const ok = e => seen(e.tagName === 'INPUT' && e.labels && e.labels[0] || e);
      const exact = named.filter(([e, n]) => n.includes(name) && ok(e));
      const some = exact.length ? exact : named.filter(([e, n]) => n.some(x => x.startsWith(name)) && ok(e));
      return some.map(([e]) => e.tagName === 'INPUT' && !seen(e) || getComputedStyle(e).opacity === '0' ? e.labels[0] : e);
    },
    field(name) {
      const all = [...document.querySelectorAll('input, textarea')].filter(e => seen(e) && !['radio', 'checkbox', 'hidden'].includes(e.type));
      const clean = t => t.replace(/ ?\\*$/, '');
      const exact = all.filter(e => labels(e).map(clean).includes(name));
      return exact.length ? exact : all.filter(e => labels(e).some(x => x.startsWith(name)));
    },
  };
})()
"""


class Browser:
    def __init__(self):
        out_r, out_w = os.pipe()  # what we say: the browser reads it as fd 3
        in_r, in_w = os.pipe()    # what it says: it writes to fd 4

        def fds():
            a, b = os.dup2(out_r, 10), os.dup2(in_w, 11)
            os.dup2(a, 3)
            os.dup2(b, 4)

        self.p = subprocess.Popen(
            ["chromium", "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--ignore-certificate-errors", "--no-first-run",
             "--disable-background-networking", "--disable-component-update", "--disable-extensions", "--hide-scrollbars", "--user-data-dir=/tmp/page-profile",
             "--remote-debugging-pipe", "about:blank"],
            preexec_fn=fds, close_fds=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=open("/run/lab/page-browser.log", "w"))
        os.close(out_r)
        os.close(in_w)
        self.w, self.r, self.buf, self.n = out_w, in_r, b"", 0
        self.bad = []
        target = next(t for t in self.call("Target.getTargets", session=None)["targetInfos"] if t["type"] == "page")
        self.session = self.call("Target.attachToTarget", session=None, targetId=target["targetId"], flatten=True)["sessionId"]
        for d in ("Page", "Runtime", "Log"):
            self.call(d + ".enable")
        self.call("Page.addScriptToEvaluateOnNewDocument", source=FIND)
        self.size(1280, 900)

    def message(self, deadline):
        while b"\0" not in self.buf:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self.r], [], [], left)[0]:
                raise TimeoutError("the browser doesn't answer")
            data = os.read(self.r, 1 << 20)
            if not data:
                raise EOFError("the browser has ended")
            self.buf += data
        line, self.buf = self.buf.split(b"\0", 1)
        m = json.loads(line)
        what, p = m.get("method"), m.get("params", {})
        if what == "Runtime.exceptionThrown":
            d = p["exceptionDetails"]
            self.bad.append("exception: " + d.get("exception", {}).get("description", d["text"]))
        elif what == "Runtime.consoleAPICalled" and p["type"] == "error":
            self.bad.append("console: " + " ".join(str(a.get("value", a.get("description"))) for a in p["args"]))
        elif what == "Log.entryAdded" and p["entry"]["level"] == "error":
            self.bad.append(p["entry"]["source"] + ": " + p["entry"]["text"] + " " + p["entry"].get("url", ""))
        return m

    def call(self, method, session="", **params):
        self.n += 1
        m = {"id": self.n, "method": method, "params": params}
        if session is not None:
            m["sessionId"] = self.session
        os.write(self.w, json.dumps(m).encode() + b"\0")
        end = time.monotonic() + 60
        while True:
            a = self.message(end)
            if a.get("id") == self.n:
                if "error" in a:
                    raise RuntimeError(f"{method}: {a['error']['message']}")
                return a["result"]

    def js(self, text):
        r = self.call("Runtime.evaluate", expression=text, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("exception", {}).get("description", "the script failed"))
        return r["result"].get("value")

    def until(self, seconds, what, test):
        end = time.monotonic() + seconds
        while True:
            try:
                if (v := test()) not in (None, False):
                    return v
            except RuntimeError:
                pass  # the page is being replaced
            if time.monotonic() > end:
                raise AssertionError(f"{what} (after {seconds} s). The page shows: " + self.summary())
            time.sleep(0.15)

    def text(self, selector="body"):
        return self.js(f"(document.querySelector({json.dumps(selector)}) || document.body).innerText") or ""

    def summary(self):
        t = " ".join(self.text().split())
        return t if len(t) < 1500 else t[:500] + " ... " + t[-1000:]

    def shows(self, text):  # (whatever its case: a title may be shown in capitals)
        return " ".join(text.split()).lower() in " ".join(self.text().split()).lower()

    def spot(self, kind, name, nth):
        """The middle of the element; None until it is there, enabled, still, and not under another one."""
        code = f"""(async () => {{
          const all = labFind.{kind}({json.dumps(name)}), e = all[{nth} < 0 ? all.length - 1 : {nth}];
          if (!e || e.disabled || e.getAttribute('aria-disabled') === 'true' || e.dataset.loading || (e.control && e.control.disabled)) return null;
          e.scrollIntoView({{block: 'center'}});
          const box = () => e.getBoundingClientRect(), a = box();
          await new Promise(r => setTimeout(r, 60));
          const b = box(), x = b.x + b.width / 2, y = b.y + b.height / 2, top = document.elementFromPoint(x, y);
          if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) > 0.5 || !top || !(e.contains(top) || top.contains(e))) return null;
          return [x, y];
        }})()"""
        return self.js(code)

    def press(self, kind, name, nth=-1, clicks=1):
        x, y = self.until(15, f"there is no {kind} '{name}' to use", lambda: self.spot(kind, name, nth))
        for t in ("mousePressed", "mouseReleased"):
            self.call("Input.dispatchMouseEvent", type=t, x=x, y=y, button="left", clickCount=clicks)

    def size(self, width, height, scheme="light"):
        self.width, self.height = int(width), int(height)
        self.metrics(self.height)
        self.call("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": scheme}])

    def metrics(self, height):
        self.call("Emulation.setDeviceMetricsOverride", width=self.width, height=height, deviceScaleFactor=1, mobile=self.width < 768)

    def do(self, a):
        what, a = a[0], a[1:]
        if what == "open":
            r = self.call("Page.navigate", url=a[0])
            if r.get("errorText"):
                raise AssertionError(r["errorText"])
        elif what == "see":
            self.until(float(a[1]) if a[1:] else 15, f"the page doesn't show '{a[0]}'", lambda: self.shows(a[0]))
        elif what == "gone":
            self.until(float(a[1]) if a[1:] else 15, f"the page still shows '{a[0]}'", lambda: not self.shows(a[0]))
        elif what == "click":
            self.press("button", a[0], int(a[1]) if a[1:] else -1)
        elif what == "fill":
            self.press("field", a[0], clicks=3)
            self.js("document.activeElement.select && document.activeElement.select()")
            if a[1]:
                self.call("Input.insertText", text=a[1])
            else:
                self.key("Backspace", 8)
        elif what == "key":
            self.key(a[0], {"Enter": 13, "Escape": 27}[a[0]])
        elif what == "text":
            return self.text(*a)
        elif what == "js":
            v = self.js(a[0])
            return v if isinstance(v, str) else json.dumps(v)
        elif what == "size":
            self.size(*a)
        elif what == "shot":
            # In a window as tall as the page, so that what sticks to its lower edge covers nothing.
            time.sleep(0.4)
            tall = max(self.height, min(6000, self.js("document.documentElement.scrollHeight")))
            self.metrics(tall)
            time.sleep(0.4)
            r = self.call("Page.captureScreenshot", format="png")
            open(a[0], "wb").write(base64.b64decode(r["data"]))
            self.metrics(self.height)
        elif what == "complaints":
            self.js("1")
            out, self.bad = self.bad, []
            return "\n".join(out)
        else:
            raise AssertionError("page: what is " + what)
        return ""

    def key(self, name, code):
        for t in ("keyDown", "keyUp"):
            self.call("Input.dispatchKeyEvent", type=t, key=name, code=name, windowsVirtualKeyCode=code, **({"text": "\r"} if name == "Enter" and t == "keyDown" else {}))


def serve():
    b = Browser()
    s = socket.socket(socket.AF_UNIX)
    s.bind(DOOR)
    s.listen()
    while True:
        c, _ = s.accept()
        with c:
            a = json.loads(c.makefile("rb").readline())
            if a == ["stop"]:
                b.p.kill()
                os.unlink(DOOR)
                return
            try:
                answer = [0, b.do(a)]
            except Exception as e:
                answer = [1, f"{type(e).__name__}: {e}"]
            c.sendall(json.dumps(answer).encode() + b"\n")


def main():
    a = sys.argv[1:]
    if a == ["start"]:
        if os.path.exists(DOOR):
            os.unlink(DOOR)
        subprocess.run(["rm", "-rf", "/tmp/page-profile"])
        log = open("/run/lab/page.log", "w")
        p = subprocess.Popen([sys.executable, __file__, "serve"], stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        for _ in range(600):
            if os.path.exists(DOOR):
                return 0
            if p.poll() is not None:
                break
            time.sleep(0.1)
        print("the browser doesn't start: " + open("/run/lab/page.log").read()[-800:] + open("/run/lab/page-browser.log").read()[-800:])
        return 1
    if a == ["serve"]:
        return serve()
    s = socket.socket(socket.AF_UNIX)
    s.connect(DOOR)
    s.sendall(json.dumps(a).encode() + b"\n")
    line = s.makefile("rb").readline()
    if a == ["stop"]:
        return 0
    code, text = json.loads(line)
    if text:
        print(text)
    return code


sys.exit(main())
