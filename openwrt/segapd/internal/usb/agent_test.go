package usb

import (
	"bufio"
	"net"
	"strings"
	"testing"
	"time"
)

func TestAgentViewsOfTheLinks(t *testing.T) {
	b := newFakeBoard(t)
	r := newRig(t)
	r.m.HTTP = b.http()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, `,"remoteSubnets":["192.168.150.0/24"]`)+","+rc32Link("u2", serialB, `,"enabled":false`), ""))
	r.f.Queries["ip -4 -o addr show"] = ""
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(DhcpEvent{Event: "bound", Interface: "eth1", IP: "127.0.0.2", Mask: "24", Router: "127.0.0.1"})
	r.pass(c)

	tel := r.m.LinkTelemetry(c)
	if len(tel) != 2 {
		t.Fatalf("%+v", tel)
	}
	u1, u2 := tel[0], tel[1]
	if !u1.Up || u1.Peer != "127.0.0.1" || u1.OwnIP != "127.0.0.2" || u1.Iface != "eth1" || u1.Error != "" ||
		!strings.HasPrefix(string(u1.Status), "{") || !strings.HasPrefix(string(u1.Clients), "{") || u1.StatusAt == 0 || u1.ClientsAt == 0 {
		t.Fatalf("u1 %+v", u1)
	}
	if u2.Up || u2.Error != "switched off" || u2.Status != nil {
		t.Fatalf("u2 %+v", u2)
	}
	boards := r.m.RelayBoards()
	// The networks behind the board segapd routes now: 192.168.150.0/24 (nothing the board lists in /api/clients).
	if len(boards) != 1 || !boards[0].Up || boards[0].Peer != "127.0.0.1" || boards[0].OwnIP != "127.0.0.2" ||
		boards[0].Serial != serialA || strings.Join(boards[0].Remotes, ",") != "192.168.150.0/24" {
		t.Fatalf("%+v", boards)
	}
	if s := r.m.BoardSerials(); len(s) != 1 || s[0] != serialA {
		t.Fatalf("%v", s)
	}
	r.m.Pass(c, false) // SegAP stops: nothing to relay to
	if len(r.m.RelayBoards()) != 0 {
		t.Fatal("relay while stopped")
	}
}

func TestExchangeGivesTheHeaders(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan string, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		r := bufio.NewReader(c)
		var head []string
		for {
			l, err := r.ReadString('\n')
			if err != nil || strings.TrimSpace(l) == "" {
				break
			}
			head = append(head, strings.TrimSpace(l))
		}
		got <- strings.Join(head, "|")
		_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"))
	}()
	port := ln.Addr().(*net.TCPAddr).Port
	h := &HTTP{Port: port, Connect: time.Second, Read: 2 * time.Second}
	head, body, err := h.Exchange("GET", "127.0.0.1", "/api/x?y=1", [][2]string{{"X-Requested-With", "SegAP"}}, nil, 100)
	if err != nil || head.Code != 200 || head.Header["content-type"] != "text/plain; charset=utf-8" || string(body) != "hello" {
		t.Fatal(head, string(body), err)
	}
	if req := <-got; !strings.HasPrefix(req, "GET /api/x?y=1 HTTP/1.1|Host: 127.0.0.1:") || !strings.Contains(req, "X-Requested-With: SegAP") {
		t.Fatal(req)
	}
}
