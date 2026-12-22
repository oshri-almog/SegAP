package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.ui.mgmtStateLine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The management agent's one-line state, as the Hotspot tab and the Management screen show it. */
class MgmtStateLineTest {

    @Test fun theWaitCountsDownWithTheTimeGiven() {
        val st = MgmtAgent.State(MgmtAgent.Phase.WAITING, "Can't reach h.example", retryAt = 300_000)
        assertEquals("not connected: Can't reach h.example. Trying again in 4 min 50 s.", mgmtStateLine(st, 10_000))
        assertEquals("not connected: Can't reach h.example. Trying again in 5 s.", mgmtStateLine(st, 295_000))
        assertEquals("not connected: Can't reach h.example. Trying again...", mgmtStateLine(st, 300_000))
    }

    @Test fun noAttemptPlannedSaysWhatToDo() {
        // Enrolled while SegAP was off screen: it connects once SegAP is opened (no countdown, no "trying again").
        val line = mgmtStateLine(MgmtAgent.State(MgmtAgent.Phase.WAITING, MgmtAgent.OPEN_TO_CONNECT), 5_000)
        assertTrue(line.contains("it connects when SegAP is opened"))
        assertFalse(line.contains("Trying again"))
        // Enrolled, not connected yet: never "not enrolled".
        assertEquals("connecting...", mgmtStateLine(MgmtAgent.State(MgmtAgent.Phase.CONNECTING), 0))
        assertEquals("not enrolled", mgmtStateLine(MgmtAgent.State(MgmtAgent.Phase.OFF), 0))
    }
}
