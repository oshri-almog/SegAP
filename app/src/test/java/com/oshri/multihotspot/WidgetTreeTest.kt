package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Client
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.netmap.MapColor
import com.oshri.multihotspot.netmap.MapConn
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.netmap.PingResult
import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32Device
import com.oshri.multihotspot.rc32.Rc32State
import com.oshri.multihotspot.rc32.Rc32Unit
import com.oshri.multihotspot.ui.Quality
import com.oshri.multihotspot.widget.HINTS_EVERY_MS
import com.oshri.multihotspot.widget.WidgetRow
import com.oshri.multihotspot.widget.WidgetRowKind
import com.oshri.multihotspot.widget.listRedrawDue
import com.oshri.multihotspot.widget.widgetEmptyText
import com.oshri.multihotspot.widget.widgetRows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The widget's device list: the network map's tree as rows with tree guides. */
class WidgetTreeTest {

    private val home = Group(
        id = "g1", name = "Home", password = "password-g1", gateway = "192.168.44.1", prefix = 24,
        dhcpStart = "192.168.44.100", dhcpEnd = "192.168.44.200",
    )
    private val guests = Group(
        id = "g2", name = "Guests", password = "password-g2", gateway = "192.168.45.1", prefix = 24,
        dhcpStart = "192.168.45.100", dhcpEnd = "192.168.45.200",
    )
    private val dd60Link = UsbLink(id = "u2", name = "RC32 DD60", serial = "2884859DDD60", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.2.1", peerIp = "10.48.2.2")
    private val config = HotspotConfig(ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01", groups = listOf(home, guests), usbLinks = listOf(dd60Link))

    private val phoneHostMac = "2e:84:85:9d:dd:61"
    private val usbUp = UsbStatus(
        running = true,
        devices = listOf(UsbDevice("2884859DDD60", "usb0", phoneHostMac, "1.6.0", UsbDevice.PID_NETWORK, "ttyACM0")),
        links = listOf(UsbLinkStatus("u2", "up", "usb0", "10.48.2.1", "10.48.2.2", 24, null, null, null)),
    )

    /** /api/clients of an RC32 on the S10's USB (HaLowRouter 1.6.0): DD60, DDC4 over HaLow, a tablet on DDC4's USB. */
    private val dd60Json = """
        {"self":"halow-router-dd60","share":true,"units":[
         {"name":"halow-router-dd60","ip":"10.48.2.2","mac":"","parent":"","gw":"10.48.2.1","fw":"1.6.0","self":true,"age_s":0},
         {"name":"halow-router-ddc4","ip":"192.168.150.100","mac":"78:72:64:ED:DD:C4","parent":"halow-router-dd60","gw":"192.168.150.1","fw":"1.6.0","self":false,"age_s":8}],
        "devices":[
         {"mac":"78:72:64:ED:DD:C4","ip":"192.168.150.100","iface":"halow","host":"halow-router-ddc4","rssi":-16,"noise":-89,"state":"authorized","aid":1,"unit":"halow-router-dd60","kind":"router","dhcp":true,"active":true,"last_seen_s":0,"lease_s":562,"local":true},
         {"mac":"28:84:85:9D:DD:C5","ip":"192.168.229.100","iface":"usb","host":"Tab-S8","rssi":null,"noise":null,"state":null,"aid":null,"unit":"halow-router-ddc4","kind":"client","dhcp":true,"active":true,"last_seen_s":9,"lease_s":null,"local":false}]}
    """.trimIndent()

    private fun build(
        clients: List<Client> = emptyList(),
        running: Boolean = false,
        usb: UsbStatus? = usbUp,
        rc32: Map<String, Rc32State> = mapOf("u2" to Rc32State(clientsAt = NOW, clients = Rc32Clients.parse(dd60Json))),
        c: HotspotConfig = config,
        probes: Map<String, PingResult> = emptyMap(),
    ) = NetworkMap.build(c, clients, running, gatewaysKnown = true, usb = usb, rc32 = rc32, upstream = "rmnet_data2", phoneName = "S10", probes = probes, nowMs = NOW)

    private fun client(mac: String, group: String, ip: String?, host: String?, rssi: Int? = null) =
        Client(mac = mac, groupId = group, ip = ip, hostname = host, connectedSinceEpoch = 0, uploadBytes = 0, rssi = rssi)

    private fun unit(name: String, ip: String, parent: String = "", self: Boolean = false, mac: String = "") =
        Rc32Unit(name, ip, mac, parent, "1.6.0", self, 3)

    private fun dev(mac: String, unit: String, host: String?, iface: String = "halow", kind: String = "client", ip: String? = "192.168.150.9", active: Boolean = true) =
        Rc32Device(mac = mac, ip = ip, iface = iface, host = host, rssi = -60, unit = unit, kind = kind, active = active, lastSeenS = 1, local = true)

    /** The rows as the widget draws them: guide, name with its count, then the IP and the hint (or note). */
    private fun text(rows: List<WidgetRow>): List<String> = rows.map { r ->
        listOfNotNull(r.guide + r.name + (r.count?.let { " ($it)" } ?: ""), r.ip, r.note ?: r.hintText.ifEmpty { null }).joinToString("  ")
    }

    @Test fun nothingBelowThePhoneIsAnEmptyList() {
        // Hotspot off, no RC32: nothing to list; the widget says the hotspot is off.
        assertTrue(widgetRows(build(usb = null, rc32 = emptyMap()), hotspotRunning = false).isEmpty())
        assertEquals("Hotspot off", widgetEmptyText(EngineState.STOPPED, busy = false, reasonKnown = false))
        assertEquals("Hotspot off", widgetEmptyText(EngineState.FAILED, busy = false, reasonKnown = true))
        assertEquals("Hotspot off", widgetEmptyText(EngineState.UNKNOWN, busy = false, reasonKnown = false))
        // Hotspot on without devices: the list is still empty (no lone phone), and it says so, as it always did.
        assertTrue(widgetRows(build(usb = null, rc32 = emptyMap(), running = true), hotspotRunning = true).isEmpty())
        assertEquals("No devices connected", widgetEmptyText(EngineState.RUNNING, busy = false, reasonKnown = false))
        // Neither on nor off yet.
        assertEquals("No devices", widgetEmptyText(EngineState.STARTING, busy = false, reasonKnown = false))
        assertEquals("No devices", widgetEmptyText(EngineState.STOPPED, busy = true, reasonKnown = false))
        assertEquals("No devices", widgetEmptyText(EngineState.UNKNOWN, busy = false, reasonKnown = true))
    }

    @Test fun eachNetworkWithItsDevices() {
        val clients = listOf(
            client("AA:00:00:00:00:03", "g2", "192.168.45.100", "tv"),
            client("AA:00:00:00:00:01", "g1", "192.168.44.120", "laptop", rssi = -50),
            client("AA:00:00:00:00:02", "g1", null, "pixel", rssi = -81),
        )
        val rows = widgetRows(build(clients = clients, running = true, usb = null, rc32 = emptyMap()), hotspotRunning = true)
        // Networks in the config's order (Home first though a Guests device came first), devices by name; the
        // device without an address yet shows "…" as before.
        assertEquals(
            listOf(
                "S10 (3)",
                "├─Home (2)",
                "│ ├─laptop  192.168.44.120  -50 dBm",
                "│ └─pixel  …  -81 dBm",
                "└─Guests (1)",
                "  └─tv  192.168.45.100",
            ),
            text(rows),
        )
        assertEquals(listOf(0, 1, 2, 2, 1, 2), rows.map { it.depth })
        assertEquals(
            listOf(WidgetRowKind.PHONE, WidgetRowKind.NETWORK, WidgetRowKind.DEVICE, WidgetRowKind.DEVICE, WidgetRowKind.NETWORK, WidgetRowKind.DEVICE),
            rows.map { it.kind },
        )
        assertEquals(listOf(true, true, false, false, true, false), rows.map { it.isGroup })
        // A network and its devices in that network's colour, as the map and the Status tab draw them.
        assertEquals(listOf(MapColor.Group(0), MapColor.Group(0), MapColor.Group(0)), rows.subList(1, 4).map { it.color })
        assertEquals(MapColor.Group(1), rows[4].color)
        assertEquals(listOf("net:0:Home", "dev:aa:00:00:00:00:01"), rows.subList(1, 3).map { it.key })
        // The signal in its quality, as on the map.
        assertEquals(Quality.GOOD, rows[2].hint.single { it.q != null }.q)
    }

    @Test fun anRc32WithItsUnitsAndTheirDevices() {
        val rows = widgetRows(build(), hotspotRunning = false)
        // Hotspot off: just the RC32's side. DDC4 is DD60's HaLow station (the signal at DD60; DDC4 doesn't report
        // its own: "–"), the tablet on DDC4's USB.
        assertEquals(
            listOf(
                "S10 (1)",
                "└─halow-router-dd60 (1)  10.48.2.2",
                "  └─halow-router-ddc4 (1)  192.168.150.100  –/-16 dBm",
                "    └─Tab-S8  192.168.229.100",
            ),
            text(rows),
        )
        assertEquals(listOf(WidgetRowKind.PHONE, WidgetRowKind.ROUTER, WidgetRowKind.ROUTER, WidgetRowKind.DEVICE), rows.map { it.kind })
        assertEquals(listOf(MapColor.Link(0), MapColor.Conn(MapConn.HALOW), MapColor.Conn(MapConn.USB)), rows.drop(1).map { it.color })
        assertEquals(listOf("phone", "unit:halow-router-dd60", "unit:halow-router-ddc4", "dev:28:84:85:9d:dd:c5"), rows.map { it.key })
    }

    @Test fun guidesBelowAnAncestorWithMoreToComeAndAfterTheLast() {
        // A unit's own devices come before the units below it (as the map lays them out), so its sub-unit is its last
        // child; the network above the RC32 keeps its line going down past its own devices.
        val k = Rc32Clients(
            "a", true,
            listOf(unit("a", "10.48.2.2", self = true), unit("b", "192.168.150.100", parent = "a", mac = "78:72:64:00:00:0B")),
            listOf(
                dev("78:72:64:00:00:0B", unit = "a", host = "b", kind = "router"),
                dev("CC:00:00:00:00:01", unit = "a", host = "printer", iface = "wifi", ip = "192.168.150.20"),
                dev("CC:00:00:00:00:02", unit = "a", host = "cam", ip = "192.168.150.21"),
                dev("DD:00:00:00:00:01", unit = "b", host = "nas", iface = "eth", ip = "192.168.150.30"),
            ),
        )
        val clients = listOf(client("AA:00:00:00:00:01", "g1", "192.168.44.120", "laptop"))
        val rows = widgetRows(build(clients = clients, running = true, rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k))), hotspotRunning = true)
        assertEquals(
            listOf(
                "S10 (4)",
                "├─Home (1)",
                "│ └─laptop  192.168.44.120",
                "└─a (3)  10.48.2.2",
                "  ├─cam  192.168.150.21  -60 dBm",
                "  ├─printer  192.168.150.20  -60 dBm",
                "  └─b (1)  192.168.150.100  –/-60 dBm",
                "    └─nas  192.168.150.30  -60 dBm",
            ),
            text(rows),
        )
        // Every row's guide is two cells a level below the root.
        rows.forEach { assertEquals(2 * it.depth, it.guide.length) }
        // The HaLow side by connection, as on the map.
        assertEquals(MapColor.Conn(MapConn.WIFI), rows.single { it.name == "printer" }.color)
        assertEquals(MapColor.Conn(MapConn.ETHERNET), rows.single { it.name == "nas" }.color)
    }

    @Test fun aRunningHotspotWithoutDevicesSaysSoUnderThePhone() {
        val rows = widgetRows(build(running = true), hotspotRunning = true)
        assertEquals(
            listOf(
                "S10 (1)",
                "├─No devices connected",
                "└─halow-router-dd60 (1)  10.48.2.2",
                "  └─halow-router-ddc4 (1)  192.168.150.100  –/-16 dBm",
                "    └─Tab-S8  192.168.229.100",
            ),
            text(rows),
        )
        assertEquals(WidgetRowKind.NOTE, rows[1].kind)
        assertFalse(rows[1].isGroup)
    }

    @Test fun aUnitNoLinkLeadsToIsARootOfItsOwn() {
        // A second gateway with its own internet (at the top of the map, under Internet) and a unit known only from
        // its devices: each a root after the phone's tree.
        val k = Rc32Clients("halow-router-dd60", true, listOf(unit("halow-router-dd60", "10.48.2.2", self = true), unit("gw2", "192.168.1.80")), listOf(
            dev("DD:00:00:00:00:01", unit = "gw2", host = "printer", iface = "eth"),
            dev("DD:00:00:00:00:02", unit = "ghost", host = "tv", iface = "wifi"),
        ))
        val rows = widgetRows(build(rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k))), hotspotRunning = false)
        assertEquals(
            listOf(
                "S10",
                "└─halow-router-dd60  10.48.2.2",
                "gw2 (1)  192.168.1.80",
                "└─printer  192.168.150.9  -60 dBm",
                "ghost (1)",
                "└─tv  192.168.150.9  -60 dBm",
            ),
            text(rows),
        )
        assertEquals(listOf(0, 1, 0, 1, 0, 1), rows.map { it.depth })
    }

    @Test fun notesUpstreamPingsAndDevicesSeenAWhileAgo() {
        // An RC32 that refused SegAP: where the phone reaches it, with what is wrong instead of a link.
        val refused = widgetRows(build(rc32 = mapOf("u2" to Rc32State(error = "Wrong RC32 password", wrongPassword = true))), hotspotRunning = false)
        assertEquals(listOf("S10", "└─RC32 DD60  10.48.2.2  Wrong RC32 password"), text(refused))
        assertEquals(WidgetRowKind.ROUTER, refused[1].kind)

        // The RC32 is a HaLow station: its base hangs below it on the map, and says it is its upstream.
        val c = config.copy(usbLinks = listOf(dd60Link.copy(mode = UsbLinkMode.RC32_ROUTER)))
        val k = Rc32Clients(
            "remote", true,
            listOf(unit("remote", "192.168.150.100", parent = "base", self = true, mac = "78:72:64:00:00:01"), unit("base", "192.168.1.57")),
            listOf(
                dev("78:72:64:00:00:01", unit = "base", host = "remote", kind = "router"),
                dev("BB:00:00:00:00:01", unit = "base", host = "nas", iface = "eth", active = false),
            ),
        )
        val station = widgetRows(build(c = c, rc32 = mapOf("u2" to Rc32State(clientsAt = NOW, clients = k))), hotspotRunning = false)
        assertEquals(
            listOf(
                "S10 (1)",
                "└─remote (1)  10.48.2.2",
                "  └─base (1)  192.168.1.57  upstream · –/-60 dBm",
                "    └─nas  192.168.150.9  -60 dBm",
            ),
            text(station),
        )
        // Seen a while ago: dimmed.
        assertFalse(station.last().active)
        assertTrue(station[2].active)

        // The phone's own ping of a hotspot device, as the map shows it.
        val laptop = client("AA:00:00:00:00:01", "g1", "192.168.44.120", "laptop", rssi = -50)
        val pinged = widgetRows(
            build(clients = listOf(laptop), running = true, usb = null, rc32 = emptyMap(), probes = mapOf("192.168.44.120" to PingResult("192.168.44.120", 3, 3, 3.5f, 3.5f, 3.5f, NOW - 2_000))),
            hotspotRunning = true,
        )
        assertEquals("-50 dBm · 3.5 ms", pinged.last().hintText)
    }

    @Test fun theListIsSentAgainWhenItChangesAndLinkValuesAtMostEvery15s() {
        val rows = widgetRows(build(), hotspotRunning = false)
        assertFalse(listRedrawDue(rows, rows, 0))
        assertTrue(listRedrawDue(rows, null, 0))
        // A device more, or a name or an address that changed: at once.
        assertTrue(listRedrawDue(rows, rows.dropLast(1), 0))
        assertTrue(listRedrawDue(rows, rows.map { if (it.kind == WidgetRowKind.DEVICE) it.copy(ip = "192.168.229.101") else it }, 0))
        // Only a signal moved: not within 15 s of the last time.
        val moved = rows.map { if (it.kind == WidgetRowKind.DEVICE) it.copy(hint = listOf(com.oshri.multihotspot.ui.Part("-70 dBm"))) else it }
        assertFalse(listRedrawDue(moved, rows, HINTS_EVERY_MS - 1))
        assertTrue(listRedrawDue(moved, rows, HINTS_EVERY_MS))
    }

    companion object {
        const val NOW = 1_000_000L
    }
}
