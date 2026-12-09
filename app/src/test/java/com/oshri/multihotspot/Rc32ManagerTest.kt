package com.oshri.multihotspot

import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32Device
import com.oshri.multihotspot.rc32.Rc32Manager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** One list of the HaLow network's devices from several RC32s, each from where it stands. */
class Rc32ManagerTest {

    private fun dev(mac: String, unit: String, iface: String = "halow", local: Boolean = false, lastSeen: Long? = 5, host: String? = null, kind: String = "client") =
        Rc32Device(mac = mac, ip = "192.168.150.9", iface = iface, host = host, rssi = null, unit = unit, kind = kind,
            active = true, lastSeenS = lastSeen, local = local)

    private fun clients(self: String, vararg d: Rc32Device) = Rc32Clients(self, true, emptyList(), d.toList())

    // The phone's end of each link (UsbDevice.hostMac: lowercase).
    private val phoneA = "02:00:5e:10:20:30"
    private val phoneB = "02:00:5e:10:20:31"

    @Test fun twoLinksReportingTheSameDevices() {
        // Two RC32s in one HaLow network: each lists the camera (attached to B), the laptop (attached to A), the phone's
        // link to itself and, network-wide, the phone's link to the other one.
        val a = clients(
            "rc32-a",
            dev("02:1A:7D:30:44:10", unit = "rc32-b", iface = "eth", local = false, lastSeen = 11, host = "camera"),
            dev("AA:00:00:00:00:01", unit = "rc32-a", iface = "wifi", local = true, lastSeen = 2, host = "laptop"),
            dev("02:00:5E:10:20:30", unit = "rc32-a", iface = "usb", local = true, lastSeen = 0),
            dev("02:00:5E:10:20:31", unit = "rc32-b", iface = "usb", local = false, lastSeen = 3),
        )
        val b = clients(
            "rc32-b",
            dev("02:1A:7D:30:44:10", unit = "rc32-b", iface = "eth", local = true, lastSeen = 40, host = "camera"),
            dev("aa:00:00:00:00:01", unit = "rc32-a", iface = "wifi", local = false, lastSeen = 1, host = "laptop"),
            dev("02:00:5E:10:20:31", unit = "rc32-b", iface = "usb", local = true, lastSeen = 0),
            dev("02:00:5E:10:20:30", unit = "rc32-a", iface = "usb", local = false, lastSeen = 4),
        )
        val merged = Rc32Manager.mergeDevices(listOf("u1" to a, "u2" to b), setOf(phoneA, phoneB))
        assertEquals(2, merged.size)
        // The phone itself, through either board, is never listed.
        assertTrue(merged.none { it.iface == "usb" })
        val camera = merged.single { it.host == "camera" }
        // The board it is attached to knows best, even if its view is older.
        assertEquals("u2", camera.linkId)
        assertEquals("rc32-b", camera.unit)
        assertEquals("eth", camera.iface)
        assertEquals(40L, camera.lastSeenS)
        val laptop = merged.single { it.host == "laptop" }
        assertEquals("u1", laptop.linkId)
        assertEquals("AA:00:00:00:00:01", laptop.mac)
    }

    @Test fun freshestWinsWhenNoBoardHasItLocally() {
        // A device that roamed: two stale views, neither of them from the board it is attached to.
        val a = clients("rc32-a", dev("AA:00:00:00:00:02", unit = "rc32-c", lastSeen = 60))
        val b = clients("rc32-b", dev("AA:00:00:00:00:02", unit = "rc32-d", lastSeen = 7))
        val c = clients("rc32-x", dev("AA:00:00:00:00:02", unit = "rc32-e", lastSeen = null))
        val m = Rc32Manager.mergeDevices(listOf("u1" to a, "u2" to b, "u3" to c), emptySet())
        assertEquals(1, m.size)
        assertEquals("rc32-d", m[0].unit)
        assertEquals("u2", m[0].linkId)
    }

    @Test fun routersAndOrder() {
        val a = clients(
            "rc32-a",
            dev("78:72:64:ED:DD:60", unit = "rc32-a", local = true, kind = "router", host = "rc32-b"),
            dev("AA:00:00:00:00:03", unit = "rc32-a", local = true, host = "tablet"),
        )
        val m = Rc32Manager.mergeDevices(listOf("u1" to a), setOf(phoneA))
        assertEquals(listOf("rc32-b", "tablet"), m.map { it.host })
        assertTrue(m[0].router)
        assertTrue(Rc32Manager.mergeDevices(emptyList(), emptySet()).isEmpty())
    }

    @Test fun watchOnlyWhileTheMapHolds() {
        val plan = Rc32Manager::pollPlan
        // Nothing asked yet: both; the devices with watch only while the network map is on screen.
        assertEquals(Rc32Manager.PollPlan(status = true, clients = true, watch = false), plan(100_000, null, null, 0))
        assertEquals(Rc32Manager.PollPlan(status = true, clients = true, watch = true), plan(100_000, null, null, 1))
        // 5 s on: the devices again; the status too only with the map (every 5 s instead of 15 s).
        assertEquals(Rc32Manager.PollPlan(status = false, clients = true, watch = false), plan(100_000, 95_000, 95_000, 0))
        assertEquals(Rc32Manager.PollPlan(status = true, clients = true, watch = true), plan(100_000, 95_000, 95_000, 2))
        // Only the status due: no devices call, so nothing to watch with.
        assertEquals(Rc32Manager.PollPlan(status = true, clients = false, watch = false), plan(100_000, 85_000, 99_000, 0))
        // Nothing due.
        assertNull(plan(100_000, 99_000, 99_000, 1))
    }
}
