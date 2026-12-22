//go:build !linux

package usb

import (
	"errors"
	"time"
)

// TTY needs Linux (segapd runs on OpenWrt); elsewhere it only builds.
type TTY struct{ Dir string }

func (TTY) Talk(tty, line string, wait time.Duration, done func(string) bool) (string, error) {
	return "", errors.New("the serial console needs Linux")
}
