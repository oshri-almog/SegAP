// segapd-usbport is only the USB port of segapd-pi (internal/linux/usbport), for a board where SegAP itself doesn't run:
// installed as /usr/sbin/segapd it answers "segapd usbport ..." and nothing else (test/linux/usbport).
package main

import (
	"fmt"
	"os"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
)

var version = "dev"

func main() {
	switch args := os.Args[1:]; {
	case len(args) > 0 && args[0] == "usbport":
		os.Exit(usbport.Main(args[1:], version))
	case len(args) == 1 && args[0] == "version":
		fmt.Println(version, "(USB port only)")
	default:
		fmt.Fprintln(os.Stderr, "This is only the USB port of SegAP: segapd usbport <command>")
		os.Exit(2)
	}
}
