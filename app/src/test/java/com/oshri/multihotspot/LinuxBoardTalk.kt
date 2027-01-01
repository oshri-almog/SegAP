package com.oshri.multihotspot

import com.oshri.multihotspot.rc32.ConsoleReply
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import java.io.File

/**
 * The console conversations of a board that runs SegAP on Linux which the routers are tested with too (the README beside
 * them says what is in each file): "> " is what the host types, "< " what the board answers.
 */
class LinuxBoardTalk(name: String, answers: List<Pair<String, List<String>>> = read(name)) {
    private val left = answers.toMutableList()

    /** What the app typed. */
    val typed = mutableListOf<String>()

    /**
     * The board: the app's next line must be the conversation's next one. The app may leave out a question whose answer
     * it doesn't need, never a "config set".
     */
    suspend fun console(line: String): ConsoleReply {
        typed += line
        while (left.isNotEmpty() && !same(left.first().first, line)) {
            if (left.first().first.startsWith("config set ")) fail("the app typed: $line\ninstead of: ${left.first().first}")
            left.removeAt(0)
        }
        assertTrue("the conversation has no: $line", left.isNotEmpty())
        val lines = left.removeAt(0).second
        return ConsoleReply.parse("CONSOLE_BEGIN\n" + lines.joinToString("") { it + "\r\n" } + "CONSOLE_END")
    }

    /** Every change of the conversation was made. */
    fun assertDone() = assertEquals(emptyList<String>(), left.map { it.first }.filter { it.startsWith("config set ") })

    companion object {
        private val dir = File("../openwrt/segapd/internal/usb/testdata/linux-board")

        /** The conversation's questions with their answers' lines. */
        fun read(name: String): List<Pair<String, List<String>>> {
            val out = mutableListOf<Pair<String, MutableList<String>>>()
            File(dir, "$name.txt").readLines().forEach { l ->
                when {
                    l.startsWith("> ") -> out += l.removePrefix("> ") to mutableListOf()
                    l.startsWith("<") -> out.last().second += l.removePrefix("<").removePrefix(" ")
                }
            }
            assertTrue("$name is empty", out.isNotEmpty())
            return out
        }

        /** The same line; the order of JSON's keys means nothing. */
        private fun same(a: String, b: String): Boolean {
            if (a == b) return true
            val p = "config set "
            if (!a.startsWith(p) || !b.startsWith(p)) return false
            return runCatching { JSONObject(a.removePrefix(p)).similar(JSONObject(b.removePrefix(p))) }.getOrDefault(false)
        }
    }
}
