package roothelper

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

// TestReal asks the running helper of a Debian system (test/linux/users/helper.sh): ROOTHELPER_REAL=1 as root, segapd
// as segapduser; change and wrong: only one request (realOne). It uses up the tries of a minute.
func TestReal(t *testing.T) {
	who := os.Getenv("ROOTHELPER_REAL")
	if who == "" {
		t.Skip("only in test/linux/users/helper.sh")
	}
	if who == "change" || who == "wrong" {
		realOne(t, who)
		return
	}
	data, err := os.ReadFile("/tmp/secrets")
	if err != nil {
		t.Fatal(err)
	}
	s := strings.Split(string(data), "\n")
	p1, p2, h1, h2 := s[0], s[1], s[2], s[3]
	c := Client{}
	rep, err := c.State()
	if err != nil {
		t.Fatal(err)
	}
	if who == "segapd" {
		p1, h1, p2, h2 = p2, h2, p1, h1
	}
	n := rep.Users[Segapd].N
	if rep, err = c.Set(Set{User: Segapd, By: ByServer, Hash: h1, Op: "real-op-1-" + who, Record: rep.Record, N: n}); err != nil {
		t.Fatal(err)
	}
	if a := rep.Users[Segapd]; a.N != n+1 || a.By != ByServer || a.State != StateSet {
		t.Errorf("%+v", a)
	}
	if _, err := c.Set(Set{User: Segapd, By: ByServer, Hash: h2, Op: "real-op-2-" + who, Record: rep.Record, N: n}); code(err) != CodeConflict {
		t.Errorf("an old number: %v", err)
	}
	from := "192.0.2.1"
	start := time.Now()
	if _, err := c.Check(Segapd, p1, from); err != nil {
		t.Errorf("the server's password: %v", err)
	}
	t.Logf("real login: %d ms", time.Since(start).Milliseconds())
	var e *Error
	if _, err := c.Check(Segapd, p2, from); !errors.As(err, &e) || e.Code != CodeWrong || e.TriesLeft != 4 {
		t.Errorf("a wrong password: %+v", err)
	}
	if rep, err = c.Set(Set{User: Segapd, By: ByWeb, Password: p2, Old: p1, From: from}); err != nil || rep.Users[Segapd].N != n+2 {
		t.Errorf("%+v %v", rep, err)
	}
	if _, err := c.Check(Segapd, p2, from); err != nil {
		t.Errorf("the password from the web page: %v", err)
	}
	_, err = c.Check(Segapd, p2, FromCable)
	if who == "segapd" {
		if code(err) != CodeForbidden {
			t.Errorf("the cable as segapd: %v", err)
		}
		return
	}
	if err != nil {
		t.Errorf("the cable: %v", err)
	}
	if _, err = c.Set(Set{User: Manager, By: ByServer, Hash: h1, Op: "real-op-3-" + who, Record: rep.Record, N: rep.Users[Manager].N}); err != nil {
		t.Errorf("the other account: %v", err)
	}
	if _, err := c.Check(Manager, p1, FromCable); err != nil {
		t.Errorf("the other account's password: %v", err)
	}
	for i := 0; i < 5; i++ {
		_, _ = c.Check(Segapd, p1, "198.51.100.7")
	}
	if _, err := c.Check(Segapd, p2, "198.51.100.7"); code(err) != CodeWait {
		t.Errorf("after five wrong ones: %v", err)
	}
}

// realOne is a change by the server, or a wrong password from ROOTHELPER_FROM.
func realOne(t *testing.T, what string) {
	c := Client{}
	if what == "wrong" {
		if _, err := c.Check(Segapd, "test-only-wrong", os.Getenv("ROOTHELPER_FROM")); code(err) != CodeWrong {
			t.Error(err)
		}
		return
	}
	data, err := os.ReadFile("/tmp/secrets")
	if err != nil {
		t.Fatal(err)
	}
	rep, err := c.State()
	if err != nil {
		t.Fatal(err)
	}
	hash, n := strings.Split(string(data), "\n")[3], rep.Users[Segapd].N
	rep, err = c.Set(Set{User: Segapd, By: ByServer, Hash: hash, Op: "real-op-stop", Record: rep.Record, N: n})
	if a := rep.Users[Segapd]; err != nil || a.State != StateSet || a.N != n+1 || a.Op != "real-op-stop" {
		t.Errorf("%+v %v", a, err)
	}
}
