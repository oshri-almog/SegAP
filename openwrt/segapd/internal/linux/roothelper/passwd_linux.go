package roothelper

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const usage = `usage: segapd passwd [segapduser | segapmanaguser]
         set the password of SegAP's web page and USB console (segapduser, also without a name), or the one for the
         management server on the USB console (segapmanaguser). It is asked twice; without a terminal it is one line
         of the input
       segapd passwd --status
         who set them and when
       segapd passwd --server on | off
         may the management server set them?
`

// Passwd is "segapd passwd". It needs sudo and works without the helper, also when SegAP doesn't run.
func Passwd(args []string) int {
	syscall.Umask(0o077)
	if err := passwd(args, os.Geteuid(), NewPasswords(func(string, ...any) {}), os.Stdin, os.Stdout, os.Stderr); err != nil {
		if errors.Is(err, errUsage) {
			fmt.Fprint(os.Stderr, usage)
			return 2
		}
		fmt.Fprintln(os.Stderr, "segapd passwd:", err)
		return 1
	}
	return 0
}

var errUsage = errors.New("usage")

func passwd(args []string, uid int, p *Passwords, in *os.File, out, prompt io.Writer) error {
	user := Segapd
	switch {
	case len(args) == 0:
	case len(args) == 1 && validUser(args[0]):
		user = args[0]
	case len(args) == 1 && args[0] == "--status":
	case len(args) == 2 && args[0] == "--server" && (args[1] == "on" || args[1] == "off"):
	default:
		return errUsage
	}
	if uid != 0 {
		return errors.New("it needs root: sudo segapd passwd")
	}
	rep, err := p.State()
	if err != nil {
		return err
	}
	if len(args) > 0 && args[0] == "--status" {
		fmt.Fprint(out, rep.text())
		return nil
	}
	if len(args) == 2 {
		if err := p.AllowServer(args[1] == "on"); err != nil {
			return err
		}
		if args[1] == "on" {
			fmt.Fprintln(out, "The management server may set these passwords.")
		} else {
			fmt.Fprintln(out, "The management server can't set these passwords any more.")
		}
		return nil
	}
	if rep.Users[user].State == StateMissing {
		return errMissing(user)
	}
	password, err := newPassword(user, in, prompt)
	if err != nil {
		return err
	}
	if _, err := p.SetPlain(user, password, ByBoard, nil); err != nil {
		return err
	}
	if user == Segapd {
		fmt.Fprintln(out, "Set. It is for SegAP's web page and its USB console, with the name segapduser.")
	} else {
		fmt.Fprintln(out, "Set. It is for the management server on the USB console, with the name segapmanaguser.")
	}
	return nil
}

func (r Report) text() string {
	var b strings.Builder
	by := map[string]string{ByBoard: "on the board", ByWeb: "on the web page", ByConsole: "over the USB console", ByServer: "by the management server"}
	for _, user := range []string{Segapd, Manager} {
		a := r.Users[user]
		text := "no such user on this board"
		switch a.State {
		case StateSet:
			text = "set"
			if s := by[a.By]; s != "" {
				text += " " + s + ", " + time.UnixMilli(a.At).Format("2 Jan 2006 15:04")
			}
		case StateNone:
			text = "no password: this login is locked"
		}
		fmt.Fprintf(&b, "%-16s %s\n", user, text)
	}
	on := "may set them"
	if !r.Server {
		on = "can't set them (segapd passwd --server on)"
	}
	fmt.Fprintf(&b, "%-16s %s\n", "server", on)
	return b.String()
}

// newPassword asks twice on a terminal, without showing what is typed; else it reads one line.
func newPassword(user string, in *os.File, prompt io.Writer) (string, error) {
	r := bufio.NewReader(io.LimitReader(in, 4096))
	restore, err := hideInput(in)
	if err != nil { // no terminal
		line, err := readLine(r)
		if err != nil {
			return "", err
		}
		return line, CheckRule(line)
	}
	defer restore()
	fmt.Fprintf(prompt, "%d to %d characters: English letters, digits and signs.\nNew password for %s: ", minLen, maxLen, user)
	first, err := readLine(r)
	fmt.Fprintln(prompt)
	if err == nil {
		err = CheckRule(first)
	}
	if err != nil {
		return "", err
	}
	fmt.Fprint(prompt, "The same again: ")
	second, err := readLine(r)
	fmt.Fprintln(prompt)
	if err != nil {
		return "", err
	}
	if first != second {
		return "", errors.New("the two passwords differ. Nothing was changed")
	}
	return first, nil
}

func readLine(r *bufio.Reader) (string, error) {
	line, err := r.ReadString('\n')
	if err != nil && (err != io.EOF || line == "") {
		return "", errors.New("no password was typed. Nothing was changed")
	}
	return strings.TrimRight(line, "\r\n"), nil
}

// hideInput switches the terminal's echo off until restore, also when the program is ended meanwhile.
func hideInput(f *os.File) (restore func(), err error) {
	var old syscall.Termios
	if err := termios(f, syscall.TCGETS, &old); err != nil {
		return nil, err
	}
	hidden := old
	hidden.Lflag &^= syscall.ECHO
	hidden.Lflag |= syscall.ICANON | syscall.ISIG
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	if err := termios(f, syscall.TCSETS, &hidden); err != nil {
		signal.Stop(sig)
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-sig:
			_ = termios(f, syscall.TCSETS, &old)
			fmt.Fprintln(os.Stderr, "\nNothing was changed.")
			os.Exit(130)
		case <-done:
		}
	}()
	return func() {
		_ = termios(f, syscall.TCSETS, &old)
		signal.Stop(sig)
		close(done)
	}, nil
}

func termios(f *os.File, req uintptr, t *syscall.Termios) error {
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), req, uintptr(unsafe.Pointer(t))); e != 0 {
		return e
	}
	return nil
}
