package com.oshri.multihotspot

import com.oshri.multihotspot.AclSamples.PHONE
import com.oshri.multihotspot.AclSamples.PRINTER
import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.AclConf
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.mgmt.MgmtProtocol
import com.oshri.multihotspot.mgmt.Telemetry
import com.oshri.multihotspot.model.Acl
import com.oshri.multihotspot.model.AclAction
import com.oshri.multihotspot.model.AclRule
import com.oshri.multihotspot.model.AclSelector
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.active
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.model.shizukuView
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** The phone's share of the access policy: how it is kept, checked, written for the engine and reported. */
class AclTest {

    private val c = AclSamples.withAcl

    // ---- the config

    @Test fun theShareComesBackAsItWasSaved() {
        val back = ConfigStore.fromJson(JSONObject(ConfigStore.toJson(c).toString()))
        assertEquals(c, back)
        assertEquals(c.acl, back.acl)
        assertEquals(MgmtProtocol.configRev(c), MgmtProtocol.configRev(back))
        // Every rule key is written, whatever the server left out (proto any, no ports), so the revision is stable.
        val r4 = ConfigStore.toJson(c).getJSONObject("acl").getJSONArray("rules").getJSONObject(3)
        assertEquals("r4", r4.getString("id"))
        assertEquals("any", r4.getString("proto"))
        assertEquals(0, r4.getJSONArray("ports").length())
        // A selector keeps only its own keys.
        val printer = ConfigStore.toJson(c).getJSONObject("acl").getJSONArray("rules").getJSONObject(0).getJSONArray("dst").getJSONObject(0)
        assertEquals(setOf("group", "mac", "ip"), printer.keySet())
        assertEquals(PRINTER, printer.getString("mac"))
    }

    @Test fun aPhoneWithoutAShareKeepsItsRevision() {
        val plain = AclSamples.config
        assertFalse(ConfigStore.toJson(plain).has("acl"))
        // An empty share is no share: not written, not even read.
        val empty = plain.copy(acl = Acl("8.0000", emptyList()))
        assertFalse(ConfigStore.toJson(empty).has("acl"))
        assertEquals(MgmtProtocol.configRev(plain), MgmtProtocol.configRev(empty))
        val json = ConfigStore.toJson(plain).put("acl", JSONObject().put("rev", "8.0000").put("rules", JSONArray()))
        assertNull(ConfigStore.fromJson(json).acl)
        // A share changes it.
        assertNotEquals(MgmtProtocol.configRev(plain), MgmtProtocol.configRev(c))
    }

    @Test fun aRevisionSentAsANumberStaysANumber() {
        val json = JSONObject(AclSamples.shareJson).put("rev", 7)
        val a = ConfigStore.aclFromJson(json)!!
        assertEquals("7", a.rev)
        assertTrue(a.revIsNumber)
        val written = ConfigStore.toJson(c.copy(acl = a)).getJSONObject("acl").get("rev")
        assertTrue(written.toString(), written is Number && (written as Number).toLong() == 7L)
        assertEquals(a, ConfigStore.fromJson(ConfigStore.toJson(c.copy(acl = a))).acl)
    }

    @Test fun selectorsAndRulesAreReadAsSent() {
        val a = AclSamples.acl
        assertEquals("7.3f2a", a.rev)
        assertEquals(16, a.rules.size)
        a.rules[1].let { assertEquals(AclAction.ALLOW, it.action); assertEquals("tcp udp", it.proto); assertEquals(listOf("8000-8100"), it.ports) }
        assertEquals(AclSelector.Kind.CLIENT, a.rules[0].dst[0].kind)
        assertEquals(AclSelector.Kind.INTERNET, a.rules[2].dst[0].kind)
        assertEquals(AclSelector.Kind.TAILNET, a.rules[4].src[0].kind)
        assertEquals(AclSelector.Kind.SELF, a.rules[5].dst[0].kind)
        assertEquals(AclSelector.Kind.CIDR, a.rules[6].dst[0].kind)
        assertEquals(AclSelector.Kind.LINK, a.rules[10].dst[0].kind)
        assertEquals(AclSelector.Kind.LINK_NET, a.rules[12].src[0].kind)
        assertEquals(AclSelector(link = "u1", cidr = "10.60.0.0/16"), a.rules[12].src[0])
    }

    /** One rule of the sample share changed by [edit], read as config.put reads it: the message, or null when it reads. */
    private fun problem(edit: (JSONObject) -> Unit): String? {
        val share = JSONObject(AclSamples.shareJson)
        edit(share.getJSONArray("rules").getJSONObject(0))
        return try {
            ConfigStore.fromJson(ConfigStore.toJson(AclSamples.config).put("acl", share))
            null
        } catch (e: IllegalArgumentException) {
            e.message
        }
    }

    @Test fun aMalformedShareIsRefusedWithWhatIsWrong() {
        assertNull(problem { })
        assertEquals("acl: rule r1: action must be allow or deny", problem { it.put("action", "permit") })
        assertEquals("acl: rule r1: proto 'sctp' must be any, tcp, udp, tcp udp or icmp", problem { it.put("proto", "sctp") })
        assertEquals("acl: rule r1: port '70000' must be a port (1-65535) or a range like 8000-8100", problem { it.put("ports", JSONArray().put("70000")) })
        assertEquals("acl: rule r1: port '9000-8000' must be a port (1-65535) or a range like 8000-8100", problem { it.put("ports", JSONArray().put("9000-8000")) })
        assertEquals("acl: rule r1: ports must be strings", problem { it.put("ports", JSONArray().put(631)) })
        assertEquals("acl: rule r1: ports need proto tcp, udp or tcp udp", problem { it.put("proto", "icmp") })
        assertEquals("acl: rule r1: src is empty", problem { it.put("src", JSONArray()) })
        assertEquals("acl: rule r1: dst must be a list", problem { it.remove("dst") })
        assertEquals("acl: rule r1: src 1: more than one kind (group, internet)", problem { it.getJSONArray("src").getJSONObject(0).put("internet", true) })
        assertEquals("acl: rule r1: src 1: no group, link, self, internet, tailnet or cidr", problem { it.put("src", JSONArray().put(JSONObject().put("user", "a@b"))) })
        assertEquals("acl: rule r1: dst 1: mac '0E:5E:A1:00:00:10' must be lowercase with colons", problem { it.getJSONArray("dst").getJSONObject(0).put("mac", PRINTER.uppercase()) })
        assertEquals("acl: rule r1: src 1: mac and ip belong to a group", problem { it.put("src", JSONArray().put(JSONObject().put("internet", true).put("mac", PHONE))) })
        assertEquals("acl: rule r1: src 1: tailnet '100.64.0.0/40' is not an address or subnet", problem { it.put("src", JSONArray().put(JSONObject().put("tailnet", "100.64.0.0/40"))) })
        assertEquals("acl: rule r1: src 1: group 'Home' is not a network id", problem { it.put("src", JSONArray().put(JSONObject().put("group", "Home"))) })
        assertEquals("acl: rule r1: src 1: self must be true", problem { it.put("src", JSONArray().put(JSONObject().put("self", "yes"))) })
        assertEquals("acl: rule id 'r 1' must be 1-64 letters, digits or . _ : # -", problem { it.put("id", "r 1") })
        assertEquals("acl: rule 1 has no id", problem { it.remove("id") })
        // The share itself.
        fun shareProblem(share: JSONObject) = try {
            ConfigStore.fromJson(ConfigStore.toJson(AclSamples.config).put("acl", share)); null
        } catch (e: IllegalArgumentException) { e.message }
        assertEquals("acl: rev must be a string or a whole number", shareProblem(JSONObject(AclSamples.shareJson).apply { remove("rev") }))
        assertEquals("acl: rules must be a list", shareProblem(JSONObject(AclSamples.shareJson).put("rules", "all")))
        assertEquals("acl must be an object", try {
            ConfigStore.fromJson(ConfigStore.toJson(AclSamples.config).put("acl", "none")); null
        } catch (e: IllegalArgumentException) { e.message })
        // Forward-compatible: keys the phone doesn't know are left out, the rest reads.
        assertNull(problem { it.put("name", "Kids may print").put("comment", 1) })
    }

    @Test fun aStoredShareThisVersionCantReadNeverCostsTheConfig() {
        val dir = Files.createTempDirectory("aclstore").toFile()
        try {
            val f = File(dir, "config.json")
            val json = ConfigStore.toJson(c)
            json.getJSONObject("acl").getJSONArray("rules").getJSONObject(0).put("action", "permit")
            f.writeText(json.toString(2))
            val loaded = ConfigStore(f).load()
            assertNull(loaded.acl)
            assertEquals(c.copy(acl = null), loaded)
            assertFalse(File(dir, "config.json.broken").exists())
            // A good one is kept (a new file: on Windows a rename doesn't replace one).
            val g = File(dir, "good.json")
            ConfigStore(g).save(c)
            assertEquals(c, ConfigStore(g).load())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun theShareNeverAsksForApply() {
        assertEquals(AclSamples.config.normalized(), c.normalized())
        assertEquals(AclSamples.config.shizukuView(), c.shizukuView())
        assertNull(c.normalized().acl)
        // ...but the engine gets it at every start.
        assertEquals(c.acl, c.active().acl)
    }

    // ---- acl.conf

    @Test fun theEngineGetsEveryRuleThePhoneCanEnforce() {
        val out = AclConf.compile(c)
        assertEquals(AclSamples.aclConf, out.text)
        assertEquals(14, out.lines)
        assertEquals(AclSamples.skipped, out.skipped)
        assertEquals(AclSamples.aclConf, ConfigWriter.aclConf(c))
        // No share: no file.
        assertEquals(AclConf.Compiled(null, 0, emptyList()), AclConf.compile(AclSamples.config))
        assertNull(ConfigWriter.aclConf(AclSamples.config))
    }

    @Test fun pairsThePhoneCantEnforceAreReportedNotHalfMade() {
        fun rule(action: AclAction, src: AclSelector, dst: AclSelector) =
            AclConf.compile(c.copy(acl = Acl("1", listOf(AclRule("x", action, listOf(src), listOf(dst))))))
        val g1 = AclSelector(group = "g1")
        val g2 = AclSelector(group = "g2")
        val tailnet = AclSelector(tailnet = "100.64.0.0/10")
        val link = AclSelector(link = "u1")
        // The tailnet reaches a network only through its own node: an allow into one that isn't shared can't work...
        assertEquals(listOf("x: network g2 isn't shared with the tailnet"), rule(AclAction.ALLOW, tailnet, g2).skipped)
        // ...and a deny there has nothing to do (nor into a link, which the tailnet can't reach through the phone).
        rule(AclAction.DENY, tailnet, g2).let { assertEquals(0, it.lines); assertEquals(emptyList<String>(), it.skipped) }
        rule(AclAction.DENY, tailnet, link).let { assertEquals(0, it.lines); assertEquals(emptyList<String>(), it.skipped) }
        assertEquals(listOf("x: the tailnet can't reach USB links through this phone"), rule(AclAction.ALLOW, tailnet, link).skipped)
        // A network without tailnet access has no route there: a deny is still written (it costs nothing).
        assertEquals(1, rule(AclAction.DENY, g2, tailnet).lines)
        assertEquals(1, rule(AclAction.ALLOW, g1, tailnet).lines)
        assertEquals(listOf("x: this phone can't be a source"), rule(AclAction.DENY, AclSelector(self = true), g1).skipped)
        assertEquals(listOf("x: neither end is on this phone"), rule(AclAction.ALLOW, tailnet, AclSelector(internet = true)).skipped)
        assertEquals(
            listOf("x: the phone filters connections to itself only from its own networks and USB links"),
            rule(AclAction.ALLOW, AclSelector(cidr = "1.2.3.4"), AclSelector(self = true)).skipped,
        )
        assertEquals(listOf("x: source and destination are behind the same USB link (u1)"), rule(AclAction.ALLOW, link, AclSelector(link = "u1", cidr = "10.60.0.0/16")).skipped)
        // A link's side goes out only through its own access (and an RC32-router link's not through the phone at all).
        val noInet = c.copy(usbLinks = c.usbLinks.map { it.copy(internet = false) }, acl = Acl("1", listOf(AclRule("x", AclAction.ALLOW, listOf(link), listOf(AclSelector(internet = true))))))
        assertEquals(listOf("x: USB link u1 has no internet access"), AclConf.compile(noInet).skipped)
        assertEquals(listOf("x: USB link u1 has no tailnet access"), rule(AclAction.ALLOW, link, tailnet).skipped)
        assertEquals("no USB link u9 on this phone", rule(AclAction.ALLOW, g1, AclSelector(link = "u9")).skipped.single().substringAfter(": "))
        // An RC32-router link: its own subnet is its lease, known to the engine only.
        val rc32 = c.copy(usbLinks = c.usbLinks.map { it.copy(mode = com.oshri.multihotspot.model.UsbLinkMode.RC32_ROUTER) },
            acl = Acl("1", listOf(AclRule("x", AclAction.ALLOW, listOf(g1), listOf(link)))))
        assertTrue(AclConf.compile(rc32).text!!.contains(" link,u1,@u1+10.60.0.0/16\n"))
    }

    @Test fun theShareIsResolvedAgainstTheNetworksOnTheAir() {
        // Guest moved to 192.168.21.0/24 but not applied yet: the running hotspot still has 192.168.20.0/24.
        val saved = c.copy(groups = c.groups.map { if (it.id == "g2") it.copy(gateway = "192.168.21.1", dhcpStart = "192.168.21.100", dhcpEnd = "192.168.21.200") else it })
        val applied = AclSamples.config
        assertTrue(AclConf.compile(AclConf.target(saved, applied, running = true)).text!!.contains("group,g2,192.168.20.0/24"))
        assertTrue(AclConf.compile(AclConf.target(saved, applied, running = false)).text!!.contains("group,g2,192.168.21.0/24"))
        // The share and the links are always the saved ones.
        assertEquals(saved.acl, AclConf.target(saved, applied, running = true).acl)
    }

    @Test fun everyStartWritesTheShareForTheEngine() {
        val dir = Files.createTempDirectory("aclcfg").toFile()
        try {
            ConfigWriter.writeAll(c.active(), "IL", dir)
            assertEquals(AclSamples.aclConf, File(dir, "acl.conf").readText())
            ConfigWriter.writeAll(AclSamples.config.active(), "IL", dir)
            assertFalse(File(dir, "acl.conf").exists())
            // The live path: written, then removed when the share goes.
            ConfigWriter.writeAcl("REV 1\n", dir)
            assertEquals("REV 1\n", File(dir, "acl.conf").readText())
            ConfigWriter.writeAcl(null, dir)
            assertFalse(File(dir, "acl.conf").exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---- what the phone reports

    @Test fun theEngineReportsWhatItApplied() {
        val s = EngineStatus.parse(
            """
            STATE=running
            ACL_REV=7.3f2a
            ACL_SKIP r10: no fixed IP or lease for ${AclSamples.TV} yet
            ACL_SKIP r10: no fixed IP or lease for ${AclSamples.TV} yet
            ACL_SKIP r11: the firewall refused: mu_ACL_n -i swlan0 -s 192.168.20.0/24 -j ACCEPT
            HOSTAPD=1
            """.trimIndent()
        )
        assertEquals("7.3f2a", s.aclRev)
        assertEquals(listOf("r10: no fixed IP or lease for ${AclSamples.TV} yet", "r11: the firewall refused: mu_ACL_n -i swlan0 -s 192.168.20.0/24 -j ACCEPT"), s.aclSkipped)
        assertEquals("", s.aclError)
        assertEquals("the hotspot's firewall has no place", EngineStatus.parse("ACL_ERR=the hotspot's firewall has no place").aclError)
        assertNull(EngineStatus.parse("STATE=stopped").aclRev)
    }

    @Test fun theTelemetrySaysWhatThePhoneEnforces() {
        val running = EngineStatus(state = EngineState.RUNNING, aclRev = "7.3f2a", aclSkipped = listOf("r10: no fixed IP or lease for ${AclSamples.TV} yet"))
        Telemetry.acl(c, c, running, BackendKind.ROOT).let {
            assertEquals("7.3f2a", it.getString("rev"))
            assertEquals(16, it.getInt("rules"))
            assertTrue(it.getBoolean("applied"))
            assertEquals("", it.getString("error"))
            val skipped = it.getJSONArray("skipped").let { a -> (0 until a.length()).map { i -> a.getString(i) } }
            assertEquals(AclSamples.skipped + "r10: no fixed IP or lease for ${AclSamples.TV} yet", skipped)
        }
        // An older share still in the firewall (the new one is on its way).
        Telemetry.acl(c, c, running.copy(aclRev = "6.0aaa"), BackendKind.ROOT).let {
            assertFalse(it.getBoolean("applied")); assertEquals("not applied yet", it.getString("error"))
            assertEquals(AclSamples.skipped.size, it.getJSONArray("skipped").length())
        }
        Telemetry.acl(c, c, running.copy(aclError = "the hotspot's firewall has no place"), BackendKind.ROOT).let {
            assertFalse(it.getBoolean("applied")); assertEquals("the hotspot's firewall has no place", it.getString("error"))
        }
        Telemetry.acl(c, null, EngineStatus(state = EngineState.STOPPED), BackendKind.ROOT).let {
            assertFalse(it.getBoolean("applied")); assertEquals("the hotspot is off", it.getString("error"))
        }
        // The Shizuku engine has no firewall at all.
        Telemetry.acl(c, c, EngineStatus(state = EngineState.RUNNING), BackendKind.SHIZUKU).let {
            assertFalse(it.getBoolean("applied")); assertEquals("no firewall", it.getString("error"))
            assertEquals(0, it.getJSONArray("skipped").length())
            assertEquals("7.3f2a", it.getString("rev"))
        }
        // No share: nothing to apply.
        Telemetry.acl(AclSamples.config, null, EngineStatus(state = EngineState.RUNNING), BackendKind.ROOT).let {
            assertEquals("", it.getString("rev")); assertEquals(0, it.getInt("rules"))
            assertTrue(it.getBoolean("applied")); assertEquals("", it.getString("error"))
        }
        // A share none of whose rules this phone can enforce.
        val none = c.copy(acl = Acl("2", listOf(AclRule("x", AclAction.ALLOW, listOf(AclSelector(internet = true)), listOf(AclSelector(group = "g1"))))))
        Telemetry.acl(none, none, running.copy(aclRev = "2", aclSkipped = emptyList()), BackendKind.ROOT).let {
            assertFalse(it.getBoolean("applied")); assertEquals("none of its rules can be enforced on this phone", it.getString("error"))
            assertEquals("x: the internet can't be a source", it.getJSONArray("skipped").getString(0))
        }
        // In the report, next to the phone's part.
        val body = Telemetry.body(1, false, JSONObject(), emptyList(), Telemetry.acl(c, c, running, BackendKind.ROOT))
        assertEquals("7.3f2a", body.getJSONObject("acl").getString("rev"))
        assertFalse(Telemetry.body(1, false, JSONObject(), emptyList()).has("acl"))
    }

    @Test fun theHelloAnnouncesTheCapability() {
        assertTrue(MgmtProtocol.CAPS.contains("acl"))
        val caps = MgmtProtocol.hello(1, MgmtProtocol.Device("n", "m", "12", "1.5", 5, true), "rev").getJSONArray("caps")
        assertTrue((0 until caps.length()).any { caps.getString(it) == "acl" })
    }

    @Test fun aConfigWithAShareStillValidates() {
        // The share never makes the hotspot's own checks fail.
        assertEquals(com.oshri.multihotspot.model.Validation.forSave(AclSamples.config), com.oshri.multihotspot.model.Validation.forSave(c))
        if (HotspotConfig.default().acl != null) fail("the default config has no share")
    }
}
