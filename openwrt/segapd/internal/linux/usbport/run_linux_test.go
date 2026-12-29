package usbport

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// terminal is a new one: what the far end holds, and its name.
func terminal(t *testing.T) (*os.File, string) {
	t.Helper()
	m, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Skip("no terminals here:", err)
	}
	t.Cleanup(func() { m.Close() })
	var n, unlock uint32
	for _, c := range []struct {
		req uintptr
		arg *uint32
	}{{syscall.TIOCSPTLCK, &unlock}, {syscall.TIOCGPTN, &n}} {
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), c.req, uintptr(unsafe.Pointer(c.arg))); e != 0 {
			t.Fatal(e)
		}
	}
	return m, fmt.Sprintf("/dev/pts/%d", n)
}

// typed starts argv as if somebody typed it on the terminal.
func typed(t *testing.T, tty string, env []string, argv ...string) *exec.Cmd {
	t.Helper()
	f, err := os.OpenFile(tty, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	c := exec.Command(argv[0], argv[1:]...)
	c.Env = append(os.Environ(), env...)
	c.Stdin, c.Stdout, c.Stderr = f, f, f
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Process.Kill(); _ = c.Wait() })
	return c
}

func TestFreeTTY(t *testing.T) {
	_, tty := terminal(t)
	if left := freeTTY(tty); left != "" {
		t.Errorf("nobody has it open, but %s", left)
	}
	c := typed(t, tty, nil, "sh", "-c", "exec sleep 60 </dev/tty >/dev/null 2>&1") // its link says /dev/tty
	ended := make(chan error, 1)
	go func() { _, err := c.Process.Wait(); ended <- err }()
	link := fmt.Sprintf("/proc/%d/fd/0", c.Process.Pid)
	for i := 0; ; i++ {
		if to, _ := os.Readlink(link); to == "/dev/tty" {
			break
		} else if i == 50 {
			t.Fatalf("%s is %s", link, to)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if left := freeTTY(tty); left != "" {
		t.Errorf("%s stays", left)
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Error("a program that has the terminal open as /dev/tty goes on")
	}

	f, err := os.OpenFile(tty, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if freeTTY(tty) == "" {
		t.Error("the kernel hangs: this program itself has it open")
	}
}

// TestApart types a command on the terminal that it then frees, as `segapd usbport down` does on the console.
func TestApart(t *testing.T) {
	if tty := os.Getenv("SEGAP_TEST_TTY"); tty != "" { // the command
		if again, _ := apart(tty); again {
			return
		}
		left := freeTTY(tty)
		fmt.Fprintln(os.Stderr, "nobody reads this any more")
		_ = os.WriteFile(os.Getenv("SEGAP_TEST_OUT"), []byte(fmt.Sprintf("left=%q terminal=%d", left, ttyOf("self"))), 0o600)
		return
	}
	_, tty := terminal(t)
	out := t.TempDir() + "/out"
	c := typed(t, tty, []string{"SEGAP_TEST_TTY=" + tty, "SEGAP_TEST_OUT=" + out}, os.Args[0], "-test.run=^TestApart$")
	go c.Process.Wait()
	for i := 0; i < 100; i++ {
		if data, err := os.ReadFile(out); err == nil && len(data) > 0 {
			if got := string(data); !strings.Contains(got, `left="" terminal=0`) {
				t.Error(got)
			}
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Error("the command ended with its terminal")
}
