package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.StaticLease
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.rc32.UsbOps
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** HotspotController's USB decisions (UsbOps): what the engine's USB part runs, what an RC32 is told, removals. */
class UsbControllerTest {

    private fun group(id: String, gw: String, name: String = id.uppercase(), reach: List<String> = emptyList(), on: Boolean = true) = Group(
        id = id, name = name, password = "password-$id", gateway = gw, prefix = 24,
        dhcpStart = gw.substringBeforeLast('.') + ".100", dhcpEnd = gw.substringBeforeLast('.') + ".200",
        canReach = reach, enabled = on,
    )

    private val phone = UsbLink(
        id = "u1", name = "Roof", serial = "2A5EA10DDDC4", mode = UsbLinkMode.PHONE_ROUTER,
        gateway = "10.48.1.1", prefix = 24, peerIp = "10.48.1.2", dns1 = "9.9.9.9", dns2 = "",
    )
    private val rc32 = UsbLink(id = "u2", name = "Shed", serial = "0E5EA1000009", gateway = "10.48.2.1", peerIp = "10.48.2.2")

    private val config = HotspotConfig(
        ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01",
        groups = listOf(group("g1", "192.168.10.1", "Home"), group("g2", "192.168.20.1", "Guest")),
        usbLinks = listOf(phone, rc32),
    )

    private fun text(c: HotspotConfig, applied: HotspotConfig?, running: Boolean) = UsbOps.usbConfFor(c, applied, running, 10123)!!

    private fun line(text: String, prefix: String) = text.lines().first { it.startsWith(prefix) }

    // ------------------------------------------------------------------ usb.conf: where the networks come from

    @Test fun groupEditsWaitForApplyWhileTheHotspotRuns() {
        val applied = config
        // Home's gateway edited (not applied yet): the hotspot still runs 192.168.10.0/24.
        val edited = config.copy(groups = config.groups.map { if (it.id == "g1") it.copy(gateway = "192.168.30.1", dhcpStart = "192.168.30.100", dhcpEnd = "192.168.30.200") else it })
        assertNotEquals(applied.normalized(), edited.normalized()) // the hotspot asks for Apply
        val before = text(config, applied, running = true)
        assertEquals(before, text(edited, applied, running = true))
        assertTrue(line(before, "NETS").contains("192.168.10.0/24"))
        // Applied (the running hotspot now has it), or the hotspot is off: the saved subnet.
        assertTrue(line(text(edited, edited, running = true), "NETS").contains("192.168.30.0/24"))
        assertTrue(line(text(edited, applied, running = false), "NETS").contains("192.168.30.0/24"))
        assertEquals("APP 10123", text(config, null, running = false).lines().first())
    }

    @Test fun networkSwitchedOnOrOffWaitsForApplyToo() {
        val applied = config
        val guestOff = config.copy(groups = config.groups.map { if (it.id == "g2") it.copy(enabled = false) else it })
        assertTrue(line(text(guestOff, applied, running = true), "NETS").contains("192.168.20.0/24"))
        assertFalse(line(text(guestOff, applied, running = false), "NETS").contains("192.168.20.0/24"))
    }

    @Test fun accessToALinkAppliesAtOnce() {
        // The link editor lets Home reach the RC32 side: that is a link setting, never asks for Apply, so it can't
        // wait for one either.
        val applied = config
        val reach = config.copy(groups = config.groups.map { if (it.id == "g1") it.copy(canReach = listOf("u1")) else it })
        assertEquals(applied.normalized(), reach.normalized())
        val before = text(config, applied, running = true)
        val after = text(reach, applied, running = true)
        assertTrue(line(before, "LINK u1").endsWith(" -"))
        assertTrue(line(after, "LINK u1").endsWith(" 192.168.10.0/24"))
    }

    @Test fun linksComeFromTheSavedConfigAndNoLinkMeansNoFile() {
        val applied = config.copy(usbLinks = emptyList())
        assertTrue(text(config, applied, running = true).contains("LINK u2 rc32 0E5EA1000009"))
        val off = config.copy(usbLinks = config.usbLinks.map { it.copy(enabled = false) })
        assertNull(UsbOps.usbConfFor(off, config, true, 1))
        assertNull(UsbOps.usbConfFor(config.copy(usbLinks = emptyList()), null, false, 1))
    }

    // ------------------------------------------------------------------ names

    private val usb = UsbStatus(
        running = true,
        links = listOf(
            UsbLinkStatus("u2", "up", "usb1", "192.168.222.100", "192.168.222.1", 24, true, "61001", null),
            UsbLinkStatus("u1", "up", "usb0", "10.48.1.1", "10.48.1.2", 24, null, null, null),
        ),
    )

    @Test fun upstreamNames() {
        assertEquals("RC32 Shed", UsbOps.upstreamName("61001", usb, config))
        // An RC32 table SegAP can't place (a link deleted meanwhile): still not a bare number.
        assertEquals("RC32", UsbOps.upstreamName("61003", usb, config))
        assertEquals("RC32", UsbOps.upstreamName("61001", null, config))
        assertEquals("rmnet_data1", UsbOps.upstreamName("rmnet_data1", usb, config))
        assertEquals("wlan0", UsbOps.upstreamName("wlan0", usb, config))
        assertEquals("", UsbOps.upstreamName("", usb, config))
        assertEquals("6100", UsbOps.upstreamName("6100", usb, config))
        assertEquals("610011", UsbOps.upstreamName("610011", usb, config))
    }

    // ------------------------------------------------------------------ removals

    @Test fun deletingALinkRemovesAccessToIt() {
        val c = config.copy(
            groups = config.groups.map { it.copy(canReach = listOf("g1", "g2", "u1", "u2").filter { id -> id != it.id }) },
            usbLinks = listOf(phone.copy(canReach = listOf("g1", "u2")), rc32.copy(canReach = listOf("u1"))),
        )
        val d = UsbOps.withoutLink(c, "u1")
        assertEquals(listOf("u2"), d.usbLinks.map { it.id })
        assertEquals(emptyList<String>(), d.usbLinks[0].canReach)
        assertEquals(listOf("g2", "u2"), d.group("g1")!!.canReach)
        assertEquals(listOf("g1", "u2"), d.group("g2")!!.canReach)
    }

    @Test fun deletingANetworkRemovesAccessFromLinksToo() {
        val c = config.copy(
            groups = config.groups.map { if (it.id == "g1") it.copy(canReach = listOf("g2", "u1")) else it.copy(canReach = listOf("g1")) },
            usbLinks = listOf(phone.copy(canReach = listOf("g1", "u2")), rc32.copy(canReach = listOf("g2", "g1"))),
            staticLeases = listOf(StaticLease("aa:bb:cc:dd:ee:01", "g1", "192.168.10.50"), StaticLease("aa:bb:cc:dd:ee:02", "g2", "192.168.20.50")),
        )
        val d = UsbOps.withoutGroup(c, "g1")
        assertEquals(listOf("g2"), d.groups.map { it.id })
        assertEquals(emptyList<String>(), d.group("g2")!!.canReach)
        assertEquals(listOf("u2"), d.usbLink("u1")!!.canReach)
        assertEquals(listOf("g2"), d.usbLink("u2")!!.canReach)
        assertEquals(listOf("g2"), d.staticLeases.map { it.groupId })
    }

    @Test fun linkErrorsOnlyConcernTheLink() {
        // Guest now overlaps the other link's remote subnet: that is Shed's problem, not Roof's.
        val c = config.copy(usbLinks = listOf(phone, rc32.copy(remoteSubnets = listOf("192.168.20.0/24"))))
        assertTrue(UsbOps.linkErrors(c, phone).isEmpty())
        assertTrue(UsbOps.linkErrors(c, c.usbLink("u2")!!).isNotEmpty())
        // A pair problem reported on the first link names the second.
        val twin = rc32.copy(id = "u3", name = "Twin", serial = phone.serial)
        val withTwin = config.copy(usbLinks = listOf(phone, twin))
        assertTrue(UsbOps.linkErrors(withTwin, twin).any { it.contains("same RC32") })
        // The global limit concerns every link.
        val many = config.copy(usbLinks = (1..5).map { rc32.copy(id = "u$it", name = "R$it", serial = "AAAAAAAAAA0$it") })
        assertTrue(UsbOps.linkErrors(many, many.usbLinks[0]).contains("At most 4 USB links"))
    }

    // ------------------------------------------------------------------ what the RC32 is told

    private fun json(cmd: String): JSONObject {
        assertTrue(cmd.startsWith("config set {"))
        assertFalse(cmd.contains('\n'))
        return JSONObject(cmd.removePrefix("config set "))
    }

    @Test fun uplinkModeCommand() {
        val o = json(UsbOps.modeCommand(phone, UsbLinkMode.PHONE_ROUTER, sendWanAdmin = true))
        assertEquals("wan", o.getJSONObject("usb").getString("mode"))
        assertTrue(o.getJSONObject("usb").getBoolean("wan_admin"))
        val u = o.getJSONObject("wan").getJSONObject("ifs").getJSONObject("usb")
        assertFalse(u.getBoolean("dhcp"))
        assertEquals("10.48.1.2", u.getString("ip"))
        assertEquals("255.255.255.0", u.getString("mask"))
        assertEquals("10.48.1.1", u.getString("gw"))
        assertEquals("9.9.9.9", u.getString("dns1"))
        assertEquals("", u.getString("dns2"))
        // Never the legacy wan.* keys (they would edit the board's primary uplink).
        assertEquals(setOf("ifs"), o.getJSONObject("wan").keySet())
        // The board already has an admin setting: left as the user set it.
        assertFalse(json(UsbOps.modeCommand(phone, UsbLinkMode.PHONE_ROUTER, sendWanAdmin = false)).getJSONObject("usb").has("wan_admin"))
    }

    @Test fun lanModeCommand() {
        val o = json(UsbOps.modeCommand(rc32, UsbLinkMode.RC32_ROUTER, sendWanAdmin = true))
        assertEquals("""{"usb":{"mode":"lan"}}""", o.toString())
    }

    // ------------------------------------------------------------------ a managed HaLow network (NAT off on the RC32's HaLow LAN)

    /** An RC32's console "config": a HaLow access point on 192.168.150.0/24, USB its only uplink. */
    private fun board(halowMode: String = "ap", eth: String = "lan", wifi: String = "ap", lan: String = """{"ip":"192.168.150.1","mask":"255.255.255.0","nat":true}""") =
        JSONObject("""{"halow":{"mode":"$halowMode","lan":$lan},"eth":{"mode":"$eth"},"wifi":{"mode":"$wifi"},"usb":{"mode":"wan"},
                       "wan":{"order":["eth","wifi","halow","usb"]}}""")

    @Test fun managedHalowPlan() {
        val p = UsbOps.managedHalowPlan(phone, board(), on = true)
        assertTrue(p.problems.isEmpty())
        assertTrue(p.warnings.isEmpty())
        // Its HaLow LAN gets listed behind the RC32 (routed by the phone, NAT'ed by the phone's internet).
        assertEquals("192.168.150.0/24", p.halowLan)
        assertEquals("""{"halow":{"lan":{"nat":false}}}""", json(p.command).toString())
        // Turning it off: NAT back on, nothing to check.
        val off = UsbOps.managedHalowPlan(phone, board(halowMode = "mesh_gw"), on = false)
        assertTrue(off.problems.isEmpty())
        assertEquals("""{"halow":{"lan":{"nat":true}}}""", json(off.command).toString())
    }

    @Test fun managedHalowRefusals() {
        fun problems(l: UsbLink, b: JSONObject) = UsbOps.managedHalowPlan(l, b, on = true).problems
        // The link needs a way out for the HaLow devices: the phone's internet or the tailnet.
        assertEquals(1, problems(phone.copy(internet = false, tailscale = false), board()).size)
        assertTrue(problems(phone.copy(internet = false, tailscale = true), board()).isEmpty())
        // Only where the phone is the router.
        assertTrue(problems(rc32, board()).any { it.contains("Phone is the router") })
        // Only an access point has a HaLow network of its own; a mesh gateway needs its NAT.
        assertTrue(problems(phone, board(halowMode = "mesh_gw")).single().contains("mesh gateway"))
        assertTrue(problems(phone, board(halowMode = "sta")).single().contains("station"))
        assertTrue(problems(phone, board(halowMode = "mesh_point")).single().contains("mesh point"))
        assertTrue(problems(phone, board(halowMode = "off")).single().contains("off"))
        assertTrue(problems(phone, board(lan = """{"ip":"x","mask":"255.255.255.0"}""")).single().contains("halow.lan"))
        assertTrue(problems(phone, JSONObject("{}")).isNotEmpty())
    }

    @Test fun managedHalowWarnsAboutOtherUplinks() {
        val w = UsbOps.managedHalowPlan(phone, board(eth = "wan", wifi = "apsta"), on = true)
        assertTrue(w.problems.isEmpty())
        assertTrue(w.warnings.single().contains("Ethernet, Wi-Fi client"))
        assertTrue(w.warnings.single().contains("wan.order"))
        assertEquals(1, UsbOps.managedHalowPlan(phone, board(wifi = "sta"), on = true).warnings.size)
        // Its rescue AP and a LAN on Ethernet are no uplinks.
        assertTrue(UsbOps.managedHalowPlan(phone, board(eth = "lan", wifi = "ap"), on = true).warnings.isEmpty())
    }

    @Test fun modeCommandsKeepAManagedHalowNetwork() {
        // "Set up the RC32" on a managed link sends its NAT off again; the RC32 becoming the router gets it back.
        assertFalse(json(UsbOps.modeCommand(phone, UsbLinkMode.PHONE_ROUTER, false, halowNat = false)).getJSONObject("halow").getJSONObject("lan").getBoolean("nat"))
        assertTrue(json(UsbOps.modeCommand(rc32, UsbLinkMode.RC32_ROUTER, false, halowNat = true)).getJSONObject("halow").getJSONObject("lan").getBoolean("nat"))
        assertFalse(json(UsbOps.modeCommand(phone, UsbLinkMode.PHONE_ROUTER, false)).has("halow"))
        assertEquals("""{"halow":{"lan":{"nat":true}}}""", json(UsbOps.halowNatCommand(true)).toString())
    }

    @Test fun subnetAndPasswordCommands() {
        val lan = json(UsbOps.moveSubnetCommand(171)).getJSONObject("usb").getJSONObject("lan")
        assertEquals("192.168.171.1", lan.getString("ip"))
        assertEquals("255.255.255.0", lan.getString("mask"))
        assertEquals("192.168.171.100", lan.getString("dhcp_start"))
        assertEquals("192.168.171.199", lan.getString("dhcp_end"))
        // Quotes, backslashes and spaces survive as one JSON string on one line.
        val tricky = "a\"b\\c d'e}"
        assertEquals(tricky, json(UsbOps.passwordCommand(tricky)).getJSONObject("sys").getString("admin_pass"))
        assertNull(UsbOps.adminPassProblem("abcd"))
        assertEquals("At least 4 characters", UsbOps.adminPassProblem("abc"))
        assertEquals("At most 63 characters", UsbOps.adminPassProblem("x".repeat(64)))
        assertEquals("Use plain ASCII characters only", UsbOps.adminPassProblem("pässwörd"))
    }

    @Test fun addressingChanges() {
        assertFalse(UsbOps.addressingChanged(phone, phone.copy(name = "Other", internet = false, canReach = listOf("g1"))))
        assertTrue(UsbOps.addressingChanged(phone, phone.copy(peerIp = "10.48.1.3")))
        assertTrue(UsbOps.addressingChanged(phone, phone.copy(dns2 = "8.8.8.8")))
        assertTrue(UsbOps.addressingChanged(null, phone))
    }

    @Test fun aWholeConfigSavedAtOnceTellsPluggedInBoardsTheirNewAddressing() {
        val plugged = setOf(phone.serial, rc32.serial)
        fun setUp(new: HotspotConfig, on: Set<String> = plugged) = UsbOps.linksToSetUp(config, new) { it in on }
        fun with(l: UsbLink) = config.copy(usbLinks = config.usbLinks.map { if (it.id == l.id) l else it })
        // The phone-is-the-router link's address, its RC32's, its DNS: the board is told (it restarts).
        assertEquals(listOf("u1"), setUp(with(phone.copy(gateway = "10.48.9.1", peerIp = "10.48.9.2"))))
        assertEquals(listOf("u1"), setUp(with(phone.copy(dns1 = "1.1.1.1"))))
        // Not plugged in, switched off, or nothing the board holds changed: nothing to tell.
        assertEquals(emptyList<String>(), setUp(with(phone.copy(peerIp = "10.48.1.9")), on = setOf(rc32.serial)))
        assertEquals(emptyList<String>(), setUp(with(phone.copy(peerIp = "10.48.1.9", enabled = false))))
        assertEquals(emptyList<String>(), setUp(with(phone.copy(name = "Mast", internet = false))))
        // An RC32-is-the-router link's (pre-filled) addressing isn't written into its board; nor is a new link's.
        assertEquals(emptyList<String>(), setUp(with(rc32.copy(gateway = "10.48.7.1"))))
        val added = phone.copy(id = "u3", serial = "0E5EA1000099", gateway = "10.48.5.1", peerIp = "10.48.5.2")
        assertEquals(emptyList<String>(), setUp(config.copy(usbLinks = config.usbLinks + added), plugged + added.serial))
        // Except a new link's board that must be told its role (one that runs SegAP itself), if it is plugged in.
        fun role(l: UsbLink, on: Set<String>) = UsbOps.linksToSetUp(config, config.copy(usbLinks = config.usbLinks + l), needsRole = { true }) { it in on }
        assertEquals(listOf("u3"), role(added, plugged + added.serial))
        assertEquals(listOf("u3"), role(added.copy(mode = UsbLinkMode.RC32_ROUTER), plugged + added.serial))
        assertEquals(emptyList<String>(), role(added, plugged))
        assertEquals(emptyList<String>(), role(added.copy(enabled = false), plugged + added.serial))
    }

    @Test fun aWholeConfigNeedsRootOnlyForWhatTheUsbPartOrABoardCarriesOut() {
        fun needs(new: HotspotConfig) = UsbOps.linkChangesNeedRoot(config, new)
        fun with(l: UsbLink) = config.copy(usbLinks = config.usbLinks.map { if (it.id == l.id) l else it })
        // A link switched on or off, readdressed, added, deleted; a network's access to a link: only root applies them.
        assertTrue(needs(with(rc32.copy(enabled = false))))
        assertTrue(needs(with(phone.copy(peerIp = "10.48.1.9"))))
        assertTrue(needs(with(phone.copy(canReach = listOf("g1")))))
        assertTrue(needs(config.copy(usbLinks = config.usbLinks + phone.copy(id = "u3", serial = "0E5EA1000099", gateway = "10.48.5.1", peerIp = "10.48.5.2"))))
        assertTrue(needs(UsbOps.withoutLink(config, "u2")))
        assertTrue(needs(config.copy(groups = config.groups.map { if (it.id == "g2") it.copy(canReach = listOf("u1")) else it })))
        // Nothing of the links: the same config, a network's own settings, a link's name, the links' order.
        assertFalse(needs(config))
        assertFalse(needs(config.copy(ssid = "Other", groups = config.groups.map { it.copy(password = "another-password") })))
        assertFalse(needs(with(phone.copy(name = "Mast"))))
        assertFalse(needs(config.copy(usbLinks = config.usbLinks.reversed())))
        // A deleted network takes the links' access to it along: that alone needs no root.
        val reaching = config.copy(usbLinks = listOf(phone.copy(canReach = listOf("g2", "u2")), rc32))
        assertFalse(UsbOps.linkChangesNeedRoot(reaching, UsbOps.withoutGroup(reaching, "g2")))
        assertTrue(UsbOps.linkChangesNeedRoot(reaching, reaching.copy(usbLinks = listOf(phone.copy(canReach = listOf("g2")), rc32))))
    }

    @Test fun freeSubnetForAnRc32() {
        fun net(s: String) = Ipv4.parseCidr(s)!!
        // Nothing in the way: the first of the range.
        assertEquals(170, UsbOps.freeRc32Octet(config, null, emptyList()))
        // A group, the subnet the board has now, a network behind another RC32, an address on the phone (e.g. its
        // Wi-Fi), a link lease the engine reports: all skipped, and so is 178.
        val c = config.copy(
            groups = config.groups + group("g3", "192.168.170.1"),
            usbLinks = listOf(phone, rc32.copy(remoteSubnets = listOf("192.168.172.0/24"))),
        )
        val u = UsbStatus(links = listOf(UsbLinkStatus("u2", "error", "usb1", "192.168.174.100", "192.168.174.1", 24, null, "61001", "subnet_conflict")))
        assertEquals(
            175, UsbOps.freeRc32Octet(c, u, listOf(net("192.168.173.20/24")), current = net("192.168.171.100/24")),
        )
        assertEquals(179, UsbOps.freeRc32Octet(config, null, (170..177).map { net("192.168.$it.5/24") }))
        // A phone network covering the whole range.
        assertNull(UsbOps.freeRc32Octet(config, null, listOf(net("192.168.128.1/17"))))
    }
}
