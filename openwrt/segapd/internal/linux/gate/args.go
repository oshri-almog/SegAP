package gate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
)

// kind is what an argument must be.
type kind int

const (
	text     kind = iota
	yesNo         // true or false
	whole         // a whole number
	number        // any number
	texts         // a list of texts
	textMap       // an object of texts
	sections      // an object of objects of texts (a board's changes)
	object        // an object with the fields of
	objects       // a list of them
	anything
)

type field struct {
	is       kind
	need     bool
	null     bool     // null is fine as well
	only     []string // text: one of these
	min, max int      // whole: its range (both 0: any)
	of       fields
	// stored: an unknown key, or a null, is fine where the stored object, or one in the same stored list, has it too.
	stored   bool
	siblings string // object: the list of stored objects like it, in the stored counterpart
}

type fields map[string]field

// check compares an object with its fields. old is the stored counterpart.
func (f fields) check(path string, v, old map[string]any) error { return f.object(path, v, old, nil) }

// object is check for one of several objects; like are the stored ones whose unknown keys are fine.
func (f fields) object(path string, v, old map[string]any, like []any) error {
	for _, k := range sorted(v) {
		at := path + k
		d, ok := f[k]
		if !ok || v[k] == nil && !d.null {
			if has(like, k, v[k] == nil) {
				continue
			}
			if !ok {
				return fmt.Errorf("%s is unknown", at)
			}
		}
		if err := d.check(at, v[k], old[k], old); err != nil {
			return err
		}
	}
	for _, k := range sorted(f) {
		if _, ok := v[k]; !ok && f[k].need {
			return fmt.Errorf("%s is missing", path+k)
		}
	}
	return nil
}

// has: one of the stored objects has the key, too (null: without a value).
func has(like []any, key string, null bool) bool {
	for _, x := range like {
		if o, ok := x.(map[string]any); ok {
			if v, ok := o[key]; ok && (v == nil || !null) {
				return true
			}
		}
	}
	return false
}

func (d field) check(at string, v, old any, near map[string]any) error {
	if d.is == anything {
		return nil
	}
	if v == nil {
		if d.null {
			return nil
		}
		return fmt.Errorf("%s can't be null", at)
	}
	switch d.is {
	case text:
		s, ok := v.(string)
		switch {
		case !ok:
			return fmt.Errorf("%s must be text", at)
		case s == "" && d.need:
			return fmt.Errorf("%s is missing", at)
		case d.only != nil && !contains(d.only, s):
			return fmt.Errorf("%s must be one of %s", at, strings.Join(d.only, ", "))
		}
	case yesNo:
		if _, ok := v.(bool); !ok {
			return fmt.Errorf("%s must be true or false", at)
		}
	case whole:
		n, ok := v.(json.Number)
		i, err := strconv.ParseInt(string(n), 10, 32)
		if !ok || err != nil {
			return fmt.Errorf("%s must be a whole number", at)
		}
		if (d.min != 0 || d.max != 0) && (i < int64(d.min) || i > int64(d.max)) {
			return fmt.Errorf("%s must be %d to %d", at, d.min, d.max)
		}
	case number:
		if _, ok := v.(json.Number); !ok {
			return fmt.Errorf("%s must be a number", at)
		}
	case texts:
		list, ok := v.([]any)
		if !ok || !allTexts(list) {
			return fmt.Errorf("%s must be a list of texts", at)
		}
	case textMap:
		if !isTextMap(v) {
			return fmt.Errorf("%s must be an object of texts", at)
		}
	case sections:
		o, ok := v.(map[string]any)
		if !ok {
			return fmt.Errorf("%s must be an object", at)
		}
		for _, k := range sorted(o) {
			if !isTextMap(o[k]) {
				return fmt.Errorf("%s.%s must be an object of texts", at, k)
			}
		}
	case object:
		o, ok := v.(map[string]any)
		if !ok {
			return fmt.Errorf("%s must be an object", at)
		}
		prev, _ := old.(map[string]any)
		var like []any
		if d.stored {
			like = []any{prev}
		} else if d.siblings != "" {
			like, _ = near[d.siblings].([]any)
		}
		return d.of.object(at+".", o, prev, like)
	case objects:
		list, ok := v.([]any)
		if !ok {
			return fmt.Errorf("%s must be a list", at)
		}
		like, _ := old.([]any)
		for i, x := range list {
			o, ok := x.(map[string]any)
			if !ok {
				return fmt.Errorf("%s[%d] must be an object", at, i)
			}
			if err := d.of.object(fmt.Sprintf("%s[%d].", at, i), o, nil, like); err != nil {
				return err
			}
		}
	}
	return nil
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func allTexts(list []any) bool {
	for _, x := range list {
		if _, ok := x.(string); !ok {
			return false
		}
	}
	return true
}

func isTextMap(v any) bool {
	o, ok := v.(map[string]any)
	for _, x := range o {
		if _, isText := x.(string); !isText {
			return false
		}
	}
	return ok
}

func sorted[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ---------------------------------------------------------------- JSON trees

const maxDepth = 32

// parseArgs reads the arguments: an object, or nothing. What was checked is what the daemon gets, as it is written anew
// from the result: Go's own reader would also take keys in other cases, and the last of two with the same name.
func parseArgs(data []byte) (map[string]any, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return map[string]any{}, nil
	}
	v, err := parse(data)
	if err != nil {
		return nil, err
	}
	o, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("the arguments must be a JSON object")
	}
	return o, nil
}

// errJSON doesn't say what was wrong: Go's text can quote the input, a password for example.
var errJSON = errors.New("this is not valid JSON")

func parse(data []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	v, err := value(d, 0)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errJSON
	}
	return v, nil
}

func value(d *json.Decoder, depth int) (any, error) {
	if depth > maxDepth {
		return nil, errors.New("the JSON is nested too deeply")
	}
	t, err := d.Token()
	if err != nil {
		return nil, errJSON
	}
	open, ok := t.(json.Delim)
	if !ok {
		return t, nil
	}
	if open == '[' {
		list := []any{}
		for d.More() {
			v, err := value(d, depth+1)
			if err != nil {
				return nil, err
			}
			list = append(list, v)
		}
		_, err = d.Token()
		return list, jsonErr(err)
	}
	o := map[string]any{}
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return nil, errJSON
		}
		k, _ := t.(string)
		if _, twice := o[k]; twice {
			return nil, errors.New("a key is there twice")
		}
		if o[k], err = value(d, depth+1); err != nil {
			return nil, err
		}
	}
	_, err = d.Token()
	return o, jsonErr(err)
}

func jsonErr(err error) error {
	if err != nil {
		return errJSON
	}
	return nil
}

// treeOf is an answer of the daemon as maps, lists and values. A board may send a key twice: the last one counts.
func treeOf(v any) (any, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return nil, errors.New("the answer can't be written")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var out any
	if err := d.Decode(&out); err != nil {
		return nil, errors.New("the answer can't be written")
	}
	return out, nil
}

// encode writes a tree. HTML's signs stay as they are: a password may hold them.
func encode(v any) json.RawMessage {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return json.RawMessage("null") // only trees are written
	}
	return bytes.TrimRight(b.Bytes(), "\n")
}

func invalid(format string, a ...any) *Error {
	return &Error{Code: CodeInvalid, Message: fmt.Sprintf(format, a...)}
}
