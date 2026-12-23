package com.oshri.multihotspot

import com.oshri.multihotspot.rc32.ConsoleReply
import com.oshri.multihotspot.rc32.Rc32Prepare
import com.oshri.multihotspot.rc32.Rc32Store
import com.oshri.multihotspot.ui.prepareIntro
import com.oshri.multihotspot.ui.prepareResultLines
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/** Prepare for management / usb.pair over a scripted console (the same cases as segapd's pair_test.go). */
class Rc32PrepareTest {

    private val serial = "2884859DD8EC"
    private val pub = "7b".repeat(32)

    private fun status(mgmt: Boolean, wifi: Boolean?): String {
        val caps = JSONObject().put("usb_modes", org.json.JSONArray(listOf("off", "lan", "wan")))
        wifi?.let { caps.put("wifi", it) }
        if (mgmt) caps.put("mgmt", JSONObject().put("api", 1).put("sign", true).put("mask", true))
        return JSONObject().put("sys", JSONObject().put("fw", "1.9.0").put("board", "rc32").put("hostname", "station-3").put("caps", caps))
            .put("usb", JSONObject().put("mode", "lan")).toString()
    }

    private fun pairAnswer(fm: String) =
        """{"ok":true,"pub":"${"0f".repeat(32)}","kid":"1cef34fc577dad9f","fm":"$fm","proof":"${"f9".repeat(32)}"}"""

    /** What the engine prints for one console line: the board's output between the markers. */
    private fun reply(text: String) = ConsoleReply.parse("CONSOLE_BEGIN\n$text\nCONSOLE_END")

    private class Console(val answers: MutableMap<String, String>, val reply: (String) -> ConsoleReply) {
        val lines = mutableListOf<String>()
        suspend fun talk(line: String): ConsoleReply {
            lines += line
            val k = listOf("config set", "mgmt pair", "status", "config").first { line.startsWith(it) }
            return reply(answers[k] ?: "")
        }
    }

    private fun console(vararg a: Pair<String, String>) = Console(mutableMapOf(*a)) { reply(it) }

    private fun store() = Rc32Store(File.createTempFile("rc32", ".json").apply { delete(); deleteOnExit() })

    private fun kind(block: suspend () -> Unit): Rc32Prepare.Kind = try {
        runBlocking { block() }
        fail("expected a refusal")
        Rc32Prepare.Kind.FAILED
    } catch (e: Rc32Prepare.PrepareError) {
        e.kind
    }

    @Test fun olderFirmware() = runBlocking {
        val c = console("status" to status(mgmt = false, wifi = true), "config" to """{"sys":{"admin_user":"root","admin_pass":""}}""",
            "config set" to "OK saved, rebooting")
        val logins = store()
        val changes = mutableListOf<com.oshri.multihotspot.rc32.Rc32ConfigChange>()
        val o = Rc32Prepare.run(serial, Rc32Prepare.Plan(serverPub = pub), c::talk, logins) { changes += it }
        // What the board took (keys only), for rc32.config.changed when prepared in the app.
        assertEquals(listOf("sys.admin_pass", "sys.auto_update", "wifi.ap_pass"), changes.single().keys)
        assertTrue(changes.single().reboot == true)
        // 1.8.x: no `mgmt pair` (the server learns why), the settings in one "config set".
        assertFalse(o.mgmt)
        assertNull(o.pair)
        assertEquals("unsupported", o.pairSkipped)
        assertTrue(c.lines.none { it.startsWith("mgmt") })
        val sent = JSONObject(c.lines.last().removePrefix("config set "))
        assertTrue(sent.getJSONObject("sys").getBoolean("auto_update"))
        val admin = sent.getJSONObject("sys").getString("admin_pass")
        val ap = sent.getJSONObject("wifi").getString("ap_pass")
        assertEquals(16, admin.length)
        assertEquals(16, ap.length)
        assertTrue(admin != ap)
        assertEquals(listOf("sys.auto_update", "sys.admin_pass", "wifi.ap_pass"), o.keys)
        assertTrue(o.applied && o.reboot)
        assertEquals("root" to admin, o.login)
        assertEquals(ap, o.apPass)
        // The new admin login is the board's saved login now.
        val l = logins.get(serial)
        assertEquals("root", l.user)
        assertEquals(admin, l.pass)
        assertNull(l.pendingPass)
        // Without a server key: no pairing either, and the reason says so.
        val o2 = Rc32Prepare.run(serial, Rc32Prepare.Plan(adminPass = "chosen-pass", setApPass = false, autoUpdate = null), c::talk, store())
        assertEquals("no_server_pub", o2.pairSkipped)
        assertEquals(listOf("sys.admin_pass"), o2.keys)
        assertEquals("chosen-pass", o2.login!!.second)
        assertNull(o2.apPass)
    }

    @Test fun firmware19PairsFirst() = runBlocking {
        val c = console("status" to status(mgmt = true, wifi = false), "config" to """{"sys":{"admin_user":"admin"}}""",
            "mgmt pair" to "I (5) mgmt: paired\n${pairAnswer(serial)}", "config set" to "OK saved, rebooting")
        val o = Rc32Prepare.run(serial, Rc32Prepare.Plan(serverPub = pub), c::talk, store())
        // Paired before the restart, the answer unchanged.
        assertEquals("mgmt pair $pub", c.lines[2])
        assertEquals(JSONObject(pairAnswer(serial)).toString(), o.pair.toString())
        assertTrue(o.mgmt)
        assertNull(o.pairSkipped)
        // A XIAO: no Wi-Fi, so no rescue AP password.
        assertEquals("no_wifi", o.apSkipped)
        assertNull(o.apPass)
        assertFalse(c.lines[3].contains("ap_pass"))
        // The result as the server reads it (the same shape as segapd's).
        val j = o.toJson()
        assertEquals(setOf("serial", "fw", "board", "mgmt", "pair", "pairSkipped", "config", "login", "apPass", "apSkipped"), j.keys().asSequence().toSet())
        assertEquals("1cef34fc577dad9f", j.getJSONObject("pair").getString("kid"))
        assertTrue(j.isNull("apPass"))
        assertTrue(j.getJSONObject("config").isNull("error"))
        assertEquals(setOf("keys", "applied", "reboot", "error"), j.getJSONObject("config").keys().asSequence().toSet())
    }

    @Test fun refusals() {
        val base = arrayOf("status" to status(mgmt = true, wifi = true), "config" to """{"sys":{"admin_user":"admin"}}""", "config set" to "OK saved, rebooting")
        // The board refuses to pair (or answers for another unit, or without a proof): nothing is changed.
        for (ans in listOf("ERR mgmt: pairing is not allowed now", """{"ok":false,"error":"not now"}""", pairAnswer("2884859DDD60"),
            """{"ok":true,"pub":"${"0f".repeat(32)}","kid":"1cef34fc577dad9f","fm":"$serial"}""")) {
            val c = console(*base, "mgmt pair" to ans)
            assertEquals(ans, Rc32Prepare.Kind.FAILED, kind { Rc32Prepare.run(serial, Rc32Prepare.Plan(serverPub = pub), c::talk, store()) })
            assertFalse(ans, c.lines.last().startsWith("config set"))
        }
        // No answer: unavailable.
        assertEquals(Rc32Prepare.Kind.UNAVAILABLE, kind {
            Rc32Prepare.run(serial, Rc32Prepare.Plan(serverPub = pub), console(*base, "mgmt pair" to "I (1) unrelated")::talk, store())
        })
        // Not a HaLowRouter board, in safe mode, no console at all.
        assertEquals(Rc32Prepare.Kind.UNAVAILABLE, kind { Rc32Prepare.run(serial, Rc32Prepare.Plan(), console(*base, "status" to """{"other":1}""")::talk, store()) })
        assertEquals(Rc32Prepare.Kind.UNAVAILABLE, kind {
            Rc32Prepare.run(serial, Rc32Prepare.Plan(), console(*base, "status" to """{"sys":{"fw":"1.9.0"},"usb":{"mode":"lan","paused":"safe_mode"}}""")::talk, store())
        })
        val dead = Console(mutableMapOf()) { ConsoleReply.failed("SegAP can't find the RC32's USB console - is it plugged in?") }
        assertEquals(Rc32Prepare.Kind.UNAVAILABLE, kind { Rc32Prepare.run(serial, Rc32Prepare.Plan(), dead::talk, store()) })
    }

    @Test fun pairedThenTheSettingsRefused() = runBlocking {
        // The pairing still goes back (with the error); no new login kept.
        val logins = store()
        val c = console("status" to status(mgmt = true, wifi = true), "config" to "{}", "mgmt pair" to pairAnswer(serial),
            "config set" to "ERR wifi.ap_pass: too long")
        val o = Rc32Prepare.run(serial, Rc32Prepare.Plan(serverPub = pub), c::talk, logins)
        assertTrue(o.pair != null && !o.applied && o.configError!!.contains("too long") && o.login == null)
        assertEquals("admin", logins.get(serial).pass)
        assertNull(logins.get(serial).pendingPass)
        // Not paired and refused: an error.
        c.answers["status"] = status(mgmt = false, wifi = true)
        assertEquals(Rc32Prepare.Kind.FAILED, kind { Rc32Prepare.run(serial, Rc32Prepare.Plan(), c::talk, store()) })
        // No answer to the settings: the new password stays pending (the board may have taken it).
        c.answers["config set"] = "I (9) something else"
        val maybe = store()
        assertEquals(Rc32Prepare.Kind.FAILED, kind { Rc32Prepare.run(serial, Rc32Prepare.Plan(adminPass = "maybe-set"), c::talk, maybe) })
        assertEquals("maybe-set", maybe.get(serial).pendingPass)
        // Nothing to change and nothing to pair: no "config set" at all.
        val idle = console("status" to status(mgmt = true, wifi = true), "config" to "{}")
        val none = Rc32Prepare.run(serial, Rc32Prepare.Plan(setAdminPass = false, setApPass = false, autoUpdate = null), idle::talk, store())
        assertTrue(none.keys.isEmpty() && !none.applied && idle.lines.size == 2)
    }

    @Test fun passwordsAndKeys() {
        val seen = mutableSetOf<String>()
        repeat(50) {
            val p = Rc32Prepare.randomPassword()
            assertEquals(16, p.length)
            assertNull(Rc32Prepare.apPassProblem(p))
            assertFalse(p.any { it in "0O1lI" })
            assertTrue(seen.add(p))
        }
        assertTrue(Rc32Prepare.apPassProblem("short") != null)
        assertTrue(Rc32Prepare.apPassProblem("tab\there!") != null)
        assertTrue(Rc32Prepare.serverPubOk("ab".repeat(32)))
        assertFalse(Rc32Prepare.serverPubOk("AB".repeat(32)))
        assertFalse(Rc32Prepare.serverPubOk("ab"))
        assertNull(Rc32Prepare.setCommand(null, null, null))
        // Any printable character survives (JSON-escaped).
        val (line, keys) = Rc32Prepare.setCommand(false, "a\"b\\c", null)!!
        assertEquals("a\"b\\c", JSONObject(line.removePrefix("config set ")).getJSONObject("sys").getString("admin_pass"))
        assertEquals(listOf("sys.auto_update", "sys.admin_pass"), keys)
    }

    @Test fun wording() {
        assertTrue(prepareIntro(enrolled = true).contains("management server"))
        val o = Rc32Prepare.Outcome(serial, "1.8.1", "rc32", false, null, "no_server_pub", listOf("sys.auto_update", "sys.admin_pass", "wifi.ap_pass"),
            true, true, null, "admin" to "Abc123def456ghjk", "Zyx987wvu654tsrq", null)
        val lines = prepareResultLines(o, enrolled = false)
        assertTrue(lines.any { it.contains("admin / Abc123def456ghjk") })
        assertTrue(lines.any { it.contains("Zyx987wvu654tsrq") })
        assertTrue(lines.last().startsWith("Note them down"))
    }
}
