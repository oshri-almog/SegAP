package system

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The filter that keeps the devices of one network apart on one radio. mac80211 forwards a frame from one station of
// an AP/VLAN interface to another by itself: it leaves through the interface again and never enters the bridge, so
// neither the port's isolation nor a bridge filter sees it. Only such frames carry the protocol number 0x0001
// (802_3); DHCP, ARP, IP and the router's own broadcasts have their own. Dropped at the interface's egress:
//
//	tc qdisc replace dev PORT clsact
//	tc filter add dev PORT egress protocol 802_3 pref 1 handle 0x5e6a matchall action drop
//
// segapd talks to the kernel itself (rtnetlink): the router then needs only the kernel modules (kmod-sched-core),
// not the tc program, which takes twice as much flash.

const (
	// TcDropHandle marks SegAP's own filter; tc numbers a matchall filter 1 by itself.
	TcDropHandle = 0x5e6a
	etherLocal   = 0x0001 // ETH_P_802_3
	etherAll     = 0x0003 // ETH_P_ALL

	clsactHandle = 0xffff0000
	clsactParent = 0xfffffff1
	egressParent = 0xfffffff3

	tcaKind, tcaOptions, tcaChain  = 1, 2, 11
	matchallAct                    = 2
	actKind, actOptions, gactParms = 1, 2, 2
	actShot                        = 2
	maxPref                        = 16
)

// ErrNoTc: the kernel lacks a part of traffic control (OpenWrt: kmod-sched-core).
var ErrNoTc = errors.New("the kernel modules sch_ingress, cls_matchall and act_gact are missing")

// ErrForeignFilter: another program's filter gets the frames before SegAP's would.
var ErrForeignFilter = errors.New("another program's traffic filter on this port comes before SegAP's")

var ne = binary.NativeEndian

// tcFilter is one filter (or an empty preference: Handle 0) of a port's egress.
type tcFilter struct {
	Pref   uint32
	Proto  uint16
	Handle uint32
	Kind   string
	Drop   bool
}

func (f tcFilter) own() bool {
	return f.Kind == "matchall" && f.Proto == etherLocal && f.Handle == TcDropHandle && f.Drop
}

// tcPlace is where SegAP's filter is (own) or can go: the first preference nobody uses. The same preference used by
// another program's filter is left to it. blocked: a filter before it also gets the forwarded frames, and may let
// them through.
func tcPlace(list []tcFilter) (pref uint32, own, blocked bool) {
	used := map[uint32]bool{}
	for _, f := range list {
		used[f.Pref] = true
		if f.own() {
			pref, own = f.Pref, true
		}
	}
	for p := uint32(1); !own && p <= maxPref; p++ {
		if !used[p] {
			pref = p
			break
		}
	}
	for _, f := range list {
		if !f.own() && f.Handle != 0 && (pref == 0 || f.Pref < pref) && (f.Proto == etherLocal || f.Proto == etherAll) {
			blocked = true
		}
	}
	return pref, own, blocked || pref == 0
}

// TcDrop reports whether SegAP's filter is on dev and nothing comes before it.
func (Real) TcDrop(dev string) (bool, error) {
	idx, err := ifIndex(dev)
	if err != nil {
		return false, err
	}
	list, err := tcFilters(idx)
	if err != nil {
		return false, tcError(err)
	}
	_, own, blocked := tcPlace(list)
	if own && blocked {
		return false, ErrForeignFilter
	}
	return own, nil
}

// SetTcDrop puts SegAP's filter on dev and reads it back, or takes it off. The clsact qdisc stays: other programs
// (QoS) use it too.
func (r Real) SetTcDrop(dev string, on bool) error {
	idx, err := ifIndex(dev)
	if err != nil {
		return err
	}
	list, err := tcFilters(idx)
	if err != nil {
		return tcError(err)
	}
	pref, own, blocked := tcPlace(list)
	if !on {
		if !own {
			return nil
		}
		// By preference, not by handle: older kernels can't delete a single matchall filter, and it is the only one there.
		_, err := rtnl(syscall.RTM_DELTFILTER, 0, tcMsg(idx, 0, egressParent, tcInfo(pref), attr(tcaKind, cstr("matchall"))))
		if errors.Is(err, syscall.ENOENT) {
			return nil
		}
		return err
	}
	if blocked {
		return ErrForeignFilter
	}
	if !own {
		// As `tc qdisc replace`: a clsact that is there stays as it is, another qdisc in its place (ingress) is refused.
		if _, err := rtnl(syscall.RTM_NEWQDISC, syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE,
			tcMsg(idx, clsactHandle, clsactParent, 0, attr(tcaKind, cstr("clsact")))); err != nil {
			return fmt.Errorf("clsact on %s: %w", dev, tcError(err))
		}
		_, err := rtnl(syscall.RTM_NEWTFILTER, syscall.NLM_F_CREATE|syscall.NLM_F_EXCL,
			tcMsg(idx, TcDropHandle, egressParent, tcInfo(pref), append(attr(tcaKind, cstr("matchall")), attr(tcaOptions, dropOptions())...)))
		if err != nil && !errors.Is(err, syscall.EEXIST) { // set at the same moment by the hotplug script
			return fmt.Errorf("filter on %s: %w", dev, tcError(err))
		}
	}
	if ok, err := r.TcDrop(dev); err != nil || !ok {
		if err == nil {
			err = errors.New("it isn't there after setting it")
		}
		return fmt.Errorf("filter on %s: %w", dev, err)
	}
	return nil
}

// tcError: the kernel's answers to a missing part.
func tcError(err error) error {
	for _, e := range []error{syscall.ENOENT, syscall.EOPNOTSUPP} {
		if errors.Is(err, e) {
			return fmt.Errorf("%w (%v)", ErrNoTc, err)
		}
	}
	return err
}

func ifIndex(dev string) (int32, error) {
	data, err := os.ReadFile("/sys/class/net/" + dev + "/ifindex")
	if err != nil {
		return 0, err
	}
	n, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 32)
	return int32(n), err
}

// ---------------------------------------------------------------- rtnetlink

func htons(v uint16) uint16 { return ne.Uint16(binary.BigEndian.AppendUint16(nil, v)) }

func tcInfo(pref uint32) uint32 { return pref<<16 | uint32(htons(etherLocal)) }

func cstr(s string) []byte { return append([]byte(s), 0) }

// attr is a netlink attribute, padded to 4 bytes.
func attr(typ uint16, data []byte) []byte {
	b := ne.AppendUint16(nil, uint16(4+len(data)))
	b = append(ne.AppendUint16(b, typ), data...)
	for len(b)%4 != 0 {
		b = append(b, 0)
	}
	return b
}

// dropOptions are matchall's options: the action gact drop.
func dropOptions() []byte {
	parms := make([]byte, 20) // struct tc_gact: index, capab, action, refcnt, bindcnt
	ne.PutUint32(parms[8:], actShot)
	act := append(attr(actKind, cstr("gact")), attr(actOptions, attr(gactParms, parms))...)
	return attr(matchallAct, attr(1, act))
}

// tcMsg is a struct tcmsg with attributes.
func tcMsg(idx int32, handle, parent, info uint32, attrs []byte) []byte {
	b := make([]byte, 20, 20+len(attrs))
	ne.PutUint32(b[4:], uint32(idx))
	ne.PutUint32(b[8:], handle)
	ne.PutUint32(b[12:], parent)
	ne.PutUint32(b[16:], info)
	return append(b, attrs...)
}

func attrs(b []byte) map[uint16][]byte {
	m := map[uint16][]byte{}
	for len(b) >= 4 {
		n := int(ne.Uint16(b))
		if n < 4 || n > len(b) {
			break
		}
		m[ne.Uint16(b[2:])&0x3fff] = b[4:n]
		b = b[min((n+3)&^3, len(b)):]
	}
	return m
}

// parseTcFilter reads a filter of a dump; ok is false for one in another chain than 0 (nothing goes there by itself).
func parseTcFilter(b []byte) (f tcFilter, ok bool) {
	if len(b) < 20 {
		return f, false
	}
	info := ne.Uint32(b[16:])
	f.Handle, f.Pref, f.Proto = ne.Uint32(b[8:]), info>>16, htons(uint16(info))
	a := attrs(b[20:])
	if c := a[tcaChain]; len(c) >= 4 && ne.Uint32(c) != 0 {
		return f, false
	}
	f.Kind = string(bytes.TrimRight(a[tcaKind], "\x00"))
	if f.Kind == "matchall" {
		act := attrs(attrs(attrs(a[tcaOptions])[matchallAct])[1]) // the first action
		p := attrs(act[actOptions])[gactParms]
		f.Drop = string(bytes.TrimRight(act[actKind], "\x00")) == "gact" && len(p) >= 12 && ne.Uint32(p[8:]) == actShot
	}
	return f, true
}

func tcFilters(idx int32) ([]tcFilter, error) {
	msgs, err := rtnl(syscall.RTM_GETTFILTER, syscall.NLM_F_DUMP, tcMsg(idx, 0, egressParent, 0, nil))
	if err != nil {
		return nil, err
	}
	var out []tcFilter
	for _, m := range msgs {
		if f, ok := parseTcFilter(m.Data); ok && m.Header.Type == syscall.RTM_NEWTFILTER {
			out = append(out, f)
		}
	}
	return out, nil
}

// rtnl sends one request and returns the messages of its answer.
func rtnl(typ uint16, flags int, body []byte) ([]syscall.NetlinkMessage, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_ROUTE)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(fd)
	tv := syscall.NsecToTimeval(int64(5 * time.Second)) // the kernel may load a module first
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
	flags |= syscall.NLM_F_REQUEST
	if flags&syscall.NLM_F_DUMP != syscall.NLM_F_DUMP {
		flags |= syscall.NLM_F_ACK
	}
	h := ne.AppendUint32(nil, uint32(syscall.NLMSG_HDRLEN+len(body)))
	h = ne.AppendUint16(h, typ)
	h = ne.AppendUint16(h, uint16(flags))
	h = ne.AppendUint32(h, 1) // sequence number: one request per socket
	h = ne.AppendUint32(h, 0)
	if err := syscall.Sendto(fd, append(h, body...), 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return nil, err
	}
	var out []syscall.NetlinkMessage
	buf := make([]byte, 32<<10)
	for {
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if err != nil {
			return nil, err
		}
		msgs, err := syscall.ParseNetlinkMessage(append([]byte(nil), buf[:n]...))
		if err != nil {
			return nil, err
		}
		for _, m := range msgs {
			switch m.Header.Type {
			case syscall.NLMSG_ERROR, syscall.NLMSG_DONE:
				if len(m.Data) >= 4 {
					if e := int32(ne.Uint32(m.Data)); e < 0 {
						return nil, syscall.Errno(-e)
					}
				}
				return out, nil
			}
			out = append(out, m)
		}
	}
}

// WatchLinks calls added for each network interface that appears, within milliseconds (the hotplug script gets its
// turn after everything else procd has queued), until ctx ends.
func WatchLinks(ctx context.Context, added func(name string)) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC|syscall.SOCK_NONBLOCK, syscall.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK, Groups: 1}); err != nil { // RTMGRP_LINK
		syscall.Close(fd)
		return err
	}
	f := os.NewFile(uintptr(fd), "rtnetlink")
	stop := context.AfterFunc(ctx, func() { f.Close() })
	defer stop()
	defer f.Close()
	known := map[uint32]bool{}
	buf := make([]byte, 64<<10)
	for {
		n, err := f.Read(buf)
		if errors.Is(err, syscall.ENOBUFS) { // events lost: the hotplug script and EnsurePorts see to those ports
			continue
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		msgs, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			continue
		}
		for _, m := range msgs {
			// The bridge's messages about its ports have the family AF_BRIDGE: leaving a bridge is no end of an interface.
			if len(m.Data) < syscall.SizeofIfInfomsg || m.Data[0] == syscall.AF_BRIDGE {
				continue
			}
			idx := ne.Uint32(m.Data[4:])
			switch m.Header.Type {
			case syscall.RTM_DELLINK:
				delete(known, idx)
			case syscall.RTM_NEWLINK: // also sent for every change of an interface
				if !known[idx] {
					known[idx] = true
					added(string(bytes.TrimRight(attrs(m.Data[syscall.SizeofIfInfomsg:])[syscall.IFLA_IFNAME], "\x00")))
				}
			}
		}
	}
}
