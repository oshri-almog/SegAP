package gate

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// Mask stands for a password in an answer. Sent back unchanged it keeps the stored one. It is the shared editors' one
// (server/shared/src/api.ts, SECRET_MASK).
const Mask = "••••••"

// bullet: a new password can't hold the mask's character, so a mask that somebody typed in is never saved as one.
const bullet = "•"

// blank stands for a key or a login link in a text.
const blank = "[hidden]"

// secretKey: a value with this name is a secret, wherever it is: password, admin_pass, sta_pass, psk, key, authKey... Also
// as a path (link.key) and with a number (psk2).
func secretKey(name string) bool {
	name = strings.TrimRight(name[strings.LastIndexByte(name, '.')+1:], "0123456789")
	k := strings.ToLower(name)
	if strings.HasPrefix(k, "pub") && strings.HasSuffix(k, "key") || strings.HasSuffix(k, "bypass") {
		return false // a public key is none
	}
	for _, end := range []string{"password", "passwd", "pwd", "passphrase", "pass", "psk", "secret", "token", "authkey", "privatekey"} {
		if strings.HasSuffix(k, end) {
			return true
		}
	}
	return k == "key" || strings.HasSuffix(k, "_key") || strings.HasSuffix(name, "Key")
}

// secretsOf are the texts in a tree that have a secret's name, and an enrollment's code and link.
func secretsOf(v any) []string {
	var out []string
	var walk func(name string, v any)
	walk = func(name string, v any) {
		switch v := v.(type) {
		case string:
			if v != "" && !strings.Contains(v, bullet) && (secretKey(name) || name == "code" || name == "link") {
				out = append(out, v)
			}
		case map[string]any:
			for k, x := range v {
				walk(k, x)
			}
		case []any:
			for _, x := range v {
				walk(name, x)
			}
		}
	}
	walk("", v)
	return out
}

// ---------------------------------------------------------------- answers

// hide masks a tree's secrets: by their names, and in every text those the gate knows. plain is the key of the part
// where only names count (plainPart).
func (g *Gate) hide(v any, plain string, own []string) any {
	var walk func(name string, v any, texts bool) any
	walk = func(name string, v any, texts bool) any {
		switch v := v.(type) {
		case string:
			switch {
			case v == "":
			case secretKey(name):
				return Mask
			case texts:
				return g.known.text(v, own, strings.EqualFold(name, "authUrl"))
			}
			return v
		case json.Number:
			if secretKey(name) && !strings.HasSuffix(strings.ToLower(name), "key") {
				return Mask // a password of digits
			}
			return v
		case map[string]any:
			for k, x := range v {
				v[k] = walk(k, x, texts)
			}
			return v
		case []any:
			for i, x := range v {
				v[i] = walk(name, x, texts)
			}
			return v
		}
		return v
	}
	if o, ok := v.(map[string]any); ok && plain != "" {
		for k, x := range o {
			o[k] = walk(k, x, k != plain)
		}
		return o
	}
	return walk("", v, true)
}

// vault remembers the secrets that went through the gate, to find them in texts: in an error of a program, in the log.
type vault struct {
	mu    sync.Mutex
	list  []string // the newest last
	texts *strings.Replacer
}

const (
	maxVault = 256
	// Shorter ones are common words ("admin"): they are looked for only in the answer to the request they came with.
	minKnown = 8
	minOwn   = 4
	// Programs' messages are cut to a length: a secret may have lost its end.
	cutText = 80
	minCut  = 4
)

func (k *vault) add(secrets ...string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	for _, s := range secrets {
		if len(s) < minKnown || contains(k.list, s) {
			continue
		}
		k.list = append(k.list, s)
		if len(k.list) > maxVault {
			k.list = append([]string{}, k.list[1:]...)
		}
		k.texts = nil
	}
}

// text is s without secrets. link: s is a login link that the page shows to sign in.
func (k *vault) text(s string, own []string, link bool) string {
	k.mu.Lock()
	if k.texts == nil {
		k.texts = replacer(k.list, minKnown)
	}
	known, list := k.texts, k.list
	k.mu.Unlock()
	if len(own) > 0 {
		s = replacer(own, minOwn).Replace(s)
	}
	s = known.Replace(s)
	s = hideCuts(s, own, list)
	for _, p := range patterns {
		if !link || !p.link {
			s = p.re.ReplaceAllString(s, p.with)
		}
	}
	return s
}

// replacer puts the mask in the place of the secrets, also as they look inside JSON, a shell's command or an address.
func replacer(secrets []string, min int) *strings.Replacer {
	seen := map[string]bool{}
	var all []string
	for _, s := range secrets {
		if len(s) < min || strings.Contains(s, bullet) {
			continue
		}
		escaped, _ := json.Marshal(s)
		plain := string(encode(s))
		quoted := strconv.Quote(s)
		for _, form := range []string{s, plain[1 : len(plain)-1], string(escaped[1 : len(escaped)-1]), quoted[1 : len(quoted)-1],
			strings.ReplaceAll(s, "'", `'\''`), url.QueryEscape(s), url.PathEscape(s)} {
			if !seen[form] {
				seen[form] = true
				all = append(all, form)
			}
		}
	}
	// A secret may begin like another one: the longest goes first.
	sort.SliceStable(all, func(i, j int) bool { return len(all[i]) > len(all[j]) })
	var pairs []string
	for _, s := range all {
		pairs = append(pairs, s, Mask)
	}
	return strings.NewReplacer(pairs...)
}

// dots stand where a program cut a text; more may follow.
var dots = regexp.MustCompile(`\.\.\.|…`)

// hideCuts masks the beginnings of secrets where a text was cut: at its end, and before dots.
func hideCuts(s string, own, list []string) string {
	if len(s) < cutText {
		return s
	}
	var out strings.Builder
	from := 0
	for _, at := range append(dots.FindAllStringIndex(s, -1), []int{len(s), len(s)}) {
		part := s[from:at[0]]
		if at[0] >= cutText {
			part = hideCut(hideCut(part, own), list)
		}
		out.WriteString(part + s[at[0]:at[1]])
		from = at[1]
	}
	return out.String()
}

// hideCut masks the beginning of a secret at the very end of a text.
func hideCut(s string, secrets []string) string {
	for _, x := range secrets {
		for n := len(x) - 1; n >= minCut; n-- {
			if strings.HasSuffix(s, x[:n]) {
				s = s[:len(s)-n] + Mask
				break
			}
		}
	}
	return s
}

// patterns are secrets by their looks: those the gate never saw.
var patterns = []struct {
	re   *regexp.Regexp
	with string
	link bool
}{
	{regexp.MustCompile(`https?://login\.tailscale\.com/[^\s"'<>\\]*|https?://[^\s"'<>\\]+/(?:a|login|register)/[^\s"'<>\\]+`), blank, true},
	{regexp.MustCompile(`tskey-[A-Za-z0-9_-]+`), blank, false},
	{regexp.MustCompile(`(?i)segap://[^\s"'<>\\]+`), blank, false},
	{regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*["']?)(?:(?:basic|bearer)\s+)?[^\s"']+`), "${1}" + blank, false},
	// {"admin_pass":"..."}, also inside another text, where its quotes have backslashes
	{regexp.MustCompile(`(?i)("[a-z_-]*(?:pass|password|passphrase|psk|secret|token|key)"\s*:\s*")(?:[^"\\]|\\.)+`), "${1}" + Mask, false},
	{regexp.MustCompile(`(?i)(\\+"[a-z_-]*(?:pass|password|passphrase|psk|secret|token|key)\\+"\s*:\s*\\+")[^"\\]+`), "${1}" + Mask, false},
	// wpa_passphrase=..., --authkey=...
	{regexp.MustCompile(`(?i)((?:pass|password|passwd|passphrase|psk|secret|token|auth[_-]?key)=)(?:"[^"]*"|'[^']*'|[^\s"',;&]+)`), "${1}" + blank, false},
}

// ---------------------------------------------------------------- arguments

// unmask puts the stored secrets back in the place of their masks. old is the stored counterpart of v; in lists the
// entries with the same id belong together. A mask without a stored secret is an error, and so is one anywhere else.
func unmask(path string, v, old map[string]any) error {
	for _, k := range sorted(v) {
		at := path + k
		switch x := v[k].(type) {
		case string:
			switch {
			case !secretKey(k):
				if strings.Contains(x, Mask) {
					return fmt.Errorf("%s holds a hidden password", at)
				}
			case x == Mask:
				s, _ := old[k].(string)
				if s == "" || strings.Contains(s, bullet) {
					return fmt.Errorf("%s: no password is stored for this one yet: type one", nameOf(at, v))
				}
				v[k] = s
			case strings.Contains(x, bullet):
				return fmt.Errorf("%s: a password can't hold the sign %s: type it again", nameOf(at, v), bullet)
			}
		case map[string]any:
			prev, _ := old[k].(map[string]any)
			if err := unmask(at+".", x, prev); err != nil {
				return err
			}
		case []any:
			prev, _ := old[k].([]any)
			if err := unmaskList(at, x, prev); err != nil {
				return err
			}
		}
	}
	return nil
}

func unmaskList(at string, list, old []any) error {
	for i, x := range list {
		at := fmt.Sprintf("%s[%d]", at, i)
		var err error
		switch x := x.(type) {
		case string:
			if strings.Contains(x, Mask) {
				err = fmt.Errorf("%s holds a hidden password", at)
			}
		case map[string]any:
			err = unmask(at+".", x, sameItem(x, old))
		case []any:
			err = unmaskList(at, x, nil)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// sameItem is the stored entry with v's id, nil if there is none.
func sameItem(v map[string]any, old []any) map[string]any {
	id, _ := v["id"].(string)
	for _, x := range old {
		if o, ok := x.(map[string]any); ok && id != "" && o["id"] == id {
			return o
		}
	}
	return nil
}

// nameOf is how a person knows the thing a password belongs to: a network by its name.
func nameOf(at string, v map[string]any) string {
	if n, _ := v["name"].(string); n != "" && !strings.Contains(n, bullet) {
		return n
	}
	return at
}
