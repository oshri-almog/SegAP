package mgmt

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// Firmware images from the server (server/PROTOCOL.md "Firmware images from the server", cap node.blob): the server
// hands an image over in pieces (node.blob.put), then has segapd upload it to a unit (node.http with bodyBlob, the
// signed POST /api/ota of HaLowRouter 1.10). At most 2 images of 8 MiB, in /tmp (SegAP storage on a router with little
// RAM: RouterHost.BlobDir), dropped 15 minutes after their last piece or use and when segapd starts.

// Blob limits.
const (
	MaxBlobs     = 2
	MaxBlobSize  = 8 << 20
	MaxBlobPiece = 196608
	BlobIdle     = 15 * time.Minute
	// maxBlobTimeout is node.http's limit for an upload with bodyBlob.
	maxBlobTimeout = 300 * time.Second
	// DefaultBlobDir is where images go when the host doesn't choose (tests, a host without BlobPlacer).
	DefaultBlobDir = "/tmp/segap-blobs"
)

var (
	idRe       = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,64}$`)
	sha256Re   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	fieldRe    = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	filenameRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
)

// BlobPlacer is a Host that chooses where images are kept: RouterHost.
type BlobPlacer interface {
	// BlobDir is the folder for a new image of size bytes, or an error (*OpError) when there is no room. pending: the
	// bytes the images already held still have to write, by folder (their files grow yet: room the check must keep).
	BlobDir(size int64, pending map[string]int64) (string, error)
	// BlobDirs are every folder BlobDir may choose: emptied when segapd starts.
	BlobDirs() []string
}

type blob struct {
	id       string
	size     int64
	sha      string
	path     string
	received int64
	hash     hash.Hash
	complete bool
	last     time.Time
	users    int
}

// BlobStore holds the images.
type BlobStore struct {
	// Dir is the folder for a new image of size bytes (pending: as BlobPlacer.BlobDir's).
	Dir func(size int64, pending map[string]int64) (string, error)
	Now func() time.Time

	mu    sync.Mutex
	blobs map[string]*blob
}

func (s *BlobStore) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// blobFile is an image's file: its id in hex, one file per id (ids may hold "." and ":").
func blobFile(dir, id string) string {
	return filepath.Join(dir, "blob-"+hex.EncodeToString([]byte(id)))
}

// Reset forgets every image and empties dirs (segapd starts).
func (s *BlobStore) Reset(dirs []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.blobs = map[string]*blob{}
	for _, d := range dirs {
		if d != "" && d != "/" {
			_ = os.RemoveAll(d)
		}
	}
}

// Sweep drops the images nothing used for BlobIdle.
func (s *BlobStore) Sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for id, b := range s.blobs {
		if b.users == 0 && now.Sub(b.last) >= BlobIdle {
			s.dropLocked(id)
		}
	}
}

func (s *BlobStore) dropLocked(id string) bool {
	b := s.blobs[id]
	if b == nil {
		return false
	}
	delete(s.blobs, id)
	_ = os.Remove(b.path)
	return true
}

// Drop is node.blob.drop.
func (s *BlobStore) Drop(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dropLocked(id)
}

// Len is the number of images held.
func (s *BlobStore) Len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.blobs)
}

// BlobPut is node.blob.put's args.
type BlobPut struct {
	ID     string
	Size   int64
	SHA256 string
	Offset int64
	Data   []byte
}

// ParseBlobPut reads node.blob.put's args.
func ParseBlobPut(a map[string]json.RawMessage) (*BlobPut, error) {
	p := &BlobPut{}
	if json.Unmarshal(a["blobId"], &p.ID) != nil || !idRe.MatchString(p.ID) {
		return nil, invalid("blobId must be 1-64 letters, digits or . _ : -")
	}
	size, err := argWhole(a, "size", 1, MaxBlobSize)
	if err != nil {
		return nil, err
	}
	p.Size = size
	if json.Unmarshal(a["sha256"], &p.SHA256) != nil || !sha256Re.MatchString(p.SHA256) {
		return nil, invalid("sha256 must be 64 lowercase hex digits")
	}
	if p.Offset, err = argWhole(a, "offset", 0, MaxBlobSize); err != nil {
		return nil, err
	}
	var data string
	if json.Unmarshal(a["data"], &data) != nil {
		return nil, invalid("data must be base64")
	}
	if base64.StdEncoding.DecodedLen(len(data)) > MaxBlobPiece+3 {
		return nil, invalid("data is larger than %d bytes", MaxBlobPiece)
	}
	if p.Data, err = base64.StdEncoding.Strict().DecodeString(data); err != nil {
		return nil, invalid("data must be base64")
	}
	if len(p.Data) == 0 {
		return nil, invalid("data is empty")
	}
	if len(p.Data) > MaxBlobPiece {
		return nil, invalid("data is larger than %d bytes", MaxBlobPiece)
	}
	return p, nil
}

// argWhole is a whole number in [lo, hi] (required).
func argWhole(a map[string]json.RawMessage, key string, lo, hi int64) (int64, error) {
	var f float64
	if json.Unmarshal(a[key], &f) != nil {
		return 0, invalid("%s must be a number", key)
	}
	if f != math.Floor(f) || f < float64(lo) || f > float64(hi) {
		return 0, invalid("%s must be %d-%d", key, lo, hi)
	}
	return int64(f), nil
}

// Put is node.blob.put: the piece is written at its offset (pieces in order). It returns what was received so far
// and whether the image is complete (every byte, SHA-256 checked).
func (s *BlobStore) Put(p *BlobPut) (int64, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.blobs == nil {
		s.blobs = map[string]*blob{}
	}
	b := s.blobs[p.ID]
	if b == nil {
		if p.Offset+int64(len(p.Data)) > p.Size {
			return 0, false, &OpError{Code: CodeInvalid, Message: fmt.Sprintf("blob %s: the piece goes past its size (%d bytes)", p.ID, p.Size),
				Details: map[string]any{"received": 0}}
		}
		if p.Offset != 0 {
			return 0, false, &OpError{Code: CodeInvalid, Message: fmt.Sprintf("blob %s starts at offset 0", p.ID), Details: map[string]any{"received": 0}}
		}
		if len(s.blobs) >= MaxBlobs {
			return 0, false, &OpError{Code: CodeBusy, Message: fmt.Sprintf("this "+config.DeviceWord+" holds %d firmware images already: drop one first", MaxBlobs)}
		}
		dir := DefaultBlobDir
		if s.Dir != nil {
			// The images held may not be written whole yet: their declared sizes still need the room.
			pending := map[string]int64{}
			for _, o := range s.blobs {
				pending[filepath.Dir(o.path)] += o.size - o.received
			}
			d, err := s.Dir(p.Size, pending)
			if err != nil {
				return 0, false, err
			}
			dir = d
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return 0, false, &OpError{Code: CodeFailed, Message: "Can't keep the image: " + err.Error()}
		}
		b = &blob{id: p.ID, size: p.Size, sha: p.SHA256, path: blobFile(dir, p.ID), hash: sha256.New()}
		f, err := os.OpenFile(b.path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return 0, false, &OpError{Code: CodeFailed, Message: "Can't keep the image: " + err.Error()}
		}
		f.Close()
		s.blobs[p.ID] = b
	}
	b.last = s.now()
	if b.size != p.Size || b.sha != p.SHA256 {
		return b.received, b.complete, &OpError{Code: CodeInvalid, Message: fmt.Sprintf("blob %s is held with another size or SHA-256", p.ID),
			Details: map[string]any{"received": b.received}}
	}
	if b.complete || p.Offset != b.received {
		return b.received, b.complete, &OpError{Code: CodeInvalid,
			Message: fmt.Sprintf("blob %s: the next piece starts at offset %d", p.ID, b.received), Details: map[string]any{"received": b.received}}
	}
	if p.Offset+int64(len(p.Data)) > b.size {
		return b.received, false, &OpError{Code: CodeInvalid, Message: fmt.Sprintf("blob %s: the piece goes past its size (%d bytes)", p.ID, b.size),
			Details: map[string]any{"received": b.received}}
	}
	f, err := os.OpenFile(b.path, os.O_WRONLY|os.O_APPEND, 0)
	if err == nil {
		_, err = f.Write(p.Data)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
	}
	if err != nil {
		s.dropLocked(p.ID)
		return 0, false, &OpError{Code: CodeFailed, Message: "Can't keep the image (dropped): " + err.Error()}
	}
	b.hash.Write(p.Data)
	b.received += int64(len(p.Data))
	if b.received == b.size {
		if got := hex.EncodeToString(b.hash.Sum(nil)); got != b.sha {
			s.dropLocked(p.ID)
			return b.received, false, &OpError{Code: CodeInvalid, Message: fmt.Sprintf("blob %s: the image's SHA-256 doesn't match (dropped)", p.ID)}
		}
		b.complete = true
		b.hash = nil
	}
	return b.received, b.complete, nil
}

// openBlob opens a complete image for an upload; done must be called after it. Not complete or not held: invalid.
func (s *BlobStore) openBlob(id string) (*os.File, int64, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.blobs[id]
	if b == nil {
		return nil, 0, nil, invalid("bodyBlob: no blob %s on this "+config.DeviceWord, clip(id, 64))
	}
	if !b.complete {
		return nil, 0, nil, invalid("bodyBlob: blob %s isn't complete (%d of %d bytes)", id, b.received, b.size)
	}
	f, err := os.Open(b.path)
	if err != nil {
		return nil, 0, nil, &OpError{Code: CodeFailed, Message: "Can't read the image: " + err.Error()}
	}
	b.users++
	b.last = s.now()
	return f, b.size, func() {
		f.Close()
		s.mu.Lock()
		b.users--
		b.last = s.now()
		s.mu.Unlock()
	}, nil
}

// blobRef is node.http's bodyBlob: the image sent as the file part named field of multipart/form-data.
type blobRef struct {
	id       string
	field    string
	filename string
}

func parseBlobRef(raw json.RawMessage) (*blobRef, error) {
	var v struct {
		BlobID   *string `json:"blobId"`
		Field    *string `json:"field"`
		Filename *string `json:"filename"`
	}
	if json.Unmarshal(raw, &v) != nil || v.BlobID == nil {
		return nil, invalid("bodyBlob must be {blobId, field, filename}")
	}
	r := &blobRef{id: *v.BlobID}
	if !idRe.MatchString(r.id) {
		return nil, invalid("bodyBlob.blobId must be 1-64 letters, digits or . _ : -")
	}
	if v.Field == nil || !fieldRe.MatchString(*v.Field) {
		return nil, invalid("bodyBlob.field must be 1-64 letters, digits or . _ -")
	}
	if v.Filename == nil || !filenameRe.MatchString(*v.Filename) {
		return nil, invalid("bodyBlob.filename must be 1-128 letters, digits or . _ -")
	}
	r.field, r.filename = *v.Field, *v.Filename
	return r, nil
}

// Multipart is the multipart/form-data framing of an image: what goes before and after its bytes, and the
// Content-Type with the boundary.
func Multipart(boundary, field, filename string) (head, tail, contentType string) {
	head = "--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + field + "\"; filename=\"" + filename + "\"\r\n" +
		"Content-Type: application/octet-stream\r\n\r\n"
	tail = "\r\n--" + boundary + "--\r\n"
	return head, tail, "multipart/form-data; boundary=" + boundary
}

// multipartBody is the image framed as multipart/form-data: a reader and its length.
func multipartBody(boundary string, ref *blobRef, f io.Reader, size int64) (io.Reader, int64, string) {
	head, tail, ct := Multipart(boundary, ref.field, ref.filename)
	return io.MultiReader(strings.NewReader(head), io.LimitReader(f, size), strings.NewReader(tail)), int64(len(head)) + size + int64(len(tail)), ct
}
