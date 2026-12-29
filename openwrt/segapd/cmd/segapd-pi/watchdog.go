package main

import "net"

// watchdog makes the sign of life for systemd (WatchdogSec= in segap.service; name is $NOTIFY_SOCKET). It returns nil
// without a service manager: then nobody waits for one.
func watchdog(name string) func() {
	if name == "" {
		return nil
	}
	c, err := net.Dial("unixgram", name) // a leading @ is an abstract name for Go too
	if err != nil {
		return nil
	}
	return func() { _, _ = c.Write([]byte("WATCHDOG=1")) }
}
