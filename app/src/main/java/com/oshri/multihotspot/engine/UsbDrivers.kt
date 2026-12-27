package com.oshri.multihotspot.engine

import com.oshri.multihotspot.engine.RootShell.quote
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/**
 * SegAP's drivers for USB Wi-Fi adapters (kernel modules, the app's assets/drivers): puts the ones for this device's
 * kernel where mh_engine.sh loads them from, a folder only root can read or change. Nothing is loaded here.
 *
 * [release]: the kernel's ("uname -r"); [open]: a file of assets/drivers; [staging]: a folder of the app's own, for
 * the copy on its way; [dir]: the folder the engine reads; [run]: a root shell.
 */
class UsbDrivers(
    private val release: String,
    private val staging: File,
    private val open: (String) -> InputStream,
    private val run: suspend (String, Long) -> RootShell.Result,
    private val dir: String = DIR,
) {
    private val lock = Mutex()
    private var checked = false

    /**
     * Why the last [install] left the engine without this kernel's drivers (or with old ones), in one line for the user;
     * null when it worked, and when SegAP has none for this kernel anyway.
     */
    @Volatile var problem: String? = null
        private set

    /**
     * Makes [dir] match the app's files, and removes it when none is for this kernel. Once per process, and again with
     * [force]. Null when all is well, else what went wrong (the folder is as it was then, and the next call tries again).
     */
    suspend fun install(force: Boolean = false): String? = lock.withLock {
        if (checked && !force) return null
        val error = try {
            withContext(Dispatchers.IO) { match() }
        } catch (e: java.io.IOException) {
            e.message ?: e.toString()
        }
        checked = error == null
        problem = error?.takeIf { hasDrivers }?.let(::oneLine)
        error
    }

    /** The index has lines for this kernel. */
    private var hasDrivers = false

    private suspend fun match(): String? {
        val lines = linesFor(open(INDEX).use { it.readBytes().toString(Charsets.UTF_8) }, release)
        hasDrivers = lines.isNotEmpty()
        if (lines.isEmpty()) return failure(run(removeCommand(dir), 15_000))
        val index = lines.joinToString("") { it.text + "\n" }
        val wanted = lines.associate { it.file to it.sha256 } + lines.flatMap { it.firmware.entries }.associate { "$FIRMWARE/${it.key}" to it.value } +
            (INDEX to sha256(index.byteInputStream()))
        val there = run(listCommand(dir), 30_000)
        if (there.exitCode < 0) return failure(there)
        if (parseList(there.output) == wanted) return null
        try {
            staging.deleteRecursively()
            staging.mkdirs()
            File(staging, INDEX).writeText(index)
            for (f in wanted.keys - INDEX) {
                val to = File(staging, f).apply { parentFile!!.mkdirs() }
                open(f).use { from -> to.outputStream().use { from.copyTo(it) } }
            }
            return failure(run(installCommand(staging.absolutePath, dir, wanted), 60_000))
        } finally {
            staging.deleteRecursively()
        }
    }

    private fun failure(r: RootShell.Result): String? = if (r.ok) null else r.output.takeLast(300).ifBlank { "error ${r.exitCode}" }

    /** A line of the index; [firmware]: path below [FIRMWARE] to sha256; [text]: as the engine gets it. */
    data class Line(val file: String, val sha256: String, val text: String, val firmware: Map<String, String> = emptyMap())

    companion object {
        /** $ST/drivers in mh_engine.sh. */
        const val DIR = "/data/adb/multihotspot/drivers"
        const val INDEX = "index"
        /** The folder in it with the files that the kernel reads for some adapters. */
        const val FIRMWARE = "fw"
        private const val FAILED = "couldn't install the USB Wi-Fi drivers"

        /** What the commands printed, without the [FAILED] at its end, unless that is all. */
        internal fun oneLine(error: String): String {
            val lines = error.lines().map { it.trim() }.filter { it.isNotEmpty() }
            return lines.filter { it != FAILED }.joinToString("; ").ifEmpty { "copying them failed" }.take(200).trimEnd('.', ' ')
        }

        private val FILE = Regex("[A-Za-z0-9_][A-Za-z0-9._+-]*")
        private val SHA256 = Regex("[0-9a-f]{64}")

        /** The lines of the index [text] for the kernel [release] (see the top of assets/drivers/index), others skipped. */
        fun linesFor(text: String, release: String): List<Line> = text.lineSequence().mapNotNull { raw ->
            val p = raw.trim().split(Regex("\\s+"))
            if (p.size !in 7..8 || p[0] != release || p[2] == INDEX || p[2] == FIRMWARE || !FILE.matches(p[2]) || !SHA256.matches(p[3])) return@mapNotNull null
            val firmware = p.getOrNull(7)?.let { firmware(it) ?: return@mapNotNull null }
            Line(p[2], p[3], p.joinToString(" "), firmware.orEmpty())
        }.toList()

        /** The last field of a line, "<path>=<sha256>,..."; null when it isn't that, or a path could lead out of the folder. */
        private fun firmware(field: String): Map<String, String>? = field.split(",").associate {
            val path = it.substringBefore('=')
            val sum = it.substringAfter('=', "")
            if (!path.split("/").all(FILE::matches) || !SHA256.matches(sum)) return null
            path to sum
        }

        fun sha256(from: InputStream): String {
            val md = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = from.read(buffer)
                if (n < 0) break
                md.update(buffer, 0, n)
            }
            return md.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        }

        fun removeCommand(dir: String): String = "rm -rf ${quote(dir)} ${quote("$dir.new")}"

        /** Prints "<sha256> <file>" for what is in [dir]; nothing when it isn't there. */
        fun listCommand(dir: String): String =
            "cd ${quote(dir)} 2>/dev/null || exit 0; find . ! -type d | while read -r f; do echo \"\$(sha256sum < \"\$f\" | cut -d' ' -f1) \${f#./}\"; done"

        fun parseList(output: String): Map<String, String> = output.lineSequence().map { it.trim() }.filter { ' ' in it }
            .associate { it.substringAfter(' ') to it.substringBefore(' ') }

        /**
         * Copies [files] (name to sha256) from [from] into a new folder of root's, checks the copies there, where the app
         * can't change them any more, and only then puts it in [dir]'s place.
         */
        fun installCommand(from: String, dir: String, files: Map<String, String>): String {
            val new = "$dir.new"
            val parent = dir.substringBeforeLast('/')
            val folders = files.keys.flatMap { f -> f.indices.filter { f[it] == '/' }.map { f.take(it) } }.distinct().sorted().map { quote("$new/$it") }
            val copies = files.entries.joinToString("") { (name, sum) ->
                val to = quote("$new/$name")
                " && cp ${quote("$from/$name")} $to && [ \"\$(sha256sum < $to | cut -d' ' -f1)\" = $sum ]"
            }
            return "umask 077; mkdir -p ${quote(parent)} && chmod 700 ${quote(parent)} && rm -rf ${quote(new)} && mkdir ${(listOf(quote(new)) + folders).joinToString(" ")}$copies" +
                " && chown -R 0:0 ${quote(new)} && chmod 700 ${(listOf(quote(new)) + folders).joinToString(" ")}" +
                " && chmod 600 ${files.keys.joinToString(" ") { quote("$new/$it") }}" +
                " && rm -rf ${quote(dir)} && mv ${quote(new)} ${quote(dir)}" +
                " || { rm -rf ${quote(new)}; echo \"$FAILED\"; exit 1; }"
        }
    }
}
