package priv

import (
	"errors"
	"io/fs"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Console talks to a HaLow board's serial console. The first time after the board was plugged in the helper has to give it to
// segapduser.
type Console struct {
	usb.Console
	Sys system.System
}

// Talk is usb.Console's.
func (c Console) Talk(tty, line string, wait time.Duration, done func(out string) bool) (string, error) {
	out, err := c.Console.Talk(tty, line, wait, done)
	if !errors.Is(err, fs.ErrPermission) {
		return out, err
	}
	if err := platform.AskRoot(c.Sys, platform.ActTty, platform.RootTty{Tty: tty}); err != nil {
		return "", err
	}
	return c.Console.Talk(tty, line, wait, done)
}
