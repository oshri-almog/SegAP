package com.oshri.multihotspot.mgmt

import kotlin.math.roundToLong

/**
 * Waits between connection attempts (PROTOCOL.md): 2 s, doubling, at most 5 min, each ±20 % at random (so phones
 * that lost the server together don't all come back at once). A connection that stayed up 60 s starts over at 2 s.
 * [random]: uniform in [0, 1), replaced in tests.
 */
class Backoff(private val random: () -> Double = { Math.random() }) {
    private var attempt = 0

    /** The wait before the next attempt; each call counts as one more failed attempt. */
    fun next(): Long = delayFor(attempt, random()).also { if (attempt < MAX_EXPONENT) attempt++ }

    /** A connection ended after [upMs] (0 = it never opened): one that lasted [RESET_AFTER_MS] resets the wait. */
    fun onClosed(upMs: Long) {
        if (upMs >= RESET_AFTER_MS) reset()
    }

    fun reset() {
        attempt = 0
    }

    companion object {
        const val BASE_MS = 2_000L
        const val MAX_MS = 300_000L
        const val JITTER = 0.2
        const val RESET_AFTER_MS = 60_000L
        private const val MAX_EXPONENT = 20

        /** The wait after [attempt] failures (0 = the first), with [r] in [0, 1) choosing the jitter. Never above 5 min. */
        fun delayFor(attempt: Int, r: Double): Long {
            val base = minOf(BASE_MS shl attempt.coerceIn(0, MAX_EXPONENT), MAX_MS)
            val factor = 1.0 - JITTER + 2 * JITTER * r.coerceIn(0.0, 1.0)
            return minOf((base * factor).roundToLong(), MAX_MS)
        }
    }
}
