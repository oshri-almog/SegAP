package com.oshri.multihotspot

import com.oshri.multihotspot.AclSamples.PHONE
import com.oshri.multihotspot.AclSamples.PRINTER
import com.oshri.multihotspot.AclSamples.TV
import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.model.active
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
 * The access policy as the engine applies it: the app's own acl.conf (AclSamples) fed to the real script, run by bash
 * with a fake iptables (src/test/resources/fake-iptables.sh, sourced: it keeps every chain as a file of rules), and
 * the exact rules it ends up with. Needs bash (Git Bash on Windows): skipped without it. Slow there (every fork
 * counts), so each test runs the engine only a few times.
 */
class AclEngineTest {

    private val script = File("src/main/assets/mh_engine.sh").readText()
    private val c = AclSamples.withAcl.active()
    private lateinit var tmp: File
    private lateinit var copy: File
    private lateinit var st: File
    private var bash: String? = null

    @Before fun setUp() {
        // Not the Windows WSL launchers (System32, WindowsApps): they would look for the files inside Linux.
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        tmp = Files.createTempDirectory("aclengine").toFile()
        st = File(tmp, "st")
        val root = tmp.absolutePath.replace('\\', '/')
        // A test entry point before the dispatcher: "__test '<shell code>'" runs it with the script's functions.
        val dispatcher = "\ncase \"\$1\" in\n  start)  start \"\$2\" ;;"
        assertTrue("dispatcher not found", script.contains(dispatcher))
        val text = script.replace("\nST=/data/adb/multihotspot\n", "\nST=$root/st\n")
            .replace(dispatcher, "\n[ \"\$1\" = __test ] && { eval \"\$2\"; exit \$?; }$dispatcher")
        copy = File(tmp, "mh_engine.sh").apply { writeText(text) }
        File(tmp, "fake.sh").writeText(File("src/test/resources/fake-iptables.sh").readText())
        File(tmp, "ipt").mkdirs()
        // The hotspot as the app starts it: its config files, two clients (the phone has a lease, the TV not yet).
        File(st, "cfg").mkdirs()
        File(st, "ts").mkdirs()
        File(st, "cfg/engine.conf").writeText(ConfigWriter.engineConf(c))
        File(st, "cfg/groups.conf").writeText(ConfigWriter.groupsConf(c))
        File(st, "cfg/static.conf").writeText(ConfigWriter.staticConf(c))
        File(st, "cfg/ts.conf").writeText(ConfigWriter.tailscaleConf(c))
        File(st, "cfg/acl.conf").writeText(ConfigWriter.aclConf(c)!!)
        File(st, "connected").writeText("$PHONE g1 1765300000\n$TV g1 1765300100\n")
        File(st, "dnsmasq.leases").writeText("1765343200 $PHONE 192.168.10.120 phone *\n")
        File(st, "state").writeText("running\n")
    }

    @After fun tearDown() {
        if (::tmp.isInitialized) tmp.deleteRecursively()
    }

    /** Runs [code] in bash in the test's directory; (exit code, output). From a file: see UsbContractTest.sh. */
    private fun sh(code: String): Pair<Int, String> {
        val f = File(tmp, "cmd.sh").apply { writeText(code + "\n") }
        val pb = ProcessBuilder(bash, f.name).redirectErrorStream(true).directory(tmp)
        pb.environment()["COPY"] = copy.absolutePath.replace('\\', '/')
        // (Git Bash has no /proc/self/ns: the engine would take it for a kernel without namespaces. That: TsMainEngineTest.)
        pb.environment()["MH_TSMODE"] = "ns"
        val p = pb.start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash timed out: $code", p.waitFor(120, TimeUnit.SECONDS))
        return p.exitValue() to out.replace("\r", "")
    }

    /** Shell code in the script's context, with the fake iptables in place of the real one. */
    private fun engine(code: String): Pair<Int, String> {
        val full = ". ./fake.sh; $code"
        return sh("export FAKE_IPT=\"\$(pwd)/ipt\"; sh \"\$COPY\" __test '" + full.replace("'", "'\\''") + "'")
    }

    private fun chain(name: String, table: String = "filter"): List<String> =
        File(tmp, "ipt/$table/$name").takeIf { it.exists() }?.readLines() ?: emptyList()

    private fun chains(table: String = "filter"): Set<String> = File(tmp, "ipt/$table").list()?.toSet() ?: emptySet()

    private val log: List<String> get() = File(tmp, "ipt/log").readLines()

    private val hotspotRules = listOf(
        // r1: Guest may print (the printer's fixed IP), and the printer's replies.
        "-i swlan0 -s 192.168.20.0/24 -o swlan0 -d 192.168.10.50/32 -p tcp --dport 631 -j ACCEPT",
        "-i swlan0 -s 192.168.20.0/24 -o swlan0 -d 192.168.10.50/32 -p tcp --dport 9100 -j ACCEPT",
        "-i swlan0 -s 192.168.10.50/32 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
        // r2: a port range, tcp and udp, to the phone's current lease.
        "-i swlan0 -s 192.168.20.0/24 -o swlan0 -d 192.168.10.120/32 -p tcp --dport 8000:8100 -j ACCEPT",
        "-i swlan0 -s 192.168.10.120/32 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
        "-i swlan0 -s 192.168.20.0/24 -o swlan0 -d 192.168.10.120/32 -p udp --dport 8000:8100 -j ACCEPT",
        "-i swlan0 -s 192.168.10.120/32 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
        // r3: no mail out to the internet (new connections only; private destinations RETURN in mh_ACLID).
        "-i swlan0 -s 192.168.10.0/24 ! -o swlan0 -p tcp --dport 25 -m state --state NEW -j mh_ACLID",
        // r4: Guest not into the tailnet.
        "-i swlan0 -s 192.168.20.0/24 -o tun+ -d 100.64.0.0/10 -m state --state NEW -j DROP",
        // r5: from the tailnet into Home through Home's own node (slot 1).
        "-i sg1 -s 198.18.1.2 -o swlan0 -d 192.168.10.0/24 -p tcp --dport 22 -j ACCEPT",
        "-i swlan0 -s 192.168.10.0/24 -o sg1 -d 198.18.1.2 -m state --state ESTABLISHED,RELATED -j ACCEPT",
        // r7: Guest's DNS to 8.8.8.8 (Guest has no internet of its own).
        "-i swlan0 -s 192.168.20.0/24 -d 8.8.8.8/32 -p udp --dport 53 -j ACCEPT",
        "-s 8.8.8.8/32 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
        // r8: the phone, by its MAC, may not ping Guest.
        "-i swlan0 -s 192.168.10.0/24 -m mac --mac-source $PHONE -o swlan0 -d 192.168.20.0/24 -p icmp -m state --state NEW -j DROP",
    )

    private fun privateFirst(target: String) = listOf("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "198.18.0.0/15")
        .map { "-d $it -j RETURN" } + "-j $target"

    @Test fun theHotspotsFirewallRunsTheShare() {
        engine("fw_setup swlan0").also { assertEquals(it.second, 0, it.first) }
        // Right after the anti-spoof checks.
        assertEquals(listOf("-i swlan0 -j mh_SRC", "-j mh_ACL", "-i swlan0 -o swlan0 -j mh_XG"), chain("mh_FWD").take(3))
        assertEquals(
            listOf("-i swlan0 -p udp --dport 67 -j ACCEPT", "-i swlan0 -j mh_SRC", "-i swlan0 -j mh_ACLIN", "-i swlan0 -p icmp -j ACCEPT"),
            chain("mh_IN").take(4),
        )
        assertEquals(hotspotRules, chain("mh_ACL"))
        // r6: Guest's DNS to the phone itself.
        assertEquals(listOf("-i swlan0 -s 192.168.20.0/24 -p udp --dport 53 -j ACCEPT"), chain("mh_ACLIN"))
        assertEquals(privateFirst("ACCEPT"), chain("mh_ACLIA"))
        assertEquals(privateFirst("DROP"), chain("mh_ACLID"))
        // Guest goes out to 8.8.8.8 though its own settings keep it in: NAT, ahead of the networks' own.
        assertEquals("-j mh_ACLNAT", chain("mh_NAT", "nat").first())
        assertEquals(listOf("-s 192.168.20.0/24 ! -o swlan0 -j MASQUERADE"), chain("mh_ACLNAT", "nat"))
        // Nothing half-built left; no rule in the anti-spoof chain.
        assertFalse(chains().toString(), chains().any { it.endsWith("_n") })
        assertEquals(emptyList<String>(), chain("mh_SRC").filter { it != "-j DROP" })
        assertEquals("REV 7.3f2a\nSKIP r10: no fixed IP or lease for $TV yet\n", File(st, "acl.result").readText())
        assertEquals("$PRINTER 192.168.10.50\n$PHONE 192.168.10.120\n", File(st, "acl.ips").readText())

        // The TV got its lease: the watchdog's next pass adds its rule.
        File(st, "dnsmasq.leases").appendText("1765343300 $TV 192.168.10.130 tv *\n")
        engine("acl_refresh; acl_report").also { assertEquals(it.second, 0, it.first); assertEquals("ACL_REV=7.3f2a\n", it.second) }
        assertEquals(
            hotspotRules + listOf(
                "-i swlan0 -s 192.168.20.0/24 -o swlan0 -d 192.168.10.130/32 -j ACCEPT",
                "-i swlan0 -s 192.168.10.130/32 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
            ),
            chain("mh_ACL"),
        )

        // A new share from the server ("mh_engine.sh acl <dir>"): swapped in whole, where the old one was.
        File(tmp, "in").mkdirs()
        File(tmp, "in/acl.conf").writeText("REV 8.aaaa\nR r1 deny tcp 22 group,g2,192.168.20.0/24 self\n")
        File(tmp, "ipt/log").writeText("")
        engine("acl_cmd \"\$(pwd)/in\"").also { assertEquals(it.second, 0, it.first); assertEquals("ACL_REV=8.aaaa\nOK\n", it.second) }
        assertEquals(listOf("-i swlan0 -s 192.168.20.0/24 -p tcp --dport 22 -m state --state NEW -j DROP"), chain("mh_ACLIN"))
        assertEquals(emptyList<String>(), chain("mh_ACL"))
        assertEquals(emptyList<String>(), chain("mh_ACLNAT", "nat"))
        assertEquals(listOf("-i swlan0 -j mh_SRC", "-j mh_ACL", "-i swlan0 -o swlan0 -j mh_XG"), chain("mh_FWD").take(3))
        assertEquals("-i swlan0 -j mh_ACLIN", chain("mh_IN")[2])
        val l = log
        fun at(line: String) = l.indexOf("-t filter $line").also { assertTrue("$line not in\n${l.joinToString("\n")}", it >= 0) }
        // The new chain is in place before the old one goes, and takes its name last.
        assertTrue(at("-I mh_FWD 2 -j mh_ACL_n") < at("-D mh_FWD -j mh_ACL"))
        assertTrue(at("-I mh_IN 3 -i swlan0 -j mh_ACLIN_n") < at("-D mh_IN -i swlan0 -j mh_ACLIN"))
        assertTrue(at("-D mh_FWD -j mh_ACL") < at("-X mh_ACL"))
        assertTrue(at("-X mh_ACL") < at("-E mh_ACL_n mh_ACL"))
        assertTrue(at("-A mh_ACLIN_n -i swlan0 -s 192.168.20.0/24 -p tcp --dport 22 -m state --state NEW -j DROP") < at("-I mh_FWD 2 -j mh_ACL_n"))
        assertEquals("8.aaaa", File(st, "cfg/acl.conf").readLines().first().removePrefix("REV "))

        // No share any more: the chains stay, empty.
        File(tmp, "in/acl.conf").delete()
        engine("acl_cmd \"\$(pwd)/in\"").also { assertEquals(it.second, 0, it.first); assertEquals("OK\n", it.second) }
        assertFalse(File(st, "cfg/acl.conf").exists())
        assertEquals(emptyList<String>(), chain("mh_ACL") + chain("mh_ACLIN"))
        assertEquals(listOf("-j mh_ACL"), chain("mh_FWD").filter { it.contains("mh_ACL") })
        assertEquals("", File(st, "acl.result").readText())
    }

    /** The watchdog and a client that leaves build at the same time, where "mkdir" answers 0 for what is there (Android 12). */
    @Test fun twoBuildsAtOnce() {
        val mkdir = "mkdir() { command mkdir \"\$@\"; return 0; }"
        engine("$mkdir; fw_setup swlan0").also { assertEquals(it.second, 0, it.first) }
        // (Builds are slow here: more time for the one that waits.)
        engine("$mkdir; sleep() { command sleep 1; }; acl_build & acl_build & command sleep 0.3; acl_build & wait")
        assertEquals(hotspotRules, chain("mh_ACL"))
        assertEquals(privateFirst("DROP"), chain("mh_ACLID"))
        assertEquals(listOf("-j mh_ACL"), chain("mh_FWD").filter { it.contains("mh_ACL") })
        assertEquals(listOf("-i swlan0 -j mh_ACLIN"), chain("mh_IN").filter { it.contains("mh_ACL") })
        assertFalse(chains().toString(), chains().any { it.endsWith("_n") })
        assertEquals(emptyList<String>(), st.list()!!.filter { it.startsWith("acl.lock") })
        // Held; left by a process that was killed; by an engine from before (a directory).
        val count = "sleep() { n=\$((n + 1)); }; n=0; acl_lock; echo \$n; acl_unlock"
        assertEquals("149\n", engine("acl_lock; $count").second)
        assertEquals("0\n", engine("( acl_lock ); $count").second)
        assertEquals("0\n", engine("mkdir \$ST/acl.lock; $count").second)
        assertEquals(emptyList<String>(), st.list()!!.filter { it.startsWith("acl.lock") })
        // ...by one that was killed while it removed a dead one.
        assertEquals("1\n", engine("( acl_lock; lock_take \$ST/acl.lock.old ); $count").second)
        // One that is too slow: of those who have waited for it only one gets the lock, and the slow one doesn't take it away.
        val slow = "( acl_lock; command sleep 12; acl_unlock ) & command sleep 1; sleep() { command sleep 0.02; }; " +
            "for i in 1 2 3; do ( acl_lock; [ ! -e \$ST/in ] || echo two; : > \$ST/in; command sleep 3; rm \$ST/in; acl_unlock; echo one ) & done; wait"
        assertEquals("one\none\none\n", engine(slow).second)
        assertEquals(emptyList<String>(), st.list()!!.filter { it.startsWith("acl.lock") })
    }

    @Test fun usbLinksGetTheirPartInTheirOwnChains() {
        // One phone-is-the-router link, up on usb0; the hotspot runs (its anti-spoof chain exists) and its last build
        // found the phone's address.
        File(st, "usb/cfg").mkdirs()
        File(st, "usb/cfg/usb.conf").writeText(ConfigWriter.usbConf(c.usbLinks, c.groups, 10234)!!)
        File(st, "usb/link.u1").writeText("up usb0 21 10.48.1.1 10.48.1.2 24 - - -\n")
        File(st, "usb/devs").writeText("A1B2C3D4E5F6 usb0 21 f6:00:00:00:00:01 1.5.0 4071 ttyACM0\n")
        File(st, "acl.ips").writeText("$PHONE 192.168.10.120\n")
        engine("iptables -N mh_SRC; usb_fw_build").also { assertEquals(it.second, 0, it.first) }
        // After both anti-spoof checks, before the link's own rules.
        assertEquals(
            listOf("-i swlan0 -o usb0 -j mh_SRC", "-i usb0 -j mu_SPF", "-i usb0 -j mu_ACL", "-o usb0 -j mu_ACL"),
            chain("mu_FWD").take(4),
        )
        assertEquals("-i usb0 -j mu_ACLIN", chain("mu_IN").first())
        assertEquals(
            listOf(
                // r7 (an address that may be behind a link).
                "-i swlan0 -s 192.168.20.0/24 -d 8.8.8.8/32 -p udp --dport 53 -j ACCEPT",
                "-s 8.8.8.8/32 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
                // r11: Guest to the link's subnet and the network behind the board, port 80.
                "-i swlan0 -s 192.168.20.0/24 -o usb0 -d 10.48.1.0/24 -p tcp --dport 80 -j ACCEPT",
                "-i usb0 -s 10.48.1.0/24 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
                "-i swlan0 -s 192.168.20.0/24 -o usb0 -d 10.60.0.0/16 -p tcp --dport 80 -j ACCEPT",
                "-i usb0 -s 10.60.0.0/16 -o swlan0 -d 192.168.20.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
                // r12: the link's side not to the internet.
                "-i usb0 -s 10.48.1.0/24 -m state --state NEW -j mu_ACLID",
                "-i usb0 -s 10.60.0.0/16 -m state --state NEW -j mu_ACLID",
                // r16: the link to the phone's address (the hotspot's last build).
                "-i usb0 -s 10.48.1.0/24 -o swlan0 -d 192.168.10.120/32 -p tcp --dport 443 -j ACCEPT",
                "-i swlan0 -s 192.168.10.120/32 -o usb0 -d 10.48.1.0/24 -m state --state ESTABLISHED,RELATED -j ACCEPT",
                "-i usb0 -s 10.60.0.0/16 -o swlan0 -d 192.168.10.120/32 -p tcp --dport 443 -j ACCEPT",
                "-i swlan0 -s 192.168.10.120/32 -o usb0 -d 10.60.0.0/16 -m state --state ESTABLISHED,RELATED -j ACCEPT",
            ),
            chain("mu_ACL"),
        )
        // r13: the network behind the board may SSH into the phone.
        assertEquals(listOf("-i usb0 -s 10.60.0.0/16 -p tcp --dport 22 -j ACCEPT"), chain("mu_ACLIN"))
        assertEquals(privateFirst("DROP"), chain("mu_ACLID"))
        assertFalse(chains().toString(), chains().any { it.endsWith("_n") })
        assertEquals("", File(st, "usb/acl.result").readText())
    }
}
