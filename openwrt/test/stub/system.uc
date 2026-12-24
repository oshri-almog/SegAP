'use strict';
// Test only (check-luci.sh): procd's ubus object "system" (board, info), which LuCI's header reads. procd
// doesn't run in the container.
return {
	system: {
		board: {
			call: function() {
				return {
					kernel: '5.10.176', hostname: 'GL-MT1300', system: 'MediaTek MT7621 ver:1 eco:3',
					model: 'GL.iNet GL-MT1300 (container test)', board_name: 'glinet,gl-mt1300', rootfs_type: 'squashfs',
					release: { distribution: 'OpenWrt', version: '22.03.4', revision: 'r20123-38ccc47687',
						target: 'ramips/mt7621', description: 'OpenWrt 22.03.4 r20123-38ccc47687' }
				};
			}
		},
		info: {
			call: function() {
				return { localtime: time(), uptime: 1000, load: [ 0, 0, 0 ],
					memory: { total: 268435456, free: 134217728, shared: 0, buffered: 0, available: 140000000, cached: 0 },
					root: { total: 16000, free: 4000, used: 12000, avail: 4000 },
					tmp: { total: 120000, free: 119000, used: 1000, avail: 119000 },
					swap: { total: 0, free: 0 } };
			}
		}
	}
};
