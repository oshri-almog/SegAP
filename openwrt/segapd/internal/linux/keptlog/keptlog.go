// Package keptlog keeps a copy of segapd's log on the card, where the system keeps its journal only in memory
// (Raspberry Pi OS). Without it nothing is left to look at after a restart, also when the restart was the remedy.
//
// It is small and written rarely, because cards wear out: 256 KB in two files at most, one write when segapd ends, one
// when something goes wrong, and otherwise at most one in five minutes.
package keptlog

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/gate"
)

const (
	maxFile  = 128 << 10 // of each of the two files
	maxLines = 1000      // as many as segapd remembers itself
	lookS    = 10 * time.Second
	everyS   = 5 * time.Minute
)

// problem: such a line may be the last one before a crash, so it doesn't wait. The page marks the same words
// (server/pi-web/src/lib/logs.ts).
var problem = regexp.MustCompile(`(?i)\b(fail(s|ed|ure)?|errors?|can't|couldn't|cannot|refused?|denied|timeout|timed out|suspended|deaf|undone|rolling back|rolled back|not (running|up|applied|set up)|lost|gone|panic|warning)\b`)

// Options are what a Log works on.
type Options struct {
	Dir    string                                                   // the folder of its files, which only segapd's user can read
	Last   func(n int) []string                                     // the last lines of segapd's log
	Handle func(method string, params json.RawMessage) (any, error) // the local API: the passwords that must not get out
	Logf   func(format string, a ...any)
	Root   string // "/" but in tests
}

// Log is the copy. Use Start.
type Log struct {
	o      Options
	before []string // from before segapd started

	mu       sync.Mutex
	seen     []string  // of segapd's log, at the last look
	waiting  []string  // lines that aren't on the card yet
	last     time.Time // when they were written
	lastBad  time.Time // when a problem was written at once
	complain sync.Once
}

func file(dir string) string { return filepath.Join(dir, "segapd.log") }

// Start reads what the last runs of segapd left, and then looks after the log until ctx ends. Close writes the rest.
func Start(ctx context.Context, o Options) *Log {
	l := &Log{o: o, last: time.Now()}
	if l.onDisk() {
		// The journal has it all. Old files of ours would look like the time before the last restart.
		_ = os.Remove(file(o.Dir))
		_ = os.Remove(file(o.Dir) + ".1")
	} else {
		l.before = read(o.Dir)
	}
	go func() {
		t := time.NewTicker(lookS)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-t.C:
				l.look(now)
			}
		}
	}()
	return l
}

// Close writes what isn't on the card yet: segapd ends. It may be called on nil.
func (l *Log) Close() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.collect()
	l.write(time.Now())
}

// Extra answers logs_before, the last lines from before segapd started (daemon.Daemon.Extra). l may be nil.
func (l *Log) Extra(method string, params json.RawMessage) (res any, ok bool, err error) {
	switch method {
	case "logs_before":
	default:
		return nil, false, nil
	}
	in := struct {
		Lines int `json:"lines"`
	}{200}
	if len(params) > 0 {
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, true, errors.New("logs_before needs {lines}")
		}
	}
	out := []string{}
	if l != nil {
		out = append(out, l.before[max(0, len(l.before)-max(in.Lines, 1)):]...)
	}
	return map[string][]string{"lines": out}, true, nil
}

func (l *Log) look(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	bad := l.collect()
	if len(l.waiting) == 0 {
		return
	}
	// An error that comes again and again must not wear the card either.
	if bad && now.Sub(l.lastBad) >= everyS {
		l.lastBad = now
	} else if now.Sub(l.last) < everyS {
		return
	}
	l.write(now)
}

// collect takes over the new lines, and says whether one of them reports a problem.
func (l *Log) collect() (bad bool) {
	lines := l.o.Last(maxLines)
	fresh := since(l.seen, lines)
	l.seen = lines
	l.waiting = append(l.waiting, fresh...)
	l.waiting = slices.Clone(l.waiting[max(0, len(l.waiting)-maxLines):])
	return slices.ContainsFunc(fresh, problem.MatchString)
}

// since is what lines has more than old. Both are the last lines of one log, of which the first ones may be gone.
func since(old, lines []string) []string {
	for from := range old {
		rest := old[from:]
		if len(rest) <= len(lines) && slices.Equal(rest, lines[:len(rest)]) {
			return lines[len(rest):]
		}
	}
	return lines
}

func (l *Log) write(now time.Time) {
	if len(l.waiting) == 0 || l.onDisk() {
		l.waiting = nil
		return
	}
	l.last = now
	err := l.append(l.clean(l.waiting))
	l.waiting = nil // also after an error: a full card is no reason to keep them
	if err != nil {
		l.complain.Do(func() { l.o.Logf("the copy of this log can't be written: %v", err) })
	}
}

// clean takes passwords out, as for the page. There are none in the log; this is for the text of a program's error.
func (l *Log) clean(lines []string) []string {
	g := gate.New(gate.Options{Handle: func(method string, p json.RawMessage) (any, error) {
		if method == "logs" {
			return map[string][]string{"lines": lines}, nil
		}
		return l.o.Handle(method, p)
	}})
	var out struct {
		Lines []string `json:"lines"`
	}
	res, refused := g.Call(context.Background(), "logs", nil)
	if refused != nil || json.Unmarshal(res, &out) != nil {
		return []string{now() + " (" + fmt.Sprint(len(lines)) + " lines are left out: they couldn't be checked for passwords)"}
	}
	return out.Lines
}

func now() string { return time.Now().Format("2006-01-02 15:04:05") }

func (l *Log) append(lines []string) error {
	var text strings.Builder
	for _, s := range lines {
		// One entry, one line: what belongs to it begins with a tab.
		text.WriteString(strings.ReplaceAll(strings.TrimRight(s, "\n"), "\n", "\n\t") + "\n")
	}
	data := []byte(text.String())
	if len(data) > maxFile {
		data = data[len(data)-maxFile:]
		data = data[bytes.IndexByte(data, '\n')+1:]
	}
	if err := os.MkdirAll(l.o.Dir, 0o700); err != nil {
		return err
	}
	name := file(l.o.Dir)
	if st, err := os.Stat(name); err == nil && st.Size()+int64(len(data)) > maxFile {
		if err := os.Rename(name, name+".1"); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	return errors.Join(err, f.Sync(), f.Close())
}

func read(dir string) []string {
	older, _ := os.ReadFile(file(dir) + ".1")
	newer, _ := os.ReadFile(file(dir))
	var out []string
	for _, s := range strings.Split(string(append(older, newer...)), "\n") {
		s = strings.Trim(s, "\x00") // after a power cut the end of a file can be empty blocks
		if more, ok := strings.CutPrefix(s, "\t"); ok && len(out) > 0 {
			out[len(out)-1] += "\n" + more
		} else if s != "" {
			out = append(out, s)
		}
	}
	return slices.Clone(out[max(0, len(out)-maxLines):])
}

// onDisk: the system keeps its journal over a restart. While it is only in memory, journald's file is in /run; an old one
// can still be in /var. The folder in /run is closed to segapd's user, and there only as long as that journal is in use: so a
// look that fails for another reason than a missing file means that it is.
func (l *Log) onDisk() bool {
	id, err := os.ReadFile(filepath.Join(l.o.Root, "/etc/machine-id"))
	if err != nil {
		return false
	}
	look := func(folder string) error {
		_, err := os.Stat(filepath.Join(l.o.Root, folder, strings.TrimSpace(string(id)), "system.journal"))
		return err
	}
	return look("/var/log/journal") == nil && errors.Is(look("/run/log/journal"), fs.ErrNotExist)
}
