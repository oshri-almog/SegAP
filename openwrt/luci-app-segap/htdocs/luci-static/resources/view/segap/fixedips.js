'use strict';
'require view';
'require ui';
'require dom';
'require segap.common as segap';

/* Fixed IPs (staticLeases): a device always gets the same address in its network (the app's Fixed IPs tab). */

return view.extend({
	load: function() {
		return segap.load({ status: true });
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

	connected: function() {
		var out = {};
		((this.data.status && this.data.status.clients) || []).forEach(function(cl) {
			var m = segap.normalizeMac(cl.mac || '');
			if (m) out[m] = cl;
		});
		return out;
	},

	renderAll: function() {
		var self = this, c = this.config, ro = this.readonly;
		var nodes = [
			E('h2', {}, _('SegAP: Fixed IPs')),
			E('div', { 'class': 'cbi-map-descr' },
				_('A device with a fixed IP always gets the same address in its network. Phones use a random MAC per Wi-Fi name: copy it from the connected devices after the device joined once.')),
			segap.renderNotices(this.data)
		];
		if (!c) {
			dom.content(this.root, nodes);
			return;
		}
		var live = this.connected();
		var table = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, _('Device MAC')),
				E('th', { 'class': 'th' }, _('Label')),
				E('th', { 'class': 'th' }, _('Network')),
				E('th', { 'class': 'th' }, _('IP address')),
				E('th', { 'class': 'th' }, _('Now')),
				E('th', { 'class': 'th cbi-section-actions' }, '')
			])
		]);
		var rows = c.staticLeases.map(function(l, i) {
			var cl = live[segap.normalizeMac(l.mac) || ''];
			return [
				E('code', {}, l.mac),
				l.label || '-',
				segap.groupName(c, l.groupId) || E('em', {}, _('missing network %s').format(l.groupId)),
				E('code', {}, l.ip),
				cl ? _('connected (%s)').format(cl.ip || '?') : '-',
				E('div', { 'class': 'cbi-section-actions' }, [
					E('button', {
						'class': 'cbi-button cbi-button-edit',
						'disabled': ro ? '' : null,
						'click': ui.createHandlerFn(self, 'openEditor', i)
					}, _('Edit')),
					' ',
					E('button', {
						'class': 'cbi-button cbi-button-remove',
						'disabled': ro ? '' : null,
						'click': ui.createHandlerFn(self, function() {
							var next = segap.clone(self.config);
							next.staticLeases.splice(i, 1);
							self.update(next);
						})
					}, _('Delete'))
				])
			];
		});
		cbi_update_table(table, rows, E('em', {}, _('No fixed IPs.')));

		nodes.push(E('div', { 'class': 'cbi-section' }, [
			table,
			E('div', { 'class': 'cbi-section-create' }, [
				E('button', {
					'class': 'cbi-button cbi-button-add',
					'disabled': (ro || !c.groups.length) ? '' : null,
					'click': ui.createHandlerFn(this, 'openEditor', -1)
				}, _('Add fixed IP'))
			])
		]));
		nodes.push(segap.renderActions(this, function() { return self.config; }, function() {
			self.config = segap.readConfig(segap.clone(segap.pristine));
			self.data.dirty = false;
			self.renderAll();
		}));
		dom.content(this.root, nodes);
	},

	/* Add (index -1) or edit one fixed IP. */
	openEditor: function(index) {
		var self = this, c = this.config;
		var initial = index >= 0 ? c.staticLeases[index] : null;
		var l = initial ? segap.clone(initial) : { mac: '', groupId: c.groups.length ? c.groups[0].id : '', ip: '', label: '' };
		var w = {};
		var problemBox = E('div', {});

		var nets = {};
		c.groups.forEach(function(g) { nets[g.id] = '%s · %s'.format(g.name, segap.networkCidr(g.gateway, g.prefix) || '?'); });
		if (l.groupId && !nets[l.groupId])
			nets[l.groupId] = _('missing network %s').format(l.groupId);

		w.mac = new ui.Textfield(l.mac, { optional: false, datatype: 'macaddr', placeholder: 'aa:bb:cc:dd:ee:ff' });
		w.group = new ui.Select(l.groupId, nets, { widget: 'select', optional: false, sort: Object.keys(nets) });
		w.ip = new ui.Textfield(l.ip, { optional: false, datatype: 'ip4addr("nomask")' });
		w.label = new ui.Textfield(l.label, { optional: true, placeholder: _('optional') });

		var pickRow = '';
		if (!initial) {
			var taken = {};
			c.staticLeases.forEach(function(x) { taken[segap.normalizeMac(x.mac) || x.mac] = true; });
			var choices = {}, byMac = {};
			((this.data.status && this.data.status.clients) || []).forEach(function(cl) {
				var m = segap.normalizeMac(cl.mac || '');
				if (!m || taken[m]) return;
				byMac[m] = cl;
				choices[m] = '%s · %s'.format(cl.hostname || cl.ip || m, m);
			});
			if (Object.keys(choices).length) {
				var pick = new ui.Select('', choices, { widget: 'select', optional: true, placeholder: _('Pick one (optional)') });
				pickRow = segap.row(_('From a connected device'), pick.render());
				pick.node.addEventListener('widget-change', function() {
					var cl = byMac[pick.getValue()];
					if (!cl) return;
					w.mac.setValue(segap.normalizeMac(cl.mac));
					if (cl.group && nets[cl.group]) w.group.setValue(cl.group);
					if (cl.ip) w.ip.setValue(cl.ip);
					if (cl.hostname && !w.label.getValue()) w.label.setValue(cl.hostname);
					[ 'mac', 'ip' ].forEach(function(k) { w[k].triggerValidation(); });
				});
			}
		}

		var save = function() {
			var next = {
				mac: w.mac.getValue().trim(),
				groupId: w.group.getValue(),
				ip: w.ip.getValue().trim(),
				label: w.label.getValue().trim()
			};
			var problem = segap.leaseProblem(c, next, initial ? initial.mac : null);
			if (problem) {
				dom.content(problemBox, segap.problemList(null, [ problem ]));
				return;
			}
			next.mac = segap.normalizeMac(next.mac);
			var cfg = segap.clone(c);
			if (initial) cfg.staticLeases[index] = Object.assign({}, initial, next);
			else cfg.staticLeases.push(next);
			ui.hideModal();
			self.update(cfg);
		};

		ui.showModal(initial ? _('Edit fixed IP') : _('Add fixed IP'), [
			E('div', { 'class': 'cbi-section' }, [
				problemBox,
				pickRow,
				segap.row(_('Device MAC'), w.mac.render()),
				segap.row(_('Network'), w.group.render()),
				segap.row(_('IP address'), w.ip.render(), _('Inside the network\'s subnet; it may be inside or outside its DHCP range.')),
				segap.row(_('Label'), w.label.render())
			]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('Cancel')),
				' ',
				E('button', { 'class': 'cbi-button cbi-button-positive', 'click': save }, initial ? _('Save') : _('Add'))
			])
		], 'cbi-modal');
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
