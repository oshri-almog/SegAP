package com.oshri.multihotspot.mgmt

import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull

/** A wake lock (or a stand-in for one) that is held until [release]; releasing it again does nothing. */
fun interface Hold {
    fun release()
}

/**
 * The agent's timing while the phone sleeps. No Android here, so it is unit-tested as is ([AgentWake] does the
 * Android part).
 *
 * With the screen off the CPU suspends a few seconds after the last wake lock goes, and coroutine timers (like
 * OkHttp's pings) run on a clock that stops meanwhile: a 60 s wait could last hours. So the agent keeps the phone
 * awake only while it works (a report, a request from frame to answer, a connection until the welcome, watch mode),
 * measures its waits on the elapsed-realtime clock (which counts deep sleep), and has an alarm wake the phone to
 * look at that clock again.
 */
object AgentClock {
    /** A report: the status refresh (root calls up to 15 s), the boards' answers (up to 3 s), the send. */
    const val TEL_WAKE_MS = 30_000L

    /** A connection until the server's welcome: connect (20 s), then the welcome (30 s). */
    const val CONNECT_WAKE_MS = 60_000L

    /** Sending what was kept while offline (it waits up to 60 s for the socket to write it out). */
    const val FLUSH_WAKE_MS = 70_000L

    /** A frame that just arrived, until its handling takes its own hold. */
    const val FRAME_WAKE_MS = 10_000L

    /** An alarm's broadcast, until the loop it woke takes its own hold. */
    const val ALARM_WAKE_MS = 5_000L

    /** Past watch mode's end: its hold ends by itself even if the agent misses the end. */
    const val WATCH_MARGIN_MS = 10_000L

    /** A request's own timeout is capped here for the hold (node.http allows 60 s; the server never waits longer). */
    private const val MAX_REQ_MS = 120_000L

    /** Time to send the answer after the request's own budget ran out. */
    private const val SEND_MARGIN_MS = 5_000L

    /** How long a request may keep the phone awake: from its frame until its `res` is sent. */
    fun reqWakeMs(timeoutMs: Long): Long = timeoutMs.coerceIn(1_000L, MAX_REQ_MS) + SEND_MARGIN_MS

    /**
     * When the alarm should wake a sleeping phone for its next report, [intervalS] after this one (watch mode needs
     * no alarm of its own: it holds the phone awake). Not connected, reports are only kept one per
     * [TelBuffer.WINDOW_MS], so the phone isn't woken more often than that.
     */
    fun telAlarmMs(intervalS: Int, connected: Boolean): Long {
        val every = intervalS.coerceAtLeast(1) * 1000L
        return if (connected) every else maxOf(every, TelBuffer.WINDOW_MS)
    }

    /**
     * Waits until [deadline] on [now] (elapsed realtime, counting deep sleep): false then. True as soon as [go]
     * delivers (do it now: the user or the server asked). Each [tick] (the alarm) only makes it look at the clock
     * again: after a deep sleep the coroutine timer is far behind, but the deadline may well have passed.
     */
    suspend fun awaitDeadline(deadline: Long, now: () -> Long, go: ReceiveChannel<Unit>, tick: ReceiveChannel<Unit>): Boolean {
        while (true) {
            val left = deadline - now()
            if (left <= 0) return false
            val asked = withTimeoutOrNull(left) {
                select {
                    go.onReceive { true }
                    tick.onReceive { false }
                }
            }
            if (asked == true) return true
        }
    }
}
