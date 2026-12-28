package com.oshri.multihotspot

import com.oshri.multihotspot.engine.RootShell
import com.oshri.multihotspot.engine.UsbDrivers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.FileNotFoundException

/** The app's part of the drivers for USB Wi-Fi adapters: getting them to where the engine reads them. */
class UsbDriversTest : WifiEngineHarness() {

    private val release = "4.14.133"
    /** assets/drivers, and the commands that were run as root. */
    private val assets = mutableMapOf<String, String>()
    private val commands = mutableListOf<String>()
    /** Shell code before the next commands, and whether root works at all. */
    private var before = ""
    private var root0 = true

    private val installed get() = File(tmp, "st/drivers")
    private val staging get() = File(tmp, "files/drivers")

    private fun sum(s: String) = UsbDrivers.sha256(s.byteInputStream())
    private fun line(m: String, content: String, release: String = this.release, ids: String = "0bda:b812") =
        "$release $m $m-$release.ko ${sum(content)} - $ids RTL-$m"

    private fun app(release: String = this.release) = UsbDrivers(
        release, staging,
        open = { (assets[it] ?: throw FileNotFoundException(it)).byteInputStream() },
        run = { command, _ ->
            commands += command
            if (!root0) RootShell.Result(-1, "root denied") else sh(
                "chown() { echo \"chown \$*\" >> \$R/calls; }; chmod() { echo \"chmod \$*\" >> \$R/calls; command chmod \"\$@\"; }\n$before\n( $command ) </dev/null 2>&1"
            ).let { RootShell.Result(it.first, it.second.trimEnd()) }
        },
        dir = "$root/st/drivers",
    )

    private fun UsbDrivers.go(force: Boolean = false) = runBlocking { install(force) }

    private fun twoKernels() {
        assets["index"] = "# drivers\r\n\n" + line("88x2bu", "driver A") + "\r\n" + line("core", "core", ids = "-") + "\n" + line("88x2bu", "driver B", "4.14.113") + "\n"
        assets["88x2bu-$release.ko"] = "driver A"
        assets["core-$release.ko"] = "core"
        assets["88x2bu-4.14.113.ko"] = "driver B"
    }

    @Test fun linesOfThisKernel() {
        twoKernels()
        assertEquals(listOf("88x2bu-$release.ko", "core-$release.ko"), UsbDrivers.linesFor(assets["index"]!!, release).map { it.file })
        assertEquals(line("88x2bu", "driver A"), UsbDrivers.linesFor(assets["index"]!!, release)[0].text)
        assertTrue(UsbDrivers.linesFor(assets["index"]!!, "4.14.133-perf").isEmpty())
        assertTrue(UsbDrivers.linesFor(assets["index"]!!, "").isEmpty())
        // Never a path out of the folder, or half a line.
        for (f in listOf("../x.ko", "a/b.ko", ".x", "-rf", "index", "a'b.ko")) {
            assertTrue(f, UsbDrivers.linesFor("$release m $f ${sum("x")} - 0bda:b812 C", release).isEmpty())
        }
        assertTrue(UsbDrivers.linesFor("$release m m.ko ${sum("x")} - 0bda:b812\n$release m m.ko 1234 - 0bda:b812 C", release).isEmpty())
    }

    @Test fun installsWhatTheEngineReads() {
        twoKernels()
        assertNull(app().go())
        assertEquals(setOf("index", "88x2bu-$release.ko", "core-$release.ko"), installed.list()!!.toSet())
        assertEquals("driver A", File(installed, "88x2bu-$release.ko").readText())
        assertFalse(File(tmp, "st/drivers.new").exists())
        assertFalse("the app's copy is gone", staging.exists())
        val c = calls()
        assertTrue(c.toString(), c.containsAll(listOf("chmod 700 $root/st", "chown -R 0:0 $root/st/drivers.new", "chmod 700 $root/st/drivers.new")))
        assertTrue(c.toString(), c.any { it.startsWith("chmod 600 $root/st/drivers.new/") && "/index" in it && "/core-" in it })
        // The engine finds the driver, and accepts the file.
        File(tmp, "proc/kernel/osrelease").writeText("$release\n")
        assertEquals(line("88x2bu", "driver A"), fn("usb_driver_for 0bda:b812"))
        assertEquals("88x2bu 88x2bu-$release.ko ${sum("driver A")}", fn("usb_drv_files 88x2bu"))
        assertTrue(script.contains("\nST=${UsbDrivers.DIR.removeSuffix("/drivers")}\n") && script.contains("\nDRV=\$ST/drivers "))
    }

    private fun withFirmware() {
        twoKernels()
        assets["index"] = assets["index"]!! + line("htc", "driver H", ids = "0cf3:9271") + " chips/htc-1.4.0.fw=${sum("F1")},rt.bin=${sum("F2")}\n"
        assets["htc-$release.ko"] = "driver H"
        assets["fw/chips/htc-1.4.0.fw"] = "F1"
        assets["fw/rt.bin"] = "F2"
    }

    @Test fun firmwareLines() {
        withFirmware()
        val l = UsbDrivers.linesFor(assets["index"]!!, release)
        assertEquals(mapOf("chips/htc-1.4.0.fw" to sum("F1"), "rt.bin" to sum("F2")), l.last().firmware)
        assertEquals(emptyMap<String, String>(), l.first().firmware)
        val x = line("htc", "x")
        for (bad in listOf("../a", "a/../b", "/a", "a//b", "a/", ".a", "a/.b", "a'b", "")) {
            assertTrue(bad, UsbDrivers.linesFor("$x $bad=${sum("x")}", release).isEmpty())
        }
        for (bad in listOf("a", "a=", "a=12", "-", "a=${sum("x")},", "a=${sum("x")} more")) assertTrue(bad, UsbDrivers.linesFor("$x $bad", release).isEmpty())
    }

    /** Firmware files are installed under the same rules as the drivers. */
    @Test fun installsFirmware() {
        withFirmware()
        val d = app()
        assertNull(d.go())
        assertEquals("F1", File(installed, "fw/chips/htc-1.4.0.fw").readText())
        assertEquals("F2", File(installed, "fw/rt.bin").readText())
        val c = calls()
        assertTrue(c.toString(), "chmod 700 " + listOf("", "/fw", "/fw/chips").joinToString(" ") { "$root/st/drivers.new$it" } in c)
        assertTrue(c.toString(), c.any { it.startsWith("chmod 600 ") && it.contains("/fw/chips/htc-1.4.0.fw") && it.contains("/fw/rt.bin") })
        File(tmp, "proc/kernel/osrelease").writeText("$release\n")
        assertEquals("0", fn("set -- \$(usb_drv_files htc); drv_file_ok \$2 \$3 && drv_file_ok fw/rt.bin ${sum("F2")} && drv_file_ok fw/chips/htc-1.4.0.fw ${sum("F1")}; echo \$?"))
        // Looked at like the drivers: unchanged, damaged, one too many.
        commands.clear()
        assertNull(d.go(force = true))
        assertEquals(1, commands.size)
        File(installed, "fw/rt.bin").writeText("bad")
        assertNull(d.go(force = true))
        assertEquals("F2", File(installed, "fw/rt.bin").readText())
        File(installed, "fw/chips/old.fw").writeText("x")
        assertNull(d.go(force = true))
        assertFalse(File(installed, "fw/chips/old.fw").exists())
        // Not complete: everything stays as it was.
        assets["index"] = assets["index"]!!.replace("RTL-core", "RTL-new")
        assets["fw/rt.bin"] = "damaged"
        assertTrue("couldn't install" in d.go(force = true)!!)
        assertFalse(File(tmp, "st/drivers.new").exists())
        assertEquals("F2", File(installed, "fw/rt.bin").readText())
        assertFalse("RTL-new" in File(installed, "index").readText())
        assets.remove("fw/rt.bin")
        assertNotNull(d.go(force = true))
        assertEquals("F1", File(installed, "fw/chips/htc-1.4.0.fw").readText())
        // A version without that driver takes the firmware away.
        twoKernels()
        assertNull(d.go(force = true))
        assertFalse(File(installed, "fw").exists())
    }

    @Test fun onlyWhenChanged() {
        twoKernels()
        val d = app()
        assertNull(d.go())
        assertEquals(2, commands.size)
        assertNull(d.go())
        assertEquals("once per process", 2, commands.size)
        assertNull(d.go(force = true))
        assertNull(app().go())
        assertEquals("only looked at", 4, commands.size)
        // A damaged file, one too many, and a new version of the app.
        File(installed, "core-$release.ko").writeText("other")
        assertNull(d.go(force = true))
        assertEquals("core", File(installed, "core-$release.ko").readText())
        File(installed, "old.ko").writeText("x")
        assertNull(d.go(force = true))
        assertFalse(File(installed, "old.ko").exists())
        assets["index"] = line("88x2bu", "driver C")
        assets["88x2bu-$release.ko"] = "driver C"
        assertNull(d.go(force = true))
        assertEquals("driver C", File(installed, "88x2bu-$release.ko").readText())
        assertEquals(2, installed.list()!!.size)
    }

    @Test fun nothingForThisKernel() {
        twoKernels()
        assertNull(app().go())
        commands.clear()
        assertNull(app("4.14.113-25257816").go())
        assertFalse(installed.exists())
        assertEquals("nothing is copied", listOf(UsbDrivers.removeCommand("$root/st/drivers")), commands)
        assets["index"] = "# only comments\n"
        assertNull(app().go())
        assertFalse(installed.exists())
    }

    @Test fun failuresLeaveWhatWasThere() {
        twoKernels()
        assertNull(app().go())
        // The app's file isn't what the index says.
        assets["core-$release.ko"] = "damaged"
        assets["index"] = assets["index"]!!.replace("RTL-core", "RTL-new")
        val d = app()
        assertTrue("couldn't install" in d.go()!!)
        assertEquals("copying them failed", d.problem)
        assertEquals("core", File(installed, "core-$release.ko").readText())
        assertFalse(File(tmp, "st/drivers.new").exists())
        assertFalse(staging.exists())
        // It is missing.
        assets.remove("core-$release.ko")
        assertNotNull(d.go())
        assertEquals(3, installed.list()!!.size)
        // Swapped on its way, in the app's folder.
        assets["core-$release.ko"] = "core"
        before = "[ -d $root/files/drivers ] && echo bad > $root/files/drivers/core-$release.ko"
        assertTrue("couldn't install" in d.go()!!)
        assertEquals("core", File(installed, "core-$release.ko").readText())
        before = ""
        root0 = false
        assertEquals("root denied", d.go())
        // A failure is tried again without being forced.
        root0 = true
        assertEquals("root denied", d.problem)
        assertNull(d.go())
        assertNull(d.problem)
        assertTrue("RTL-new" in File(installed, "index").readText())
    }

    /** What the user gets to read when there is no room, say; nothing when SegAP has no driver for the kernel anyway. */
    @Test fun saysWhatWentWrong() {
        twoKernels()
        before = "cp() { echo \"cp: write error: No space left on device\"; return 1; }"
        val d = app()
        assertTrue("couldn't install" in d.go()!!)
        assertEquals("cp: write error: No space left on device", d.problem)
        assertFalse(installed.exists())
        assertEquals("cp: a; cp: b", UsbDrivers.oneLine("cp: a\r\n\ncp: b.\n"))
        assertEquals(200, UsbDrivers.oneLine("x".repeat(300)).length)
        root0 = false
        val other = app("5.4.0")
        assertNotNull(other.go())
        assertNull(other.problem)
    }

    /** What is in the repository now has the form the app takes: no line is skipped by mistake. */
    @Test fun theAppsIndex() {
        val folder = File(System.getenv("SEGAP_DRIVERS") ?: "src/main/assets/drivers")   // (see UsbDriverEngineTest.index)
        val text = File(folder, "index").readText()
        val lines = text.lines().filter { it.isNotBlank() && !it.trim().startsWith("#") }
        for (r in lines.map { it.trim().substringBefore(' ') }.distinct()) {
            assertEquals(lines.count { it.trim().startsWith("$r ") }, UsbDrivers.linesFor(text, r).size)
            // The real files, installed.
            val d = UsbDrivers(r, staging, { File(folder, it).inputStream() }, { c, _ -> sh("chown() { :; }\n( $c ) </dev/null 2>&1").let { RootShell.Result(it.first, it.second.trimEnd()) } }, "$root/st/drivers")
            assertNull(d.go())
            val wanted = UsbDrivers.linesFor(text, r).flatMap { l -> listOf(l.file) + l.firmware.keys.map { "fw/$it" } }.toSet() + "index"
            assertEquals(wanted, installed.walk().filter { it.isFile }.map { it.relativeTo(installed).invariantSeparatorsPath }.toSet())
        }
    }
}
