package com.oshri.multihotspot.netmap

import com.oshri.multihotspot.model.Ipv4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/** One ping of [ip] (a few echoes): what came back. */
data class PingResult(
    val ip: String,
    /** Echoes sent; 0 = unknown (ping didn't run, or was stopped before its summary). */
    val sent: Int,
    val received: Int,
    val avgMs: Float?,
    val minMs: Float?,
    val maxMs: Float?,
    /** When it was measured, epoch ms. */
    val atMs: Long,
) {
    /** 0..100, null when unknown. */
    val lossPct: Int?
        get() = if (sent > 0) ((sent - received).coerceIn(0, sent) * 100f / sent).roundToInt() else null

    companion object {
        private val SUMMARY = Regex("""(\d+) packets transmitted, (\d+) (?:packets )?received""")
        private val STATS = Regex("""min/avg/max(?:/[a-z]+)? = ([\d.]+)/([\d.]+)/([\d.]+)""")
        private val TIME = Regex("""\btime[=<]([\d.]+) ?ms""")

        /**
         * Reads ping's output: iputils ("3 packets transmitted, 3 received", "rtt min/avg/max/mdev = a/b/c/d ms"),
         * busybox and toybox ("3 packets received", "round-trip min/avg/max = a/b/c ms"). Without a summary (ping
         * stopped early) the replies it printed still count, with [sent] unknown; anything else reads as unknown.
         */
        fun parse(ip: String, out: String, atMs: Long): PingResult {
            val times = TIME.findAll(out).mapNotNull { it.groupValues[1].toFloatOrNull() }.toList()
            val sum = SUMMARY.find(out)
            val sent = sum?.groupValues?.get(1)?.toIntOrNull() ?: 0
            val received = sum?.groupValues?.get(2)?.toIntOrNull() ?: times.size
            val stats = STATS.find(out)?.groupValues?.drop(1)?.map { it.toFloatOrNull() }
            return if (received > 0 && stats != null && stats.all { it != null }) {
                PingResult(ip, sent, received, stats[1], stats[0], stats[2], atMs)
            } else if (received > 0 && times.isNotEmpty()) {
                PingResult(ip, sent, received, times.average().toFloat(), times.min(), times.max(), atMs)
            } else {
                PingResult(ip, sent, if (sent > 0) 0 else received, null, null, null, atMs)
            }
        }
    }
}

/**
 * Pings the phone's own neighbours (its hotspot's devices, each USB link's RC32) while the network map is on screen:
 * every 5 s, each target with 3 echoes, at most 8 at once. From the app's own process with the system's ping (apps
 * may send ICMP echo), so it works with either engine and never waits on the root shell.
 */
object LinkProber {
    const val EVERY_MS = 5_000L
    private const val KILL_AFTER_MS = 3_000L
    private const val PARALLEL = 8
    private const val PING = "/system/bin/ping"

    private val _results = MutableStateFlow<Map<String, PingResult>>(emptyMap())
    /** The last ping of each target, by IP; only the targets of the last round. */
    val results: StateFlow<Map<String, PingResult>> = _results.asStateFlow()

    /** Pings [targets] (asked again each round) every [EVERY_MS] until cancelled. */
    suspend fun run(targets: () -> Collection<String>) {
        while (true) {
            val start = System.nanoTime()
            round(targets().filter { Ipv4.parse(it) != null }.toSet(), ::ping)
            val took = (System.nanoTime() - start) / 1_000_000
            delay((EVERY_MS - took).coerceAtLeast(1_000))
        }
    }

    /** One round: [ping] every IP in [ips] (at most [PARALLEL] at once); forgets the IPs not in it. */
    internal suspend fun round(ips: Set<String>, ping: suspend (String) -> PingResult) {
        _results.update { m -> m.filterKeys { it in ips } }
        if (ips.isEmpty()) return
        val gate = Semaphore(PARALLEL)
        val got = coroutineScope { ips.map { ip -> async(Dispatchers.IO) { gate.withPermit { ping(ip) } } }.awaitAll() }
        // All at once: the map is rebuilt with every change.
        _results.update { m -> (m + got.associateBy { it.ip }).filterKeys { it in ips } }
    }

    /** "ping -n -c 3 -i 0.2 -W 1 <ip>", stopped after 3 s. */
    private suspend fun ping(ip: String): PingResult = runInterruptible(Dispatchers.IO) {
        val at = System.currentTimeMillis()
        val p = runCatching {
            ProcessBuilder(PING, "-n", "-c", "3", "-i", "0.2", "-W", "1", ip).redirectErrorStream(true).start()
        }.getOrNull()
        if (p == null) {
            PingResult(ip, 0, 0, null, null, null, at)
        } else {
            try {
                if (!p.waitFor(KILL_AFTER_MS, TimeUnit.MILLISECONDS)) p.destroyForcibly()
                val out = runCatching { p.inputStream.bufferedReader().use { it.readText() } }.getOrDefault("")
                PingResult.parse(ip, out, at)
            } finally {
                p.destroyForcibly()
            }
        }
    }
}
