package wifi

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	sysNet = "/sys/class/net"
	sysPhy = "/sys/class/ieee80211"
	usbDev = "/sys/bus/usb/devices"
	usbDrv = "/sys/bus/usb/drivers"
)

// read is a one-line file's text ("" when it can't be read).
func (m *Manager) read(file string) string {
	data, err := m.Sys.ReadFile(file)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// devs are the network interfaces there are.
func (m *Manager) devs() map[string]bool {
	names, _ := m.Sys.ListDir(sysNet)
	out := map[string]bool{}
	for _, n := range names {
		out[n] = true
	}
	return out
}

// phyOf is the radio an interface belongs to ("": none).
func (m *Manager) phyOf(netdev string) string {
	return m.read(sysNet + "/" + netdev + "/phy80211/name")
}

func (m *Manager) permMAC(phy string) string {
	mac, _ := config.NormalizeMAC(m.read(sysPhy + "/" + phy + "/macaddress"))
	if mac == "00:00:00:00:00:00" {
		return "" // not known
	}
	return mac
}

// radioByMAC finds a radio by its permanent MAC: phy and wlan numbers change when an adapter is plugged in again.
func (m *Manager) radioByMAC(mac string) (phy, netdev string) {
	if mac == "" {
		return "", ""
	}
	phys, _ := m.Sys.ListDir(sysPhy)
	for _, p := range phys {
		if m.permMAC(p) == mac {
			phy = p
			break
		}
	}
	if phy == "" {
		return "", ""
	}
	names, _ := m.Sys.ListDir(sysNet)
	for _, n := range names {
		if !strings.HasPrefix(n, "segap-") && m.phyOf(n) == phy {
			return phy, n
		}
	}
	return phy, ""
}

// apMAC is the access point's own MAC: always the same for a radio, so that devices know the network again, and not the
// radio's own with one bit changed, which is what drivers take for their Wi-Fi Direct interface. "06" keeps it apart
// from the bridges' (02:5e:...).
func apMAC(perm, ifname string) string {
	h := sha256.Sum256([]byte("segap-ap:" + perm + ":" + ifname))
	return fmt.Sprintf("06:5e:%02x:%02x:%02x:%02x", h[0], h[1], h[2], h[3])
}

// freeMAC is apMAC, or the next one no other interface has (two cheap adapters can have the same permanent MAC).
func (m *Manager) freeMAC(perm, ifname string) string {
	used := map[string]bool{}
	for n := range m.devs() {
		if n != ifname && !strings.HasPrefix(n, ifname+"-v") {
			used[strings.ToLower(m.read(sysNet+"/"+n+"/address"))] = true
		}
	}
	mac := apMAC(perm, ifname)
	for i := 0; used[mac] && i < 16; i++ {
		mac = apMAC(perm, fmt.Sprintf("%s#%d", ifname, i))
	}
	return mac
}

// addInterface makes SegAP's access point next to the radio's own interface.
func (m *Manager) addInterface(phy, ifname, perm string) error {
	mac := m.freeMAC(perm, ifname)
	if err := m.Sys.Exec("iw", "phy", phy, "interface", "add", ifname, "type", "__ap", "addr", mac); err != nil {
		return addError(err)
	}
	// A driver that can't take the address at this point ignores it.
	if got := strings.ToLower(m.read(sysNet + "/" + ifname + "/address")); got != mac {
		if err := m.Sys.Exec("ip", "link", "set", "dev", ifname, "address", mac); err != nil {
			m.Logf("%s keeps its MAC %s: %v", ifname, got, err)
		}
	}
	// It has no address and answers for none: the networks' traffic is on its ports.
	for _, x := range [][2]string{
		{"/proc/sys/net/ipv6/conf/" + ifname + "/disable_ipv6", "1"},
		{"/proc/sys/net/ipv4/conf/" + ifname + "/arp_ignore", "8"},
	} {
		if err := m.Sys.WriteFile(x[0], []byte(x[1])); err != nil && !system.IsNotExist(err) {
			return err
		}
	}
	return nil
}

func addError(err error) error {
	t := err.Error()
	switch {
	case strings.Contains(t, "(-16)"):
		return fmt.Errorf("the Wi-Fi radio is busy: another program or connection uses it (%w)", err)
	case strings.Contains(t, "(-95)"), strings.Contains(t, "(-22)"), strings.Contains(t, "(-23)"):
		return fmt.Errorf("the Wi-Fi radio can't run an access point next to what it does now (%w)", err)
	}
	return err
}

// removeInterfaces deletes hostapd's ports, which outlive a killed hostapd, and then the access point.
func (m *Manager) removeInterfaces(ifname string) error {
	names, _ := m.Sys.ListDir(sysNet)
	var list []string
	for _, n := range names {
		if strings.HasPrefix(n, ifname+"-v") {
			list = append(list, n)
		}
	}
	var errs []error
	have := m.devs()
	for _, n := range append(list, ifname) {
		if !have[n] {
			continue
		}
		err := m.Sys.Exec("iw", "dev", n, "del")
		if err != nil && !strings.Contains(err.Error(), "No such device") && m.devs()[n] {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// managed asks NetworkManager about ifname: "unmanaged", another state, "" when it doesn't know the interface. ok is
// false when there is no NetworkManager, or it hangs.
func (m *Manager) managed(ifname string) (state string, ok bool) {
	out, err := m.Sys.Query("timeout", "10", "nmcli", "-t", "-f", "DEVICE,STATE", "device")
	if err != nil {
		return "", false
	}
	for _, l := range strings.Split(out, "\n") {
		if dev, st, found := strings.Cut(strings.TrimSpace(l), ":"); found && dev == ifname {
			return st, true
		}
	}
	return "", true
}

// ---------------------------------------------------------------- the adapter's driver

// claimsAcks: the radio's driver says of every frame with data that it was acknowledged, whether it was or not (rtw88: "always
// ACK for others"). Only for hostapd's polls it waits for the chip's report.
func (m *Manager) claimsAcks(phy string) bool {
	drv := ""
	if u, usb := m.usbOf(phy); usb {
		drv = u.Driver
	} else if l, err := m.Sys.Readlink(sysPhy + "/" + phy + "/device/driver"); err == nil {
		drv = path.Base(l)
	}
	return strings.HasPrefix(drv, "rtw88_")
}

// usbInterface is one function of a USB device ("1-1.3:1.0"), and the driver that runs it. A device ("1-1.3") or a hub
// never has this form of name together with a radio, so nothing else can be hit.
type usbInterface struct {
	Name   string `json:"name"`
	Driver string `json:"driver"`
}

var usbName = regexp.MustCompile(`^\d+-\d+(\.\d+)*:\d+\.\d+$`)

// usbOf is the USB interface behind a radio; ok is false for a radio that isn't on USB.
func (m *Manager) usbOf(phy string) (u usbInterface, ok bool) {
	dev, err := m.Sys.Readlink(sysPhy + "/" + phy + "/device")
	if err != nil {
		return u, false
	}
	u.Name = path.Base(dev)
	if !usbName.MatchString(u.Name) {
		return u, false
	}
	u.Driver = m.driverOf(u.Name)
	return u, u.Driver != "" && u.Driver != "usb" && u.Driver != "hub"
}

func (m *Manager) driverOf(name string) string {
	drv, err := m.Sys.Readlink(usbDev + "/" + name + "/driver")
	if err != nil {
		return ""
	}
	return path.Base(drv)
}

// plugged reports whether the USB interface is there.
func (m *Manager) plugged(name string) bool { return system.Exists(m.Sys, usbDev+"/"+name) }

// otherUse is an interface of the radio, not SegAP's, that has a connection.
func (m *Manager) otherUse(phy, ifname string) string {
	names, _ := m.Sys.ListDir(sysNet)
	for _, n := range names {
		if n == ifname || strings.HasPrefix(n, ifname+"-v") || m.phyOf(n) != phy {
			continue
		}
		if m.read(sysNet+"/"+n+"/operstate") == "up" {
			return n
		}
	}
	return ""
}
