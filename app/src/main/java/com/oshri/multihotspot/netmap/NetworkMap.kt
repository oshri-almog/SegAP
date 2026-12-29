package com.oshri.multihotspot.netmap

import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Client
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.rc32.LinuxBoardState
import com.oshri.multihotspot.rc32.Rc32Device
import com.oshri.multihotspot.rc32.Rc32State
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.Rc32Unit
import com.oshri.multihotspot.rc32.UnitMgmt
import com.oshri.multihotspot.rc32.betterThan
import com.oshri.multihotspot.rc32.unitMgmt

/*
 * The network map: every device SegAP knows of, in one tree with the phone at the top (under "Internet"). Below the
 * phone: the devices on its hotspot networks and the RC32s on its USB links; below each RC32, the HaLow network as
 * the RC32 reports it (/api/clients: HaLowRouter units, and each unit's end devices), the same tree as the Network
 * map of HaLowRouter's Clients page, seen from the phone.
 *
 * Pure: built from the app's state ([build]), laid out by [layoutMap]; the screen only draws it.
 */

enum class MapKind { INTERNET, PHONE, ROUTER, DEVICE }

/** How a node is attached to its parent. */
enum class MapConn(val label: String) {
    /** One of the phone's hotspot networks (named by [MapNode.connDetail]). */
    HOTSPOT("Wi-Fi"),
    USB("USB"),
    HALOW("HaLow"),
    HALOW_MESH("HaLow mesh"),
    /** An RC32's 2.4 GHz access point (or its station uplink). */
    WIFI("Wi-Fi 2.4 GHz"),
    ETHERNET("Ethernet"),
    /** The phone's own internet. */
    UPSTREAM("Internet"),
}

/** What colour a node's connection is drawn in; the screen turns it into a colour. */
sealed interface MapColor {
    /** The hotspot network at this index of the config's groups (the app's network colours). */
    data class Group(val index: Int) : MapColor
    /** The USB link at this index of the config's links (the app's link colours). */
    data class Link(val index: Int) : MapColor
    /** A connection inside the HaLow network (HaLowRouter's map colours). */
    data class Conn(val conn: MapConn) : MapColor
    data object Muted : MapColor
}

/** One of a node's addresses, e.g. ("Hotspot network Home", "192.168.43.1"). */
data class MapAddress(val label: String, val ip: String)

data class MapNode(
    /** Stable across refreshes: "inet", "phone", "unit:<name>", "link:<id>" (an RC32 that hasn't answered), "dev:<mac>". */
    val key: String,
    val kind: MapKind,
    /** What the map shows: a host name, or a stand-in ("Unknown device"). */
    val name: String,
    /** The device's own host name as reported, null if it gave none (what "Copy name" copies). */
    val hostname: String?,
    /** The address shown on the map: the one the phone reaches it at. */
    val ip: String?,
    /** Every address known for it, including [ip] (the phone's per network, an RC32's per network it serves). */
    val addresses: List<MapAddress> = emptyList(),
    val mac: String?,
    val parentKey: String?,
    /** The parent's name, for the list ("Connected through"). */
    val through: String?,
    val conn: MapConn?,
    /** The hotspot network's or USB link's name, or "upstream" when the parent is this node's own router. */
    val connDetail: String? = null,
    val color: MapColor = MapColor.Muted,
    val rssi: Int? = null,
    val active: Boolean = true,
    /** Seconds since the device was last seen (HaLow side), null = unknown or now. */
    val lastSeenS: Long? = null,
    /** HaLowRouter units: firmware version. */
    val fw: String? = null,
    /** An RC32 on one of the phone's USB links: its link (Manage RC32). */
    val linkId: String? = null,
    /** Something wrong with it worth saying ("Can't reach the RC32"). */
    val note: String? = null,
    /**
     * The edge to the parent goes the "wrong" way: the parent is this node's client in the HaLow network (the map is
     * rooted at the phone, so an RC32's own router can hang below it).
     */
    val upstream: Boolean = false,
    /**
     * How the edge to the parent is doing (round trip, signal at each end); null = nothing known. Its RSSIs are by
     * network role: on an [upstream] node, [LinkStatus.routerRssi] is the signal at this node.
     */
    val link: LinkStatus? = null,
    /** HaLowRouter units: their signed management (paired, can be paired) and factory MAC; null = not known. */
    val mgmt: UnitMgmt? = null,
    /** A board on one of the phone's USB links that runs SegAP itself ([fw] is SegAP's version), not a HaLowRouter unit. */
    val segapBoard: Boolean = false,
    /** [segapBoard]: what it is ("Raspberry Pi 4 Model B"). */
    val model: String? = null,
) {
    /** What runs on a router, with its version. */
    val firmware: String? get() = fw?.let { (if (segapBoard) "SegAP" else "HaLowRouter") + " $it" }

    /** "HaLow", "Wi-Fi · Home", "USB · RC32 DD60", "HaLow · upstream". */
    val connLabel: String
        get() = when (conn) {
            null -> ""
            MapConn.UPSTREAM -> connDetail ?: ""
            else -> listOfNotNull(conn.label, connDetail).joinToString(" · ")
        }

    val isRouter: Boolean get() = kind != MapKind.DEVICE
}

/**
 * A link between two units that the tree doesn't draw as an edge: both hang from elsewhere (two RC32s on the phone's
 * USB in one HaLow network, each under the phone). [childKey]'s unit connects through [parentKey]'s, over [conn]
 * (null: not known); [link] is that link's status by network roles, as on an edge (null: nothing known).
 */
data class CrossLink(val childKey: String, val parentKey: String, val conn: MapConn?, val link: LinkStatus?) {
    val color: MapColor get() = conn?.let { MapColor.Conn(it) } ?: MapColor.Muted
}

class NetworkMap(
    /** Parents before their children; Internet first, the phone second. */
    val nodes: List<MapNode>,
    /** Things the map can't show, e.g. "halow-router-dd60 doesn't share its devices list". */
    val notes: List<String> = emptyList(),
    /** The links between units that aren't edges of the tree, each once. */
    val crossLinks: List<CrossLink> = emptyList(),
) {
    private val byKey = nodes.associateBy { it.key }
    private val kids: Map<String, List<MapNode>> = nodes.filter { it.parentKey != null }.groupBy { it.parentKey!! }

    operator fun get(key: String): MapNode? = byKey[key]

    fun children(key: String): List<MapNode> = kids[key] ?: emptyList()

    /** The cross links [key] is at either end of. */
    fun crossLinksOf(key: String): List<CrossLink> = crossLinks.filter { it.childKey == key || it.parentKey == key }

    /** Everything but Internet, for the list. */
    val devices: List<MapNode> get() = nodes.filter { it.kind != MapKind.INTERNET }

    companion object {
        const val INTERNET = "inet"
        const val PHONE = "phone"

        /**
         * The map from the app's state: [config] (networks and USB links), the hotspot's [clients] and whether it
         * runs ([hotspotRunning]), the engine's [usb] status, what each link's RC32 last reported ([rc32]), and the
         * name of the phone's internet ([upstream], null = unknown). [gatewaysKnown]: the hotspot networks' gateway
         * addresses are SegAP's (root engine; with Shizuku Android picks them). [phoneName]: the phone's name.
         * [probes]: the phone's own pings of its neighbours ([LinkProber.results], by IP), as of [nowMs] (epoch ms);
         * one older than [PROBE_MAX_AGE_MS] counts as unknown. An RC32's signal and ping readings count as unknown
         * once its answer is older than [RC32_LINK_MAX_AGE_MS] ([Rc32State.clientsAt], [Rc32State.statusAt]). [linux]:
         * the links whose board runs SegAP itself, by link id, with what it said last (LinuxBoards.ofLinks).
         */
        fun build(
            config: HotspotConfig,
            clients: List<Client>,
            hotspotRunning: Boolean,
            gatewaysKnown: Boolean,
            usb: UsbStatus?,
            rc32: Map<String, Rc32State>,
            upstream: String?,
            phoneName: String,
            probes: Map<String, PingResult> = emptyMap(),
            nowMs: Long = System.currentTimeMillis(),
            linux: Map<String, LinuxBoardState?> = emptyMap(),
        ): NetworkMap = Builder(config, clients, hotspotRunning, gatewaysKnown, usb, rc32, upstream, phoneName, probes, nowMs, linux).build()

        /** A ping of the phone's older than this says nothing. */
        const val PROBE_MAX_AGE_MS = 15_000L

        /**
         * An RC32's answer older than this (the board stopped answering, or a call keeps failing) says nothing of its
         * links: the firmware itself forgets a reading 30 s after its last ping.
         */
        const val RC32_LINK_MAX_AGE_MS = 30_000L

        /**
         * What the phone pings while the map is open ([LinkProber]): its hotspot's devices and each USB link's RC32,
         * where it answers on the link (not a link waiting for its board, no_peer_*).
         */
        fun probeTargets(config: HotspotConfig, clients: List<Client>, usb: UsbStatus?): List<String> = buildList {
            clients.forEach { c -> c.ip?.let { add(it) } }
            config.usbLinks.filter { it.enabled }.forEach { l ->
                val s = usb?.link(l.id) ?: return@forEach
                if (s.up && s.reason?.startsWith("no_peer") != true) s.peer?.let { add(it) }
            }
        }.filter { Ipv4.parse(it) != null }.distinct()

        /** "rmnet_data0" (Qualcomm), "ccmni0" (MediaTek), "seth_lte9" (Unisoc) -> "Mobile data", "wlan0" -> "Wi-Fi"; other names as they are. */
        fun upstreamLabel(name: String?): String? {
            val n = name?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            // "v4-rmnet_data0": the same connection's IPv4 side on an IPv6-only network.
            val base = n.removePrefix("v4-")
            return when {
                base.startsWith("rmnet") || base.startsWith("ccmni") || base.startsWith("seth_") -> "Mobile data"
                n.startsWith("wlan") -> "Wi-Fi"
                n.startsWith("eth") -> "Ethernet"
                n.startsWith("tun") -> "VPN"
                else -> n
            }
        }

        /** An RC32's interface name ("eth", "wifi", "halow", "usb") as a connection. */
        internal fun connOf(iface: String, mesh: Boolean): MapConn? = when (iface) {
            "halow" -> if (mesh) MapConn.HALOW_MESH else MapConn.HALOW
            "eth" -> MapConn.ETHERNET
            "wifi" -> MapConn.WIFI
            "usb" -> MapConn.USB
            else -> null
        }

        private val IFACE_NAMES = mapOf("halow" to "HaLow", "wifi" to "Wi-Fi 2.4 GHz", "eth" to "Ethernet", "usb" to "USB")
    }

    private class Builder(
        val config: HotspotConfig,
        val clients: List<Client>,
        val hotspotRunning: Boolean,
        val gatewaysKnown: Boolean,
        val usb: UsbStatus?,
        val rc32: Map<String, Rc32State>,
        val upstream: String?,
        val phoneName: String,
        val probes: Map<String, PingResult>,
        val nowMs: Long,
        val linux: Map<String, LinuxBoardState?>,
    ) {
        val out = LinkedHashMap<String, MapNode>()
        val notes = mutableListOf<String>()
        val crossLinks = mutableListOf<CrossLink>()

        /**
         * A device entry, the link whose RC32 reported it, and whether its HaLow link is a mesh link. [ageS]: how old
         * that RC32's answer is, s (null: too old for its link values, which are left out of [d]).
         */
        /** [ageS]: how old the answer it came in is; null: too old to say anything of its link (stale). */
        class Seen(val linkId: String, val d: Rc32Device, val mesh: Boolean, val ageS: Long?) {
            /** Of two copies of one entry: one from a fresh answer over a stale one, then [betterThan]. */
            fun beats(o: Seen): Boolean = if ((ageS != null) != (o.ageS != null)) ageS != null else d.betterThan(o.d)
        }

        fun build(): NetworkMap {
            // The phone: its address in each network it serves (what its devices use as their router).
            val links = config.usbLinks.withIndex().filter { (_, l) -> l.enabled && usb?.link(l.id)?.up == true }
            val phoneAddrs = buildList {
                if (hotspotRunning && gatewaysKnown) config.groups.filter { it.enabled && it.gateway.isNotBlank() }
                    .forEach { add(MapAddress("Hotspot network ${it.name}", it.gateway)) }
                links.forEach { (_, l) -> usb?.link(l.id)?.ip?.let { add(MapAddress("USB link ${l.name}", it)) } }
            }
            val up = upstreamLabel(upstream)
            // Internet says where the phone's comes from, when the hotspot knows (it tracks it while it runs).
            add(MapNode(INTERNET, MapKind.INTERNET, "Internet", null, null, mac = null, parentKey = null, through = null, conn = null, connDetail = up))
            add(
                MapNode(
                    PHONE, MapKind.PHONE, phoneName, null, phoneAddrs.firstOrNull()?.ip, phoneAddrs, mac = null,
                    parentKey = INTERNET, through = null, conn = MapConn.UPSTREAM, connDetail = up,
                ),
            )

            // The hotspot's devices.
            clients.sortedWith(compareBy({ it.hostname == null }, { it.hostname?.lowercase() }, { it.mac })).forEach { c ->
                val gi = config.groups.indexOfFirst { it.id == c.groupId }
                add(
                    MapNode(
                        "dev:${c.mac.lowercase()}", MapKind.DEVICE, c.hostname ?: "Unknown device", c.hostname, c.ip, mac = c.mac,
                        parentKey = PHONE, through = phoneName, conn = MapConn.HOTSPOT,
                        connDetail = config.groups.getOrNull(gi)?.name ?: c.groupId,
                        color = if (gi >= 0) MapColor.Group(gi) else MapColor.Muted, rssi = c.rssi,
                        link = phoneLink(c.ip, routerRssi = c.rssi, downKbps = c.linkDownKbps, upKbps = c.linkUpKbps),
                    ),
                )
            }

            halowSide(links.map { it.index to it.value })
            return NetworkMap(out.values.toList(), notes, crossLinks.filter { it.childKey in out && it.parentKey in out })
        }

        fun add(n: MapNode) {
            if (n.key !in out) out[n.key] = n
        }

        /** An edge's status from what is known of it; null if nothing is. [by] and [ageS] only go with a round trip. */
        fun link(
            rttMs: Float?, lossPct: Int?, by: String?, ageS: Long?, routerRssi: Int? = null, clientRssi: Int? = null,
            downKbps: Long? = null, upKbps: Long? = null,
        ): LinkStatus? {
            val measured = rttMs != null || lossPct != null
            return LinkStatus(
                rttMs, lossPct, LinkStatus.replyOf(rttMs, lossPct), routerRssi, clientRssi, downKbps, upKbps,
                by.takeIf { measured }, ageS.takeIf { measured },
            ).takeUnless { it.isEmpty }
        }

        /** The phone's last ping of [ip], unless too old to say anything. */
        fun probe(ip: String?): PingResult? = ip?.let { probes[it] }?.takeIf { nowMs - it.atMs <= PROBE_MAX_AGE_MS }

        /** A link of the phone's own, with its ping of the far end ([ip]). */
        fun phoneLink(ip: String?, routerRssi: Int? = null, downKbps: Long? = null, upKbps: Long? = null): LinkStatus? {
            val p = probe(ip)
            return link(p?.avgMs, p?.lossPct, phoneName, p?.let { ((nowMs - it.atMs) / 1000).coerceAtLeast(0) }, routerRssi, null, downKbps, upKbps)
        }

        /**
         * A USB link's edge: the phone's ping of the RC32 ([peer]); without one, when the phone is the RC32's router
         * (its uplink is the link), the RC32's own ping of its gateway, the phone.
         */
        fun usbLink(l: UsbLink, peer: String?, self: Rc32Unit?, status: Rc32Status?): LinkStatus? {
            phoneLink(peer)?.let { return it }
            val viaUsb = status?.wanIface?.takeIf { it.isNotBlank() }?.let { it == "usb" } ?: (l.mode == UsbLinkMode.PHONE_ROUTER)
            if (self == null || !viaUsb) return null
            return link(self.upRttMs?.toFloat(), self.upLoss, self.name, self.upAgeS)
        }

        /** One HaLow network, as the RC32s on the phone's links that are in it report it. */
        inner class Net(val prefix: String, val links: List<Pair<Int, UsbLink>>) {
            /**
             * Units by name: a record from a fresh answer over one from a stale answer, then a board's own record over
             * what the others say of it, then the freshest.
             */
            val units = LinkedHashMap<String, Rc32Unit>()
            /** The units whose record in [units] came from a fresh answer. */
            val freshUnits = mutableSetOf<String>()
            /** Each device once (by MAC): see [Seen.beats]. */
            val seen = LinkedHashMap<String, Seen>()
            /**
             * Every unit's entry for each router it lists, by (unit, MAC): with several mesh gateways each lists the
             * same mesh point, and the link to a unit is its parent's entry, whichever [seen] kept.
             */
            val routers = LinkedHashMap<String, Seen>()
            /** The link's RC32: its unit name. */
            val selfOf = LinkedHashMap<String, String>()
            /**
             * The RC32s on the phone's links, by unit name: their own status (their radios' readings), while fresh
             * enough to say something of their links.
             */
            val statusOf = LinkedHashMap<String, Rc32Status>()
            var mesh = false
            val placed = mutableSetOf<String>()
            /** Each placed unit's box's parent unit (none: under the phone or at the top). */
            val placedBy = mutableMapOf<String, String>()
            val queue = ArrayDeque<String>()
            lateinit var entryOf: Map<String, Seen?>
            lateinit var used: Set<Seen>
            /** Neighbours of each unit: its children (parent = it), and its own parent (true). */
            val nbrs = LinkedHashMap<String, MutableList<Pair<String, Boolean>>>()

            fun key(unit: String) = "unit:$prefix$unit"

            fun collect(phoneMacs: Set<String>) {
                for ((_, l) in links) {
                    val st = rc32[l.id] ?: continue
                    val k = st.clients ?: continue
                    val m = st.status?.halow?.mode?.startsWith("mesh") == true
                    mesh = mesh || m
                    if (k.self.isNotBlank()) selfOf[l.id] = k.self
                    // Readings from an answer too old to say anything are left out (the devices stay, as last known);
                    // fresh ones are as old as the answer, plus whatever age the board gave them.
                    val fresh = nowMs - st.clientsAt <= RC32_LINK_MAX_AGE_MS
                    val age = ((nowMs - st.clientsAt) / 1000).coerceAtLeast(0)
                    if (nowMs - st.statusAt <= RC32_LINK_MAX_AGE_MS) st.status?.let { if (k.self.isNotBlank()) statusOf[k.self] = it }
                    if (!k.share) notes += "${k.self.ifBlank { l.name }} doesn't share its device list with the other units, so only its own devices are shown (HaLowRouter setting on its DHCP & DNS page)."
                    k.units.forEach { r ->
                        val u = if (fresh) r.copy(upAgeS = r.upAgeS?.plus(age)) else r.copy(upRssi = null, upRttMs = null, upLoss = null, upAgeS = null)
                        val old = units[u.name]
                        val oldFresh = u.name in freshUnits
                        val better = old == null || (fresh && !oldFresh) ||
                            (fresh == oldFresh && ((u.self && !old.self) || (!old.self && (u.ageS ?: Long.MAX_VALUE) < (old.ageS ?: Long.MAX_VALUE))))
                        if (u.name.isNotBlank() && better) {
                            units[u.name] = u
                            if (fresh) freshUnits += u.name else freshUnits -= u.name
                        }
                    }
                    k.devices.forEach { r ->
                        val key = r.mac.lowercase()
                        if (key in phoneMacs) return@forEach
                        val d = if (fresh) r else r.copy(rssi = null, rttMs = null, loss = null)
                        // A HaLow link is a mesh link only where it involves the board that says it is a mesh one.
                        val s = Seen(l.id, d, m && (d.unit == k.self || d.host == k.self), age.takeIf { fresh })
                        val old = seen[key]
                        if (old == null || s.beats(old)) seen[key] = s
                        if (d.kind == "router") {
                            val rk = "${d.unit.lowercase()} $key"
                            val o = routers[rk]
                            if (o == null || s.beats(o)) routers[rk] = s
                        }
                    }
                }
                // Every unit a device is attached to, and every unit's parent, is a unit, even with no record of it
                // (HaLowRouter's map does the same).
                (seen.values + routers.values).forEach { s -> if (s.d.unit.isNotBlank() && s.d.unit !in units) units[s.d.unit] = Rc32Unit(s.d.unit, "", "", "", "", false, null) }
                units.values.toList().forEach { u ->
                    if (u.parent.isNotBlank() && u.parent != u.name && u.parent !in units) units[u.parent] = Rc32Unit(u.parent, "", "", "", "", false, null)
                }
                entryOf = units.values.associate { it.name to linkEntry(it) }
                used = entryOf.values.filterNotNull().toSet()
                units.values.forEach { u ->
                    if (u.parent.isNotBlank() && u.parent != u.name) {
                        nbrs.getOrPut(u.parent) { mutableListOf() } += u.name to false
                        nbrs.getOrPut(u.name) { mutableListOf() } += u.parent to true
                    }
                }
            }

            /**
             * The link between a unit and its parent: the parent's entry for it (a "router" device), even where
             * another unit's entry for the same MAC is the one [seen] kept.
             */
            fun linkEntry(u: Rc32Unit): Seen? {
                if (u.parent.isBlank()) return null
                return routers.values.filter { s ->
                    s.d.unit == u.parent && s.d.unit != u.name &&
                        ((u.mac.isNotBlank() && s.d.mac.equals(u.mac, ignoreCase = true)) || s.d.host == u.name)
                }.reduceOrNull { a, b -> if (b.beats(a)) b else a }
            }

            /**
             * [u] as a box. [entry] is the link to its parent; [upstream]: the edge is reversed (the parent is [u]'s
             * client), so the entry is that client's and gives only the link's signal, never [u]'s addresses.
             */
            fun unitNode(u: Rc32Unit, parentKey: String, through: String?, conn: MapConn?, detail: String?, color: MapColor, upstream: Boolean, entry: Seen?, link: LinkStatus? = null): MapNode {
                val own = entry?.takeUnless { upstream }
                return MapNode(
                    key(u.name), MapKind.ROUTER, u.name, u.name, u.ip.takeIf { it.isNotBlank() && it != "0.0.0.0" } ?: own?.d?.ip,
                    mac = own?.d?.mac ?: u.mac.takeIf { it.isNotBlank() }, parentKey = parentKey, through = through, conn = conn,
                    connDetail = detail, color = color, rssi = entry?.d?.rssi, active = entry?.d?.active ?: true,
                    lastSeenS = entry?.d?.lastSeenS, fw = u.fw.takeIf { it.isNotBlank() }, upstream = upstream, link = link,
                    mgmt = unitMgmt(u, statusOf[u.name], links.firstOrNull { (_, l) -> selfOf[l.id] == u.name }?.second?.serial),
                )
            }

            /**
             * The link between unit [child] and its router in the network, [parent] (null: none known), over [conn].
             * [e] is the parent's entry for the child. The router's signal of the child: that entry's, else the
             * parent's own radio's (an RC32 on the phone's USB: its access point's station, or its mesh peer). The
             * child's of its router: what it reports (units[].up_rssi), else its own radio's when it is on the
             * phone's USB (HaLow station: its access point's signal; mesh: its peer's). The round trip: the parent's
             * ping of the child (as old as the answer it came in), else the child's of its gateway.
             */
            fun unitLink(child: Rc32Unit, parent: Rc32Unit?, e: Seen?, conn: MapConn?): LinkStatus? {
                val childMac = child.mac.ifBlank { e?.d?.mac ?: "" }
                val ph = parent?.let { statusOf[it.name]?.halow }
                val routerRssi = e?.d?.rssi ?: childMac.takeIf { it.isNotBlank() }?.let { ph?.clientRssi(it) ?: ph?.peerRssi(it) }
                val cs = statusOf[child.name]
                val wired = conn == MapConn.ETHERNET || conn == MapConn.WIFI || conn == MapConn.USB
                val viaHalow = !wired && cs != null && (cs.wanIface == "halow" || cs.wanIface.isBlank())
                val clientRssi = child.upRssi ?: cs?.halow?.takeIf { viaHalow }?.let { h ->
                    when {
                        h.mode == "sta" -> h.rssi.takeIf { h.connected }
                        h.mode.startsWith("mesh") -> parent?.mac?.takeIf { it.isNotBlank() }?.let { h.peerRssi(it) }
                            ?: h.meshPeers.singleOrNull()?.rssi
                        else -> null
                    }
                }
                val d = e?.d
                return if (d != null && (d.rttMs != null || d.loss != null)) {
                    link(d.rttMs?.toFloat(), d.loss, d.unit.ifBlank { parent?.name }, e?.ageS, routerRssi, clientRssi)
                } else {
                    link(child.upRttMs?.toFloat(), child.upLoss, child.name, child.upAgeS, routerRssi, clientRssi)
                }
            }

            /** The connection of a link between a unit and its parent, from the parent's entry for it ([e]). */
            fun edgeConn(e: Seen?): MapConn? = e?.let { connOf(it.d.iface, it.mesh) } ?: if (mesh) MapConn.HALOW_MESH else null

            /**
             * The link between [x] and its neighbour [n] (its parent when [isParent]), both placed elsewhere (e.g.
             * two RC32s on the phone's USB, one the other's HaLow client): a [CrossLink], once.
             */
            fun cross(x: String, n: String, isParent: Boolean) {
                val child = if (isParent) x else n
                val parent = if (isParent) n else x
                val ck = key(child)
                if (crossLinks.any { it.childKey == ck }) return
                val cu = units[child] ?: return
                val e = entryOf[child]
                val conn = edgeConn(e)
                crossLinks += CrossLink(ck, key(parent), conn, unitLink(cu, units[parent], e, conn))
            }

            /** The rest of the network, outward from what is placed. */
            fun spread() {
                while (queue.isNotEmpty()) {
                    val x = queue.removeFirst()
                    nbrs[x]?.forEach { (n, isParent) ->
                        if (n in placed) {
                            // Not the edge either hangs from: a link the tree doesn't show.
                            if (placedBy[n] != x && placedBy[x] != n) cross(x, n, isParent)
                            return@forEach
                        }
                        placed += n
                        placedBy[n] = x
                        val u = units.getValue(n)
                        // The edge's entry is the child's: x's if n is x's parent, else n's own.
                        val e = if (isParent) entryOf[x] else entryOf[n]
                        val conn = edgeConn(e)
                        // Reversed: n is x's router, so it connects through its own parent, not through x.
                        val through = if (isParent) u.parent.ifBlank { null } else x
                        // The link by network roles: x is the child when n is its parent.
                        val xu = units[x]
                        val link = if (isParent) xu?.let { unitLink(it, u, e, conn) } else unitLink(u, xu, e, conn)
                        add(unitNode(u, key(x), through, conn, if (isParent) "upstream" else null, conn?.let { MapColor.Conn(it) } ?: MapColor.Muted, isParent, e, link))
                        queue += n
                    }
                }
            }

            /** Units no link leads to (another gateway with its own internet): at the top, as HaLowRouter puts them. */
            fun orphans() {
                units.values.filter { it.name !in placed }.sortedBy { it.parent.isNotBlank() }.forEach { u ->
                    if (u.name in placed) return@forEach
                    placed += u.name
                    // Its link up to its own internet (or its parent, out of sight), as it measures it.
                    val e = entryOf[u.name]
                    add(unitNode(u, INTERNET, null, null, null, MapColor.Muted, false, e, unitLink(u, units[u.parent], e, null)))
                    queue += u.name
                    spread()
                }
            }

            /** End devices, under their unit. The links between units are edges; a router entry for a unit with no record stays a device. */
            fun devices() {
                fun isUnitLink(s: Seen) = s in used || (s.d.kind == "router" && units.values.any { u ->
                    s.d.unit != u.name && ((u.mac.isNotBlank() && s.d.mac.equals(u.mac, ignoreCase = true)) || s.d.host == u.name)
                })
                seen.values.filterNot { isUnitLink(it) }
                    .sortedWith(compareBy({ it.d.unit }, { it.d.host == null }, { it.d.host?.lowercase() }, { it.d.mac }))
                    .forEach { s ->
                        val d = s.d
                        val parent = if (d.unit.isNotBlank() && key(d.unit) in out) key(d.unit) else INTERNET
                        val conn = connOf(d.iface, s.mesh)
                        // The unit's signal of it: its entry's, else (an RC32 on the phone's USB) its radio's.
                        val h = statusOf[d.unit]?.halow?.takeIf { d.iface == "halow" }
                        val rssi = d.rssi ?: h?.let { it.clientRssi(d.mac) ?: it.peerRssi(d.mac) }
                        add(
                            MapNode(
                                "dev:${d.mac.lowercase()}", if (d.kind == "router") MapKind.ROUTER else MapKind.DEVICE,
                                d.host ?: "Unknown device", d.host, d.ip, mac = d.mac, parentKey = parent,
                                through = d.unit.ifBlank { null }, conn = conn, color = conn?.let { MapColor.Conn(it) } ?: MapColor.Muted,
                                rssi = d.rssi, active = d.active, lastSeenS = d.lastSeenS,
                                link = link(d.rttMs?.toFloat(), d.loss, d.unit.ifBlank { null }, s.ageS, routerRssi = rssi),
                            ),
                        )
                    }
            }
        }

        /** A board that runs SegAP itself, on link [l]: a router on the phone's USB, with nothing of the HaLow network. */
        fun boardNode(i: Int, l: UsbLink, st: Rc32Status?): MapNode {
            val ls = usb?.link(l.id)
            val noPeer = ls?.reason?.startsWith("no_peer") == true
            val host = st?.hostname?.takeIf { it.isNotBlank() }
            return MapNode(
                "link:${l.id}", MapKind.ROUTER, host ?: l.name, host, ls?.peer,
                addresses = listOfNotNull(ls?.peer?.let { MapAddress("On the USB link", it) }), mac = st?.mac?.takeIf { it.isNotBlank() },
                parentKey = PHONE, through = phoneName, conn = MapConn.USB, connDetail = l.name, color = MapColor.Link(i),
                fw = st?.fw, linkId = l.id, note = if (noPeer) "The board doesn't answer on the link" else null,
                link = phoneLink(ls?.peer.takeUnless { noPeer }), segapBoard = true, model = st?.board?.takeIf { it.isNotBlank() },
            )
        }

        fun halowSide(links: List<Pair<Int, UsbLink>>) {
            val phoneMacs = usb?.devices?.mapNotNull { it.hostMac?.lowercase() }?.toSet() ?: emptySet()

            // The links whose RC32s are in one HaLow network: one lists the other's unit. Two boards can't share a
            // name within a network (each one's list is by name), so the same name on two links means two networks.
            val reported = links.filter { (_, l) -> rc32[l.id]?.clients != null }
            val group = IntArray(reported.size) { it }
            fun root(i: Int): Int = if (group[i] == i) i else root(group[i]).also { group[i] = it }
            for (i in reported.indices) for (j in i + 1 until reported.size) {
                val a = rc32[reported[i].second.id]!!.clients!!
                val b = rc32[reported[j].second.id]!!.clients!!
                if (a.self != b.self && (a.units.any { it.name == b.self } || b.units.any { it.name == a.self })) group[root(j)] = root(i)
            }
            val nets = reported.indices.groupBy { root(it) }.values.mapIndexed { n, idx -> Net(if (n == 0) "" else "n$n/", idx.map { reported[it] }) }
            nets.forEach { it.collect(phoneMacs) }
            val netOf = nets.flatMap { net -> net.links.map { it.second.id to net } }.toMap()

            // 1. The RC32s on the phone's links, in link order, each where the phone reaches it.
            for ((i, l) in links) {
                if (l.id in linux) {
                    add(boardNode(i, l, linux[l.id]?.status))
                    continue
                }
                val st = rc32[l.id]
                val ls = usb?.link(l.id)
                val net = netOf[l.id]
                val self = net?.selfOf?.get(l.id)?.let { net.units[it] }
                if (net == null || self == null) {
                    // Not heard from yet (or it refused SegAP): the board as the link knows it.
                    val noPeer = ls?.reason?.startsWith("no_peer") == true
                    add(
                        MapNode(
                            "link:${l.id}", MapKind.ROUTER, st?.status?.hostname?.takeIf { it.isNotBlank() } ?: l.name,
                            st?.status?.hostname?.takeIf { it.isNotBlank() }, ls?.peer,
                            addresses = listOfNotNull(ls?.peer?.let { MapAddress("On the USB link", it) }), mac = st?.status?.mac?.takeIf { it.isNotBlank() },
                            parentKey = PHONE, through = phoneName, conn = MapConn.USB, connDetail = l.name,
                            color = MapColor.Link(i), fw = st?.status?.fw, linkId = l.id,
                            note = st?.error ?: if (noPeer) "The RC32 doesn't answer on the link" else "Waiting for the RC32",
                            link = phoneLink(ls?.peer.takeUnless { noPeer }),
                        ),
                    )
                    continue
                }
                if (self.name in net.placed) continue
                net.placed += self.name
                val status = st?.status
                val addrs = buildList {
                    ls?.peer?.let { add(MapAddress("On the USB link", it)) }
                    status?.lans?.filter { it.up && it.iface != "usb" && it.ip.isNotBlank() }?.forEach { add(MapAddress("${IFACE_NAMES[it.iface] ?: it.iface} network", it.ip)) }
                    if (self.ip.isNotBlank() && self.ip != "0.0.0.0" && self.ip != ls?.peer) add(MapAddress("Uplink", self.ip))
                }.distinctBy { it.ip }
                add(
                    net.unitNode(self, PHONE, phoneName, MapConn.USB, l.name, MapColor.Link(i), false, null).copy(
                        ip = ls?.peer ?: self.ip.takeIf { it.isNotBlank() && it != "0.0.0.0" }, addresses = addrs, linkId = l.id, note = st?.error,
                        mac = status?.mac?.takeIf { it.isNotBlank() } ?: self.mac.takeIf { it.isNotBlank() },
                        link = usbLink(l, ls?.peer, self, status),
                    ),
                )
                net.queue += self.name
            }
            // 2. Each network outward from its RC32s; then what no link leads to; then the end devices.
            nets.forEach { it.spread() }
            nets.forEach { it.orphans() }
            nets.forEach { it.devices() }
        }
    }
}
