package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.mgmt.MgmtProtocol
import com.oshri.multihotspot.mgmt.MgmtSettings
import com.oshri.multihotspot.mgmt.MgmtStore
import com.oshri.multihotspot.mgmt.MgmtUrls
import com.oshri.multihotspot.model.HotspotConfig
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/** The management agent's messages (server/PROTOCOL.md) and settings: building, reading, hashing. */
class MgmtProtocolTest {

    private val device = MgmtProtocol.Device("Field S10", "SM-G973F", "12", "1.4", 5, root = true)

    @Test fun sha256IsLowercaseHex() {
        // Known vector: SHA-256("abc").
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", MgmtProtocol.sha256Hex("abc"))
    }

    @Test fun configRevIsTheHashOfTheUnindentedConfigJson() {
        val c = HotspotConfig.default()
        val rev = MgmtProtocol.configRev(c)
        assertEquals(MgmtProtocol.sha256Hex(ConfigStore.toJson(c).toString()), rev)
        assertTrue(rev.matches(Regex("^[0-9a-f]{64}$")))
        assertEquals(rev, MgmtProtocol.configRev(c))
        assertNotEquals(rev, MgmtProtocol.configRev(c.copy(ssid = c.ssid + "x")))
    }

    @Test fun hello() {
        val h = MgmtProtocol.hello(1765300000000, device, "abc123")
        assertEquals("hello", h.getString("t"))
        assertEquals(1, h.getInt("proto"))
        assertEquals(1765300000000, h.getLong("time"))
        assertEquals("1.4", h.getJSONObject("app").getString("version"))
        assertEquals(5, h.getJSONObject("app").getInt("code"))
        val d = h.getJSONObject("device")
        assertEquals("SM-G973F", d.getString("model"))
        assertEquals("12", d.getString("android"))
        assertTrue(d.getBoolean("root"))
        assertEquals("Field S10", d.getString("name"))
        val caps = h.getJSONArray("caps").let { a -> (0 until a.length()).map { a.getString(it) } }
        assertEquals(
            listOf("config", "hotspot", "rc32", "node.http", "diag.ping", "logs", "location", "watch", "node.sign", "usb.pair", "node.tunnel", "node.confirm", "node.blob", "acl", "addressing", "tailscale-nodes", "radio.auto24"),
            caps,
        )
        assertEquals("abc123", h.getString("configRev"))
    }

    @Test fun rootIsLeftOutUntilChecked() {
        // Not checked yet: no "root" at all (the server keeps what it knew; null would fail its schema).
        val unknown = device.copy(root = null)
        assertFalse(MgmtProtocol.hello(1, unknown, "r").getJSONObject("device").has("root"))
        assertFalse(MgmtProtocol.enrollBody("ABCD", unknown).getJSONObject("device").has("root"))
        assertEquals("Field S10", MgmtProtocol.hello(1, unknown, "r").getJSONObject("device").getString("name"))
        // Checked: true or false.
        assertFalse(MgmtProtocol.hello(1, device.copy(root = false), "r").getJSONObject("device").getBoolean("root"))
        assertTrue(MgmtProtocol.enrollBody("ABCD", device).getJSONObject("device").getBoolean("root"))
    }

    @Test fun whatTheServiceNeedsWhenSegApComesOnScreen() {
        val s = MgmtSettings("https://h.example", "dev-1", "tok", shareLocation = true)
        // Not running (refused in the background after enrolling, or it died): start it.
        assertEquals(MgmtSettings.ServiceStep.START, s.serviceStep(agentRunning = false, locationWanted = false, locationType = false))
        // The location permission was granted in Android's settings meanwhile (or it started at boot): update it.
        assertEquals(MgmtSettings.ServiceStep.UPDATE, s.serviceStep(agentRunning = true, locationWanted = true, locationType = false))
        assertEquals(MgmtSettings.ServiceStep.UPDATE, s.serviceStep(agentRunning = true, locationWanted = false, locationType = true))
        // As it should be: nothing.
        assertEquals(MgmtSettings.ServiceStep.NONE, s.serviceStep(agentRunning = true, locationWanted = true, locationType = true))
        // Paused or removed: never started from here.
        assertEquals(MgmtSettings.ServiceStep.NONE, s.copy(enabled = false).serviceStep(false, false, false))
        assertEquals(MgmtSettings.ServiceStep.NONE, s.copy(removed = true).serviceStep(false, false, false))
    }

    @Test fun welcomeWithDefaultsAndLimits() {
        val w = MgmtProtocol.parseWelcome(JSONObject(
            """{"t":"welcome","deviceId":"d1","name":"Field S10","time":5,"telemetry":{"intervalS":30,"watchIntervalS":2,"location":true},"extra":1}""",
        ))
        assertEquals("d1", w.deviceId)
        assertEquals("Field S10", w.name)
        assertEquals(30, w.intervalS)
        assertEquals(2, w.watchIntervalS)
        assertTrue(w.location)
        // Missing or absurd intervals: the protocol's 60 s / 5 s.
        val d = MgmtProtocol.parseWelcome(JSONObject("""{"t":"welcome","telemetry":{"intervalS":0,"watchIntervalS":100000}}"""))
        assertEquals(60, d.intervalS)
        assertEquals(5, d.watchIntervalS)
        assertFalse(d.location)
        assertEquals(60, MgmtProtocol.parseWelcome(JSONObject("""{"t":"welcome"}""")).intervalS)
    }

    @Test fun requests() {
        val r = MgmtProtocol.parseReq(JSONObject("""{"t":"req","id":"r-17","op":"config.get","args":{"a":1},"timeoutMs":20000}"""))!!
        assertEquals("r-17", r.id)
        assertEquals("config.get", r.op)
        assertEquals(1, r.args.getInt("a"))
        assertEquals(20000L, r.timeoutMs)
        // No args, no timeout: {} and 15 s.
        val d = MgmtProtocol.parseReq(JSONObject("""{"t":"req","id":7,"op":"status.get"}"""))!!
        assertEquals("7", d.id)
        assertEquals(0, d.args.length())
        assertEquals(15_000L, d.timeoutMs)
        // Without an id there is nothing to answer.
        assertNull(MgmtProtocol.parseReq(JSONObject("""{"t":"req","op":"status.get"}""")))
    }

    @Test fun answers() {
        val ok = MgmtProtocol.res("r1", JSONObject().put("rev", "x"))
        assertEquals("res", ok.getString("t"))
        assertEquals("r1", ok.getString("id"))
        assertTrue(ok.getBoolean("ok"))
        assertEquals("x", ok.getJSONObject("data").getString("rev"))
        // No data: {}.
        assertEquals(0, MgmtProtocol.res("r2", null).getJSONObject("data").length())
        val err = MgmtProtocol.resError("r3", "conflict", "changed", JSONObject().put("rev", "y"))
        assertFalse(err.getBoolean("ok"))
        assertEquals("conflict", err.getJSONObject("error").getString("code"))
        assertEquals("changed", err.getJSONObject("error").getString("message"))
        assertEquals("y", err.getJSONObject("error").getJSONObject("details").getString("rev"))
        assertFalse(MgmtProtocol.resError("r4", "failed", "x").getJSONObject("error").has("details"))
        // The schema's limit on messages.
        assertEquals(4000, MgmtProtocol.resError("r5", "failed", "m".repeat(5000)).getJSONObject("error").getString("message").length)
    }

    @Test fun events() {
        val e = MgmtProtocol.evt(9, "hotspot.state", JSONObject().put("state", "RUNNING").put("reason", ""))
        assertEquals("evt", e.getString("t"))
        assertEquals(9L, e.getLong("time"))
        assertEquals("hotspot.state", e.getString("kind"))
        assertEquals("RUNNING", e.getJSONObject("data").getString("state"))
    }

    @Test fun telBatchFromSerializedReports() {
        val a = JSONObject().put("t", "tel").put("seq", 1).put("time", 10).toString()
        val b = JSONObject().put("t", "tel").put("seq", 2).put("time", 20).toString()
        val o = JSONObject(MgmtProtocol.telBatchText(listOf(a, b)))
        assertEquals("tel.batch", o.getString("t"))
        val items = o.getJSONArray("items")
        assertEquals(2, items.length())
        assertEquals(1, items.getJSONObject(0).getInt("seq"))
        assertEquals(2, items.getJSONObject(1).getInt("seq"))
        assertEquals(0, JSONObject(MgmtProtocol.telBatchText(emptyList())).getJSONArray("items").length())
    }

    @Test fun batchesAreAtMost300ItemsAndBoundedInSize() {
        assertEquals(listOf(0 until 300, 300 until 600, 600 until 650), MgmtProtocol.batchRanges(List(650) { 10 }))
        assertEquals(emptyList<IntRange>(), MgmtProtocol.batchRanges(emptyList()))
        // By size: 400 + 400 fit in 1000, the third starts a new batch; one huge item still goes, alone.
        assertEquals(listOf(0..1, 2..2, 3..3), MgmtProtocol.batchRanges(listOf(400, 400, 400, 5000), maxBytes = 1000))
        assertEquals(listOf(0..0, 1..1), MgmtProtocol.batchRanges(listOf(5000, 10), maxBytes = 1000))
    }

    @Test fun enrollment() {
        val b = MgmtProtocol.enrollBody("  K7Q2-M9XD-4H ", device)
        assertEquals("K7Q2-M9XD-4H", b.getString("code"))
        val d = b.getJSONObject("device")
        assertEquals("Field S10", d.getString("name"))
        assertEquals("SM-G973F", d.getString("model"))
        assertEquals("12", d.getString("android"))
        assertEquals("1.4", d.getString("appVersion"))
        assertEquals(5, d.getInt("appCode"))
        assertTrue(d.getBoolean("root"))

        val e = MgmtProtocol.parseEnrolled("""{"deviceId":"5c1e","token":"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","serverName":"SegAP management"}""")!!
        assertEquals("5c1e", e.deviceId)
        assertEquals(43, e.token.length)
        assertEquals("SegAP management", e.serverName)
        assertNull(MgmtProtocol.parseEnrolled("""{"deviceId":"5c1e"}"""))
        assertNull(MgmtProtocol.parseEnrolled("not json"))

        assertTrue(MgmtProtocol.enrollError(403, "").contains("already used or expired"))
        assertTrue(MgmtProtocol.enrollError(429, "").startsWith("Too many attempts"))
        assertEquals("The server refused the request: bad code", MgmtProtocol.enrollError(400, """{"message":"bad code"}"""))
        assertEquals("The server answered HTTP 502", MgmtProtocol.enrollError(502, "<html>"))
    }

    @Test fun serverAddresses() {
        assertEquals("https://segap-mgmt.example.ts.net", MgmtUrls.normalize("segap-mgmt.example.ts.net"))
        assertEquals("https://segap-mgmt.example.ts.net", MgmtUrls.normalize(" https://segap-mgmt.example.ts.net/ "))
        assertEquals("http://100.101.102.103:8080", MgmtUrls.normalize("http://100.101.102.103:8080/?x=1#y"))
        assertEquals("https://h.example:8443/mgmt", MgmtUrls.normalize("https://h.example:8443/mgmt/"))
        // The default port isn't written.
        assertEquals("https://h.example", MgmtUrls.normalize("https://h.example:443"))
        assertNull(MgmtUrls.normalize(""))
        assertNull(MgmtUrls.normalize("ftp://h.example"))
        assertNull(MgmtUrls.normalize("https://user:pw@h.example"))
        assertNull(MgmtUrls.normalize("h example"))
        assertEquals("https://h.example/agent/v1/enroll", MgmtUrls.enroll("https://h.example"))
        assertEquals("https://h.example/mgmt/agent/v1/ws", MgmtUrls.webSocket("https://h.example/mgmt"))
        assertEquals("h.example", MgmtUrls.host("https://h.example:8443/mgmt"))
    }

    @Test fun enrollmentLink() {
        val l = MgmtUrls.parseDeepLink("segap://mgmt/enroll?u=https%3A%2F%2Fsegap-mgmt.example.ts.net%2F&c=K7Q2-M9XD-4H")!!
        assertEquals("https://segap-mgmt.example.ts.net", l.url)
        assertEquals("K7Q2-M9XD-4H", l.code)
        assertNull(MgmtUrls.parseDeepLink("segap://mgmt/enroll?u=https%3A%2F%2Fh.example"))
        assertNull(MgmtUrls.parseDeepLink("segap://mgmt/other?u=https%3A%2F%2Fh.example&c=ABCD"))
        assertNull(MgmtUrls.parseDeepLink("https://mgmt/enroll?u=https%3A%2F%2Fh.example&c=ABCD"))
        assertNull(MgmtUrls.parseDeepLink("segap://mgmt/enroll?u=ftp%3A%2F%2Fh.example&c=ABCD"))
        assertNull(MgmtUrls.parseDeepLink(null))
    }

    @Test fun settingsRoundTripAndTheTokenStaysOutOfLogs() {
        val dir = Files.createTempDirectory("mgmt").toFile()
        try {
            val store = MgmtStore(java.io.File(dir, "mgmt.json"))
            assertNull(store.load())
            val s = MgmtSettings("https://h.example", "dev-1", "SECRET-TOKEN-123", "SegAP management", shareLocation = true)
            store.save(s)
            assertEquals(s, store.load())
            assertFalse(s.toString().contains("SECRET-TOKEN-123"))
            assertEquals("SegAP management", s.displayName)
            assertEquals("h.example", s.copy(serverName = "").displayName)
            store.clear()
            assertNull(store.load())
            // Incomplete (no token): not an enrollment.
            assertNull(MgmtSettings.fromJson(JSONObject().put("serverUrl", "https://h.example").put("deviceId", "d")))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun capsAreAJsonArrayOfStrings() {
        val caps = JSONArray(MgmtProtocol.CAPS)
        assertTrue((0 until caps.length()).all { caps.get(it) is String && caps.getString(it).length <= 32 })
    }
}
