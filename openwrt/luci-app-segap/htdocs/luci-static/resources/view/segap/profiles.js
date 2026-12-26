'use strict';
'require view';
'require ui';
'require dom';
'require segap.common as segap';

/*
 * Profiles, as in the app: a profile is a saved set of Wi-Fi settings (name, bands, channels, power, hidden, max
 * devices, isolation). The one in use always holds the current settings. "Use" makes a profile's settings the
 * current ones and applies them at once (with the usual automatic rollback); a new profile starts as a copy of the
 * current settings. The networks, fixed IPs and HaLow links are shared by every profile.
 */

var SETTING_KEYS = [ 'ssid', 'channel', 'hidden', 'maxClients', 'bssid', 'iface', 'wifiMode', 'strictIsolation', 'band5',
	'channel5', 'txPower', 'bandwidth40', 'macMode', 'engineMode', 'bands', 'width5', 'keepWidth24' ];
var NAME_MAX = 32;

function profilesOf(c) {
	return Array.isArray(c.profiles) ? c.profiles.filter(L.isObject) : [];
}

/* The profile list made consistent the way the app does on every save (syncedProfiles). */
function synced(c) {
	var out = segap.clone(c), list = profilesOf(out);
	if (!list.length) {
		out.profiles = [ asProfile(out, 'p1', _('Default')) ];
		out.activeProfile = 'p1';
		return out;
	}
	var active = list.filter(function(p) { return p.id === out.activeProfile; })[0] || list[0];
	out.profiles = list.map(function(p) { return p.id === active.id ? asProfile(out, p.id, p.name, p) : p; });
	out.activeProfile = active.id;
	return out;
}

function asProfile(c, id, name, base) {
	var p = base ? segap.clone(base) : {};
	SETTING_KEYS.forEach(function(k) {
		if (c[k] !== undefined) p[k] = segap.clone(c[k]);
		else delete p[k];
	});
	p.id = id;
	p.name = name;
	return p;
}

/* The config with profile p's settings in effect (withSettingsOf); a key the profile lacks takes its default. */
function withSettingsOf(c, p) {
	var out = segap.clone(c);
	SETTING_KEYS.forEach(function(k) {
		if (p[k] !== undefined) out[k] = segap.clone(p[k]);
		else if (k !== 'bssid') delete out[k];
	});
	out.activeProfile = p.id;
	return segap.readConfig(out);
}

function nextId(c) {
	var ids = {}, i = 1;
	profilesOf(c).forEach(function(p) { ids[p.id] = true; });
	while (ids['p' + i]) i++;
	return 'p' + i;
}

function nameProblem(c, name, exceptId) {
	name = (name || '').trim();
	if (!name) return _('Give the profile a name');
	if (name.length > NAME_MAX) return _('At most %d characters').format(NAME_MAX);
	if (profilesOf(c).some(function(p) { return p.id !== exceptId && String(p.name || '').toLowerCase() === name.toLowerCase(); }))
		return _('Another profile has that name');
	return null;
}

function bandsText(p) {
	var b = Array.isArray(p.bands) ? p.bands : (p.band5 ? [ '5g' ] : [ '2g' ]);
	return b.map(segap.bandLabel).join(' + ');
}

function channelsText(p) {
	var b = Array.isArray(p.bands) ? p.bands : (p.band5 ? [ '5g' ] : [ '2g' ]), out = [];
	if (b.indexOf('2g') > -1) out.push(p.channel === 0 ? _('auto') : String(p.channel || 6));
	if (b.indexOf('5g') > -1) out.push(p.channel5 ? String(p.channel5) : _('auto'));
	return out.join(' / ');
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
		this.draw();
		return this.root;
	},

	draw: function() {
		var self = this, data = this.data, ro = this.readonly;
		var nodes = [
			E('h2', {}, _('SegAP: Profiles')),
			E('div', { 'class': 'cbi-map-descr' },
				_('A profile is a saved set of Wi-Fi settings: the Wi-Fi name, bands, channels, power, hidden, max devices and isolation. The profile in use always holds the current settings. Networks, fixed IPs and HaLow links are shared by all profiles.')),
			segap.renderNotices(data, { dirty: data.dirty })
		];
		if (!data.config) {
			dom.content(this.root, nodes);
			return;
		}
		var c = synced(data.config);
		this.config = c;

		var table = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, _('Profile')), E('th', { 'class': 'th' }, _('Wi-Fi name')),
				E('th', { 'class': 'th' }, _('Bands')), E('th', { 'class': 'th' }, _('Channel')),
				E('th', { 'class': 'th' }, _('Hidden')), E('th', { 'class': 'th cbi-section-actions' }, '')
			])
		]);
		profilesOf(c).forEach(function(p) {
			var inUse = p.id === c.activeProfile;
			table.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, inUse ? [ E('strong', {}, p.name || p.id), ' ', segap.badge(_('in use'), '#4a4') ]
					: [ E('strong', {}, p.name || p.id) ]),
				E('td', { 'class': 'td' }, p.ssid ? E('code', {}, p.ssid) : '-'),
				E('td', { 'class': 'td' }, bandsText(p)),
				E('td', { 'class': 'td' }, channelsText(p)),
				E('td', { 'class': 'td' }, p.hidden ? _('yes') : _('no')),
				E('td', { 'class': 'td cbi-section-actions' }, ro ? '' : [
					E('button', { 'class': 'btn cbi-button cbi-button-apply', 'style': inUse ? 'display:none' : null,
						'click': ui.createHandlerFn(self, 'useProfile', p.id) }, _('Use')), ' ',
					E('button', { 'class': 'btn cbi-button', 'click': ui.createHandlerFn(self, 'renameProfile', p.id) }, _('Rename')), ' ',
					E('button', { 'class': 'btn cbi-button cbi-button-negative', 'style': inUse ? 'display:none' : null,
						'click': ui.createHandlerFn(self, 'deleteProfile', p.id) }, _('Delete'))
				])
			]));
		});
		nodes.push(E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Profiles')), table ]));

		if (!ro) {
			var nameField = new ui.Textfield('', {
				optional: false, placeholder: _('e.g. Car, Home, Office'),
				validate: function(x) { return x === '' ? true : (nameProblem(c, x) || true); }
			});
			nodes.push(E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('New profile')),
				segap.row(_('Name'), nameField.render(), _('The new profile starts as a copy of the current Wi-Fi settings. Use it, then change its settings on the Wi-Fi page.')),
				E('div', { 'class': 'cbi-page-actions' }, [
					E('button', { 'class': 'cbi-button cbi-button-add',
						'click': ui.createHandlerFn(self, function() { return self.addProfile(nameField.getValue()); }) },
						_('Save current settings as a new profile'))
				])
			]));
		}
		dom.content(this.root, nodes);
	},

	apply: function(next) {
		return segap.saveApply(next);
	},

	useProfile: function(id) {
		var c = this.config, p = profilesOf(c).filter(function(x) { return x.id === id; })[0];
		if (!p) return;
		return this.apply(withSettingsOf(c, p));
	},

	addProfile: function(name) {
		var c = segap.clone(this.config), problem = nameProblem(c, name);
		if (problem) {
			ui.addNotification(null, E('p', {}, problem), 'warning');
			return;
		}
		c.profiles.push(asProfile(c, nextId(c), name.trim()));
		return this.apply(c);
	},

	renameProfile: function(id) {
		var self = this, c = segap.clone(this.config), p = profilesOf(c).filter(function(x) { return x.id === id; })[0];
		if (!p) return;
		var field = new ui.Textfield(p.name || '', {
			optional: false, validate: function(x) { return nameProblem(c, x, id) || true; }
		});
		ui.showModal(_('Rename profile'), [
			segap.row(_('Name'), field.render()),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', { 'class': 'cbi-button cbi-button-apply', 'click': function() {
					var name = field.getValue(), problem = nameProblem(c, name, id);
					if (problem) return;
					p.name = name.trim();
					ui.hideModal();
					self.apply(c);
				} }, _('Rename'))
			])
		]);
	},

	deleteProfile: function(id) {
		var self = this, c = segap.clone(this.config), p = profilesOf(c).filter(function(x) { return x.id === id; })[0];
		if (!p || id === c.activeProfile) return;
		ui.showModal(_('Delete profile'), [
			E('p', {}, _('Delete the profile "%s"? Its Wi-Fi settings are lost; the networks are not affected.').format(p.name || p.id)),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', { 'class': 'cbi-button cbi-button-negative', 'click': function() {
					c.profiles = profilesOf(c).filter(function(x) { return x.id !== id; });
					ui.hideModal();
					self.apply(c);
				} }, _('Delete'))
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
