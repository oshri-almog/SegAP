package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** "mh_engine.sh usb status": RC32s on USB, the configured links' state, the USB part's log. */
class UsbStatusTest {

    private val sample = """
        USB=1
        USBDEV AABBCCDDEEFF usb0 F6:12:34:56:78:9A 1.5.0 4071 ttyACM0
        USBDEV 112233445566 - - - 1001 ttyACM1
        USBLINK u1 up usb0 10.48.1.1 10.48.1.2 24 - - -
        USBLINK u2 up usb1 192.168.201.100 192.168.201.1 24 1 61001 -
        USBLINK u3 error usb2 - - - - 61002 subnet_conflict
        USBLINK u4 absent - - - - - - -
        USBLOG 12-08 17:00:01 usb: AABBCCDDEEFF plugged as usb0
        USBLOG 12-08 17:00:03 usb: u1 up
    """.trimIndent()

    @Test fun parsesEverything() {
        val s = UsbStatus.parse(sample)
        assertTrue(s.running)
        assertEquals(2, s.devices.size)
        val d = s.device("aa:bb:cc:dd:ee:ff")!!
        assertEquals("usb0", d.iface)
        assertEquals("f6:12:34:56:78:9a", d.hostMac) // compared with the RC32's client list, lowercase like Wi-Fi clients
        assertEquals("1.5.0", d.fw)
        assertEquals("4071", d.pid)
        assertTrue(d.networking)
        assertEquals("ttyACM0", d.tty)
        // A board with USB networking off: only its console.
        val off = s.device("112233445566")!!
        assertFalse(off.networking)
        assertNull(off.iface); assertNull(off.hostMac); assertNull(off.fw)
        assertEquals("ttyACM1", off.tty)

        assertEquals(4, s.links.size)
        val u1 = s.link("u1")!!
        assertTrue(u1.up)
        assertEquals("10.48.1.1", u1.ip)
        assertEquals("10.48.1.2", u1.peer)
        assertEquals(24, u1.prefix)
        assertNull(u1.inetOk); assertNull(u1.table); assertNull(u1.reason)
        val u2 = s.link("u2")!!
        assertEquals(true, u2.inetOk)
        assertEquals("61001", u2.table)
        val u3 = s.link("u3")!!
        assertFalse(u3.up)
        assertEquals("subnet_conflict", u3.reason)
        assertNull(u3.ip)
        assertEquals("absent", s.link("u4")!!.state)
        assertNull(s.link("u4")!!.iface)
        assertNull(s.link("u9"))

        assertEquals(listOf("12-08 17:00:01 usb: AABBCCDDEEFF plugged as usb0", "12-08 17:00:03 usb: u1 up"), s.log)
    }

    @Test fun stoppedLoopStillListsLinksAndDevices() {
        val s = UsbStatus.parse("USB=0\nUSBDEV AABBCCDDEEFF usb0 - 1.5.0 4071 -\nUSBLINK u1 stopped - - - - 0 - -\n")
        assertFalse(s.running)
        assertEquals("stopped", s.links.single().state)
        assertEquals(false, s.links.single().inetOk)
        assertNull(s.devices.single().tty)
    }

    @Test fun emptyOldOrOddOutput() {
        assertEquals(UsbStatus(false, emptyList(), emptyList(), emptyList()), UsbStatus.parse(""))
        // An engine from before the feature answers with its usage text or an error.
        assertEquals(UsbStatus(), UsbStatus.parse("usage: mh_engine.sh start|stop|status ...\nERROR: unknown command usb"))
        val s = UsbStatus.parse(
            """
            USB=1
            SOMETHING_NEW=1
            USBDEV
            USBDEV not-a-serial usb0 - - 4071 -
            USBDEV AABBCCDDEEFF usb0
            USBDEVX AABBCCDDEEFF usb0 - - 4071 -
            USBLINK u1
            USBLINK u2 starting usb1
            USBLINK u3 up usb2 10.48.3.1 10.48.3.2 notanumber 2 - - extra fields later
            USBLOG
            USBLOG   indented line
            """.trimIndent()
        )
        assertTrue(s.running)
        // Too short to know the device's kind, or no serial: skipped.
        assertTrue(s.devices.isEmpty())
        // Missing trailing fields are unknown; a newer engine's extra fields are ignored.
        assertEquals(listOf("u2", "u3"), s.links.map { it.id })
        assertEquals("usb1", s.link("u2")!!.iface)
        assertNull(s.link("u2")!!.ip)
        assertNull(s.link("u3")!!.prefix)
        assertNull(s.link("u3")!!.inetOk)
        assertEquals(listOf("  indented line"), s.log)
    }

    @Test fun routedSubnets() {
        // Field 10: what the engine installed routes for (the link's subnet and the networks behind the RC32 that
        // don't clash); node.http may relay only into those.
        val s = UsbStatus.parse(
            """
            USB=1
            USBLINK u1 up usb0 10.48.1.1 10.48.1.2 24 - - - 10.48.1.0/24,192.168.150.0/24
            USBLINK u2 up usb1 10.48.2.1 10.48.2.2 24 - - remote_conflict -
            USBLINK u3 up usb2 10.48.3.1 10.48.3.2 24 - - - 10.48.3.0/24,junk,10.42.0.0/33,10.42.0.0/16
            USBLINK u4 up usb3 10.48.4.1 10.48.4.2 24 - - -
            """.trimIndent()
        )
        assertEquals(listOf("10.48.1.0/24", "192.168.150.0/24"), s.link("u1")!!.routed)
        assertNull(s.link("u2")!!.routed)
        assertEquals("remote_conflict", s.link("u2")!!.reason)
        assertEquals(listOf("10.48.3.0/24", "10.42.0.0/16"), s.link("u3")!!.routed)
        // An older engine: unknown.
        assertNull(s.link("u4")!!.routed)
    }

    @Test fun windowsLineEndings() {
        val s = UsbStatus.parse(sample.replace("\n", "\r\n"))
        assertTrue(s.running)
        assertEquals("ttyACM0", s.devices.first().tty)
        assertEquals(null, s.link("u1")!!.reason)
    }
}
