package web

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The one-time code proves that whoever sets the first password has a login on the device itself: until then the page is
// open to everybody on the network.
const (
	codeTime  = 30 * 60 // seconds
	codeTries = 5
	// Crockford's letters, without I, L, O and U: easy to read aloud and to type (as the server's enrollment codes).
	codeLetters = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	codeLen     = 10 // 50 bits
)

// setupCode is webui-setup.json. The time is the kernel's since the boot: a device without a clock can jump by years.
type setupCode struct {
	Salt  string  `json:"salt"`
	Hash  string  `json:"hash"`
	Boot  string  `json:"boot"`
	Made  float64 `json:"made"`
	Tries int     `json:"tries"`
}

func setupFile(etcDir string) string { return filepath.Join(etcDir, "webui-setup.json") }

func codeHash(salt, code string) string {
	code = strings.NewReplacer("-", "", " ", "", "O", "0", "I", "1", "L", "1").Replace(strings.ToUpper(code))
	h := sha256.Sum256([]byte(salt + " " + code))
	return hex.EncodeToString(h[:])
}

// SetupCode makes a new one-time code for the first password (segapd webui setup-code). Only its hash is stored; the
// one before ends.
func SetupCode(etcDir string) (string, error) { return newCode(system.Real{}, etcDir) }

func newCode(s system.System, etcDir string) (string, error) {
	if err := os.MkdirAll(etcDir, 0o700); err != nil {
		return "", err
	}
	unlock, err := lockDir(etcDir)
	if err != nil {
		return "", err
	}
	defer unlock()
	b, salt := make([]byte, codeLen), make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	code := ""
	for i, x := range b {
		if i == 4 || i == 8 {
			code += "-"
		}
		code += string(codeLetters[x&31])
	}
	c := setupCode{Salt: hex.EncodeToString(salt), Boot: bootID(s), Made: uptime(s)}
	c.Hash = codeHash(c.Salt, code)
	data, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	return code, writePrivate(setupFile(etcDir), data)
}

var (
	errNoCode = &refusal{403, "no_code", "This setup code is no longer valid. Get a new one on the device: sudo segapd webui setup-code", 0, 0}
	errCode   = &refusal{403, "wrong_code", "Wrong setup code.", 0, 0}
)

// useCode runs set if code is the right one, which then is used up. Nobody else gets in between: of two at once the
// second finds no code. A failed set leaves the code as it is, and the time it took doesn't count: the helper can wait
// half a minute for another program and then say "busy".
func useCode(s system.System, etcDir, code string, set func() error) error {
	unlock, err := lockDir(etcDir)
	if err != nil {
		return err
	}
	defer unlock()
	path := setupFile(etcDir)
	data, err := platform.ReadPlain(path)
	if errors.Is(err, os.ErrNotExist) {
		return errNoCode
	}
	if err != nil {
		return err
	}
	var c setupCode
	age := 0.0
	if json.Unmarshal(data, &c) == nil {
		age = uptime(s) - c.Made
	}
	if c.Hash == "" || c.Boot != bootID(s) || age < 0 || age > codeTime || c.Tries >= codeTries {
		_ = remove(path)
		return errNoCode
	}
	// Counted before it is compared: if that can't be written, there is no answer either.
	before := c.Tries
	c.Tries++
	if err := save(path, c); err != nil {
		return err
	}
	if subtle.ConstantTimeCompare([]byte(codeHash(c.Salt, code)), []byte(c.Hash)) != 1 {
		if c.Tries >= codeTries {
			_ = remove(path)
			return errNoCode
		}
		e := *errCode
		e.TriesLeft = codeTries - c.Tries
		return &e
	}
	begun := uptime(s)
	if err := set(); err != nil {
		c.Tries = before
		c.Made += uptime(s) - begun
		_ = save(path, c)
		return err
	}
	return remove(path)
}

func save(path string, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writePrivate(path, data)
}

// uptime is seconds since the boot.
func uptime(s system.System) float64 {
	data, _ := s.ReadFile("/proc/uptime")
	first, _, _ := strings.Cut(strings.TrimSpace(string(data)), " ")
	v, _ := strconv.ParseFloat(first, 64)
	return v
}

func bootID(s system.System) string {
	data, _ := s.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(data))
}
