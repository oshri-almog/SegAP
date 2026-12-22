package mgmt

import (
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// TelBuffer keeps the reports made while the server can't be reached, until the next connection (sent as
// tel.batch). As in the app: at most 24 h, one report per 5-minute window (the newest). Unlike the app it keeps them
// in memory: the router's flash is too small and too precious for them (a restart of segapd loses them). Bounded by
// MaxBytes, the oldest go first.
type TelBuffer struct {
	MaxBytes int
	Now      func() time.Time

	mu    sync.Mutex
	items []telItem
}

type telItem struct {
	window int64
	seq    int64
	text   []byte
}

// Buffer limits.
const (
	telWindow   = 5 * time.Minute
	telKeep     = 24 * time.Hour
	telMaxItems = int(telKeep / telWindow)
	// DefaultTelBytes: each report carries the boards' raw answers (a few KB to tens of KB); RAM is shared with
	// the Tailscale nodes.
	DefaultTelBytes = 2 << 20
)

func (b *TelBuffer) now() time.Time {
	if b.Now != nil {
		return b.Now()
	}
	return time.Now()
}

// Add keeps report text (made at timeMs, number seq), replacing an older one of the same 5-minute window.
func (b *TelBuffer) Add(text []byte, timeMs, seq int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	w := floorDiv(timeMs, telWindow.Milliseconds())
	kept := b.items[:0]
	for _, it := range b.items {
		if it.window != w {
			kept = append(kept, it)
		}
	}
	b.items = append(kept, telItem{window: w, seq: seq, text: text})
	b.pruneLocked()
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && (a < 0) != (b < 0) {
		q--
	}
	return q
}

func (b *TelBuffer) pruneLocked() {
	oldest := floorDiv(b.now().UnixMilli()-telKeep.Milliseconds()+telWindow.Milliseconds()-1, telWindow.Milliseconds())
	kept := b.items[:0]
	total := 0
	for _, it := range b.items {
		if it.window >= oldest {
			kept = append(kept, it)
			total += len(it.text)
		}
	}
	max := b.MaxBytes
	if max <= 0 {
		max = DefaultTelBytes
	}
	for len(kept) > 0 && (len(kept) > telMaxItems || total > max) {
		total -= len(kept[0].text)
		kept = kept[1:]
	}
	b.items = append([]telItem(nil), kept...)
}

// Items are the reports kept, oldest first.
func (b *TelBuffer) Items() [][]byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked()
	out := make([][]byte, len(b.items))
	for i, it := range b.items {
		out[i] = it.text
	}
	return out
}

// RemoveFirst drops the n oldest reports (sent).
func (b *TelBuffer) RemoveFirst(n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if n > len(b.items) {
		n = len(b.items)
	}
	b.items = append([]telItem(nil), b.items[n:]...)
}

// Len is how many reports wait.
func (b *TelBuffer) Len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.items)
}

// Clear drops them all (another server, or the enrollment removed).
func (b *TelBuffer) Clear() {
	b.mu.Lock()
	b.items = nil
	b.mu.Unlock()
}

// SeqCounter numbers the reports ("seq"): one more per report, offline too, and never back (the server drops a
// report whose number it has seen, unless it is far below). The router's flash is written rarely: the file holds
// a reserved bound, moved SeqBlock ahead when the numbers reach it; a restart continues above it.
type SeqCounter struct {
	Sys  system.System
	File string

	mu       sync.Mutex
	loaded   bool
	last     int64
	reserved int64
}

// SeqBlock is how many numbers one write of the file reserves.
const SeqBlock = 1000

// Next is the next report's number.
func (s *SeqCounter) Next() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.loaded {
		s.loaded = true
		if data, err := s.Sys.ReadFile(s.File); err == nil {
			if v, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64); err == nil && v > 0 {
				s.last, s.reserved = v, v
			}
		}
	}
	s.last++
	if s.last > s.reserved {
		s.reserved = s.last + SeqBlock - 1
		_ = s.Sys.WriteFile(s.File, []byte(strconv.FormatInt(s.reserved, 10)+"\n"))
	}
	return s.last
}
