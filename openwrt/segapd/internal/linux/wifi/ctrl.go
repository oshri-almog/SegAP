package wifi

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// Errors of the control socket.
var (
	errGone    = errors.New("hostapd isn't running")
	errTimeout = errors.New("hostapd doesn't answer")
	errRefused = errors.New("hostapd refused the command")
)

// ctrl is one connection to hostapd's control socket (datagrams on a unix socket). Its events come over the same
// connection as the answers, in any order; they start with "<level>", which no answer does.
//
// An answer has no number that ties it to its command. After a command that wasn't answered in time the connection is
// therefore closed: the late answer goes to an address that no longer exists, not to the next command.
type ctrl struct {
	conn    *net.UnixConn
	local   string
	events  func(string)
	req     sync.Mutex // one command at a time
	replies chan string
	waiting atomic.Bool
	dead    chan struct{}
	closing sync.Once
	slow    func()        // called after every slowAfter spent waiting for answers (nil: nothing)
	waited  time.Duration // since the last call of slow
}

// slowAfter is far below the watchdog's 30 s, and never reached by a hostapd that is well: it answers in milliseconds.
const slowAfter = 2 * time.Second

var ctrlSeq atomic.Int64

// localPrefix starts the names of this side's sockets for the access point ifname.
func localPrefix(ifname string) string { return "c-" + ifname + "-" }

// dialCtrl connects to hostapd's socket at remote; its own socket is made in dir. events is called for every event, in
// the reader's goroutine: it must be quick.
func dialCtrl(remote, dir, ifname string, events func(string)) (*ctrl, error) {
	local := filepath.Join(dir, fmt.Sprintf("%s%d-%d", localPrefix(ifname), os.Getpid(), ctrlSeq.Add(1)))
	_ = os.Remove(local)
	conn, err := net.DialUnix("unixgram", &net.UnixAddr{Name: local, Net: "unixgram"}, &net.UnixAddr{Name: remote, Net: "unixgram"})
	if err != nil {
		_ = os.Remove(local) // the bind may have worked before the connect failed
		return nil, ctrlError(err)
	}
	c := &ctrl{conn: conn, local: local, events: events, replies: make(chan string, 1), dead: make(chan struct{})}
	go c.read()
	return c, nil
}

// dropStale removes the sockets an earlier segapd left behind when it was killed.
func dropStale(dir, ifname string) {
	names, _ := filepath.Glob(filepath.Join(dir, localPrefix(ifname)+"*"))
	own := fmt.Sprintf("%s%d-", localPrefix(ifname), os.Getpid())
	for _, n := range names {
		if !strings.HasPrefix(filepath.Base(n), own) {
			_ = os.Remove(n)
		}
	}
}

func ctrlError(err error) error {
	var ne net.Error
	switch {
	case errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, syscall.ENOENT), errors.Is(err, syscall.ECONNRESET),
		errors.Is(err, syscall.ENOTCONN), errors.Is(err, syscall.EPIPE), errors.Is(err, net.ErrClosed):
		return errGone
	case errors.As(err, &ne) && ne.Timeout():
		return errTimeout
	}
	return fmt.Errorf("hostapd's control socket: %w", err)
}

func (c *ctrl) close() {
	c.closing.Do(func() {
		close(c.dead)
		_ = c.conn.Close()
		_ = os.Remove(c.local)
	})
}

// read hands out what arrives until the connection is closed. hostapd's answers have at most 4096 bytes.
func (c *ctrl) read() {
	buf := make([]byte, 64<<10)
	for {
		n, err := c.conn.Read(buf)
		if err != nil {
			c.close()
			return
		}
		msg := string(buf[:n])
		if text, ok := event(msg); ok {
			if c.events != nil {
				c.events(text)
			}
			continue
		}
		if c.waiting.Load() {
			select {
			case c.replies <- msg:
			default:
			}
		}
	}
}

// event is the text of "<3>AP-STA-CONNECTED ..."; ok is false for an answer.
func event(msg string) (text string, ok bool) {
	if len(msg) < 3 || msg[0] != '<' {
		return "", false
	}
	end := strings.IndexByte(msg, '>')
	if end < 2 || end > 4 {
		return "", false
	}
	for _, d := range msg[1:end] {
		if d < '0' || d > '9' {
			return "", false
		}
	}
	return strings.TrimSpace(msg[end+1:]), true
}

// ask sends cmd and returns the answer, which can be empty (the end of a list).
func (c *ctrl) ask(cmd string, limit time.Duration) (string, error) {
	c.req.Lock()
	defer c.req.Unlock()
	select {
	case <-c.dead:
		return "", errGone
	case <-c.replies: // an answer nobody asked for
	default:
	}
	c.waiting.Store(true)
	defer c.waiting.Store(false)
	begun := time.Now()
	defer func() {
		if c.waited += time.Since(begun); c.waited >= slowAfter {
			c.waited = 0
			if c.slow != nil {
				c.slow()
			}
		}
	}()
	end := begun.Add(limit)
	_ = c.conn.SetWriteDeadline(end) // hostapd's queue is full when it hangs
	if _, err := c.conn.Write([]byte(cmd)); err != nil {
		c.close()
		return "", ctrlError(err)
	}
	t := time.NewTimer(time.Until(end))
	defer t.Stop()
	select {
	case r := <-c.replies:
		return r, nil
	case <-c.dead:
		return "", errGone
	case <-t.C:
		c.close()
		return "", errTimeout
	}
}

// do is ask for a command that is answered with OK.
func (c *ctrl) do(cmd string, limit time.Duration) error {
	r, err := c.ask(cmd, limit)
	if err != nil {
		return err
	}
	if strings.TrimSpace(r) != "OK" {
		return errRefused
	}
	return nil
}
