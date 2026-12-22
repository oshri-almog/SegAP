package system

import (
	"fmt"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// UCISection is a section as `uci show` prints it.
type UCISection struct {
	Config string
	Name   string // section name, or "@type[n]" for anonymous sections
	Type   string
	Opts   map[string][]string
	Order  []string
}

// Get is the option's value (list values joined by spaces).
func (s *UCISection) Get(name string) string { return strings.Join(s.Opts[name], " ") }

// Fields are the option's values split on whitespace (for options that may be a list or a space-separated string,
// like a zone's network).
func (s *UCISection) Fields(name string) []string {
	var out []string
	for _, v := range s.Opts[name] {
		out = append(out, strings.Fields(v)...)
	}
	return out
}

// Section is the section in render form (options in their order; several values make a list).
func (s *UCISection) Section() render.Section {
	out := render.Section{Config: s.Config, Name: s.Name, Type: s.Type}
	for _, o := range s.Order {
		v := s.Opts[o]
		out.Opts = append(out.Opts, render.Opt{Name: o, Values: v, List: len(v) > 1})
	}
	return out
}

// Tokens splits a uci value or batch argument the way uci does: single and double quotes, backslash escapes,
// whitespace between tokens (so the uci-escaped form of it's is one token).
func Tokens(s string) []string {
	var out []string
	var cur strings.Builder
	in := false
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '\'':
			j := strings.IndexByte(s[i+1:], '\'')
			if j < 0 {
				cur.WriteString(s[i+1:])
				i = len(s)
			} else {
				cur.WriteString(s[i+1 : i+1+j])
				i += j + 2
			}
			in = true
		case c == '"':
			i++
			for i < len(s) && s[i] != '"' {
				if s[i] == '\\' && i+1 < len(s) {
					i++
				}
				cur.WriteByte(s[i])
				i++
			}
			i++
			in = true
		case c == '\\' && i+1 < len(s):
			cur.WriteByte(s[i+1])
			i += 2
			in = true
		case c == ' ' || c == '\t':
			if in {
				out = append(out, cur.String())
				cur.Reset()
				in = false
			}
			i++
		default:
			cur.WriteByte(c)
			i++
			in = true
		}
	}
	if in {
		out = append(out, cur.String())
	}
	return out
}

// ParseUCIShow reads `uci show <config>` output.
func ParseUCIShow(text string) []*UCISection {
	var out []*UCISection
	byName := map[string]*UCISection{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, "\r")
		eq := strings.IndexByte(line, '=')
		if eq < 0 {
			continue
		}
		path, value := line[:eq], line[eq+1:]
		parts := strings.SplitN(path, ".", 3)
		switch len(parts) {
		case 2:
			s := &UCISection{Config: parts[0], Name: parts[1], Type: value, Opts: map[string][]string{}}
			byName[path] = s
			out = append(out, s)
		case 3:
			s := byName[parts[0]+"."+parts[1]]
			if s == nil {
				continue
			}
			if _, ok := s.Opts[parts[2]]; !ok {
				s.Order = append(s.Order, parts[2])
			}
			vals := Tokens(value)
			if vals == nil {
				vals = []string{""}
			}
			s.Opts[parts[2]] = vals
		}
	}
	return out
}

// UCIStore is an in-memory UCI for the fake system: it runs `uci batch` and answers `uci show`.
type UCIStore struct {
	configs map[string][]*UCISection
	// RealOrder: `set` of a changed value moves the option to the end of its section, as real UCI does (seen with
	// OpenWrt 22.03's uci; the same value leaves it in place).
	RealOrder bool
}

// NewUCIStore makes a store holding the sections of `uci show` texts.
func NewUCIStore(shows ...string) *UCIStore {
	u := &UCIStore{configs: map[string][]*UCISection{}}
	for _, t := range shows {
		for _, s := range ParseUCIShow(t) {
			u.configs[s.Config] = append(u.configs[s.Config], s)
		}
	}
	return u
}

func (u *UCIStore) find(config, name string) *UCISection {
	for _, s := range u.configs[config] {
		if s.Name == name {
			return s
		}
	}
	return nil
}

// Sections are the sections of config.
func (u *UCIStore) Sections(config string) []*UCISection { return u.configs[config] }

// Batch runs uci batch lines.
func (u *UCIStore) Batch(text string) error {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		sp := strings.IndexAny(line, " \t")
		if sp < 0 {
			return fmt.Errorf("uci batch: bad line %q", line)
		}
		cmd := line[:sp]
		toks := Tokens(line[sp+1:])
		if len(toks) == 0 {
			return fmt.Errorf("uci batch: bad line %q", line)
		}
		arg := toks[0]
		switch cmd {
		case "commit":
			continue
		case "set", "add_list":
			eq := strings.IndexByte(arg, '=')
			if eq < 0 {
				return fmt.Errorf("uci batch: no value in %q", line)
			}
			path, value := arg[:eq], arg[eq+1:]
			parts := strings.SplitN(path, ".", 3)
			if len(parts) < 2 {
				return fmt.Errorf("uci batch: bad path in %q", line)
			}
			if len(parts) == 2 {
				if cmd != "set" {
					return fmt.Errorf("uci batch: bad add_list %q", line)
				}
				if s := u.find(parts[0], parts[1]); s != nil {
					s.Type = value
				} else {
					u.configs[parts[0]] = append(u.configs[parts[0]], &UCISection{Config: parts[0], Name: parts[1], Type: value, Opts: map[string][]string{}})
				}
				continue
			}
			s := u.find(parts[0], parts[1])
			if s == nil {
				return fmt.Errorf("uci batch: %s: Invalid argument", path)
			}
			if cur, ok := s.Opts[parts[2]]; !ok {
				s.Order = append(s.Order, parts[2])
			} else if u.RealOrder && cmd == "set" && !(len(cur) == 1 && cur[0] == value) {
				s.Order = append(removeName(s.Order, parts[2]), parts[2])
			}
			if cmd == "set" {
				s.Opts[parts[2]] = []string{value}
			} else {
				s.Opts[parts[2]] = append(s.Opts[parts[2]], value)
			}
		case "delete":
			parts := strings.SplitN(arg, ".", 3)
			if len(parts) < 2 {
				return fmt.Errorf("uci batch: bad path in %q", line)
			}
			s := u.find(parts[0], parts[1])
			if s == nil {
				return fmt.Errorf("uci batch: %s: Entry not found", arg)
			}
			if len(parts) == 2 {
				list := u.configs[parts[0]]
				for i := range list {
					if list[i] == s {
						u.configs[parts[0]] = append(list[:i:i], list[i+1:]...)
						break
					}
				}
				continue
			}
			if _, ok := s.Opts[parts[2]]; !ok {
				return fmt.Errorf("uci batch: %s: Entry not found", arg)
			}
			delete(s.Opts, parts[2])
			s.Order = removeName(s.Order, parts[2])
		default:
			return fmt.Errorf("uci batch: unknown command %q", cmd)
		}
	}
	return nil
}

func removeName(list []string, name string) []string {
	for i, o := range list {
		if o == name {
			return append(list[:i:i], list[i+1:]...)
		}
	}
	return list
}

// Show prints a config as `uci show` does.
func (u *UCIStore) Show(config string) string {
	var b strings.Builder
	for _, s := range u.configs[config] {
		fmt.Fprintf(&b, "%s.%s=%s\n", s.Config, s.Name, s.Type)
		for _, o := range s.Order {
			var q []string
			for _, v := range s.Opts[o] {
				q = append(q, render.Quote(v))
			}
			fmt.Fprintf(&b, "%s.%s.%s=%s\n", s.Config, s.Name, o, strings.Join(q, " "))
		}
	}
	return b.String()
}
