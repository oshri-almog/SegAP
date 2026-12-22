package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.AgentClock
import com.oshri.multihotspot.mgmt.TelBuffer
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The agent's timing while the phone sleeps: deadlines on the clock that counts sleep, woken by the alarm. */
class MgmtAgentClockTest {

    @Test fun aWaitEndsWhenTheAlarmFindsTheDeadlinePassedDuringSleep() = runBlocking {
        var now = 0L
        val go = Channel<Unit>(Channel.CONFLATED)
        val tick = Channel<Unit>(Channel.CONFLATED)
        val wait = async { AgentClock.awaitDeadline(60_000, { now }, go, tick) }
        yield()
        // The phone slept 61 s: the coroutine timer (60 s of awake time) is far from done, the alarm wakes it.
        now = 61_000
        tick.send(Unit)
        assertFalse(withTimeout(2_000) { wait.await() })
    }

    @Test fun anAlarmBeforeTheDeadlineOnlyLooksAtTheClock() = runBlocking {
        var now = 0L
        val go = Channel<Unit>(Channel.CONFLATED)
        val tick = Channel<Unit>(Channel.CONFLATED)
        val wait = async { AgentClock.awaitDeadline(60_000, { now }, go, tick) }
        yield()
        now = 30_000
        tick.send(Unit)
        yield()
        assertFalse(wait.isCompleted)
        // "Try now" (or a report asked for): at once.
        go.send(Unit)
        assertTrue(withTimeout(2_000) { wait.await() })
    }

    @Test fun aDeadlineAlreadyPastDoesNotWait() = runBlocking {
        val go = Channel<Unit>()
        val tick = Channel<Unit>()
        assertFalse(withTimeout(1_000) { AgentClock.awaitDeadline(5, { 10 }, go, tick) })
        // Awake all along: the timer ends the wait on its own.
        var t = 0L
        assertFalse(withTimeout(2_000) { AgentClock.awaitDeadline(50, { t.also { t += 60 } }, go, tick) })
    }

    @Test fun howLongThePhoneIsHeldAwakeAndWhenItIsWoken() {
        // A request: its own timeout and a margin to send the answer, within limits.
        assertEquals(20_000L, AgentClock.reqWakeMs(15_000))
        assertEquals(6_000L, AgentClock.reqWakeMs(0))
        assertEquals(125_000L, AgentClock.reqWakeMs(3_600_000))
        // Connected: woken for every report; offline only once per kept report (one per 5 minutes).
        assertEquals(60_000L, AgentClock.telAlarmMs(60, connected = true))
        assertEquals(TelBuffer.WINDOW_MS, AgentClock.telAlarmMs(60, connected = false))
        assertEquals(600_000L, AgentClock.telAlarmMs(600, connected = false))
    }
}
