'use strict';
'require view';
'require ui';
'require dom';
'require segap.common as segap';

/*
 * Networks (groups): one password each on the shared Wi-Fi name, with its own subnet, DHCP, access rules and
 * internet source (the app's Networks tab and GroupEditScreen).
 */

function checkbox(on, disabled) {
	return new ui.Checkbox(on ? '1' : '0', { value_enabled: '1', value_disabled: '0', disabled: disabled || null });
}

return view.extend({
	load: function() {
		return segap.load({ status: true, routerNets: true });
	},

	render: function(data) {
		this.data = data;
		this.config = data.config;
		this.readonly = !L.hasViewPermission();
		this.root = E('div', {});
		segap.showFlash();
		this.renderAll();
		return this.root;
	},

	update: function(config) {
		this.config = config;
		this.data.dirty = segap.isDirty(config);
		segap.saveDraft(config);
		this.renderAll();
	},

	renderAll: function() {
		var self = this, data = this.data, c = this.config;
		var nodes = [
			E('h2', {}, _('SegAP: Networks')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Each network is one password on the shared Wi-Fi name, with its own subnet, DHCP, access rules and internet source. Devices land in the network whose password they join with. At most %d networks.').format(segap.MAX_GROUPS)),
			segap.renderNotices(data)
		];
		if (!c) {
			dom.content(this.root, nodes);
			return;
		}

		var leases = {};
		c.staticLeases.forEach(function(l) { leases[l.groupId] = (leases[l.groupId] || 0) + 1; });
		var live = {};
		((data.status && data.status.groups) || []).forEach(function(g) { if (g && g.id) live[g.id] = g; });

		var table = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, _('On')),
				E('th', { 'class': 'th' }, _('Network')),
				E('th', { 'class': 'th' }, _('Subnet')),
				E('th', { 'class': 'th' }, _('DHCP range')),
				E('th', { 'class': 'th' }, _('Access')),
				E('th', { 'class': 'th' }, _('Uplink')),
				E('th', { 'class': 'th' }, _('Fixed IPs')),
				E('th', { 'class': 'th' }, _('Now')),
				E('th', { 'class': 'th cbi-section-actions' }, '')
			])
		]);

		var rows = c.groups.map(function(g) {
			var on = E('input', {
				'type': 'checkbox',
				'checked': g.enabled ? '' : null,
				'disabled': self.readonly ? '' : null,
				'title': _('Switch this network on or off'),
				'change': function(ev) {
					var next = segap.clone(self.config);
					next.groups.forEach(function(x) { if (x.id === g.id) x.enabled = ev.target.checked; });
					self.update(next);
				}
			});
			var st = live[g.id];
			var now = !st ? '-' : E('span', {}, [
				st.up ? segap.badge(_('up'), '#4a4') : segap.badge(_('down'), '#a44'),
				' ', _('%d devices').format(+st.clients || 0)
			]);
			return [
				on,
				E('div', {}, [ E('strong', {}, g.name), E('br'), E('small', {}, g.id + ' · ' + _('password %d chars').format(g.password.length)) ]),
				E('code', {}, segap.networkCidr(g.gateway, g.prefix) || '-'),
				g.dhcpStart + ' – ' + g.dhcpEnd,
				self.accessBadges(g),
				self.uplinkText(g, st),
				String(leases[g.id] || 0),
				now,
				E('div', { 'class': 'cbi-section-actions' }, [
					E('button', {
						'class': 'cbi-button cbi-button-edit',
						'click': ui.createHandlerFn(self, 'openEditor', g, false)
					}, self.readonly ? _('View') : _('Edit')),
					' ',
					E('button', {
						'class': 'cbi-button cbi-button-remove',
						'disabled': (self.readonly || c.groups.length <= 1) ? '' : null,
						'title': c.groups.length <= 1 ? _('The Wi-Fi needs at least one network') : null,
						'click': ui.createHandlerFn(self, 'confirmDelete', g)
					}, _('Delete'))
				])
			];
		});
		cbi_update_table(table, rows, E('em', {}, _('No networks yet. Add one: the Wi-Fi needs at least one.')));

		var block = segap.addressBlock(c);
		nodes.push(E('div', { 'class': 'cbi-section' }, [
			table,
			block ? E('p', { 'class': 'cbi-section-descr' }, _('The management server numbers this router\'s networks: a new network takes a free /24 of %s.')
				.format(segap.formatIpv4(block[0]) + '/' + block[1])) : '',
			E('div', { 'class': 'cbi-section-create' }, [
				E('button', {
					'class': 'cbi-button cbi-button-add',
					'disabled': (this.readonly || c.groups.length >= segap.MAX_GROUPS) ? '' : null,
					'click': ui.createHandlerFn(this, function() {
						var g = segap.suggestNewGroup(this.config, _('Network %d').format(this.config.groups.length + 1), this.data.routerNets.subnets);
						return this.openEditor(g, true);
					})
				}, _('Add network'))
			])
		]));

		var problems = segap.validateConfig(c);
		if (problems.length && data.dirty)
			nodes.push(segap.problemList(_('To fix before applying'), problems, 'warning'));

		nodes.push(segap.renderActions(this, function() { return self.config; }, function() {
			self.config = segap.readConfig(segap.clone(segap.pristine));
			self.data.dirty = false;
			self.renderAll();
		}));
		dom.content(this.root, nodes);
	},

	/* the switch is off, but the router can't keep the devices apart (the status page's warning says why) */
	notSeparated: function(g) {
		return L.toArray(this.data.status && this.data.status.groups).some(function(x) { return x && x.id === g.id && x.notSeparated; });
	},

	accessBadges: function(g) {
		var c = this.config, out = [];
		out.push(g.internet ? segap.badge(_('internet'), '#4a4') : segap.badge(_('no internet'), '#a44'));
		out.push(g.devicesSeeEachOther ? segap.badge(_('devices see each other'), '#48a')
			: this.notSeparated(g) ? segap.badge(_('devices NOT separated'), '#c00') : segap.badge(_('isolated'), '#a84'));
		g.canReach.forEach(function(id) {
			out.push(segap.badge('→ ' + (segap.groupName(c, id) || id), '#777'));
		});
		if (g.tailscale)
			out.push(segap.badge(_('tailnet'), '#456'));
		var lite = segap.isLite(this.data.status);
		if (g.exitNodeIp && g.internet)
			out.push(lite ? segap.badge(_('exit node: not in SegAP lite'), '#999')
				: segap.badge(_('exit node %s').format(g.exitNodeName || g.exitNodeIp), '#456'));
		if (g.shareSubnet)
			out.push(lite ? segap.badge(_('sharing: not in SegAP lite'), '#999') : segap.badge(_('shared with the tailnet'), '#456'));
		var st = ((this.data.status && this.data.status.groups) || []).filter(function(x) { return x && x.id === g.id; })[0];
		if (st && L.isObject(st.ts))
			out.push(segap.tsBadge(st.ts.state));
		return E('div', {}, out);
	},

	uplinkText: function(g, st) {
		var text = g.uplink === 'auto' ? _('auto') : g.uplink;
		if (g.uplink !== 'auto' && g.uplinkStrict)
			text += ' ' + _('(strict)');
		if (st && st.uplinkUp === false)
			return E('span', {}, [ text, ' ', segap.badge(_('down'), '#a44') ]);
		return text;
	},

	confirmDelete: function(g) {
		var self = this;
		ui.showModal(_('Delete %s?').format(g.name), [
			E('p', {}, _('Its password stops working and its fixed IPs are removed, as is access to it from other networks. Nothing changes on the router until you use "Save & Apply".')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Cancel')),
				' ',
				E('button', {
					'class': 'cbi-button cbi-button-negative',
					'click': function() {
						ui.hideModal();
						self.update(segap.withoutGroup(self.config, g.id));
					}
				}, _('Delete network'))
			])
		]);
	},

	openEditor: function(initial, isNew) {
		var self = this, c = this.config, ro = this.readonly;
		/* SegAP lite has no Tailscale node per network: no exit node or sharing UI, no ts_* calls; the network's
		 * stored exitNodeIp / shareSubnet are kept as they are (the full edition uses them). */
		var lite = segap.isLite(this.data.status);
		var g = segap.clone(initial);
		var others = c.groups.filter(function(x) { return x.id !== initial.id; });
		var links = (Array.isArray(c.usbLinks) ? c.usbLinks : []).filter(function(l) { return L.isObject(l) && l.id; });
		var w = {};

		/* A widget's value; before it is rendered (validators run while the form is built), the initial one. */
		function v(name) {
			if (w[name] && w[name].node)
				return w[name].getValue();
			return String(g[name] != null ? g[name] : '');
		}
		function gwPrefix() { return { gw: segap.parseIpv4(v('gateway')), prefix: +v('prefix') }; }

		w.name = new ui.Textfield(g.name, {
			optional: false, disabled: ro,
			validate: function(x) { return x.trim() !== '' ? true : _('Name is empty'); }
		});
		w.password = new ui.Textfield(g.password, {
			password: true, optional: false, disabled: ro,
			validate: function(x) { return segap.validatePassword(x) || true; }
		});
		w.enabled = checkbox(g.enabled, ro);

		var prefixes = {};
		for (var p = 16; p <= 30; p++)
			prefixes[p] = '/%d (%s)'.format(p, segap.netmaskText(p));
		w.gateway = new ui.Textfield(g.gateway, {
			optional: false, disabled: ro,
			validate: function(x) {
				var e = segap.gatewayProblems(x.trim(), +v('prefix'));
				return e.length ? e[0] : true;
			}
		});
		w.prefix = new ui.Select(String(g.prefix), prefixes, { widget: 'select', optional: false, disabled: ro });
		function rangeCheck(x) {
			var ip = segap.parseIpv4(x), n = gwPrefix();
			if (ip === null) return _('Not a valid IPv4 address');
			if (n.gw !== null && !segap.inSubnet(ip, n.gw, n.prefix))
				return _('Must be inside %s').format(segap.networkCidr(v('gateway'), n.prefix));
			return true;
		}
		w.dhcpStart = new ui.Textfield(g.dhcpStart, { optional: false, disabled: ro, validate: rangeCheck });
		w.dhcpEnd = new ui.Textfield(g.dhcpEnd, { optional: false, disabled: ro, validate: rangeCheck });
		w.leaseHours = new ui.Textfield(String(g.leaseHours), {
			optional: false, disabled: ro,
			validate: function(x) { var n = segap.toInt(x); return (typeof(n) == 'number' && n >= 1 && n <= 168) ? true : _('Lease time must be 1-168 hours'); }
		});
		w.dns1 = new ui.Textfield(g.dns1, {
			optional: false, disabled: ro,
			validate: function(x) { return segap.parseIpv4(x) !== null ? true : _('DNS 1 is not a valid IPv4 address'); }
		});
		w.dns2 = new ui.Textfield(g.dns2, {
			optional: true, disabled: ro, placeholder: _('none'),
			validate: function(x) { return (x.trim() === '' || segap.parseIpv4(x) !== null) ? true : _('DNS 2 is not a valid IPv4 address'); }
		});

		w.internet = checkbox(g.internet, ro);
		w.see = checkbox(g.devicesSeeEachOther, ro);

		var reach = {};
		others.forEach(function(o) { reach[o.id] = o.name + ' · ' + (segap.networkCidr(o.gateway, o.prefix) || '?'); });
		links.forEach(function(l) { reach[l.id] = (l.name || l.id) + ' · ' + _('USB link'); });
		if (Object.keys(reach).length)
			w.canReach = new ui.Select(g.canReach.filter(function(id) { return reach[id]; }), reach, {
				widget: 'checkbox', multiple: true, orientation: 'vertical', optional: true, disabled: ro,
				sort: others.map(function(o) { return o.id; }).concat(links.map(function(l) { return l.id; }))
			});

		var uplinks = { auto: _('auto - follow the router (multi-WAN chooses)') };
		segap.uplinkChoices(this.data.status, this.data.routerNets, c).forEach(function(n) { if (n.indexOf('usb:') !== 0) uplinks[n] = n; });
		/* A HaLow board that is the router and an internet source (its internet only, while it works). */
		links.forEach(function(l) {
			var x = segap.readLink(l);
			if (x.mode === segap.MODE_RC32 && x.internetSource)
				uplinks['usb:' + x.id] = _('HaLow board: %s (USB link %s)').format(x.name || x.id, x.id);
		});
		if (!uplinks[g.uplink])
			uplinks[g.uplink] = g.uplink;
		w.uplink = new ui.Select(g.uplink, uplinks, { widget: 'select', optional: false, disabled: ro, sort: Object.keys(uplinks) });
		w.uplinkStrict = checkbox(g.uplinkStrict, ro);

		/* Tailscale (P3): access to the tailnet through the router's own Tailscale; this network's own node for an
		 * exit node and/or sharing its subnet. */
		w.tailscale = checkbox(g.tailscale, ro);
		w.exitOn = checkbox(g.exitNodeIp.trim() !== '', ro);
		w.exitIp = new ui.Textfield(g.exitNodeIp, {
			optional: true, disabled: ro, placeholder: '100.x.y.z',
			validate: function(x) {
				if (v('exitOn') !== '1') return true;
				var ip = segap.parseIpv4(x);
				return (ip !== null && segap.inSubnet(ip, segap.parseIpv4('100.64.0.0'), 10)) ? true : _('Exit node must be a Tailscale address (100.64.0.0/10)');
			}
		});
		w.share = checkbox(g.shareSubnet, ro);
		/* The exit node picked from the list: its name is kept with its IP (a typed IP has no name). */
		var exitPick = { ip: g.exitNodeIp.trim(), name: g.exitNodeName };
		var liveGroup = function() {
			return ((self.data.status && self.data.status.groups) || []).filter(function(x) { return x && x.id === initial.id; })[0];
		};
		var picker = E('div', {});
		var nodeBox = E('div', {});
		var renderPicker = function() {
			var st = liveGroup(), ts = st && st.ts;
			if (ro || !ts || ts.state !== 'Running') {
				dom.content(picker, E('em', {}, ts
					? _('The exit nodes of your tailnet are listed here once this network\'s node is signed in.')
					: _('The exit nodes of your tailnet are listed here once this network\'s node runs (after "Save & Apply") and is signed in. You can type an exit node\'s Tailscale IP meanwhile.')));
				return;
			}
			dom.content(picker, E('em', { 'class': 'spinning' }, _('Asking the node for exit nodes…')));
			segap.callTsExitNodes(initial.id).then(function(r) {
				var nodes = (L.isObject(r) && Array.isArray(r.nodes)) ? r.nodes : null;
				if (!nodes) {
					dom.content(picker, E('em', {}, (r && r.error) || _('no answer')));
					return;
				}
				if (!nodes.length) {
					dom.content(picker, E('em', {}, _('No exit nodes in your tailnet yet. On the device you want to use, run "tailscale set --advertise-exit-node" (or enable it in its Tailscale app) and approve it in the admin console.')));
					return;
				}
				var sel = E('select', { 'class': 'cbi-input-select', 'change': function(ev) {
					var n = nodes[+ev.target.value];
					if (!n) return;
					w.exitOn.setValue('1');
					w.exitIp.setValue(n.ip);
					w.exitIp.triggerValidation();
					exitPick = { ip: n.ip, name: n.name };
				} }, [ E('option', { 'value': '' }, _('— pick an exit node —')) ].concat(nodes.map(function(n, i) {
					return E('option', { 'value': String(i), 'selected': n.ip === v('exitIp').trim() ? '' : null },
						'%s (%s) · %s%s'.format(n.name, n.ip, n.online ? _('online') : _('offline'), n.os ? ' · ' + n.os : ''));
				})));
				dom.content(picker, sel);
			}, function(err) {
				dom.content(picker, E('em', {}, segap.errText(err)));
			});
		};
		var shown = null;
		var renderNode = function() {
			var st = liveGroup(), now = JSON.stringify((st && st.ts) || null);
			if (now === shown)
				return;
			shown = now;
			dom.content(nodeBox, (initial.exitNodeIp || initial.shareSubnet) || (st && st.ts)
				? segap.tsNodeView(st && st.ts, {
					id: initial.id, readonly: ro,
					refresh: function() { return refreshNode(); },
					onSignOut: function() {
						w.exitOn.setValue('0');
						w.exitIp.setValue('');
						w.share.setValue('0');
						exitPick = { ip: '', name: '' };
					}
				})
				: E('em', {}, _('This network has no Tailscale node: it gets one with an exit node or sharing, after "Save & Apply".')));
		};
		var refreshNode = function() {
			return segap.callStatus().then(function(st) {
				if (segap.isStatus(st))
					self.data.status = st;
				renderNode();
			}, function() {});
		};
		if (!lite) {
			renderPicker();
			renderNode();
			/* While the editor is open, the node's state is followed (its login link, approval, exit node). */
			var timer = window.setInterval(function() {
				if (!document.body.contains(nodeBox)) {
					window.clearInterval(timer);
					return;
				}
				if (liveGroup() && liveGroup().ts && !nodeBox.querySelector('input:focus'))
					refreshNode();
			}, 5000);
		}

		var problemsBox = E('div', {});
		var cidrHint = E('span', {});
		var reachedFrom = others.filter(function(o) { return o.canReach.indexOf(initial.id) > -1; }).map(function(o) { return o.name; });

		var body = E('div', { 'class': 'cbi-section' }, [
			problemsBox,
			segap.row(_('Name'), w.name.render(), _('Only shown in SegAP (the Wi-Fi name is set on the Wi-Fi page).')),
			segap.row(_('Wi-Fi password'), E('div', { 'style': 'display:flex; align-items:center; gap:4px' }, [
				w.password.render(),
				ro ? '' : E('button', {
					'class': 'cbi-button cbi-button-neutral',
					'click': function(ev) {
						ev.preventDefault();
						w.password.setValue(segap.generatePassword());
						w.password.triggerValidation();
					}
				}, _('Generate'))
			]), _('Devices that join with this password land in this network. 8-63 characters, different for every network.')),
			segap.row(_('Switched on'), w.enabled.render(), _("Off: its password doesn't work and it isn't set up at all (kept for switching back on).")),

			E('h4', {}, _('Addressing')),
			segap.row(_('Gateway (router) IP'), w.gateway.render()),
			segap.row(_('Prefix'), w.prefix.render(), cidrHint),
			segap.row(_('DHCP from'), w.dhcpStart.render()),
			segap.row(_('DHCP to'), w.dhcpEnd.render()),
			segap.row(_('Lease time (hours)'), w.leaseHours.render()),
			segap.row(_('DNS 1'), w.dns1.render()),
			segap.row(_('DNS 2'), w.dns2.render(), _('Optional.')),

			E('h4', {}, _('Access')),
			segap.row(_('Internet access'), w.internet.render(), _('Off = devices only reach the router (a LAN-only network, e.g. for IoT).')),
			segap.row(_('Devices can see each other'), w.see.render(),
				c.strictIsolation
					? (self.notSeparated(g)
						? E('span', { 'style': 'color:#c00' }, _('Off, but this router does not separate the devices on the same Wi-Fi band yet: the Status page says what to install.'))
						: _('Off = every device is isolated from the others in this network (recommended for guests).'))
					: E('span', { 'style': 'color:#c00' }, _('Strict isolation is OFF on the Wi-Fi page: all devices on all passwords can reach each other directly, and this switch has no effect.'))),
			segap.row(_('Access to other networks'),
				w.canReach ? w.canReach.render() : E('em', {}, _('Add another network to allow access between them.')),
				E('span', {}, [
					_('Devices in this network can open connections to devices in the selected networks. One-way: those devices can only answer.'),
					reachedFrom.length ? E('br') : '',
					reachedFrom.length ? _('Can be reached from: %s').format(reachedFrom.join(', ')) : ''
				])),

			E('h4', {}, _('Internet source')),
			segap.row(_('Uplink'), w.uplink.render(),
				_('auto: the router\'s normal internet, whatever its multi-WAN picks. An interface name pins this network to that uplink only; a HaLow board, to its internet while the board reaches the internet.')),
			segap.row(_('Strict uplink'), w.uplinkStrict.render(),
				_('Only for a pinned uplink: while it is down this network has no internet (off: it falls back to the router\'s normal internet).')),

			E('h4', {}, _('Tailscale')),
			segap.row(_('Access to the tailnet'), w.tailscale.render(),
				_('Devices in this network reach your tailnet\'s devices (100.x addresses) through the router\'s own Tailscale, which must be running and signed in.')),
			lite ? '' : segap.row(_('Use a Tailscale exit node'), w.exitOn.render(),
				_('This network\'s internet goes out through a device in your tailnet (for example a router or server at home) instead of the router\'s connection. Other networks aren\'t affected. While the exit node can\'t be reached, devices use the router\'s normal internet. Needs Internet access on.')),
			lite ? '' : segap.row(_('Exit node'), E('div', {}, [ w.exitIp.render(), picker ])),
			lite ? '' : segap.row(_('Share this network with your tailnet'), w.share.render(),
				_('Devices in your tailnet can reach the devices on this network through "%s", as a Tailscale subnet route (approve it once in the admin console). Works without internet access too. Tailnet devices reach every device here, whatever its isolation setting; their connections appear to come from the router.').format(segap.tsHostname(g.name, g.id))),
			lite ? '' : segap.row(_('This network\'s node'), nodeBox,
				_('An exit node or sharing gives this network its own Tailscale node on the router: a device "%s" in your tailnet, about 36 MB of memory.').format(segap.tsHostname(g.name, g.id)))
		]);

		function updateHint() {
			var n = gwPrefix();
			var cidr = n.gw !== null ? segap.networkCidr(v('gateway'), n.prefix) : '';
			dom.content(cidrHint, cidr ? _('Subnet %s · mask %s').format(cidr, segap.netmaskText(n.prefix)) : '');
		}
		function syncRange() {
			var r = segap.syncDhcpRange(v('gateway').trim(), +v('prefix'), v('dhcpStart').trim(), v('dhcpEnd').trim());
			if (r.dhcpStart !== v('dhcpStart').trim()) w.dhcpStart.setValue(r.dhcpStart);
			if (r.dhcpEnd !== v('dhcpEnd').trim()) w.dhcpEnd.setValue(r.dhcpEnd);
			[ 'gateway', 'dhcpStart', 'dhcpEnd' ].forEach(function(k) { w[k].triggerValidation(); });
			updateHint();
		}
		updateHint();
		w.gateway.node.addEventListener('widget-change', syncRange);
		w.prefix.node.addEventListener('widget-change', syncRange);

		var build = function() {
			var order = c.groups.map(function(x) { return x.id; }).concat(links.map(function(l) { return l.id; }));
			var picked = w.canReach ? L.toArray(w.canReach.getValue()) : [];
			/* access to networks this editor doesn't offer (none today) is kept */
			var kept = g.canReach.filter(function(id) { return !reach[id] && id !== initial.id; });
			return Object.assign(segap.clone(g), {
				name: v('name').trim(),
				password: v('password'),
				enabled: v('enabled') === '1',
				gateway: v('gateway').trim(),
				prefix: segap.toInt(v('prefix')),
				dhcpStart: v('dhcpStart').trim(),
				dhcpEnd: v('dhcpEnd').trim(),
				leaseHours: segap.toInt(v('leaseHours')),
				dns1: v('dns1').trim(),
				dns2: v('dns2').trim(),
				internet: v('internet') === '1',
				devicesSeeEachOther: v('see') === '1',
				canReach: order.filter(function(id) { return id !== initial.id && (picked.indexOf(id) > -1 || kept.indexOf(id) > -1); }),
				uplink: v('uplink') || 'auto',
				uplinkStrict: v('uplinkStrict') === '1',
				tailscale: v('tailscale') === '1',
				exitNodeIp: lite ? g.exitNodeIp : (v('exitOn') === '1' ? v('exitIp').trim() : ''),
				exitNodeName: lite ? g.exitNodeName : (v('exitOn') === '1' && v('exitIp').trim() !== '' && v('exitIp').trim() === exitPick.ip ? exitPick.name : ''),
				shareSubnet: lite ? g.shareSubnet : v('share') === '1'
			});
		};

		var save = function() {
			var built = build();
			var groups = isNew ? c.groups.concat([ built ]) : c.groups.map(function(x) { return x.id === built.id ? built : x; });
			var candidate = Object.assign(segap.clone(c), { groups: groups });
			var problems = segap.groupSaveProblems(candidate, built, self.data.routerNets.subnets);
			if (problems.length) {
				dom.content(problemsBox, segap.problemList(_('Please fix:'), problems));
				problemsBox.scrollIntoView();
				return;
			}
			ui.hideModal();
			self.update(candidate);
		};

		ui.showModal(isNew ? _('New network') : (ro ? g.name : _('Edit %s').format(g.name)), [
			body,
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, ro ? _('Close') : _('Cancel')),
				' ',
				ro ? '' : E('button', { 'class': 'cbi-button cbi-button-positive', 'click': save }, isNew ? _('Add network') : _('Save')),
				ro ? '' : E('p', { 'class': 'cbi-value-description' }, _('Changes go into the draft; send them to the router with "Save & Apply".'))
			])
		], 'cbi-modal');
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
