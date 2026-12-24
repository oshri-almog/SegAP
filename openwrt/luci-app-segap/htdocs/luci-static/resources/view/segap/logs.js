'use strict';
'require view';
'require poll';
'require ui';
'require dom';
'require segap.common as segap';

/* segapd's log: what it set up, changed or tore down, and why something failed. */

return view.extend({
	lines: 200,

	load: function() {
		return this.fetch();
	},

	fetch: function() {
		return segap.callLogs(this.lines).then(function(r) {
			if (!L.isObject(r)) return { error: _('no answer') };
			return r;
		}, function(err) {
			return { error: segap.errText(err) };
		});
	},

	render: function(data) {
		var self = this;
		this.text = E('textarea', {
			'class': 'cbi-input-textarea',
			'style': 'width:100%; font-family:monospace; font-size:12px',
			'readonly': 'readonly',
			'wrap': 'off',
			'rows': 30
		});
		this.errBox = E('div', {});

		var count = new ui.Select(String(this.lines), { '100': '100', '200': '200', '500': '500', '1000': '1000' }, {
			widget: 'select', optional: false, sort: [ '100', '200', '500', '1000' ]
		});
		var auto = new ui.Checkbox('0', { value_enabled: '1', value_disabled: '0' });
		var countNode = count.render(), autoNode = auto.render();
		countNode.addEventListener('widget-change', function() {
			self.lines = +count.getValue() || 200;
			self.refresh();
		});
		var polling = false;
		var tick = function() { return self.refresh(); };
		autoNode.addEventListener('widget-change', function() {
			if (auto.getValue() === '1' && !polling) { poll.add(tick, 5); polling = true; }
			else if (auto.getValue() !== '1' && polling) { poll.remove(tick); polling = false; }
		});

		this.show(data);
		return E('div', {}, [
			E('h2', {}, _('SegAP: Logs')),
			E('div', { 'class': 'cbi-map-descr' }, _('The most recent lines from segapd, newest at the bottom.')),
			this.errBox,
			E('div', { 'class': 'cbi-section' }, [
				segap.row(_('Lines'), countNode),
				segap.row(_('Refresh every 5 s'), autoNode),
				segap.row('', E('button', {
					'class': 'cbi-button cbi-button-action',
					'click': ui.createHandlerFn(this, 'refresh')
				}, _('Refresh now'))),
				this.text
			])
		]);
	},

	refresh: function() {
		return this.fetch().then(L.bind(this.show, this));
	},

	show: function(r) {
		if (r.error) {
			dom.content(this.errBox, E('div', { 'class': 'alert-message error' }, [ E('strong', {}, _('Could not read the log')), E('p', {}, r.error) ]));
			return;
		}
		dom.content(this.errBox, '');
		var lines = L.toArray(r.lines).map(String);
		var atEnd = this.text.scrollTop + this.text.clientHeight >= this.text.scrollHeight - 20;
		this.text.value = lines.length ? lines.join('\n') : _('(the log is empty)');
		if (atEnd || !this.shown)
			this.text.scrollTop = this.text.scrollHeight;
		this.shown = true;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
