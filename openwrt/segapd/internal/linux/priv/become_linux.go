package priv

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"strings"
	"syscall"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
)

// rights are segap.service's, in setpriv's words.
const rights = "-all,+net_admin,+net_raw,+net_bind_service"

// Become runs this command, typed or started by root, as segapduser with segap.service's rights: root must not work in folders
// that are segapduser's. done is false when there is nothing to change: this process isn't root, or the device has no such
// account (SegAP's package makes it).
//
// The command gets no terminal. segapduser's other processes could reach into it, and with root's terminal type for root.
func Become(args []string) (code int, done bool) {
	if os.Geteuid() != 0 {
		return 0, false
	}
	u, err := user.Lookup(roothelper.Segapd)
	if err != nil {
		return 0, false
	}
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, "segapd:", err)
		return 1, true
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	c := exec.CommandContext(ctx, "/usr/bin/setpriv", append([]string{"--reuid=" + u.Uid, "--regid=" + u.Gid, "--init-groups",
		"--inh-caps=" + rights, "--ambient-caps=" + rights, "--bounding-set=" + rights, "--no-new-privs", "--", exe}, args...)...)
	c.Cancel = func() error { return c.Process.Signal(syscall.SIGTERM) }
	c.Dir = "/"
	c.Env = environ(os.Environ())
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if fi, err := os.Stdin.Stat(); err == nil && fi.Mode()&os.ModeCharDevice == 0 {
		c.Stdin = os.Stdin
	}
	// Through a pipe, also where it is a file: the wrapped writer is no *os.File.
	c.Stdout, c.Stderr = struct{ io.Writer }{os.Stdout}, struct{ io.Writer }{os.Stderr}
	err = c.Run()
	var exit *exec.ExitError
	switch {
	case err == nil:
		return 0, true
	case errors.As(err, &exit) && exit.ExitCode() >= 0:
		return exit.ExitCode(), true
	}
	fmt.Fprintln(os.Stderr, "segapd: as the user "+roothelper.Segapd+":", err)
	return 1, true
}

// environ is what the command gets of root's environment. Everybody with its user can read it there, and root's may have a secret.
func environ(all []string) []string {
	var out []string
	for _, v := range all {
		switch name, _, _ := strings.Cut(v, "="); name {
		case "PATH", "LANG", "LC_ALL", "TZ", "SERVICE_RESULT":
			out = append(out, v)
		}
	}
	return out
}
