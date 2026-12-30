package web

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// file is one file of the GUI. The package's build script puts a .gz beside each; one of the two is enough.
type file struct {
	kind    string // Content-Type
	etag    string
	raw, gz []byte
	forever bool // its name has a hash of its content
}

var kinds = map[string]string{
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
	".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json",
	".txt": "text/plain; charset=utf-8",
}

// hashed: Vite's names, index-DCXsGHnH.js.
var hashed = regexp.MustCompile(`^/assets/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$`)

// load reads the GUI's files. A request can only name one of them: no path of it ever reaches a file system.
func load(root fs.FS) (map[string]*file, error) {
	files := map[string]*file{}
	err := fs.WalkDir(root, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(root, p)
		if err != nil {
			return err
		}
		name, packed := strings.CutSuffix("/"+p, ".gz")
		f := files[name]
		if f == nil {
			f = &file{kind: kinds[path.Ext(name)], forever: hashed.MatchString(name)}
			if f.kind == "" {
				f.kind = "application/octet-stream"
			}
			files[name] = f
		}
		if packed {
			f.gz = data
		} else {
			f.raw = data
		}
		return nil
	})
	for _, f := range files {
		content := f.raw
		if content == nil {
			content = f.gz
		}
		h := sha256.Sum256(content)
		f.etag = `"` + hex.EncodeToString(h[:8]) + `"`
	}
	return files, err
}

// page answers with a file of the GUI. The GUI has addresses of its own: a path that is no file is its index.
func (s *Server) page(w http.ResponseWriter, r *http.Request, p string) {
	h := w.Header()
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(writeTime))
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		readRest(w, r)
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	f := s.files[p]
	if f == nil && (p == "/assets" || strings.HasPrefix(p, "/assets/")) {
		// After an upgrade an open page asks for files of before: the index in their place would look like a broken script.
		h.Set("Cache-Control", "no-store")
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if f == nil {
		f = s.files["/index.html"]
	}
	if f == nil {
		f = notBuiltIn
	}
	h.Set("Content-Type", f.kind)
	h.Set("Vary", "Accept-Encoding")
	h.Set("Cache-Control", "no-cache")
	if f.forever {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	if f.etag != "" {
		h.Set("ETag", f.etag)
		if strings.Contains(r.Header.Get("If-None-Match"), f.etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	body := f.raw
	if f.gz != nil && (takesGzip(r) || body == nil) {
		body = f.gz
		if takesGzip(r) {
			h.Set("Content-Encoding", "gzip")
		} else if body = unpack(f.gz); body == nil {
			http.Error(w, "this file is damaged", http.StatusInternalServerError)
			return
		}
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(body)
	}
}

func takesGzip(r *http.Request) bool {
	for _, e := range strings.Split(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
		name, q, _ := strings.Cut(strings.TrimSpace(e), ";")
		if strings.EqualFold(strings.TrimSpace(name), "gzip") {
			v := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(q), "q="))
			return v == "" || strings.Trim(v, "0.") != ""
		}
	}
	return false
}

func unpack(gz []byte) []byte {
	r, err := gzip.NewReader(bytes.NewReader(gz))
	if err != nil {
		return nil
	}
	data, err := io.ReadAll(r)
	if err != nil {
		return nil
	}
	return data
}

// notBuiltIn is the page of a program built without the tag webui.
var notBuiltIn = &file{kind: "text/html; charset=utf-8", raw: []byte(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>SegAP</title></head>
<body>
<h1>SegAP runs, but its web page isn't built in</h1>
<p>This segapd was built without the web page. Install SegAP's package, or use the command line: <code>sudo segapd ctl status</code></p>
</body>
</html>
`)}
