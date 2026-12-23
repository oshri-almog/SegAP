package com.oshri.multihotspot.mgmt

import okhttp3.WebSocket
import okhttp3.internal.concurrent.TaskQueue
import okhttp3.internal.ws.RealWebSocket
import java.lang.reflect.Field
import java.lang.reflect.Method

/**
 * The WebSocket's control frames, which OkHttp's public API hides: the pings and pongs it has received (any frame from
 * the server counts for the pre-signed confirms, PROTOCOL.md "Pre-signed confirms"), and a ping sent now. The server
 * pings only every 30 s and an arm's downMs is 15 s, so while the app holds confirms it pings the server itself (every
 * downMs / 3) and counts the pongs: a healthy connection is never mistaken for a silent one.
 *
 * OkHttp 4 has no public ping: [ping] runs RealWebSocket's own ping on the socket's writer queue (the one OkHttp's
 * interval pings use, so frames never interleave), found by reflection (kept in release builds by proguard-rules.pro).
 * Where that isn't there (another OkHttp), [canPing] is false and the agent waits longer before it delivers (see
 * MgmtAgent's fallback), rather than mistaking the 30 s between the server's pings for silence.
 */
object WsPing {
    private val queueField: Field? by lazy {
        runCatching { RealWebSocket::class.java.getDeclaredField("taskQueue").apply { isAccessible = true } }.getOrNull()
    }
    private val pingMethod: Method? by lazy {
        runCatching { RealWebSocket::class.java.getDeclaredMethod("writePingFrame\$okhttp").apply { isAccessible = true } }.getOrNull()
    }

    /** Whether [ping] works with this OkHttp. */
    val canPing: Boolean get() = queueField != null && pingMethod != null

    /** Pings and pongs received on [ws] so far (null: not OkHttp's WebSocket). */
    fun controlFramesIn(ws: WebSocket): Int? = (ws as? RealWebSocket)?.let { it.receivedPingCount() + it.receivedPongCount() }

    /**
     * Sends a ping on [ws] now, unless one is still waiting for its pong (OkHttp fails the socket at a second one).
     * false: it couldn't.
     */
    fun ping(ws: WebSocket): Boolean {
        val rws = ws as? RealWebSocket ?: return false
        if (rws.sentPingCount() > rws.receivedPongCount()) return false
        val q = runCatching { queueField?.get(rws) as? TaskQueue }.getOrNull() ?: return false
        val m = pingMethod ?: return false
        return runCatching {
            q.execute("SegAP ping", 0L, true) {
                runCatching { m.invoke(rws) }
            }
        }.isSuccess
    }
}
