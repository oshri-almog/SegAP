'use strict';
'require view';
'require poll';
'require ui';
'require dom';
'require segap.common as segap';

/*
 * Every device SegAP knows of: the ones on its Wi-Fi networks and the ones in the HaLow networks of the boards on
 * USB ("via HaLow"), in one table with a search box, a network filter and sortable columns. Below it, the map as a
 * tree: the router, its networks and their devices, then each HaLow board with the units it sees (by parent) and
 * the devices attached to each unit. Refreshed every 5 seconds; a Wi-Fi device can be given a fixed IP or blocked
 * from here (the change waits on the Fixed IPs or Wi-Fi page for "Save & Apply").
 */

var COLS = [
	{ key: 'name', title: _('Name') },
	{ key: 'mac', title: _('MAC') },
	{ key: 'ip', title: _('IP address') },
	{ key: 'where', title: _('Network') },
	{ key: 'attach', title: _('Attached to') },
	{ key: 'rssi', title: _('Signal') },
	{ key: 'rate', title: _('Rate down / up') },
	{ key: 'bytes', title: _('Data down / up') },
	{ key: 'time', title: _('Connected / seen') }
];

function ipKey(ip) {
	var p = String(ip || '').split('.');
	if (p.length != 4) return '~' + String(ip || '');
	return p.map(function(x) { return ('00' + x).slice(-3); }).join('.');
}

function signal(v) {
	return (typeof(v) == 'number' && v < 0) ? _('%d dBm').format(v) : '-';
}

/* The rows: Wi-Fi devices first (kind "wifi"), then the HaLow networks' devices (kind "halow"). */
function rowsOf(st, config) {
	var rows = [];
	L.toArray(st && st.clients).forEach(function(c) {
		rows.push({
			kind: 'wifi', mac: c.mac || '', ip: c.ip || '', name: c.hostname || '',
			group: c.group || '', where: segap.groupName(config, c.group) || c.group || '-',
			attach: _('Wi-Fi %s').format(segap.bandLabel(c.band)), rssi: c.rssi,
			rate: [ c.txRate, c.rxRate ], bytes: [ c.txBytes, c.rxBytes ],
			sortRate: (+c.txRate || 0) + (+c.rxRate || 0), sortBytes: (+c.txBytes || 0) + (+c.rxBytes || 0),
			time: segap.durationText(c.connectedSec), sortTime: +c.connectedSec || 0
		});
	});
	var usb = (st && segap.isUsbStatus(st.usb)) ? st.usb : { links: [], devices: [] };
	var linkName = {};
	L.toArray(usb.links).forEach(function(l) { linkName[l.id] = l.name || l.id; });
	L.toArray(usb.devices).forEach(function(d) {
		if (d.router) return; /* another unit's uplink: shown in the map, not as a device */
		var seen = (typeof(d.lastSeenS) == 'number') ? d.lastSeenS : null;
		rows.push({
			kind: 'halow', mac: d.mac || '', ip: d.ip || '', name: d.host || '',
			group: 'halow:' + (d.linkId || ''), where: _('Via HaLow: %s').format(linkName[d.linkId] || d.linkId || '?'),
			attach: (d.unit || '?') + (d.iface ? ' (' + d.iface + ')' : ''), rssi: d.rssi,
			rate: null, bytes: null, sortRate: -1, sortBytes: -1,
			time: d.active === false ? _('%s ago').format(segap.durationText(seen || 0)) : (seen != null ? _('active') : '-'),
			sortTime: d.active === false ? -(seen || 0) : 0, active: d.active !== false
		});
	});
	return rows;
}

function sortValue(r, key) {
	switch (key) {
	case 'ip': return ipKey(r.ip);
	case 'rssi': return typeof(r.rssi) == 'number' ? r.rssi : -999;
	case 'rate': return r.sortRate;
	case 'bytes': return r.sortBytes;
	case 'time': return r.sortTime;
	default: return String(r[key] || '').toLowerCase();
	}
}

return view.extend({
	load: function() {
		return segap.load({ status: true });
	},

	render: function(data) {
		this.data = data;
		this.readonly = !L.hasViewPermission();
		this.sortKey = 'where';
		this.sortDesc = false;
		segap.showFlash();

		var self = this;
		this.search = E('input', { 'type': 'search', 'class': 'cbi-input-text', 'placeholder': _('Search name, MAC or IP'),
			'style': 'min-width:16em', 'input': function() { self.redraw(); } });
		this.filter = E('select', { 'class': 'cbi-input-select', 'change': function() { self.redraw(); } });
		this.countBox = E('span', { 'style': 'margin-left:1em' });
		this.tableBox = E('div', {});
		this.treeBox = E('div', { 'class': 'segap-tree' });

		var node = E('div', {}, [
			E('style', {}, [
				'.segap-tree ul{list-style:none;margin:0 0 0 1.2em;padding:0;border-left:1px dotted #999}',
				'.segap-tree>ul{margin-left:0;border-left:none}',
				'.segap-tree li{margin:.25em 0;padding-left:.6em;position:relative}',
				'.segap-tree li:before{content:"";position:absolute;left:-1px;top:.75em;width:.5em;border-top:1px dotted #999}',
				'.segap-tree>ul>li:before{display:none}',
				'.segap-tree small{color:#777}',
				'th.segap-sort{cursor:pointer;user-select:none}'
			].join('\n')),
			E('h2', {}, _('SegAP: Devices')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Every device on SegAP\'s networks, and in the HaLow networks of the boards on USB. Click a column title to sort. This page refreshes every 5 seconds.')),
			data.error ? segap.renderNotices({ error: data.error }) : '',
			E('div', { 'class': 'cbi-section' }, [
				E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:.5em;align-items:center;margin-bottom:.5em' },
					[ this.search, this.filter, this.countBox ]),
				this.tableBox
			]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Map')), this.treeBox ])
		]);

		this.update(data.status, data.statusError);
		poll.add(L.bind(this.poll, this), 5);
		return node;
	},

	poll: function() {
		var self = this;
		return segap.callStatus().then(function(st) {
			self.update(st, null);
		}, function(err) {
			self.update(null, err && err.message ? err.message : String(err));
		});
	},

	update: function(st, error) {
		this.status = st;
		this.statusError = error;
		this.rows = rowsOf(st, this.data.config);
		this.fillFilter(st);
		this.redraw();
		this.drawTree(st);
	},

	/* The network filter: all, each SegAP network, each HaLow link (kept across refreshes). */
	fillFilter: function(st) {
		var cur = this.filter.value || '', opts = [ [ '', _('All networks') ] ], c = this.data.config;
		L.toArray(c && c.groups).forEach(function(g) { opts.push([ g.id, g.name || g.id ]); });
		var usb = (st && segap.isUsbStatus(st.usb)) ? st.usb : { links: [] };
		L.toArray(usb.links).forEach(function(l) { opts.push([ 'halow:' + l.id, _('Via HaLow: %s').format(l.name || l.id) ]); });
		var sig = JSON.stringify(opts);
		if (sig === this.filterSig) return;
		this.filterSig = sig;
		dom.content(this.filter, opts.map(function(o) {
			return E('option', { 'value': o[0], 'selected': o[0] === cur ? '' : null }, o[1]);
		}));
	},

	redraw: function() {
		var self = this, q = (this.search.value || '').trim().toLowerCase(), f = this.filter.value || '';
		var rows = (this.rows || []).filter(function(r) {
			if (f && r.group !== f) return false;
			if (!q) return true;
			return [ r.name, r.mac, r.ip, r.where, r.attach ].some(function(x) { return String(x || '').toLowerCase().indexOf(q) > -1; });
		});
		var key = this.sortKey, desc = this.sortDesc;
		rows.sort(function(a, b) {
			var x = sortValue(a, key), y = sortValue(b, key), d = 0;
			if (typeof(x) == 'number' && typeof(y) == 'number') d = x - y;
			else d = String(x).localeCompare(String(y), undefined, { numeric: true });
			if (d === 0) d = ipKey(a.ip).localeCompare(ipKey(b.ip));
			return desc ? -d : d;
		});

		var head = E('tr', { 'class': 'tr table-titles' }, COLS.map(function(col) {
			var arrow = col.key === key ? (desc ? ' ▼' : ' ▲') : '';
			return E('th', { 'class': 'th segap-sort', 'click': function() {
				if (self.sortKey === col.key) self.sortDesc = !self.sortDesc;
				else { self.sortKey = col.key; self.sortDesc = (col.key === 'rssi' || col.key === 'rate' || col.key === 'bytes' || col.key === 'time'); }
				self.redraw();
			} }, col.title + arrow);
		}).concat(this.readonly ? [] : [ E('th', { 'class': 'th cbi-section-actions' }, '') ]));

		var table = E('table', { 'class': 'table' }, [ head ].concat(rows.map(function(r) {
			var cells = [
				r.name ? E('strong', {}, r.name) : E('em', {}, _('unknown')),
				E('code', {}, r.mac || '-'),
				r.ip || '-',
				r.where,
				r.attach,
				signal(r.rssi),
				r.rate ? segap.rateText(r.rate[0]) + ' / ' + segap.rateText(r.rate[1]) : '-',
				r.bytes ? segap.bytesText(r.bytes[0]) + ' / ' + segap.bytesText(r.bytes[1]) : '-',
				r.kind === 'halow' && !r.active ? E('span', { 'style': 'color:#777' }, r.time) : r.time
			].map(function(x) { return E('td', { 'class': 'td' }, x); });
			if (!self.readonly)
				cells.push(E('td', { 'class': 'td cbi-section-actions' }, r.kind === 'wifi' && r.mac ? [
					E('button', { 'class': 'btn cbi-button', 'title': _('Give this device a fixed IP address on its network'),
						'click': function() { self.toFixedIp(r); } }, _('Fixed IP')), ' ',
					E('button', { 'class': 'btn cbi-button cbi-button-negative', 'title': _('Block this device on every password'),
						'click': function() { self.block(r); } }, _('Block'))
				] : ''));
			return E('tr', { 'class': 'tr' }, cells);
		})));
		if (!rows.length)
			table.appendChild(E('tr', { 'class': 'tr placeholder' }, E('td', { 'class': 'td', 'colspan': COLS.length + 1 },
				E('em', {}, this.statusError ? _('Could not read SegAP\'s status: %s').format(this.statusError)
					: (this.status && this.status.running === false ? _('SegAP is stopped') : _('No devices'))))));
		dom.content(this.tableBox, table);
		var wifi = (this.rows || []).filter(function(r) { return r.kind === 'wifi'; }).length;
		this.countBox.textContent = _('%d on Wi-Fi, %d via HaLow').format(wifi, (this.rows || []).length - wifi);
	},

	/* The config the other pages edit: segap.load gave the unsaved draft if there is one, else the router's. */
	editable: function() {
		if (!this.data.config) throw new Error(_('The SegAP settings could not be read'));
		return segap.readConfig(segap.clone(this.data.config));
	},

	toFixedIp: function(r) {
		var c = this.editable(), mac = segap.normalizeMac(r.mac);
		if (!mac) return;
		if (!c.staticLeases.some(function(l) { return segap.normalizeMac(l.mac) === mac; })) {
			c.staticLeases.push({ mac: mac, groupId: r.group, ip: r.ip || '', label: r.name || '' });
			segap.saveDraft(c);
		}
		location.href = L.url('admin/services/segap/fixedips');
	},

	block: function(r) {
		var c = this.editable(), mac = segap.normalizeMac(r.mac);
		if (!mac) return;
		if (c.blockedMacs.indexOf(mac) < 0) {
			c.blockedMacs.push(mac);
			segap.saveDraft(c);
		}
		location.href = L.url('admin/services/segap/wifi');
	},

	/* The map as a tree (drawn again only when it changed, so an open browser selection stays). */
	drawTree: function(st) {
		var c = this.data.config, rows = this.rows || [];
		var root = E('ul', {}), top = E('li', {}, [ E('strong', {}, _('This router')) ]), sub = E('ul', {});
		top.appendChild(sub);
		root.appendChild(top);

		L.toArray(st && st.groups).forEach(function(g) {
			var ts = g.ts && g.ts.state ? [ ' ', segap.badge('Tailscale ' + (g.ts.hostname || '') + ': ' + g.ts.state, g.ts.state === 'Running' ? '#4a4' : '#777') ] : [];
			var li = E('li', {}, [ E('strong', {}, g.name || g.id), ' ', E('small', {}, (g.subnet || '') + (g.bridge ? ' · ' + g.bridge : '')),
				' ', g.up ? segap.badge(_('up'), '#4a4') : segap.badge(_('down'), '#a44') ].concat(ts));
			var devs = rows.filter(function(r) { return r.kind === 'wifi' && r.group === g.id; });
			if (devs.length)
				li.appendChild(E('ul', {}, devs.map(function(r) {
					return E('li', {}, [ r.name || _('unknown'), ' ', E('small', {}, [ r.ip || r.mac, ' · ', r.attach, r.rssi != null ? ' · ' + signal(r.rssi) : '' ]) ]);
				})));
			sub.appendChild(li);
		});

		var usb = (st && segap.isUsbStatus(st.usb)) ? st.usb : { links: [], boards: [], devices: [] };
		L.toArray(usb.links).forEach(function(l) {
			var units = L.toArray(l.board && l.board.units);
			var li = E('li', {}, [ E('strong', {}, l.name || l.id), ' ', E('small', {}, [ _('HaLow board'), ' ', l.serial || '', l.fw ? ' · ' + l.fw : '',
				' · ', segap.modeLabel(l.mode) ]), ' ', l.state === 'up' ? segap.badge(_('up'), '#4a4') : segap.badge(l.state || '?', '#777') ]);
			var devsOf = function(unit) {
				return L.toArray(usb.devices).filter(function(d) { return d.linkId === l.id && !d.router && d.unit === unit; });
			};
			/* The HaLow topology: a unit under its parent (an AP above its stations); the roots are the units whose
			 * parent isn't in the list. "This board" is marked wherever it sits. */
			var byParent = {}, names = {};
			units.forEach(function(u) { names[u.name] = true; });
			units.forEach(function(u) {
				var p = (u.parent && names[u.parent] && u.parent !== u.name) ? u.parent : '';
				(byParent[p] = byParent[p] || []).push(u);
			});
			var drawn = {};
			var unitLi = function(u) {
				drawn[u.name] = true;
				var info = [ u.ip || '', u.fw ? ' · ' + u.fw : '', typeof(u.upRssi) == 'number' ? ' · ' + signal(u.upRssi) : '',
					typeof(u.upRttMs) == 'number' ? ' · ' + _('%d ms').format(u.upRttMs) : '' ].join('');
				var item = E('li', {}, [ E('strong', {}, u.name || '?'), u.self ? ' ' + _('(this board)') : '', ' ', E('small', {}, info) ]);
				var kids = E('ul', {});
				L.toArray(byParent[u.name]).forEach(function(k) { if (!drawn[k.name]) kids.appendChild(unitLi(k)); });
				devsOf(u.name).forEach(function(d) {
					kids.appendChild(E('li', {}, [ d.host || _('unknown'), ' ', E('small', {}, [ d.ip || d.mac, d.iface ? ' · ' + d.iface : '',
						typeof(d.rssi) == 'number' ? ' · ' + signal(d.rssi) : '', d.active === false ? ' · ' + _('inactive') : '' ]) ]));
				});
				if (kids.childNodes.length) item.appendChild(kids);
				return item;
			};
			var list = E('ul', {});
			L.toArray(byParent['']).forEach(function(u) { list.appendChild(unitLi(u)); });
			units.forEach(function(u) { if (!drawn[u.name]) list.appendChild(unitLi(u)); }); /* parent not seen */
			if (!units.length)
				list.appendChild(E('li', {}, E('em', {}, l.board && l.board.error ? l.board.error : _('No HaLow units seen yet'))));
			li.appendChild(list);
			sub.appendChild(li);
		});
		L.toArray(usb.boards).filter(function(b) { return !b.linkId; }).forEach(function(b) {
			sub.appendChild(E('li', {}, [ E('strong', {}, b.serial), ' ', E('small', {}, _('HaLow board, not set up (HaLow (USB) page)')) ]));
		});

		var sig = root.outerHTML;
		if (sig === this.treeSig) return;
		this.treeSig = sig;
		dom.content(this.treeBox, root);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
