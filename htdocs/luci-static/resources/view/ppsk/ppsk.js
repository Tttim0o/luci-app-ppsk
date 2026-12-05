'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require network';
'require poll';
'require ui';

/*
 * Wi-Fi PPSK: one SSID, several passwords, each password lands in its own VLAN.
 * Uses OpenWrt's native wifi-vlan / wifi-station sections in /etc/config/wireless.
 */

const IFNAMSIZ = 15;
const NULL_MAC = '00:00:00:00:00:00';

const callAssoc = rpc.declare({
	object: 'iwinfo', method: 'assoclist', params: [ 'device' ], expect: { results: [] }
});

const callHostHints = rpc.declare({
	object: 'luci-rpc', method: 'getHostHints', expect: { '': {} }
});

function kickClient(ifname, mac) {
	return rpc.declare({
		object: 'hostapd.' + ifname, method: 'del_client',
		params: [ 'addr', 'deauth', 'reason', 'ban_time' ]
	})(mac.toLowerCase(), true, 5, 10000);
}

/* ---------- helpers ---------- */

const apIfaces = () => uci.sections('wireless', 'wifi-iface').filter(s => (s.mode || 'ap') == 'ap');
const vlanSections = () => uci.sections('wireless', 'wifi-vlan');
const stationSections = () => uci.sections('wireless', 'wifi-station');
const asList = v => v == null ? [] : (Array.isArray(v) ? v : [ v ]);
const realMacs = v => asList(v).filter(m => m && m != NULL_MAC);

function band(sid) {
	return uci.get('wireless', uci.get('wireless', sid, 'device'), 'band') || '';
}

function ifaceLabel(s, runtime) {
	return '%s (%s, %s)'.format(s.ssid || '?', band(s['.name']) || s.device, runtime[s['.name']] || '?');
}

/* short "SSID band" list for grid cells */
function ifaceList(sids) {
	return asList(sids).map(i => '%s %s'.format(uci.get('wireless', i, 'ssid') || i, band(i))).join(', ');
}

/* VLAN sub-interfaces are named "<ifname>-<vlan name>" and must fit IFNAMSIZ */
function maxNameLen(sids, runtime) {
	return Math.min(10, ...asList(sids).map(i => IFNAMSIZ - 1 - (runtime[i] || 'phy0-ap0').length));
}

/* runtime ifname of each wifi-iface section: explicit option or what netifd assigned */
function runtimeIfnames(wifiNets) {
	const m = {};
	for (const s of apIfaces())
		if (s.ifname) m[s['.name']] = s.ifname;
	for (const n of wifiNets)
		if (n.sid && !m[n.sid] && n.getIfname())
			m[n.sid] = n.getIfname();
	return m;
}

/* ---------- subnet math for the wizard ---------- */

function parseCidr(v) {
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(v || '');
	if (!m || !m.slice(1, 5).every(x => +x <= 255) || +m[5] < 8 || +m[5] > 30)
		return null;
	const ip = m.slice(1, 5).reduce((a, o) => a * 256 + +o, 0);
	const mask = (~0 << (32 - m[5])) >>> 0;
	return { ip, mask, net: (ip & mask) >>> 0 };
}

function usedCidrs() {
	const out = [];
	for (const s of uci.sections('network', 'interface'))
		for (const a of asList(s.ipaddr))
			if (a.indexOf('/') > 0)
				out.push(a);
			else if (s.netmask)
				out.push(a + '/' + s.netmask.split('.').reduce((c, o) => c + (+o).toString(2).replace(/0/g, '').length, 0));
	return out;
}

function overlaps(a, b) {
	const m = (a.mask & b.mask) >>> 0;
	return ((a.net & m) >>> 0) == ((b.net & m) >>> 0);
}

/* ---------- "Add network" wizard: bridge + interface + DHCP + firewall zone + wifi-vlan ---------- */

function addNetworkWizard(runtime) {
	const ifaces = apIfaces();
	const usedVids = vlanSections().map(s => +s.vid);
	const hasLan = uci.sections('firewall', 'zone').some(z => z.name == 'lan');
	let nextVid = 10;
	while (usedVids.indexOf(nextVid) >= 0) nextVid += 10;

	const checkbox = (checked, value) =>
		/* E() treats any 'checked' key as ticked, so only add it when wanted */
		E('input', Object.assign({ 'type': 'checkbox', 'value': value || '' }, checked ? { 'checked': 'checked' } : {}));

	const f = {
		name: E('input', { 'class': 'cbi-input-text', 'placeholder': 'e.g. kids', 'maxlength': 10 }),
		vid: E('input', { 'class': 'cbi-input-text', 'type': 'number', 'min': 1, 'max': 4094, 'value': nextVid }),
		cidr: E('input', { 'class': 'cbi-input-text', 'value': '192.168.%d.1/24'.format(nextVid % 256) }),
		inet: checkbox(true),
		fromLan: checkbox(hasLan),
		ssids: ifaces.map(s => E('label', { 'style': 'display:block' }, [
			/* only pre-tick SSIDs already doing PPSK */
			checkbox(+s.dynamic_vlan > 0, s['.name']), ' ', ifaceLabel(s, runtime)
		]))
	};
	f.vid.addEventListener('input', () => {
		if (!f.cidr.dataset.touched) f.cidr.value = '192.168.%d.1/24'.format((+f.vid.value || 0) % 256);
	});
	f.cidr.addEventListener('input', () => f.cidr.dataset.touched = 1);

	const err = E('div', { 'class': 'alert-message warning', 'style': 'display:none' });
	const row = (label, el, help) => E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, label),
		E('div', { 'class': 'cbi-value-field' }, [ el, help ? E('div', { 'class': 'cbi-value-description' }, help) : '' ])
	]);

	const create = () => {
		const name = f.name.value.trim(), vid = +f.vid.value, cidr = f.cidr.value.trim();
		const sel = f.ssids.map(l => l.firstChild).filter(c => c.checked).map(c => c.value);
		const fail = m => { err.style.display = ''; err.textContent = m; };
		const max = maxNameLen(sel, runtime);
		const net = parseCidr(cidr);

		if (!sel.length) return fail(_('Select at least one Wi-Fi network.'));
		if (!/^[a-z][a-z0-9]*$/.test(name)) return fail(_('Name: lowercase letters and digits, starting with a letter.'));
		if (name.length > max) return fail(_('Name too long for the selected Wi-Fi interfaces (max %d characters).').format(max));
		if (uci.get('network', name) || uci.get('network', 'br_' + name) || uci.get('firewall', 'z_' + name) ||
		    uci.sections('firewall', 'zone').some(z => z.name == name))
			return fail(_('A network or zone with this name already exists.'));
		if (!(vid >= 1 && vid <= 4094) || usedVids.indexOf(vid) >= 0) return fail(_('VLAN ID invalid or already used.'));
		if (!net) return fail(_('Router address must look like 192.168.60.1/24.'));
		const host = (net.ip & ~net.mask) >>> 0;
		if (host == 0 || host == (~net.mask >>> 0)) return fail(_('Router address cannot be the network or broadcast address.'));
		const clash = usedCidrs().find(c => parseCidr(c) && overlaps(parseCidr(c), net));
		if (clash) return fail(_('Subnet overlaps with existing %s.').format(clash));

		const add = (conf, type, sid, opts) => {
			uci.add(conf, type, sid);
			for (const k in opts) uci.set(conf, sid, k, opts[k]);
		};

		add('network', 'device', 'br_' + name, { name: 'br-' + name, type: 'bridge', bridge_empty: '1' });
		add('network', 'interface', name, { device: 'br-' + name, proto: 'static', ipaddr: cidr });
		add('dhcp', 'dhcp', name, { interface: name, start: '100', limit: '150', leasetime: '12h', dhcpv4: 'server' });
		add('firewall', 'zone', 'z_' + name, { name, network: [ name ], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' });
		add('firewall', 'rule', 'r_%s_dhcp'.format(name),
			{ name: 'Allow-DHCP-' + name, src: name, proto: 'udp', dest_port: '67-68', target: 'ACCEPT' });
		add('firewall', 'rule', 'r_%s_dns'.format(name),
			{ name: 'Allow-DNS-' + name, src: name, proto: 'tcp udp', dest_port: '53', target: 'ACCEPT' });
		if (f.inet.checked)
			add('firewall', 'forwarding', 'fwd_%s_wan'.format(name), { src: name, dest: 'wan' });
		if (f.fromLan.checked)
			add('firewall', 'forwarding', 'fwd_lan_' + name, { src: 'lan', dest: name });
		add('wireless', 'wifi-vlan', 'vl_' + name, { name, vid: String(vid), network: [ name ], iface: sel });
		for (const sid of sel)
			uci.set('wireless', sid, 'dynamic_vlan', '1');

		ui.hideModal();
		return uci.save().then(() => window.location.reload());
	};

	ui.showModal(_('Add PPSK network'), [
		E('p', _('Creates an isolated network for one Wi-Fi password: a bridge, an interface with DHCP, a firewall zone (the router only answers DHCP and DNS, devices cannot reach each other through the router), and the Wi-Fi VLAN mapping. Existing networks are not changed.')),
		err,
		row(_('Name'), f.name, _('Lowercase letters/digits. Used for the interface, bridge and firewall zone.')),
		row(_('VLAN ID'), f.vid, _('Internal tag that links the password to this network (1-4094).')),
		row(_('Router address'), f.cidr, _('Router IP and prefix of the new subnet, e.g. 192.168.60.1/24.')),
		row(_('Internet access'), f.inet, _('Allow forwarding to WAN.')),
		hasLan ? row(_('Reachable from LAN'), f.fromLan, _('Devices on the main LAN may open connections into this network.')) : '',
		row(_('Wi-Fi networks'), E('div', f.ssids), _('SSIDs that should offer this network.')),
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
			E('button', { 'class': 'btn cbi-button-positive', 'click': ui.createHandlerFn(this, create) }, _('Create'))
		])
	]);
}

/* ---------- view ---------- */

return view.extend({
	load() {
		return Promise.all([
			uci.load([ 'wireless', 'network', 'firewall', 'dhcp' ]),
			network.getWifiNetworks().catch(() => []),
			callHostHints().catch(() => ({}))
		]);
	},

	/* rows of connected clients per PPSK SSID, in a stable order */
	renderClients(runtime, hints, refresh) {
		const jobs = [];

		for (const s of apIfaces()) {
			const ifn = runtime[s['.name']];
			const vlans = vlanSections().filter(v => v.name && v.vid && asList(v.iface).indexOf(s['.name']) >= 0);
			if (!ifn || !vlans.length) continue;

			const targets = vlans.map(v => [ ifn + '-' + v.name, '%s (VLAN %s)'.format(v.name, v.vid) ]);
			targets.push([ ifn, _('SSID default network (%s)').format(asList(s.network).join(', ') || '-') ]);

			for (const [ dev, label ] of targets)
				jobs.push(callAssoc(dev).catch(() => []).then(list => list.map(c => {
					const h = hints[c.mac.toUpperCase()] || {};
					return [
						'%s %s'.format(s.ssid || '?', band(s['.name'])),
						label,
						E('span', { 'title': c.mac }, h.name || c.mac),
						(h.ipaddrs || [])[0] || '-',
						'%d dBm'.format(c.signal),
						E('button', {
							'class': 'btn cbi-button-negative',
							'title': _('Disconnect this client (it may reconnect after 10 s)'),
							'click': ui.createHandlerFn(this, () => kickClient(ifn, c.mac).then(refresh))
						}, _('Kick'))
					];
				})));
		}

		return Promise.all(jobs).then(lists => [].concat(...lists));
	},

	/* SSIDs used for PPSK with WPA3 / dynamic VLAN problems, plus dangling references */
	renderChecks(runtime) {
		const used = new Set();
		for (const x of vlanSections().concat(stationSections()))
			asList(x.iface).forEach(i => used.add(i));

		const bad = t => E('span', { 'style': 'color:#c00' }, t);
		const items = [];

		for (const i of apIfaces()) {
			const sid = i['.name'];
			if (!used.has(sid)) continue;
			const enc = i.encryption || '';
			const isPsk = /^psk/.test(enc) && !/sae/.test(enc);
			const problems = [];
			if (/sae/.test(enc))
				problems.push(_('uses WPA3 (%s): WPA3 can only check one of the passwords, the others will be rejected').format(enc));
			else if (!isPsk)
				problems.push(_('encryption "%s" does not use a pre-shared key').format(enc || 'none'));
			if (!(+i.dynamic_vlan > 0))
				problems.push(_('dynamic VLAN is off, passwords will not be put into their networks'));

			/* switching to WPA2 needs an SSID key; never invent one */
			const canFix = isPsk || /sae/.test(enc) || i.key;
			items.push(E('li', {}, [
				E('strong', {}, ifaceLabel(i, runtime)), ': ',
				problems.length ? bad(problems.join('; ')) : E('span', { 'style': 'color:#080' }, _('OK (WPA2, dynamic VLAN on)')),
				problems.length && canFix ? [ ' ', E('button', {
					'class': 'btn cbi-button-action',
					'click': ui.createHandlerFn(this, () => {
						if (!isPsk) {
							uci.set('wireless', sid, 'encryption', 'psk2+ccmp');
							uci.set('wireless', sid, 'ieee80211w', '1');
						}
						uci.set('wireless', sid, 'dynamic_vlan', '1');
						return uci.save().then(() => window.location.reload());
					})
				}, _('Fix (WPA2 + dynamic VLAN)')) ] : ''
			]));
		}

		/* passwords pointing at a VLAN that is not offered on their SSID drop clients into nowhere */
		for (const st of stationSections()) {
			const missing = asList(st.iface).filter(i =>
				!vlanSections().some(v => v.vid == st.vid && asList(v.iface).indexOf(i) >= 0));
			if (st.vid && missing.length)
				items.push(E('li', {}, [ E('strong', {}, st.description || st['.name']), ': ',
					bad(_('points to VLAN %s, which is not set up on %s').format(st.vid, ifaceList(missing))) ]));
		}
		for (const v of vlanSections()) {
			const n = asList(v.network)[0];
			if (n && !uci.get('network', n))
				items.push(E('li', {}, [ E('strong', {}, v.name || v['.name']), ': ',
					bad(_('network "%s" does not exist').format(n)) ]));
		}

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', _('Wi-Fi networks using PPSK')),
			items.length ? E('ul', items) : E('em', _('No Wi-Fi network has PPSK networks or passwords yet.'))
		]);
	},

	render([ , wifiNets, hints ]) {
		const runtime = runtimeIfnames(wifiNets);
		const m = new form.Map('wireless', _('Wi-Fi PPSK'),
			_('Private pre-shared keys: one Wi-Fi name, several passwords. The password a device uses decides which network (VLAN) it lands in.'));
		let s, o;

		const ifaceOption = (section) => {
			const o = section.option(form.MultiValue, 'iface', _('Wi-Fi networks'));
			o.rmempty = false;
			for (const i of apIfaces()) o.value(i['.name'], ifaceLabel(i, runtime));
			o.textvalue = function(sid) { return ifaceList(this.cfgvalue(sid)); };
			return o;
		};

		/* --- VLAN networks --- */
		s = m.section(form.GridSection, 'wifi-vlan', _('Networks'),
			_('Each network is a VLAN that a password can point to. "Add network…" creates the matching interface, DHCP and firewall zone for you.'));
		s.anonymous = true;
		s.addremove = true;
		s.nodescriptions = true;
		s.modaltitle = _('Edit PPSK network');
		s.renderSectionAdd = function(extra_class) {
			const el = form.GridSection.prototype.renderSectionAdd.apply(this, [ extra_class ]);
			el.appendChild(E('button', {
				'class': 'cbi-button cbi-button-add', 'style': 'margin-left:.5em',
				'title': _('Create network, DHCP, firewall zone and VLAN in one step'),
				'click': ui.createHandlerFn(this, () => addNetworkWizard(runtime))
			}, _('Add network…')));
			return el;
		};

		o = s.option(form.Value, 'name', _('Name'));
		o.rmempty = false;
		o.validate = function(sid, v) {
			if (!/^[a-z0-9_]+$/i.test(v || '')) return _('Letters, digits and _ only');
			const max = maxNameLen(this.section.formvalue(sid, 'iface'), runtime);
			return v.length <= max || _('Too long for the selected Wi-Fi interfaces (max %d characters)').format(max);
		};

		o = s.option(form.Value, 'vid', _('VLAN ID'));
		o.rmempty = false;
		o.datatype = 'range(1,4094)';
		o.validate = (sid, v) => !vlanSections().some(x => x['.name'] != sid && x.vid == v) || _('VLAN ID already used');

		o = s.option(form.ListValue, 'network', _('Network'));
		o.rmempty = false;
		for (const i of uci.sections('network', 'interface'))
			if (i['.name'] != 'loopback') o.value(i['.name']);
		o.cfgvalue = sid => asList(uci.get('wireless', sid, 'network'))[0];
		o.write = (sid, v) => uci.set('wireless', sid, 'network', [ v ]);
		o.textvalue = function(sid) {
			const n = this.cfgvalue(sid);
			const ip = asList(uci.get('network', n, 'ipaddr'))[0];
			return ip ? '%s (%s)'.format(n, ip) : n;
		};

		o = ifaceOption(s);
		o.write = (sid, v) => {
			uci.set('wireless', sid, 'iface', asList(v));
			for (const i of asList(v)) uci.set('wireless', i, 'dynamic_vlan', '1');
		};

		/* --- passwords --- */
		s = m.section(form.GridSection, 'wifi-station', _('Passwords'),
			_('Each password puts the device into the selected network. Changing or deleting a password does not disconnect devices that are already connected; use "Kick" below.'));
		s.anonymous = true;
		s.addremove = true;
		s.nodescriptions = true;
		s.modaltitle = _('Edit password');

		o = s.option(form.Value, 'description', _('Label'));
		o.placeholder = _('e.g. Kids tablets');

		o = s.option(form.Value, 'key', _('Password'));
		o.password = true;
		o.rmempty = false;
		o.textvalue = () => '••••••••';
		o.validate = function(sid, v) {
			if (!v) return _('Required');
			if (!(v.length >= 8 && v.length <= 63) && !/^[0-9a-fA-F]{64}$/.test(v))
				return _('8-63 characters (or 64 hex digits)');
			const ifs = asList(this.section.formvalue(sid, 'iface'));
			const macs = realMacs(this.section.formvalue(sid, 'mac'));
			/* same password twice is only unambiguous when the entries are bound to different devices */
			for (const x of stationSections()) {
				if (x['.name'] == sid || x.key != v || !asList(x.iface).some(i => ifs.indexOf(i) >= 0)) continue;
				const xm = realMacs(x.mac);
				if (!macs.length || !xm.length || macs.some(a => xm.indexOf(a) >= 0))
					return _('Another password entry on the same Wi-Fi already uses this password');
			}
			/* the SSID's own password is fine when bound to specific devices (moves known MACs into a VLAN) */
			if (!macs.length && ifs.some(i => uci.get('wireless', i, 'key') == v))
				return _('This is the main password of that Wi-Fi network');
			return true;
		};

		o = s.option(form.ListValue, 'vid', _('Network'));
		o.rmempty = false;
		for (const v of vlanSections())
			if (v.vid) o.value(v.vid, '%s (VLAN %s)'.format(v.name || v['.name'], v.vid));
		o.textvalue = function(sid) {
			const vid = this.cfgvalue(sid);
			const v = vlanSections().find(x => x.vid == vid);
			return v ? '%s (VLAN %s)'.format(v.name || v['.name'], vid) : _('VLAN %s (missing)').format(vid);
		};

		ifaceOption(s);

		o = s.option(form.DynamicList, 'mac', _('Only for devices'),
			_('Optional: restrict this password to these MAC addresses. Empty = any device.'));
		o.datatype = 'macaddr';
		o.modalonly = true;
		o.cfgvalue = sid => realMacs(uci.get('wireless', sid, 'mac'));

		return m.render().then(mapEl => {
			const tbl = E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, _('Wi-Fi')),
					E('th', { 'class': 'th' }, _('Network')),
					E('th', { 'class': 'th' }, _('Device')),
					E('th', { 'class': 'th' }, _('IP address')),
					E('th', { 'class': 'th' }, _('Signal')),
					E('th', { 'class': 'th cbi-section-actions' }, '')
				])
			]);

			const refresh = () => callHostHints().catch(() => hints).then(h =>
				this.renderClients(runtime, h, refresh).then(rows =>
					cbi_update_table(tbl, rows, E('em', _('No devices connected to PPSK networks.')))));

			poll.add(refresh, 5);
			refresh();

			mapEl.insertBefore(this.renderChecks(runtime), mapEl.querySelector('.cbi-section'));
			mapEl.appendChild(E('div', { 'class': 'cbi-section' }, [ E('h3', _('Connected devices')), tbl ]));
			return mapEl;
		});
	}
});
