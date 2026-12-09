package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Client
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.netmap.CrossLink
import com.oshri.multihotspot.netmap.LinkStatus
import com.oshri.multihotspot.netmap.MapConn
import com.oshri.multihotspot.netmap.MapKind
import com.oshri.multihotspot.netmap.MapLayout
import com.oshri.multihotspot.netmap.MapNode
import com.oshri.multihotspot.netmap.MapPoint
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.netmap.PingResult
import com.oshri.multihotspot.netmap.Reply
import com.oshri.multihotspot.netmap.layoutKey
import com.oshri.multihotspot.netmap.layoutMap
import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32Device
import com.oshri.multihotspot.rc32.Rc32State
import com.oshri.multihotspot.rc32.Rc32Unit
import com.oshri.multihotspot.ui.Quality
import com.oshri.multihotspot.ui.boxCross
import com.oshri.multihotspot.ui.crossRow
import com.oshri.multihotspot.ui.deviceText
import com.oshri.multihotspot.ui.devicesTable
import com.oshri.multihotspot.ui.linkLegend
import com.oshri.multihotspot.ui.linkParts
import com.oshri.multihotspot.ui.msNumber
import com.oshri.multihotspot.ui.pingParts
import com.oshri.multihotspot.ui.pingText
import com.oshri.multihotspot.ui.plain
import com.oshri.multihotspot.ui.rttQuality
import com.oshri.multihotspot.ui.signalParts
import com.oshri.multihotspot.ui.signalQuality
import com.oshri.multihotspot.ui.signalsAt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The network map as drawn: room for each line's text, and the link status as the map, list and details say it. */
class NetworkMapDrawTest {

    private val home = Group(
        id = "g1", name = "Home", password = "password-g1", gateway = "192.168.44.1", prefix = 24,
        dhcpStart = "192.168.44.100", dhcpEnd = "192.168.44.200",
    )
    private val link = UsbLink(id = "u2", name = "RC32 DD60", serial = "2884859DDD60", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.2.1", peerIp = "10.48.2.2")
    private val config = HotspotConfig(ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01", groups = listOf(home), usbLinks = listOf(link))
    private val usb = UsbStatus(
        running = true,
        devices = listOf(UsbDevice("2884859DDD60", "usb0", "2e:84:85:9d:dd:61", "1.6.0", UsbDevice.PID_NETWORK, "ttyACM0")),
        links = listOf(UsbLinkStatus("u2", "up", "usb0", "10.48.2.1", "10.48.2.2", 24, null, null, null)),
    )

    private fun client(i: Int, rssi: Int? = -50) = Client(
        mac = "AA:00:00:00:00:%02X".format(i), groupId = "g1", ip = "192.168.44.${100 + i}", hostname = "phone-client-$i",
        connectedSinceEpoch = 0, uploadBytes = 0, rssi = rssi, linkDownKbps = 144_400, linkUpKbps = 86_700,
    )

    private fun unit(name: String, ip: String, parent: String = "", self: Boolean = false, mac: String = "") =
        Rc32Unit(name, ip, mac, parent, "1.6.0", self, 3, upRssi = if (parent.isEmpty()) null else -61, upRttMs = 9, upLoss = 0, upAgeS = 3)

    private fun dev(mac: String, unit: String, iface: String = "halow", host: String? = null, kind: String = "client", rssi: Int? = -60) =
        Rc32Device(mac = mac, ip = "192.168.150.9", iface = iface, host = host, rssi = rssi, unit = unit, kind = kind, active = true, lastSeenS = 1, local = true, rttMs = 4, loss = 0)

    private fun devices(unit: String, n: Int, base: Int) = (0 until n).map { dev("CC:00:00:00:%02X:%02X".format(base, it), unit, host = "$unit-dev-$it") }

    private fun build(
        c: HotspotConfig = config,
        clients: List<Client> = emptyList(),
        k: Rc32Clients?,
        probes: Map<String, PingResult> = emptyMap(),
    ) = NetworkMap.build(
        c, clients, hotspotRunning = true, gatewaysKnown = true, usb = usb, rc32 = k?.let { mapOf("u2" to Rc32State(clientsAt = NOW, clients = it)) } ?: emptyMap(),
        upstream = "rmnet_data0", phoneName = "S10", probes = probes, nowMs = NOW,
    )

    /**
     * A HaLow network with something of every shape: units with and without devices, side by side and one below
     * another, an unknown unit, and the phone's own column of devices.
     */
    private fun bigNet(): Rc32Clients {
        val units = listOf(
            unit("dd60", "10.48.2.2", self = true),
            unit("a", "192.168.150.101", parent = "dd60", mac = "78:72:64:00:00:0A"),
            unit("b", "192.168.150.102", parent = "dd60", mac = "78:72:64:00:00:0B"),
            unit("c", "192.168.150.103", parent = "dd60", mac = "78:72:64:00:00:0C"),
            unit("a2", "192.168.150.104", parent = "a", mac = "78:72:64:00:00:A2"),
            unit("b2", "192.168.150.105", parent = "b", mac = "78:72:64:00:00:B2"),
            unit("b3", "192.168.150.106", parent = "b", mac = "78:72:64:00:00:B3"),
        )
        val links = listOf(
            dev("78:72:64:00:00:0A", "dd60", host = "a", kind = "router"),
            dev("78:72:64:00:00:0B", "dd60", host = "b", kind = "router"),
            dev("78:72:64:00:00:0C", "dd60", iface = "eth", host = "c", kind = "router", rssi = null),
            dev("78:72:64:00:00:A2", "a", host = "a2", kind = "router"),
            dev("78:72:64:00:00:B2", "b", host = "b2", kind = "router"),
            dev("78:72:64:00:00:B3", "b", iface = "wifi", host = "b3", kind = "router"),
        )
        return Rc32Clients(
            "dd60", true, units,
            links + devices("dd60", 2, 1) + devices("a", 5, 2) + devices("a2", 3, 3) + devices("c", 6, 4) + devices("b3", 2, 5) +
                // A unit only its devices name, at the top.
                devices("ghost", 2, 6),
        )
    }

    /** A rectangle, in dp. */
    private data class Rect(val x1: Float, val y1: Float, val x2: Float, val y2: Float) {
        fun overlaps(o: Rect) = x1 < o.x2 && o.x1 < x2 && y1 < o.y2 && o.y1 < y2

        /** An axis-aligned segment passes through it. */
        fun crossedBy(a: MapPoint, b: MapPoint): Boolean = if (a.x == b.x) {
            a.x > x1 && a.x < x2 && minOf(a.y, b.y) < y2 && maxOf(a.y, b.y) > y1
        } else {
            a.y > y1 && a.y < y2 && minOf(a.x, b.x) < x2 && maxOf(a.x, b.x) > x1
        }
    }

    /** Every box, and the room each line's text may take at its widest, are clear of each other and of the lines. */
    private fun assertRoomForText(m: NetworkMap) {
        val lay = layoutMap(m)
        val boxes = lay.boxes.map { (k, p) -> k to Rect(p.x, p.y, p.x + MapLayout.BOX_W, p.y + MapLayout.BOX_H) }
        val texts = lay.labels.flatMap { l ->
            val line = l.at.x - 5
            listOfNotNull(
                // The connection's name, right of the line.
                ("name of ${l.key}" to Rect(l.at.x, l.at.y - MapLayout.LABEL_LINE, l.at.x + MapLayout.LABEL_W, l.at.y)).takeIf { l.text.isNotEmpty() },
                // A router's link, left of it, two lines.
                ("link of ${l.key}" to Rect(line - MapLayout.LINK_GAP - MapLayout.LINK_W, l.at.y - 2 * MapLayout.LABEL_LINE, line - MapLayout.LINK_GAP, l.at.y))
                    .takeIf { m[l.key]?.kind != MapKind.DEVICE },
            )
        }
        assertTrue(texts.isNotEmpty())
        texts.forEach { (what, r) ->
            assertTrue("$what is off the map", r.x1 >= 0 && r.x2 <= lay.width && r.y1 >= 0)
            boxes.forEach { (k, b) -> assertFalse("$what overlaps box $k", r.overlaps(b)) }
            texts.forEach { (other, o) -> if (other != what) assertFalse("$what overlaps $other", r.overlaps(o)) }
            lay.lines.forEach { l -> l.points.zipWithNext().forEach { (a, b) -> assertFalse("a line of ${l.key} crosses $what", r.crossedBy(a, b)) } }
        }
        for (i in boxes.indices) for (j in i + 1 until boxes.size) assertFalse("boxes ${boxes[i].first} and ${boxes[j].first} overlap", boxes[i].second.overlaps(boxes[j].second))
        // Cross lines: through no box, under none but their two ends, above the device bus, each in a lane of its own.
        val cross = lay.lines.filter { it.cross }
        cross.forEach { l ->
            val cl = m.crossLinks.single { it.childKey == l.key }
            boxes.forEach { (k, b) -> l.points.zipWithNext().forEach { (p, q) -> assertFalse("the cross line of ${l.key} crosses box $k", b.crossedBy(p, q)) } }
            val top = l.points.first().y
            val bottom = l.points.maxOf { it.y }
            assertTrue("the cross line of ${l.key} reaches the device bus", bottom <= top + MapLayout.BUS_DROP - MapLayout.CROSS_LANE)
            val under = Rect(l.points.minOf { it.x }, top - MapLayout.BOX_H, l.points.maxOf { it.x }, bottom)
            assertEquals("boxes along the cross line of ${l.key}", setOf(cl.childKey, cl.parentKey), boxes.filter { it.second.overlaps(under) }.map { it.first }.toSet())
        }
        for (i in cross.indices) for (j in i + 1 until cross.size) {
            val a = cross[i].points
            val b = cross[j].points
            val along = a[1].y == b[1].y && a[1].x <= b[2].x && b[1].x <= a[2].x
            assertFalse("the cross lines of ${cross[i].key} and ${cross[j].key} run along each other", along)
        }
    }

    @Test fun everyLinesTextHasRoom() {
        assertRoomForText(build(clients = (1..4).map { client(it) }, k = bigNet()))
        // Without the phone's own devices: the RC32 in the first slot.
        assertRoomForText(build(k = bigNet()))
        // The RC32 a HaLow station of its base (drawn below it, upstream), the base with devices and other stations.
        val sta = Rc32Clients(
            "remote", true,
            listOf(
                unit("remote", "192.168.150.100", parent = "base", self = true, mac = "78:72:64:00:00:01"), unit("base", "192.168.1.57"),
                unit("other", "192.168.150.120", parent = "base", mac = "78:72:64:00:00:02"),
            ),
            listOf(
                dev("78:72:64:00:00:01", "base", host = "remote", kind = "router"),
                dev("78:72:64:00:00:02", "base", host = "other", kind = "router"),
            ) + devices("base", 3, 1) + devices("other", 4, 2) + devices("remote", 2, 3),
        )
        assertRoomForText(build(c = config.copy(usbLinks = listOf(link.copy(mode = UsbLinkMode.RC32_ROUTER))), clients = listOf(client(1)), k = sta))
    }

    @Test fun aLoneSignalBetweenRoutersSaysWhoseItIs() {
        // "old" runs firmware without link status: only its access point's reading of it is known.
        val k = Rc32Clients(
            "dd60", true,
            listOf(unit("dd60", "10.48.2.2", self = true), Rc32Unit("old", "192.168.150.101", "78:72:64:00:00:0A", "dd60", "1.5.0", false, 3)),
            listOf(dev("78:72:64:00:00:0A", "dd60", host = "old", kind = "router").copy(rttMs = null, loss = null), dev("CC:00:00:00:00:01", "old", host = "cam")),
        )
        val m = build(k = k)
        val old = m["unit:old"]!!
        assertEquals("–/-60 dBm", plain(linkParts(old.link!!, twoSided = old.isRouter)))
        // An end device's single reading is always its access point's: as it is.
        val cam = m["dev:cc:00:00:00:00:01"]!!
        assertEquals("-60 dBm · 4 ms", plain(linkParts(cam.link!!, twoSided = cam.isRouter)))
        // The legend (under the map and above the list) says the order, and what the "–" is.
        assertEquals(
            listOf("-61/-58 dBm: the signal at the remote end / at its access point (–: that end doesn't report it)", "4 ms · 20%: ping time and loss"),
            linkLegend(m),
        )
        // Both ends known everywhere: no "–" to explain.
        assertEquals("-61/-58 dBm: the signal at the remote end / at its access point", linkLegend(build(k = Rc32Clients("dd60", true, k.units.take(1) + unit("new", "192.168.150.101", parent = "dd60", mac = "78:72:64:00:00:0A"), k.devices))).first())
        // Only the phone's own devices (each heard by the phone alone): nothing two-sided to explain.
        assertEquals(emptyList<String>(), linkLegend(build(clients = listOf(client(1)), k = null)))
    }

    @Test fun aLinkBetweenTwoRc32sOnUsbHasRoom() {
        // Two RC32s on the phone's USB, B a HaLow station of A, each with devices and units below it, and the
        // phone's own devices: the line between A and B stays clear of every box and text.
        val linkB = UsbLink(id = "u3", name = "RC32 B", serial = "2884859DDDC4", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.3.1", peerIp = "10.48.3.2")
        val usb2 = usb.copy(links = usb.links + UsbLinkStatus("u3", "up", "usb1", "10.48.3.1", "10.48.3.2", 24, null, null, null))
        val units = listOf(
            unit("a", "10.48.2.2"), unit("b", "192.168.150.100", parent = "a", mac = "78:72:64:00:00:0B"),
            unit("a1", "192.168.150.101", parent = "a", mac = "78:72:64:00:00:A1"), unit("b1", "192.168.150.102", parent = "b", mac = "78:72:64:00:00:B1"),
        )
        val devs = listOf(
            dev("78:72:64:00:00:0B", "a", host = "b", kind = "router"), dev("78:72:64:00:00:A1", "a", host = "a1", kind = "router"),
            dev("78:72:64:00:00:B1", "b", host = "b1", kind = "router"),
        ) + devices("a", 3, 1) + devices("b", 2, 2) + devices("a1", 2, 3) + devices("b1", 4, 4)
        val rc32 = mapOf(
            "u2" to Rc32State(clientsAt = NOW, clients = Rc32Clients("a", true, units.map { it.copy(self = it.name == "a") }, devs)),
            "u3" to Rc32State(clientsAt = NOW, clients = Rc32Clients("b", true, units.map { it.copy(self = it.name == "b") }, devs.map { it.copy(local = false) })),
        )
        val m = NetworkMap.build(
            config.copy(usbLinks = listOf(link, linkB)), (1..3).map { client(it) }, hotspotRunning = true, gatewaysKnown = true, usb = usb2,
            rc32 = rc32, upstream = "rmnet_data0", phoneName = "S10", nowMs = NOW,
        )
        assertEquals(1, m.crossLinks.size)
        assertRoomForText(m)
        val lay = layoutMap(m)
        val line = lay.lines.single { it.cross }
        lay.boxes.forEach { (k, p) ->
            val r = Rect(p.x, p.y, p.x + MapLayout.BOX_W, p.y + MapLayout.BOX_H)
            line.points.zipWithNext().forEach { (a, b) -> assertFalse("the line between A and B crosses box $k", r.crossedBy(a, b)) }
        }
        // A new link between them changes the layout; its values don't.
        assertTrue(layoutKey(m).size > m.nodes.size)
        // Its values on B's box (the line is drawn), and in the list under its title.
        val cl = m.crossLinks.single()
        assertEquals(cl, boxCross("unit:b", m, lay))
        assertNull(boxCross("unit:a", m, lay))
        val (title, values) = crossRow(cl, "unit:b", m)
        assertEquals("HaLow to a", title)
        assertEquals("-61/-60 dBm · 4 ms", plain(values))
        assertEquals("HaLow to b", crossRow(cl, "unit:a", m).first)
    }

    @Test fun crossLinksPastAnotherBoxAreNotDrawn() {
        // Three RC32s on the phone's USB, A the access point of B and C, side by side in that order: A to B is drawn;
        // A to C would run under B, so it isn't, and its values stay off C's box (the list and details have them).
        fun usbLink(i: Int) = UsbLink(id = "u$i", name = "RC32 $i", serial = "2884859DDD6$i", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.$i.1", peerIp = "10.48.$i.2")
        val links = listOf(link, usbLink(3), usbLink(4))
        val usb3 = usb.copy(links = usb.links + (3..4).map { UsbLinkStatus("u$it", "up", "usb$it", "10.48.$it.1", "10.48.$it.2", 24, null, null, null) })
        val units = listOf(
            unit("a", "10.48.2.2"), unit("b", "192.168.150.100", parent = "a", mac = "78:72:64:00:00:0B"),
            unit("c", "192.168.150.101", parent = "a", mac = "78:72:64:00:00:0C"),
        )
        val devs = listOf(dev("78:72:64:00:00:0B", "a", host = "b", kind = "router"), dev("78:72:64:00:00:0C", "a", host = "c", kind = "router")) +
            devices("a", 2, 1) + devices("b", 3, 2) + devices("c", 1, 3)
        val rc32 = listOf("u2" to "a", "u3" to "b", "u4" to "c").associate { (id, self) ->
            id to Rc32State(clientsAt = NOW, clients = Rc32Clients(self, true, units.map { it.copy(self = it.name == self) }, devs.map { it.copy(local = self == "a") }))
        }
        val m = NetworkMap.build(
            config.copy(usbLinks = links), (1..2).map { client(it) }, hotspotRunning = true, gatewaysKnown = true, usb = usb3,
            rc32 = rc32, upstream = "rmnet_data0", phoneName = "S10", nowMs = NOW,
        )
        assertEquals(setOf("unit:b", "unit:c"), m.crossLinks.map { it.childKey }.toSet())
        val lay = layoutMap(m)
        assertTrue(lay.boxes.getValue("unit:a").x < lay.boxes.getValue("unit:b").x && lay.boxes.getValue("unit:b").x < lay.boxes.getValue("unit:c").x)
        assertEquals(listOf("unit:b"), lay.lines.filter { it.cross }.map { it.key })
        assertRoomForText(m)
        assertNotNull(boxCross("unit:b", m, lay))
        assertNull(boxCross("unit:c", m, lay))
        assertEquals("-61/-60 dBm · 4 ms", plain(crossRow(m.crossLinks.single { it.childKey == "unit:c" }, "unit:c", m).second))
    }

    @Test fun crossLinesGetLanesOfTheirOwn() {
        // Made up, to reach what the builder rarely makes: two links between one pair of boxes (each the other's
        // client), one past a box between its ends, one between rows.
        fun node(key: String, parent: String) = MapNode(key, MapKind.ROUTER, key.removePrefix("unit:"), null, "10.0.0.1", mac = null, parentKey = parent, through = null, conn = MapConn.USB)
        val nodes = listOf(
            MapNode(NetworkMap.INTERNET, MapKind.INTERNET, "Internet", null, null, mac = null, parentKey = null, through = null, conn = null),
            MapNode(NetworkMap.PHONE, MapKind.PHONE, "S10", null, null, mac = null, parentKey = NetworkMap.INTERNET, through = null, conn = MapConn.UPSTREAM, connDetail = "Mobile data"),
            node("unit:a", NetworkMap.PHONE), node("unit:b", NetworkMap.PHONE), node("unit:x", NetworkMap.PHONE), node("unit:d", "unit:x"),
        )
        val ok = LinkStatus(rttMs = 4f, lossPct = 0, reply = Reply.OK, routerRssi = -58, clientRssi = -61)
        fun cross(child: String, parent: String) = CrossLink(child, parent, MapConn.HALOW, ok)
        val m = NetworkMap(nodes, crossLinks = listOf(cross("unit:a", "unit:b"), cross("unit:b", "unit:a"), cross("unit:x", "unit:a"), cross("unit:d", "unit:b")))
        val lay = layoutMap(m)
        val lines = lay.lines.filter { it.cross }
        assertEquals(setOf("unit:a", "unit:b"), lines.map { it.key }.toSet())
        val (near, far) = lines.sortedBy { it.points[1].y }
        val bottom = lay.boxes.getValue("unit:a").y + MapLayout.BOX_H
        assertEquals(bottom + MapLayout.CROSS_DROP, near.points[1].y, 0f)
        assertEquals(bottom + MapLayout.CROSS_DROP + MapLayout.CROSS_LANE, far.points[1].y, 0f)
        // The lower one reaches further into both boxes: its ends stay clear of the line above it.
        assertTrue(far.points[0].x < near.points[0].x && far.points[3].x > near.points[3].x)
        assertRoomForText(m)
        assertNull(boxCross("unit:x", m, lay))
        assertNull(boxCross("unit:d", m, lay))
    }

    @Test fun crossValuesFitTheList() {
        // On a list row, under the title: 12 sp with 0.4 sp letter spacing, in the 248 dp a 360 dp phone leaves for
        // the text, up to a font scale of 1.3.
        listOf("-127/-127 dBm · 1234 ms · 33%", "-61/-58 dBm · 123 ms · 33%").forEach {
            val w = (roboto10(it) * 1.2f + 0.4f * it.length) * 1.3f
            assertTrue("\"$it\" is $w dp", w <= 248f)
        }
    }

    @Test fun linkValuesDontChangeTheLayout() {
        val clients = (1..3).map { client(it) }
        val quiet = build(clients = clients, k = bigNet())
        val pinged = build(
            clients = clients.map { it.copy(rssi = -80) }, k = bigNet(),
            probes = clients.associate { it.ip!! to PingResult(it.ip!!, 3, 2, 12f, 10f, 14f, NOW - 1_000) } +
                ("10.48.2.2" to PingResult("10.48.2.2", 3, 0, null, null, null, NOW - 1_000)),
        )
        assertTrue(quiet.nodes != pinged.nodes)
        assertEquals(layoutKey(quiet), layoutKey(pinged))
        val a = layoutMap(quiet)
        val b = layoutMap(pinged)
        assertEquals(a.width, b.width, 0f)
        assertEquals(a.height, b.height, 0f)
        assertEquals(a.boxes, b.boxes)
        assertEquals(a.lines, b.lines)
        assertEquals(a.labels, b.labels)
        // A new device does change it.
        assertTrue(layoutKey(quiet) != layoutKey(build(clients = clients + client(9), k = bigNet())))
    }

    @Test fun edgeAndBoxText() {
        val both = LinkStatus(rttMs = 4f, lossPct = 0, reply = Reply.OK, routerRssi = -58, clientRssi = -61)
        // Remote first, then the access point.
        assertEquals("-61/-58 dBm", plain(signalParts(both)))
        assertEquals("4 ms", plain(pingParts(both)))
        assertEquals("-61/-58 dBm · 4 ms", plain(linkParts(both)))
        // One side known: just it (an end device: its access point's).
        assertEquals("-58 dBm", plain(signalParts(LinkStatus(routerRssi = -58))))
        assertEquals("-67 dBm", plain(signalParts(LinkStatus(clientRssi = -67))))
        // Between two routers, either end can be the one missing: it keeps its place, as a grey "–".
        val apOnly = signalParts(LinkStatus(routerRssi = -58), twoSided = true)
        assertEquals("–/-58 dBm", plain(apOnly))
        assertEquals(Quality.NONE, apOnly.first().q)
        val remoteOnly = signalParts(LinkStatus(clientRssi = -61), twoSided = true)
        assertEquals("-61/– dBm", plain(remoteOnly))
        assertEquals(Quality.NONE, remoteOnly[2].q)
        assertEquals("-61/-58 dBm", plain(signalParts(both, twoSided = true)))
        assertEquals("–/-70 dBm · no reply", plain(linkParts(LinkStatus(lossPct = 100, reply = Reply.NO_REPLY, routerRssi = -70), twoSided = true)))
        // Some loss: said, in amber.
        val lossy = pingParts(LinkStatus(rttMs = 3.5f, lossPct = 20, reply = Reply.OK))
        assertEquals("3.5 ms · 20%", plain(lossy))
        assertEquals(Quality.FAIR, lossy.last().q)
        // No reply: grey, never an error colour.
        val none = pingParts(LinkStatus(lossPct = 100, reply = Reply.NO_REPLY, routerRssi = -70))
        assertEquals("no reply", plain(none))
        assertEquals(Quality.NONE, none.single().q)
        assertEquals("-70 dBm · no reply", plain(linkParts(LinkStatus(lossPct = 100, reply = Reply.NO_REPLY, routerRssi = -70))))
        // Nothing measured: nothing said.
        assertTrue(pingParts(LinkStatus(routerRssi = -50)).isEmpty())
        assertTrue(linkParts(LinkStatus()).isEmpty())

        assertEquals("<1", msNumber(0f))
        assertEquals("0.4", msNumber(0.4f))
        assertEquals("3.5", msNumber(3.52f))
        assertEquals("4", msNumber(4f))
        assertEquals("10", msNumber(9.97f))
        assertEquals("123", msNumber(123.4f))

        assertEquals(Quality.GOOD, signalQuality(-55))
        assertEquals(Quality.GOOD, signalQuality(-65))
        assertEquals(Quality.FAIR, signalQuality(-70))
        assertEquals(Quality.POOR, signalQuality(-82))
        assertEquals(Quality.GOOD, rttQuality(19.9f))
        assertEquals(Quality.FAIR, rttQuality(20f))
        assertEquals(Quality.POOR, rttQuality(100f))
    }

    @Test fun edgeTextFitsLeftOfItsLine() {
        // The widest a link's two lines get, at 10 sp (the diagram doesn't scale its fonts), in Roboto's advance widths.
        listOf("-100/-100 dBm", "-127/-127 dBm", "1234 ms · 33%", "no reply", "33% loss").forEach {
            assertTrue("\"$it\" is ${roboto10(it)} dp", roboto10(it) <= MapLayout.LINK_W)
        }
        // On a device box (148 dp less its padding), on one line: its signal (an end device has only its access
        // point's), the ping and the loss; or both signals.
        listOf("-100 dBm · 1234 ms · 33%", "-61/-58 dBm · 123 ms · 33%").forEach {
            assertTrue("\"$it\" is ${roboto10(it)} dp", roboto10(it) <= MapLayout.BOX_W - 14)
        }
    }

    /** Text width in dp at 10 sp, from Roboto Regular's advance widths (per 2048 em units). */
    private fun roboto10(s: String): Float {
        val adv = mapOf(
            '-' to 552, '/' to 843, ' ' to 507, '.' to 539, '%' to 1465, '<' to 1040, '·' to 535,
            'd' to 1144, 'B' to 1260, 'm' to 1790, 's' to 1056, 'n' to 1130, 'o' to 1166, 'r' to 693, 'e' to 1086,
            'p' to 1144, 'l' to 497, 'y' to 970,
        )
        return s.sumOf { c -> if (c.isDigit()) 1150 else adv.getValue(c) } / 2048f * 10
    }

    @Test fun detailsSayWhoHearsWhat() {
        val k = bigNet()
        val m = build(clients = listOf(client(1)), k = k, probes = mapOf("192.168.44.101" to PingResult("192.168.44.101", 3, 3, 3.5f, 3f, 4f, NOW - 2_000)))

        // A hotspot device: the phone is its access point, and pings it.
        val c = m["dev:aa:00:00:00:00:01"]!!
        assertEquals(listOf("S10" to -50), signalsAt(c, m))
        assertEquals("3.5 ms · 0% loss · from this phone", pingText(c.link!!, "S10"))
        assertEquals(
            listOf(
                "phone-client-1", "IP: 192.168.44.101", "MAC: AA:00:00:00:00:01", "Connection: Wi-Fi · Home", "Connected through: S10",
                "Ping: 3.5 ms · 0% loss · from S10", "Signal at S10: -50 dBm", "Link rate: 144 Mb/s down · 87 Mb/s up",
            ),
            deviceText(c, m).lines(),
        )

        // A unit under its access point: the parent hears it, it hears the parent.
        val a = m["unit:a"]!!
        assertEquals(listOf("dd60" to -60, "a" to -61), signalsAt(a, m))
        assertEquals("4 ms · 0% loss · from dd60", pingText(a.link!!, "S10"))

        // Old readings: their age.
        assertEquals("no reply · from base · 40 s ago", pingText(LinkStatus(lossPct = 100, reply = Reply.NO_REPLY, by = "base", ageS = 40), null))
        assertNull(pingText(LinkStatus(routerRssi = -60), null))
    }

    @Test fun anUpstreamUnitIsItsLinksAccessPoint() {
        // The RC32 on USB is a station of "base", drawn below it: the base is the access point of that link.
        val c = config.copy(usbLinks = listOf(link.copy(mode = UsbLinkMode.RC32_ROUTER)))
        val k = Rc32Clients(
            "remote", true,
            listOf(
                Rc32Unit("remote", "192.168.150.100", "78:72:64:00:00:01", "base", "1.6.0", true, 0, upRssi = -66, upRttMs = 12, upLoss = 0, upAgeS = 2),
                Rc32Unit("base", "192.168.1.57", "", "", "1.6.0", false, 3),
            ),
            listOf(dev("78:72:64:00:00:01", "base", host = "remote", kind = "router", rssi = -58).copy(rttMs = null, loss = null)),
        )
        val m = build(c = c, k = k)
        val base = m["unit:base"]!!
        assertTrue(base.upstream)
        assertEquals(listOf("base" to -58, "remote" to -66), signalsAt(base, m))
        // The map's order stays by role: the remote first.
        assertEquals("-66/-58 dBm · 12 ms", plain(linkParts(base.link!!)))
        assertTrue(deviceText(base, m).lines().containsAll(listOf("Signal at base: -58 dBm", "Signal at remote: -66 dBm", "Ping: 12 ms · 0% loss · from remote")))
    }

    @Test fun theTableHasTheLinks() {
        val m = build(clients = listOf(client(1), client(2, rssi = null)), k = null, probes = mapOf("192.168.44.101" to PingResult("192.168.44.101", 3, 3, 3.5f, 3f, 4f, NOW - 2_000)))
        val t = devicesTable(m, layoutMap(m).order).lines()
        assertEquals("Name\tIP\tMAC\tConnection\tConnected through\tPing (ms)\tLoss (%)\tPinged from\tSignal at the AP (dBm)\tSignal at the remote (dBm)", t[0])
        assertTrue(t.contains("phone-client-1\t192.168.44.101\tAA:00:00:00:00:01\tWi-Fi · Home\tS10\t3.5\t0\tS10\t-50\t"))
        assertTrue(t.contains("phone-client-2\t192.168.44.102\tAA:00:00:00:00:02\tWi-Fi · Home\tS10\t\t\t\t\t"))
    }

    private companion object {
        const val NOW = 1_000_000L
    }
}
