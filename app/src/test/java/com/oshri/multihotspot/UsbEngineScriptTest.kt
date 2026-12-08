package com.oshri.multihotspot

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Static checks on the USB links part of the root engine script ("mh_engine.sh usb ..."). The behaviour itself
 * needs root, sysfs and iptables: these pin the properties a later edit could silently break.
 */
class UsbEngineScriptTest {

    private val file = File("src/main/assets/mh_engine.sh")
    private val script = file.readText()
    /** Everything before the USB section: the hotspot's and the instances' code. */
    private val hotspotPart = script.substringBefore("# ---------------------------------------------------------------- USB links")

    private fun body(name: String) = script.substringAfter("\n$name() {").substringBefore("\n}\n").also {
        assertTrue("function $name not found", it.length < script.length / 2)
    }

    /**
     * Every usb.conf reader names all 15 LINK columns plus a catch-all: in sh the last variable takes the rest of
     * the line, so a reader one column short would read "0,192.168.1.0/24" as a reach list's last entry.
     */
    @Test fun usbConfReadersAccountForEveryColumn() {
        val loops = Regex("""while read -r ((\w+)_t [a-z_ ]+?)( <&3)?; do""").findAll(script)
            .map { it.groupValues[1].trim().split(" ") }.filter { it.size > 4 }.toList()
        assertTrue("no usb.conf readers found", loops.size >= 4)
        val links = listOf(
            UsbLink(id = "u1", name = "a", serial = "A1B2C3D4E5F6", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.1.1",
                prefix = 24, peerIp = "10.48.1.2", remoteSubnets = listOf("10.60.0.0/16"), canReach = listOf("u2")),
            UsbLink(id = "u2", name = "b", serial = "0011223344AA", internetSource = true),
        )
        val conf = ConfigWriter.usbConf(links, HotspotConfig.default().groups, 10234)!!
        val columns = conf.lines().filter { it.startsWith("LINK ") }.map { it.split(" ").size }.distinct()
        assertEquals(listOf(15), columns)
        loops.forEach {
            assertEquals("usb.conf loop $it must read $columns columns plus a catch-all", 16, it.size)
            assertTrue("usb.conf loop $it must end in a catch-all", it.last().endsWith("_rest"))
            // groups.conf readers start with "id" (EngineScriptTest checks them against groups.conf's columns).
            assertFalse(it.first().startsWith("id"))
        }
        val reads = Regex("""done 3?< \${'$'}UST/cfg/usb\.conf""").findAll(script).count()
        assertEquals("every usb.conf reader loop reads usb.conf", loops.size, reads)
    }

    /** The hotspot's process patterns must never match the USB loop or its DHCP clients (stop would kill them). */
    @Test fun hotspotProcessPatternsMissTheUsbProcesses() {
        val usbProcs = listOf(
            "sh /data/adb/multihotspot/mh_engine.sh usb loop ",
            "/data/adb/magisk/busybox udhcpc -i usb1 -s /data/adb/multihotspot/usb/udhcpc.u2.sh -p /data/adb/multihotspot/usb/udhcpc.u2.pid -b ",
            "sh /data/adb/multihotspot/usb/udhcpc.u2.sh bound ",
            "timeout 4 cat /dev/ttyACM0 ",
        )
        val patterns = Regex("""(?:pkill|pgrep) -f "([^"]+)"|pid_ok "[^"]*" "([^"]+)"""").findAll(hotspotPart)
            .map { it.groupValues[1].ifEmpty { it.groupValues[2] } }.toList()
        assertTrue("no process patterns found", patterns.size >= 5)
        for (p in patterns) {
            // Shell variables stand for one path or word; the rest is a grep (basic) regex.
            val rx = Regex(p.replace(Regex("""\$\{?\w+}?"""), "[^ ]*"))
            usbProcs.forEach { assertFalse("'$p' matches '$it'", rx.containsMatchIn(it)) }
        }
        assertTrue(body("kill_engine_procs").contains("pkill -f \"mh_engine[.]sh daemon\""))
        assertTrue(script.contains("usb_loop_alive() { pid_ok \"\$(cat \$UST/loop.pid 2>/dev/null)\" \"mh_engine[.]sh usb loop\"; }"))
    }

    @Test fun consoleRunsAt115200() {
        val console = body("usb_console")
        assertTrue(console.contains("stty -F \$co_tty 115200 raw -echo"))
        // 1200 baud is the ESP32 "touch" that resets a board into its bootloader.
        assertFalse(console.contains(" 1200 "))
        // printf, not echo: JSON may hold backslashes; and the reply is framed for the app's parser.
        assertTrue(console.contains("printf \"\\n%s\\n\" \"\$1\""))
        assertTrue(console.contains("echo \"CONSOLE_BEGIN\"") && console.contains("echo \"CONSOLE_END\""))
        assertTrue(console.contains("echo \"ERROR: no console for \$1\"; exit 1"))
    }

    /**
     * The USB links' chains are first in every built-in chain they hook; the hotspot and the instances insert
     * second while a mu_ hook is first (hook_pos), and only the USB rebuild inserts at 1.
     */
    @Test fun onlyTheUsbHooksInsertFirst() {
        val atOne = Regex("""-I (FORWARD|INPUT|OUTPUT|POSTROUTING) 1 .*""").findAll(script).map { it.value }.toList()
        atOne.forEach {
            assertTrue("inserted at 1 in front of the USB hooks: $it", it.contains("-j mu_") || it.contains("-j SG_RT"))
        }
        // SG_RT/SG_RTNAT are inside an instance's own network namespace (nsenter), where there are no mu_ chains.
        assertTrue(atOne.filter { it.contains("SG_RT") }.size == 2)
        listOf("filter INPUT) -j mh_IN", "filter FORWARD) -j mh_FWD", "nat POSTROUTING) -j mh_NAT",
            "mangle FORWARD) -j mh_MSS", "filter FORWARD) -j sg_FWD", "filter INPUT) -j sg_IN", "nat POSTROUTING) -j sg_NAT",
        ).forEach { assertTrue("not placed by hook_pos: $it", script.contains("\$(hook_pos $it")) }
        assertTrue(body("hook_pos").contains("*\"-j mu_\"*) echo 2"))
        // The backstop watches every hook's position.
        val first = body("usb_fw_first")
        listOf("filter:FORWARD:mu_FWD", "filter:INPUT:mu_IN", "filter:OUTPUT:mu_OUT", "nat:POSTROUTING:mu_NAT")
            .forEach { assertTrue(first.contains(it)) }
    }

    /** Every rule names its interface: a rule without one would apply to the hotspot's and the instances' traffic. */
    @Test fun usbRulesAreScopedToTheirInterfaces() {
        val rules = Regex("""-A mu_(FWD|SPF|IN|OUT)_n [^\n;]*""").findAll(script).map { it.value }.toList()
        assertTrue(rules.size > 30)
        rules.forEach {
            val scoped = it.contains(" -i ") || it.contains(" -o ")
            assertTrue("unscoped USB rule: $it", scoped || it.matches(Regex("""-A mu_\w+ -j RETURN""")))
        }
    }

    @Test fun natIntoLinksComesBeforeAnyReturn() {
        val build = body("usb_fw_build")
        val firstReturn = build.indexOf("-A mu_NAT_n -s \$fl_s -d \$fl_n -j RETURN")
        assertTrue(firstReturn > 0)
        assertTrue(build.indexOf("-A mu_NAT_n -o \$fl_x -j MASQUERADE") in 0 until firstReturn)
        assertTrue(build.indexOf("-A mu_NAT_n -o \$fl_x -j ACCEPT") in 0 until firstReturn)
    }

    @Test fun wifiTrafficPassesTheHotspotAntiSpoofFirst() {
        val build = body("usb_fw_build")
        val src = build.indexOf("-A mu_FWD_n -i \$fb_hif -o \$fb_x -j mh_SRC")
        assertTrue(src in 0 until build.indexOf("usb_fw_link"))
        // Fail closed when the hotspot runs without its anti-spoof chain.
        assertTrue(build.contains("else \$IPT -A mu_FWD_n -i \$fb_hif -o \$fb_x -j DROP"))
    }

    /**
     * Every board's own anti-spoof, and the DROPs for RC32 interfaces that aren't an up link, come before any link's
     * rules: a packet from one board must not match another link's ACCEPTs before its own check ran.
     */
    @Test fun everyBoardsAntiSpoofComesBeforeAnyLinksRules() {
        val build = body("usb_fw_build")
        val firstLink = build.indexOf("usb_fw_link")
        assertTrue(build.indexOf("\$IPT -A mu_FWD_n -i \$fb_x -j mu_SPF_n") in 0 until firstLink)
        assertTrue(build.indexOf("\$IPT -A mu_FWD_n -i \$fb_x -j DROP") in 0 until firstLink)
        assertFalse(body("usb_fw_link").contains("-j mu_SPF_n\n"))
    }

    /**
     * Reach rules name the interface each network is served on, never only its addresses: otherwise a packet from
     * the Wi-Fi network upstream (or another board) with an allowed network's source address gets into a link.
     */
    @Test fun reachRulesNameTheServingInterface() {
        val link = body("usb_fw_link")
        listOf(
            "-A mu_FWD_n -i \$fl_x -o \$fl_h -d \$fl_n -j ACCEPT",
            "-A mu_FWD_n -o \$fl_x -i \$fl_h -s \$fl_n -m state --state ESTABLISHED,RELATED -j ACCEPT",
            "-A mu_FWD_n -o \$fl_x -i \$fl_h -s \$fl_n -j ACCEPT",
            "-A mu_FWD_n -i \$fl_x -o \$fl_h -d \$fl_n -m state --state ESTABLISHED,RELATED -j ACCEPT",
        ).forEach { assertTrue("missing: $it", link.contains(it)) }
        assertFalse(link.contains("-A mu_FWD_n -o \$fl_x -s \$fl_n -j ACCEPT"))
        val build = body("usb_fw_build")
        assertTrue(build.contains("fl_outs=\$(usb_reach_home \"\$fl_out\")"))
        assertTrue(build.contains("fl_ins=\$(usb_reach_home \"\$fl_in\")"))
        // The hotspot's networks have a home only while it runs.
        assertTrue(build.contains("[ -n \"\$fb_hif\" ] && for fl_n in \$fb_nets; do fb_homes="))
    }

    /** The probe's replies pass the reverse-path check with no default network: a "from <lease>" rule to the table. */
    @Test fun probeRepliesHaveAWayBack() {
        assertTrue(body("usb_routes").contains("rule_set \$USB_OIF_PREF from \$r_a \$r_t"))
        assertTrue(body("usb_unroute").contains("rule_clear \$USB_OIF_PREF from \$ur_f lookup \$ur_t"))
    }

    /** A source that lost its internet: the hotspot leaves it and its new rules are in place before the flows reset. */
    @Test fun relinkComesAfterTheFirewallRebuild() {
        assertFalse(body("usb_inet_removals").contains("usb_relink"))
        assertTrue(body("usb_inet_removals").contains("apply_upstream"))
        val pass = body("usb_pass")
        assertTrue(pass.indexOf("usb_relink") > pass.indexOf("usb_fw_build"))
    }

    /** Rules match interface names: tearing a link down makes another link now on that name apply its rules again. */
    @Test fun linkDownMakesTheNamesNewOwnerReapply() {
        assertTrue(body("usb_link_down").contains("rm -f \$UST/up.\$ld_o \$UST/ts.\$ld_o \$UST/rkey.\$ld_o"))
    }

    /** An internet source carries internet traffic only: its private networks are dropped before the hand-over. */
    @Test fun internetSourceNeverReachesPrivateNetworks() {
        val link = body("usb_fw_link")
        val drops = link.indexOf("for fl_n in \$USB_PRIVATE; do \$IPT -A mu_FWD_n -o \$fl_x -d \$fl_n -j DROP; done")
        assertTrue(drops in 0 until link.indexOf("-A mu_FWD_n -o \$fl_x -i \$fb_hif -j RETURN"))
        assertTrue(drops < link.indexOf("-A mu_FWD_n -o \$fl_x -i sg+ -j RETURN"))
        listOf("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16").forEach {
            assertTrue(Regex("""^USB_PRIVATE=".*$it""", RegexOption.MULTILINE).containsMatchIn(script))
        }
    }

    @Test fun ipv6GoesOffBeforeTheInterfaceComesUp() {
        val prep = script.substringAfter("usb_if_prepare() {").substringBefore("\n}\n")
        val v6 = prep.indexOf("echo 1 > \$PROCSYS/net/ipv6/conf/\$2/disable_ipv6")
        assertTrue(v6 >= 0)
        assertTrue(v6 < prep.indexOf("ip link set \$2 up"))
    }

    @Test fun loopIsDetachedAndReplacedWhenTheScriptChanges() {
        val start = body("usb_start")
        // An inherited stdout would keep the app's root shell reading forever.
        assertTrue(start.contains("setsid sh \$ST/mh_engine.sh usb loop </dev/null >/dev/null 2>&1 &"))
        assertTrue(start.contains("cat \$UST/loop.sum"))
        // The loop writes its own pid: "$!" may be setsid's, and would make the loop think it was replaced.
        assertFalse(start.contains("\$! > \$UST/loop.pid"))
        assertTrue(body("usb_loop").contains("echo \$\$ > \$UST/loop.pid"))
    }

    /** The hotspot uses an RC32's table only while it really works (no stale table after a reboot or a crash). */
    @Test fun hotspotUsesAnRc32OnlyWhileItsLoopRuns() {
        val first = body("upstream_table").lines().map { it.trim() }.first { it.isNotEmpty() && !it.startsWith("#") }
        assertEquals("usb_inet_table && return 0", first)
        val t = body("usb_inet_table")
        listOf("boot_id", "usb_loop_alive || return 1", "table \$ui_t default", "'^-A FORWARD -j mu_FWD(_n)?\$'").forEach {
            assertTrue("usb_inet_table must check $it", t.contains(it))
        }
    }

    /** "ip rule add" accepts duplicates: the USB code only adds through rule_set. */
    @Test fun usbRulesGoThroughRuleSet() {
        val usb = script.substringAfter("# ---------------------------------------------------------------- USB links")
        val adds = Regex("""ip rule add .*""").findAll(usb).map { it.value }.toList()
        assertEquals(listOf("ip rule add pref \$rs_p \$rs_sel lookup \$rs_t"), adds)
        assertTrue(Regex("""rule_set \${'$'}USB_LOCAL_PREF""").containsMatchIn(usb))
        assertTrue(Regex("""rule_set \${'$'}USB_OIF_PREF""").containsMatchIn(usb))
    }

    @Test fun usbVerbsAreDispatched() {
        assertTrue(script.contains("  usb)    shift; usb_cmd \"\$@\" ;;"))
        val cmd = body("usb_cmd")
        listOf("start)", "stop)", "status)", "console)", "dhcp-event)", "loop)").forEach { assertTrue(cmd.contains(it)) }
    }

    /** Device paths come from a root that tests can move; on the phone it is /sys. */
    @Test fun sysfsRootDefaultsToTheRealOne() {
        assertTrue(script.contains("SYS=\${MH_SYS:-/sys}"))
        assertTrue(script.contains("PROCSYS=\${MH_PROCSYS:-/proc/sys}"))
        assertFalse(script.substringAfter("# ---------------------------------------------------------------- USB links").contains(" /sys/"))
    }

    @Test fun scriptParsesWithBash() {
        // Not the Windows WSL launchers (System32, WindowsApps): they would look for the file inside Linux.
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        val bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        val p = ProcessBuilder(bash, "-n", file.absolutePath).redirectErrorStream(true).start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash -n timed out", p.waitFor(60, TimeUnit.SECONDS))
        assertEquals("bash -n: $out", 0, p.exitValue())
    }
}
