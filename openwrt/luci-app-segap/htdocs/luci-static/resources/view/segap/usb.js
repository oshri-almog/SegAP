'use strict';
'require view';
'require poll';
'require ui';
'require dom';
'require segap.common as segap';

/*
 * HaLow (USB): the HaLowRouter boards on the router's USB and SegAP's links to them (the app's USB section, link
 * editor and Manage RC32). Link edits apply at once (no Save & Apply). Operations over a board's console
 * (direction, USB networking, password reset, subnet move) run in the background; the page follows them. While
 * the page is open the boards are watched (fresh readings, ?watch=1). Refreshed every 3 seconds.
 */

var HALOW_MODES = [ 'off', 'ap', 'sta', 'mesh_gw', 'mesh_point' ];
var WIFI_MODES = [ 'off', 'ap', 'sta', 'apsta' ];

function table(titles) {
	return E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, titles.map(function(t) { return E('th', { 'class': 'th' }, t); }))
	]);
}

function checkbox(on, disabled) {
	return new ui.Checkbox(on ? '1' : '0', { value_enabled: '1', value_disabled: '0', disabled: disabled || null });
}

function button(label, cls, fn, disabled, title) {
	return E('button', { 'class': 'cbi-button ' + (cls || 'cbi-button-neutral'), 'click': fn, 'disabled': disabled ? '' : null, 'title': title || null }, label);
}

function stateBadge(st) {
	if (!st) return '';
	var color = { up: '#4a4', starting: '#48a', noaddr: '#c80', error: '#c00', absent: '#777', stopped: '#777' }[st.state] || '#777';
	return segap.badge(st.state === 'up' && st.reason ? 'up (' + st.reason + ')' : st.state, color);
}

/* "halow sta ✓ · usb lan ✓ · eth lan ✗" */
function ifsText(ifs) {
	return L.toArray(ifs).map(function(i) { return i.iface + ' ' + i.role + (i.up ? ' ✓' : ' ✗'); }).join(' · ');
}

function uptimeText(s) {
	return segap.isInt(s) ? '%t'.format(s) : '-';
}

return view.extend({
	load: function() {
		return Promise.all([
			segap.load({ status: true, routerNets: true }),
			segap.callUsbStatus().catch(function(e) { return { error: segap.errText(e) }; })
		]);
	},

	render: function(r) {
		this.data = r[0];
		this.readonly = !L.hasViewPermission();
		segap.showFlash();
		this.noticeBox = E('div', {});
		this.boardsBox = E('div', { 'id': 'segap-usb-boards' });
		this.linksBox = E('div', { 'id': 'segap-usb-links' });
		this.halowBox = E('div', { 'id': 'segap-usb-halow' });
		var node = E('div', {}, [
			E('h2', {}, _('SegAP: HaLow (USB)')),
			E('div', { 'class': 'cbi-map-descr' },
				_('HaLowRouter boards on the router\'s USB. Either the board is the router (it gives the router an address on its USB LAN, and its own networks are reached through it), or the router is the board\'s router (static addresses: the board uses the router\'s internet). Changes to a link apply at once.')),
			segap.renderNotices(this.data, { dirty: false }),
			this.noticeBox,
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('USB links')), this.linksBox ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Boards on USB')), this.boardsBox ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('HaLow network')), this.halowBox ])
		]);
		this.update(r[1]);
		poll.add(L.bind(this.refresh, this), 3);
		this.watch();
		return node;
	},

	/* While the page is open the boards report fresh readings (status every 5 s, devices with ?watch=1). */
	watch: function() {
		var self = this;
		segap.callWatch(true, 30).catch(function() {});
		if (!this.watchTimer)
			this.watchTimer = window.setInterval(function() { segap.callWatch(true, 30).catch(function() {}); }, 20000);
		window.addEventListener('pagehide', function() { segap.callWatch(false, 0).catch(function() {}); });
		return self;
	},

	refresh: function() {
		var self = this;
		return segap.callUsbStatus().then(function(st) { self.update(st); }, function(e) { self.update({ error: segap.errText(e) }); });
	},

	config: function() { return this.data.config; },

	linkOf: function(id) {
		var c = this.config();
		var links = c && Array.isArray(c.usbLinks) ? c.usbLinks : [];
		for (var i = 0; i < links.length; i++)
			if (L.isObject(links[i]) && links[i].id === id) return segap.readLink(links[i]);
		return null;
	},

	update: function(st) {
		var self = this, ro = this.readonly;
		if (!segap.isUsbStatus(st)) {
			dom.content(this.noticeBox, E('div', { 'class': 'alert-message error' }, [
				E('strong', {}, _('Could not read the USB links\' status')), E('p', {}, (st && st.error) || _('no answer'))
			]));
			return;
		}
		this.usb = st;
		var notes = [];
		if (!st.running)
			notes.push(E('div', { 'class': 'alert-message notice' },
				_('SegAP is stopped: the links are not set up. Boards are still detected, and links can be edited; start SegAP on the Status page.')));
		if (st.tethering && st.tethering.bySegap)
			notes.push(E('div', { 'class': 'alert-message info' },
				_('GL\'s USB tethering is off while SegAP runs the HaLow boards (it comes back when SegAP stops or no board is left).')));
		dom.content(this.noticeBox, notes);

		/* ---- links */
		var byId = {};
		st.links.forEach(function(l) { byId[l.id] = l; });
		var lt = table([ _('Link'), _('Direction'), _('State'), _('Board'), '' ]);
		var c = this.config();
		var links = (c && Array.isArray(c.usbLinks) ? c.usbLinks : []).map(segap.readLink);
		cbi_update_table(lt, links.map(function(l) {
			var s = byId[l.id], line = segap.linkLine(l, s);
			var b = s && s.board;
			var boardText = [];
			if (b && b.summary) boardText.push(segap.boardSummaryText(b.summary));
			if (b && b.error) boardText.push(E('span', { 'style': 'color:#c00' }, b.error));
			var actions = [];
			if (!ro && !line.busy) {
				actions.push(button(_('Edit'), 'cbi-button-edit', ui.createHandlerFn(self, 'openEditor', l, false)));
				if (s && s.state === 'up' && s.peer && !(s.reason || '').startsWith('no_peer'))
					actions.push(' ', button(_('Manage board'), 'cbi-button-action', ui.createHandlerFn(self, 'openManage', l)));
				actions.push(' ', button(_('Switch direction'), 'cbi-button-neutral', ui.createHandlerFn(self, 'confirmDirection', l)));
				if (line.action === 'move')
					actions.push(' ', button(_('Move the board\'s subnet'), 'cbi-button-action', ui.createHandlerFn(self, 'moveSubnet', l)));
				if (line.action === 'setup' || line.action === 'lan')
					actions.push(' ', button(line.action === 'lan' ? _('Switch the board to LAN mode') : _('Set up the board'), 'cbi-button-action',
						ui.createHandlerFn(self, 'setUp', l)));
				if (b && b.wrongPassword)
					actions.push(' ', button(_('Reset the board\'s password'), 'cbi-button-action', ui.createHandlerFn(self, 'resetPassword', l.serial, l.id)));
				actions.push(' ', button(_('Delete'), 'cbi-button-remove', ui.createHandlerFn(self, 'confirmDelete', l)));
			}
			return [
				E('div', {}, [ E('strong', {}, l.name || l.id), E('br'), E('small', {}, l.id + ' · ' + l.serial + (s && s.fw ? ' · fw ' + s.fw : '')) ]),
				E('div', {}, [ segap.modeLabel(l.mode),
					l.mode === segap.MODE_RC32 && l.internetSource ? E('div', {}, segap.badge(_('internet source'), s && s.inet ? '#4a4' : '#c80')) : '',
					l.mode === segap.MODE_ROUTER && l.internet ? E('div', {}, segap.badge(_('internet'), '#4a4')) : '' ]),
				E('div', {}, [ stateBadge(s), ' ',
					E('span', { 'class': line.busy ? 'spinning' : '', 'style': line.problem ? 'color:#c00' : '' }, line.text),
					s && s.opError ? E('div', { 'style': 'color:#c00' }, _('Last operation failed: %s').format(s.opError)) : '' ]),
				E('div', {}, boardText.length ? boardText.reduce(function(a, x) { return a.concat(a.length ? [ E('br'), x ] : [ x ]); }, []) : '-'),
				E('div', { 'class': 'cbi-section-actions' }, actions)
			];
		}), E('em', {}, _('No USB links yet. Plug a board in and use "Add link" below.')));
		var linkCount = links.length;
		dom.content(this.linksBox, [ lt,
			ro ? '' : E('div', { 'class': 'cbi-section-create' }, [
				button(_('Add link'), 'cbi-button-add', ui.createHandlerFn(this, function() {
					return this.openEditor(segap.suggestUsbLink(this.config(), '', '', segap.MODE_RC32, this.data.routerNets.subnets), true);
				}), linkCount >= 4, linkCount >= 4 ? _('At most 4 USB links') : null)
			]) ]);

		/* ---- boards */
		var bt = table([ _('Serial'), _('USB'), _('Firmware'), _('Interface'), _('Board'), _('Link'), '' ]);
		cbi_update_table(bt, st.boards.map(function(b) {
			var probe = b.probe || {}, ls = b.linkId ? byId[b.linkId] : null;
			var sum = probe.summary || (ls && ls.board && ls.board.summary);
			var summary = sum ? segap.boardSummaryText(sum) : (probe.busy ? _('asking the board…') : (probe.error || '-'));
			var linked = b.linkId ? self.linkOf(b.linkId) : null;
			var actions = [];
			if (!ro && !b.op) {
				if (!b.linkId && b.networking)
					actions.push(button(_('Add link'), 'cbi-button-add', ui.createHandlerFn(self, 'addFromBoard', b), linkCount >= 4));
				if (!b.networking)
					actions.push(button(_('Turn on USB networking'), 'cbi-button-action', ui.createHandlerFn(self, 'enableNetworking', b)));
				if (b.tty)
					actions.push(' ', button(_('Reset password'), 'cbi-button-neutral', ui.createHandlerFn(self, 'resetPassword', b.serial, b.linkId || null)));
			}
			return [
				E('code', {}, b.serial),
				b.networking ? segap.badge(_('networking'), '#4a4') : segap.badge(_('networking off'), '#c80'),
				b.fw || '-',
				b.iface ? E('code', {}, b.iface) : '-',
				E('div', {}, [ summary, b.op ? E('div', { 'class': 'spinning' }, b.op) : '',
					b.opError ? E('div', { 'style': 'color:#c00' }, _('Last operation failed: %s').format(b.opError)) : '' ]),
				linked ? (linked.name || linked.id) : _('not set up'),
				E('div', { 'class': 'cbi-section-actions' }, actions)
			];
		}), E('em', {}, _('No HaLowRouter board on USB.')));
		dom.content(this.boardsBox, bt);

		/* ---- the HaLow networks behind the boards */
		var parts = [];
		st.links.forEach(function(l) {
			var units = l.board && Array.isArray(l.board.units) ? l.board.units : [];
			if (!units.length) return;
			var ut = table([ _('Unit'), _('IP address'), _('Interfaces'), _('Battery'), _('GPS'), _('Uptime'), _('Uplink signal'), _('Parent'), _('Firmware') ]);
			cbi_update_table(ut, units.map(function(u) {
				return [
					E('strong', {}, u.name + (u.self ? ' ' + _('(this board)') : '')),
					u.ip || '-',
					u.hasIfs ? ifsText(u.ifs) : '-',
					segap.isInt(u.battery) ? u.battery + ' %' : '-',
					u.gps ? (u.gps.state === 'fix' && segap.isInt(u.gps.sats) ? _('fix, %d satellites').format(u.gps.sats) : u.gps.state) : '-',
					uptimeText(u.uptimeS),
					segap.isInt(u.upRssi) ? _('%d dBm').format(u.upRssi) : '-',
					u.parent || '-',
					u.fw || '-'
				];
			}));
			parts.push(E('h4', {}, _('Units seen by %s').format(l.name || l.id)), ut);
		});
		var dt = table([ _('MAC'), _('IP address'), _('Name'), _('Attached to'), _('Signal'), _('Active'), _('Link') ]);
		cbi_update_table(dt, L.toArray(st.devices).map(function(d) {
			return [
				E('code', {}, d.mac), d.ip || '-', d.host || '-',
				(d.unit || '-') + (d.iface ? ' (' + d.iface + ')' : '') + (d.router ? ' · ' + _('unit') : ''),
				segap.isInt(d.rssi) ? _('%d dBm').format(d.rssi) : '-',
				d.active ? _('yes') : _('no'),
				(self.linkOf(d.linkId) || {}).name || d.linkId
			];
		}), E('em', {}, _('No devices reported by the boards yet.')));
		parts.push(E('h4', {}, _('Devices via HaLow')), dt);
		dom.content(this.halowBox, parts);
	},

	/* Runs a call, shows its error (or problems), refreshes. Resolves to the answer, or null. */
	run: function(promise, failTitle) {
		var self = this;
		return promise.then(function(r) {
			if (!L.isObject(r) || r.error) {
				ui.addNotification(failTitle, E('p', {}, (r && r.error) || _('no answer from segapd')), 'danger');
				return null;
			}
			return r;
		}, function(e) {
			ui.addNotification(failTitle, E('p', {}, segap.errText(e)), 'danger');
			return null;
		}).then(function(r) { return self.refresh().then(function() { return r; }); });
	},

	/* ---------------------------------------------------------------- link editor */

	addFromBoard: function(b) {
		var s = (b.probe && b.probe.summary) || {};
		var l = segap.suggestUsbLink(this.config(), b.serial, s.hostname || '', segap.MODE_RC32, this.data.routerNets.subnets, s.lanSubnets || []);
		return this.openEditor(l, true, s);
	},

	openEditor: function(initial, isNew, boardSummary) {
		var self = this, c = this.config(), l = segap.readLink(initial), w = {};
		var st = (this.usb && this.usb.links || []).filter(function(x) { return x.id === l.id; })[0];
		var fill = boardSummary || (st && st.board && st.board.summary) || null;
		function v(name) { return w[name] && w[name].node ? w[name].getValue() : String(l[name] != null ? l[name] : ''); }

		w.name = new ui.Textfield(l.name, { optional: false, validate: function(x) { return x.trim() ? true : _('Name is empty'); } });
		w.serial = new ui.Textfield(l.serial, { optional: false, disabled: !isNew || !!boardSummary,
			validate: function(x) { return segap.normalizeSerial(x) ? true : _('12 hex digits (the board\'s factory MAC)'); } });
		w.enabled = checkbox(l.enabled);
		w.mode = new ui.Select(l.mode, (function() { var o = {}; o[segap.MODE_RC32] = _('The board is the router (it gives the router an address on its USB LAN)');
			o[segap.MODE_ROUTER] = _('The router is the board\'s router (static addresses; the board uses the router\'s internet)'); return o; })(),
			{ widget: 'radio', orientation: 'vertical', disabled: !isNew });
		var prefixes = {};
		for (var p = 16; p <= 30; p++) prefixes[p] = '/%d (%s)'.format(p, segap.netmaskText(p));
		w.gateway = new ui.Textfield(l.gateway, { optional: false });
		w.prefix = new ui.Select(String(l.prefix), prefixes, { widget: 'select', optional: false });
		w.peerIp = new ui.Textfield(l.peerIp, { optional: false });
		w.dns1 = new ui.Textfield(l.dns1, { optional: true });
		w.dns2 = new ui.Textfield(l.dns2, { optional: true });
		w.internet = checkbox(l.internet);
		w.tailscale = checkbox(l.tailscale);
		w.internetSource = checkbox(l.internetSource);
		w.remotes = new ui.DynamicList(l.remoteSubnets, null, { optional: true, placeholder: '192.168.150.0/24',
			validate: function(x) { return (x === '' || !segap.remoteSubnetProblem(x)) ? true : segap.remoteSubnetProblem(x); } });

		var targets = {}, order = [];
		c.groups.forEach(function(g) { targets[g.id] = g.name + ' · ' + (segap.networkCidr(g.gateway, g.prefix) || '?'); order.push(g.id); });
		(Array.isArray(c.usbLinks) ? c.usbLinks : []).forEach(function(x) {
			if (L.isObject(x) && x.id && x.id !== l.id) { targets[x.id] = (x.name || x.id) + ' · ' + _('USB link'); order.push(x.id); }
		});
		if (order.length)
			w.canReach = new ui.Select(l.canReach.filter(function(id) { return targets[id]; }), targets,
				{ widget: 'checkbox', multiple: true, orientation: 'vertical', optional: true, sort: order });
		var groupsOnly = {};
		c.groups.forEach(function(g) { groupsOnly[g.id] = g.name; });
		var reachedFrom = c.groups.filter(function(g) { return g.canReach.indexOf(l.id) > -1; }).map(function(g) { return g.id; });
		if (c.groups.length)
			w.reachFrom = new ui.Select(reachedFrom, groupsOnly, { widget: 'checkbox', multiple: true, orientation: 'vertical', optional: true,
				sort: c.groups.map(function(g) { return g.id; }) });

		var problemsBox = E('div', {});
		var routerRows = E('div', {}, [
			segap.row(_('Router\'s address'), w.gateway.render(), _('The router\'s address on the link.')),
			segap.row(_('Prefix'), w.prefix.render()),
			segap.row(_('Board\'s address'), w.peerIp.render(), _('Written into the board as its static uplink address.')),
			segap.row(_('Board\'s DNS 1'), w.dns1.render()),
			segap.row(_('Board\'s DNS 2'), w.dns2.render()),
			segap.row(_('Internet for the board'), w.internet.render(), _('The board\'s side uses the router\'s internet (NAT through the router\'s uplinks).')),
			segap.row(_('Access to the tailnet'), w.tailscale.render(), _('The board\'s side reaches your tailnet (100.x) through the router\'s own Tailscale.'))
		]);
		var boardRows = E('div', {}, [
			segap.row(_('Internet source'), w.internetSource.render(),
				_('Networks can use this board\'s internet (Networks → Uplink). Checked every 10 s; only the internet, never the board\'s own private networks.'))
		]);
		function showMode() {
			var router = v('mode') === segap.MODE_ROUTER;
			routerRows.style.display = router ? '' : 'none';
			boardRows.style.display = router ? 'none' : '';
		}

		var body = E('div', { 'class': 'cbi-section' }, [
			problemsBox,
			segap.row(_('Name'), w.name.render()),
			segap.row(_('Board serial'), w.serial.render(), _('The board\'s factory MAC, as its USB serial number shows it.')),
			segap.row(_('Switched on'), w.enabled.render()),
			segap.row(_('Direction'), w.mode.render(), isNew ? null : _('To change it, use "Switch direction": the board is told first.')),
			routerRows, boardRows,
			segap.row(_('Networks behind the board'), E('div', {}, [ w.remotes.render(),
				fill && fill.lanSubnets && fill.lanSubnets.length ? button(_('Fill from the board'), 'cbi-button-neutral', function(ev) {
					ev.preventDefault();
					w.remotes.setValue(fill.lanSubnets.slice());
				}) : '' ]),
				_('Subnets the board serves (its HaLow or Wi-Fi LAN...), routed through it. One that clashes with the router\'s own networks is left out.')),
			segap.row(_('Access to other networks'), w.canReach ? w.canReach.render() : E('em', {}, _('No other networks.')),
				_('The board\'s side can open connections to these networks; they can only answer.')),
			segap.row(_('Can be reached from'), w.reachFrom ? w.reachFrom.render() : E('em', {}, _('No networks.')),
				_('Devices in these networks can open connections to the board\'s side.'))
		]);
		w.mode.node.addEventListener('widget-change', showMode);
		showMode();

		function build() {
			var out = Object.assign(segap.clone(l), {
				name: v('name').trim(), serial: segap.normalizeSerial(v('serial')) || v('serial').trim(), enabled: v('enabled') === '1',
				mode: v('mode') || l.mode, gateway: v('gateway').trim(), prefix: segap.toInt(v('prefix')), peerIp: v('peerIp').trim(),
				dns1: v('dns1').trim(), dns2: v('dns2').trim(), internet: v('internet') === '1', tailscale: v('tailscale') === '1', internetSource: v('internetSource') === '1',
				remoteSubnets: L.toArray(w.remotes.getValue()).map(function(x) { return x.trim(); }).filter(function(x) { return x; }),
				canReach: w.canReach ? order.filter(function(id) { return L.toArray(w.canReach.getValue()).indexOf(id) > -1; }) : l.canReach
			});
			if (out.mode === segap.MODE_ROUTER) out.internetSource = l.internetSource;
			return out;
		}

		function save() {
			var link = build(), probs = segap.linkProblems(link);
			if (probs.length) {
				dom.content(problemsBox, segap.problemList(_('Please fix:'), probs));
				return;
			}
			var reach = w.reachFrom ? L.toArray(w.reachFrom.getValue()) : undefined;
			dom.content(problemsBox, E('p', { 'class': 'spinning' }, _('Saving…')));
			return segap.callUsbLinkSave(link, reach).then(function(r) {
				if (!L.isObject(r) || r.error) throw new Error((r && r.error) || _('no answer from segapd'));
				if (!r.ok) {
					dom.content(problemsBox, segap.problemList(_('The router found problems:'), r.problems || []));
					return;
				}
				ui.hideModal();
				segap.flash('info', _('USB link %s saved').format(link.name), (r.warnings || []).concat(r.op ? [ r.op ] : []));
				window.location.reload();
			}).catch(function(e) {
				dom.content(problemsBox, segap.problemList(_('Not saved:'), [ segap.errText(e) ]));
			});
		}

		ui.showModal(isNew ? _('New USB link') : _('Edit %s').format(l.name || l.id), [
			body,
			E('div', { 'class': 'right' }, [
				button(_('Cancel'), 'cbi-button', ui.hideModal), ' ',
				button(isNew ? _('Add link') : _('Save'), 'cbi-button-positive', save),
				E('p', { 'class': 'cbi-value-description' }, _('Saving applies the link at once.'))
			])
		], 'cbi-modal');
	},

	confirmDelete: function(l) {
		var self = this;
		ui.showModal(_('Delete %s?').format(l.name || l.id), [
			E('p', {}, _('SegAP stops using the board (its interface goes down) and access to it from the networks goes. The board itself is not changed.')),
			E('div', { 'class': 'right' }, [
				button(_('Cancel'), 'cbi-button', ui.hideModal), ' ',
				button(_('Delete link'), 'cbi-button-negative', function() {
					ui.hideModal();
					return self.run(segap.callUsbLinkDelete(l.id), _('Deleting the link failed')).then(function(r) { if (r) window.location.reload(); });
				})
			])
		]);
	},

	/* ---------------------------------------------------------------- operations over the console */

	confirmDirection: function(l) {
		var self = this, to = l.mode === segap.MODE_ROUTER ? segap.MODE_RC32 : segap.MODE_ROUTER;
		ui.showModal(_('Switch direction of %s?').format(l.name || l.id), [
			E('p', {}, to === segap.MODE_ROUTER
				? _('The board switches to uplink mode with the static address %s (router %s) and restarts (about 15 s). The link is saved once the board confirms.').format(l.peerIp, l.gateway)
				: _('The board switches to LAN mode (it becomes the router and gives the router an address) and restarts (about 15 s). The link is saved once the board confirms.')),
			E('div', { 'class': 'right' }, [
				button(_('Cancel'), 'cbi-button', ui.hideModal), ' ',
				button(segap.modeLabel(to), 'cbi-button-action', function() {
					ui.hideModal();
					return self.run(segap.callUsbDirection(l.id, to), _('Switching the direction failed'));
				})
			])
		]);
	},

	setUp: function(l) {
		return this.run(segap.callUsbDirection(l.id, l.mode), _('Setting up the board failed'));
	},

	moveSubnet: function(l) {
		return this.run(segap.callUsbMoveSubnet(l.id), _('Moving the board\'s subnet failed'));
	},

	enableNetworking: function(b) {
		var self = this;
		var mode = new ui.Select(segap.MODE_RC32, (function() { var o = {}; o[segap.MODE_RC32] = segap.modeLabel(segap.MODE_RC32);
			o[segap.MODE_ROUTER] = segap.modeLabel(segap.MODE_ROUTER); return o; })(), { widget: 'radio', orientation: 'vertical' });
		ui.showModal(_('Turn on USB networking of %s?').format(b.serial), [
			E('p', {}, _('The board is told over its USB console, restarts (about 15 s) and comes back with USB networking. A link is added for it if it has none.')),
			segap.row(_('Direction'), mode.render()),
			E('div', { 'class': 'right' }, [
				button(_('Cancel'), 'cbi-button', ui.hideModal), ' ',
				button(_('Turn on'), 'cbi-button-action', function() {
					var m = mode.getValue();
					ui.hideModal();
					return self.run(segap.callUsbEnableNetworking(b.serial, m), _('Turning on USB networking failed'));
				})
			])
		]);
	},

	resetPassword: function(serial, linkId) {
		var self = this;
		var p1 = new ui.Textfield('', { password: true, optional: false }), p2 = new ui.Textfield('', { password: true, optional: false });
		var box = E('div', {});
		ui.showModal(_('Set the board\'s admin password'), [
			E('p', {}, _('Over the board\'s USB console: no login needed. The board restarts (about 15 s); SegAP keeps the new password as its login.')),
			box,
			segap.row(_('New password'), p1.render(), _('4-63 plain ASCII characters.')),
			segap.row(_('Again'), p2.render()),
			E('div', { 'class': 'right' }, [
				button(_('Cancel'), 'cbi-button', ui.hideModal), ' ',
				button(_('Set password'), 'cbi-button-action', function() {
					var a = p1.getValue(), b = p2.getValue();
					if (a.length < 4 || a.length > 63) return dom.content(box, segap.problemList(null, [ _('4-63 characters') ]));
					if (a !== b) return dom.content(box, segap.problemList(null, [ _('The two entries differ') ]));
					ui.hideModal();
					return self.run(segap.callBoardPasswordReset(linkId || undefined, serial, a), _('Setting the password failed'));
				})
			])
		]);
	},

	/* ---------------------------------------------------------------- Manage board (its API) */

	openManage: function(l) {
		var self = this;
		var st = (this.usb.links || []).filter(function(x) { return x.id === l.id; })[0] || {};
		var summary = (st.board && st.board.summary) || {};
		var body = E('div', { 'class': 'cbi-section' }, E('p', { 'class': 'spinning' }, _('Reading the board\'s settings…')));
		ui.showModal(_('Manage %s').format(summary.hostname || l.name || l.id), [ body ], 'cbi-modal');
		return Promise.all([
			segap.callBoardGet(l.id, 'config'),
			segap.callBoardFw(l.id, 'status', '').catch(function(e) { return { error: segap.errText(e) }; })
		]).then(function(r) {
			if (!L.isObject(r[0]) || r[0].error || !L.isObject(r[0].data)) throw new Error((r[0] && r[0].error) || _('no answer'));
			self.renderManage(body, l, summary, r[0], r[1]);
		}).catch(function(e) {
			dom.content(body, [
				segap.problemList(_('Could not read the board\'s settings'), [ segap.errText(e) ]),
				self.loginForm(l),
				E('div', { 'class': 'right' }, button(_('Close'), 'cbi-button', ui.hideModal))
			]);
		});
	},

	loginForm: function(l) {
		var self = this, user = new ui.Textfield('admin', { optional: false }), pass = new ui.Textfield('', { password: true, optional: false });
		var box = E('div', {});
		return E('div', {}, [
			E('h4', {}, _('SegAP\'s login for this board')),
			box,
			segap.row(_('User'), user.render()),
			segap.row(_('Password'), pass.render(), _('The board\'s admin login (its factory login is admin / admin).')),
			segap.row('', button(_('Test and save login'), 'cbi-button-action', function() {
				dom.content(box, E('p', { 'class': 'spinning' }, _('Trying it…')));
				return segap.callBoardLogin(l.id, l.serial, user.getValue(), pass.getValue(), true).then(function(r) {
					if (!r || r.error) throw new Error((r && r.error) || _('no answer'));
					dom.content(box, E('div', { 'class': 'alert-message info' }, _('The login works and is saved.')));
					self.refresh();
				}).catch(function(e) { dom.content(box, segap.problemList(null, [ segap.errText(e) ])); });
			}))
		]);
	},

	renderManage: function(body, l, summary, got, fw) {
		var self = this, cfg = got.data, sys = cfg.sys || {}, hl = cfg.halow || {}, wf = cfg.wifi || {};
		var old = { hostname: sys.hostname || '', halowMode: hl.mode || 'off', halowSsid: hl.ssid || '', halowPass: hl.pass || '', region: hl.region || '',
			wifiMode: wf.mode || 'off', apSsid: wf.ap_ssid || '', apPass: wf.ap_pass || '' };
		function opts(list, cur) { var o = {}; list.forEach(function(x) { o[x] = x; }); if (cur && !o[cur]) o[cur] = cur; return o; }
		var w = {
			hostname: new ui.Textfield(old.hostname, { optional: false }),
			halowMode: new ui.Select(old.halowMode, opts(summary.halowModes && summary.halowModes.length ? summary.halowModes : HALOW_MODES, old.halowMode), { widget: 'select' }),
			halowSsid: new ui.Textfield(old.halowSsid, { optional: true }),
			halowPass: new ui.Textfield(old.halowPass, { password: true, optional: true }),
			region: Array.isArray(summary.regions) && summary.regions.length
				? new ui.Select(old.region, opts(summary.regions, old.region), { widget: 'select' })
				: new ui.Textfield(old.region, { optional: true, placeholder: 'US' }),
			wifiMode: new ui.Select(old.wifiMode, opts(WIFI_MODES, old.wifiMode), { widget: 'select' }),
			apSsid: new ui.Textfield(old.apSsid, { optional: true }),
			apPass: new ui.Textfield(old.apPass, { password: true, optional: true }),
			admin1: new ui.Textfield('', { password: true, optional: true }),
			admin2: new ui.Textfield('', { password: true, optional: true })
		};
		var problems = E('div', {}), fwBox = E('div', {});

		function changes() {
			var out = {};
			function put(sec, key, val) { (out[sec] = out[sec] || {})[key] = val; }
			var now = {};
			Object.keys(old).forEach(function(k) { now[k] = String(w[k].getValue() || ''); });
			if (now.hostname !== old.hostname) put('sys', 'hostname', now.hostname.trim());
			if (now.halowMode !== old.halowMode) put('halow', 'mode', now.halowMode);
			if (now.halowSsid !== old.halowSsid) put('halow', 'ssid', now.halowSsid);
			if (now.halowPass !== old.halowPass) put('halow', 'pass', now.halowPass);
			if (now.region !== old.region) put('halow', 'region', now.region.trim().toUpperCase());
			if (now.wifiMode !== old.wifiMode) put('wifi', 'mode', now.wifiMode);
			if (now.apSsid !== old.apSsid) put('wifi', 'ap_ssid', now.apSsid);
			if (now.apPass !== old.apPass) put('wifi', 'ap_pass', now.apPass);
			if (w.admin1.getValue()) put('sys', 'admin_pass', w.admin1.getValue());
			return out;
		}
		function check(ch) {
			var p = [];
			var name = String(w.hostname.getValue());
			if (!/^[A-Za-z0-9-]{1,31}$/.test(name)) p.push(_('Name: 1-31 letters, digits or \'-\''));
			if (w.halowMode.getValue() !== 'off' && !String(w.halowSsid.getValue())) p.push(_('HaLow: the network name (SSID) is empty'));
			var hp = String(w.halowPass.getValue());
			if (hp && (hp.length < 8 || hp.length > 63)) p.push(_('HaLow password: 8-63 characters, or empty for an open network'));
			var ap = String(w.apPass.getValue());
			if (ap && (ap.length < 8 || ap.length > 63)) p.push(_('Wi-Fi password: 8-63 characters, or empty for an open network'));
			var a1 = w.admin1.getValue(), a2 = w.admin2.getValue();
			if (a1 || a2) {
				if (a1.length < 4 || a1.length > 63) p.push(_('Admin password: 4-63 characters'));
				if (a1 !== a2) p.push(_('Admin password: the two entries differ'));
			}
			if (!Object.keys(ch).length) p.push(_('Nothing changed'));
			return p;
		}
		function renderFw(f) {
			if (!L.isObject(f) || f.error) return dom.content(fwBox, E('em', {}, (f && f.error) || '-'));
			var line = _('Installed %s').format(f.installed || '?');
			if (f.state && f.state !== 'idle') line += ' · ' + f.state + (f.installing ? ' ' + f.installing : '');
			if (f.latest) line += ' · ' + (f.newer ? _('newer release: %s').format(f.latest) : _('up to date (%s)').format(f.latest));
			if (f.error) line += ' · ' + f.error;
			dom.content(fwBox, [ E('p', {}, line),
				button(_('Check for an update'), 'cbi-button-neutral', function() {
					return segap.callBoardFw(l.id, 'check', '').then(function() { return segap.callBoardFw(l.id, 'status', ''); }).then(renderFw)
						.catch(function(e) { renderFw({ error: segap.errText(e) }); });
				}), ' ',
				f.newer && f.latest ? button(_('Install %s').format(f.latest), 'cbi-button-action', function() {
					if (!window.confirm(_('Install firmware %s on the board? It downloads it and restarts.').format(f.latest))) return;
					return segap.callBoardFw(l.id, 'install', f.latest).then(renderFw).catch(function(e) { renderFw({ error: segap.errText(e) }); });
				}) : '' ]);
		}
		renderFw(fw);

		dom.content(body, [
			problems,
			E('h4', {}, _('Board')),
			segap.row(_('Name'), w.hostname.render()),
			E('h4', {}, _('HaLow')),
			segap.row(_('Mode'), w.halowMode.render()),
			segap.row(_('Network name (SSID)'), w.halowSsid.render()),
			segap.row(_('Password'), w.halowPass.render(), _('Empty: an open network.')),
			segap.row(_('Region'), w.region.render()),
			E('h4', {}, _('2.4 GHz Wi-Fi of the board')),
			segap.row(_('Mode'), w.wifiMode.render()),
			segap.row(_('Access point name'), w.apSsid.render()),
			segap.row(_('Access point password'), w.apPass.render(), _('Empty: an open network.')),
			E('h4', {}, _('Admin password')),
			segap.row(_('New password'), w.admin1.render(), _('Leave empty to keep it. SegAP keeps the new one as its login.')),
			segap.row(_('Again'), w.admin2.render()),
			E('div', { 'class': 'right' }, [
				button(_('Save to the board'), 'cbi-button-positive', function() {
					var ch = changes(), p = check(ch);
					if (p.length) return dom.content(problems, segap.problemList(_('Please fix:'), p));
					dom.content(problems, E('p', { 'class': 'spinning' }, _('Saving…')));
					return segap.callBoardSet(l.id, ch).then(function(r) {
						if (!L.isObject(r) || r.error) throw new Error((r && r.error) || _('no answer'));
						ui.hideModal();
						segap.flash('info', _('Saved to the board'), [ r.reboot ? _('The board restarts to use the new settings (about 15 s).') : (r.msg || '') ]);
						window.location.reload();
					}).catch(function(e) { dom.content(problems, segap.problemList(_('The board did not take it:'), [ segap.errText(e) ])); });
				}), ' ',
				button(_('Restart the board'), 'cbi-button-negative', function() {
					if (!window.confirm(_('Restart the board now?'))) return;
					return self.run(segap.callBoardReboot(l.id), _('Restarting the board failed')).then(function(r) { if (r) ui.hideModal(); });
				})
			]),
			E('h4', {}, _('Firmware')),
			fwBox,
			this.loginForm(l),
			E('div', { 'class': 'right' }, button(_('Close'), 'cbi-button', ui.hideModal))
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
