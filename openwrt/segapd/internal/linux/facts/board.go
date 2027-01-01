package facts

import (
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// ForeignBoard reports whether the HaLow board with network interface netdev is the device's own internet connection:
// it carries an active NetworkManager connection, or a default route that isn't SegAP's. (Where systemd-networkd runs the
// network every board has such a route: networkdStray.)
//
// Raspberry Pi OS has one wired profile that is bound to no adapter, and a board that is plugged in can get it in place
// of the network cable (seen on a real Pi, design 17). So a board that holds only such a profile while another wired
// adapter exists isn't foreign, with one exception: nothing else gives this device a way out now, neither another
// default route nor another adapter with a cable in it. Cutting the board off would then cut the device off.
//
// It runs programs: see ForeignBoards for the USB loop.
func ForeignBoard(s system.System, netdev string) bool {
	links, err := Links(s)
	if err != nil { // the best there is without ip
		uuid, _ := activeProfile(s, netdev)
		return uuid != "" || strings.Contains(defaultRows(s), "|"+netdev+" ")
	}
	foreign, _ := foreignBoard(s, links, netdev)
	return foreign
}

// foreignBoard also returns the unbound profile's name when the board holds one and isn't foreign.
func foreignBoard(s system.System, links []Link, netdev string) (foreign bool, stray string) {
	var board *Link
	for i := range links {
		if links[i].Name == netdev {
			board = &links[i]
		}
	}
	if board == nil {
		return false, ""
	}
	uuid, ok := activeProfile(s, netdev)
	if !ok { // NetworkManager doesn't answer: addresses that aren't SegAP's are most likely its work
		return board.Default || len(board.Addrs) > 0, ""
	}
	if uuid == "" {
		return board.Default && !networkdStray(s, links, netdev), ""
	}
	p, ok := profilesByID(s, []string{uuid})
	if !ok || len(p) != 1 || p[0].bound() {
		return true, ""
	}
	otherWired, otherWay := false, false
	for _, l := range links {
		if l.Name == netdev {
			continue
		}
		wired := l.Kind == KindEthernet && l.Bus != "" && !l.Board
		otherWired = otherWired || wired
		otherWay = otherWay || l.Default || (wired && l.Carrier)
	}
	if !otherWired || (board.Default && !otherWay) {
		return true, ""
	}
	return false, p[0].label()
}

// activeProfile is the profile NetworkManager has put on netdev ("": none, or an interface that others set up and that
// it only watches). ok is false when NetworkManager doesn't answer.
func activeProfile(s system.System, netdev string) (uuid string, ok bool) {
	out, _, ok := nmcli(s, "DEVICE,STATE,CON-UUID", "device", "status")
	for _, line := range strings.Split(out, "\n") {
		if f := splitTerse(strings.TrimSpace(line)); len(f) == 3 && f[0] == netdev && !strings.Contains(f[1], "externally") {
			return f[2], ok
		}
	}
	return "", ok
}

// foreignFor is how long an answer of ForeignBoards holds at most.
const foreignFor = 30 * time.Second

// ForeignBoards is ForeignBoard for the USB loop, which asks every second and must not start programs each time: the
// answer is kept until the default routes, the interface or its connection change, at most foreignFor.
func ForeignBoards(s system.System, now func() time.Time) func(netdev string) bool {
	type answer struct {
		key     string
		at      time.Time
		foreign bool
	}
	var mu sync.Mutex
	last := map[string]answer{}
	return func(netdev string) bool {
		mu.Lock()
		defer mu.Unlock()
		index := readTrim(s, "/sys/class/net/"+netdev+"/ifindex")
		key := index + "\n" + defaultRows(s) + "\n" + nmConnection(s, index)
		if a, ok := last[netdev]; ok && a.key == key && now().Sub(a.at) < foreignFor {
			return a.foreign
		}
		a := answer{key: key, foreign: ForeignBoard(s, netdev)}
		a.at = now() // after the question: one that takes long must not be asked again at once
		last[netdev] = a
		return a.foreign
	}
}

// defaultRows are the main table's default routes from /proc ("|eth0 0101A8C0|wlan0 0102A8C0").
func defaultRows(s system.System) string {
	data, _ := s.ReadFile("/proc/net/route")
	var b strings.Builder
	for _, line := range strings.Split(string(data), "\n") {
		// Iface Destination Gateway Flags RefCnt Use Metric Mask ...
		if f := strings.Fields(line); len(f) >= 8 && f[1] == "00000000" && f[7] == "00000000" {
			b.WriteString("|" + f[0] + " " + f[2])
		}
	}
	return b.String()
}

// nmConnection is the connection line of NetworkManager's note about an interface. The file is its private one: only
// good for seeing that something changed.
func nmConnection(s system.System, index string) string {
	if _, err := strconv.Atoi(index); err != nil {
		return ""
	}
	for _, line := range strings.Split(readTrim(s, "/run/NetworkManager/devices/"+index), "\n") {
		if strings.HasPrefix(line, "connection-uuid=") {
			return line
		}
	}
	return ""
}

// StrayBoard is a board that got the device's general wired connection.
type StrayBoard struct {
	Netdev  string
	Profile string
}

// StrayBoards are the boards that hold only a profile bound to no adapter, and aren't foreign: the web page offers to
// keep them out of NetworkManager.
func StrayBoards(s system.System) ([]StrayBoard, error) {
	links, err := Links(s)
	if err != nil {
		return nil, err
	}
	var out []StrayBoard
	for _, l := range links {
		if !l.Board {
			continue
		}
		if _, profile := foreignBoard(s, links, l.Name); profile != "" {
			out = append(out, StrayBoard{Netdev: l.Name, Profile: profile})
		}
	}
	return out, nil
}
