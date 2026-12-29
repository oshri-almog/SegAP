'use strict';
'require view';
'require ui';
'require dom';
'require segap.common as segap';

/*
 * The Wi-Fi SegAP serves: one name (SSID) for every network, on 2.4 GHz, 5 GHz or both, plus the radio settings
 * and blocked devices (the app's hotspot profile settings and its block list).
 */

var BANDS = { '2g': [ '2g' ], '5g': [ '5g' ], both: [ '2g', '5g' ] };

function bandsKey(bands) {
	return bands.length == 2 ? 'both' : (bands[0] || '2g');
}

function checkbox(on, disabled) {
	return new ui.Checkbox(on ? '1' : '0', { value_enabled: '1', value_disabled: '0', disabled: disabled || null });
}

return view.extend({
	load: function() {
		return segap.load({ status: true });
	},

	render: function(data) {
		this.data = data;
		this.readonly = !L.hasViewPermission();
		this.root = E('div', {});
		segap.showFlash();
		this.renderAll(data.config);
		return this.root;
	},

	renderAll: function(config) {
		var self = this, data = this.data, ro = this.readonly;
		this.config = config;
		var nodes = [
			E('h2', {}, _('SegAP: Wi-Fi')),
			E('div', { 'class': 'cbi-map-descr' },
				_('One Wi-Fi name for every SegAP network: each network has its own password (Networks page). These settings apply to the radios SegAP uses.')),
			segap.renderNotices(data, { dirty: false })
		];
		if (!config) {
			dom.content(this.root, nodes);
			return;
		}
		var c = config, w = {};
		this.w = w;

		w.ssid = new ui.Textfield(c.ssid, {
			optional: false, disabled: ro,
			validate: function(x) { return segap.validateSsid(x) || true; }
		});
		w.hidden = checkbox(c.hidden, ro);
		w.bands = new ui.Select(bandsKey(c.bands), { '2g': _('2.4 GHz'), '5g': _('5 GHz'), both: _('Both (2.4 and 5 GHz)') }, {
			widget: 'radio', name: 'segap-bands', orientation: 'horizontal', optional: false, disabled: ro, sort: [ '2g', '5g', 'both' ]
		});

		var ch24 = { '0': _('Auto') };
		segap.CHANNELS_24.forEach(function(n) { ch24[n] = String(n); });
		w.channel = new ui.Select(String(c.channel), ch24, { widget: 'select', optional: false, disabled: ro });
		w.width24 = new ui.Select(c.keepWidth24 === true ? 'radio' : (c.bandwidth40 ? '40' : '20'),
			{ radio: _("Radio's current width"), '20': _('20 MHz'), '40': _('40 MHz') },
			{ widget: 'select', optional: false, disabled: ro, sort: [ 'radio', '20', '40' ] });

		var ch5 = { '0': _('Auto') };
		segap.CHANNELS_5.forEach(function(n) { ch5[n] = String(n); });
		if (c.channel5 !== 0 && segap.CHANNELS_5.indexOf(c.channel5) < 0)
			ch5[c.channel5] = String(c.channel5) + ' ' + _('(not supported)');
		w.channel5 = new ui.Select(String(c.channel5), ch5, { widget: 'select', optional: false, disabled: ro });
		var widths5 = { '': _("Radio's current width") };
		segap.WIDTHS_5.forEach(function(n) { widths5[n] = _('%d MHz').format(n); });
		w.width5 = new ui.Select(c.width5 != null ? String(c.width5) : '', widths5, {
			widget: 'select', optional: true, disabled: ro, sort: [ '', '20', '40', '80' ]
		});

		var tx = { '0': _('Maximum') };
		segap.TX_POWERS.forEach(function(n) { tx[n] = _('%d dBm').format(n); });
		if (c.txPower !== 0 && segap.TX_POWERS.indexOf(c.txPower) < 0)
			tx[c.txPower] = _('%d dBm').format(c.txPower) + ' ' + _('(not one of the choices)');
		w.txPower = new ui.Select(String(c.txPower), tx, {
			widget: 'select', optional: false, disabled: ro, sort: [ '0' ].concat(segap.TX_POWERS.map(String))
		});
		w.maxClients = new ui.Textfield(String(c.maxClients), {
			optional: false, disabled: ro,
			validate: function(x) {
				var n = segap.toInt(x);
				return (typeof(n) == 'number' && n >= 1 && n <= segap.MAX_CLIENTS) ? true : _('Max devices must be 1-%d').format(segap.MAX_CLIENTS);
			}
		});
		w.strict = checkbox(c.strictIsolation, ro);
		var clients = this.clientChoices(c);
		w.blocked = new ui.DynamicList(c.blockedMacs.slice(), Object.keys(clients).length ? clients : null, {
			datatype: 'macaddr', disabled: ro, placeholder: 'aa:bb:cc:dd:ee:ff'
		});

		var radioBox = E('div', {});
		var sec24 = E('div', {}, [
			E('h4', {}, _('2.4 GHz')),
			segap.row(_('Channel'), w.channel.render(), _('Auto: the router picks a free channel when the radio starts. 1, 6 and 11 don\'t overlap each other.')),
			segap.row(_('Channel width'), w.width24.render(),
				_('40 MHz: up to twice as fast, but only where no neighbouring network overlaps it; otherwise the radio uses 20 MHz.'))
		]);
		var sec5 = E('div', {}, [
			E('h4', {}, _('5 GHz')),
			segap.row(_('Channel'), w.channel5.render(), _('Only channels without radar detection (DFS) are offered.')),
			segap.row(_('Channel width'), w.width5.render())
		]);

		nodes.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Wi-Fi name')),
			segap.row(_('Wi-Fi name (SSID)'), w.ssid.render(), _('Shared by all networks; at most 32 bytes.')),
			segap.row(_('Hidden network'), w.hidden.render(), _("Don't broadcast the name; devices must type it in.")),
			segap.row(_('Bands'), w.bands.render(), _('The same name and passwords on each band chosen.')),
			radioBox,
			sec24,
			sec5,
			E('h4', {}, _('Both bands')),
			segap.row(_('Transmit power'), w.txPower.render(), _('Lower: shorter range and less interference. It limits the whole radio.')),
			segap.row(_('Max devices'), w.maxClients.render(), _('Per band, 1-%d.').format(segap.MAX_CLIENTS)),
			segap.row(_('Strict isolation'), w.strict.render(),
				_('On (recommended): all traffic between devices passes through the router\'s firewall, so networks stay separated. Off: all devices on all passwords can reach each other directly over Wi-Fi (needed for casting / discovery).'))
		]));

		nodes.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Blocked devices')),
			E('div', { 'class': 'cbi-section-descr' }, _('These devices can\'t join the Wi-Fi with any password. Phones use a random MAC per Wi-Fi name: block the one they use here (pick it from the connected devices).')),
			segap.row(_('Device MACs'), w.blocked.render())
		]));

		var warnBox = E('div', {});
		nodes.splice(3, 0, warnBox);
		nodes.push(segap.renderActions(this, function() { return self.collect(); }, function() {
			self.data.dirty = false;
			self.renderAll(segap.readConfig(segap.clone(segap.pristine)));
		}));
		dom.content(this.root, nodes);

		var refresh = function() {
			var next = self.collect();
			var bands = next.bands;
			sec24.style.display = bands.indexOf('2g') > -1 ? '' : 'none';
			sec5.style.display = bands.indexOf('5g') > -1 ? '' : 'none';
			dom.content(radioBox, self.radioNotes(bands));
			self.data.dirty = segap.isDirty(next);
			segap.saveDraft(next);
			var problems = segap.validateConfig(next).filter(function(p) {
				/* the networks' own problems are shown on their page */
				return !next.groups.some(function(g) { return p.indexOf(g.name + ':') === 0; });
			});
			dom.content(warnBox, [
				self.data.dirty ? E('div', { 'class': 'alert-message notice' }, _('Unsaved changes: use "Save & Apply" below.')) : '',
				segap.problemList(_('To fix before applying'), problems, 'warning')
			]);
		};
		this.root.addEventListener('widget-change', refresh);
		this.root.addEventListener('widget-update', refresh);
		refresh();
	},

	/* The config with this page's values. */
	collect: function() {
		var w = this.w, c = segap.clone(this.config);
		c.ssid = w.ssid.getValue();
		c.hidden = w.hidden.getValue() === '1';
		c.bands = BANDS[w.bands.getValue()] || [ '2g' ];
		c.channel = segap.toInt(w.channel.getValue());
		c.bandwidth40 = w.width24.getValue() === '40';
		if (w.width24.getValue() === 'radio') c.keepWidth24 = true;
		else delete c.keepWidth24;
		c.channel5 = segap.toInt(w.channel5.getValue());
		var w5 = w.width5.getValue();
		if (w5 === '' || w5 == null) delete c.width5;
		else c.width5 = segap.toInt(w5);
		c.txPower = segap.toInt(w.txPower.getValue());
		c.maxClients = segap.toInt(w.maxClients.getValue());
		c.strictIsolation = w.strict.getValue() === '1';
		var seen = {};
		c.blockedMacs = L.toArray(w.blocked.getValue()).map(function(m) {
			return segap.normalizeMac(m) || m.trim();
		}).filter(function(m) {
			if (m === '' || seen[m]) return false;
			seen[m] = true;
			return true;
		});
		return c;
	},

	/* Connected devices offered in the blocked-devices list. */
	clientChoices: function(c) {
		var choices = {}, st = this.data.status;
		((st && st.clients) || []).forEach(function(cl) {
			var mac = segap.normalizeMac(cl.mac || '');
			if (!mac) return;
			choices[mac] = '%s (%s)'.format(mac, cl.hostname || cl.ip || segap.groupName(c, cl.group) || '?');
		});
		return choices;
	},

	/* What segapd reports about the radios of the chosen bands: shared with the router's Wi-Fi uplink, channel. */
	radioNotes: function(bands) {
		var st = this.data.status, notes = [];
		if (!st) {
			if (this.data.statusError)
				notes.push(E('div', { 'class': 'alert-message warning' }, _('Could not read SegAP\'s status: %s').format(this.data.statusError)));
			return notes;
		}
		(st.radios || []).forEach(function(r) {
			if (!r || bands.indexOf(r.band) < 0) return;
			if (r.sharedWithUplink)
				notes.push(E('div', { 'class': 'alert-message warning' }, [
					E('strong', {}, _('%s (%s) also carries the router\'s Wi-Fi uplink.').format(r.radio, segap.bandLabel(r.band))),
					' ',
					_('Applying a change to it reloads that radio, so the router\'s internet over Wi-Fi drops for a few seconds (and this page may lose contact if you reach the router through it). The radio stays on the uplink\'s channel: SegAP\'s channel, width and power settings are not used there.')
				]));
		});
		(st.warnings || []).forEach(function(wn) {
			notes.push(E('div', { 'class': 'alert-message warning' }, segap.problemText(wn)));
		});
		if (!(st.radios || []).some(function(r) { return r && bands.indexOf(r.band) > -1; }) && (st.radios || []).length)
			notes.push(E('div', { 'class': 'alert-message warning' }, _('segapd reports no radio for the chosen band.')));
		return notes;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
