package roothelper

import (
	"time"
)

const (
	freeTries = 5
	firstWait = 2 * time.Second
	maxWait   = 5 * time.Minute
	forgetTry = time.Hour // after the last wrong try

	// Checks in a minute. The cable and the web page have limits of their own, so that nobody on the network can keep the
	// owner out at the cable. Web addresses from which nobody logged in lately leave a share to the others.
	window        = time.Minute
	cableChecks   = 6
	webChecks     = 14
	strangeChecks = webChecks - 4
)

// limiter slows down guessing: waits that grow per source and account, never a lock, and the limits of a minute. It
// counts in memory. Only those tries are counted that it let through, so its size has a limit too.
type limiter struct {
	now   func() time.Time
	tries map[tryKey]*tries
	cable []time.Time // the checks of the last minute
	web   []webCheck
}

// tryKey: an own count per account, or a login with one password would clear the guesses at the other.
type tryKey struct{ from, user string }

type tries struct {
	wrong int
	last  time.Time
	until time.Time
}

type webCheck struct {
	at      time.Time
	strange bool
}

func newLimiter(now func() time.Time) *limiter {
	return &limiter{now: now, tries: map[tryKey]*tries{}}
}

func waitError(d time.Duration) *Error {
	s := int((d + time.Second - 1) / time.Second)
	e := refuse(CodeWait, "Too many tries. Try again in %d s.", s)
	e.WaitS = s
	return e
}

// allow counts a check that may run now; else it says how long to wait.
func (l *limiter) allow(from, user string, known bool) *Error {
	now := l.now()
	for k, t := range l.tries {
		if now.Sub(t.last) >= forgetTry {
			delete(l.tries, k)
		}
	}
	if t := l.tries[tryKey{from, user}]; t != nil && now.Before(t.until) {
		return waitError(t.until.Sub(now))
	}
	if from == FromCable {
		for len(l.cable) > 0 && now.Sub(l.cable[0]) >= window {
			l.cable = l.cable[1:]
		}
		if len(l.cable) >= cableChecks {
			return waitError(l.cable[0].Add(window).Sub(now))
		}
		l.cable = append(l.cable, now)
		return nil
	}
	for len(l.web) > 0 && now.Sub(l.web[0].at) >= window {
		l.web = l.web[1:]
	}
	strange, first := 0, time.Time{}
	for _, c := range l.web {
		if c.strange {
			if strange++; strange == 1 {
				first = c.at
			}
		}
	}
	if len(l.web) >= webChecks {
		return waitError(l.web[0].at.Add(window).Sub(now))
	}
	if !known && strange >= strangeChecks {
		return waitError(first.Add(window).Sub(now))
	}
	l.web = append(l.web, webCheck{now, !known})
	return nil
}

func (l *limiter) wrong(from, user string) *Error {
	k := tryKey{from, user}
	t := l.tries[k]
	if t == nil {
		t = &tries{}
		l.tries[k] = t
	}
	t.wrong++
	t.last = l.now()
	e := refuse(CodeWrong, "Wrong password.")
	if t.wrong < freeTries {
		e.TriesLeft = freeTries - t.wrong
		return e
	}
	wait := firstWait
	for i := freeTries; i < t.wrong && wait < maxWait; i++ {
		wait *= 2
	}
	wait = min(wait, maxWait)
	t.until = t.last.Add(wait)
	e.WaitS = int(wait / time.Second)
	return e
}

func (l *limiter) right(from, user string) { delete(l.tries, tryKey{from, user}) }
