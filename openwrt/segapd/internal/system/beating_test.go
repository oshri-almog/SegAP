package system

import (
	"sync/atomic"
	"testing"
	"time"
)

type slow struct {
	*Fake
	done chan struct{}
}

func (s slow) Exec(argv ...string) error { <-s.done; return nil }

func TestASlowCommandGivesSignsOfLife(t *testing.T) {
	old := BeatEvery
	BeatEvery = time.Millisecond
	defer func() { BeatEvery = old }()
	var n atomic.Int32
	s := slow{Fake: NewFake(), done: make(chan struct{})}
	b := Beating{System: s, Beat: func() {
		if n.Add(1) == 5 {
			close(s.done) // the command ends only after beats while it ran
		}
	}}
	if err := b.Exec("systemctl", "restart", "x"); err != nil {
		t.Fatal(err)
	}
	if n.Load() < 6 {
		t.Fatalf("%d beats", n.Load())
	}
	before := n.Load()
	if _, err := b.Query("ip", "rule"); err == nil || n.Load() < before+2 {
		t.Fatal("no beats around a query")
	}
}
