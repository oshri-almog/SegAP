package usbport

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	sysNet     = "/sys/class/net"
	udcDir     = "/sys/class/udc"
	gadgetRoot = "/sys/kernel/config/usb_gadget"
	gadget     = gadgetRoot + "/segap"
	gadgetConf = gadget + "/configs/c.1"
	acmFunc    = gadget + "/functions/acm.usb0"
	ncmFunc    = gadget + "/functions/ncm.usb0"

	consoleTTY = "/dev/ttyGS0"

	// Manufacturer is what a host tells the board by: the USB id is the kernel's generic one.
	Manufacturer = "SegAP"
	product      = "SegAP USB port"
	// Windows remembers a device's descriptors by its ids and this version: raise it when they change. (0x0100 was a
	// rescue link with the network first.)
	bcdDevice = "0x0200"
)

// udc is the device controller, "" when the board has none that is switched on.
func (p *Port) udc() string {
	if names, _ := p.Sys.ListDir(udcDir); len(names) > 0 {
		return names[0]
	}
	return ""
}

// support says whether the port can work on this board, and if not why and what to do.
func (p *Port) support() (ok bool, reason, hint string) {
	if p.udc() != "" {
		return true, "", ""
	}
	model := p.model()
	line := ""
	switch {
	case !strings.HasPrefix(model, "Raspberry Pi"):
		return false, "This board has no USB port that works as a device.", ""
	case strings.Contains(model, "Zero"):
		line = "dtoverlay=dwc2"
	case strings.Contains(model, "Pi 4"), strings.Contains(model, "Pi 5"), strings.Contains(model, "Compute Module 4"),
		strings.Contains(model, "Compute Module 5"):
		line = "dtoverlay=dwc2,dr_mode=peripheral"
	default:
		return false, "This Raspberry Pi has no USB port that works as a device.", ""
	}
	const file = "/boot/firmware/config.txt"
	data, _ := p.Sys.ReadFile(file)
	there, host := false, ""
	for _, l := range strings.Split(string(data), "\n") {
		l = strings.TrimSpace(l)
		there = there || l == line
		if strings.HasPrefix(l, "dtoverlay=dwc2,") && strings.Contains(l, "dr_mode=host") {
			host = l
		}
	}
	// A Zero has only this one port for data.
	only := strings.Contains(model, "Zero")
	if host == "" && !(only && p.plugged()) {
		if there {
			return false, "The USB port is not a device port yet.", "The line " + line + " is in " + file + " already. Restart the board."
		}
		if only {
			hint = "After this change nothing can be plugged into this port any more: no USB Wi-Fi, no HaLow board, no network cable. "
		}
		return false, "The USB port is not switched to device mode.", hint + "Add this line at the end of " + file + " and restart the board: " + line
	}
	// The way to it may be a way out: somebody who follows this over a USB network cable can't come back.
	hint = "Leave it so if you need what is plugged into this port. As a device port it no longer serves USB Wi-Fi, HaLow boards or a network " +
		"cable, and a board that is connected that way can't be reached any more. To change it all the same, "
	if host != "" {
		return false, "The USB port works as a host now.", hint + "replace the line " + host + " in " + file + " by this one and restart the board: " + line
	}
	if there {
		return false, "The USB port works as a host until the board restarts.", "Then it no longer serves what is plugged into it (USB Wi-Fi, HaLow " +
			"boards, a network cable), and a board that is connected that way can't be reached any more. To keep it as a host, take this line out of " +
			file + " before a restart: " + line
	}
	return false, "The USB port works as a host now.", hint + "add this line at the end of " + file + " and restart the board: " + line
}

// plugged: something is plugged into one of the board's USB ports ("usb1" is a port itself, "1-0:1.0" its hub).
func (p *Port) plugged() bool {
	names, _ := p.Sys.ListDir("/sys/bus/usb/devices")
	for _, n := range names {
		if !strings.HasPrefix(n, "usb") && !strings.Contains(n, ":") {
			return true
		}
	}
	return false
}

func (p *Port) write(path, value string) error { return p.Sys.WriteFile(path, []byte(value+"\n")) }

// prepare gets configfs and the controller ready; nothing of a running port changes.
func (p *Port) prepare() (udc string, err error) {
	if !system.Exists(p.Sys, gadgetRoot) {
		if err := p.Sys.Exec("modprobe", "libcomposite"); err != nil {
			return "", fmt.Errorf("this system can't be a USB device: %w", err)
		}
		if !system.Exists(p.Sys, gadgetRoot) {
			if err := p.Sys.Exec("mount", "-t", "configfs", "none", "/sys/kernel/config"); err != nil {
				return "", err
			}
		}
	}
	// The controller's number can change, and at boot it comes late.
	for i := 0; ; i++ {
		if udc = p.udc(); udc != "" {
			break
		}
		if i == 20 {
			_, reason, _ := p.support()
			return "", errors.New(reason)
		}
		p.Sleep(500 * time.Millisecond)
	}
	names, _ := p.Sys.ListDir(gadgetRoot)
	for _, n := range names {
		if dir := gadgetRoot + "/" + n; dir != gadget && readTrim(p.Sys, dir+"/UDC") == udc {
			return "", fmt.Errorf("another program uses the USB port (gadget %q): switch that off first", n)
		}
	}
	// A driver that needs no configfs, for example g_ether.
	if fn := readTrim(p.Sys, udcDir+"/"+udc+"/function"); fn != "" && readTrim(p.Sys, gadget+"/UDC") == "" {
		return "", fmt.Errorf("another driver uses the USB port (%s): switch that off first (sudo modprobe -r %s)", fn, fn)
	}
	return udc, nil
}

// unplug takes the device off the cable; its parts stay.
func (p *Port) unplug() error {
	if readTrim(p.Sys, gadget+"/UDC") == "" {
		return nil
	}
	return p.write(gadget+"/UDC", "")
}

// plug builds the device with the network's addresses and puts it on the cable. The console is the first function:
// Android's engine looks for it at interface 1.0. It is made once and stays through every change of the role, because
// the kernel removes it only when no program has it open and waits for that without an end. The network part is made anew
// each time: its addresses can't change while it is in use.
func (p *Port) plug(udc string, id identity, board, host string) error {
	if err := p.unplug(); err != nil {
		return err
	}
	if err := p.dropNetwork(); err != nil {
		return err
	}
	set := func(dir string, kv ...string) error {
		if err := p.Sys.MkdirAll(dir); err != nil {
			return err
		}
		for i := 0; i < len(kv); i += 2 {
			if err := p.write(dir+"/"+kv[i], kv[i+1]); err != nil {
				return err
			}
		}
		return nil
	}
	steps := []func() error{
		func() error {
			return set(gadget, "idVendor", "0x1d6b", "idProduct", "0x0104", "bcdDevice", bcdDevice, "bcdUSB", "0x0200",
				"bDeviceClass", "0xEF", "bDeviceSubClass", "0x02", "bDeviceProtocol", "0x01") // interfaces are grouped (IAD)
		},
		func() error {
			return set(gadget+"/strings/0x409", "manufacturer", Manufacturer, "product", product, "serialnumber", id.Serial)
		},
		func() error { return set(gadgetConf, "bmAttributes", "0x80", "MaxPower", "500") }, // the cable also powers the board
		func() error { return set(gadgetConf+"/strings/0x409", "configuration", "Console and network") },
		func() error { return set(acmFunc) },
		func() error {
			// Not a modem: ModemManager on a Linux host would type into it. Older kernels don't have the setting, and
			// none takes it (EBUSY) once the console is part of the device.
			if _, err := p.Sys.Readlink(gadgetConf + "/acm.usb0"); err == nil || !system.Exists(p.Sys, acmFunc+"/protocol") {
				return nil
			}
			return p.write(acmFunc+"/protocol", "0")
		},
		func() error { return p.link(acmFunc, gadgetConf+"/acm.usb0") },
		func() error {
			return set(ncmFunc, "dev_addr", board, "host_addr", host, "ifname", strings.TrimSuffix(Dev, "0")+"%d")
		},
		func() error {
			// Windows 10 finds its driver by this; Windows 11 goes by the class.
			return p.write(ncmFunc+"/os_desc/interface.ncm/compatible_id", "WINNCM")
		},
		func() error { return p.link(ncmFunc, gadgetConf+"/ncm.usb0") },
		func() error { return set(gadget+"/os_desc", "use", "1", "b_vendor_code", "0xcd", "qw_sign", "MSFT100") },
		func() error { return p.link(gadgetConf, gadget+"/os_desc/c.1") },
		func() error {
			p.Sleep(time.Second) // the host has to notice that the old device is gone
			return p.write(gadget+"/UDC", udc)
		},
	}
	for _, step := range steps {
		if err := step(); err != nil {
			return fmt.Errorf("the USB device can't be made: %w", err)
		}
	}
	for i := 0; !system.Exists(p.Sys, sysNet+"/"+Dev); i++ {
		if i == 50 {
			return errors.New("the USB network interface " + Dev + " didn't come")
		}
		p.Sleep(100 * time.Millisecond)
	}
	return nil
}

func (p *Port) link(target, link string) error {
	if _, err := p.Sys.Readlink(link); err == nil {
		return nil
	}
	return p.Sys.Exec("ln", "-s", target, link)
}

func (p *Port) dropNetwork() error {
	if err := p.Sys.Remove(gadgetConf + "/ncm.usb0"); err != nil {
		return err
	}
	return p.Sys.Remove(ncmFunc) // a directory of configfs goes with everything the kernel put in it
}

// scrap takes the whole device apart, the console too: only when SegAP leaves.
func (p *Port) scrap() error {
	if !system.Exists(p.Sys, gadget) {
		return nil
	}
	if err := p.unplug(); err != nil {
		return err
	}
	if left := p.FreeTTY(consoleTTY); left != "" {
		// Removing it now would hang in the kernel, which nothing can end.
		return errors.New("a program still has the USB console open: " + left)
	}
	for _, path := range []string{gadget + "/os_desc/c.1", gadgetConf + "/ncm.usb0", gadgetConf + "/acm.usb0",
		gadgetConf + "/strings/0x409", gadgetConf, ncmFunc, acmFunc, gadget + "/strings/0x409", gadget} {
		if err := p.Sys.Remove(path); err != nil {
			return err
		}
	}
	return nil
}
