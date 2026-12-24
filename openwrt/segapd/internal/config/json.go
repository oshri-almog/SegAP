package config

import (
	"bytes"
	"encoding/json"
	"math"
)

// obj is a JSON object kept as raw values, so keys segapd doesn't know survive a load/save round trip.
type obj map[string]json.RawMessage

func (o obj) clone() obj {
	c := make(obj, len(o))
	for k, v := range o {
		c[k] = v
	}
	return c
}

// kind is the JSON type of a raw value: 's'tring, 'n'umber, 'b'ool, 'a'rray, 'o'bject, 'z' null, 0 missing/invalid.
func kind(v json.RawMessage) byte {
	t := bytes.TrimSpace(v)
	if len(t) == 0 {
		return 0
	}
	switch c := t[0]; {
	case c == '"':
		return 's'
	case c == 't' || c == 'f':
		return 'b'
	case c == 'n':
		return 'z'
	case c == '[':
		return 'a'
	case c == '{':
		return 'o'
	case c == '-' || (c >= '0' && c <= '9'):
		return 'n'
	}
	return 0
}

// The readers below follow the server's phoneConfig.ts (and the app's ConfigStore.fromJson defaults): a value of
// the wrong type reads as the default.

func (o obj) has(k string) bool {
	v, ok := o[k]
	return ok && kind(v) != 'z'
}

func (o obj) str(k, def string) string {
	v, ok := o[k]
	if !ok || kind(v) != 's' {
		return def
	}
	var s string
	if json.Unmarshal(v, &s) != nil {
		return def
	}
	return s
}

func (o obj) num(k string, def int) int {
	v, ok := o[k]
	if !ok || kind(v) != 'n' {
		return def
	}
	var f float64
	if json.Unmarshal(v, &f) != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return def
	}
	return int(math.Trunc(f))
}

func (o obj) boolean(k string, def bool) bool {
	v, ok := o[k]
	if !ok || kind(v) != 'b' {
		return def
	}
	var b bool
	if json.Unmarshal(v, &b) != nil {
		return def
	}
	return b
}

func (o obj) strings(k string) []string {
	out := []string{}
	v, ok := o[k]
	if !ok || kind(v) != 'a' {
		return out
	}
	var arr []json.RawMessage
	if json.Unmarshal(v, &arr) != nil {
		return out
	}
	for _, e := range arr {
		if kind(e) != 's' {
			continue
		}
		var s string
		if json.Unmarshal(e, &s) == nil {
			out = append(out, s)
		}
	}
	return out
}

func (o obj) objects(k string) []obj {
	var out []obj
	v, ok := o[k]
	if !ok || kind(v) != 'a' {
		return out
	}
	var arr []json.RawMessage
	if json.Unmarshal(v, &arr) != nil {
		return out
	}
	for _, e := range arr {
		if kind(e) != 'o' {
			continue
		}
		var m obj
		if json.Unmarshal(e, &m) == nil {
			if m == nil {
				m = obj{}
			}
			out = append(out, m)
		}
	}
	return out
}

func (o obj) set(k string, v any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		panic(err) // only plain values are set
	}
	o[k] = json.RawMessage(bytes.TrimRight(buf.Bytes(), "\n"))
}

// encode writes v as indented JSON (2 spaces, like the app's toString(2)), without HTML escaping.
func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

var jsonUnmarshal = json.Unmarshal
