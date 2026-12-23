'use strict';
'require view';
'require poll';
'require ui';
'require dom';
'require segap.common as segap';

/* SegAP's state: networks, connected devices, radios, warnings; Start / Stop. Refreshed every 5 seconds. */

/* Whether version a (0.6.0-1) is newer than b: numbers compared part by part (segapd's remoteup.Newer). */
function newerThan(a, b) {
	var pa = String(a || '').split(/[.-]/).map(Number), pb = String(b || '').split(/[.-]/).map(Number);
	for (var i = 0; i < pa.length && i < pb.length; i++)
		if (pa[i] !== pb[i]) return pa[i] > pb[i];
	return pa.length > pb.length;
}

function table(titles) {
	return E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, titles.map(function(t) { return E('th', { 'class': 'th' }, t); }))
	]);
}

return view.extend({
	load: function() {
		return segap.load({ status: true });
	},

	render: function(data) {
		this.data = data;
		this.readonly = !L.hasViewPermission();
		segap.showFlash();

		this.stateBox = E('div', {});
		this.pendingBox = E('div', {});
		this.warnBox = E('div', {});
		this.groupsTable = table([ _('Network'), _('Bridge'), _('Subnet'), _('State'), _('Devices'), _('Uplink') ]);
		this.clientsTable = table([ _('MAC'), _('Network'), _('IP address'), _('Hostname'), _('Band'), _('Signal'),
			_('Rate down / up'), _('Data down / up'), _('Connected') ]);
		this.radiosTable = table([ _('Radio'), _('Band'), _('Channel'), _('Access point'), _('Router\'s Wi-Fi uplink') ]);
		this.usbTable = table([ _('USB link'), _('Direction'), _('State'), _('Board') ]);
		this.halowTable = table([ _('MAC'), _('IP address'), _('Name'), _('Attached to'), _('Signal'), _('Link') ]);
		this.swBox = E('div', {});
		this.tsNodesBox = E('div', {});
		this.tsInfoBox = E('div', {});

		var node = E('div', {}, [
			E('h2', {}, _('SegAP: Status')),
			E('div', { 'class': 'cbi-map-descr' },
				_('One Wi-Fi name, a separate network per password. This page refreshes every 5 seconds.')),
			data.error ? segap.renderNotices({ error: data.error }) : '',
			data.dirty ? E('div', { 'class': 'alert-message notice' },
				_('There are unsaved SegAP changes in this browser: apply them from the Networks, Wi-Fi or Fixed IPs page.')) : '',
			this.pendingBox,
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Service')), this.stateBox ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Software')), this.swBox ]),
			this.warnBox,
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Networks')), this.groupsTable ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Tailscale')), this.tsNodesBox, this.tsInfoBox ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Connected devices')), this.clientsTable ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Radios')), this.radiosTable ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('HaLow boards (USB)')), this.usbTable ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Devices via HaLow')), this.halowTable ])
		]);

		this.update(data.status, data.statusError);
		poll.add(L.bind(this.poll, this), 5);
		this.software();
		return node;
	},

	/*
	 * Software: SegAP's version and edition; "Check for updates" lists the published releases (GitHub), "Upgrade"
	 * starts one (segapd fetches the release's files, checks them against its SHA256SUMS and upgrades: the full
	 * edition safely on a router with little flash, the edition from storage with the old segapd kept until the new
	 * one starts). The progress is followed every 3 s; segapd is briefly gone while its package is replaced.
	 */
	software: function() {
		var self = this;
		if (this.status && segap.isLite(this.status)) /* lite has no upgrades from a release */
			return Promise.resolve(this.drawSoftware({ edition: 'lite', current: this.status.version || '' }, null));
		return segap.callUpgradeStatus().then(function(u) {
			if (u && u.error) throw new Error(u.error);
			self.drawSoftware(u, null);
			if (u && u.running) self.follow();
		}, function(err) {
			self.drawSoftware(null, segap.errText(err));
		});
	},

	drawSoftware: function(u, err, releases) {
		var self = this, ro = this.readonly, rows = [];
		u = u || {};
		var edition = { full: _('full'), launcher: _('full, from storage'), lite: _('lite') }[u.edition] || u.edition || '?';
		rows.push(segap.row(_('Version'), E('span', {}, [ E('strong', {}, u.current || '?'), ' ', _('(%s edition)').format(edition) ])));
		if (err) rows.push(segap.row('', E('span', { 'style': 'color:#c00' }, err)));
		var f = u.fetch, res = u.result;
		if (u.running) {
			var text = f && f.phase === 'fetching'
				? _('Fetching the release %s: %d of %d files').format(f.version, f.done || 0, L.toArray(f.files).length)
				: _('Installing… SegAP restarts; this page may lose contact with SegAP for a minute.');
			rows.push(segap.row(_('Upgrade'), E('span', { 'class': 'spinning' }, text)));
			if (L.toArray(u.log).length)
				rows.push(segap.row('', E('pre', { 'style': 'max-height:12em;overflow:auto;font-size:12px' }, L.toArray(u.log).slice(-8).join('\n'))));
		}
		else if (f && f.phase === 'failed' && (!res || !res.from)) {
			rows.push(segap.row(_('Last upgrade'), E('span', { 'style': 'color:#c00' }, _('to %s failed: %s').format(f.version, f.message || '?'))));
		}
		else if (res && res.to) {
			rows.push(segap.row(_('Last upgrade'), E('span', { 'style': res.ok ? '' : 'color:#c00' }, res.message || (res.ok ? _('done') : _('failed')))));
		}
		if (!ro && !u.running && u.edition !== 'lite') {
			rows.push(segap.row('', E('button', { 'class': 'cbi-button cbi-button-action', 'click': ui.createHandlerFn(this, 'checkUpdates') }, _('Check for updates'))));
		}
		if (u.edition === 'lite')
			rows.push(segap.row('', _('The lite edition is upgraded with the installer (sh install.sh) or opkg.')));
		if (releases) {
			var list = L.toArray(releases.releases);
			if (!list.length) rows.push(segap.row(_('Releases'), _('none published yet')));
			else {
				var t = E('table', { 'class': 'table' }, [ E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, _('Version')), E('th', { 'class': 'th' }, _('Published')), E('th', { 'class': 'th' }, '') ]) ]);
				list.slice(0, 8).forEach(function(r) {
					var newer = newerThan(r.version, u.current);
					t.appendChild(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td' }, [ E('strong', {}, r.version) ]
							.concat(r.prerelease ? [ ' ', segap.badge(_('pre-release'), '#c80') ] : [])
							.concat(r.version === u.current ? [ ' ', segap.badge(_('installed'), '#4a4') ] : [])),
						E('td', { 'class': 'td' }, r.published ? String(r.published).substring(0, 10) : '-'),
						E('td', { 'class': 'td' }, (!ro && newer) ? E('button', { 'class': 'cbi-button cbi-button-apply',
							'click': ui.createHandlerFn(self, 'askUpgrade', u.current, r.version) }, _('Upgrade to %s').format(r.version)) : '')
					]));
				});
				rows.push(t);
			}
		}
		dom.content(this.swBox, rows);
	},

	checkUpdates: function() {
		var self = this;
		return Promise.all([ segap.callUpgradeStatus(), segap.callUpgradeReleases() ]).then(function(r) {
			if (r[1] && r[1].error) return self.drawSoftware(r[0], r[1].error);
			self.drawSoftware(r[0], null, r[1]);
		}, function(err) {
			self.drawSoftware(null, segap.errText(err));
		});
	},

	askUpgrade: function(from, to) {
		var self = this;
		ui.showModal(_('Upgrade SegAP'), [
			E('p', {}, _('Upgrade SegAP from %s to %s?').format(from, to)),
			E('p', {}, _('The router fetches the release, checks every file against its SHA256SUMS, and replaces SegAP: it restarts, and a management connection drops for about a minute. If the new version doesn\'t install or start, the old one is put back. Your settings stay.')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', { 'class': 'cbi-button cbi-button-apply', 'click': ui.createHandlerFn(self, function() {
					return segap.callUpgradeRelease(to).then(function(r) {
						ui.hideModal();
						if (r && r.error) return ui.addNotification(null, E('p', {}, r.error), 'error');
						self.follow();
					}, function(err) {
						ui.hideModal();
						ui.addNotification(null, E('p', {}, segap.errText(err)), 'error');
					});
				}) }, _('Upgrade'))
			])
		]);
	},

	/* Follows a running upgrade every 3 s; segapd may be gone for a while (its package is being replaced). */
	follow: function() {
		var self = this;
		if (this.following) return;
		this.following = true;
		var misses = 0;
		var step = function() {
			segap.callUpgradeStatus().then(function(u) {
				if (u && u.error) throw new Error(u.error);
				misses = 0;
				self.drawSoftware(u, null);
				if (u && u.running) return window.setTimeout(step, 3000);
				self.following = false;
				if (u && u.result && u.result.ok)
					ui.addNotification(null, E('p', {}, _('SegAP was upgraded: reload this page to use its new pages.')), 'info');
			}).catch(function() {
				misses++;
				dom.content(self.swBox, segap.row(_('Upgrade'), E('span', { 'class': 'spinning' }, _('Waiting for SegAP to come back…'))));
				if (misses < 100) window.setTimeout(step, 3000);
				else self.following = false;
			});
		};
		step();
	},

	poll: function() {
		var self = this;
		return segap.callStatus().then(function(st) {
			if (segap.isStatus(st)) self.update(st, null);
			else self.update(null, (st && st.error) || _('no answer'));
		}, function(err) {
			self.update(null, segap.errText(err));
		});
	},

	update: function(st, err) {
		var self = this, ro = this.readonly;
		this.status = st;
		var cfg = this.data.config;

		if (!st) {
			dom.content(this.stateBox, E('div', { 'class': 'alert-message error' }, [
				E('strong', {}, _('Could not read SegAP\'s status')), E('p', {}, err || _('no answer'))
			]));
			dom.content(this.pendingBox, '');
			dom.content(this.warnBox, '');
			cbi_update_table(this.groupsTable, [], E('em', {}, _('No information available')));
			cbi_update_table(this.clientsTable, [], E('em', {}, _('No information available')));
			cbi_update_table(this.radiosTable, [], E('em', {}, _('No information available')));
			cbi_update_table(this.usbTable, [], E('em', {}, _('No information available')));
			cbi_update_table(this.halowTable, [], E('em', {}, _('No information available')));
			dom.content(this.tsNodesBox, '');
			dom.content(this.tsInfoBox, '');
			this.tsShown = null;
			return;
		}

		var state = segap.stateOf(st), running = state === 'running';
		var buttons = [];
		if (!ro) {
			buttons.push(running
				? E('button', { 'class': 'cbi-button cbi-button-negative', 'click': ui.createHandlerFn(this, 'confirmStop') }, _('Stop'))
				: E('button', { 'class': 'cbi-button cbi-button-positive', 'click': ui.createHandlerFn(this, 'doStart') }, _('Start')));
			if (running)
				buttons.push(' ', E('button', { 'class': 'cbi-button cbi-button-action', 'click': ui.createHandlerFn(this, 'doRestart') }, _('Restart')));
		}
		var stateBadge = running ? segap.badge(_('running'), '#4a4')
			: state === 'error' ? segap.badge(_('error'), '#c00') : segap.badge(_('stopped'), '#a44');
		dom.content(this.stateBox, [
			segap.row(_('State'), stateBadge,
				state === 'error' ? E('span', { 'style': 'color:#c00' }, st.error || _('unknown error'))
				: running ? null : _('SegAP\'s networks are down; the router\'s own networks are not affected.')),
			segap.isLite(st) ? segap.row(_('Edition'), E('strong', {}, _('SegAP lite')),
				_('The edition for routers with little flash: networks, HaLow boards and the management server, without a Tailscale node per network (exit node, sharing).')) : '',
			segap.row(_('segapd'), st.running ? _('running') : _('not running (it starts by itself when needed)')),
			segap.row(_('Applied settings'), st.applied ? E('code', { 'title': st.applied }, String(st.applied).substring(0, 12)) : '-',
				st.pendingApply ? _('waiting for confirmation') : null),
			buttons.length ? segap.row('', E('div', {}, buttons)) : ''
		]);

		dom.content(this.pendingBox, st.pendingApply ? segap.renderPending(st) : '');
		var warnings = L.toArray(st.warnings);
		dom.content(this.warnBox, warnings.length ? segap.problemList(_('Warnings'), warnings, 'warning') : '');

		var names = {};
		L.toArray(st.groups).forEach(function(g) { if (g && g.id) names[g.id] = g.name || g.id; });
		function groupLabel(id) {
			return names[id] || (cfg && segap.groupName(cfg, id)) || id || '-';
		}

		cbi_update_table(this.groupsTable, L.toArray(st.groups).map(function(g) {
			var uplink = g.uplink || 'auto';
			return [
				E('strong', {}, g.name || g.id),
				E('code', {}, g.bridge || '-'),
				E('code', {}, g.subnet || '-'),
				g.up ? segap.badge(_('up'), '#4a4') : segap.badge(_('down'), '#a44'),
				String(+g.clients || 0),
				E('span', {}, [ uplink === 'auto' ? _('auto') : uplink, ' ',
					g.uplinkUp === false ? segap.badge(_('down'), '#a44') : (g.uplinkUp ? segap.badge(_('up'), '#4a4') : '') ])
			];
		}), E('em', {}, running ? _('No networks') : _('SegAP is stopped')));

		var clients = L.toArray(st.clients).slice().sort(function(a, b) {
			return String(a.group).localeCompare(String(b.group)) || String(a.ip || '').localeCompare(String(b.ip || ''), undefined, { numeric: true });
		});
		cbi_update_table(this.clientsTable, clients.map(function(c) {
			return [
				E('code', {}, c.mac || '-'),
				groupLabel(c.group),
				c.ip || '-',
				c.hostname || '-',
				segap.bandLabel(c.band),
				(typeof(c.rssi) == 'number' && c.rssi < 0) ? _('%d dBm').format(c.rssi) : '-',
				segap.rateText(c.txRate) + ' / ' + segap.rateText(c.rxRate),
				segap.bytesText(c.txBytes) + ' / ' + segap.bytesText(c.rxBytes),
				segap.durationText(c.connectedSec)
			];
		}), E('em', {}, _('No devices connected')));

		cbi_update_table(this.radiosTable, L.toArray(st.radios).map(function(r) {
			return [
				E('code', {}, r.radio || '-'),
				segap.bandLabel(r.band),
				r.channel ? String(r.channel) : '-',
				r.up === false ? segap.badge(_('down'), '#a44') : (r.up ? segap.badge(_('up'), '#4a4') : '-'),
				r.sharedWithUplink
					? E('span', { 'title': _('A change to this radio\'s SegAP settings reloads it, and the router\'s Wi-Fi uplink with it.') }, segap.badge(_('shared'), '#c80'))
					: _('no')
			];
		}), E('em', {}, _('No radios in use')));

		this.updateTailscale(st);

		var usb = segap.isUsbStatus(st.usb) ? st.usb : { links: [], boards: [], devices: [] };
		var linkName = {};
		cbi_update_table(this.usbTable, usb.links.map(function(s) {
			var l = segap.readLink(s);
			linkName[s.id] = s.name || s.id;
			var line = segap.linkLine(l, s);
			return [
				E('div', {}, [ E('strong', {}, s.name || s.id), E('br'), E('small', {}, s.serial) ]),
				segap.modeLabel(s.mode),
				E('span', { 'style': line.problem ? 'color:#c00' : '' }, [ s.state === 'up' ? segap.badge(_('up'), '#4a4') : segap.badge(s.state, '#777'), ' ', line.text ]),
				(s.board && s.board.summary) ? segap.boardSummaryText(s.board.summary) : ((s.board && s.board.error) || '-')
			];
		}).concat(usb.boards.filter(function(b) { return !b.linkId; }).map(function(b) {
			return [ E('code', {}, b.serial), '-', segap.badge(b.networking ? _('detected') : _('networking off'), '#c80'),
				b.probe && b.probe.summary ? segap.boardSummaryText(b.probe.summary) : _('not set up (HaLow (USB) page)') ];
		})), E('em', {}, _('No HaLow boards')));
		cbi_update_table(this.halowTable, L.toArray(usb.devices).map(function(d) {
			return [
				E('code', {}, d.mac), d.ip || '-', d.host || '-',
				(d.unit || '-') + (d.iface ? ' (' + d.iface + ')' : ''),
				(typeof(d.rssi) == 'number') ? _('%d dBm').format(d.rssi) : '-',
				linkName[d.linkId] || d.linkId
			];
		}), E('em', {}, _('No devices via HaLow')));
	},

	/*
	 * Tailscale: each network's own node (login link and QR code, approval, exit node in use, shared subnet), the
	 * networks with access to the tailnet, then the binary, the storage, an install and the memory. The nodes are
	 * drawn again only when they changed (an open QR code or a typed auth key stays).
	 */
	updateTailscale: function(st) {
		var self = this, ro = this.readonly, lite = segap.isLite(st);
		var groups = L.toArray(st.groups).filter(function(g) { return g && ((!lite && L.isObject(g.ts)) || g.tailnet); });
		var key = JSON.stringify([ lite ].concat(groups.map(function(g) { return [ g.id, g.ts || null, !!g.tailnet ]; })));
		if (key !== this.tsShown) {
			this.tsShown = key;
			var nodes = groups.filter(function(g) { return !lite && L.isObject(g.ts); });
			var access = groups.filter(function(g) { return g.tailnet; }).map(function(g) { return g.name || g.id; });
			var parts = nodes.map(function(g) {
				return E('div', { 'class': 'cbi-section-node', 'style': 'margin-bottom:8px;padding:6px 10px' }, [
					E('div', { 'style': 'font-weight:bold;margin-bottom:4px' }, _('Network %s').format(g.name || g.id)),
					segap.tsNodeView(g.ts, { id: g.id, readonly: ro, refresh: function() { return self.poll(); } })
				]);
			});
			if (lite)
				parts.push(E('p', {}, E('em', {}, _('SegAP lite has no Tailscale node per network (exit node, sharing): that needs the full SegAP.'))));
			else if (!nodes.length)
				parts.push(E('p', {}, E('em', {}, _('No network has its own Tailscale node (it needs an exit node or sharing: Networks page).'))));
			if (access.length)
				parts.push(E('p', {}, _('Access to the tailnet through the router\'s own Tailscale: %s').format(access.join(', '))));
			dom.content(this.tsNodesBox, parts);
		}
		dom.content(this.tsInfoBox, !lite && L.isObject(st.tailscale)
			? segap.tsInfoView(st.tailscale, { readonly: ro, refresh: function() { return self.poll(); } }) : '');
	},

	confirmStop: function() {
		var self = this;
		ui.showModal(_('Stop SegAP?'), [
			E('p', {}, _('Its Wi-Fi networks go down and everything SegAP set up on the router is removed. The router\'s own networks are not affected. The settings are kept.')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Cancel')),
				' ',
				E('button', {
					'class': 'cbi-button cbi-button-negative',
					'click': ui.createHandlerFn(this, function() {
						return self.run(segap.callStop, _('Stopping SegAP failed')).then(ui.hideModal);
					})
				}, _('Stop SegAP'))
			])
		]);
	},

	doStart: function() {
		return this.run(segap.callStart, _('Starting SegAP failed'));
	},

	doRestart: function() {
		var self = this;
		return this.run(segap.callStop, _('Stopping SegAP failed')).then(function(ok) {
			return ok ? self.run(segap.callStart, _('Starting SegAP failed')) : false;
		});
	},

	/* Runs start / stop, shows its error if any, and refreshes. Resolves to true on success. */
	run: function(call, failTitle) {
		var self = this;
		return call().then(function(r) {
			if (!L.isObject(r) || r.error || r.ok === false) {
				ui.addNotification(failTitle, E('p', {}, (r && r.error) || _('no answer from segapd')), 'danger');
				return false;
			}
			return true;
		}, function(err) {
			ui.addNotification(failTitle, E('p', {}, segap.errText(err)), 'danger');
			return false;
		}).then(function(ok) {
			return self.poll().then(function() { return ok; });
		});
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
