package gate

// rule is one method a person may call.
type rule struct {
	args   fields
	write  bool // it changes something
	config bool // its arguments are checked against the settings
}

var none = fields{}

// methods is the whole list, with every argument the daemon reads (daemon.go, linux/api, linux/usbport). Never here:
// confirm (Keep does that, without the token), usb_console, teardown, port_hotplug, usb_hotplug, usb_dhcp_event,
// upgrade (a package file), and upgrade_release's base, which would fetch from any address.
var methods = map[string]rule{
	// Read.
	"status":           {args: none},
	"config_get":       {args: none},
	"logs":             {args: fields{"lines": {is: whole, min: 1, max: 1000}}},
	"logs_before":      {args: fields{"lines": {is: whole, min: 1, max: 1000}}},
	"usb_status":       {args: none},
	"board_get":        {args: fields{"id": id, "what": {is: text, need: true, only: []string{"status", "config", "fwup", "clients"}}}},
	"watch":            {args: fields{"on": {is: yesNo}, "seconds": {is: whole, min: 0, max: 600}}},
	"ts_info":          {args: none},
	"ts_exit_nodes":    {args: fields{"id": id}},
	"mgmt_status":      {args: none},
	"upgrade_status":   {args: none},
	"upgrade_releases": {args: none},
	"net_info":         {args: none},
	"platform_get":     {args: none},
	"secret_get":       {args: fields{"kind": {is: text, need: true, only: []string{"network"}}, "id": id}},
	"usb_port_get":     {args: none},

	"validate": {config: true, args: fields{"config": settings, "platform": platform}},

	// Write.
	"apply": {write: true, config: true, args: fields{
		"config": settings, "platform": platform, "baseRev": {is: text, need: true},
		// Never 0, which would keep a change that nobody could confirm.
		"rollbackS": {is: whole, min: 20, max: 600},
	}},
	"rollback":        {write: true, args: none},
	"start":           {write: true, args: none},
	"stop":            {write: true, args: none},
	"usb_link_save":   {write: true, config: true, args: fields{"link": {is: object, need: true, of: usbLink, siblings: "links"}, "reachFrom": {is: texts}}},
	"usb_link_delete": {write: true, args: fields{"id": id}},
	"usb_direction":   {write: true, args: fields{"id": id, "mode": {is: text, need: true, only: linkModes}}},
	"usb_enable_networking": {write: true, args: fields{
		"serial": {is: text, need: true}, "mode": {is: text, only: linkModes}}},
	"usb_move_subnet":      {write: true, args: fields{"id": id}},
	"board_set":            {write: true, args: fields{"id": id, "changes": {is: sections, need: true}}},
	"board_reboot":         {write: true, args: fields{"id": id}},
	"board_fw":             {write: true, args: fields{"id": id, "action": {is: text, only: []string{"status", "check", "install"}}, "version": {is: text}}},
	"board_login":          {write: true, args: fields{"id": {is: text}, "serial": {is: text}, "user": {is: text}, "pass": {is: text, need: true}, "test": {is: yesNo}}},
	"board_password_reset": {write: true, args: fields{"id": {is: text}, "serial": {is: text}, "password": {is: text, need: true}}},
	"ts_install":           {write: true, args: fields{"version": {is: text}}},
	"ts_login":             {write: true, args: fields{"id": id}},
	"ts_logout":            {write: true, args: fields{"id": id}},
	"ts_auth_key":          {write: true, args: fields{"id": id, "key": {is: text, need: true}}},
	"ts_restart":           {write: true, args: fields{"id": id}},
	"ts_gc":                {write: true, args: none},
	"mgmt_enroll": {write: true, args: fields{
		"serverUrl": {is: text}, "server": {is: text}, "code": {is: text}, "link": {is: text}, "publicUrl": {is: text}}},
	"mgmt_connect":    {write: true, args: none},
	"mgmt_disconnect": {write: true, args: none},
	"mgmt_remove":     {write: true, args: none},
	"upgrade_release": {write: true, args: fields{"version": {is: text, need: true}}},
	"usb_port_set":    {write: true, args: fields{"config": {is: object, need: true, of: usbPort}}},
	"usb_port_keep":   {write: true, args: none},
	"usb_port_revert": {write: true, args: none},
}

var (
	id        = field{is: text, need: true}
	linkModes = []string{"PHONE_ROUTER", "RC32_ROUTER"}

	// platform is platform.json (platform.Settings).
	platform = field{is: object, of: fields{"country": {is: text}, "radios": {is: textMap}}}

	// settings is config.json. segapd keeps keys that it doesn't know: those of the stored settings may come back,
	// others are refused, or a slip in a name would be lost without a word.
	settings = field{is: object, need: true, of: with(radio, fields{
		"groups":           {is: objects, of: network, stored: true},
		"staticLeases":     {is: objects, stored: true, of: fields{"mac": {is: text}, "groupId": {is: text}, "ip": {is: text}, "label": {is: text}}},
		"blockedMacs":      {is: texts},
		"profiles":         {is: objects, of: with(radio, fields{"id": {is: text}, "name": {is: text}}), stored: true},
		"activeProfile":    {is: text},
		"usbLinks":         {is: objects, of: usbLink, stored: true},
		"tailscaleStorage": {is: text},
		"location":         {is: object, null: true, of: fields{"lat": {is: number, need: true}, "lon": {is: number, need: true}}},
		"acl":              {is: anything}, // the management server's
		"addressing":       {is: anything},
	}), stored: true}

	// radio are the settings a profile holds as well (config.settingKeys).
	radio = fields{
		"ssid": {is: text}, "channel": {is: whole}, "hidden": {is: yesNo}, "maxClients": {is: whole}, "bssid": {is: text}, "iface": {is: text},
		"wifiMode": {is: text}, "strictIsolation": {is: yesNo}, "band5": {is: yesNo}, "channel5": {is: whole}, "txPower": {is: whole},
		"bandwidth40": {is: yesNo}, "macMode": {is: text}, "engineMode": {is: text}, "bands": {is: texts}, "width5": {is: whole}, "keepWidth24": {is: yesNo},
	}

	network = fields{
		"id": id, "name": {is: text}, "password": {is: text}, "gateway": {is: text}, "prefix": {is: whole}, "dhcpStart": {is: text},
		"dhcpEnd": {is: text}, "leaseHours": {is: whole}, "internet": {is: yesNo}, "devicesSeeEachOther": {is: yesNo}, "dns1": {is: text},
		"dns2": {is: text}, "tailscale": {is: yesNo}, "canReach": {is: texts}, "exitNodeIp": {is: text}, "exitNodeName": {is: text},
		"shareSubnet": {is: yesNo}, "enabled": {is: yesNo}, "uplink": {is: text}, "uplinkStrict": {is: yesNo}, "uplinkLan": {is: yesNo},
	}

	usbLink = fields{
		"id": id, "name": {is: text}, "serial": {is: text}, "mode": {is: text, only: linkModes}, "enabled": {is: yesNo}, "gateway": {is: text},
		"prefix": {is: whole}, "peerIp": {is: text}, "dns1": {is: text}, "dns2": {is: text}, "internet": {is: yesNo}, "tailscale": {is: yesNo},
		"canReach": {is: texts}, "remoteSubnets": {is: texts}, "internetSource": {is: yesNo}, "otherAppsMayReach": {is: yesNo},
	}

	// usbPort are the settings of the board's own USB port (usbport.Config), or a part of them.
	usbPort = fields{
		"role": {is: text, only: []string{"off", "lan", "wan"}}, "manage": {is: yesNo}, "hostMaySwitch": {is: yesNo},
		"lan": {is: object, of: fields{"ip": {is: text}, "offerGateway": {is: yesNo}, "internet": {is: yesNo}, "homeNetwork": {is: yesNo},
			"homeRoute": {is: yesNo}, "canReach": {is: texts}}},
		"wan": {is: object, of: fields{"dhcp": {is: yesNo}, "ip": {is: text}, "prefix": {is: whole}, "gateway": {is: text}, "dns1": {is: text}, "dns2": {is: text},
			"prefer": {is: text, only: []string{"last", "first"}}}},
	}
)

func with(a, b fields) fields {
	out := fields{}
	for k, f := range a {
		out[k] = f
	}
	for k, f := range b {
		out[k] = f
	}
	return out
}

// plainPart is the part of a method's answer that can come back in a change: only its passwords are hidden, by their
// keys. A name that happens to hold a password's text must not come back as a mask.
func plainPart(method string, args map[string]any) string {
	switch {
	case method == "config_get":
		return "config"
	case method == "board_get" && args["what"] == "config":
		return "data"
	}
	return ""
}
