package com.oshri.multihotspot.rc32

import org.json.JSONObject

/**
 * What an RC32 answered on its USB serial console ("mh_engine.sh usb console <serial> <line>"). The console also
 * prints the firmware's log lines, interleaved with the answer, so the answer is picked out of everything the
 * engine captured between its CONSOLE_BEGIN / CONSOLE_END markers.
 */
data class ConsoleReply(
    /** The last line starting with OK or ERR (the answer to "config set", "reboot"...), or null. */
    val result: String?,
    /** The last line that is a JSON object (the answer to "status", "clients", "config"), or null. */
    val json: JSONObject?,
    /** Why there is no answer at all (no console for that board, the root call failed), or null. */
    val failure: String? = null,
    /** Something printed a login prompt: not the console of a board's own program (see [LinuxBoard]). */
    val loginPrompt: Boolean = false,
) {
    val ok: Boolean get() = result != null && (result == "OK" || result.startsWith("OK "))

    /** The board's error message after "ERR", or null. */
    val error: String? get() = result?.takeIf { it == "ERR" || it.startsWith("ERR ") }?.removePrefix("ERR")?.trim()

    companion object {
        /** No answer: [why] is shown to the user. */
        fun failed(why: String) = ConsoleReply(null, null, why)

        /** Reads the engine's output (see the class comment); log lines and anything outside the markers are ignored. */
        fun parse(output: String): ConsoleReply {
            val lines = output.replace("\r", "").lines()
            val begin = lines.indexOfFirst { it.trim() == "CONSOLE_BEGIN" }
            if (begin < 0) {
                val err = lines.firstOrNull { it.startsWith("ERROR") }?.substringAfter(':')?.trim()
                return failed(when {
                    err.isNullOrEmpty() -> "No answer from the RC32's USB console"
                    err.startsWith("no console") -> "SegAP can't find the RC32's USB console - is it plugged in?"
                    else -> err
                })
            }
            val end = lines.indexOfLast { it.trim() == "CONSOLE_END" }.takeIf { it > begin } ?: lines.size
            val body = lines.subList(begin + 1, end).map { it.trim() }.filter { it.isNotEmpty() }
            val result = body.lastOrNull { it == "OK" || it.startsWith("OK ") || it == "ERR" || it.startsWith("ERR ") }
            val json = body.asReversed().firstNotNullOfOrNull { jsonObject(it) }
            return ConsoleReply(result, json, loginPrompt = body.any { "login:" in it || "Password:" in it })
        }

        /**
         * The line as a JSON object, also when a log line's start got glued in front of it (the firmware's log and
         * the answer share the port).
         */
        private fun jsonObject(line: String): JSONObject? {
            if (!line.endsWith("}")) return null
            val start = line.indexOf('{').takeIf { it >= 0 } ?: return null
            return runCatching { JSONObject(line.substring(start)) }.getOrNull()
        }
    }
}
