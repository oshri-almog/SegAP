package com.oshri.multihotspot.mgmt

import java.io.File

/**
 * Telemetry reports made while the server can't be reached, kept until the next connection (sent as `tel.batch`).
 * PROTOCOL.md: at most 24 h, one report per 5-minute window (the newest). One file per window in [dir]
 * ("<window>_<seq>.json"), so a newer report of the same window replaces one small file and survives a restart of
 * the app or the phone. Bounded: at most [MAX_ITEMS] reports and [maxBytes] in all, the oldest go first.
 */
class TelBuffer(
    private val dir: File,
    private val maxBytes: Long = DEFAULT_MAX_BYTES,
    private val now: () -> Long = { System.currentTimeMillis() },
) {
    /** One buffered report: [text] is the `tel` JSON as it will be sent. */
    data class Item(val name: String, val window: Long, val seq: Long, val text: String)

    /** Keeps report [text] (a `tel` made at [time], number [seq]), replacing an older one of the same window. */
    @Synchronized
    fun add(text: String, time: Long, seq: Long) {
        dir.mkdirs()
        val window = Math.floorDiv(time, WINDOW_MS)
        files().filter { it.window == window }.forEach { File(dir, it.name).delete() }
        val name = "${window}_$seq.json"
        val tmp = File(dir, "$name.tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(File(dir, name))) tmp.delete()
        prune()
    }

    /** Every report kept, oldest first (expired ones are dropped first). */
    @Synchronized
    fun items(): List<Item> {
        prune()
        return files().mapNotNull { f ->
            val text = runCatching { File(dir, f.name).readText() }.getOrNull()
            if (text.isNullOrBlank()) {
                File(dir, f.name).delete()
                null
            } else {
                Item(f.name, f.window, f.seq, text)
            }
        }
    }

    /** Reports the server has (sent and written out): [names] of [items]. */
    @Synchronized
    fun remove(names: Collection<String>) {
        names.forEach { File(dir, it).delete() }
    }

    @Synchronized
    fun clear() {
        dir.listFiles()?.forEach { it.delete() }
    }

    @Synchronized
    fun count(): Int = files().size

    private data class Entry(val name: String, val window: Long, val seq: Long, val bytes: Long)

    /** The report files, oldest first; stray files (half written, foreign) are deleted. */
    private fun files(): List<Entry> {
        val all = dir.listFiles() ?: return emptyList()
        val out = mutableListOf<Entry>()
        for (f in all) {
            val m = NAME.matchEntire(f.name)
            if (m == null) {
                f.delete()
                continue
            }
            out += Entry(f.name, m.groupValues[1].toLong(), m.groupValues[2].toLong(), f.length())
        }
        return out.sortedWith(compareBy({ it.window }, { it.seq }))
    }

    /**
     * Drops windows that began more than 24 h ago, then the oldest while there are too many or too many bytes.
     */
    private fun prune() {
        val oldest = Math.floorDiv(now() - KEEP_MS + WINDOW_MS - 1, WINDOW_MS)
        var kept = files().filter { e ->
            (e.window >= oldest).also { if (!it) File(dir, e.name).delete() }
        }
        var bytes = kept.sumOf { it.bytes }
        while (kept.isNotEmpty() && (kept.size > MAX_ITEMS || bytes > maxBytes)) {
            val e = kept.first()
            File(dir, e.name).delete()
            bytes -= e.bytes
            kept = kept.drop(1)
        }
    }

    companion object {
        const val WINDOW_MS = 5 * 60_000L
        const val KEEP_MS = 24 * 60 * 60_000L
        /** 24 h of 5-minute windows. */
        const val MAX_ITEMS = (KEEP_MS / WINDOW_MS).toInt()
        /** Each report carries the boards' raw answers; a large HaLow network makes them tens of KB. */
        const val DEFAULT_MAX_BYTES = 8L * 1024 * 1024
        private val NAME = Regex("""^(-?\d+)_(\d+)\.json$""")
    }
}
