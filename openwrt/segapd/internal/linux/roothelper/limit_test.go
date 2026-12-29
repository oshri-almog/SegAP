package roothelper

import (
	"fmt"
	"testing"
	"time"
)

func clocked() (*limiter, func(time.Duration)) {
	now := time.Unix(1800000000, 0)
	return newLimiter(func() time.Time { return now }), func(d time.Duration) { now = now.Add(d) }
}

func TestTheWaitDoublesAndNeverLocksForGood(t *testing.T) {
	l, pass := clocked()
	var got []int
	for i := 0; i < 16; i++ {
		if e := l.allow("192.0.2.1", Segapd, true); e != nil {
			t.Fatalf("try %d: %v", i, e)
		}
		e := l.wrong("192.0.2.1", Segapd)
		if want := max(0, 4-i); e.TriesLeft != want {
			t.Errorf("try %d: %d left, not %d", i, e.TriesLeft, want)
		}
		got = append(got, e.WaitS)
		if e.WaitS > 0 {
			if b := l.allow("192.0.2.1", Segapd, true); b == nil || b.Code != CodeWait || b.WaitS != e.WaitS {
				t.Fatalf("try %d: no wait: %v", i, b)
			}
			pass(time.Duration(e.WaitS)*time.Second - time.Millisecond)
			if b := l.allow("192.0.2.1", Segapd, true); b == nil || b.WaitS != 1 {
				t.Fatalf("try %d: too early: %v", i, b)
			}
			pass(time.Millisecond)
		}
	}
	if s := fmt.Sprint(got); s != "[0 0 0 0 2 4 8 16 32 64 128 256 300 300 300 300]" {
		t.Error(s)
	}
	l.right("192.0.2.1", Segapd)
	if e := l.wrong("192.0.2.1", Segapd); e.TriesLeft != 4 {
		t.Errorf("a login doesn't clear the wait: %+v", e)
	}
	pass(forgetTry)
	l.allow("192.0.2.9", Segapd, false)
	if len(l.tries) != 0 {
		t.Error("old tries are never forgotten")
	}
}

func TestOneLoginDoesNotClearTheOtherAccountsTries(t *testing.T) {
	l, _ := clocked()
	for i := 0; i < 4; i++ {
		l.wrong(FromCable, Manager)
		l.right(FromCable, Segapd)
	}
	if e := l.wrong(FromCable, Manager); e.TriesLeft != 0 || e.WaitS == 0 {
		t.Errorf("%+v", e)
	}
	if e := l.allow(FromCable, Segapd, true); e != nil {
		t.Errorf("the other account waits too: %v", e)
	}
}

func TestTheCableAndTheWebHaveTheirOwnLimits(t *testing.T) {
	l, pass := clocked()
	addr := 0
	web := func(known bool) *Error { // another address each time
		addr++
		return l.allow(fmt.Sprintf("192.0.2.%d", addr), Segapd, known)
	}
	n := 0
	for web(false) == nil {
		n++
	}
	if n != 10 {
		t.Errorf("%d checks from unknown addresses", n)
	}
	pass(20 * time.Second)
	for n = 0; web(true) == nil; n++ {
	}
	if n != 4 {
		t.Errorf("%d more from known ones", n)
	}
	if e := web(false); e == nil || e.WaitS != 40 {
		t.Errorf("%+v", e)
	}
	for n = 0; l.allow(FromCable, Segapd, false) == nil; n++ {
	}
	if n != 6 {
		t.Errorf("%d checks over the cable while the web is used up", n)
	}
	pass(40 * time.Second)
	if e := web(false); e != nil {
		t.Errorf("after a minute: %v", e)
	}
	if e := l.allow(FromCable, Segapd, false); e == nil || e.WaitS != 20 {
		t.Errorf("the cable: %+v", e)
	}
	pass(20 * time.Second)
	if e := l.allow(FromCable, Segapd, false); e != nil {
		t.Errorf("the cable after a minute: %v", e)
	}
}
