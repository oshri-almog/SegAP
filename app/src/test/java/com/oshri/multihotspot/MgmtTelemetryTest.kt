package com.oshri.multihotspot

import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.mgmt.LocationTracker
import com.oshri.multihotspot.mgmt.Telemetry
import com.oshri.multihotspot.model.Client
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The telemetry report's fields, as the server's schema (server/shared/src/protocol.ts) expects them. */
class MgmtTelemetryTest {

    private val config = HotspotConfig.default().copy(ssid = "Saved", channel = 6, activeProfile = "p1")
    private val applied = config.copy(ssid = "On air", channel = 11)

    private val running = EngineStatus(
        state = EngineState.RUNNING, iface = "swlan0", upstream = "rmnet_data1",
        clients = listOf(
            Client("AA:BB:CC:DD:EE:FF", "g1", "192.168.10.23", "laptop", 1_765_299_000L, 1200, 54000, -52, 72200, 65000, 10, 2000),
            Client("11:22:33:44:55:66", "g2", null, null, 0L, 0),
        ),
    )

    @Test fun phoneEngineAndClients() {
        val p = Telemetry.phone("rev1", running, BackendKind.ROOT, config, applied, Telemetry.Battery(87, true, 31.2), null)
        assertEquals("rev1", p.getString("configRev"))
        val e = p.getJSONObject("engine")
        assertEquals("RUNNING", e.getString("state"))
        assertEquals("ROOT", e.getString("backend"))
        assertEquals("p1", e.getString("profileId"))
        // While running: what is on the air (the applied config).
        assertEquals("On air", e.getString("ssid"))
        assertEquals(11, e.getInt("channel"))
        assertEquals("swlan0", e.getString("iface"))
        assertEquals("rmnet_data1", e.getString("upstream"))
        // The adapter's kind, once the engine says it.
        assertFalse(e.has("radio"))
        val onUsb = Telemetry.phone("rev1", running.copy(radio = "usb"), BackendKind.ROOT, config, applied, null, null).getJSONObject("engine")
        assertEquals("usb", onUsb.getString("radio"))
        val c = p.getJSONArray("clients")
        assertEquals(2, c.length())
        val a = c.getJSONObject(0)
        assertEquals("AA:BB:CC:DD:EE:FF", a.getString("mac"))
        assertEquals("g1", a.getString("groupId"))
        assertEquals(-52, a.getInt("rssi"))
        assertEquals(54000L, a.getLong("downloadBytes"))
        assertEquals(2000L, a.getLong("downloadRate"))
        // Seconds from the engine, milliseconds in the protocol.
        assertEquals(1_765_299_000_000L, a.getLong("connectedSince"))
        val b = c.getJSONObject(1)
        assertTrue(b.isNull("ip"))
        assertTrue(b.isNull("rssi"))
        assertTrue(b.isNull("connectedSince"))
        val bat = p.getJSONObject("battery")
        assertEquals(87, bat.getInt("pct"))
        assertTrue(bat.getBoolean("charging"))
        assertEquals(31.2, bat.getDouble("tempC"), 0.001)
        assertTrue(p.isNull("location"))
    }

    @Test fun stoppedShowsTheSavedConfigAndUnknownsAreNull() {
        val p = Telemetry.phone("rev", EngineStatus(state = EngineState.STOPPED), null, config, null, null, null)
        val e = p.getJSONObject("engine")
        assertEquals("STOPPED", e.getString("state"))
        assertTrue(e.isNull("backend"))
        assertEquals("Saved", e.getString("ssid"))
        assertEquals(6, e.getInt("channel"))
        assertEquals(0, p.getJSONArray("clients").length())
        assertTrue(p.isNull("battery"))
        assertTrue(Telemetry.phone("rev", EngineStatus(), null, config.copy(activeProfile = ""), null, null, null)
            .getJSONObject("engine").isNull("profileId"))
    }

    @Test fun channelFromTheFrequencyThePhoneReports() {
        fun ch(f: Int, band5: Boolean = false) = Telemetry.phone(
            "r", EngineStatus(state = EngineState.RUNNING, frequencyMhz = f), BackendKind.SHIZUKU, config.copy(band5 = band5, channel5 = 0), null, null, null,
        ).getJSONObject("engine")
        assertEquals(1, ch(2412).getInt("channel"))
        assertEquals(13, ch(2472).getInt("channel"))
        assertEquals(36, ch(5180).getInt("channel"))
        assertEquals(5180, ch(5180).getInt("frequencyMhz"))
        // 5 GHz chosen, the phone picks the channel and hasn't said which.
        assertTrue(ch(0, band5 = true).isNull("channel"))
    }

    @Test fun locationOnlyWhenValid() {
        val l = Telemetry.Location(32.1, 34.8, 12.0, 40.0, 1_765_300_055_000)
        val p = Telemetry.phone("r", running, BackendKind.ROOT, config, applied, null, l).getJSONObject("location")
        assertEquals(32.1, p.getDouble("lat"), 0.0)
        assertEquals(34.8, p.getDouble("lon"), 0.0)
        assertEquals(12.0, p.getDouble("accM"), 0.0)
        assertEquals(40.0, p.getDouble("altM"), 0.0)
        assertEquals(1_765_300_055_000, p.getLong("time"))
        val bad = Telemetry.phone("r", running, BackendKind.ROOT, config, applied, null, l.copy(lat = 91.0))
        assertTrue(bad.isNull("location"))
        val noAcc = Telemetry.phone("r", running, BackendKind.ROOT, config, applied, null, l.copy(accM = null, altM = null)).getJSONObject("location")
        assertTrue(noAcc.isNull("accM"))
        assertTrue(noAcc.isNull("altM"))
    }

    @Test fun rc32LinksCarryTheBoardsRawJson() {
        val link = Telemetry.Rc32Link(
            linkId = "u1", serial = "0E5EA100DD60", name = "RC32 DD60", mode = "PHONE_ROUTER", enabled = true,
            iface = "usb0", ip = "10.48.2.2", up = true, error = null,
            statusAt = 1_765_300_058_000, statusJson = """{"sys":{"fw":"1.7.0","future_field":[1,2]},"usb":{"mode":"wan"}}""",
            clientsAt = 1_765_300_057_000, clientsJson = """{"self":"rc32","units":[],"devices":[]}""",
            phoneIp = "10.48.2.1",
        )
        val body = Telemetry.body(1_765_300_060_000, true, Telemetry.phone("r", running, BackendKind.ROOT, config, applied, null, null), listOf(link))
        assertEquals(1_765_300_060_000, body.getLong("time"))
        assertTrue(body.getBoolean("watch"))
        val r = body.getJSONArray("rc32").getJSONObject(0)
        assertEquals("u1", r.getString("linkId"))
        assertEquals("0E5EA100DD60", r.getString("serial"))
        assertEquals("PHONE_ROUTER", r.getString("mode"))
        assertEquals("usb0", r.getString("iface"))
        // The board's address on the link, and the phone's own.
        assertEquals("10.48.2.2", r.getString("ip"))
        assertEquals("10.48.2.1", r.getString("phoneIp"))
        assertTrue(r.getBoolean("up"))
        assertTrue(r.isNull("error"))
        assertEquals(1_765_300_058_000, r.getLong("statusAt"))
        // Raw: fields SegAP doesn't know are passed on too.
        assertEquals(2, r.getJSONObject("status").getJSONObject("sys").getJSONArray("future_field").length())
        assertEquals("rc32", r.getJSONObject("clients").getString("self"))

        // Never fetched (or not JSON): null, with no time.
        val down = Telemetry.rc32(link.copy(up = false, error = "absent", statusAt = 0, statusJson = null, clientsAt = null, clientsJson = "<html>"))
        assertFalse(down.getBoolean("up"))
        assertEquals("absent", down.getString("error"))
        assertTrue(down.isNull("status"))
        assertTrue(down.isNull("statusAt"))
        assertTrue(down.isNull("clients"))
        assertTrue(down.isNull("clientsAt"))
        assertTrue(Telemetry.rc32(link.copy(ip = null, phoneIp = null)).isNull("phoneIp"))

        val tel = Telemetry.tel(42, body)
        assertEquals("tel", tel.getString("t"))
        assertEquals(42L, tel.getLong("seq"))
    }

    @Test fun atMostTheSchemasLimits() {
        val many = EngineStatus(state = EngineState.RUNNING, clients = List(300) { Client("AA:BB:CC:00:%02X:%02X".format(it / 256, it % 256), "g1", null, null, 0, 0) })
        assertEquals(Telemetry.MAX_CLIENTS, Telemetry.phone("r", many, BackendKind.ROOT, config, null, null, null).getJSONArray("clients").length())
        val l = Telemetry.Rc32Link("u", "S", "n", "RC32_ROUTER", true, null, null, false, null, null, null, null, null)
        val body = Telemetry.body(0, false, Telemetry.phone("r", many, null, config, null, null, null), List(10) { l })
        assertEquals(Telemetry.MAX_RC32, body.getJSONArray("rc32").length())
    }

    @Test fun whichLocationFixIsKept() {
        // No fix yet: any.
        assertTrue(LocationTracker.isBetterFix(1_000, 30f, null, null))
        // Much newer: always.
        assertTrue(LocationTracker.isBetterFix(200_000, 500f, 100_000, 5f))
        // Much older: never.
        assertFalse(LocationTracker.isBetterFix(1_000, 1f, 100_000, 50f))
        // About as recent: the more accurate, or the newer when not much worse.
        assertTrue(LocationTracker.isBetterFix(10_000, 5f, 20_000, 30f))
        assertTrue(LocationTracker.isBetterFix(30_000, 60f, 20_000, 30f))
        assertFalse(LocationTracker.isBetterFix(30_000, 200f, 20_000, 30f))
    }
}
