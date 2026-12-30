# pack.py <index.html> <page_data.c>: compresses the setup page into a C array (every build system can compile that), and writes
# the Content-Security-Policy that allows exactly its one script and its one style, so that text from outside (a network's name)
# can never run as code. Leaves the file alone when nothing changed.
import base64, gzip, hashlib, os, re, sys

source, target = sys.argv[1:]
html = open(source, encoding="utf-8", newline="").read().replace("\r\n", "\n")

def allowed(tag):
    found = re.findall(rf"<{tag}>(.*?)</{tag}>", html, re.S)
    if len(found) != 1:
        sys.exit(f"{source}: needs exactly one <{tag}>")
    return "'sha256-" + base64.b64encode(hashlib.sha256(found[0].encode()).digest()).decode() + "'"

policy = (f"default-src 'none'; script-src {allowed('script')}; style-src {allowed('style')}; connect-src 'self'; img-src data:; "
          "form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
data = gzip.compress(html.encode(), 9, mtime=0)
lines = "\n".join("    " + ",".join(map(str, data[i:i + 32])) + "," for i in range(0, len(data), 32))
text = f'''// Made by pack.py from page/index.html
#include "page_data.h"
const char page_csp[] = "{policy}";
const unsigned char page_gz[] = {{
{lines}
}};
const size_t page_gz_size = sizeof page_gz;
'''
if not os.path.exists(target) or open(target, encoding="utf-8").read() != text:
    with open(target, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
