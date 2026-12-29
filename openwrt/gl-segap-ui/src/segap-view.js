/*
 * SegAP's page in the GL.iNet web UI (Applications → SegAP).
 *
 * GL 4.x loads /views/gl-sdk4-ui-<name>.common.js and evaluates it; the value is a Vue 2 component. The firmware
 * ships Vue's runtime only (no template compiler), so this page uses render functions. It shows SegAP's state,
 * its networks, the devices, the HaLow boards, the profile in use and the management-server enrollment, and
 * links to the LuCI app (Services → SegAP) for every other setting. The data comes from the "segap" RPC object
 * (/usr/lib/oui-httpd/rpc/segap), which asks segapd.
 */
module.exports = (function () {
  'use strict';

  var SETTING_KEYS = ['ssid', 'channel', 'hidden', 'maxClients', 'bssid', 'iface', 'wifiMode', 'strictIsolation', 'band5',
    'channel5', 'txPower', 'bandwidth40', 'macMode', 'engineMode', 'bands', 'width5', 'keepWidth24'];
  var LUCI = '/cgi-bin/luci/admin/services/segap/';
  var ROLLBACK_S = 60;

  function sid() { return (window.$getCookie && window.$getCookie('Admin-Token')) || ''; }
  function call(method, params, timeout) {
    return window.$request('call', [sid(), 'segap', method, params || {}], timeout || 15000);
  }
  function arr(x) { return Array.isArray(x) ? x : []; }
  function errText(e) {
    if (e == null) return 'no answer';
    if (typeof e === 'string') {
      try { var j = JSON.parse(e); return (j.error && (j.error.message || j.error)) || e; } catch (x) { return e; }
    }
    return e.message || String(e);
  }
  function bytes(n) {
    if (typeof n !== 'number') return '-';
    var u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1) : String(n)) + ' ' + u[i];
  }
  function duration(s) {
    s = Math.max(0, Math.floor(+s || 0));
    var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return d ? d + 'd ' + h + 'h' : (h ? h + 'h ' + m + 'm' : m + 'm ' + (s % 60) + 's');
  }
  function band(b) { return b === '5g' ? '5 GHz' : (b === '2g' ? '2.4 GHz' : (b || '-')); }

  /* The config with profile p's settings in effect (the app's withSettingsOf). */
  function withSettingsOf(c, p) {
    var out = JSON.parse(JSON.stringify(c));
    SETTING_KEYS.forEach(function (k) {
      if (p[k] !== undefined) out[k] = JSON.parse(JSON.stringify(p[k]));
      else if (k !== 'bssid') delete out[k];
    });
    out.activeProfile = p.id;
    return out;
  }

  var CSS = [
    '.segap-gl{display:flex;flex-direction:column;gap:16px}',
    '.segap-gl .row{display:flex;flex-wrap:wrap;gap:8px 24px;align-items:center;margin:4px 0}',
    '.segap-gl .kv{display:grid;grid-template-columns:max-content 1fr;gap:6px 24px;margin:4px 0}',
    '.segap-gl .kv .k{color:var(--text-secondary,#888)}',
    '.segap-gl table{width:100%;border-collapse:collapse}',
    '.segap-gl th,.segap-gl td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border,#eee);font-size:13px}',
    '.segap-gl th{color:var(--text-secondary,#888);font-weight:600}',
    '.segap-gl .pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;color:#fff;background:#999}',
    '.segap-gl .ok{background:#27ae60}.segap-gl .bad{background:#c0392b}.segap-gl .warn{background:#e67e22}',
    '.segap-gl .muted{color:var(--text-secondary,#888)}',
    '.segap-gl .err{color:#c0392b;margin:6px 0}',
    '.segap-gl .note{background:var(--background-tip,#fff8e6);border-radius:6px;padding:8px 12px;margin:6px 0}',
    '.segap-gl select,.segap-gl input[type=text]{height:32px;padding:0 8px;border:1px solid var(--border,#ccc);border-radius:4px;background:transparent;color:inherit;min-width:220px}',
    '.segap-gl a.luci{color:var(--primary,#1890ff)}'
  ].join('\n');

  return {
    name: 'segap',
    data: function () {
      return { st: null, loadErr: '', busy: '', msg: '', msgErr: false, link: '', profileId: '', pending: null, removeAsk: false,
        up: null, releases: null, upAsk: '' };
    },
    created: function () {
      var self = this;
      this.refresh();
      this.timer = setInterval(function () { self.refresh(); }, 5000);
      this.upStatus();
    },
    beforeDestroy: function () { clearInterval(this.timer); clearTimeout(this.upTimer); },
    methods: {
      refresh: function () {
        var self = this;
        return call('get_status', {}, 15000).then(function (r) {
          self.st = r || {};
          self.loadErr = '';
          if (self.pending) self.confirmPending();
        }, function (e) { self.loadErr = errText(e); });
      },
      say: function (text, bad) { this.msg = text; this.msgErr = !!bad; },
      run: function (label, method, params, timeout) {
        var self = this;
        if (this.busy) return Promise.resolve();
        this.busy = label;
        this.say('');
        return call(method, params, timeout || 210000).then(function (r) {
          if (r && r.error) throw r.error;
          return r;
        }).then(function (r) {
          self.busy = '';
          return self.refresh().then(function () { return r; });
        }, function (e) {
          self.busy = '';
          self.say(errText(e), true);
          return null;
        });
      },
      start: function () { var s = this; this.run('start', 'start').then(function (r) { if (r) s.say('SegAP started'); }); },
      stop: function () { var s = this; this.run('stop', 'stop').then(function (r) { if (r) s.say('SegAP stopped: the router is as it was before it started'); }); },
      enroll: function () {
        var s = this, link = (this.link || '').trim();
        if (!link) { this.say('Paste the enrollment link the management server gave you', true); return; }
        this.run('enroll', 'enroll', { link: link }, 60000).then(function (r) {
          if (r) { s.link = ''; s.say('Enrolled in ' + ((r && r.serverName) || 'the management server')); }
        });
      },
      connect: function () { this.run('connect', 'mgmt_connect'); },
      disconnect: function () { this.run('disconnect', 'mgmt_disconnect'); },
      remove: function () {
        var s = this;
        this.removeAsk = false;
        this.run('remove', 'mgmt_remove', {}, 40000).then(function (r) { if (r) s.say('This router has left the management server'); });
      },
      /* Use another profile: its Wi-Fi settings become the current ones, applied with the automatic rollback
       * and confirmed once this page hears from the router again. */
      useProfile: function () {
        var s = this, id = this.profileId;
        if (!id || this.busy) return;
        this.busy = 'profile';
        this.say('');
        call('config_get', {}, 15000).then(function (r) {
          if (!r || r.error || !r.raw) throw (r && r.error) || 'no config';
          var got = JSON.parse(r.raw), c = got.config || {};
          var p = arr(c.profiles).filter(function (x) { return x && x.id === id; })[0];
          if (!p) throw 'That profile no longer exists';
          return call('apply', { config_json: JSON.stringify(withSettingsOf(c, p)), rollbackS: ROLLBACK_S }, 60000);
        }).then(function (a) {
          if (!a || a.error) throw (a && a.error) || 'no answer';
          if (!a.ok) throw arr(a.problems).map(function (x) { return typeof x === 'string' ? x : JSON.stringify(x); }).join('; ') || 'segapd refused the settings';
          s.pending = { token: a.token, deadline: Date.now() + ROLLBACK_S * 1000 };
          s.say('Applied; confirming…');
          return s.confirmPending();
        }).catch(function (e) {
          s.busy = '';
          s.say(errText(e), true);
        });
      },
      /* Software: the version, "Check for updates" (the published releases), "Upgrade" (segapd fetches the release,
       * checks it and upgrades in the background; followed every 3 s; segapd is briefly gone meanwhile). */
      upStatus: function () {
        var s = this;
        clearTimeout(this.upTimer);
        return call('upgrade_status', {}, 15000).then(function (u) {
          if (u && u.error) throw u.error;
          var was = s.up && s.up.running;
          s.up = u || {};
          s.upMisses = 0;
          if (s.up.running) s.upTimer = setTimeout(function () { s.upStatus(); }, 3000);
          else if (was && s.up.result && s.up.result.ok) s.say('SegAP was upgraded to ' + (s.up.result.to || '?') + ': reload this page');
        }, function () {
          s.upMisses = (s.upMisses || 0) + 1;
          if (s.up && s.up.running && s.upMisses < 100) s.upTimer = setTimeout(function () { s.upStatus(); }, 3000);
        });
      },
      checkUpdates: function () {
        var s = this;
        this.run('check', 'upgrade_releases', {}, 30000).then(function (r) { if (r) s.releases = r; });
      },
      upgrade: function (v) {
        var s = this;
        this.upAsk = '';
        this.run('upgrade', 'upgrade_release', { version: v }, 30000).then(function (r) {
          if (r) { s.releases = null; s.up = { running: true, current: s.up && s.up.current, edition: s.up && s.up.edition }; s.upStatus(); }
        });
      },
      softwareCard: function (h, btn, kv) {
        var self = this, u = this.up || {}, r = this.releases;
        if (!u.edition && this.st && this.st.status && this.st.status.edition === 'lite') u = { edition: 'lite' };
        var ed = { full: 'full', launcher: 'full, from storage', lite: 'lite' }[u.edition] || u.edition || '?';
        var kids = [kv([['Version', (u.current || (this.st && this.st.version) || '?') + ' (' + ed + ' edition)']])];
        var f = u.fetch, res = u.result;
        if (u.running) {
          kids.push(h('div', { 'class': 'note' }, f && f.phase === 'fetching'
            ? 'Fetching release ' + f.version + ': ' + (f.done || 0) + ' of ' + arr(f.files).length + ' files'
            : 'Installing… SegAP restarts; this page may lose contact with SegAP for a minute.'));
        } else if (res && res.to) {
          kids.push(h('div', { 'class': res.ok ? 'muted' : 'err' }, 'Last upgrade: ' + (res.message || (res.ok ? 'done' : 'failed'))));
        } else if (f && f.phase === 'failed') {
          kids.push(h('div', { 'class': 'err' }, 'Last upgrade to ' + f.version + ' failed: ' + (f.message || '?')));
        }
        if (u.edition === 'lite') kids.push(h('p', { 'class': 'muted' }, 'The lite edition is upgraded with the installer (sh install.sh).'));
        else if (!u.running) {
          var row = [btn('Check for updates', 'default', this.checkUpdates, 'check')];
          if (r && r.newer) {
            if (this.upAsk === r.newer)
              row.push(h('span', ['Upgrade to ' + r.newer + '? SegAP restarts; the old version comes back if the new one fails. ',
                btn('Yes, upgrade', 'primary', function () { self.upgrade(r.newer); }, 'upgrade'), ' ',
                btn('Cancel', 'default', function () { self.upAsk = ''; }, 'cancelup')]));
            else row.push(btn('Upgrade to ' + r.newer, 'primary', function () { self.upAsk = r.newer; }, 'askup'));
          } else if (r) row.push(h('span', { 'class': 'muted' }, 'This is the newest version.'));
          kids.push(h('div', { 'class': 'row' }, row));
        }
        return h('gl-card', { props: { capitalize: false, title: 'Software' } }, kids);
      },
      profileCard: function (h, btn, luci, kv) {
        var self = this, wifi = (this.st && this.st.wifi) || {}, list = arr(wifi.profiles);
        var active = list.filter(function (p) { return p.id === wifi.activeProfile; })[0];
        var others = list.filter(function (p) { return p.id !== wifi.activeProfile; });
        var kids = [kv([
          ['Wi-Fi name', wifi.ssid || '-'],
          ['Profile in use', active ? active.name || active.id : '-']
        ])];
        if (others.length)
          kids.push(h('div', { 'class': 'row' }, [
            h('select', { domProps: { value: this.profileId }, on: { change: function (e) { self.profileId = e.target.value; } } },
              [h('option', { attrs: { value: '' } }, 'Choose a profile…')].concat(others.map(function (p) {
                return h('option', { attrs: { value: p.id } }, (p.name || p.id) + (p.ssid ? ' (' + p.ssid + ')' : ''));
              }))),
            btn('Use', 'primary', this.useProfile, 'profile', !this.profileId)
          ]));
        kids.push(h('div', { 'class': 'row' }, [luci('profiles', 'Add or edit profiles'), luci('wifi', 'Wi-Fi settings')]));
        return h('gl-card', { props: { capitalize: false, title: 'Wi-Fi and profiles' } }, kids);
      },
      confirmPending: function () {
        var s = this, p = this.pending;
        if (!p || this.confirming) return Promise.resolve();
        if (Date.now() > p.deadline) {
          this.pending = null;
          this.busy = '';
          this.say('The new settings could not be confirmed in time: the router restored the previous ones', true);
          return Promise.resolve();
        }
        this.confirming = true;
        return call('confirm', { token: p.token }, 15000).then(function (r) {
          s.confirming = false;
          if (r && r.error) throw r.error;
          s.pending = null;
          s.busy = '';
          s.profileId = '';
          s.say('Profile in use changed');
          return s.refresh();
        }, function () {
          s.confirming = false; /* not reachable yet: the next refresh tries again */
        }).catch(function (e) {
          s.pending = null;
          s.busy = '';
          s.say(errText(e), true);
        });
      }
    },
    render: function (h) {
      var self = this, st = this.st || {}, s = st.status || {}, m = st.mgmt || {};
      /* "state" is SegAP's own (running, stopped, starting…); "running" alone only says segapd's daemon is up. */
      var state = (typeof s.state === 'string' && s.state) ? s.state : (s.running ? 'running' : 'stopped');
      var running = state === 'running';
      var btn = function (label, type, onClick, key, disabled) {
        return h('gl-button', { props: { type: type || 'default', loading: self.busy === key, disabled: !!self.busy && self.busy !== key || !!disabled },
          on: { click: onClick } }, label);
      };
      var pill = function (text, cls) { return h('span', { 'class': ['pill', cls] }, text); };
      var kv = function (pairs) {
        var kids = [];
        pairs.forEach(function (p) { if (p) { kids.push(h('div', { 'class': 'k' }, p[0])); kids.push(h('div', p[1])); } });
        return h('div', { 'class': 'kv' }, kids);
      };
      var table = function (heads, rows, empty) {
        return h('table', [
          h('thead', [h('tr', heads.map(function (t) { return h('th', t); }))]),
          h('tbody', rows.length ? rows.map(function (r) { return h('tr', r.map(function (c) { return h('td', [c]); })); })
            : [h('tr', [h('td', { attrs: { colspan: heads.length }, 'class': 'muted' }, empty)])])
        ]);
      };
      var luci = function (page, text) { return h('a', { 'class': 'luci', attrs: { href: LUCI + page, target: '_blank', rel: 'noopener' } }, text); };

      if (!this.st && !this.loadErr)
        return h('div', { 'class': 'segap-gl' }, [h('style', CSS), h('gl-card', { props: { capitalize: false, title: 'SegAP' } }, [h('p', { 'class': 'muted' }, 'Loading…')])]);

      var cards = [h('style', CSS)];
      if (this.loadErr) cards.push(h('div', { 'class': 'err' }, 'Could not reach SegAP: ' + this.loadErr));
      if (this.msg) cards.push(h('div', { 'class': this.msgErr ? 'err' : 'note' }, this.msg));

      if (st.installed === false) {
        cards.push(h('gl-card', { props: { capitalize: false, title: 'SegAP' } }, [h('p', 'SegAP is not installed on this router.')]));
        return h('div', { 'class': 'segap-gl' }, cards);
      }

      /* Service */
      var groups = arr(s.groups), clients = arr(s.clients);
      var edition = s.edition === 'lite' ? 'Lite' : 'Full';
      cards.push(h('gl-card', { props: { capitalize: false, title: 'SegAP', state: running ? 'success' : 'no', badge: state } }, [
        h('p', { 'class': 'muted' }, 'One Wi-Fi name with a different password for each network: every network gets its own subnet, rules and internet path.'),
        kv([
          ['Version', (st.version || '?') + ' (' + edition + ' edition)'],
          ['State', state.charAt(0).toUpperCase() + state.slice(1)],
          ['Networks', String(groups.length)],
          ['Devices on Wi-Fi', String(clients.length)],
          s.pendingApply ? ['Settings', 'A change is waiting for confirmation'] : null
        ]),
        arr(s.warnings).length ? h('div', { 'class': 'note' }, arr(s.warnings).join(' · ')) : null,
        h('div', { 'class': 'row' }, [
          running ? btn('Stop', 'error', this.stop, 'stop') : btn('Start', 'primary', this.start, 'start'),
          st.luci ? luci('status', 'All settings (LuCI: Services → SegAP)') : h('span', { 'class': 'muted' }, 'Install luci-app-segap for every setting')
        ])
      ]));

      /* Networks */
      cards.push(h('gl-card', { props: { capitalize: false, title: 'Networks' } }, [
        table(['Network', 'Subnet', 'Devices', 'Internet', 'Tailscale node'], groups.map(function (g) {
          var ts = g.ts && g.ts.state ? pill(g.ts.state + (g.ts.ip ? ' · ' + g.ts.ip : ''), g.ts.state === 'Running' ? 'ok' : 'warn') : '-';
          var name = h('strong', g.name || g.id);
          /* its devices must not see each other, but the router can't keep them apart (the warning above says why) */
          if (g.notSeparated) name = h('span', [name, ' ', pill('devices not separated', 'bad')]);
          return [name, g.subnet || '-', String(+g.clients || 0),
            h('span', [(g.uplink || 'auto') + ' ', g.uplinkUp === false ? pill('down', 'bad') : (g.uplinkUp ? pill('up', 'ok') : '')]), ts];
        }), running ? 'No networks' : 'SegAP is stopped'),
        h('div', { 'class': 'row' }, [luci('networks', 'Edit networks and passwords')])
      ]));

      /* Devices */
      var groupName = {};
      groups.forEach(function (g) { groupName[g.id] = g.name || g.id; });
      cards.push(h('gl-card', { props: { capitalize: false, title: 'Devices', badge: String(clients.length) } }, [
        table(['Name', 'IP address', 'Network', 'Band', 'Signal', 'Data down / up', 'Connected'], clients.slice(0, 50).map(function (c) {
          return [c.hostname || h('span', { 'class': 'muted' }, 'unknown'), c.ip || '-', groupName[c.group] || c.group || '-', band(c.band),
            typeof c.rssi === 'number' ? c.rssi + ' dBm' : '-', bytes(c.txBytes) + ' / ' + bytes(c.rxBytes), duration(c.connectedSec)];
        }), 'No devices connected'),
        h('div', { 'class': 'row' }, [luci('devices', 'All devices, HaLow devices and the map')])
      ]));

      /* HaLow boards */
      var usb = s.usb || {}, links = arr(usb.links), boards = arr(usb.boards);
      if (links.length || boards.length)
        cards.push(h('gl-card', { props: { capitalize: false, title: 'HaLow boards (USB)' } }, [
          table(['Board', 'Direction', 'State', 'Firmware'], links.map(function (l) {
            return [h('strong', l.name || l.id), l.mode === 'PHONE_ROUTER' ? 'Router is the board\'s router' : 'Board is the router',
              l.state === 'up' ? pill('up', 'ok') : pill(l.state || '?', 'warn'), l.fw || '-'];
          }).concat(boards.filter(function (b) { return !b.linkId; }).map(function (b) {
            return [h('strong', b.serial), '-', pill('not set up', 'warn'), b.fw || '-'];
          })), 'No HaLow boards'),
          h('div', { 'class': 'row' }, [luci('usb', 'Set up and manage the boards')])
        ]));

      /* Profile */
      cards.push(this.profileCard(h, btn, luci, kv));

      /* Management server */
      var phase = m.phase || (m.enrolled ? 'enrolled' : 'not enrolled');
      var mgmtKids = [];
      if (m.error) mgmtKids.push(h('div', { 'class': 'err' }, m.error));
      if (m.enrolled) {
        mgmtKids.push(kv([
          ['Server', m.serverName ? m.serverName + ' (' + (m.serverUrl || '') + ')' : (m.serverUrl || '-')],
          ['This router', m.deviceName || '-'],
          ['Connection', phase]
        ]));
        mgmtKids.push(h('div', { 'class': 'row' }, [
          phase === 'connected' ? btn('Pause', 'default', this.disconnect, 'disconnect') : btn('Connect', 'primary', this.connect, 'connect'),
          this.removeAsk
            ? h('span', [h('span', 'Leave the management server? '), btn('Yes, leave', 'error', this.remove, 'remove'), ' ',
              btn('Cancel', 'default', function () { self.removeAsk = false; }, 'cancel')])
            : btn('Leave', 'default', function () { self.removeAsk = true; }, 'askremove')
        ]));
      } else {
        mgmtKids.push(h('p', { 'class': 'muted' }, 'Manage this router from a SegAP management server: on the server open Devices → Enroll a device, choose a router code, and paste the link here.'));
        mgmtKids.push(h('div', { 'class': 'row' }, [
          h('input', { attrs: { type: 'text', placeholder: 'Enrollment link', spellcheck: 'false', autocomplete: 'off' }, domProps: { value: this.link },
            on: { input: function (e) { self.link = e.target.value; } }, style: { minWidth: '420px' } }),
          btn('Enroll', 'primary', this.enroll, 'enroll')
        ]));
      }
      cards.push(this.softwareCard(h, btn, kv));
      cards.push(h('gl-card', { props: { capitalize: false, title: 'Management server', state: m.enrolled ? (phase === 'connected' ? 'success' : 'warn') : 'no' } }, mgmtKids));
      return h('div', { 'class': 'segap-gl' }, cards);
    },
    computed: {}
  };
})();
