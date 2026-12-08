package com.oshri.multihotspot

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.active
import com.oshri.multihotspot.rc32.ConsoleReply
import com.oshri.multihotspot.rc32.UsbOps
import com.oshri.multihotspot.ui.UsbAction
import com.oshri.multihotspot.ui.usbLinkLine
import com.oshri.multihotspot.ui.usbLinkManageable
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * The contracts between the app and the engine's USB part, checked end to end: the app's own usb.conf
 * (ConfigWriter.usbConf) is read by the engine's own reader functions, and the engine's own "usb status" and
 * "usb console" output (the real script, run by bash against a fake sysfs) goes into the app's parsers and on to
 * what the UI shows. The static tests on either side can't see a column shifted on one side only.
 *
 * Needs bash (Git Bash on Windows): skipped without it. The script copy differs from the real one only in its
 * state directory and a test entry point that calls one of its functions.
 */
class UsbContractTest {

    private val script = File("src/main/assets/mh_engine.sh").readText()
    private lateinit var tmp: File
    private lateinit var copy: File
    private lateinit var st: String
    private var bash: String? = null

    private val links = listOf(
        UsbLink(
            id = "u1", name = "Roof", serial = "A1B2C3D4E5F6", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.1.1",
            prefix = 24, peerIp = "10.48.1.2", remoteSubnets = listOf("10.60.0.0/16"), canReach = listOf("g1", "u2"),
            tailscale = true,
        ),
        UsbLink(id = "u2", name = "Shed", serial = "0011223344AA", internetSource = true, remoteSubnets = listOf("192.168.150.0/24")),
        UsbLink(id = "u3", name = "Barn", serial = "BBBBBBBBBBBB", otherAppsMayReach = true),
    )
    private val config = HotspotConfig.default().let { c ->
        c.copy(usbLinks = links, groups = c.groups.map { if (it.id == "g1") it.copy(canReach = listOf("u2")) else it })
    }
    private val conf = ConfigWriter.usbConf(config.active().usbLinks, config.active().groups, 10234)!!

    @Before fun setUp() {
        // Not the Windows WSL launchers (System32, WindowsApps): they would look for the files inside Linux.
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        tmp = Files.createTempDirectory("usbcontract").toFile()
        val root = tmp.absolutePath.replace('\\', '/')
        st = "$root/st"
        // A test entry point before the dispatcher: "__test '<shell code>'" runs it with the script's functions.
        val dispatcher = "\ncase \"\$1\" in\n  start)  start \"\$2\" ;;"
        assertTrue("dispatcher not found", script.contains(dispatcher))
        val text = script.replace("\nST=/data/adb/multihotspot\n", "\nST=$st\n")
            .replace(dispatcher, "\n[ \"\$1\" = __test ] && { eval \"\$2\"; exit \$?; }$dispatcher")
        assertTrue("ST not found", text.contains("\nST=$st\n"))
        copy = File(tmp, "mh_engine.sh").apply { writeText(text) }
        File(tmp, "st/usb/cfg").mkdirs()
        File(tmp, "st/usb/cfg/usb.conf").writeText(conf)
        // The fake sysfs: made by bash, because USB interface directories ("1-1:1.0") can't be named on Windows
        // except through its path mapping. Two RC32s with USB networking and one with it off (ESP32-S3 serial/JTAG,
        // whose serial has colons).
        sh(
            """
            mk() { mkdir -p "${'$'}(dirname "${'$'}1")"; printf '%s\n' "${'$'}2" > "${'$'}1"; }
            dev() { d=${'$'}MH_SYS/bus/usb/devices/${'$'}1; mk ${'$'}d/idVendor 303a; mk ${'$'}d/idProduct ${'$'}2; mk ${'$'}d/serial "${'$'}3"
              mk ${'$'}d/bcdDevice ${'$'}4; mkdir -p "${'$'}d/${'$'}1:1.0/tty/${'$'}5"
              [ -n "${'$'}6" ] && { mk "${'$'}d/${'$'}1:1.2/net/${'$'}6/ifindex" ${'$'}7; mk "${'$'}d/${'$'}1:1.2/net/${'$'}6/address" ${'$'}8; mk ${'$'}MH_SYS/class/net/${'$'}6/ifindex ${'$'}7; }
              return 0; }
            dev 1-1 4071 A1B2C3D4E5F6 0150 ttyACM0 usb0 21 F6:00:00:00:00:01
            dev 1-4 4071 0011223344aa 0160 ttyACM1 usb1 22 f6:00:00:00:00:02
            dev 1-2 1001 'aa:bb:cc:dd:ee:0f' 0100 ttyACM2
            mkdir -p ${'$'}MH_PROCSYS/kernel/random; echo boot-1 > ${'$'}MH_PROCSYS/kernel/random/boot_id
            """.trimIndent()
        ).also { assertEquals(it.second, 0, it.first) }
    }

    @After fun tearDown() {
        if (!::tmp.isInitialized) return
        sh("[ -s \"$st/usb/loop.pid\" ] && kill \$(cat \"$st/usb/loop.pid\") 2>/dev/null; true")
        tmp.deleteRecursively()
    }

    /**
     * Runs [code] in bash with the fake roots; (exit code, output). From a file, not "bash -c": Windows passes a
     * process its arguments as one command line, and quotes inside them don't survive the trip.
     */
    private fun sh(code: String): Pair<Int, String> {
        val f = File(tmp, "cmd.sh").apply { writeText(code + "\n") }
        val pb = ProcessBuilder(bash, f.name).redirectErrorStream(true).directory(tmp)
        pb.environment()["MH_SYS"] = tmp.absolutePath.replace('\\', '/') + "/sys"
        pb.environment()["MH_PROCSYS"] = tmp.absolutePath.replace('\\', '/') + "/procsys"
        pb.environment()["COPY"] = copy.takeIf { ::copy.isInitialized }?.absolutePath?.replace('\\', '/').orEmpty()
        val p = pb.start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash timed out: $code", p.waitFor(60, TimeUnit.SECONDS))
        return p.exitValue() to out.replace("\r", "")
    }

    /** "mh_engine.sh <args>", the way Engine.kt calls it (single-quoted arguments). */
    private fun engine(vararg args: String) = sh("sh \"\$COPY\" " + args.joinToString(" ") { "'" + it.replace("'", "'\\''") + "'" })

    /** One of the script's functions (or any shell code) in the script's context. */
    private fun fn(code: String) = engine("__test", code)

    /** Starts a stand-in for the USB loop: a process whose command line is the loop's, with its pid in loop.pid. */
    private fun fakeLoop(): Boolean {
        File(tmp, "fake").mkdirs()
        File(tmp, "fake/mh_engine.sh").writeText("sleep 60\n")
        sh("sh fake/mh_engine.sh usb loop </dev/null >/dev/null 2>&1 & echo \$! > \"$st/usb/loop.pid\"")
        repeat(20) {
            if (fn("usb_loop_alive && echo ALIVE").second.contains("ALIVE")) return true
            Thread.sleep(100)
        }
        return false
    }

    @Test fun engineReadsEveryColumnOfTheAppsUsbConf() {
        val print = "printf '%s|' \"\$ln_t\" \"\$ln_id\" \"\$ln_mode\" \"\$ln_ser\" \"\$ln_gw\" \"\$ln_pfx\" \"\$ln_net\" \"\$ln_peer\" " +
            "\"\$ln_inet\" \"\$ln_ts\" \"\$ln_src\" \"\$ln_oth\" \"\$ln_rem\" \"\$ln_out\" \"\$ln_in\" \"\$ln_rest\""
        val u1 = fn("usb_link_load u1 && $print").second.trim()
        assertEquals(
            "LINK|u1|phone|A1B2C3D4E5F6|10.48.1.1|24|10.48.1.0/24|10.48.1.2|1|1|0|0|10.60.0.0/16|" +
                "192.168.10.0/24,@u2,192.168.150.0/24|-||",
            u1,
        )
        val u2 = fn("usb_link_load u2 && $print").second.trim()
        assertEquals("LINK|u2|rc32|0011223344AA|-|-|-|-|0|0|1|0|192.168.150.0/24|-|192.168.10.0/24,10.48.1.0/24,10.60.0.0/16||", u2)
        val u3 = fn("usb_link_load u3 && $print").second.trim()
        assertEquals("LINK|u3|rc32|BBBBBBBBBBBB|-|-|-|-|0|0|0|1|-|-|-||", u3)
        assertEquals("APP 10234 / NETS 192.168.10.0/24 192.168.20.0/24",
            fn("echo \"APP \$(awk '\$1 == \"APP\" {print \$2}' \$UST/cfg/usb.conf) / NETS \$(usb_reach \"\$(awk '\$1 == \"NETS\" {print \$2}' \$UST/cfg/usb.conf)\" | tr '\\n' ' ')\"")
                .second.trim())
    }

    @Test fun engineResolvesAnRc32LinkInAReachListOnlyWithItsLease() {
        val reach = "usb_link_load u1 && usb_reach \"\$ln_out\" | tr '\\n' ' '"
        assertEquals("192.168.10.0/24 192.168.150.0/24", fn(reach).second.trim())
        File(tmp, "st/usb/lease.u2").writeText("192.168.170.23 24 192.168.170.0/24 192.168.170.1 192.168.170.1\n")
        assertEquals("192.168.10.0/24 192.168.170.0/24 192.168.150.0/24", fn(reach).second.trim())
    }

    @Test fun statusWithTheLoopStopped() {
        val (code, out) = engine("usb", "status")
        assertEquals(out, 0, code)
        val s = UsbStatus.parse(out)
        assertFalse(s.running)
        assertEquals(listOf("A1B2C3D4E5F6", "0011223344AA", "AABBCCDDEE0F").sorted(), s.devices.map { it.serial }.sorted())
        s.device("A1B2C3D4E5F6")!!.let {
            assertEquals("usb0", it.iface); assertEquals("f6:00:00:00:00:01", it.hostMac); assertEquals("1.5.0", it.fw)
            assertEquals("4071", it.pid); assertEquals("ttyACM0", it.tty); assertTrue(it.networking)
        }
        assertEquals("1.6.0", s.device("0011223344AA")!!.fw)
        // The board with USB networking off, found by the serial its link would have.
        s.device("aa:bb:cc:dd:ee:0f")!!.let {
            assertNull(it.iface); assertNull(it.hostMac); assertNull(it.fw)
            assertEquals("1001", it.pid); assertEquals("ttyACM2", it.tty); assertFalse(it.networking)
        }
        assertEquals(listOf("u1", "u2", "u3"), s.links.map { it.id })
        s.links.forEach { assertEquals("stopped", it.state); assertNull(it.iface); assertNull(it.reason); assertNull(it.inetOk) }
        assertEquals("Starting...", usbLinkLine(links[0], s, null).text)
    }

    @Test fun statusOfRunningLinksAsTheLoopRecordsThem() {
        assumeTrue("no /proc command lines for the stand-in loop", fakeLoop())
        // The loop's own calls (usb_phone_pass / usb_rc32_pass), with the fields they pass.
        fn(
            "mkdir -p \$UST; usb_state u1 up usb0 21 10.48.1.1 10.48.1.2 24 - - no_peer_wrong_mode; " +
                "usb_state u2 up usb1 22 192.168.170.23 192.168.170.1 24 1 61001 remote_conflict; " +
                "usb_state u3 error usb2 23 192.168.4.2 192.168.4.1 24 - 61002 subnet_conflict"
        ).also { assertEquals(it.second, 0, it.first) }
        val (code, out) = engine("usb", "status")
        assertEquals(out, 0, code)
        val s = UsbStatus.parse(out)
        assertTrue(s.running)
        s.link("u1")!!.let {
            assertEquals("up", it.state); assertEquals("usb0", it.iface); assertEquals("10.48.1.1", it.ip)
            assertEquals("10.48.1.2", it.peer); assertEquals(24, it.prefix); assertNull(it.inetOk); assertNull(it.table)
            assertEquals("no_peer_wrong_mode", it.reason)
        }
        s.link("u2")!!.let {
            assertEquals("192.168.170.23", it.ip); assertEquals("192.168.170.1", it.peer)
            assertEquals(true, it.inetOk); assertEquals("61001", it.table); assertEquals("remote_conflict", it.reason)
        }
        assertEquals("subnet_conflict", s.link("u3")!!.reason)
        // The log lines usb_state wrote come back as USBLOG.
        assertTrue(s.log.toString(), s.log.any { it.endsWith("u1: up (no_peer_wrong_mode) on usb0") })

        // What the app makes of it.
        assertEquals(UsbAction.SET_UP, usbLinkLine(links[0], s, null).action)
        assertFalse(usbLinkManageable(links[0], s))
        usbLinkLine(links[1], s, null).let {
            assertTrue(it.text, it.text.startsWith("usb1 · 192.168.170.23 · RC32 at 192.168.170.1"))
            assertTrue(it.problem)
        }
        assertTrue(usbLinkManageable(links[1], s))
        assertEquals(UsbAction.MOVE_SUBNET, usbLinkLine(links[2], s, null).action)
        // The hotspot's status names an RC32's table as its upstream: the user sees the link's name.
        assertEquals("RC32 Shed", UsbOps.upstreamName("61001", s, config))
        assertEquals("RC32", UsbOps.upstreamName("61003", s, config))
        assertEquals("wlan0", UsbOps.upstreamName("wlan0", s, config))
    }

    /** Every place the loop records a link's state passes all the fields "usb status" reads back. */
    @Test fun everyStateRecordHasAllFields() {
        val calls = Regex("""usb_state (\$\w+ [^;|&}\n]*)""").findAll(script).map { it.groupValues[1].trim().split(Regex("\\s+")) }.toList()
        assertTrue("no usb_state calls found", calls.size >= 8)
        calls.forEach { assertEquals("usb_state ${it.joinToString(" ")}: id + 9 fields", 10, it.size) }
        val states = calls.map { it[1] }.toSet()
        assertTrue(states.toString(), states.all { it in setOf("up", "starting", "noaddr", "absent", "error") })
        // ...and every reason the loop reports has its own text in the app (UsbText.usbLinkLine).
        val ui = File("src/main/java/com/oshri/multihotspot/ui/UsbText.kt").readText()
        val reasons = calls.map { it[9] }.filter { !it.startsWith("$") && it != "-" }.toSet() +
            Regex("""(?:pp|rp)_reason=(\w+)""").findAll(script).map { it.groupValues[1] }.toSet()
        assertTrue(reasons.toString(), reasons.containsAll(listOf("no_peer_yet", "no_peer_wrong_mode", "no_lease_wrong_mode", "subnet_conflict", "remote_conflict", "no_dhcp_client")))
        reasons.forEach { assertTrue("UsbText has no text for $it", ui.contains("\"$it\"")) }
    }

    @Test fun consoleWithoutABoardOrTty() {
        // The 1001 board is listed, but its tty is no character device here: the same answer as a board that is gone.
        listOf("aa:bb:cc:dd:ee:0f", "FFFFFFFFFFFF").forEach { serial ->
            val (code, out) = engine("usb", "console", serial, "config set {\"usb\":{\"mode\":\"lan\"}}")
            assertEquals(out, 1, code)
            assertEquals("SegAP can't find the RC32's USB console - is it plugged in?", ConsoleReply.parse(out).failure)
        }
        // The answer frame, as usb_console prints it around what the board said.
        val body = script.substringAfter("\nusb_console() {").substringBefore("\n}\n")
        assertTrue(body.contains("echo \"CONSOLE_BEGIN\"\n  cat \$co_out 2>/dev/null\n  echo \"CONSOLE_END\""))
        val framed = "CONSOLE_BEGIN\n[ 1.2] usb: link up\r\nOK saved, rebooting\r\nCONSOLE_END\n"
        assertTrue(ConsoleReply.parse(framed).ok)
    }

    @Test fun startNeedsAConfigFile() {
        val (code, out) = engine("usb", "start", tmp.absolutePath.replace('\\', '/') + "/nothing-here")
        assertEquals(1, code)
        assertEquals("ERROR: bad config dir", out.trim())
    }

    /** Engine.kt's verbs are the ones the script dispatches (a renamed verb would only fail on the phone). */
    @Test fun appCallsTheVerbsTheEngineHas() {
        val kt = File("src/main/java/com/oshri/multihotspot/engine/Engine.kt").readText()
        val called = Regex("""usb (start|stop|status|console|[a-z-]+) """).findAll(kt.substringAfter("// ---- USB part"))
            .map { it.groupValues[1] }.toSet() +
            Regex("""usb (stop|status)"""").findAll(kt).map { it.groupValues[1] }.toSet()
        assertEquals(setOf("start", "stop", "status", "console"), called)
        val dispatch = script.substringAfter("\nusb_cmd() {").substringBefore("\n}\n")
        called.forEach { assertTrue("usb $it is not dispatched", dispatch.contains("\n    $it)")) }
    }
}
