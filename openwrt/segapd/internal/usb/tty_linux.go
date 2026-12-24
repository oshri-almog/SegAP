//go:build linux

package usb

import (
	"errors"
	"fmt"
	"syscall"
	"time"
	"unsafe"
)

// termios is the kernel's struct termios (TCGETS/TCSETS), with room for the largest c_cc (MIPS has 23 entries,
// the others 19): the kernel reads and writes only its own size. No speed fields: the speed is in c_cflag.
type termios struct {
	Iflag, Oflag, Cflag, Lflag uint32
	Line                       uint8
	Cc                         [32]uint8
}

// The flag bits common to every Linux architecture SegAP is built for (the MIPS-specific ones are in
// tty_mips.go / tty_generic.go).
const (
	tIGNBRK  = 0x1
	tBRKINT  = 0x2
	tPARMRK  = 0x8
	tISTRIP  = 0x20
	tINLCR   = 0x40
	tIGNCR   = 0x80
	tICRNL   = 0x100
	tIXON    = 0x400
	tIXOFF   = 0x1000
	tOPOST   = 0x1
	tCBAUD   = 0x100f
	tCSIZE   = 0x30
	tCS8     = 0x30
	tCREAD   = 0x80
	tPARENB  = 0x100
	tCLOCAL  = 0x800
	tB115200 = 0x1002
	tIFLUSH  = 0 // TCIFLUSH
)

func ioctl(fd int, req uintptr, arg unsafe.Pointer) error {
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(arg)); e != 0 {
		return e
	}
	return nil
}

// TTY talks to /dev/<tty> with termios set in code: no stty needed.
type TTY struct {
	Dir string // "/dev"
}

// rawTermios makes t raw, 8N1, 115200, reads returning after 0.1 s without data.
func rawTermios(t *termios) {
	t.Iflag &^= tIGNBRK | tBRKINT | tPARMRK | tISTRIP | tINLCR | tIGNCR | tICRNL | tIXON | tIXOFF
	t.Oflag &^= tOPOST
	t.Lflag &^= tECHO | tECHONL | tICANON | tISIG | tIEXTEN
	t.Cflag &^= tCSIZE | tPARENB | tCBAUD
	t.Cflag |= tCS8 | tCREAD | tCLOCAL | tB115200
	t.Cc[tVMIN] = 0
	t.Cc[tVTIME] = 1
}

// Talk is one conversation (see Console).
func (t TTY) Talk(tty, line string, wait time.Duration, done func(string) bool) (string, error) {
	dir := t.Dir
	if dir == "" {
		dir = "/dev"
	}
	path := dir + "/" + tty
	fd, err := syscall.Open(path, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return "", fmt.Errorf("%s: %w", path, err)
	}
	defer syscall.Close(fd)
	var tio termios
	if err := ioctl(fd, tTCGETS, unsafe.Pointer(&tio)); err != nil {
		return "", fmt.Errorf("%s is not a terminal: %w", path, err)
	}
	rawTermios(&tio)
	if err := ioctl(fd, tTCSETS, unsafe.Pointer(&tio)); err != nil {
		return "", fmt.Errorf("%s: can't set 115200 raw: %w", path, err)
	}
	if err := syscall.SetNonblock(fd, false); err != nil {
		return "", err
	}
	// Whatever the board printed before (log lines) is not this answer.
	_, _, _ = syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), tTCFLSH, tIFLUSH)

	msg := []byte("\n" + line + "\n")
	deadline := time.Now().Add(wait)
	for len(msg) > 0 {
		n, err := syscall.Write(fd, msg)
		if err != nil && !errors.Is(err, syscall.EINTR) && !errors.Is(err, syscall.EAGAIN) {
			return "", fmt.Errorf("%s: %w", path, err)
		}
		if n > 0 {
			msg = msg[n:]
		}
		if time.Now().After(deadline) {
			return "", fmt.Errorf("%s: write timed out", path)
		}
	}
	var out []byte
	buf := make([]byte, 4096)
	for time.Now().Before(deadline) {
		n, err := syscall.Read(fd, buf) // returns after VTIME (0.1 s) without data
		if n > 0 {
			out = append(out, buf[:n]...)
			if done != nil && done(string(out)) {
				break
			}
		}
		if err != nil && !errors.Is(err, syscall.EINTR) && !errors.Is(err, syscall.EAGAIN) {
			if len(out) > 0 {
				break // the board restarted while answering ("OK saved, rebooting")
			}
			return "", fmt.Errorf("%s: %w", path, err)
		}
		if n == 0 && err == nil {
			continue
		}
	}
	return string(out), nil
}
