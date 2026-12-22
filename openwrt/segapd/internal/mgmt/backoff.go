package mgmt

import (
	"math/rand"
	"time"
)

// Backoff is the wait between connection attempts (PROTOCOL.md, the app's Backoff): 2 s, doubling, at most 5 min,
// each ±20 % at random (routers that lost the server together don't all come back at once). A connection that
// stayed up 60 s starts over at 2 s.
type Backoff struct {
	// Random is uniform in [0, 1) (replaced in tests).
	Random  func() float64
	attempt int
}

// Backoff timings.
const (
	BackoffBase  = 2 * time.Second
	BackoffMax   = 5 * time.Minute
	BackoffReset = time.Minute
	jitter       = 0.2
	maxExponent  = 20
)

// Next is the wait before the next attempt; each call counts as one more failed attempt.
func (b *Backoff) Next() time.Duration {
	r := rand.Float64
	if b.Random != nil {
		r = b.Random
	}
	d := DelayFor(b.attempt, r())
	if b.attempt < maxExponent {
		b.attempt++
	}
	return d
}

// OnClosed: a connection ended after it was up for up (0: it never opened); one that lasted a minute resets the
// wait.
func (b *Backoff) OnClosed(up time.Duration) {
	if up >= BackoffReset {
		b.Reset()
	}
}

// Reset starts over at 2 s.
func (b *Backoff) Reset() { b.attempt = 0 }

// DelayFor is the wait after attempt failures (0 = the first), r in [0, 1) choosing the jitter; never above 5 min.
func DelayFor(attempt int, r float64) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	if attempt > maxExponent {
		attempt = maxExponent
	}
	base := BackoffBase << attempt
	if base > BackoffMax || base <= 0 {
		base = BackoffMax
	}
	if r < 0 {
		r = 0
	}
	if r > 1 {
		r = 1
	}
	d := time.Duration(float64(base) * (1 - jitter + 2*jitter*r))
	if d > BackoffMax {
		d = BackoffMax
	}
	return d.Round(time.Millisecond)
}
