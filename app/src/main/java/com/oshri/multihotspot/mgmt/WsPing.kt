package com.oshri.multihotspot.mgmt

import okhttp3.WebSocket
import okhttp3.internal.concurrent.TaskQueue
import okhttp3.internal.ws.RealWebSocket
import java.lang.reflect.Field
import java.lang.reflect.Method
import java.util.WeakHashMap

/**
 * The WebSocket's pings, which OkHttp's public API hides. The agent pings the server itself ([MgmtAgent]'s keepalive,
 * the one pinger of the connection: OkHttp's own interval pings are off) every 45 s, and every downMs / 3 while it holds
 * pre-signed confirms: the server pings only every 30 s and an arm's downMs is 15 s, and any frame from the server
 * counts (PROTOCOL.md "Pre-signed confirms"), so a healthy connection is never mistaken for a silent one. The pings and
 * pongs received come from OkHttp's counters.
 *
 * OkHttp 4 has no public ping: [ping] runs RealWebSocket's own ping on the socket's writer queue (the queue OkHttp's
 * interval pings use, so frames never interleave), found by reflection (kept in release builds by proguard-rules.pro).
 * One ping at a time: OkHttp fails the socket when a ping is written while the previous one still waits for its pong.
 * Where that reflection isn't there (another OkHttp), [canPing] is false: the client keeps OkHttp's interval pings
 * instead, and the agent waits longer before it delivers confirms (see MgmtAgent).
 */
object WsPing {
    private val queueField: Field? by lazy {
        runCatching { RealWebSocket::class.java.getDeclaredField("taskQueue").apply { isAccessible = true } }.getOrNull()
    }
    private val pingMethod: Method? by lazy {
        runCatching { RealWebSocket::class.java.getDeclaredMethod("writePingFrame\$okhttp").apply { isAccessible = true } }.getOrNull()
    }

    /** Pings scheduled per socket (counted when scheduled: OkHttp counts them only once its writer ran). */
    private val scheduled = WeakHashMap<RealWebSocket, Int>()

    /** Whether [ping] works with this OkHttp. */
    val canPing: Boolean get() = queueField != null && pingMethod != null

    /** Pings and pongs received on [ws] so far (null: not OkHttp's WebSocket). */
    fun controlFramesIn(ws: WebSocket): Int? = (ws as? RealWebSocket)?.let { it.receivedPingCount() + it.receivedPongCount() }

    /** A ping sent on [ws] still waits for its pong. */
    fun awaitingPong(ws: WebSocket): Boolean {
        val rws = ws as? RealWebSocket ?: return false
        return synchronized(scheduled) { (scheduled[rws] ?: rws.sentPingCount()) > rws.receivedPongCount() }
    }

    /** Sends a ping on [ws] now, unless one still waits for its pong ([awaitingPong]). false: it didn't. */
    fun ping(ws: WebSocket): Boolean {
        val rws = ws as? RealWebSocket ?: return false
        val q = runCatching { queueField?.get(rws) as? TaskQueue }.getOrNull() ?: return false
        val m = pingMethod ?: return false
        synchronized(scheduled) {
            val n = scheduled[rws] ?: rws.sentPingCount()
            if (n > rws.receivedPongCount()) return false
            val ok = runCatching { q.execute("SegAP ping", 0L, true) { runCatching { m.invoke(rws) } } }.isSuccess
            if (ok) scheduled[rws] = n + 1
            return ok
        }
    }

    /** The keepalive's next step ([step]). */
    sealed interface Step {
        data object Ping : Step
        /** A ping waited [timeoutMs] for its pong: the connection is dead. */
        data object Dead : Step
        data class Wait(val ms: Long) : Step
    }

    /**
     * What the keepalive does at [nowMs]: the last ping went at [pingedAtMs]; [awaiting]: it still waits for its pong.
     * Pings every [everyMs]; a pong later than [timeoutMs] means the connection is dead.
     */
    fun step(nowMs: Long, pingedAtMs: Long, awaiting: Boolean, everyMs: Long, timeoutMs: Long): Step = when {
        awaiting && nowMs - pingedAtMs >= timeoutMs -> Step.Dead
        awaiting -> Step.Wait(pingedAtMs + timeoutMs - nowMs)
        nowMs - pingedAtMs >= everyMs -> Step.Ping
        else -> Step.Wait(pingedAtMs + everyMs - nowMs)
    }
}
