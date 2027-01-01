package keptlog

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const wifiPw = "a-wifi-password-1"

// pi is a made-up system: its folder is both / and the place of the copy.
type pi struct {
	t    *testing.T
	root string
	log  []string
	said []string
}

func newPi(t *testing.T) *pi {
	p := &pi{t: t, root: t.TempDir()}
	p.put("/etc/machine-id", "0123456789abcdef0123456789abcdef\n")
	p.put("/run/log/journal/0123456789abcdef0123456789abcdef/system.journal", "")
	return p
}

func (p *pi) put(path, text string) {
	p.t.Helper()
	path = filepath.Join(p.root, path)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		p.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		p.t.Fatal(err)
	}
}

func (p *pi) dir() string { return filepath.Join(p.root, "var/lib/segap") }

// say adds lines to segapd's log, which keeps the last 1000.
func (p *pi) say(lines ...string) {
	p.log = append(p.log, lines...)
	p.log = p.log[max(0, len(p.log)-maxLines):]
}

func (p *pi) start() *Log {
	ctx, cancel := context.WithCancel(context.Background())
	p.t.Cleanup(cancel)
	p.log = nil
	return Start(ctx, Options{Dir: p.dir(), Root: p.root, Last: func(int) []string { return slices.Clone(p.log) },
		Logf: func(f string, a ...any) { p.said = append(p.said, fmt.Sprintf(f, a...)) },
		Handle: func(method string, _ json.RawMessage) (any, error) {
			if method != "config_get" {
				p.t.Errorf("%s is called", method)
			}
			return map[string]any{"config": map[string]any{"groups": []any{map[string]string{"password": wifiPw}}}}, nil
		}})
}

func (p *pi) card() string {
	b, _ := os.ReadFile(file(p.dir()))
	return string(b)
}

func before(t *testing.T, l *Log, params string) []string {
	t.Helper()
	res, ok, err := l.Extra("logs_before", json.RawMessage(params))
	if !ok || err != nil {
		t.Fatal(ok, err)
	}
	return res.(map[string][]string)["lines"]
}

func TestSurvivesARestart(t *testing.T) {
	p := newPi(t)
	l := p.start()
	p.say("2026-12-30 10:00:00 segapd running", "2026-12-30 10:00:01 dnsmasq says:\nline two\n\nline four")
	l.Close()
	if st, err := os.Stat(file(p.dir())); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("%v %v", st, err)
	}
	if len(before(t, l, "")) != 0 {
		t.Error("the lines of this run count as from before")
	}
	want := slices.Clone(p.log)
	l = p.start()
	p.say("2026-12-30 10:05:00 segapd running")
	l.Close()
	if got := before(t, l, `{"lines":1000}`); !slices.Equal(got, want) {
		t.Errorf("%q", got)
	}
	if got := before(t, l, `{"lines":1}`); !slices.Equal(got, want[1:]) {
		t.Errorf("one line: %q", got)
	}
	l = p.start()
	if got := before(t, l, ""); len(got) != 3 {
		t.Errorf("after two restarts: %q", got)
	}
}

// The card is written at once after a problem, and otherwise at most every five minutes.
func TestWritesRarely(t *testing.T) {
	p := newPi(t)
	l := p.start()
	t0 := time.Now()
	writes, last := 0, ""
	at := func(s int) {
		l.look(t0.Add(time.Duration(s) * time.Second))
		if c := p.card(); c != last {
			writes, last = writes+1, c
		}
	}
	p.say("all is well")
	at(10)
	at(200)
	if writes != 0 {
		t.Fatal("written before five minutes are over")
	}
	at(301)
	at(700)
	if writes != 1 || last != "all is well\n" {
		t.Fatalf("%d writes: %q", writes, last)
	}
	p.say("the radio is deaf")
	at(710)
	if writes != 2 || !strings.HasSuffix(last, "deaf\n") {
		t.Fatalf("a problem waits: %q", last)
	}
	// The same problem every ten seconds, for an hour.
	for s := 720; s < 720+3600; s += 10 {
		p.say("it failed again")
		at(s)
	}
	if writes > 2+25 {
		t.Errorf("%d writes in an hour", writes-2)
	}
	l.Close()
	if n := strings.Count(p.card(), "again"); n != 360 {
		t.Errorf("%d of 360 lines are there", n)
	}
}

func TestStaysSmall(t *testing.T) {
	p := newPi(t)
	l := p.start()
	t0 := time.Now()
	for i := range 200 {
		for j := range 100 {
			p.say(fmt.Sprintf("line %d.%d %s", i, j, strings.Repeat("x", 80)))
		}
		l.look(t0.Add(time.Duration(i+1) * 10 * time.Minute))
	}
	p.say(strings.Repeat("one long line ", 20000))
	l.Close()
	list, _ := os.ReadDir(p.dir())
	total := int64(0)
	for _, e := range list {
		st, _ := e.Info()
		if st.Size() > maxFile {
			t.Errorf("%s: %d bytes", e.Name(), st.Size())
		}
		total += st.Size()
	}
	if len(list) != 2 || total < maxFile {
		t.Errorf("%d files, %d bytes", len(list), total)
	}
	if got := before(t, p.start(), `{"lines":1000}`); len(got) != 1000 || !strings.HasPrefix(got[999], "line 199.99 ") {
		t.Errorf("%d lines, the last: %.40q", len(got), got[max(0, len(got)-1)])
	}
}

func TestNoPasswords(t *testing.T) {
	p := newPi(t)
	l := p.start()
	p.say("hostapd: bad passphrase '"+wifiPw+"'", "tailscale up --authkey=tskey-auth-kAbCdEf-0123456789 failed")
	l.Close()
	if c := p.card(); strings.Contains(c, wifiPw) || strings.Contains(c, "tskey-") || !strings.Contains(c, "bad passphrase") {
		t.Errorf("%q", c)
	}
}

func TestOnlyWithoutAJournalOnDisk(t *testing.T) {
	p := newPi(t)
	l := p.start()
	p.say("from a time with the journal in memory")
	l.Close()
	p.put("/var/log/journal/0123456789abcdef0123456789abcdef/system.journal", "")
	if got := before(t, p.start(), ""); len(got) != 1 {
		t.Errorf("an old journal in /var counts, but the one in use is in /run: %q", got)
	}
	if err := os.RemoveAll(filepath.Join(p.root, "run/log")); err != nil {
		t.Fatal(err)
	}
	// segapd's user can't look into the folder in /run. (Here, where root tests, something else is in the way.)
	p.put("/run/log/journal/0123456789abcdef0123456789abcdef", "")
	if got := before(t, p.start(), ""); len(got) != 1 {
		t.Errorf("the journal in /run can't be looked at, but it is there: %q", got)
	}
	if err := os.RemoveAll(filepath.Join(p.root, "run/log")); err != nil {
		t.Fatal(err)
	}
	l = p.start()
	p.say("something failed")
	l.look(time.Now().Add(time.Hour))
	l.Close()
	if list, _ := os.ReadDir(p.dir()); len(list) != 0 || len(before(t, l, "")) != 0 {
		t.Errorf("%v", list)
	}
}

func TestDamagedAndFull(t *testing.T) {
	p := newPi(t)
	p.put("/var/lib/segap/segapd.log", "one\n\ttwo\nthree\n\x00\x00\x00\x00")
	if got := before(t, p.start(), ""); !slices.Equal(got, []string{"one\ntwo", "three"}) {
		t.Errorf("%q", got)
	}
	// The folder can't be made: one complaint, and it goes on.
	p = newPi(t)
	p.put("/var/lib/segap", "a file")
	l := p.start()
	for i := range 3 {
		p.say(fmt.Sprintf("line %d", i))
		l.look(time.Now().Add(time.Duration(i+1) * time.Hour))
	}
	l.Close()
	if len(p.said) != 1 {
		t.Errorf("%q", p.said)
	}
	(*Log)(nil).Close()
	if got := before(t, nil, ""); got == nil || len(got) != 0 {
		t.Errorf("without a copy: %v", got)
	}
}

func TestSince(t *testing.T) {
	for _, c := range []struct{ old, lines, want string }{
		{"", "", ""}, {"", "a b", "a b"}, {"a b", "a b", ""}, {"a b", "a b c", "c"}, {"a b c", "b c d", "d"}, {"a b", "c d", "c d"}, {"a a a", "a a a a", "a"},
	} {
		if got := strings.Join(since(strings.Fields(c.old), strings.Fields(c.lines)), " "); got != c.want {
			t.Errorf("%q, %q: %q", c.old, c.lines, got)
		}
	}
}
