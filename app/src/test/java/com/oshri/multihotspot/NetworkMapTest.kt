package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Client
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.netmap.MapColor
import com.oshri.multihotspot.netmap.MapConn
import com.oshri.multihotspot.netmap.MapKind
import com.oshri.multihotspot.netmap.MapLayout
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.netmap.PingResult
import com.oshri.multihotspot.netmap.Reply
import com.oshri.multihotspot.netmap.layoutMap
import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32Device
import com.oshri.multihotspot.rc32.Rc32State
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.Rc32Unit
import com.oshri.multihotspot.ui.deviceText
import com.oshri.multihotspot.ui.devicesTable
import com.oshri.multihotspot.ui.ipSortKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The network map: one tree from the phone's hotspot and its RC32s' views of their HaLow networks. */
class NetworkMapTest {

    private val home = Group(
        id = "g1", name = "Home", password = "password-g1", gateway = "192.168.44.1", prefix = 24,
        dhcpStart = "192.168.44.100", dhcpEnd = "192.168.44.200",
    )
    private val dd60Link = UsbLink(id = "u2", name = "RC32 DD60", serial = "0E5EA100DD60", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.2.1", peerIp = "10.48.2.2")
    private val config = HotspotConfig(ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01", groups = listOf(home), usbLinks = listOf(dd60Link))

    private val phoneHostMac = "2e:5e:a1:00:dd:61"
    private val usbUp = UsbStatus(
        running = true,
        devices = listOf(UsbDevice("0E5EA100DD60", "usb0", phoneHostMac, "1.6.0", UsbDevice.PID_NETWORK, "ttyACM0")),
        links = listOf(UsbLinkStatus("u2", "up", "usb0", "10.48.2.1", "10.48.2.2", 24, null, null, null)),
    )

    /** /api/clients of an RC32 on the S10's USB, as it answered (HaLowRouter 1.6.0, the phone as its router). */
    private val dd60Json = """
        {"self":"halow-router-dd60","share":true,"units":[
         {"name":"halow-router-dd60","ip":"10.48.2.2","mac":"","parent":"","gw":"10.48.2.1","fw":"1.6.0","self":true,"age_s":0},
         {"name":"halow-router-ddc4","ip":"192.168.150.100","mac":"78:5E:A1:01:DD:C4","parent":"halow-router-dd60","gw":"192.168.150.1","fw":"1.6.0","self":false,"age_s":8}],
        "devices":[
         {"mac":"78:5E:A1:01:DD:C4","ip":"192.168.150.100","iface":"halow","host":"halow-router-ddc4","rssi":-16,"noise":-89,"state":"authorized","aid":1,"unit":"halow-router-dd60","kind":"router","dhcp":true,"active":true,"last_seen_s":0,"lease_s":562,"local":true},
         {"mac":"28:5E:A1:00:DD:C5","ip":"192.168.229.100","iface":"usb","host":"Tab-S8","rssi":null,"noise":null,"state":null,"aid":null,"unit":"halow-router-ddc4","kind":"client","dhcp":true,"active":true,"last_seen_s":9,"lease_s":null,"local":false}]}
    """.trimIndent()

    private fun build(
        c: HotspotConfig = config,
        clients: List<Client> = emptyList(),
        running: Boolean = false,
        usb: UsbStatus? = usbUp,
        rc32: Map<String, Rc32State> = mapOf("u2" to Rc32State(clientsAt = NOW, clients = Rc32Clients.parse(dd60Json))),
        upstream: String? = "rmnet_data2",
        probes: Map<String, PingResult> = emptyMap(),
    ) = NetworkMap.build(c, clients, running, gatewaysKnown = true, usb = usb, rc32 = rc32, upstream = upstream, phoneName = "S10", probes = probes, nowMs = NOW)

    @Test fun theS10sNetwork() {
        val laptop = Client(mac = "3C:22:FB:10:7A:02", groupId = "g1", ip = "192.168.44.120", hostname = "laptop", connectedSinceEpoch = 0, uploadBytes = 0, rssi = -50)
        val m = build(clients = listOf(laptop), running = true)

        assertEquals(listOf(NetworkMap.INTERNET, NetworkMap.PHONE), m.nodes.take(2).map { it.key })
        val phone = m[NetworkMap.PHONE]!!
        assertEquals("Mobile data", phone.connLabel)
        // Its address in each network: the hotspot's gateway, then its end of the USB link.
        assertEquals(listOf("192.168.44.1", "10.48.2.1"), phone.addresses.map { it.ip })

        val l = m["dev:3c:22:fb:10:7a:02"]!!
        assertEquals(NetworkMap.PHONE, l.parentKey)
        assertEquals("Wi-Fi · Home", l.connLabel)
        assertEquals(MapColor.Group(0), l.color)

        // The RC32 on USB: under the phone, at its address on the link, with its link (Manage RC32).
        val dd60 = m["unit:halow-router-dd60"]!!
        assertEquals(NetworkMap.PHONE, dd60.parentKey)
        assertEquals(MapConn.USB, dd60.conn)
        assertEquals("10.48.2.2", dd60.ip)
        assertEquals("u2", dd60.linkId)
        assertEquals(MapColor.Link(0), dd60.color)
        assertEquals("1.6.0", dd60.fw)

        // The other unit, over HaLow, from DD60's entry for it.
        val ddc4 = m["unit:halow-router-ddc4"]!!
        assertEquals("unit:halow-router-dd60", ddc4.parentKey)
        assertEquals(MapConn.HALOW, ddc4.conn)
        assertEquals("192.168.150.100", ddc4.ip)
        assertEquals(-16, ddc4.rssi)
        assertEquals("78:5E:A1:01:DD:C4", ddc4.mac)
        assertFalse(ddc4.upstream)

        // An end device of DDC4.
        val tab = m["dev:28:5e:a1:00:dd:c5"]!!
        assertEquals("unit:halow-router-ddc4", tab.parentKey)
        assertEquals(MapConn.USB, tab.conn)
        assertEquals(MapColor.Conn(MapConn.USB), tab.color)
        assertEquals("halow-router-ddc4", tab.through)

        // The link between the two units is an edge, not a device.
        assertNull(m["dev:78:5e:a1:01:dd:c4"])
        // Internet, the phone, the laptop, the two units and the tablet.
        assertEquals(6, m.nodes.size)
        assertTrue(m.notes.isEmpty())
    }

    @Test fun layoutHasNoOverlapsAndEveryNodeIsDrawn() {
        val clients = (1..6).map { Client(mac = "AA:00:00:00:00:0$it", groupId = "g1", ip = "192.168.44.10$it", hostname = "d$it", connectedSinceEpoch = 0, uploadBytes = 0) }
        val m = build(clients = clients, running = true)
        val lay = layoutMap(m)
        assertEquals(m.nodes.map { it.key }.toSet(), lay.boxes.keys)
        assertEquals(m.nodes.size, lay.order.size)
        val r = lay.boxes.values.toList()
        for (i in r.indices) for (j in i + 1 until r.size) {
            val a = r[i]
            val b = r[j]
            val overlap = a.x < b.x + MapLayout.BOX_W && b.x < a.x + MapLayout.BOX_W && a.y < b.y + MapLayout.BOX_H && b.y < a.y + MapLayout.BOX_H
            assertFalse("boxes $i and $j overlap", overlap)
        }
        r.forEach {
            assertTrue(it.x >= 0 && it.x + MapLayout.BOX_W <= lay.width)
            assertTrue(it.y >= 0 && it.y + MapLayout.BOX_H <= lay.height)
        }
        // Internet above the phone, the phone above its devices.
        assertTrue(lay.boxes.getValue(NetworkMap.INTERNET).y < lay.boxes.getValue(NetworkMap.PHONE).y)
        assertTrue(lay.boxes.getValue(NetworkMap.PHONE).y < lay.boxes.getValue("dev:aa:00:00:00:00:01").y)
    }

    private fun unit(name: String, ip: String, parent: String = "", self: Boolean = false, mac: String = "", age: Long? = 3) =
        Rc32Unit(name, ip, mac, parent, "1.6.0", self, age)

    private fun dev(mac: String, unit: String, iface: String = "halow", host: String? = null, kind: String = "client", local: Boolean = true, ip: String? = "192.168.150.9") =
        Rc32Device(mac = mac, ip = ip, iface = iface, host = host, rssi = -60, unit = unit, kind = kind, active = true, lastSeenS = 1, local = local)

    @Test fun aStationRc32ShowsItsBaseBelowIt() {
        // The RC32 on USB is a HaLow station (the RC32 is the router of the phone): its base station hangs below it,
        // marked as its upstream, with the base's other devices.
        val c = config.copy(usbLinks = listOf(dd60Link.copy(mode = UsbLinkMode.RC32_ROUTER)))
        val k = Rc32Clients(
            "remote", true,
            listOf(unit("remote", "192.168.150.100", parent = "base", self = true, mac = "78:72:64:00:00:01"), unit("base", "192.168.1.57")),
            listOf(
                dev("78:72:64:00:00:01", unit = "base", host = "remote", kind = "router", local = false),
                dev("BB:00:00:00:00:01", unit = "base", iface = "eth", host = "nas", local = false),
                // The phone itself, a client of the RC32's USB LAN.
                dev(phoneHostMac.uppercase(), unit = "remote", iface = "usb", ip = "192.168.240.100"),
            ),
        )
        val m = build(c = c, rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k)))
        val base = m["unit:base"]!!
        assertEquals("unit:remote", base.parentKey)
        assertTrue(base.upstream)
        assertEquals("HaLow · upstream", base.connLabel)
        // The base's own addresses, never its client's (the entry the edge comes from is the remote's), and it
        // connects through its own parent (none), not through the remote.
        assertEquals("192.168.1.57", base.ip)
        assertNull(base.mac)
        assertNull(base.through)
        assertEquals(-60, base.rssi)
        assertEquals("unit:base", m["dev:bb:00:00:00:00:01"]!!.parentKey)
        assertEquals(MapConn.ETHERNET, m["dev:bb:00:00:00:00:01"]!!.conn)
        // Never the phone.
        assertNull(m["dev:$phoneHostMac"])
        // Internet, the phone, the two units and the NAS.
        assertEquals(5, m.nodes.size)
    }

    @Test fun anRc32ThatHasNotAnsweredIsStillShown() {
        val m = build(rc32 = mapOf("u2" to Rc32State(error = "Wrong RC32 password", wrongPassword = true)))
        val n = m["link:u2"]!!
        assertEquals(NetworkMap.PHONE, n.parentKey)
        assertEquals("10.48.2.2", n.ip)
        assertEquals("Wrong RC32 password", n.note)
        assertEquals("u2", n.linkId)

        val waiting = build(rc32 = emptyMap())["link:u2"]!!
        assertEquals("Waiting for the RC32", waiting.note)

        // A link that isn't up isn't on the map.
        val down = build(usb = usbUp.copy(links = listOf(usbUp.links[0].copy(state = "absent"))))
        assertNull(down["link:u2"])
        assertNull(down["unit:halow-router-dd60"])
        assertEquals(2, down.nodes.size)
    }

    @Test fun twoRc32sInOneHalowNetwork() {
        // Both on the phone's USB, B a HaLow client of A: each under the phone (where the phone reaches it), each once.
        val linkB = UsbLink(id = "u3", name = "RC32 B", serial = "0E5EA100DDC4", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.3.1", peerIp = "10.48.3.2")
        val c = config.copy(usbLinks = listOf(dd60Link, linkB))
        val usb = usbUp.copy(links = usbUp.links + UsbLinkStatus("u3", "up", "usb1", "10.48.3.1", "10.48.3.2", 24, null, null, null))
        val units = listOf(unit("a", "10.48.2.2"), unit("b", "192.168.150.100", parent = "a", mac = "78:72:64:00:00:0B"))
        val ka = Rc32Clients("a", true, units.map { it.copy(self = it.name == "a") }, listOf(
            dev("78:72:64:00:00:0B", unit = "a", host = "b", kind = "router"),
            dev("CC:00:00:00:00:01", unit = "a", iface = "wifi", host = "laptop"),
        ))
        val kb = Rc32Clients("b", true, units.map { it.copy(self = it.name == "b") }, listOf(
            dev("CC:00:00:00:00:01", unit = "a", iface = "wifi", host = "laptop", local = false),
        ))
        val m = build(c = c, usb = usb, rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = ka), "u3" to Rc32State(clientsAt = NOW, clients = kb)))
        assertEquals(NetworkMap.PHONE, m["unit:a"]!!.parentKey)
        assertEquals(NetworkMap.PHONE, m["unit:b"]!!.parentKey)
        assertEquals("10.48.3.2", m["unit:b"]!!.ip)
        assertEquals(1, m.nodes.count { it.key == "dev:cc:00:00:00:00:01" })
        assertEquals(MapConn.WIFI, m["dev:cc:00:00:00:00:01"]!!.conn)
        assertEquals(MapColor.Link(1), m["unit:b"]!!.color)
        // The HaLow link between them isn't an edge (each hangs from the phone), but it is known, once: A hears B in
        // its entry for it, B reports nothing of its own (older firmware).
        val cl = m.crossLinks.single()
        assertEquals("unit:b", cl.childKey)
        assertEquals("unit:a", cl.parentKey)
        assertEquals(MapConn.HALOW, cl.conn)
        assertEquals(-60, cl.link!!.routerRssi)
        assertNull(cl.link!!.clientRssi)
        assertEquals(listOf(cl), m.crossLinksOf("unit:a"))
        assertEquals(listOf(cl), m.crossLinksOf("unit:b"))
        assertTrue(m.crossLinksOf(NetworkMap.PHONE).isEmpty())
    }

    @Test fun theLinkBetweenTwoRc32sOnUsb() {
        // As above, with link status: A pings B and hears it at -58, B hears A at -61.
        val linkB = UsbLink(id = "u3", name = "RC32 B", serial = "0E5EA100DDC4", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.3.1", peerIp = "10.48.3.2")
        val c = config.copy(usbLinks = listOf(dd60Link, linkB))
        val usb = usbUp.copy(links = usbUp.links + UsbLinkStatus("u3", "up", "usb1", "10.48.3.1", "10.48.3.2", 24, null, null, null))
        val units = listOf(unit("a", "10.48.2.2"), unit("b", "192.168.150.100", parent = "a", mac = "78:72:64:00:00:0B").copy(upRssi = -61, upRttMs = 9, upLoss = 0, upAgeS = 1))
        val entry = dev("78:72:64:00:00:0B", unit = "a", host = "b", kind = "router").copy(rssi = -58, rttMs = 4, loss = 0)
        val ka = Rc32Clients("a", true, units.map { it.copy(self = it.name == "a") }, listOf(entry))
        val kb = Rc32Clients("b", true, units.map { it.copy(self = it.name == "b") }, listOf(entry.copy(local = false)))
        val m = build(c = c, usb = usb, rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = ka), "u3" to Rc32State(clientsAt = NOW, clients = kb)))
        val l = m.crossLinks.single().link!!
        // By roles, never swapped: the access point A's reading, then B's.
        assertEquals(-58, l.routerRssi)
        assertEquals(-61, l.clientRssi)
        assertEquals(4f, l.rttMs)
        assertEquals("a", l.by)
        // Still not a device of its own, and B's edge is still its USB link.
        assertNull(m["dev:78:72:64:00:00:0b"])
        assertNull(m["unit:b"]!!.link?.clientRssi)

        // Drawn just below the two boxes (one row), from A to B.
        val lay = layoutMap(m)
        val line = lay.lines.single { it.cross }
        assertEquals("unit:b", line.key)
        val a = lay.boxes.getValue("unit:a")
        val b = lay.boxes.getValue("unit:b")
        assertEquals(a.y, b.y, 0f)
        assertEquals(a.y + MapLayout.BOX_H, line.points.first().y, 0f)
        assertEquals(a.y + MapLayout.BOX_H + MapLayout.CROSS_DROP, line.points[1].y, 0f)
        assertTrue(line.points.first().x > a.x && line.points.first().x < a.x + MapLayout.BOX_W)
        assertTrue(line.points.last().x > b.x && line.points.last().x < b.x + MapLayout.BOX_W)

        // In both boxes' details, and in the table as a row of its own.
        val bText = deviceText(m["unit:b"]!!, m).lines()
        assertTrue(bText.containsAll(listOf("HaLow link to a", "  Ping: 4 ms · 0% loss · from a", "  Signal at a: -58 dBm", "  Signal at b: -61 dBm")))
        assertTrue(deviceText(m["unit:a"]!!, m).lines().contains("HaLow link to b"))
        val t = devicesTable(m, lay.order).lines()
        assertTrue(t.contains("b to a\t\t\tHaLow\ta\t4\t0\ta\t-58\t-61"))
    }

    @Test fun aFreshAnswerWinsOverAStaleOne() {
        // A stopped answering 40 s ago (its last answer stays); B answers. A's own entries and its own record lose to
        // what B says of the same devices and units.
        val linkB = UsbLink(id = "u3", name = "RC32 B", serial = "0E5EA100DDC4", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.3.1", peerIp = "10.48.3.2")
        val c = config.copy(usbLinks = listOf(dd60Link, linkB))
        val usb = usbUp.copy(links = usbUp.links + UsbLinkStatus("u3", "up", "usb1", "10.48.3.1", "10.48.3.2", 24, null, null, null))
        val units = listOf(unit("a", "10.48.2.2"), unit("b", "192.168.150.100", parent = "a", mac = "78:72:64:00:00:0B"))
        val entry = dev("78:72:64:00:00:0B", unit = "a", host = "b", kind = "router").copy(rssi = -70, rttMs = 30, loss = 0)
        val laptop = dev("CC:00:00:00:00:01", unit = "a", iface = "wifi", host = "laptop").copy(rssi = -80, rttMs = 40, loss = 0)
        val ka = Rc32Clients("a", true, units.map { it.copy(self = it.name == "a", fw = "1.6.0") }, listOf(entry, laptop))
        fun kb(laptopB: Rc32Device) = Rc32Clients("b", true, units.map { it.copy(self = it.name == "b", fw = "1.7.0") }, listOf(
            entry.copy(local = false, rssi = -50, rttMs = 3),
            laptopB,
        ))
        val freshLaptop = laptop.copy(local = false, rssi = -50, rttMs = 3)
        fun map(laptopB: Rc32Device) = build(c = c, usb = usb, rc32 = mapOf(
            "u2" to Rc32State(clientsAt = NOW - 40_000, clients = ka, error = "Wrong RC32 password"),
            "u3" to Rc32State(clientsAt = NOW, clients = kb(laptopB)),
        ))
        val m = map(freshLaptop)
        val d = m["dev:cc:00:00:00:00:01"]!!
        assertEquals(-50, d.rssi)
        assertEquals(3f, d.link!!.rttMs)
        val l = m.crossLinks.single().link!!
        assertEquals(-50, l.routerRssi)
        assertEquals(3f, l.rttMs)
        // A's record of itself is stale; B's record of A is fresh.
        assertEquals("1.7.0", m["unit:a"]!!.fw)

        // B says the laptop left: A's stale "active" doesn't bring it back.
        assertFalse(map(freshLaptop.copy(active = false))["dev:cc:00:00:00:00:01"]!!.active)

        // Both stale: as before, A's own entry.
        val old = build(c = c, usb = usb, rc32 = mapOf(
            "u2" to Rc32State(clientsAt = NOW - 40_000, clients = ka),
            "u3" to Rc32State(clientsAt = NOW - 40_000, clients = kb(freshLaptop)),
        ))
        assertNull(old["dev:cc:00:00:00:00:01"]!!.link)
        assertEquals("1.6.0", old["unit:a"]!!.fw)
    }

    @Test fun theParentsEntryForAUnitEvenWhenAnotherGatewaysIsKept() {
        // Two mesh gateways both list mesh point C, which routes through g1. g2's entry is the fresher, so it is the
        // one kept for C's MAC; the link to C is still g1's entry: g1's signal of it and g1's ping.
        val k = Rc32Clients(
            "g1", true,
            listOf(unit("g1", "10.48.2.2", self = true), unit("g2", "192.168.1.80"), unit("c", "192.168.150.30", parent = "g1", mac = "78:72:64:00:00:0C")),
            listOf(
                dev("78:72:64:00:00:0C", unit = "g2", host = "c", kind = "router", local = false).copy(rssi = -70, rttMs = 9, loss = 0, lastSeenS = 1),
                dev("78:72:64:00:00:0C", unit = "g1", host = "c", kind = "router").copy(rssi = -62, rttMs = 5, loss = 0, lastSeenS = 5),
            ),
        )
        val m = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k)))
        val c = m["unit:c"]!!
        assertEquals("unit:g1", c.parentKey)
        assertEquals(-62, c.rssi)
        assertEquals(-62, c.link!!.routerRssi)
        assertEquals(5f, c.link!!.rttMs)
        assertEquals("g1", c.link!!.by)
        // Neither entry is a device of its own.
        assertNull(m["dev:78:72:64:00:00:0c"])
    }

    @Test fun aGatewayNoLinkLeadsToIsAtTheTop() {
        // A second mesh gateway, with its own internet: at the top, under Internet, as on HaLowRouter's own map.
        val k = Rc32Clients("halow-router-dd60", false, listOf(unit("halow-router-dd60", "10.48.2.2", self = true), unit("gw2", "192.168.1.80")), listOf(
            dev("DD:00:00:00:00:01", unit = "gw2", iface = "eth", host = "printer", local = false),
            dev("DD:00:00:00:00:02", unit = "ghost", iface = "wifi", host = "tv", local = false),
        ))
        val m = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k)))
        assertEquals(NetworkMap.INTERNET, m["unit:gw2"]!!.parentKey)
        assertEquals("unit:gw2", m["dev:dd:00:00:00:00:01"]!!.parentKey)
        // A unit known only from its devices gets a box of its own.
        assertEquals(MapKind.ROUTER, m["unit:ghost"]!!.kind)
        assertEquals("unit:ghost", m["dev:dd:00:00:00:00:02"]!!.parentKey)
        // Sharing off: said.
        assertTrue(m.notes.single().startsWith("halow-router-dd60 doesn't share"))
        val lay = layoutMap(m)
        assertEquals(m.nodes.map { it.key }.toSet(), lay.boxes.keys)
    }

    @Test fun noRootNoLinksJustThePhone() {
        val m = build(usb = null, rc32 = emptyMap(), upstream = null)
        assertEquals(2, m.nodes.size)
        assertEquals("", m[NetworkMap.PHONE]!!.connLabel)
        assertNull(m[NetworkMap.PHONE]!!.ip)
        assertNotNull(layoutMap(m).boxes[NetworkMap.PHONE])
    }

    @Test fun anUpstreamWithoutAWanAddressTakesNothingFromItsClient() {
        val k = Rc32Clients(
            "remote", true,
            listOf(unit("remote", "192.168.150.100", parent = "base", self = true, mac = "78:72:64:00:00:01"), unit("base", "0.0.0.0", mac = "AA:AA:AA:AA:AA:AA")),
            listOf(dev("78:72:64:00:00:01", unit = "base", host = "remote", kind = "router", local = false, ip = "192.168.150.100")),
        )
        val base = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k)))["unit:base"]!!
        assertEquals("AA:AA:AA:AA:AA:AA", base.mac)
        assertNull(base.ip)
    }

    @Test fun aParentWithNoRecordStillGetsABox() {
        // A mesh point before its gateway's first report: its parent is named, but no record of it came.
        val k = Rc32Clients("mp", true, listOf(unit("mp", "10.48.2.2", parent = "gw", self = true)), emptyList())
        val m = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k)))
        val gw = m["unit:gw"]!!
        assertEquals("unit:mp", gw.parentKey)
        assertTrue(gw.upstream)
    }

    @Test fun aDeviceThatMovedIsUnderItsNewUnit() {
        // The laptop left DD60's access point for B's: DD60 still lists its old entry (inactive) for up to 2 h.
        val k = Rc32Clients(
            "halow-router-dd60", true,
            listOf(unit("halow-router-dd60", "10.48.2.2", self = true), unit("b", "192.168.150.101", parent = "halow-router-dd60", mac = "78:72:64:00:00:0B")),
            listOf(
                dev("78:72:64:00:00:0B", unit = "halow-router-dd60", host = "b", kind = "router"),
                Rc32Device("CC:00:00:00:00:01", "192.168.150.50", "wifi", "laptop", null, "halow-router-dd60", "client", active = false, lastSeenS = 3000, local = true),
                Rc32Device("CC:00:00:00:00:01", "192.168.4.20", "wifi", "laptop", null, "b", "client", active = true, lastSeenS = 2, local = false),
            ),
        )
        val laptop = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k)))["dev:cc:00:00:00:00:01"]!!
        assertEquals("unit:b", laptop.parentKey)
        assertEquals("192.168.4.20", laptop.ip)
        assertTrue(laptop.active)
    }

    @Test fun twoNetworksWithTheSameUnitNames() {
        // Two RC32s from different HaLow networks, both renamed "base": each stays, each with its own devices.
        val linkB = UsbLink(id = "u3", name = "Other", serial = "0E5EA100DDC4", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.3.1", peerIp = "10.48.3.2")
        val c = config.copy(usbLinks = listOf(dd60Link, linkB))
        val usb = usbUp.copy(links = usbUp.links + UsbLinkStatus("u3", "up", "usb1", "10.48.3.1", "10.48.3.2", 24, null, null, null))
        val ka = Rc32Clients("base", true, listOf(unit("base", "10.48.2.2", self = true)), listOf(dev("EE:00:00:00:00:01", unit = "base", iface = "eth", host = "cam-a")))
        val kb = Rc32Clients("base", true, listOf(unit("base", "10.48.3.2", self = true)), listOf(dev("EE:00:00:00:00:02", unit = "base", iface = "eth", host = "cam-b")))
        val m = build(c = c, usb = usb, rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = ka), "u3" to Rc32State(clientsAt = NOW, clients = kb)))
        val boards = m.nodes.filter { it.parentKey == NetworkMap.PHONE && it.kind == MapKind.ROUTER }
        assertEquals(listOf("u2", "u3"), boards.map { it.linkId })
        assertEquals(listOf("10.48.2.2", "10.48.3.2"), boards.map { it.ip })
        assertEquals(boards[0].key, m["dev:ee:00:00:00:00:01"]!!.parentKey)
        assertEquals(boards[1].key, m["dev:ee:00:00:00:00:02"]!!.parentKey)
        assertEquals(m.nodes.map { it.key }.toSet(), layoutMap(m).boxes.keys)
    }

    @Test fun upstreamNames() {
        for (n in listOf("rmnet_data0", "ccmni1", "seth_lte9", "v4-rmnet_data0", "v4-seth_lte0")) assertEquals(n, "Mobile data", NetworkMap.upstreamLabel(n))
        assertEquals("Wi-Fi", NetworkMap.upstreamLabel("wlan0"))
        assertEquals("RC32 Shed", NetworkMap.upstreamLabel("RC32 Shed"))
        assertNull(NetworkMap.upstreamLabel(" "))
    }

    @Test fun copyText() {
        val m = build()
        val t = devicesTable(m, layoutMap(m).order).lines()
        assertEquals("Name\tIP\tMAC\tConnection\tConnected through\tPing (ms)\tLoss (%)\tPinged from\tSignal at the AP (dBm)\tSignal at the remote (dBm)", t[0])
        // Every device but Internet, in map order: the phone first.
        assertEquals(m.nodes.size - 1, t.size - 1)
        assertTrue(t[1].startsWith("S10\t10.48.2.1\t"))
        assertTrue(t.any { it.startsWith("Tab-S8\t192.168.229.100\t28:5E:A1:00:DD:C5\tUSB\thalow-router-ddc4") })
        assertEquals(0xC0A80114L, ipSortKey("192.168.1.20"))
        assertNull(ipSortKey("192.168.1"))
        assertNull(ipSortKey("fe80::1"))
    }

    // ------------------------------------------------------------------ link status

    private companion object {
        const val NOW = 1_000_000L
    }

    private fun ping(ip: String, received: Int = 3, avg: Float? = 3.5f, ageMs: Long = 2_000) =
        PingResult(ip, 3, received, avg, avg, avg, NOW - ageMs)

    private fun rc32Status(wan: String, halow: String) =
        Rc32Status.parse("""{"sys":{"fw":"1.6.0"},"usb":{"mode":"lan"},"wan":{"iface":"$wan"},"halow":$halow}""")!!

    @Test fun hotspotClientLinks() {
        val laptop = Client(mac = "3C:22:FB:10:7A:02", groupId = "g1", ip = "192.168.44.120", hostname = "laptop", connectedSinceEpoch = 0, uploadBytes = 0, rssi = -50, linkDownKbps = 144_400, linkUpKbps = 86_700)
        val tv = Client(mac = "3C:22:FB:10:7A:03", groupId = "g1", ip = "192.168.44.121", hostname = "tv", connectedSinceEpoch = 0, uploadBytes = 0)
        val quiet = Client(mac = "3C:22:FB:10:7A:04", groupId = "g1", ip = "192.168.44.122", hostname = "quiet", connectedSinceEpoch = 0, uploadBytes = 0, rssi = -70)
        val m = build(
            clients = listOf(laptop, tv, quiet), running = true,
            probes = mapOf(
                "192.168.44.120" to ping("192.168.44.120"),
                "192.168.44.121" to ping("192.168.44.121", ageMs = 20_000),
                "192.168.44.122" to ping("192.168.44.122", received = 0, avg = null),
            ),
        )
        val l = m["dev:3c:22:fb:10:7a:02"]!!.link!!
        assertEquals(3.5f, l.rttMs)
        assertEquals(0, l.lossPct)
        assertEquals(Reply.OK, l.reply)
        // The phone is the access point: its reading is the router side.
        assertEquals(-50, l.routerRssi)
        assertNull(l.clientRssi)
        assertEquals(144_400L, l.downKbps)
        assertEquals(86_700L, l.upKbps)
        assertEquals("S10", l.by)
        assertEquals(2L, l.ageS)
        // A ping 20 s old says nothing, and there is nothing else.
        assertNull(m["dev:3c:22:fb:10:7a:03"]!!.link)
        // No reply: said, with the signal.
        val q = m["dev:3c:22:fb:10:7a:04"]!!.link!!
        assertEquals(Reply.NO_REPLY, q.reply)
        assertEquals(100, q.lossPct)
        assertNull(q.rttMs)
        assertEquals(-70, q.routerRssi)
    }

    @Test fun usbLinkIsThePhonesPing() {
        val m = build(probes = mapOf("10.48.2.2" to ping("10.48.2.2", avg = 1.2f)))
        val l = m["unit:halow-router-dd60"]!!.link!!
        assertEquals(1.2f, l.rttMs)
        assertEquals("S10", l.by)
        assertNull(l.routerRssi)
        assertNull(l.clientRssi)
        // Not heard from yet: still the phone's ping.
        val waiting = build(rc32 = emptyMap(), probes = mapOf("10.48.2.2" to ping("10.48.2.2", received = 0, avg = null)))["link:u2"]!!.link!!
        assertEquals(Reply.NO_REPLY, waiting.reply)

        // No ping of the phone's: the phone is the RC32's router, so the RC32's ping of its gateway is the link's.
        val json = dd60Json.replace(""""self":true,"age_s":0}""", """"self":true,"age_s":0,"up_rtt_ms":1,"up_loss":0,"up_age_s":4}""")
        val own = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = Rc32Clients.parse(json))))["unit:halow-router-dd60"]!!.link!!
        assertEquals(1f, own.rttMs)
        assertEquals("halow-router-dd60", own.by)
        assertEquals(4L, own.ageS)
        // ...not when its uplink is elsewhere.
        val viaEth = build(rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = rc32Status("eth", """{"mode":"ap"}"""), clients = Rc32Clients.parse(json))))
        assertNull(viaEth["unit:halow-router-dd60"]!!.link)
    }

    @Test fun halowLinksFromBothEnds() {
        // DDC4 is DD60's HaLow station: DD60 hears it at -16 and pings it; DDC4 hears DD60 at -61 and pings its gateway.
        val json = dd60Json
            .replace(""""self":false,"age_s":8}""", """"self":false,"age_s":8,"up_rssi":-61,"up_rtt_ms":9,"up_loss":0,"up_age_s":3}""")
            .replace(""""lease_s":562,"local":true}""", """"lease_s":562,"local":true,"rtt_ms":5,"loss":0}""")
            .replace(""""lease_s":null,"local":false}""", """"lease_s":null,"local":false,"rtt_ms":2,"loss":20}""")
        val m = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = Rc32Clients.parse(json))))
        val l = m["unit:halow-router-ddc4"]!!.link!!
        assertEquals(-16, l.routerRssi)
        assertEquals(-61, l.clientRssi)
        // The parent's ping of it first.
        assertEquals(5f, l.rttMs)
        assertEquals("halow-router-dd60", l.by)
        // As old as the answer it came in.
        assertEquals(0L, l.ageS)
        assertEquals(Reply.OK, l.reply)
        // An end device: its unit's ping.
        val tab = m["dev:28:5e:a1:00:dd:c5"]!!.link!!
        assertEquals(2f, tab.rttMs)
        assertEquals(20, tab.lossPct)
        assertEquals("halow-router-ddc4", tab.by)
        assertNull(tab.routerRssi)

        // Without the parent's ping: the child's of its gateway, with its age.
        val own = build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = Rc32Clients.parse(json.replace(""""rtt_ms":5,"loss":0""", """"rtt_ms":null""")))))
        val o = own["unit:halow-router-ddc4"]!!.link!!
        assertEquals(9f, o.rttMs)
        assertEquals("halow-router-ddc4", o.by)
        assertEquals(3L, o.ageS)
    }

    @Test fun oldRc32ReadingsAreLeftOut() {
        val json = dd60Json
            .replace(""""self":false,"age_s":8}""", """"self":false,"age_s":8,"up_rssi":-61,"up_rtt_ms":9,"up_loss":0,"up_age_s":3}""")
            .replace(""""lease_s":562,"local":true}""", """"lease_s":562,"local":true,"rtt_ms":5,"loss":0}""")
            .replace(""""lease_s":null,"local":false}""", """"lease_s":null,"local":false,"rtt_ms":2,"loss":20}""")
        val k = Rc32Clients.parse(json)
        // An answer 12 s old: its readings, as old as that.
        val m = build(rc32 = mapOf("u2" to Rc32State(clients = k, clientsAt = NOW - 12_000)))
        val l = m["unit:halow-router-ddc4"]!!.link!!
        assertEquals(5f, l.rttMs)
        assertEquals(12L, l.ageS)
        assertEquals(12L, m["dev:28:5e:a1:00:dd:c5"]!!.link!!.ageS)
        // The child's own ping: its age at the board, plus the answer's.
        val own = Rc32Clients.parse(json.replace(""""rtt_ms":5,"loss":0""", """"rtt_ms":null"""))
        assertEquals(15L, build(rc32 = mapOf("u2" to Rc32State(clients = own, clientsAt = NOW - 12_000)))["unit:halow-router-ddc4"]!!.link!!.ageS)

        // 40 s old (the board stopped answering): the devices stay as last known, their readings don't.
        val old = build(rc32 = mapOf("u2" to Rc32State(clients = k, clientsAt = NOW - 40_000, error = "Can't reach the RC32")))
        assertEquals("Can't reach the RC32", old["unit:halow-router-dd60"]!!.note)
        val ddc4 = old["unit:halow-router-ddc4"]!!
        assertEquals("unit:halow-router-dd60", ddc4.parentKey)
        assertNull(ddc4.link)
        assertNull(ddc4.rssi)
        assertNull(old["dev:28:5e:a1:00:dd:c5"]!!.link)
        assertNull(old["unit:halow-router-dd60"]!!.link)

        // A status too old: its radio's readings aren't used either.
        val st = rc32Status("usb", """{"mode":"ap","clients":[{"mac":"78:5E:A1:01:DD:C4","rssi":-44}]}""")
        val noRssi = Rc32Clients.parse(dd60Json.replace(""""rssi":-16""", """"rssi":null"""))
        fun ap(statusAge: Long) = build(rc32 = mapOf("u2" to Rc32State(status = st, statusAt = NOW - statusAge, clients = noRssi, clientsAt = NOW)))["unit:halow-router-ddc4"]!!.link
        assertEquals(-44, ap(20_000)!!.routerRssi)
        assertNull(ap(40_000))
    }

    @Test fun olderFirmwareGivesOnlyWhatItHas() {
        val m = build()
        // The AP side's signal, as before; nothing measured.
        val l = m["unit:halow-router-ddc4"]!!.link!!
        assertEquals(-16, l.routerRssi)
        assertNull(l.clientRssi)
        assertNull(l.rttMs)
        assertNull(l.lossPct)
        assertNull(l.by)
        assertEquals(Reply.UNKNOWN, l.reply)
        // Nothing known at all: no link.
        assertNull(m["dev:28:5e:a1:00:dd:c5"]!!.link)
        assertNull(m["unit:halow-router-dd60"]!!.link)
    }

    @Test fun theUsbAccessPointsOwnReading() {
        // DD60's entry for DDC4 has no signal; DD60's own status has its station's.
        val json = dd60Json.replace(""""rssi":-16""", """"rssi":null""")
        val st = rc32Status("usb", """{"mode":"ap","clients":[{"mac":"78:5E:A1:01:DD:C4","rssi":-44}]}""")
        val l = build(rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = st, clients = Rc32Clients.parse(json))))["unit:halow-router-ddc4"]!!.link!!
        assertEquals(-44, l.routerRssi)
    }

    @Test fun anUpstreamLinkKeepsItsRoles() {
        // The RC32 on USB is a HaLow station of "base" (drawn below it, upstream): the base is the router of the link.
        val c = config.copy(usbLinks = listOf(dd60Link.copy(mode = UsbLinkMode.RC32_ROUTER)))
        val remote = unit("remote", "192.168.150.100", parent = "base", self = true, mac = "78:72:64:00:00:01")
        val entry = dev("78:72:64:00:00:01", unit = "base", host = "remote", kind = "router", local = false).copy(rssi = -58)
        fun k(r: Rc32Unit, e: Rc32Device = entry) = Rc32Clients("remote", true, listOf(r, unit("base", "192.168.1.57")), listOf(e))
        val st = rc32Status("halow", """{"mode":"sta","connected":true,"rssi":-70,"bssid":"7A:72:64:00:00:AA"}""")

        // Older firmware: the remote's own reading from its status (the station's view of its access point).
        val base = build(c = c, rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = st, clients = k(remote))))["unit:base"]!!
        assertTrue(base.upstream)
        val l = base.link!!
        assertEquals(-58, l.routerRssi)
        assertEquals(-70, l.clientRssi)
        assertNull(l.rttMs)

        // Newer firmware: what the remote reports, and its ping of its gateway.
        val newer = remote.copy(upRssi = -66, upRttMs = 12, upLoss = 100)
        val n = build(c = c, rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = st, clients = k(newer))))["unit:base"]!!.link!!
        assertEquals(-58, n.routerRssi)
        assertEquals(-66, n.clientRssi)
        assertEquals(12f, n.rttMs)
        assertEquals(100, n.lossPct)
        assertEquals(Reply.NO_REPLY, n.reply)
        assertEquals("remote", n.by)

        // The base's own ping of the remote wins over the remote's.
        val p = build(c = c, rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = st, clients = k(newer, entry.copy(rttMs = 7, loss = 0)))))["unit:base"]!!.link!!
        assertEquals(7f, p.rttMs)
        assertEquals("base", p.by)
        assertEquals(Reply.OK, p.reply)

        // A station whose uplink is its Ethernet: its HaLow signal isn't this link's.
        val eth = rc32Status("eth", """{"mode":"sta","connected":true,"rssi":-70}""")
        assertNull(build(c = c, rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = eth, clients = k(remote))))["unit:base"]!!.link!!.clientRssi)
    }

    @Test fun meshPeersFromTheUsbBoard() {
        // A mesh point on USB under its gateway: its peer reading of the gateway is the child side.
        val c = config.copy(usbLinks = listOf(dd60Link.copy(mode = UsbLinkMode.RC32_ROUTER)))
        val k = Rc32Clients("mp", true, listOf(unit("mp", "10.48.2.2", parent = "gw", self = true, mac = "7A:72:64:00:00:02"), unit("gw", "192.168.1.80", mac = "AA:00:00:00:00:01")), emptyList())
        val st = rc32Status("halow", """{"mode":"mesh_point","peers":[{"mac":"7A:72:64:00:00:01","rssi":-67,"tx_ok":10,"tx_fail":1}]}""")
        val gw = build(c = c, rc32 = mapOf("u2" to Rc32State(statusAt = NOW, clientsAt = NOW, status = st, clients = k)))["unit:gw"]!!
        assertTrue(gw.upstream)
        assertEquals(-67, gw.link!!.clientRssi)
        assertNull(gw.link!!.routerRssi)
    }

    @Test fun probeTargets() {
        val clients = listOf(
            Client(mac = "AA:00:00:00:00:01", groupId = "g1", ip = "192.168.44.101", hostname = null, connectedSinceEpoch = 0, uploadBytes = 0),
            Client(mac = "AA:00:00:00:00:02", groupId = "g1", ip = null, hostname = null, connectedSinceEpoch = 0, uploadBytes = 0),
        )
        assertEquals(listOf("192.168.44.101", "10.48.2.2"), NetworkMap.probeTargets(config, clients, usbUp))
        // A link waiting for its board, or down: nothing to ping there.
        val noPeer = usbUp.copy(links = listOf(usbUp.links[0].copy(reason = "no_peer_yet")))
        assertEquals(listOf("192.168.44.101"), NetworkMap.probeTargets(config, clients, noPeer))
        assertEquals(emptyList<String>(), NetworkMap.probeTargets(config, emptyList(), null))
    }
}
