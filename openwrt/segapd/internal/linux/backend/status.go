package backend

import (
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
)

// Clients are the devices on the access points, for the controller's own bookkeeping.
func (l *Linux) Clients(_ *apply.Engine, p *render.Plan) map[string][]status.HostapdClient {
	out := map[string][]status.HostapdClient{}
	if p.Os == nil {
		return out
	}
	for _, r := range p.Os.Radios {
		if list, err := l.APs.Stations(r.Ifname); err == nil {
			out[r.Band] = list
		}
	}
	return out
}

// Stations is what the access points report, with what the user should know now.
func (l *Linux) Stations(e *apply.Engine, p *render.Plan) apply.Stations {
	st := apply.Stations{Clients: l.Clients(e, p), Assoc: map[string]status.Assoc{}, Up: map[string]bool{}, Channel: map[string]int{}}
	if p.Os == nil {
		return st
	}
	for _, r := range p.Os.Radios {
		if s := l.APs.State(r.Ifname); s.Up {
			st.Up[r.Band], st.Channel[r.Band] = true, s.Channel
		}
	}
	st.Warnings, st.Told = l.warnings(p)
	return st
}

// warnings are those of this moment; told are the bands whose access point one of them says is down.
func (l *Linux) warnings(p *render.Plan) (out []string, told map[string]bool) {
	told = map[string]bool{}
	if l.watch.blocked != "" {
		out = append(out, "SegAP's firewall can't be loaded, so its Wi-Fi is off: "+l.watch.blocked)
	}
	for _, r := range p.Os.Radios {
		s := l.APs.State(r.Ifname)
		switch {
		case s.Up && s.Note != "":
			out = append(out, s.Note)
		case !s.Up && s.Reason != "" && l.watch.blocked == "":
			w := "SegAP's " + bandName[r.Band] + " access point is down: " + s.Reason
			if !s.NextTry.IsZero() {
				w += ". It is started again at " + s.NextTry.Format("15:04")
			}
			out, told[r.Band] = append(out, w), true
		}
	}
	for _, d := range servers {
		if b := l.watch.servers[d.unit]; b != nil && b.why != "" {
			out = append(out, b.why)
		}
	}
	if l.refused != "" {
		out = append(out, l.refused)
	}
	out = append(out, l.coexist...)
	if l.mixed != "" {
		out = append(out, l.mixed)
	}
	names := map[string]string{}
	for _, g := range p.Groups {
		names[g.Bridge] = g.Name
	}
	for _, j := range l.APs.Jumpers() {
		out = append(out, j.Warning(func(br string) string { return names[br] }))
	}
	return out, told
}
