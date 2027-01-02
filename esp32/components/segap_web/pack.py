# pack.py <index.html> <page_data.c> [<name>, default "page"]: compresses the setup page into a C array (every build system can compile that), and writes
# the Content-Security-Policy that allows exactly its one script and its one style, so that text from outside (a network's name)
# can never run as code. Leaves the file alone when nothing changed.
# parts.json beside index.html names the files that take the place of <!--style--> and <!--script--> in it, in this order.
import base64, gzip, hashlib, json, os, re, sys

source, target = sys.argv[1:3]
name = sys.argv[3] if len(sys.argv) > 3 else "page"
folder = os.path.dirname(os.path.abspath(source))

def read(name):
    return open(os.path.join(folder, name), encoding="utf-8", newline="").read().replace("\r\n", "\n")

html = read(os.path.basename(source))
for tag, names in json.loads(read("parts.json")).items():
    mark = f"<!--{tag}-->"
    if html.count(mark) != (1 if names else 0):
        sys.exit(f"{source}: {mark} has to stand in it once when parts.json names files for it, else not at all")
    html = html.replace(mark, f"<{tag}>\n" + "\n".join(read(n).strip("\n") for n in names) + f"\n</{tag}>")

def allowed(tag):
    found = re.findall(rf"<{tag}>(.*?)</{tag}>", html, re.S)
    if len(found) != 1:
        sys.exit(f"{source}: needs exactly one <{tag}>")
    return "'sha256-" + base64.b64encode(hashlib.sha256(found[0].encode()).digest()).decode() + "'"

policy = (f"default-src 'none'; script-src {allowed('script')}; style-src {allowed('style')}; connect-src 'self'; img-src data:; "
          "form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
data = gzip.compress(html.encode(), 9, mtime=0)
lines = "\n".join("    " + ",".join(map(str, data[i:i + 32])) + "," for i in range(0, len(data), 32))
text = f'''// Made by pack.py from page/{os.path.basename(source)}
{'#include "page_data.h"' if name == 'page' else f'#include <stddef.h>\nextern const char {name}_csp[];\nextern const unsigned char {name}_gz[];\nextern const size_t {name}_gz_size;'}
const char {name}_csp[] = "{policy}";
const unsigned char {name}_gz[] = {{
{lines}
}};
const size_t {name}_gz_size = sizeof {name}_gz;
'''
if not os.path.exists(target) or open(target, encoding="utf-8").read() != text:
    with open(target, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
