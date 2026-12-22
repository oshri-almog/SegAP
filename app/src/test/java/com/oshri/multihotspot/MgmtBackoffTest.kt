package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.Backoff
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Waits between connection attempts: 2 s doubling to 5 min, ±20 %, reset after a connection that lasted 60 s. */
class MgmtBackoffTest {

    @Test fun doublesFrom2sUpTo5Min() {
        val b = Backoff { 0.5 } // the middle of the jitter range: no jitter
        val waits = List(12) { b.next() }
        assertEquals(
            listOf(2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 64_000L, 128_000L, 256_000L, 300_000L, 300_000L, 300_000L, 300_000L),
            waits,
        )
    }

    @Test fun jitterIsPlusMinus20PercentAndNeverAbove5Min() {
        assertEquals(1_600L, Backoff.delayFor(0, 0.0))
        assertEquals(2_400L, Backoff.delayFor(0, 1.0))
        assertEquals(3_200L, Backoff.delayFor(1, 0.0))
        assertEquals(240_000L, Backoff.delayFor(20, 0.0))
        assertEquals(300_000L, Backoff.delayFor(20, 0.99))
        // Many failures: no overflow.
        assertEquals(300_000L, Backoff.delayFor(1_000, 0.5))
        for (attempt in 0..30) for (r in listOf(0.0, 0.25, 0.5, 0.75, 0.999)) {
            val d = Backoff.delayFor(attempt, r)
            val base = minOf(2_000L shl minOf(attempt, 20), 300_000L)
            assertTrue("attempt $attempt r $r: $d", d >= (base * 0.8).toLong() && d <= minOf((base * 1.2).toLong(), 300_000L))
        }
    }

    @Test fun aConnectionThatLasted60sStartsOver() {
        val b = Backoff { 0.5 }
        repeat(5) { b.next() }
        b.onClosed(59_999)
        assertEquals(64_000L, b.next())
        b.onClosed(60_000)
        assertEquals(2_000L, b.next())
        assertEquals(4_000L, b.next())
        // Never connected (0 ms up): keeps growing.
        b.onClosed(0)
        assertEquals(8_000L, b.next())
    }
}
