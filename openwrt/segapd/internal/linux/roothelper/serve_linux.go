package roothelper

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const (
	maxLine = 8 << 10
	// maxOpen is per user: segapd can't use up the console's connections.
	maxOpen = 8
)

// callers says who may connect: root and segapd's user. It is looked up each time, as the account may be made anew.
type callers struct {
	passwd string
	mu     sync.Mutex
	open   map[uint32]int
}

func (c *callers) enter(uid uint32) bool {
	if uid != 0 {
		f, err := fields(c.passwd, Segapd, 7)
		if err != nil || f == nil || f[2] != strconv.FormatUint(uint64(uid), 10) {
			return false
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.open[uid] >= maxOpen {
		return false
	}
	c.open[uid]++
	return true
}

func (c *callers) leave(uid uint32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.open[uid]--; c.open[uid] <= 0 {
		delete(c.open, uid)
	}
}

// peerOf asks the kernel who opened the connection.
func peerOf(c *net.UnixConn) (peer, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return peer{}, err
	}
	var cred *syscall.Ucred
	var cerr error
	if err := raw.Control(func(fd uintptr) {
		cred, cerr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return peer{}, err
	}
	if cerr != nil {
		return peer{}, cerr
	}
	return peer{cred.Uid}, nil
}

// serve answers until ctx ends.
func (h *Helper) serve(ctx context.Context, l *net.UnixListener, c *callers) error {
	stop := context.AfterFunc(ctx, func() { _ = l.Close() })
	defer stop()
	var wg sync.WaitGroup
	defer wg.Wait() // a password that is being set gets finished
	for {
		conn, err := l.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			h.logf("accept: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		p, err := peerOf(conn)
		if err != nil || !c.enter(p.uid) {
			_ = conn.Close()
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer c.leave(p.uid)
			defer conn.Close()
			h.answer(p, conn)
		}()
	}
}

func (h *Helper) answer(p peer, conn *net.UnixConn) {
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	line, err := bufio.NewReader(io.LimitReader(conn, maxLine)).ReadBytes('\n')
	res := answer{Error: errRequest}
	if err == nil {
		res = h.handle(p, line)
	}
	data, err := json.Marshal(res)
	if err != nil {
		return
	}
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = conn.Write(append(data, '\n'))
}

// listen makes the socket for root and segapd's group.
func listen(path, passwd string) (*net.UnixListener, error) {
	if err := ownDirOr(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
		c.Close()
		return nil, errors.New("it runs already")
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	// Until the group is right, only root can connect (the umask of Main).
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	f, err := fields(passwd, Segapd, 7)
	if err == nil && f == nil {
		err = fmt.Errorf("there is no user %s: %s %s", Segapd, accounts, Segapd)
	}
	if err == nil {
		var gid int
		if gid, err = strconv.Atoi(f[3]); err == nil {
			if err = os.Chown(path, -1, gid); err == nil {
				err = os.Chmod(path, 0o660)
			}
		}
	}
	if err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

// ownDirOr is ownDir for a folder that others may look into.
func ownDirOr(dir string, mode os.FileMode) error {
	if _, err := os.Lstat(dir); errors.Is(err, fs.ErrNotExist) {
		if err := os.Mkdir(dir, 0o700); err != nil {
			return err
		}
		if err := os.Chmod(dir, mode); err != nil { // not cut by the umask
			return err
		}
	}
	return ownDir(dir)
}

// Main is "segapd root-helper": the service segap-root. version is SegAP's.
func Main(version string) int {
	logf := func(format string, a ...any) { fmt.Fprintf(os.Stderr, format+"\n", a...) }
	if os.Geteuid() != 0 {
		logf("segapd root-helper: only as root, by the service segap-root")
		return 1
	}
	syscall.Umask(0o077)
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	h := newHelper(NewPasswords(logf), time.Now, logf)
	h.device(NewDevice(version, logf))
	if _, err := h.pw.State(); err != nil { // makes the record, and tells a wrong folder at once
		logf("segapd root-helper: %v", err)
		return 1
	}
	l, err := listen(Socket, h.pw.passwd)
	if err != nil {
		logf("segapd root-helper: %v", err)
		return 1
	}
	notifyReady()
	if err := h.serve(ctx, l, &callers{passwd: h.pw.passwd, open: map[uint32]int{}}); err != nil {
		logf("segapd root-helper: %v", err)
		return 1
	}
	return 0
}

// notifyReady tells systemd (Type=notify) that the socket is there: segap.service starts after that.
func notifyReady() {
	name := os.Getenv("NOTIFY_SOCKET")
	if name == "" {
		return
	}
	c, err := net.Dial("unixgram", name) // a leading @ is an abstract name for Go too
	if err != nil {
		return
	}
	defer c.Close()
	_, _ = c.Write([]byte("READY=1"))
}
