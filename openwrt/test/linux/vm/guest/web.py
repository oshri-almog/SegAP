"""A host of the lab: answers http on port 80 with "<its name> <the asker's address>". usage: web.py <name> <address>
/big never ends, for a test that cuts a running download."""
import http.server, sys


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(f"{sys.argv[1]} {self.client_address[0]}\n".encode())
        while self.path == "/big":
            self.wfile.write(b"x" * 1024)


http.server.ThreadingHTTPServer((sys.argv[2], 80), H).serve_forever()
