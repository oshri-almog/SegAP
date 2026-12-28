package com.oshri.multihotspot

import com.oshri.multihotspot.model.EngineStatus
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * The networks' Tailscale instances on a kernel without network namespaces ("main mode" in mh_engine.sh; the car): the
 * real script, run by bash with a fake iptables and a fake ip that keep their rules as files, and a tailscaled that is a
 * file and a tun (src/test/resources: fake-iptables.sh, fake-ip.sh, ts-main-stubs.sh). What it proves is which rules
 * stand when, not what a kernel makes of them. Needs bash (Git Bash on Windows): skipped without it.
 */
class TsMainEngineTest {

    private val script = File("src/main/assets/mh_engine.sh").readText()
    private lateinit var tmp: File
    private lateinit var root: String
    private lateinit var st: File
    private var bash: String? = null

    private val net1 = "10.192.24.0/24"
    private val net2 = "10.192.30.0/24"
    private val own = "0x80000/0xff0000"
    private val mIn = "0x200000/0x200000"
    private val mEx = "0x400000/0x400000"

    @Before fun setUp() {
        // Not the Windows WSL launchers (System32, WindowsApps): they would look for the files inside Linux.
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        tmp = Files.createTempDirectory("tsmain").toFile()
        root = tmp.absolutePath.replace('\\', '/')
        st = File(tmp, "st")
        val dispatcher = "\ncase \"\$1\" in\n  start)  start \"\$2\" ;;"
        fun String.swap(a: String, b: String): String { assertTrue("not in the script: $a", contains(a)); return replace(a, b) }
        File(tmp, "mh_engine.sh").writeText(
            script.swap("\nST=/data/adb/multihotspot\n", "\nST=$root/st\n")
                .swap("/dev/net", "$root/dev/net")
                .swap("< /proc/uptime", "< $root/uptime")
                .swap("NS_NET=/proc/self/ns/net", "NS_NET=$root/nsnet")
                .swap(dispatcher, "\n[ \"\$1\" = __test ] && { eval \"\$2\"; exit \$?; }$dispatcher")
        )
        listOf("fake-iptables.sh", "fake-ip.sh", "ts-main-stubs.sh").forEach {
            File(tmp, it).writeText(File("src/test/resources/$it").readText().replace("\r", ""))
        }
        listOf("ipt", "ip", "run", "dev/net", "sys/class/net", "sys/bus/usb/devices", "proc/net/ipv6", "proc/net/ipv4/conf/all", "proc/kernel/random", "st/cfg", "st/ts/bin")
            .forEach { File(tmp, it).mkdirs() }
        put("proc/net/ipv4/ip_forward", "0"); put("proc/net/ipv4/conf/all/rp_filter", "1"); put("proc/kernel/random/boot_id", "b1")
        put("dev/net/tun", ""); put("uptime", "1000.50 3000.00"); put("ip/up", "wlan0"); put("ipt/log", "")
        listOf("tailscaled", "tailscale").forEach { File(tmp, "st/ts/bin/$it").apply { writeText("#!/bin/sh\n"); setExecutable(true) } }
        put("st/state", "running"); put("st/iface", "wlan0"); put("st/connected", "")
        put("st/cfg/engine.conf", "IFACE=wlan0\nUPSTREAM=auto")
        put(
            "st/cfg/groups.conf",
            "g1 10.192.24.1 24 $net1 255.255.255.0 1 0 10.192.24.10 10.192.24.99 12h 1.1.1.1 0 -\n" +
                "g2 10.192.30.1 24 $net2 255.255.255.0 1 0 10.192.30.10 10.192.30.99 12h 1.1.1.1 0 -",
        )
        put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1")
        put("ip.g1", "100.99.74.98"); put("ip.g2", "100.99.74.99")
    }

    @After fun tearDown() {
        if (::tmp.isInitialized) tmp.deleteRecursively()
    }

    private fun put(path: String, text: String) = File(tmp, path).apply { parentFile!!.mkdirs() }.writeText(text + "\n")
    private fun gone(path: String) { File(tmp, path).delete() }
    private fun has(path: String) = File(tmp, path).exists()
    private fun text(path: String) = File(tmp, path).let { if (it.exists()) it.readText().replace("\r", "").trim() else "" }
    private fun lines(path: String) = text(path).lines().filter { it.isNotBlank() }

    private fun sh(code: String, mode: String?): String {
        val f = File(tmp, "cmd.sh").apply { writeText(code + "\n") }
        val pb = ProcessBuilder(bash, f.name).redirectErrorStream(true).directory(tmp)
        pb.environment().apply {
            put("R", root); put("FAKE_IPT", "$root/ipt"); put("FAKE_IP", "$root/ip")
            put("MH_SYS", "$root/sys"); put("MH_PROCSYS", "$root/proc")
            remove("MH_TSMODE"); if (mode != null) put("MH_TSMODE", mode)
        }
        val p = pb.start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash timed out: $code", p.waitFor(600, TimeUnit.SECONDS))
        return out.replace("\r", "").trim()
    }

    /** Shell code in the script's context, the fakes in place of the phone. */
    private fun engine(code: String, mode: String? = "main"): String {
        val full = ". ./fake-iptables.sh; . ./fake-ip.sh; . ./ts-main-stubs.sh; IF=wlan0; $code"
        return sh("sh ./mh_engine.sh __test '" + full.replace("'", "'\\''") + "'", mode)
    }

    private fun chain(name: String, table: String = "filter") = lines("ipt/$table/$name")
    private fun rules(v: Int = 4) = lines("ip/rules$v")
    private fun routes() = lines("ip/routes")
    private fun log() = lines("ipt/log")
    private fun newLog() = put("ipt/log", "")
    private fun engineLog() = text("st/engine.log")
    private fun at(what: String): Int = log().indexOfFirst { it.contains(what) }.also { assertTrue("\"$what\" not in\n${log().joinToString("\n")}", it >= 0) }
    private val exitRule = "21450: from $net1 iif wlan0 lookup 60001"

    private val fwd = listOf(
        "-i wlan0 -o sg+ -m connmark --mark $mIn -m state --state ESTABLISHED,RELATED -j RETURN",
        "-i wlan0 -m connmark --mark $mIn -j DROP",
        "-i sg+ -o wlan0 -j RETURN",
    ) + listOf("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3")
        .map { "-i wlan0 -o sg+ -d $it -j DROP" } + listOf(
        "-i wlan0 -o sg+ -p tcp -m state --state ESTABLISHED,RELATED -m connmark --mark 0/0x400000 -j REJECT --reject-with tcp-reset",
        "-i wlan0 ! -o sg+ -p tcp -m connmark --mark $mEx -j REJECT --reject-with tcp-reset",
        "-i wlan0 -o sg+ -j RETURN",
        "-i sg+ -j DROP",
        "-o sg+ -j DROP",
    )

    private fun assertGuarded(ap: String = "wlan0") {
        assertEquals(fwd.map { it.replace("wlan0", ap) }, chain("sg_FWD"))
        assertTrue(chain("FORWARD").toString(), "-j sg_FWD" in chain("FORWARD"))
        assertEquals("-i sg+ -j DROP", chain("sg_IN").last())
        assertTrue("-j sg_IN" in chain("INPUT"))
        assertEquals(listOf("-o lo -p udp -m mark --mark $own -j DROP", "-o sg+ -m mark --mark $own -j DROP"), chain("sg_OUT"))
        assertTrue("-j sg_OUT" in chain("OUTPUT"))
        assertTrue("-j sg_NAT" in chain("POSTROUTING", "nat"))
        assertTrue("-j sg_PRE" in chain("PREROUTING", "mangle")); assertTrue("-j sg_MF" in chain("FORWARD", "mangle"))
        listOf("filter", "nat", "mangle").forEach { t ->
            assertFalse("half-built chains left", File(tmp, "ipt/$t").list().orEmpty().any { it.startsWith("sg_") && it.endsWith("_n") })
        }
        assertEquals("$ap main", text("st/ts/fwkey"))
    }

    @Test fun theModeFollowsTheKernel() {
        put("nsnet", "")
        assertEquals("ns", engine("ts_mode", null))
        gone("nsnet")
        assertEquals("main", engine("ts_mode", null))
        put("nsnet", ""); put("st/ts/noveth", "")
        assertEquals("main", engine("ts_mode", null))
        assertEquals("ns", engine("ts_mode", "ns"))
        gone("st/ts/noveth")
        assertEquals("main", engine("ts_mode", "main"))
        // A reboot (another kernel?) finds out again, and leaves no sign of life.
        listOf("noveth", "fwkey", "g1/uptable", "g1/starting", "g1/started", "g1/netready", "g1/.lock", "../acl.lock", "../wake_exits").forEach { put("st/ts/$it", "x") }
        put("st/boot_id", "an earlier boot")
        engine("reset_stale")
        listOf("noveth", "fwkey", "g1/uptable", "g1/starting", "g1/started", "g1/netready", "g1/.lock", "../acl.lock", "../wake_exits").forEach { assertFalse(it, has("st/ts/$it")) }
    }

    @Test fun aKernelWithoutVethGoesOnInMainMode() {
        put("nsnet", ""); put("holder", ""); put("ip/noveth", "")
        assertEquals("0", engine("ts_net_up g1; echo \$?", null))
        assertTrue(has("st/ts/noveth"))
        assertEquals("main", text("st/ts/g1/netready"))
        assertTrue(engineLog(), engineLog().contains("no veth"))
        assertTrue(text("run/g1").contains("--tun=sg1"))
        assertGuarded()
        // Any other failure is still one.
        gone("st/ts/noveth"); gone("st/ts/g1/netready"); gone("holder"); engine("die g1")
        assertEquals("TSERR=Could not create a network namespace", engine("ts_net_up g1", null))
        assertFalse(has("st/ts/noveth"))
    }

    /** The calls the prototype recorded from tailscaled 1.104.1 on the S10. */
    @Test fun theWrapperLetsOnlyItsOwnTunThrough() {
        engine("ts_ipw")
        val w = File(tmp, "st/ts/ipw/ip").readText()
        assertTrue(w.startsWith("#!/system/bin/sh\n"))
        File(tmp, "w.sh").writeText(w.replace("exec /system/bin/ip", "echo ip").replace("/proc/sys/net", "$root/proc/net"))
        fun ip(args: String) = sh("sh ./w.sh $args; echo \"= \$?\"", null)
        listOf(
            "-4 rule add pref 5270 table 52", "-6 rule del pref 5210", "rule", "-4 rule list", "route add 100.99.74.98/32 dev sg1 table 52",
            "-6 route add ::/0 dev sg1 table 52", "route del default dev sg1 table 52", "addr add fd7a:115c:a1e0::1/128 dev sg1", "-6 addr del fd7a:115c:a1e0::1/128 dev sg1",
        ).forEach { assertEquals(it, "= 0", ip(it)) }
        listOf("addr add 100.99.74.98/32 dev sg1", "-oneline addr show dev sg1", "link set dev sg1 down", "rule help")
            .forEach { assertEquals("ip $it\n= 0", ip(it)) }
        put("proc/net/ipv6/conf/sg1/disable_ipv6", "0")
        assertEquals("ip link set dev sg1 up\n= 0", ip("link set dev sg1 up"))
        assertEquals("1", text("proc/net/ipv6/conf/sg1/disable_ipv6"))
        // Written again when it isn't what it should be.
        put("st/ts/ipw/ip", "exec /system/bin/ip \"\$@\"")
        assertEquals("0", engine("ts_ipw; echo \$?"))
        assertEquals(w, File(tmp, "st/ts/ipw/ip").readText())
    }

    @Test fun theFirewallStandsBeforeTheTunAndTheRouteComesLast() {
        assertEquals("0", engine("ts_net_up g1; echo \$?"))
        assertGuarded()
        val daemon = at("daemon g1 sg1")
        listOf(
            "-E sg_FWD_n sg_FWD", "-E sg_IN_n sg_IN", "-E sg_OUT_n sg_OUT", "-E sg_NAT_n sg_NAT", "-E sg_PRE_n sg_PRE", "-E sg_MF_n sg_MF",
            "rule add pref 9900 fwmark $own lookup wlan0", "ip4 rule add pref 9901 fwmark $own unreachable", "ip6 rule add pref 9901 fwmark $own unreachable",
            "route replace blackhole default metric 1000 table 60001", "rule add pref 10490 iif sg1 lookup local_network",
        ).forEach { assertTrue(it, at(it) < daemon) }
        assertTrue(at("route replace default dev sg1 table 60001") > daemon)
        assertEquals(listOf("9901: from all fwmark $own unreachable", "9900: from all fwmark $own lookup wlan0", "10490: from all iif sg1 lookup local_network"), rules())
        assertEquals(listOf("9901: from all fwmark $own unreachable"), rules(6))
        assertEquals(listOf("60001 blackhole default metric 1000", "60001 default dev sg1"), routes())
        val d = text("run/g1")
        assertTrue(d, d.startsWith("PATH=$root/st/ts/ipw:/system/bin IPCMD=1 PORTLIST=false $root/st/ts/bin/tailscaled --tun=sg1 --statedir=$root/st/ts/g1 --socket=$root/st/ts/g1/tailscaled.sock --port=0"))
        assertEquals("2", text("proc/net/ipv4/conf/sg1/rp_filter"))
        assertEquals("1", text("proc/net/ipv4/ip_forward"))
        assertEquals("main", text("st/ts/g1/netready")); assertEquals("wlan0", text("st/ts/g1/uptable"))
        assertFalse(has("st/ts/g1/starting"))
        assertEquals(
            listOf("-i sg+ -m state --state NEW -j CONNMARK --set-xmark $mIn", "-i wlan0 -m connmark --mark $mIn -j MARK --set-xmark $mIn"),
            chain("sg_PRE", "mangle"),
        )
        assertEquals("-i wlan0 -o sg+ -m state --state NEW -j CONNMARK --set-xmark $mEx", chain("sg_MF", "mangle").first())
        assertEquals(listOf("-o sg+ -j MASQUERADE", "-o wlan0 -m connmark --mark $mIn -j MASQUERADE"), chain("sg_NAT", "nat"))
        // Nothing but TCP is ever rejected: that would keep a UDP flow's old NAT entry alive.
        assertTrue(chain("sg_FWD").filter { "REJECT" in it }.all { "-p tcp" in it })

        // The next pass changes nothing but notes the node's address: its PeerAPI isn't for the phone's apps.
        newLog()
        engine("ts_net_up g1")
        assertFalse(log().any { it.startsWith("daemon") || it.startsWith("kill") || " rule " in it || " -N " in it || " -E " in it || " -F " in it })
        assertEquals(listOf("-d 100.99.74.98/32 -i lo -j DROP", "-i sg+ -j DROP"), chain("sg_IN"))
    }

    /** "Apply" keeps the instances, and puts the hotspot's chain in front of theirs: sg_FWD is asked first all the same. */
    @Test fun afterApplyTheHotspotsChainStillAsksSgFwdFirst() {
        engine("fw_setup wlan0; ts_net_up g1")
        assertEquals("-j sg_FWD", chain("mh_FWD").first())
        engine("fw_setup wlan0; ts_fw")
        assertEquals("-j sg_FWD", chain("mh_FWD").first())
        assertEquals(1, chain("mh_FWD").count { it == "-j sg_FWD" })
        assertEquals(listOf("-i wlan0 -j mh_SRC", "-j mh_ACL", "-i wlan0 -o wlan0 -j mh_XG"), chain("mh_FWD").subList(1, 4))
        assertGuarded()
        // Shared: only what the tailnet opened, both ways.
        assertTrue("-i sg1 -o wlan0 -d $net1 -m connmark --mark $mIn -j ACCEPT" in chain("mh_FWD"))
        assertTrue("-i wlan0 -o sg1 -s $net1 -m connmark --mark $mIn -m state --state ESTABLISHED,RELATED -j ACCEPT" in chain("mh_FWD"))
        assertFalse(chain("mh_FWD").any { "198.18" in it })
        // ...and before the chain is hooked at all.
        newLog(); engine("fw_setup wlan0")
        assertTrue(at("-I mh_FWD 1 -j sg_FWD") < at("-I FORWARD 1 -j mh_FWD"))
        // The watchdog finds the hotspot's hooks gone and builds its firewall again.
        engine("while iptables -D FORWARD -j mh_FWD; do :; done; fw_hooks_ok || fw_setup wlan0")
        assertEquals("-j sg_FWD", chain("mh_FWD").first())
        assertEquals(listOf("-j mh_FWD", "-j sg_FWD"), chain("FORWARD").sorted())
        // Someone put another rule in front: the next pass moves ahead of it.
        engine("iptables -I mh_FWD 1 -i wlan0 -j ACCEPT; ts_net_up g1")
        assertEquals("-j sg_FWD", chain("mh_FWD").first())
    }

    /** The network editor starts an instance while the hotspot is off; then the hotspot starts. */
    @Test fun anInstanceFromBeforeTheStartGetsTheAccessPoint() {
        put("st/state", "stopped"); gone("st/iface"); gone("st/cfg/ts.conf")
        engine("ts_net_up g1")
        assertGuarded("swlan0")
        newLog()
        put("st/state", "starting"); put("st/iface", "wlan0"); put("st/cfg/ts.conf", "g1 - 1 segap-g1")
        engine("fw_setup wlan0")
        assertGuarded("wlan0")
        assertEquals("-j sg_FWD", chain("mh_FWD").first())
        // The guards that don't name the access point were never touched, the others were hooked before the old ones went.
        assertEquals(emptyList<String>(), log().filter { Regex(" -[FXD] .*sg_(IN|OUT)$").containsMatchIn(it) })
        assertTrue(at("-I FORWARD 1 -j sg_FWD_n") < log().indexOf("-t filter -D FORWARD -j sg_FWD"))
    }

    @Test fun aDeadDaemonLeavesTheBlackHoleAndComesBack() {
        put("probe.g1", "Running 1 1 100.99.0.1")
        engine("fw_setup wlan0; apply_instances")
        assertTrue(rules().toString(), exitRule in rules())
        assertTrue("10505: from $net1 fwmark $mIn iif wlan0 lookup 60001" in rules())
        assertEquals("active", text("st/ts/g1/route"))
        // Killed: nothing of ours moves until the next pass, and the network's traffic has nowhere to go.
        engine("die g1")
        assertTrue(exitRule in rules())
        assertEquals(listOf("60001 blackhole default metric 1000"), routes())
        // The next pass starts it. It isn't connected yet: the exit stays closed.
        put("probe.g1", "Starting 0 0 -"); newLog()
        engine("apply_instances")
        assertTrue(has("run/g1")); assertFalse(log().any { "rule del pref 21450" in it })
        assertTrue(exitRule in rules()); assertEquals("active", text("st/ts/g1/route")); assertEquals("Starting", text("st/ts/g1/bstate"))
        assertEquals(listOf("60001 blackhole default metric 1000", "60001 default dev sg1"), routes())
        // "Apply" while it is down (the watchdog was killed between stopping and starting it): closed all the same, before
        // any device can use the upstream, and the watchdog's first pass brings it back.
        for (started in listOf("", "990")) {
            engine("die g1; rm -f \$TSD/g1/started; [ -z \"$started\" ] || echo $started > \$TSD/g1/started; net_teardown; ip route flush table 60001; ts_resume_exits")
            assertTrue("started=$started", exitRule in rules())
            assertEquals(listOf("60001 blackhole default metric 1000"), routes())
            engine("fw_setup wlan0; apply_instances")
            assertEquals("started=$started", 1, rules().count { it == exitRule })
            assertEquals("active", text("st/ts/g1/route"))
        }
        // Not when it has been trying for longer than its 30 s, nor for another exit node.
        engine("die g1; echo 960 > \$TSD/g1/started; net_teardown; ts_resume_exits")
        assertFalse(rules().any { it.startsWith("21450") })
        engine("rm -f \$TSD/g1/started; sed -i s/100.99.0.1/100.99.0.2/ \$ST/cfg/ts.conf; ts_resume_exits")
        assertFalse(rules().any { it.startsWith("21450") })
        put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1")
        engine("fw_setup wlan0; apply_instances")
        assertTrue(exitRule in rules())

        // Back, and the next restart would get its own 30 s.
        put("probe.g1", "Running 1 1 100.99.0.1")
        engine("apply_instances")
        assertFalse(has("st/ts/g1/started")); assertTrue(exitRule in rules())
    }

    /** A tun without an address: what the devices sent into it would be NATed to a wrong address, and stay so. */
    @Test fun theExitOpensOnlyWhenTheTunHasItsAddress() {
        val hole = "60001 blackhole default metric 1000"
        put("probe.g1", "Running 1 1 100.99.0.1")
        engine("fw_setup wlan0; apply_instances")
        assertEquals(listOf(hole, "60001 default dev sg1"), routes())
        // It restarts; its address takes longer than the pass waits.
        gone("ip.g1"); put("probe.g1", "Starting 0 0 -"); put("ip/up", "seth_lte9"); newLog()
        engine("apply_instances")
        assertEquals(listOf(hole), routes())
        assertTrue(exitRule in rules()); assertEquals("active", text("st/ts/g1/route"))
        assertTrue(has("run/g1")); assertEquals("main", text("st/ts/g1/netready")); assertFalse(has("st/ts/g1/err"))
        assertFalse(log().any { "route replace default" in it })
        // The next pass finds it.
        put("sys/class/net/sg1/ip4", "100.99.74.98"); newLog()
        engine("apply_instances")
        assertEquals(listOf(hole, "60001 default dev sg1"), routes())
        assertFalse(log().any { it.startsWith("daemon") })
        // Or it comes while the pass still waits: the route follows at once, after the other groups had their turn.
        put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1\ng2 - 1 segap-g2"); put("ip/up", "wlan0"); put("ip4.late", "100.99.74.98"); newLog()
        engine("eval \"real_\$(declare -f ts_main_routes)\"; ts_main_routes() { note \"waiting for \$*\"; echo 5 g1 > \$R/late; real_ts_main_routes \"\$@\"; }; apply_instances")
        assertTrue(at("daemon g2 sg2") < at("waiting for 1")); assertTrue(at("waiting for 1") < at("address g1"))
        assertTrue(at("address g1") < at("route replace default dev sg1 table 60001"))
        assertTrue("60001 default dev sg1" in routes())
        // Signed out: the address goes, and the way in with it; nobody waits, and it is no error.
        put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1"); gone("sys/class/net/sg1/ip4"); put("probe.g1", "NeedsLogin 0 0 -"); newLog()
        assertEquals("0", engine("ts_net_up g1; echo \$?"))
        assertEquals(listOf(hole), routes().filter { it.startsWith("60001") })
        engine("ts_main_routes() { note \"waiting for \$*\"; }; die g1; apply_instances")
        assertTrue("waiting for " in log().map { "$it " }.toString()); assertFalse(log().any { it.startsWith("waiting for 1") })
        assertTrue(has("run/g1")); assertFalse(has("st/ts/g1/err"))
    }

    /** reset_stale forgets instances that were started since the reboot: they must not get a second daemon each. */
    @Test fun neverTwoDaemonsWithOneLogin() {
        put("st/state", "stopped")
        engine("ts_net_up g1"); assertTrue(has("run/g1"))
        put("st/boot_id", "an earlier boot"); newLog()
        engine("reset_stale keepwifi")
        assertTrue(has("run/g1")); assertFalse(has("st/ts/g1/tailscaled.pid"))
        assertEquals("0", engine("ts_net_up g1; echo \$?"))
        assertTrue(at("stray g1") < at("daemon g1 sg1"))
        assertEquals(1, log().count { it.startsWith("daemon") }); assertFalse(log().any { it.startsWith("TWO") })
        assertGuarded("swlan0".takeIf { !has("st/iface") } ?: "wlan0")
        // The pid file never written (the watchdog killed right then), the rest as it should be.
        gone("st/ts/g1/tailscaled.pid"); newLog()
        engine("ts_net_up g1")
        assertTrue(at("stray g1") < at("daemon g1 sg1")); assertFalse(log().any { it.startsWith("TWO") })
        // Stopping finds it too.
        gone("st/ts/g1/tailscaled.pid")
        engine("ts_down g1; ts_idle")
        assertFalse(has("run/g1")); assertEquals("", engine("net_teardown; left"))
        // One that can't be stopped: no second one.
        engine("ts_net_up g1"); gone("st/ts/g1/tailscaled.pid"); newLog()
        assertEquals("TSERR=This network's earlier Tailscale process can't be stopped", engine("pkill() { note pkill \$1; }; ts_net_up g1"))
        assertTrue(log().contains("pkill -9")); assertFalse(log().any { it.startsWith("daemon") })
        // Another group's is none of its business.
        engine("ts_down g1; ts_net_up g2"); gone("st/ts/g2/tailscaled.pid"); newLog()
        engine("ts_net_up g1"); assertTrue(has("run/g2")); assertFalse(log().any { it.startsWith("stray") })
    }

    /** The management server's key login with the hotspot off: nobody else would close the node's PeerAPI to the phone's apps. */
    @Test fun aNewNodesPeerApiIsClosedAtOnce() {
        val rule = "-d 100.99.74.98/32 -i lo -j DROP"
        put("st/state", "stopped"); gone("st/iface"); gone("ip.g1")
        put("json.g1", "\"BackendState\": \"NeedsLogin\"")
        File(tmp, "st/ts/bin/tailscale").writeText(
            "#!/bin/bash\necho '\"BackendState\": \"Running\"' > $root/json.g1; echo 100.99.74.98 > $root/sys/class/net/sg1/ip4\n",
        )
        put("key", "tskey-auth-good")
        assertEquals("TSSTATE=Running", engine("ts_authkey g1 \$R/key segap-x"))
        assertEquals(listOf(rule, "-i sg+ -j DROP"), chain("sg_IN"))
        assertFalse(has("st/ts/g1/authkey")); assertFalse(has("st/ts/g1/.lock"))
        // Signed in already: the same.
        gone("st/ts/g1/addr"); engine("iptables -D sg_IN $rule"); put("key", "tskey-auth-good")
        assertEquals("TSSTATE=Running", engine("ts_authkey g1 \$R/key segap-x"))
        assertEquals(listOf(rule, "-i sg+ -j DROP"), chain("sg_IN"))
        // The editor's login: the status call that first sees it signed in.
        gone("st/ts/g1/addr"); engine("iptables -D sg_IN $rule"); gone("sys/class/net/sg1/ip4")
        engine("ts_main() { [ -z \"\$late\" ] || echo 100.99.74.98 > \$SYS/class/net/sg1/ip4; return 0; }; ts_uplink() { late=1; }; ts_info g1")
        assertEquals(listOf(rule, "-i sg+ -j DROP"), chain("sg_IN"))
    }

    /** The app waits 58 s for a key login: whatever takes the time, the engine has answered by then. */
    @Test fun aKeyLoginAnswersInTime() {
        val clock = "sleep() { u=\$(ts_uptime); d=\${1%%.*}; [ \$d != 0 ] || { h=\$((1 - \${h:-0})); d=\$h; }; echo \$((u + d)).5 1.0 > \$R/uptime; }; "
        fun login(code: String): Pair<String, Int> {
            put("uptime", "1000.50 1.0"); put("key", "tskey-auth-good"); newLog()
            val out = engine("$clock$code; ts_authkey g1 \$R/key segap-x")
            assertFalse(has("key")); assertFalse(has("st/ts/g1/authkey"))
            return out to text("uptime").substringBefore('.').toInt() - 1000
        }
        put("json.g1", "\"BackendState\": \"NeedsLogin\"")
        File(tmp, "st/ts/bin/tailscale").writeText("#!/bin/bash\necho \"\$*\" > $root/up.args\n")
        // Another start holds the instance: its lock isn't broken, the key isn't used.
        login("mkdir -p \$TSD/g1; echo 995 > \$TSD/g1/.lock").let { (out, s) ->
            assertEquals("TSFAIL=timeout this network's Tailscale node is busy starting - the key was not used", out)
            assertTrue("$s s", s in 20..24)
        }
        assertTrue(has("st/ts/g1/.lock")); assertFalse(has("up.args")); assertFalse(has("run/g1"))
        // A lock left behind long ago is.
        put("st/ts/g1/.lock", "800")
        // The start took nearly all of it.
        login("ts_net_up() { sleep 45; }").let { (out, _) ->
            assertEquals("TSFAIL=timeout this network's Tailscale node took too long to start - the key was not used", out)
        }
        assertFalse(has("up.args")); assertFalse(has("st/ts/g1/.lock"))
        // The start takes some of it, and the login doesn't come: "tailscale up" ends too.
        login("ts_net_up() { sleep 20; }").let { (out, s) ->
            assertEquals("TSFAIL=timeout the Tailscale login did not finish in time (the node is NeedsLogin)", out)
            assertTrue("$s s", s in 48..50)
        }
        assertTrue(text("up.args"), text("up.args").endsWith("--timeout=33s"))
        assertTrue(log().last { it.startsWith("pkill") }.endsWith("/g1/tailscaled[.]sock up"))
        // (The last look itself is short, and the app's limit leaves room for it.)
        assertTrue(script.contains("TS_KEY_WAIT=48\n") && script.contains("TSC_T=5\n") && com.oshri.multihotspot.engine.TsKeyLogin.ROOT_TIMEOUT_MS >= 57_000)
    }

    @Test fun theExitStaysClosedForHalfAMinuteAtMost() {
        for (mode in listOf("main", "ns")) {
            put("holder", ""); put("uptime", "1000.50 1.0"); put("probe.g1", "Running 1 1 100.99.0.1")
            if (mode == "ns") { put("st/ts/g1/netready", "77"); put("st/ts/g1/slot", "1"); File(tmp, "sys/class/net/sg1").mkdirs() }
            engine("TS_G=g1; fw_setup wlan0; apply_instances", mode)
            assertTrue(mode, exitRule in rules())
            // It restarts again and again and never connects: the 30 s run from the first time.
            put("probe.g1", "Starting 0 0 -")
            for ((up, closed) in listOf("1010" to true, "1025" to true, "1039" to true, "1041" to false)) {
                put("uptime", "$up.00 1.0"); gone("run/g1")
                if (mode == "main") engine("[ ! -d \$SYS/class/net/sg1 ] || fi_link_gone sg1", mode)
                engine("apply_instances", mode)
                assertEquals("$mode at $up", closed, exitRule in rules())
                assertEquals("$mode at $up", if (closed) "active" else "fallback", text("st/ts/g1/route"))
            }
            assertFalse(has("st/ts/g1/started"))
            // Not restarted by SegAP: the exit node is gone, as before - the normal upstream at once.
            put("probe.g1", "Running 1 1 100.99.0.1"); engine("apply_instances", mode)
            assertTrue(exitRule in rules())
            put("probe.g1", "Running 0 1 100.99.0.1"); engine("apply_instances", mode)
            assertFalse("$mode: offline exit node", exitRule in rules())
            // Nor for another exit node than the one that was in use.
            put("probe.g1", "Running 1 1 100.99.0.1"); engine("apply_instances", mode)
            put("probe.g1", "Starting 0 0 -"); put("st/cfg/ts.conf", "g1 100.99.0.2 1 segap-g1"); put("st/ts/g1/started", "1040")
            engine("apply_instances", mode)
            assertFalse("$mode: another exit node", rules().any { it.startsWith("21450") })
            put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1")
            engine("ts_down g1; ts_idle", mode); gone("run/g1")
        }
    }

    @Test fun anUpstreamChangeRestartsEveryInstance() {
        put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1\ng2 100.99.0.2 0 segap-g2")
        engine("ts_net_up g1; ts_net_up g2")
        assertEquals(listOf("sg1", "sg2"), File(tmp, "sys/class/net").list()!!.sorted())
        assertEquals("2", text("st/ts/g2/slot"))
        // Lost, and back unchanged: nobody restarts, and their traffic had no way out meanwhile.
        newLog(); put("ip/up", "")
        engine(": > \$FAKE_IP/up; ts_net_up g1; ts_net_up g2")
        assertFalse(rules().any { it.startsWith("9900") }); assertTrue("9901: from all fwmark $own unreachable" in rules())
        put("ip/up", "wlan0")
        engine("ts_net_up g1; ts_net_up g2")
        assertFalse(log().any { it.startsWith("kill") || it.startsWith("daemon") })
        // Another one: the shared rule moves once, both instances restart.
        put("ip/up", "seth_lte9")
        engine("ts_net_up g1; ts_net_up g2")
        assertEquals(listOf("kill g1", "daemon g1 sg1", "kill g2", "daemon g2 sg2"), log().filter { it.startsWith("kill") || it.startsWith("daemon") })
        assertEquals(listOf("9900: from all fwmark $own lookup seth_lte9"), rules().filter { it.startsWith("9900") })
        assertEquals("seth_lte9", text("st/ts/g1/uptable")); assertEquals("seth_lte9", text("st/ts/g2/uptable"))
        assertTrue(engineLog().contains("g2: upstream changed - restarting its Tailscale"))
        // The editor's status call notices it too.
        put("ip/up", "wlan0")
        assertEquals("TSSTATE=down", engine("ts_info g1"))
    }

    @Test fun stoppingLeavesNothingAndNotTheOthersWithoutTheirFirewall() {
        put("st/cfg/ts.conf", "g1 100.99.0.1 1 segap-g1\ng2 100.99.0.2 1 segap-g2")
        put("probe.g1", "Running 1 1 100.99.0.1"); put("probe.g2", "Running 1 1 100.99.0.2")
        engine("fw_setup wlan0; apply_instances; apply_instances")
        assertEquals(2, rules().count { it.startsWith("21450") }); assertEquals(2, rules().count { it.startsWith("10505") })
        assertEquals(3, chain("sg_IN").size)
        // One stops: the other keeps everything.
        engine("ts_down g1; ts_idle; ts_fw")
        assertGuarded(); assertTrue(has("run/g2"))
        assertEquals(listOf("10490: from all iif sg2 lookup local_network", "10505: from $net2 fwmark $mIn iif wlan0 lookup 60002", "21450: from $net2 iif wlan0 lookup 60002"),
            rules().filterNot { it.startsWith("99") }.sorted())
        assertEquals(listOf("-d 100.99.74.99/32 -i lo -j DROP", "-i sg+ -j DROP"), chain("sg_IN"))
        assertTrue(routes().all { it.startsWith("60002 ") })
        // Even while the other's daemon is just being restarted...
        engine("die g2; ts_idle")
        assertGuarded(); assertTrue(rules().any { it.startsWith("9901") })
        // ...or comes up for the first time...
        engine("ts_down g2; ts_uptime > \$TSD/g2/starting; ts_idle"); assertGuarded()
        put("st/ts/g2/starting", "900"); File(tmp, "sys/class/net/sg7").mkdirs()
        // ...or a tun is left, whoever holds it.
        engine("ts_idle"); assertGuarded(); assertTrue(rules().any { it.startsWith("9900") })
        File(tmp, "sys/class/net/sg7").delete()
        // The last one gone (an old "starting" is no sign of life), and the hotspot too: nothing is left.
        assertEquals("file g2/starting", engine("ts_idle; net_teardown; left"))
        assertEquals("0", text("proc/net/ipv4/ip_forward"))
        // All at once, as "stop" does it.
        assertEquals("", engine("fw_setup wlan0; apply_instances; ts_down_all; net_teardown; left"))
    }

    /** The wrapper goes with the last instance, but never from under one that is starting: it would use the real "ip". */
    @Test fun theWrapperGoesWithTheLastInstanceOnly() {
        engine("ts_net_up g1; ts_net_up g2; ts_down g1; ts_idle")
        assertTrue(has("st/ts/ipw/ip"))
        engine("ts_down g2; ts_idle")
        assertFalse(has("st/ts/ipw"))
        // A ts_idle that found nothing alive holds the lock until the start of g1 gets it: by then the wrapper is gone.
        put("st/ts/ipw/ip", "old")
        engine("eval \"real_\$(declare -f ts_lock)\"; ts_lock() { [ \$1 != ipw ] || [ -n \"\$gone\" ] || { gone=1; rm -rf \$TSD/ipw; }; real_ts_lock \$1; }; ts_net_up g1")
        assertTrue(has("run/g1")); assertTrue(text("st/ts/ipw/ip").startsWith("#!/system/bin/sh"))
        engine("ts_down g1; ts_idle")
        // A shared network whose Tailscale isn't installed any more: its rule goes with the hotspot all the same.
        engine("fw_setup wlan0; ts_idle; ts_ret_rule $net1 1")
        assertEquals(1, rules().size)
        assertEquals("", engine("net_teardown; left"))
    }

    @Test fun anInstanceThatCannotBeGuardedDoesNotRun() {
        // The kernel gives it no tun.
        put("notun", "")
        assertEquals("TSERR=Tailscale could not create its network interface", engine("ts_net_up g1"))
        assertFalse(has("run/g1")); assertFalse(has("st/ts/g1/netready")); assertFalse(has("st/ts/g1/starting"))
        // The reason stays for the app, and is logged once.
        engine("ts_net_up g1")
        assertEquals(1, Regex("could not create its network interface").findAll(engineLog()).count())
        gone("notun")
        engine("ts_net_up g1"); assertFalse(has("st/ts/g1/err")); assertTrue(has("run/g1"))
        engine("ts_down g1; ts_idle")

        // The firewall lacks a match: no daemon, and no half-built chain.
        newLog()
        for ((piece, table) in listOf("connmark" to "mangle", "MASQUERADE" to "nat", "tcp-reset" to "filter", "sg_IN_n" to "filter")) {
            put("refuse", piece)
            assertEquals("TSERR=This phone's firewall lacks a function Tailscale needs ($table)", engine("ts_net_up g1"))
            assertFalse(has("run/g1")); assertFalse(has("st/ts/fwkey"))
            assertEquals("", engine("ts_down g1; ts_idle; left"))
        }
        assertFalse(log().any { it.startsWith("daemon") })
        gone("refuse")

        // netd restarts while it comes up and takes the guard of the phone away: it is put back before anything goes on...
        put("steal", "")
        assertEquals("0", engine("ts_net_up g1; echo \$?")); assertGuarded(); assertTrue(has("run/g1"))
        engine("ts_down g1; ts_idle")
        // ...and if that fails, there is no instance.
        assertEquals(
            "TSERR=This phone's firewall lacks a function Tailscale needs (filter)",
            engine("eval \"real_\$(declare -f setsid)\"; setsid() { real_setsid \"\$@\"; echo sg_IN_n > \$R/refuse; }; ts_net_up g1"),
        )
        assertFalse(has("run/g1"))
    }

    @Test fun aVersionThatChangesThePhonesRoutingIsStopped() {
        put("foreign", "")
        assertEquals("TSERR=This Tailscale version changes the phone's own routing - stopped it", engine("ts_net_up g1"))
        assertFalse(has("run/g1")); assertFalse(rules().any { it.startsWith("52") }); assertFalse(has("st/ts/g1/netready"))
        assertTrue(engineLog(), engineLog().contains("from all lookup 52"))
        gone("foreign")
        // Also later, on any pass (a login may be what makes it).
        engine("ts_net_up g1")
        engine("iptables -N ts-input; iptables -I INPUT 1 -j ts-input; ts_net_up g1")
        assertFalse(has("run/g1")); assertFalse(chain("INPUT").any { "ts-input" in it })
    }

    @Test fun theTailscaleAppIsNeverAnInstance() {
        put("sys/class/net/tun0/ip4", "100.99.0.3"); put("sys/class/net/tun0/ifindex", "20")
        put("sys/class/net/sg1/ip4", "100.99.74.98"); put("sys/class/net/sg1/ifindex", "31")
        assertEquals("tun0", engine("tailscale_iface"))
        gone("sys/class/net/tun0/ip4")
        assertEquals("", engine("tailscale_iface"))
    }

    @Test fun aSharedNetworkIsAdvertisedAndTheOthersRefuseConnections() {
        engine("mkdir -p \$TSD/g1; ts_set_subnet g1 1 $net1; ts_set_subnet g1 1 $net1; ts_set_subnet g1 1 -")
        assertEquals(listOf("set g1 --advertise-routes=$net1 --shields-up=false", "set g1 --advertise-routes= --shields-up=true"), log())
        // Back in a namespace (a test's change of mode): its connections aren't refused any more.
        newLog(); put("holder", "")
        engine("ts_set_subnet g1 1 $net1", "ns")
        assertEquals(listOf("set g1 --shields-up=false", "set g1 --advertise-routes=$net1"), log())
        assertFalse(has("st/ts/g1/shields"))
    }

    /** In main mode a policy rule about tailnet addresses means those addresses, on connections the tailnet opened. */
    @Test fun policyRulesSeeTheTailnetsAddresses() {
        put(
            "st/cfg/acl.conf",
            "REV 1.aa\nR r1 deny any - tailnet,100.99.0.3/32 group,g1,$net1\nR r2 allow tcp 22 tailnet,100.64.0.0/10 group,g1,$net1",
        )
        put("st/ts/g1/slot", "1")
        engine("fw_setup wlan0")
        assertEquals(
            listOf(
                "-i sg1 -s 100.99.0.3/32 -o wlan0 -d $net1 -m connmark --mark $mIn -m state --state NEW -j DROP",
                "-i sg1 -s 0.0.0.0/0 -o wlan0 -d $net1 -p tcp --dport 22 -m connmark --mark $mIn -j ACCEPT",
                "-i wlan0 -s $net1 -o sg1 -d 0.0.0.0/0 -m connmark --mark $mIn -m state --state ESTABLISHED,RELATED -j ACCEPT",
            ),
            chain("mh_ACL"),
        )
    }

    @Test fun aLockHeldByASlowStartIsNotBroken() {
        val code = "sleep() { n=\$((n + 1)); [ \$n -lt 400 ] || exit 9; }; n=0; mkdir -p \$TSD/%s; : > \$TSD/%1\$s/.lock; ts_lock %1\$s; echo \$n"
        assertEquals("179", engine(code.format("g1"), "main"))
        assertEquals("59", engine(code.format("g1"), "ns"))
        assertEquals("59", engine(code.format("ipw"), "main"))
        // One from before a reboot (its uptime is ahead), or that old: at once.
        for (old in listOf("5000", "870")) assertEquals(old, "0", engine("sleep() { n=\$((n + 1)); }; n=0; echo $old > \$TSD/g1/.lock; ts_lock g1; echo \$n"))
        // It keeps others out where "mkdir" says 0 to a directory that is there (Android 12), and one of many gets it.
        assertEquals("179", engine("rm -rf \$TSD/g1; mkdir() { command mkdir \"\$@\"; return 0; }; ts_lock g1; sleep() { n=\$((n + 1)); }; n=0; ts_lock g1; echo \$n"))
        val many = "for i in 1 2 3 4 5 6 7 8; do ( ts_lock g1 1000 && { echo won; command sleep 8; } ) & done; wait"
        assertEquals(1, engine("ts_unlock g1; $many").lines().count { it == "won" })
        // Its holder was killed (with the app, or as the old watchdog of a restart after a sleep): at once, and again for one of many.
        assertEquals("0", engine("rm -rf \$TSD/g1; ( ts_lock g1 ); sleep() { n=\$((n + 1)); }; n=0; ts_lock g1; echo \$n"))
        assertEquals(1, engine("rm -rf \$TSD/g1; ( ts_lock g1 ); $many").lines().count { it == "won" })
        // One that slept while it had the lock still has it; a process that has nothing to do with it doesn't.
        assertEquals("kept", engine("echo 100 \$\$ > \$TSD/g1/.lock; ts_lock g1 1000 || echo kept"))
        assertEquals("0", engine("command sleep 60 & echo 100 \$! > \$TSD/g1/.lock; sleep() { n=\$((n + 1)); }; n=0; ts_lock g1; echo \$n; command kill \$!"))
        assertEquals(emptyList<String>(), File(tmp, "st/ts/g1").list()!!.filter { it.endsWith(".old") })
    }

    /** The app comes back while the hotspot starts again after a sleep, and cleans up what nobody needs: not this. */
    @Test fun theAppsCleanupDuringARestart() {
        put("st/state", "starting")
        engine("fwd_need; ts_gc g1,g2")
        assertEquals("1", text("proc/net/ipv4/ip_forward"))
        assertEquals("0 b1", text("st/ip_forward.base"))
        engine("ts_net_up g1; ts_net_up g2; ts_gc g1,g2")
        assertTrue("in use", has("run/g1")); assertFalse("in ts.conf no more", has("run/g2"))
        // Between the old watchdog's end and the new start.
        put("st/state", "failed")
        engine("wake_alive() { :; }; ts_gc g1,g2")
        assertTrue(has("run/g1"))
        engine("ts_gc g1,g2")
        assertFalse(has("run/g1"))
        assertEquals("0", text("proc/net/ipv4/ip_forward"))
        assertFalse(has("st/ip_forward.base"))
    }

    /** A restart after a sleep is SegAP's own doing: like after Apply no device uses the normal upstream meanwhile. */
    @Test fun theExitStaysClosedInARestartAfterASleep() {
        put("probe.g1", "Running 1 1 100.99.0.1")
        engine("fw_setup wlan0; apply_instances")
        assertTrue(exitRule in rules())
        engine("exits_keep; net_teardown; ts_down_all")
        assertEquals("g1 100.99.0.1", text("st/wake_exits"))
        assertFalse(exitRule in rules()); assertFalse(has("st/ts/g1/route")); assertEquals(emptyList<String>(), routes())
        // Its start: closed before the upstream's rule is there, and the first passes don't open it.
        put("probe.g1", "Starting 0 0 -"); put("uptime", "1100.00 1.0"); newLog()
        engine("WAKE_RUN=1; fw_setup wlan0; ts_resume_exits; apply_upstream")
        assertTrue(at("rule add pref 21450") < at("rule add pref 21500"))
        assertEquals(listOf("60001 blackhole default metric 1000"), routes())
        put("uptime", "1110.00 1.0"); newLog()
        engine("apply_instances")
        assertTrue(has("run/g1")); assertTrue(exitRule in rules())
        assertFalse(log().any { "rule del pref 21450" in it || "route flush table 60001" in it })
        // Half a minute at most.
        put("uptime", "1131.00 1.0")
        engine("apply_instances")
        assertFalse(exitRule in rules())
        // A start by hand, and one with another exit node: as before.
        engine("net_teardown; ts_down_all; fw_setup wlan0; ts_resume_exits")
        assertFalse(exitRule in rules())
        put("st/cfg/ts.conf", "g1 100.99.0.2 1 segap-g1")
        engine("WAKE_RUN=1; ts_resume_exits")
        assertFalse(rules().any { it.startsWith("21450") })
    }

    /** The upstream interface came back under its name: its table has another number. */
    @Test fun theUpstreamRuleFollowsTheTable() {
        put("ip/up", "seth_lte9"); put("st/upstream", "seth_lte9")
        engine("ip rule add pref 21500 iif wlan0 lookup 1009; apply_upstream")
        assertEquals(listOf("21500: from all iif wlan0 lookup seth_lte9"), rules())
        newLog()
        engine("apply_upstream")
        assertEquals(emptyList<String>(), log())
    }

    /** Namespace mode as it was: its rules word for word, and nothing of main mode anywhere. */
    @Test fun namespaceModeIsUnchanged() {
        put("nsnet", ""); put("holder", ""); put("probe.g1", "Running 1 1 100.99.0.1")
        engine("fw_setup wlan0; apply_instances; ts_fw", null)
        assertEquals(
            listOf(
                "-i wlan0 -o sg+ -j RETURN", "-i sg+ -o wlan0 -j RETURN", "-o sg+ -d 198.18.0.0/16 -m state --state ESTABLISHED,RELATED -j ACCEPT",
                "-i sg+ -o sg+ -j DROP", "-i sg+ -s 198.18.0.0/16 -j ACCEPT",
            ),
            chain("sg_FWD"),
        )
        assertEquals(listOf("-i sg+ -m state --state ESTABLISHED,RELATED -j ACCEPT", "-i sg+ -j DROP"), chain("sg_IN"))
        assertEquals(listOf("-s 198.18.0.0/16 ! -o sg+ -j MASQUERADE"), chain("sg_NAT", "nat"))
        assertEquals("-i wlan0 -j mh_SRC", chain("mh_FWD").first())
        assertTrue("-i sg1 -o wlan0 -s 198.18.1.2 -d $net1 -j ACCEPT" in chain("mh_FWD"))
        assertTrue("-i wlan0 -o sg1 -s $net1 -d 198.18.1.2 -m state --state ESTABLISHED,RELATED -j ACCEPT" in chain("mh_FWD"))
        assertEquals(
            listOf("10510: to 198.18.1.0/30 lookup local_network", "21310: from all iif sg1 lookup wlan0", exitRule),
            rules().map { it.replace("from all to", "to") },
        )
        assertEquals(emptyList<String>(), rules(6))
        assertTrue(log().contains("daemon in the namespace"))
        assertFalse(log().any { "mangle" in it && "sg_" in it || "sg_OUT" in it || "9900" in it || "10505" in it || "10490" in it || "shields" in it })
        assertEquals("77", text("st/ts/g1/netready"))
        listOf("ipw", "fwkey", "noveth", "g1/uptable", "g1/addr", "g1/err").forEach { assertFalse(it, has("st/ts/$it")) }
        gone("holder")
        assertEquals("", engine("ts_down g1; ts_idle; net_teardown; left", null))
    }

    @Test fun theAppHearsTheModeAndWhyANodeCannotStart() {
        put("st/ts/g1/err", "Tailscale could not create its network interface"); put("st/ts/g1/bstate", "down")
        val block = script.substringAfter("  # Per group with an instance (ts.conf):\n").substringBefore("\n  # The access policy the firewall runs")
        val out = engine("s_state=running\n$block")
        assertEquals("TSNODE g1 down - - - -\nTSNODEERR g1 Tailscale could not create its network interface", out)
        assertTrue(script.contains("echo \"TSMODE=\$(ts_mode)\""))
        val s = EngineStatus.parse("STATE=running\nTSMODE=main\n$out")
        assertEquals("main", s.tailscaleMode)
        assertEquals("Tailscale could not create its network interface", s.tsNode("g1")!!.error)
    }
}
