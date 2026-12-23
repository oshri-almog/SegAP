package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.PreparedReports
import com.oshri.multihotspot.rc32.Rc32Prepare
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Boards prepared in the app wait for the server (rc32.prepared), one report per board, until sent. */
class MgmtPreparedReportsTest {

    private fun outcome(serial: String, pass: String) = Rc32Prepare.Outcome(
        serial, "1.8.1", "rc32", false, null, "no_server_pub", listOf("sys.auto_update", "sys.admin_pass", "wifi.ap_pass"),
        true, true, null, "admin" to pass, "Rescue-$pass", null,
    )

    @Test fun keptUntilSentOnePerBoard() {
        val dir = File.createTempFile("prep", "").apply { delete(); mkdirs(); deleteOnExit() }
        try {
            val r = PreparedReports(File(dir, "mgmt-prepared.json"))
            r.add(outcome("0E5EA1000042", "first"), null, 1_000)
            r.add(outcome("2884859DDD60", "other"), "u1", 2_000)
            // Prepared again before it was reported: only the newest login counts.
            r.add(outcome("0E5EA1000042", "second"), null, 3_000)
            // Survives a restart of the app.
            val again = PreparedReports(File(dir, "mgmt-prepared.json")).all()
            assertEquals(listOf("2884859DDD60", "0E5EA1000042"), again.map { it.data.getString("serial") })
            val d = again.last().data
            assertEquals("second", d.getJSONObject("login").getString("pass"))
            assertEquals("Rescue-second", d.getString("apPass"))
            assertEquals(3_000L, d.getLong("time"))
            assertTrue(d.isNull("linkId"))
            assertEquals("u1", again.first().data.getString("linkId"))
            assertEquals(setOf("serial", "linkId", "time", "fw", "board", "mgmt", "keys", "login", "apPass"), d.keys().asSequence().toSet())
            r.remove(listOf(again.first().id))
            assertEquals(listOf("0E5EA1000042"), r.all().map { it.data.getString("serial") })
            r.remove(r.all().map { it.id })
            assertTrue(r.all().isEmpty())
            assertTrue(!File(dir, "mgmt-prepared.json").exists())
            // At most 20 (the newest).
            (1..25).forEach { i -> r.add(outcome("2884859DD8%02X".format(i), "p$i"), null, i.toLong()) }
            assertEquals(PreparedReports.MAX, r.all().size)
            assertEquals("p25", r.all().last().data.getJSONObject("login").getString("pass"))
        } finally {
            dir.deleteRecursively()
        }
    }
}
