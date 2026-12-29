# pack.py <index.html> <index.html.gz> <page_csp.h>: compresses the setup page, and writes the Content-Security-Policy that
# allows exactly its one script and its one style, so that text from outside (a network's name) can never run as code.
import base64, gzip, hashlib, re, sys

source, packed, header = sys.argv[1:]
html = open(source, encoding="utf-8", newline="").read().replace("\r\n", "\n")

def allowed(tag):
    found = re.findall(rf"<{tag}>(.*?)</{tag}>", html, re.S)
    if len(found) != 1:
        sys.exit(f"{source}: needs exactly one <{tag}>")
    return "'sha256-" + base64.b64encode(hashlib.sha256(found[0].encode()).digest()).decode() + "'"

policy = (f"default-src 'none'; script-src {allowed('script')}; style-src {allowed('style')}; connect-src 'self'; img-src data:; "
          "form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
with open(packed, "wb") as f:
    f.write(gzip.compress(html.encode(), 9, mtime=0))
with open(header, "w", encoding="utf-8", newline="\n") as f:
    f.write(f'#pragma once\n#define PAGE_CSP "{policy}"\n')
