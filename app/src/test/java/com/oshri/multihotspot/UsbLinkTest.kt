package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.StaticLease
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.active
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.model.shizukuView
import com.oshri.multihotspot.model.suggestNewGroup
import com.oshri.multihotspot.model.suggestUsbLink
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** RC32 boards on USB: the link model, its JSON, validation, the views that decide Apply, and usb.conf. */
class UsbLinkTest {

    private fun group(id: String, gw: String, name: String = id.uppercase(), on: Boolean = true, reach: List<String> = emptyList()) = Group(
        id = id, name = name, password = "password-$id", gateway = gw, prefix = 24,
        dhcpStart = gw.substringBeforeLast('.') + ".100", dhcpEnd = gw.substringBeforeLast('.') + ".200",
        enabled = on, canReach = reach,
    )

    private fun phone(id: String, k: Int, name: String = "RC32 $id", serial: String = "AABBCCDDEE%02X".format(k)) = UsbLink(
        id = id, name = name, serial = serial, mode = UsbLinkMode.PHONE_ROUTER,
        gateway = "10.48.$k.1", prefix = 24, peerIp = "10.48.$k.2",
    )

    private fun rc32(id: String, k: Int, name: String = "RC32 $id", serial: String = "11223344%04X".format(k)) = UsbLink(
        id = id, name = name, serial = serial, mode = UsbLinkMode.RC32_ROUTER,
        gateway = "10.48.$k.1", prefix = 24, peerIp = "10.48.$k.2",
    )

    private fun config(groups: List<Group>, links: List<UsbLink> = emptyList()) =
        HotspotConfig(ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01", groups = groups, usbLinks = links)

    private val base = config(listOf(group("g1", "192.168.10.1", "Home"), group("g2", "192.168.20.1", "Guest")))

    // ------------------------------------------------------------------ helpers

    @Test fun idsNamesAndSerials() {
        val c = base.copy(usbLinks = listOf(phone("u1", 1, name = "Roof")))
        assertEquals("u2", c.nextUsbLinkId())
        assertEquals("Roof", c.networkName("u1"))
        assertEquals("Home", c.networkName("g1"))
        assertNull(c.networkName("u9"))
        assertEquals("Roof", c.usbLink("u1")!!.name)
        // One id namespace: a group id never collides with a link id and the other way round.
        assertEquals("u3", base.copy(groups = base.groups + group("u2", "192.168.30.1"), usbLinks = listOf(phone("u1", 1))).nextUsbLinkId())
        assertEquals("g4", base.copy(usbLinks = listOf(phone("g3", 1))).nextGroupId())
        // The iSerial of a board with USB networking off carries colons; it is the same board.
        assertEquals("AABBCCDDEEFF", UsbLink.normalizeSerial("aa:bb:cc:dd:ee:ff"))
        assertNull(UsbLink.normalizeSerial("AABBCCDDEE"))
        assertNull(UsbLink.normalizeSerial("AABBCCDDEEZZ"))
    }

    @Test fun suggestUsbLinkFillsEverythingAndAvoidsUsedSubnets() {
        val l = base.suggestUsbLink("aa:bb:cc:dd:ee:ff", "RC32")
        assertEquals("u1", l.id)
        assertEquals("AABBCCDDEEFF", l.serial)
        assertEquals(UsbLinkMode.RC32_ROUTER, l.mode) // works with every firmware
        // PHONE_ROUTER addressing is filled in anyway, so switching direction later needs no addressing step.
        assertEquals("10.48.1.1", l.gateway)
        assertEquals("10.48.1.2", l.peerIp)
        assertEquals(24, l.prefix)
        assertEquals(emptyList<String>(), Validation.usbLinks(base.copy(usbLinks = listOf(l.copy(mode = UsbLinkMode.PHONE_ROUTER)))))

        // Skips subnets used by groups, links (also an RC32_ROUTER link's pre-filled one) and networks behind RC32s.
        val busy = base.copy(
            groups = base.groups + group("g3", "10.48.1.1"),
            usbLinks = listOf(rc32("u1", 2), phone("u2", 4).copy(remoteSubnets = listOf("10.48.3.0/24"))),
        )
        val n = busy.suggestUsbLink("AABBCCDDEE01", "Third", UsbLinkMode.PHONE_ROUTER)
        assertEquals("u3", n.id)
        assertEquals("10.48.5.1", n.gateway)
        assertEquals(UsbLinkMode.PHONE_ROUTER, n.mode)
    }

    @Test fun suggestNewGroupAvoidsRc32Subnets() {
        // Groups on 10..160 (step 10; 110 and 150 are RC32 defaults and skipped anyway): the next one used to be 170.
        val taken = (10..160 step 10).filter { it != 110 && it != 150 }.mapIndexed { i, t -> group("g${i + 1}", "192.168.$t.1") }
        val g = config(taken).suggestNewGroup("Next")
        assertEquals("192.168.250.1", g.gateway)
        val all = config(taken + group("gx", "192.168.250.1"))
        val third = all.suggestNewGroup("Next").gateway.split(".")[2].toInt()
        assertFalse(third in UsbLink.RC32_LAN_OCTETS)
        assertEquals(1, third)
        // Never 4, 110 or 150 (the RC32's Wi-Fi, Ethernet and HaLow LANs), nor a network behind a linked RC32.
        val behind = base.copy(usbLinks = listOf(rc32("u1", 1).copy(remoteSubnets = listOf("192.168.30.0/24"))))
        assertEquals("192.168.40.1", behind.suggestNewGroup("x").gateway)
    }

    // ------------------------------------------------------------------ JSON

    @Test fun jsonRoundTrip() {
        val c = base.copy(
            groups = base.groups.map { if (it.id == "g1") it.copy(canReach = listOf("g2", "u1")) else it },
            usbLinks = listOf(
                phone("u1", 1, name = "Roof").copy(dns2 = "", internet = false, tailscale = true, canReach = listOf("g1", "u2"),
                    remoteSubnets = listOf("192.168.150.0/24"), otherAppsMayReach = true, enabled = false, managedHalow = true),
                rc32("u2", 2, name = "Barn").copy(internetSource = true, canReach = listOf("g2")),
            ),
        )
        val back = ConfigStore.fromJson(ConfigStore.toJson(c))
        assertEquals(c, back)
        // Enums are stored by name.
        assertEquals("PHONE_ROUTER", ConfigStore.toJson(c).getJSONArray("usbLinks").getJSONObject(0).getString("mode"))
    }

    @Test fun oldJsonHasNoLinks() {
        val old = ConfigStore.toJson(base).apply { remove("usbLinks") }
        assertEquals(emptyList<UsbLink>(), ConfigStore.fromJson(old).usbLinks)
        assertEquals(base.groups, ConfigStore.fromJson(old).groups)
    }

    @Test fun missingKeysGetDefaults() {
        val o = ConfigStore.toJson(base).put("usbLinks", org.json.JSONArray().put(JSONObject().put("id", "u1").put("serial", "AABBCCDDEEFF")))
        val l = ConfigStore.fromJson(o).usbLinks.single()
        assertEquals(UsbLink(id = "u1", name = "u1", serial = "AABBCCDDEEFF"), l)
        assertEquals(UsbLinkMode.RC32_ROUTER, l.mode)
        assertTrue(l.enabled)
        assertEquals("8.8.8.8", l.dns2)
    }

    @Test fun malformedLinksAreSkippedNotAReset() {
        val good = JSONObject().put("id", "u2").put("name", "Barn").put("serial", "112233445566").put("mode", "PHONE_ROUTER")
        val arr = org.json.JSONArray()
            .put("not an object")
            .put(JSONObject().put("name", "no id"))
            .put(JSONObject().put("id", "u1").put("mode", "SIDEWAYS").put("canReach", org.json.JSONArray().put(7).put("g1")))
            .put(good)
            .put(42)
        val back = ConfigStore.fromJson(ConfigStore.toJson(base).put("usbLinks", arr))
        assertEquals(base.groups, back.groups)
        assertEquals(listOf("u1", "u2"), back.usbLinks.map { it.id })
        // An unknown mode falls back to the default; odd list entries don't throw.
        assertEquals(UsbLinkMode.RC32_ROUTER, back.usbLinks[0].mode)
        assertEquals(listOf("7", "g1"), back.usbLinks[0].canReach)
        assertEquals(UsbLinkMode.PHONE_ROUTER, back.usbLinks[1].mode)
        // Not even an array: no links, the rest of the config stays.
        assertEquals(emptyList<UsbLink>(), ConfigStore.fromJson(ConfigStore.toJson(base).put("usbLinks", "garbage")).usbLinks)
    }

    // ------------------------------------------------------------------ views

    @Test fun activeKeepsSwitchedOnLinksAndCrossReferences() {
        val c = config(
            listOf(group("g1", "192.168.10.1", reach = listOf("u1", "u2", "g2")), group("g2", "192.168.20.1", on = false)),
            listOf(phone("u1", 1).copy(canReach = listOf("g1", "g2", "u2")), rc32("u2", 2).copy(enabled = false)),
        )
        val a = c.active()
        assertEquals(listOf("u1"), a.usbLinks.map { it.id })
        assertEquals(listOf("u1"), a.group("g1")!!.canReach)
        assertEquals(listOf("g1"), a.usbLink("u1")!!.canReach)
    }

    @Test fun linkChangesNeverNeedApply() {
        val c = base.copy(usbLinks = listOf(phone("u1", 1)))
        val edited = c.copy(
            usbLinks = listOf(phone("u1", 1).copy(name = "x", internet = false, mode = UsbLinkMode.RC32_ROUTER), rc32("u2", 2)),
            groups = c.groups.map { if (it.id == "g1") it.copy(canReach = listOf("u1", "u2")) else it },
        )
        assertEquals(c.normalized(), edited.normalized())
        assertEquals(base.normalized(), edited.normalized())
        assertEquals(c.shizukuView(), edited.shizukuView())
        assertEquals(base.shizukuView(), edited.shizukuView())
        // Access between Wi-Fi networks still does.
        val reach = c.copy(groups = c.groups.map { if (it.id == "g1") it.copy(canReach = listOf("g2")) else it })
        assertFalse(c.normalized() == reach.normalized())
    }

    // ------------------------------------------------------------------ validation

    @Test fun validLinksPass() {
        val c = base.copy(
            groups = base.groups.map { if (it.id == "g1") it.copy(canReach = listOf("u1", "u2")) else it },
            usbLinks = listOf(
                phone("u1", 1).copy(canReach = listOf("g1", "u2"), remoteSubnets = listOf("192.168.150.0/24")),
                rc32("u2", 1).copy(remoteSubnets = listOf("192.168.151.0/24")), // RC32_ROUTER: its pre-filled subnet doesn't count
            ),
        )
        assertEquals(emptyList<String>(), Validation.usbLinks(c))
        // A group may reach a link: the whole-config check knows links are networks too.
        assertEquals(emptyList<String>(), Validation.config(c))
    }

    @Test fun alwaysRules() {
        fun errs(vararg l: UsbLink) = Validation.usbLinks(base.copy(usbLinks = l.toList()))
        assertTrue(errs(rc32("u1", 1, name = " ")).any { it == "u1: Name is empty" })
        assertTrue(errs(rc32("u1", 1, serial = "aabbccddeeff")).any { "serial" in it })
        assertTrue(errs(rc32("u1", 1, serial = "AA:BB:CC:DD:EE:FF")).any { "serial" in it })
        assertTrue(errs(rc32("U1", 1)).any { "bad internal id" in it })
        assertTrue(errs(rc32("g1", 1)).any { "internal id g1 is used twice" in it })
        assertTrue(errs(rc32("u1", 1), rc32("u1", 2)).any { "internal id u1 is used twice" in it })
        // The same board twice.
        val dup = errs(rc32("u1", 1, name = "A", serial = "AABBCCDDEEFF"), rc32("u2", 2, name = "B", serial = "AABBCCDDEEFF"))
        assertEquals(listOf("A: is the same RC32 as B - each RC32 has one USB link"), dup)
        assertTrue(errs(rc32("u1", 1).copy(canReach = listOf("g9"))).any { it == "RC32 u1: allowed to reach a network that no longer exists" })
        assertTrue(errs(rc32("u1", 1).copy(canReach = listOf("u1"))).any { "no longer exists" in it })
        assertTrue(errs(*(1..5).map { rc32("u$it", it) }.toTypedArray()).contains("At most ${Validation.MAX_USB_LINKS} USB links"))
        assertEquals(emptyList<String>(), errs(*(1..4).map { rc32("u$it", it) }.toTypedArray()))
    }

    @Test fun networksBehindTheRc32() {
        fun errs(vararg s: String, link: UsbLink = rc32("u1", 1)) = Validation.usbLinks(base.copy(usbLinks = listOf(link.copy(remoteSubnets = s.toList()))))
        assertEquals(emptyList<String>(), errs("192.168.150.0/24", "10.20.0.0/16", "172.16.4.0/30"))
        assertTrue(errs("192.168.150.0").any { "is not a subnet" in it })
        assertTrue(errs("192.168.150.0/8").single().contains("/16 and /30"))
        assertTrue(errs("10.0.0.0/31").single().contains("/16 and /30"))
        assertTrue(errs("8.8.8.0/24").single().contains("private"))
        assertTrue(errs("192.168.150.5/24").single().contains("(192.168.150.0/24)"))
        assertTrue(errs("192.168.150.0/24", "192.168.150.0/24").any { "listed twice" in it })
        // Not over a group (both modes) nor over a PHONE_ROUTER link's subnet, its own included.
        assertTrue(errs("192.168.10.0/24").single().contains("overlaps Home"))
        assertTrue(errs("192.168.0.0/16", link = phone("u1", 1)).any { "overlaps Home" in it })
        assertTrue(errs("10.48.1.0/24", link = phone("u1", 1)).any { "the link's own subnet" in it })
        val two = base.copy(usbLinks = listOf(phone("u1", 1, name = "A"), rc32("u2", 2, name = "B").copy(remoteSubnets = listOf("10.48.0.0/16"))))
        assertTrue(Validation.usbLinks(two).any { it == "B: network behind the RC32 10.48.0.0/16 overlaps A" })
        // Two RC32s can't be the way to the same network: reported once.
        val same = base.copy(usbLinks = listOf(rc32("u1", 1, name = "A").copy(remoteSubnets = listOf("192.168.150.0/24")),
            rc32("u2", 2, name = "B").copy(remoteSubnets = listOf("192.168.150.0/24"))))
        assertEquals(listOf("A: network behind the RC32 192.168.150.0/24 overlaps 192.168.150.0/24 behind B"), Validation.usbLinks(same))
    }

    @Test fun phoneRouterRules() {
        fun errs(l: UsbLink, others: List<UsbLink> = emptyList()) = Validation.usbLinks(base.copy(usbLinks = listOf(l) + others))
        val ok = phone("u1", 1, name = "Roof")
        assertEquals(emptyList<String>(), errs(ok))
        // The same gateway checks as a group.
        assertTrue(errs(ok.copy(prefix = 31)).any { "/16 and /30" in it })
        assertTrue(errs(ok.copy(gateway = "8.8.8.1")).any { "private" in it })
        assertTrue(errs(ok.copy(gateway = "10.48.1.0")).any { "network or broadcast" in it })
        assertTrue(errs(ok.copy(gateway = "x")).any { "Gateway is not a valid" in it })
        // The RC32's address: inside, not the phone's, not network or broadcast.
        assertTrue(errs(ok.copy(peerIp = "10.48.2.2")).single().contains("inside 10.48.1.0/24"))
        assertTrue(errs(ok.copy(peerIp = "10.48.1.1")).single().contains("the gateway"))
        assertTrue(errs(ok.copy(peerIp = "10.48.1.255")).single().contains("network or broadcast"))
        assertTrue(errs(ok.copy(peerIp = "10.48.1.0")).single().contains("network or broadcast"))
        assertTrue(errs(ok.copy(peerIp = "")).single().contains("RC32 address is not"))
        // DNS may be empty, else valid.
        assertEquals(emptyList<String>(), errs(ok.copy(dns1 = "", dns2 = "")))
        assertTrue(errs(ok.copy(dns2 = "1.1.1")).single().startsWith("Roof: DNS 2"))
        // No overlap with groups or other PHONE_ROUTER links (once per pair); RC32_ROUTER links' addressing is unused.
        assertTrue(errs(ok.copy(gateway = "192.168.10.2", peerIp = "192.168.10.3")).any { it == "Roof: subnet 192.168.10.0/24 overlaps Home" })
        assertEquals(listOf("Roof: subnet 10.48.1.0/24 overlaps Other"),
            errs(ok, listOf(phone("u2", 1, name = "Other", serial = "AABBCCDDEE77"))))
        assertEquals(emptyList<String>(), errs(ok, listOf(rc32("u2", 1))))
        // Not in the subnets RC32 boards use by default.
        listOf("192.168.4.1", "192.168.110.1", "192.168.150.1", "192.168.170.1", "192.168.249.1").forEach { gw ->
            val e = errs(ok.copy(gateway = gw, peerIp = gw.substringBeforeLast('.') + ".2"))
            assertTrue(gw, e.single().contains("RC32 boards use"))
        }
        assertTrue(errs(ok.copy(gateway = "192.168.0.1", prefix = 16, peerIp = "192.168.0.2")).any { "RC32 boards use" in it })
        assertEquals(emptyList<String>(), errs(ok.copy(gateway = "192.168.250.1", peerIp = "192.168.250.2")))
        // RC32_ROUTER: none of this applies.
        assertEquals(emptyList<String>(), errs(ok.copy(mode = UsbLinkMode.RC32_ROUTER, gateway = "", peerIp = "", dns1 = "x")))
    }

    @Test fun managedHalowNetworkRules() {
        fun errs(l: UsbLink) = Validation.usbLinks(base.copy(usbLinks = listOf(l)))
        val ok = phone("u1", 1, name = "Roof").copy(managedHalow = true, remoteSubnets = listOf("192.168.150.0/24"))
        assertEquals(emptyList<String>(), errs(ok))
        assertEquals(emptyList<String>(), errs(ok.copy(internet = false, tailscale = true)))
        // Without NAT on the RC32, its HaLow devices need the phone's way out.
        assertTrue(errs(ok.copy(internet = false, tailscale = false)).single().contains("Internet access or Reach your tailnet"))
        // Only "Phone is the router".
        assertTrue(errs(ok.copy(mode = UsbLinkMode.RC32_ROUTER)).single().contains("Phone is the router"))
        // An older config: off.
        val o = ConfigStore.usbLinkToJson(ok).apply { remove("managedHalow") }
        assertFalse(ConfigStore.usbLinkFromJson(o)!!.managedHalow)
    }

    @Test fun linksNeverBlockTheHotspot() {
        // A broken link (bad serial, overlapping a group, a 5th link...) and a group reaching links: the hotspot still starts.
        val bad = base.copy(
            groups = base.groups.map { if (it.id == "g1") it.copy(canReach = listOf("u1", "u9")) else it },
            usbLinks = (1..5).map { phone("u$it", 1, serial = "bad") } + phone("u6", 10).copy(gateway = "192.168.10.9"),
        )
        assertTrue(Validation.usbLinks(bad).isNotEmpty())
        assertEquals(emptyList<String>(), Validation.forStart(bad, shizuku = false))
        assertEquals(emptyList<String>(), Validation.forStart(bad, shizuku = true))
        // config() itself still catches a group reaching something that doesn't exist.
        assertTrue(Validation.config(bad).single().contains("no longer exists"))
    }

    @Test fun noFixedIpsOnLinks() {
        val c = base.copy(usbLinks = listOf(phone("u1", 1)), staticLeases = listOf(StaticLease("aa:bb:cc:dd:ee:ff", "u1", "10.48.1.5")))
        assertTrue(Validation.config(c).single().contains("only for Wi-Fi networks"))
    }

    @Test fun warnsAboutGroupsInTheRc32UsbRange() {
        val c = base.copy(groups = base.groups + group("g3", "192.168.178.1", "Lab"))
        // Only matters while an RC32 hands the phone its address.
        assertEquals(emptyList<String>(), Validation.usbWarnings(c))
        assertEquals(emptyList<String>(), Validation.usbWarnings(c.copy(usbLinks = listOf(phone("u1", 1)))))
        assertEquals(emptyList<String>(), Validation.usbWarnings(c.copy(usbLinks = listOf(rc32("u1", 1).copy(enabled = false)))))
        val w = Validation.usbWarnings(c.copy(usbLinks = listOf(rc32("u1", 1))))
        assertEquals(1, w.size)
        assertTrue(w.single().startsWith("Lab: 192.168.178.0/24"))
        // It is a warning: nothing refuses it.
        assertEquals(emptyList<String>(), Validation.usbLinks(c.copy(usbLinks = listOf(rc32("u1", 1)))))
    }

    // ------------------------------------------------------------------ engine files

    /** Home may reach the phone link; the phone link reaches Guest and the rc32 link; the rc32 link reaches Home. */
    private val wired = config(
        listOf(
            group("g1", "192.168.10.1", "Home", reach = listOf("u1", "g2")),
            group("g2", "192.168.20.1", "Guest"),
            group("g3", "192.168.30.1", "Off", on = false, reach = listOf("u1")),
        ),
        listOf(
            phone("u1", 1, name = "Roof", serial = "AABBCCDDEEFF").copy(canReach = listOf("g2", "u2", "g3"),
                remoteSubnets = listOf("192.168.150.0/24")),
            rc32("u2", 2, name = "Barn", serial = "112233445566").copy(internetSource = true, otherAppsMayReach = true,
                canReach = listOf("g1"), remoteSubnets = listOf("192.168.151.0/24")),
            rc32("u3", 3, name = "Off", serial = "665544332211").copy(enabled = false),
        ),
    )

    @Test fun usbConfExactText() {
        val a = wired.active()
        val expected = """
            APP 10123
            NETS 192.168.10.0/24,192.168.20.0/24
            LINK u1 phone AABBCCDDEEFF 10.48.1.1 24 10.48.1.0/24 10.48.1.2 1 0 0 0 192.168.150.0/24 192.168.20.0/24,@u2,192.168.151.0/24 192.168.10.0/24
            LINK u2 rc32 112233445566 - - - - 0 0 1 1 192.168.151.0/24 192.168.10.0/24 10.48.1.0/24,192.168.150.0/24
        """.trimIndent() + "\n"
        assertEquals(expected, ConfigWriter.usbConf(a.usbLinks, a.groups, 10123))
        // Disabled links and groups are left out even when the caller passes them.
        assertEquals(expected, ConfigWriter.usbConf(wired.usbLinks, wired.groups, 10123))
    }

    @Test fun usbConfFieldsPerMode() {
        val phoneLink = phone("u1", 1).copy(internet = false, tailscale = true, internetSource = true)
        val line = ConfigWriter.usbConf(listOf(phoneLink), emptyList(), 1)!!.lines()
        assertEquals("NETS -", line[1])
        // A phone link is never an internet source; no remote subnets or access = "-".
        assertEquals("LINK u1 phone AABBCCDDEE01 10.48.1.1 24 10.48.1.0/24 10.48.1.2 0 1 0 0 - - -", line[2])
        // An rc32 link has no fixed addressing, internet or Tailscale columns.
        val r = ConfigWriter.usbConf(listOf(rc32("u2", 2).copy(internet = true, tailscale = true)), emptyList(), 1)!!.lines()[2]
        assertEquals("LINK u2 rc32 112233440002 - - - - 0 0 0 0 - - -", r)
        // Every LINK line has the same 15 columns.
        ConfigWriter.usbConf(wired.usbLinks, wired.groups, 1)!!.lines().filter { it.startsWith("LINK ") }
            .forEach { assertEquals(15, it.split(" ").size) }
    }

    @Test fun reachInAndAtIdExpansion() {
        // rc32 -> rc32 and phone -> rc32: the rc32 side's subnet is known only from its lease, so the engine resolves "@id".
        val c = config(
            listOf(group("g1", "192.168.10.1", reach = listOf("u2"))),
            listOf(rc32("u1", 1).copy(canReach = listOf("u2")), rc32("u2", 2).copy(remoteSubnets = listOf("172.16.5.0/24"))),
        ).active()
        val lines = ConfigWriter.usbConf(c.usbLinks, c.groups, 1)!!.lines()
        assertTrue(lines[2].endsWith(" @u2,172.16.5.0/24 -"))
        // Into u2: Home (a group, by subnet) and u1 (an rc32 link, by @id).
        assertTrue(lines[3].endsWith(" - 192.168.10.0/24,@u1"))
    }

    @Test fun usbConfGroupsComeFromTheCaller() {
        // While the hotspot runs, the app passes the applied groups: a saved but unapplied gateway change stays out.
        val applied = wired.active()
        val saved = wired.copy(groups = wired.groups.map { if (it.id == "g2") it.copy(gateway = "192.168.21.1") else it }).active()
        assertEquals(ConfigWriter.usbConf(saved.usbLinks, applied.groups, 1), ConfigWriter.usbConf(applied.usbLinks, applied.groups, 1))
        assertTrue(ConfigWriter.usbConf(saved.usbLinks, saved.groups, 1)!!.contains("192.168.21.0/24"))
    }

    @Test fun noUsbConfWithoutLinks() {
        assertNull(ConfigWriter.usbConf(emptyList(), base.groups, 1))
        assertNull(ConfigWriter.usbConf(listOf(rc32("u1", 1).copy(enabled = false)), base.groups, 1))
        val dir = File(System.getProperty("java.io.tmpdir"), "segap-usb-test-${System.nanoTime()}")
        try {
            val a = wired.active()
            val text = ConfigWriter.usbConf(a.usbLinks, a.groups, 1)
            ConfigWriter.writeUsb(text, dir)
            assertEquals(text, File(dir, "usb.conf").readText())
            ConfigWriter.writeUsb(text + "", dir) // over an existing file
            assertEquals(text, File(dir, "usb.conf").readText())
            ConfigWriter.writeUsb(null, dir)
            assertFalse(File(dir, "usb.conf").exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun hotspotFilesDontChangeWithLinks() {
        // groups.conf REACH lists groups only, links are in no hotspot file: the CFGSUM of a config is the same with
        // or without links (no "Apply" and no restart for users of the feature, nor for anyone else).
        val withLinks = wired
        val without = wired.copy(usbLinks = emptyList(), groups = wired.groups.map { g -> g.copy(canReach = g.canReach.filter { it.startsWith("g") }) })
        assertTrue(ConfigWriter.groupsConf(withLinks.active()).lines().first().endsWith(" 0 g2"))
        val d1 = File(System.getProperty("java.io.tmpdir"), "segap-cfg-a-${System.nanoTime()}")
        val d2 = File(System.getProperty("java.io.tmpdir"), "segap-cfg-b-${System.nanoTime()}")
        try {
            ConfigWriter.writeAll(withLinks.active(), "IL", d1)
            ConfigWriter.writeAll(without.active(), "IL", d2)
            val names = d1.list()!!.sorted()
            assertEquals(listOf("engine.conf", "groups.conf", "hostapd.conf", "psk.txt", "static.conf"), names)
            assertEquals(names, d2.list()!!.sorted())
            names.forEach { assertEquals(it, File(d2, it).readText(), File(d1, it).readText()) }
        } finally {
            d1.deleteRecursively(); d2.deleteRecursively()
        }
    }
}
