package com.oshri.multihotspot

import com.oshri.multihotspot.rc32.ConsoleReply
import com.oshri.multihotspot.rc32.Rc32Status
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The RC32's serial console answers, as "mh_engine.sh usb console" prints them: firmware log lines in between. */
class ConsoleReplyTest {

    private val status = """{"sys":{"fw":"1.6.0","hostname":"roof","uptime":12,"mac":"2A:84:85:9D:DD:C4","default_pass":true,""" +
        """"caps":{"halow_modes":["off","ap"],"usb_modes":["off","lan","wan"]}},"usb":{"mode":"lan","link":true}}"""

    @Test fun configSetWithLogLinesAround() {
        val r = ConsoleReply.parse(
            """
            CONSOLE_BEGIN
            [  812.120] wan: eth link down
            [  812.300] config: saved to NVS
            OK saved, rebooting
            [  812.310] net: restart (config)
            CONSOLE_END
            """.trimIndent()
        )
        assertTrue(r.ok)
        assertEquals("OK saved, rebooting", r.result)
        assertNull(r.error)
        assertNull(r.failure)
    }

    @Test fun errorAnswer() {
        val r = ConsoleReply.parse("CONSOLE_BEGIN\r\n[ 1.0] usb: link up\r\nERR usb.mode: unknown value (off, lan or wan)\r\nCONSOLE_END\r\n")
        assertFalse(r.ok)
        assertEquals("usb.mode: unknown value (off, lan or wan)", r.error)
    }

    @Test fun jsonAnswerAmongLogLinesAndTheLastOneWins() {
        val r = ConsoleReply.parse(
            "CONSOLE_BEGIN\n[ 5.1] halow: assoc\n{\"old\":true}\n$status\n[ 5.2] clients: report sent\nCONSOLE_END"
        )
        assertNotNull(r.json)
        val s = Rc32Status.parse(r.json!!)!!
        assertEquals("roof", s.hostname)
        assertEquals("lan", s.usbMode)
        assertTrue(s.supportsUplinkMode)
        assertNull(r.result)
        assertFalse(r.ok)
    }

    @Test fun jsonWithALogFragmentGluedInFront() {
        val r = ConsoleReply.parse("CONSOLE_BEGIN\n[ 7.0] wan: dhcp$status\nCONSOLE_END")
        assertEquals("roof", Rc32Status.parse(r.json!!)!!.hostname)
    }

    @Test fun brokenJsonAndLogLinesThatLookLikeAnswersAreIgnored() {
        val r = ConsoleReply.parse("CONSOLE_BEGIN\n{\"sys\":{\"fw\":\"1.6\n[ 1.0] OKAY not an answer\nCONSOLE_END")
        assertNull(r.json)
        assertNull(r.result)
    }

    @Test fun nothingOutsideTheMarkersCounts() {
        val r = ConsoleReply.parse("OK started\nCONSOLE_BEGIN\n[ 1.0] log only\nCONSOLE_END\nOK trailing")
        assertNull(r.result)
        assertNull(r.failure)
    }

    @Test fun noConsoleOrNoMarkers() {
        val none = ConsoleReply.parse("ERROR: no console for 2A84859DDDC4")
        assertEquals("SegAP can't find the RC32's USB console - is it plugged in?", none.failure)
        assertEquals("usage: usb console <serial> <line>", ConsoleReply.parse("ERROR: usage: usb console <serial> <line>").failure)
        assertFalse(none.ok)
        assertEquals("No answer from the RC32's USB console", ConsoleReply.parse("").failure)
    }

    @Test fun missingEndMarkerStillReadsTheAnswer() {
        assertTrue(ConsoleReply.parse("CONSOLE_BEGIN\nOK saved, applied").ok)
    }
}
