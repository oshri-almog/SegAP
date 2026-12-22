package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.SeqCounter
import com.oshri.multihotspot.mgmt.TelBuffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** Telemetry kept while offline: newest per 5-minute window, 24 h, bounded, on disk. And the report numbers. */
class MgmtTelBufferTest {

    private val dir: File = Files.createTempDirectory("mgmt-tel").toFile()
    private var now = 1_765_300_000_000L
    private val w = TelBuffer.WINDOW_MS

    @After fun cleanUp() {
        dir.deleteRecursively()
    }

    private fun buffer(maxBytes: Long = TelBuffer.DEFAULT_MAX_BYTES) = TelBuffer(File(dir, "tel"), maxBytes) { now }

    private fun tel(seq: Long, time: Long) = """{"t":"tel","seq":$seq,"time":$time}"""

    @Test fun newestPerFiveMinuteWindowOldestFirst() {
        val b = buffer()
        val start = (now / w) * w
        b.add(tel(1, start + 10_000), start + 10_000, 1)
        b.add(tel(2, start + 70_000), start + 70_000, 2) // same window: replaces seq 1
        b.add(tel(3, start + w + 5_000), start + w + 5_000, 3)
        b.add(tel(4, start + 2 * w), start + 2 * w, 4)
        now = start + 2 * w + 1_000
        val items = b.items()
        assertEquals(listOf(2L, 3L, 4L), items.map { it.seq })
        assertEquals(tel(2, start + 70_000), items[0].text)
    }

    @Test fun keepsAtMost24Hours() {
        val b = buffer()
        val t0 = now
        b.add(tel(1, t0), t0, 1)
        b.add(tel(2, t0 + w), t0 + w, 2)
        // A day and a bit later the first window is gone; the second is still inside the 24 h.
        now = t0 + TelBuffer.KEEP_MS + w / 2
        assertEquals(listOf(2L), b.items().map { it.seq })
        now = t0 + TelBuffer.KEEP_MS + 3 * w
        assertEquals(emptyList<Long>(), b.items().map { it.seq })
    }

    @Test fun boundedInCountAndBytes() {
        val b = buffer()
        // More windows than a day has (all within the last 24 h is impossible, so time runs on with them).
        val n = TelBuffer.MAX_ITEMS + 20
        for (i in 0 until n) {
            now += w
            b.add(tel(i.toLong(), now), now, i.toLong())
        }
        val items = b.items()
        assertEquals(TelBuffer.MAX_ITEMS, items.size)
        assertEquals((n - 1).toLong(), items.last().seq)

        val small = TelBuffer(File(dir, "small"), maxBytes = 1_000) { now }
        val big = "x".repeat(300)
        for (i in 1..10) {
            now += w
            small.add("""{"t":"tel","seq":$i,"pad":"$big"}""", now, i.toLong())
        }
        val kept = small.items()
        assertTrue(kept.sumOf { it.text.length } <= 1_000)
        assertEquals(10L, kept.last().seq)
        assertTrue(kept.size in 1..3)
    }

    @Test fun survivesARestartAndForgetsWhatWasSent() {
        val a = buffer()
        a.add(tel(1, now), now, 1)
        a.add(tel(2, now + w), now + w, 2)
        a.add(tel(3, now + 2 * w), now + 2 * w, 3)
        now += 2 * w
        // A new instance (the app restarted) finds them.
        val b = buffer()
        val items = b.items()
        assertEquals(listOf(1L, 2L, 3L), items.map { it.seq })
        b.remove(items.take(2).map { it.name })
        assertEquals(listOf(3L), buffer().items().map { it.seq })
        b.clear()
        assertEquals(0, buffer().count())
    }

    @Test fun ignoresStrayAndEmptyFiles() {
        val b = buffer()
        b.add(tel(1, now), now, 1)
        File(dir, "tel/notes.txt").writeText("hello")
        File(dir, "tel/${now / w + 1}_9.json").writeText("")
        val items = b.items()
        assertEquals(listOf(1L), items.map { it.seq })
        assertEquals(listOf("${now / w}_1.json"), File(dir, "tel").list()!!.toList())
    }

    @Test fun reportNumbersGoUpAndSurviveRestarts() {
        val f = File(dir, "seq")
        val s = SeqCounter(f)
        assertEquals(1L, s.next())
        assertEquals(2L, s.next())
        assertEquals(3L, SeqCounter(f).next())
        f.writeText("garbage")
        assertEquals(1L, SeqCounter(f).next())
    }
}
