package com.oshri.multihotspot

import com.oshri.multihotspot.netmap.LinkProber
import com.oshri.multihotspot.netmap.LinkStatus
import com.oshri.multihotspot.netmap.PingResult
import com.oshri.multihotspot.netmap.Reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The phone's pings of its neighbours: reading ping's output, and the prober's rounds. */
class LinkProbeTest {

    private val iputils = """
        PING 192.168.44.120 (192.168.44.120) 56(84) bytes of data.
        64 bytes from 192.168.44.120: icmp_seq=1 ttl=64 time=3.21 ms
        64 bytes from 192.168.44.120: icmp_seq=2 ttl=64 time=4.05 ms
        64 bytes from 192.168.44.120: icmp_seq=3 ttl=64 time=2.80 ms

        --- 192.168.44.120 ping statistics ---
        3 packets transmitted, 3 received, 0% packet loss, time 404ms
        rtt min/avg/max/mdev = 2.801/3.353/4.052/0.522 ms
    """.trimIndent()

    private val busybox = """
        PING 10.48.2.2 (10.48.2.2): 56 data bytes
        64 bytes from 10.48.2.2: seq=0 ttl=255 time=1.234 ms
        64 bytes from 10.48.2.2: seq=1 ttl=255 time=0.987 ms
        64 bytes from 10.48.2.2: seq=2 ttl=255 time=1.101 ms

        --- 10.48.2.2 ping statistics ---
        3 packets transmitted, 3 packets received, 0% packet loss
        round-trip min/avg/max = 0.987/1.107/1.234 ms
    """.trimIndent()

    @Test fun iputils() {
        val r = PingResult.parse("192.168.44.120", iputils, 1000)
        assertEquals(3, r.sent)
        assertEquals(3, r.received)
        assertEquals(0, r.lossPct)
        assertEquals(3.353f, r.avgMs!!, 0.0001f)
        assertEquals(2.801f, r.minMs!!, 0.0001f)
        assertEquals(4.052f, r.maxMs!!, 0.0001f)
        assertEquals(1000L, r.atMs)
        assertEquals(Reply.OK, LinkStatus.replyOf(r.avgMs, r.lossPct))
    }

    @Test fun busyboxAndToybox() {
        val r = PingResult.parse("10.48.2.2", busybox, 0)
        assertEquals(3, r.sent)
        assertEquals(3, r.received)
        assertEquals(1.107f, r.avgMs!!, 0.0001f)
        // toybox: "received" without "packets", round-trip with no mdev.
        val t = PingResult.parse("10.48.2.2", "3 packets transmitted, 2 received, 33% packet loss\nround-trip min/avg/max = 1/2/3 ms", 0)
        assertEquals(2, t.received)
        assertEquals(33, t.lossPct)
        assertEquals(2f, t.avgMs)
    }

    @Test fun noReply() {
        val out = """
            PING 192.168.44.150 (192.168.44.150) 56(84) bytes of data.
            From 192.168.44.1 icmp_seq=1 Destination Host Unreachable

            --- 192.168.44.150 ping statistics ---
            3 packets transmitted, 0 received, +3 errors, 100% packet loss, time 2030ms
        """.trimIndent()
        val r = PingResult.parse("192.168.44.150", out, 0)
        assertEquals(3, r.sent)
        assertEquals(0, r.received)
        assertEquals(100, r.lossPct)
        assertNull(r.avgMs)
        assertEquals(Reply.NO_REPLY, LinkStatus.replyOf(r.avgMs, r.lossPct))
    }

    @Test fun garbageIsUnknown() {
        for (out in listOf("", "ping: socket: Permission denied", "ping: unknown host x", "time=abc ms")) {
            val r = PingResult.parse("10.0.0.1", out, 0)
            assertEquals(out, 0, r.sent)
            assertEquals(out, 0, r.received)
            assertNull(out, r.lossPct)
            assertNull(out, r.avgMs)
            assertEquals(out, Reply.UNKNOWN, LinkStatus.replyOf(r.avgMs, r.lossPct))
        }
    }

    @Test fun stoppedBeforeItsSummary() {
        // Killed after 3 s: the replies it printed still count, the loss is unknown.
        val r = PingResult.parse("10.0.0.1", iputils.lines().take(3).joinToString("\n"), 0)
        assertEquals(0, r.sent)
        assertEquals(2, r.received)
        assertNull(r.lossPct)
        assertEquals(3.63f, r.avgMs!!, 0.0001f)
        assertEquals(Reply.OK, LinkStatus.replyOf(r.avgMs, r.lossPct))
    }

    @Test fun replies() {
        assertEquals(Reply.OK, LinkStatus.replyOf(0f, 0))
        assertEquals(Reply.OK, LinkStatus.replyOf(40f, 20))
        assertEquals(Reply.OK, LinkStatus.replyOf(4f, null))
        assertEquals(Reply.NO_REPLY, LinkStatus.replyOf(null, 100))
        assertEquals(Reply.UNKNOWN, LinkStatus.replyOf(null, 20))
        assertEquals(Reply.UNKNOWN, LinkStatus.replyOf(null, null))
    }

    @Test fun roundsForgetWhatIsNoLongerTargeted() = runBlocking {
        val asked = mutableListOf<String>()
        val ping: suspend (String) -> PingResult = { ip -> synchronized(asked) { asked += ip }; PingResult(ip, 3, 3, 1f, 1f, 1f, 0) }
        LinkProber.round(setOf("10.0.0.1", "10.0.0.2"), ping)
        assertEquals(setOf("10.0.0.1", "10.0.0.2"), LinkProber.results.value.keys)
        LinkProber.round(setOf("10.0.0.2"), ping)
        assertEquals(setOf("10.0.0.2"), LinkProber.results.value.keys)
        assertEquals(3, asked.size)
        LinkProber.round(emptySet(), ping)
        assertEquals(emptySet<String>(), LinkProber.results.value.keys)
    }
}
