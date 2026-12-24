'use strict';
'require view';
'require poll';
'require ui';
'require dom';
'require rpc';
'require segap.common as segap';

/*
 * The management server (P5): enroll this router with a SegAP management server (its address and the code it
 * shows, or the enrollment link), see the connection, switch it on or off, remove the enrollment. segapd's agent
 * keeps the connection (mgmt_* methods of the ubus object segap). Refreshed every 5 seconds.
 * P5b: a router without Tailscale enrolls through the server's public address (Tailscale Funnel) and SegAP starts
 * a router-level Tailscale from the SD card or USB drive; the page shows it ("Router Tailscale").
 */

var callStatus = rpc.declare({ object: 'segap', method: 'mgmt_status', reject: true });
var callEnrollRaw = rpc.declare({ object: 'segap', method: 'mgmt_enroll', params: [ 'serverUrl', 'code', 'link', 'publicUrl' ], reject: true });
var callConnect = rpc.declare({ object: 'segap', method: 'mgmt_connect', reject: true });
var callDisconnect = rpc.declare({ object: 'segap', method: 'mgmt_disconnect', reject: true });
var callRemove = rpc.declare({ object: 'segap', method: 'mgmt_remove', reject: true });

/* The enrollment talks to the server over HTTPS (a few seconds of TLS on a MIPS router): more than LuCI's 20 s. */
function callEnroll(url, code, link, pub) {
	var saved = L.env.rpctimeout;
	L.env.rpctimeout = Math.max(saved || 20, 60);
	var p = callEnrollRaw(url, code, link, pub);
	L.env.rpctimeout = saved;
	return p;
}

/* An {error} from segapd or the rpcd plugin as a rejection. */
function checked(r) {
	if (L.isObject(r) && r.error) throw new Error(r.error);
	return r;
}

var PHASES = {
	off:        [ _('not enrolled'), '#777' ],
	paused:     [ _('switched off'), '#777' ],
	connecting: [ _('connecting'), '#c80' ],
	connected:  [ _('connected'), '#4a4' ],
	waiting:    [ _('not connected'), '#c80' ],
	removed:    [ _('removed by the server'), '#a44' ]
};

function when(ms) {
	if (!ms) return '';
	var d = new Date(ms);
	return isNaN(d.getTime()) ? '' : d.toLocaleString();
}

function inSeconds(ms) {
	var s = Math.max(0, Math.round((ms - Date.now()) / 1000));
	return s < 120 ? _('%d s').format(s) : _('%d min').format(Math.round(s / 60));
}

return view.extend({
	load: function() {
		return callStatus().then(function(st) {
			return L.isObject(st) ? st : { error: _('no answer') };
		}, function(err) {
			return { error: segap.errText(err) };
		});
	},

	render: function(st) {
		this.readonly = !L.hasViewPermission();
		this.stateBox = E('div', { 'id': 'segap-mgmt-state' });
		this.url = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'style': 'width:100%',
			'placeholder': 'https://segap-mgmt.your-tailnet.ts.net', 'id': 'segap-mgmt-url' });
		this.code = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': 'K7Q2-M9XD-4H', 'id': 'segap-mgmt-code',
			'autocomplete': 'off', 'autocapitalize': 'characters', 'spellcheck': 'false' });
		this.pub = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'style': 'width:100%',
			'placeholder': 'https://segap-mgmt.your-tailnet.ts.net:8443/api/v1/agent/enroll', 'id': 'segap-mgmt-public' });
		this.enrollButton = E('button', {
			'class': 'cbi-button cbi-button-apply',
			'disabled': this.readonly ? '' : null,
			'click': ui.createHandlerFn(this, 'handleEnroll')
		}, _('Enroll'));
		this.enrollHint = E('div', { 'class': 'cbi-section-descr' });
		/* Kept across the refreshes, so an open "Remove?" stays open. */
		this.removeButton = E('button', {
			'class': 'cbi-button cbi-button-negative',
			'disabled': this.readonly ? '' : null,
			'click': ui.createHandlerFn(this, 'askRemove')
		}, _('Remove the enrollment…'));
		this.removeBox = E('span', {}, [ this.removeButton ]);

		var node = E('div', {}, [
			E('h2', {}, _('SegAP: Management')),
			E('div', { 'class': 'cbi-map-descr' }, [
				_('Connect this router to a SegAP management server, like the app\'s Management screen: the server then shows the router with the phones, and can change its settings, start or stop SegAP, reach the HaLow boards and sign the networks\' Tailscale nodes in.'),
				' ',
				_('The server is reachable only over Tailscale: the router\'s own Tailscale must be on, or, for a router without Tailscale, enroll it through the server\'s public address: SegAP then runs the router\'s Tailscale from its SD card or USB drive.')
			]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Connection')), this.stateBox ]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Enroll')),
				this.enrollHint,
				segap.row(_('Server address'), this.url,
					_('The address the server shows, or its enrollment link (segap://mgmt/enroll?…), which holds the code too.')),
				segap.row(_('Enrollment code'), this.code, _('Create a code on the server: Admin, Enrollment.')),
				segap.row(_('Public enrollment address'), this.pub,
					_('Optional, for a router without Tailscale: the address the server publishes with Tailscale Funnel (its Enrollment page shows it; the enrollment link holds it too). Used only when the server\'s own address can\'t be reached.')),
				segap.row('', this.enrollButton)
			])
		]);
		this.update(st);
		poll.add(L.bind(this.poll, this), 5);
		return node;
	},

	poll: function() {
		var self = this;
		return callStatus().then(function(st) {
			self.update(L.isObject(st) ? st : { error: _('no answer') });
		}, function(err) {
			self.update({ error: segap.errText(err) });
		});
	},

	update: function(st) {
		var self = this, ro = this.readonly;
		this.st = st;
		if (st.error) {
			dom.content(this.stateBox, E('div', { 'class': 'alert-message error' }, [
				E('strong', {}, _('Could not read the management connection')), E('p', {}, st.error)
			]));
			return;
		}
		var ph = PHASES[st.phase] || [ st.phase || _('unknown'), '#777' ];
		var rows = [];
		var state = [ segap.badge(ph[0], ph[1]) ];
		if (st.phase === 'connected' && st.since)
			state.push(' ', _('since %s').format(when(st.since)));
		if (st.phase === 'waiting' && st.retryAt)
			state.push(' ', _('next attempt in %s').format(inSeconds(st.retryAt)));
		if (st.running === false)
			state.push(' ', _('(segapd is not running)'));
		rows.push(segap.row(_('State'), E('span', {}, state), st.message || null));

		if (st.enrolled) {
			rows.push(segap.row(_('Server'), E('span', {}, [
				st.serverName ? E('strong', {}, st.serverName) : '', st.serverName ? ' · ' : '',
				E('a', { 'href': st.serverUrl, 'target': '_blank', 'rel': 'noopener' }, st.serverUrl)
			])));
			rows.push(segap.row(_('This router on the server'), E('span', {}, [
				st.deviceName ? E('strong', {}, st.deviceName) : _('(named at its first connection)'), ' · ',
				E('code', {}, st.deviceId || '')
			])));
			if (L.isObject(st.routerNode))
				rows.push(this.routerNodeRow(st.routerNode));
			if (st.buffered)
				rows.push(segap.row(_('Reports waiting'), E('span', {}, _('%d, sent when the server is reached').format(st.buffered))));
			if (st.lastTelAt)
				rows.push(segap.row(_('Last report'), E('span', {}, when(st.lastTelAt))));
			if (st.watched)
				rows.push(segap.row(_('Watched'), E('span', {}, _('the server is watching this router: reports every few seconds'))));

			var keep = E('input', { 'type': 'checkbox', 'id': 'segap-mgmt-keep', 'checked': st.enabled ? '' : null,
				'disabled': (ro || st.removed) ? '' : null,
				'change': function(ev) { self.handleSwitch(ev.target.checked); } });
			rows.push(segap.row(_('Keep connected'), keep, st.removed
				? _('The server removed this router: enroll it again with a new code.')
				: _('Off: the router disconnects and the server shows it offline; the enrollment stays.')));

			rows.push(segap.row('', this.removeBox));
		}
		dom.content(this.stateBox, rows);
		dom.content(this.enrollHint, st.enrolled
			? _('Enrolling again (with a new code, on this or another server) replaces the current enrollment.')
			: _('This router is not enrolled with a management server.'));
		this.enrollButton.textContent = st.enrolled ? _('Enroll again') : _('Enroll');
	},

	/* The router's Tailscale: SegAP's router node (P5b), or the router's own one when it runs instead. */
	routerNodeRow: function(rn) {
		if (rn.startedBy === 'router')
			return segap.row(_('Router Tailscale'), E('span', {}, [ segap.badge(_('the router\'s own'), '#4a4'), ' ', rn.own || '' ]),
				_('SegAP\'s router Tailscale is not started while the router runs its own: the connection goes through it.'));
		var parts = [ _('started by SegAP'), ' ', segap.tsBadge(rn.state) ];
		if (rn.ip)
			parts.push(' ', E('code', {}, rn.ip));
		if (rn.hostname)
			parts.push(' · ', rn.dnsName || rn.hostname);
		if (rn.memMB)
			parts.push(' · ', _('%s MB').format(rn.memMB));
		if (rn.authUrl)
			parts.push(' ', E('a', { 'href': rn.authUrl, 'target': '_blank', 'rel': 'noopener noreferrer', 'class': 'cbi-button cbi-button-action',
				'style': 'text-decoration:none' }, _('Sign in…')));
		var descr = [];
		if (rn.error)
			descr.push(rn.error);
		if (rn.onSwap)
			descr.push(_('Running with swap counted (swap on USB storage is slow).'));
		return segap.row(_('Router Tailscale'), E('span', { 'id': 'segap-mgmt-router-ts' }, parts), descr.length ? descr.join(' ') : null);
	},

	handleEnroll: function() {
		var self = this, url = this.url.value.trim(), code = this.code.value.trim(), link = '', pub = this.pub.value.trim();
		if (/^segap:/i.test(url)) {
			link = url;
			url = '';
		}
		if (!link && ((!url && !pub) || !code)) {
			ui.addNotification(null, E('p', {}, _('Enter the server\'s address and the enrollment code (or paste the enrollment link).')), 'warning');
			return;
		}
		/* Only the latest outcome of an enrollment stays on the page. */
		function notice(title, text, cls) {
			if (self.notice && self.notice.parentNode)
				self.notice.parentNode.removeChild(self.notice);
			self.notice = ui.addNotification(title, E('p', {}, text), cls);
		}
		this.enrollButton.classList.add('spinning');
		return callEnroll(url, code, link, pub).then(checked).then(function(r) {
			self.code.value = '';
			self.url.value = '';
			self.pub.value = '';
			var text = r.routerNode
				? _('Enrolled with %s as %s through its public address. The router\'s Tailscale starts now; the router connects once it is signed in.').format(r.serverName || r.serverUrl, r.deviceId)
				: _('Enrolled with %s as %s. The router connects now.').format(r.serverName || r.serverUrl, r.deviceId);
			notice(null, r.message ? text + ' ' + r.message : text, r.message ? 'warning' : 'info');
			return self.poll();
		}).catch(function(err) {
			notice(_('The router was not enrolled'), segap.errText(err), 'danger');
		}).finally(function() {
			self.enrollButton.classList.remove('spinning');
		});
	},

	handleSwitch: function(on) {
		var self = this;
		return (on ? callConnect() : callDisconnect()).then(checked).then(function() {
			return self.poll();
		}).catch(function(err) {
			ui.addNotification(null, E('p', {}, segap.errText(err)), 'danger');
			return self.poll();
		});
	},

	askRemove: function() {
		var self = this;
		dom.content(this.removeBox, [
			E('span', {}, _('Forget this server? The router disconnects, and enrolling again needs a new code.')), ' ',
			E('button', { 'class': 'cbi-button cbi-button-negative', 'click': ui.createHandlerFn(this, 'handleRemove') }, _('Remove')),
			' ',
			E('button', { 'class': 'cbi-button', 'click': function() { dom.content(self.removeBox, self.removeButton); } }, _('Cancel'))
		]);
	},

	handleRemove: function() {
		var self = this;
		return callRemove().then(checked).then(function() {
			dom.content(self.removeBox, self.removeButton);
			ui.addNotification(null, E('p', {}, _('The enrollment was removed.')), 'info');
			return self.poll();
		}).catch(function(err) {
			ui.addNotification(null, E('p', {}, segap.errText(err)), 'danger');
		});
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
