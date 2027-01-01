package com.oshri.multihotspot.rc32

import com.oshri.multihotspot.model.Ipv4
import org.json.JSONArray
import org.json.JSONObject

/*
 * What SegAP reads from a HaLowRouter (RC32) board: its /api/status, /api/clients and /api/fwup answers. The same
 * status JSON also comes from the board's serial console ("status"). Every key is optional: firmware versions differ,
 * and a missing key must never make a whole answer unreadable.
 */

/** One network the RC32 serves itself (lans[]): its Ethernet, Wi-Fi AP, HaLow or USB LAN. */
data class Rc32Lan(val iface: String, val up: Boolean, val ip: String, val mask: String) {
    /** "192.168.150.0/24", or null if ip/mask aren't a valid address and netmask. */
    val cidr: String?
        get() {
            val a = Ipv4.parse(ip) ?: return null
            val p = maskPrefix(mask) ?: return null
            return "${Ipv4.format(Ipv4.network(a, p))}/$p"
        }
}

/** One of the RC32's uplinks (uplinks[]): where its own internet comes from. */
data class Rc32Uplink(val iface: String, val state: String, val active: Boolean, val ip: String)

/** The board's USB adapter (usb{}): its mode and, in "wan" (uplink) mode, the address the phone gave it. */
data class Rc32Usb(
    /** "off", "lan" or "wan" (USB uplink, the phone is the router). */
    val mode: String,
    val link: Boolean,
    /** lan mode: the RC32's address on its USB LAN; wan mode: its uplink address ("0.0.0.0" without one). */
    val ip: String,
    val mask: String,
    val gw: String,
    /** MAC of the phone's side of the link. */
    val hostMac: String,
    /** "maintenance" / "safe_mode" while USB networking is paused (a flashing or safe-mode boot), else "". */
    val paused: String,
    val error: String,
    /** wan mode: the phone may open the RC32's pages over the uplink; null = not reported. */
    val wanAdmin: Boolean?,
    /** The RC32's own default USB LAN address (192.168.N.1), whatever the mode. */
    val lanDefault: String,
    /** A board that runs SegAP itself: the internet it gives over the cable: "on", "off", "stopped" or "none"; else "". */
    val internet: String = "",
    /** The same board: something its owner should know ("No internet over USB while SegAP is stopped"), or "". */
    val notice: String = "",
    /** The same board: the connected device may switch between LAN and WAN; null = not reported. */
    val hostMaySwitch: Boolean? = null,
)

/** A station of the RC32's HaLow access point (halow.clients[]), as the access point hears it. */
data class Rc32HalowSta(
    /** "AA:BB:..": the station's HaLow MAC (a HaLowRouter unit's: its WAN MAC). */
    val mac: String,
    /** dBm; null when unknown. */
    val rssi: Int?,
    val lastSeenMs: Long?,
)

/** A peer of the RC32's HaLow mesh link (halow.peers[]), as this RC32 hears it. */
data class Rc32MeshPeer(
    val mac: String,
    /** dBm, averaged by the radio; null when unknown. */
    val rssi: Int?,
    /** Frames sent to the peer that were acknowledged / that failed, since the link came up. */
    val txOk: Long?,
    val txFail: Long?,
)

data class Rc32Halow(
    /** off, ap, sta, mesh_gw or mesh_point. */
    val mode: String,
    val started: Boolean,
    val connected: Boolean,
    val ssid: String,
    val region: String,
    val ip: String,
    /** Station mode: signal of the access point; null when unknown. */
    val rssi: Int?,
    val channel: Int?,
    /** Channel width in MHz. */
    val bw: Int?,
    /** Access point: the associated stations, each with its signal. */
    val clients: List<Rc32HalowSta> = emptyList(),
    /** Mesh: the peers, each with its signal. */
    val meshPeers: List<Rc32MeshPeer> = emptyList(),
    /** Station mode: the access point's MAC; access point: its own. "" when not reported. */
    val bssid: String = "",
) {
    /** Access point: associated stations. */
    val stations: Int get() = clients.size

    /** Mesh: peers. */
    val peers: Int get() = meshPeers.size

    /** The access point's reading of station [mac], null if it isn't one or the signal is unknown. */
    fun clientRssi(mac: String): Int? = clients.firstOrNull { it.mac.equals(mac, ignoreCase = true) }?.rssi

    /** This RC32's reading of mesh peer [mac], null if it isn't one or the signal is unknown. */
    fun peerRssi(mac: String): Int? = meshPeers.firstOrNull { it.mac.equals(mac, ignoreCase = true) }?.rssi
}

data class Rc32Wifi(
    /** off, ap, sta or apsta. */
    val mode: String,
    val apSsid: String,
    val apClients: Int,
    val staSsid: String,
    val staConnected: Boolean,
)

/** /api/status (or the console's "status"), the parts SegAP shows or acts on. */
data class Rc32Status(
    val fw: String,
    val hostname: String,
    val board: String,
    val uptimeS: Long,
    /** The factory STA MAC "AA:BB:..." (= the USB serial); "" on firmware before 1.6. */
    val mac: String,
    /** The admin password is still "admin"; null = this firmware doesn't say. */
    val defaultPass: Boolean?,
    /** USB modes this board's firmware allows; null = not reported (firmware without the USB uplink mode). */
    val usbModes: List<String>?,
    val halowModes: List<String>,
    /** HaLow regions this board may use; null = any. */
    val regions: List<String>?,
    /** The uplink in use: eth, wifi, halow, usb or none. */
    val wanIface: String,
    val usb: Rc32Usb,
    val halow: Rc32Halow,
    val wifi: Rc32Wifi,
    val uplinks: List<Rc32Uplink>,
    val lans: List<Rc32Lan>,
    /** Signed management (HaLowRouter 1.9, sys.caps.mgmt); null on firmware without it. */
    val mgmt: Rc32Mgmt? = null,
    /** sys.kind: "linux" for a board that runs SegAP itself ([LinuxBoard]), "" for HaLowRouter. */
    val kind: String = "",
) {
    val usbMode: String get() = usb.mode

    /** The firmware has the USB uplink mode ("wan"): the phone can be this RC32's router. */
    val supportsUplinkMode: Boolean get() = usbModes?.contains("wan") == true

    /** USB networking is paused: the board booted for flashing, or in safe mode. */
    val paused: Boolean get() = usb.paused.isNotEmpty()

    /**
     * Subnets of the networks the RC32 serves that are up, for "Networks behind the RC32". Never its USB LAN: in lan
     * mode that is the link itself, and a route for it via the RC32 would replace the phone's own connected route.
     */
    fun lanSubnets(): List<String> = lans.filter { it.iface != "usb" && it.up }.mapNotNull { it.cidr }.distinct()

    companion object {
        /**
         * Reads a status answer; null if it isn't HaLowRouter's (no sys.fw or no usb object): a console probe of an
         * unknown ESP32 board, or an answer cut short.
         */
        fun parse(o: JSONObject): Rc32Status? {
            val sys = o.optJSONObject("sys") ?: return null
            val fw = sys.optString("fw", "").takeIf { it.isNotBlank() } ?: return null
            val u = o.optJSONObject("usb") ?: return null
            val caps = sys.optJSONObject("caps")
            val h = o.optJSONObject("halow") ?: JSONObject()
            val w = o.optJSONObject("wifi") ?: JSONObject()
            val wan = o.optJSONObject("wan")
            return Rc32Status(
                fw = fw,
                hostname = sys.optString("hostname", ""),
                board = sys.optString("board", ""),
                uptimeS = sys.optLong("uptime", 0),
                mac = sys.optString("mac", ""),
                defaultPass = if (sys.has("default_pass")) sys.optBoolean("default_pass") else null,
                usbModes = caps?.optJSONArray("usb_modes")?.let { strings(it) },
                halowModes = caps?.optJSONArray("halow_modes")?.let { strings(it) } ?: emptyList(),
                regions = caps?.optJSONArray("regions")?.let { strings(it) },
                wanIface = wan?.optString("iface", "") ?: "",
                usb = Rc32Usb(
                    mode = u.optString("mode", "off"), link = u.optBoolean("link"),
                    ip = u.optString("ip", ""), mask = u.optString("mask", ""), gw = u.optString("gw", ""),
                    hostMac = u.optString("host_mac", ""), paused = u.optString("paused", ""),
                    error = u.optString("error", ""),
                    wanAdmin = if (u.has("wan_admin")) u.optBoolean("wan_admin") else null,
                    lanDefault = u.optString("lan_default", ""),
                    internet = u.optString("internet", ""), notice = u.optString("notice", ""),
                    // (may_switch: the same in the first version of the boards' console.)
                    hostMaySwitch = u.opt("host_may_switch") as? Boolean ?: u.opt("may_switch") as? Boolean,
                ),
                halow = Rc32Halow(
                    mode = h.optString("mode", "off"), started = h.optBoolean("started"),
                    connected = h.optBoolean("connected"), ssid = h.optString("ssid", ""),
                    region = h.optString("region", ""), ip = h.optString("ip", ""),
                    rssi = optInt(h, "rssi"), channel = optInt(h, "channel"), bw = optInt(h, "bw"),
                    clients = objects(h.optJSONArray("clients")).map {
                        Rc32HalowSta(it.optString("mac", ""), optInt(it, "rssi"), optLong(it, "last_seen_ms"))
                    },
                    meshPeers = objects(h.optJSONArray("peers")).map {
                        Rc32MeshPeer(it.optString("mac", ""), optInt(it, "rssi"), optLong(it, "tx_ok"), optLong(it, "tx_fail"))
                    },
                    bssid = h.optString("bssid", ""),
                ),
                wifi = Rc32Wifi(
                    mode = w.optString("mode", "off"), apSsid = w.optString("ap_ssid", ""),
                    apClients = w.optJSONArray("clients")?.length() ?: 0,
                    staSsid = w.optString("sta_ssid", ""), staConnected = w.optBoolean("sta_connected"),
                ),
                uplinks = objects(o.optJSONArray("uplinks")).map {
                    Rc32Uplink(it.optString("iface", ""), it.optString("state", ""), it.optBoolean("active"), it.optString("ip", ""))
                },
                lans = objects(o.optJSONArray("lans")).map {
                    Rc32Lan(it.optString("iface", ""), it.optBoolean("up"), it.optString("ip", ""), it.optString("mask", ""))
                },
                mgmt = caps?.optJSONObject("mgmt")?.let { m ->
                    val st = sys.optJSONObject("mgmt")
                    Rc32Mgmt(
                        mask = m.optBoolean("mask"),
                        paired = st?.takeIf { it.has("paired") }?.optBoolean("paired"),
                        kid = st?.optString("kid", "")?.takeIf { it.isNotBlank() },
                        fm = factoryMac(st?.opt("fm")),
                    )
                },
                kind = sys.optString("kind", ""),
            )
        }

        fun parse(text: String): Rc32Status? = runCatching { parse(JSONObject(text)) }.getOrNull()
    }
}

/**
 * Signed management on the board (HaLowRouter 1.9, docs/MGMT.md §10): [mask] = it masks its secrets in GET
 * /api/config ("" with *_set flags; "" on POST keeps them; open networks are explicit); [paired], [kid] and its
 * factory MAC [fm] ("0E:5E:A1:00:00:42") from sys.mgmt (null: not reported).
 */
data class Rc32Mgmt(val mask: Boolean, val paired: Boolean?, val kid: String?, val fm: String? = null)

/** A HaLowRouter unit's signed management (HaLowRouter 1.9), as far as SegAP can tell. */
enum class MgmtState {
    /** Firmware before 1.9: no signed management (the server can only read it, or use remote admin). */
    NONE,
    /** 1.9, not paired with a management server yet. */
    CAPABLE,
    PAIRED,
}

/**
 * A unit's signed management for the screens: [state], and its factory MAC [fm] (how the management server knows it;
 * null when the unit doesn't share it). SegAP holds no keys: managing it is the server's business.
 */
data class UnitMgmt(val state: MgmtState, val fm: String?)

/**
 * [unit]'s signed management: from its own status ([status], an RC32 on the phone's USB: authoritative) when there
 * is one, else from what its record in /api/clients says (`mg`, `fm`); [fallbackFm] (an RC32's serial, its factory
 * MAC) when neither gives the factory MAC. null: nothing known (no record says, firmware before 1.9 shares nothing).
 */
fun unitMgmt(unit: Rc32Unit?, status: Rc32Status?, fallbackFm: String? = null): UnitMgmt? {
    val m = status?.mgmt
    val fm = m?.fm ?: unit?.fm ?: factoryMac(fallbackFm)
    val fromRecord = when (unit?.mg) {
        2 -> MgmtState.PAIRED
        1 -> MgmtState.CAPABLE
        0 -> MgmtState.NONE
        else -> null
    }
    val state = when {
        m?.paired == true -> MgmtState.PAIRED
        m?.paired == false -> MgmtState.CAPABLE
        m != null -> fromRecord?.takeIf { it != MgmtState.NONE } ?: MgmtState.CAPABLE
        fromRecord != null -> fromRecord
        // A status without caps.mgmt: firmware before 1.9.
        status != null -> MgmtState.NONE
        else -> return null
    }
    return UnitMgmt(state, fm)
}

/** A factory MAC as the management server writes it ("0E:5E:A1:00:00:42"), from 12 hex digits with or without separators. */
fun factoryMac(v: Any?): String? {
    val hex = (v as? String)?.filter { it != ':' && it != '-' }?.takeIf { it.length == 12 && it.all { c -> c.isDigit() || c.lowercaseChar() in 'a'..'f' } }
        ?: return null
    return hex.uppercase().chunked(2).joinToString(":")
}

/** A HaLowRouter unit in the HaLow network (/api/clients units[]); index 0 is the one asked. */
data class Rc32Unit(
    val name: String,
    val ip: String,
    val mac: String,
    val parent: String,
    val fw: String,
    val self: Boolean,
    val ageS: Long?,
    /**
     * The link up to its parent (its uplink), as this unit measures it; null = unknown (older firmware, or not
     * measured). [upRssi]: its own reading of its parent (HaLow station of its access point, mesh point of its peer,
     * Wi-Fi station), null for wired uplinks. [upRttMs]/[upLoss]: its ping to its gateway (0 ms is valid; loss 0..100
     * over the last probes, 100 = no reply). [upAgeS]: how old those readings are.
     */
    val upRssi: Int? = null,
    val upRttMs: Int? = null,
    val upLoss: Int? = null,
    val upAgeS: Long? = null,
    /** HaLowRouter 1.9: its factory MAC ("0E:5E:A1:00:00:42"), null when not shared. */
    val fm: String? = null,
    /** HaLowRouter 1.9: its signed management, 0 not capable, 1 capable, 2 paired; null when not shared. */
    val mg: Int? = null,
)

/** A device somewhere in the HaLow network, as one RC32 sees it (/api/clients devices[]). */
data class Rc32Device(
    /** "AA:BB:..". */
    val mac: String,
    val ip: String?,
    /** eth, wifi, halow or usb: how it is attached to [unit]. */
    val iface: String,
    val host: String?,
    val rssi: Int?,
    /** Name of the unit it is attached to. */
    val unit: String,
    /** "router" (another HaLowRouter unit's uplink) or "client". */
    val kind: String,
    val active: Boolean,
    val lastSeenS: Long?,
    /** In the asked RC32's own registry (fresher than what other units report). */
    val local: Boolean,
    /** [unit]'s ping to it: round trip in ms (0 is valid) and loss 0..100 (100 = no reply); null = unknown. */
    val rttMs: Int? = null,
    val loss: Int? = null,
)

/**
 * Of two entries for one device (same MAC) from the RC32s' lists, whether this one is the better: an active one over
 * one that isn't (a device that moved to another unit is listed by its old unit for up to 2 h, inactive), then the
 * entry of the unit it is attached to over another board's copy of it, then the freshest.
 */
fun Rc32Device.betterThan(o: Rc32Device): Boolean {
    if (active != o.active) return active
    if (unit == o.unit && local != o.local) return local
    return (lastSeenS ?: Long.MAX_VALUE) < (o.lastSeenS ?: Long.MAX_VALUE)
}

/** /api/clients: the whole HaLow network's devices, from one RC32's point of view. */
data class Rc32Clients(
    val self: String,
    val share: Boolean,
    val units: List<Rc32Unit>,
    val devices: List<Rc32Device>,
) {
    companion object {
        fun parse(o: JSONObject): Rc32Clients = Rc32Clients(
            self = o.optString("self", ""),
            share = o.optBoolean("share"),
            units = objects(o.optJSONArray("units")).map {
                Rc32Unit(
                    name = it.optString("name", ""), ip = it.optString("ip", ""), mac = it.optString("mac", ""),
                    parent = it.optString("parent", ""), fw = it.optString("fw", ""), self = it.optBoolean("self"),
                    ageS = optLong(it, "age_s"), upRssi = optInt(it, "up_rssi"), upRttMs = optInt(it, "up_rtt_ms"),
                    upLoss = optInt(it, "up_loss"), upAgeS = optLong(it, "up_age_s"),
                    fm = factoryMac(it.opt("fm")), mg = optInt(it, "mg")?.takeIf { m -> m in 0..2 },
                )
            },
            devices = objects(o.optJSONArray("devices")).mapNotNull {
                val mac = it.optString("mac", "").takeIf { m -> m.isNotBlank() } ?: return@mapNotNull null
                Rc32Device(
                    mac = mac, ip = optString(it, "ip"), iface = it.optString("iface", ""), host = optString(it, "host"),
                    rssi = optInt(it, "rssi"), unit = it.optString("unit", ""), kind = it.optString("kind", "client"),
                    active = it.optBoolean("active", true), lastSeenS = optLong(it, "last_seen_s"),
                    local = it.optBoolean("local"), rttMs = optInt(it, "rtt_ms"), loss = optInt(it, "loss"),
                )
            },
        )

        fun parse(text: String): Rc32Clients? = runCatching { parse(JSONObject(text)) }.getOrNull()
    }
}

/** /api/fwup: the RC32's online update from its GitHub releases. */
data class Rc32Fwup(
    val installed: String,
    /** idle, checking, downloading, flashing, rebooting or error. */
    val state: String,
    /** The newest release found by the last check ("" = not checked). */
    val latest: String,
    val newer: Boolean,
    val error: String,
    /** The version being installed, or "". */
    val installing: String,
    val done: Long,
    val total: Long,
) {
    companion object {
        fun parse(o: JSONObject) = Rc32Fwup(
            installed = o.optString("installed", ""), state = o.optString("state", ""),
            latest = o.optString("latest", ""), newer = o.optBoolean("newer"), error = o.optString("error", ""),
            installing = o.optString("installing", ""), done = o.optLong("done", 0), total = o.optLong("total", 0),
        )
    }
}

/** What a POST answered: {"ok":true,"msg":"saved","reboot":true}. */
data class PostResult(val ok: Boolean, val msg: String, val reboot: Boolean) {
    companion object {
        fun parse(o: JSONObject) = PostResult(o.optBoolean("ok", true), o.optString("msg", ""), o.optBoolean("reboot"))
    }
}

/** A dotted netmask as a prefix length; null unless its ones are contiguous. */
internal fun maskPrefix(mask: String): Int? {
    val m = Ipv4.parse(mask) ?: return null
    val p = java.lang.Long.bitCount(m)
    return p.takeIf { Ipv4.mask(it) == m }
}

private fun strings(a: JSONArray): List<String> = (0 until a.length()).mapNotNull { a.optString(it, "").takeIf { s -> s.isNotEmpty() } }

private fun objects(a: JSONArray?): List<JSONObject> = a?.let { (0 until it.length()).mapNotNull { i -> it.optJSONObject(i) } } ?: emptyList()

/** A number, or null when the key is missing or null (the firmware writes null for "unknown"). */
private fun optInt(o: JSONObject, key: String): Int? = if (o.isNull(key)) null else (o.opt(key) as? Number)?.toInt()

private fun optLong(o: JSONObject, key: String): Long? = if (o.isNull(key)) null else (o.opt(key) as? Number)?.toLong()

private fun optString(o: JSONObject, key: String): String? = if (o.isNull(key)) null else o.optString(key, "").takeIf { it.isNotEmpty() }
