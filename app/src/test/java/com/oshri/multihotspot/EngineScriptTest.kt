package com.oshri.multihotspot

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.model.HotspotConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Static checks on the root engine script (unit tests run with the app module as working directory). */
class EngineScriptTest {

    private val script = File("src/main/assets/mh_engine.sh").readText()

    /**
     * Every `while read -r id ...` loop over groups.conf must either end in a catch-all (`rest`) or name all
     * columns: in sh the last variable takes the rest of the line. A new column once leaked into the DNS option
     * and every client's DHCP failed.
     */
    @Test fun groupsConfReadersAccountForEveryColumn() {
        val columns = ConfigWriter.groupsConf(HotspotConfig.default()).lines().first().split(" ").size
        val loops = Regex("""while read -r (id [a-z_ ]+); do""").findAll(script).map { it.groupValues[1].trim().split(" ") }.toList()
        assertTrue("no groups.conf readers found", loops.isNotEmpty())
        for (vars in loops) {
            val ok = vars.last() == "rest" && vars.size <= columns + 1 || vars.size == columns
            assertTrue("loop reads $vars but groups.conf has $columns columns - end it with 'rest'", ok)
        }
    }

    @Test fun procFilesNeverReadDirectlyByTr() {
        // toybox tr loops forever on a read error from a /proc file whose process just exited.
        assertFalse(Regex("""tr [^|]*< *"?/proc/""").containsMatchIn(script))
    }

    @Test fun statusReportsConfigFingerprintOfFilesInNameOrder() {
        // Engine.writtenConfigSum() hashes the cfg files sorted by name; the engine must hash the same bytes.
        assertTrue(script.contains("""CFGSUM=${'$'}(cat ${'$'}ST/cfg/* 2>/dev/null | md5sum | cut -d' ' -f1)"""))
    }

    @Test fun noCarriageReturns() {
        assertFalse(script.contains('\r'))
    }

    @Test fun dnsOptionOnlyFromValidatedAddresses() {
        assertTrue(script.contains("""dhcp-option=net:${'$'}id,6,${'$'}d_dns"""))
        assertFalse(script.contains("""dhcp-option=net:${'$'}id,6,${'$'}dns"""))
    }

    @Test fun nsenterAlwaysEndsItsOptions() {
        // toybox nsenter keeps parsing options after the command ("sh -c" became "Unknown option 'c'").
        val calls = Regex("""nsenter -t \S+ -n( --)?""").findAll(script).toList()
        assertTrue("no nsenter calls found", calls.isNotEmpty())
        calls.forEach { assertTrue("nsenter without '--': ${it.value}", it.groupValues[1] == " --") }
    }

    @Test fun upstreamIgnoresTheTailscaleAppsVpn() {
        // Root's own route lookups follow the Tailscale app's VPN; with an exit node it covers 8.8.8.8.
        assertTrue(script.contains("ip route get 8.8.8.8 mark 0x20000"))
        assertTrue(script.contains("grep -v ' dev tun'"))
    }

    @Test fun tsConfReadersEndInCatchAll() {
        val loops = Regex("""while read -r ([xf]_g [a-z_ ]+); do""").findAll(script).map { it.groupValues[1].trim().split(" ") }.toList()
        assertTrue("no ts.conf readers found", loops.size >= 3)
        loops.forEach { assertTrue("ts.conf loop $it must end in a catch-all", it.last().endsWith("rest")) }
        // Columns: group, exit node, share subnet, hostname.
        val columns = ConfigWriter.tailscaleConf(
            HotspotConfig.default().let { c -> c.copy(groups = c.groups.map { it.copy(shareSubnet = true) }) }
        ).lines().first().split(" ").size
        loops.forEach { assertTrue("ts.conf loop $it reads more than $columns columns", it.size <= columns + 1) }
        assertFalse("old exit.conf still referenced", script.contains("exit.conf"))
    }

    @Test fun tailscaleStatusShowsOnlyTheInterfaceName() {
        // $ST/tailscale holds "<iface> <ifindex> <app-exit>"; the app expects just the name.
        assertTrue(script.contains("""echo "TAILSCALE=${'$'}(cut -d' ' -f1 ${'$'}ST/tailscale 2>/dev/null)""""))
    }

    @Test fun exitRuleSitsBetweenTailnetAndUpstream() {
        fun pref(name: String) = Regex("""^$name=(\d+)""", RegexOption.MULTILINE).find(script)!!.groupValues[1].toInt()
        assertTrue(pref("TS_PREF") < pref("EXIT_PREF"))
        assertTrue(pref("EXIT_PREF") < pref("PREF"))
        // Instance uplinks must be looked up before the hotspot's catch-all upstream rule too.
        assertTrue(pref("TS_UP_PREF") < pref("PREF"))
        // USB links: their subnets after the hotspot's (both in local_network), a phone link's tailnet rule right
        // after the groups', and its upstream rule after the hotspot's catch-all (different iif, same table).
        assertTrue(pref("LOCAL_PREF") < pref("USB_LOCAL_PREF"))
        assertTrue(pref("USB_LOCAL_PREF") < pref("USB_OIF_PREF"))
        assertTrue(pref("USB_OIF_PREF") < pref("TS_UP_PREF"))
        assertTrue(pref("TS_PREF") < pref("USB_TS_PREF"))
        assertTrue(pref("USB_TS_PREF") < pref("EXIT_PREF"))
        assertTrue(pref("PREF") < pref("USB_UP_PREF"))
    }

    @Test fun instancesForwardOnlyToPublicAddresses() {
        // An exit node can route private ranges (its LAN, subnet routes): a group must not reach them through it.
        val block = script.substringAfter("for d in ").substringBefore("; do")
        listOf("10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "198.18.0.0/15").forEach {
            assertTrue("namespace must drop $it", block.contains(it))
        }
        // ...and no MagicDNS exception: it would let any exit group enumerate the tailnet.
        assertFalse(script.contains("-d 100.100.100.100 -j ACCEPT"))
    }

    @Test fun instancesNeverReachThePhoneItself() {
        assertTrue(script.contains("-A sg_IN -i sg+ -j DROP"))
        assertTrue(script.contains("-I INPUT \$(hook_pos filter INPUT) -j sg_IN"))
    }

    /**
     * ip_forward has three owners (the hotspot, the instances, the USB links): each leaves through fwd_release,
     * which restores the value from before SegAP only when no other owner still needs forwarding.
     */
    @Test fun ipForwardIsSharedByItsOwners() {
        assertFalse("ip_forward.orig is written", Regex(""">\s*\S*ip_forward\.orig""").containsMatchIn(script))
        fun body(name: String) = script.substringAfter("\n$name() {").substringBefore("\n}\n")
        assertTrue(body("net_teardown").contains("fwd_release hotspot"))
        assertTrue(body("ts_idle").contains("fwd_release ts"))
        assertTrue(body("start").contains("fwd_need"))
        assertTrue(body("ts_net_up").contains("fwd_need"))
        assertFalse(body("start").contains("> /proc/sys/net/ipv4/ip_forward"))
    }

    @Test fun namespaceCountsAsReadyOnlyAfterACompleteSetup() {
        val up = script.substringAfter("ts_net_up() {").substringBefore("\n}\n")
        assertTrue(up.indexOf("SETUP-OK") in 0 until up.indexOf("> \$TSD/\$tu_g/netready"))
        assertTrue(script.contains("ts_ready \$tu_g \$tu_n"))
    }

    @Test fun killedWatchdogLeavesNoLocks() {
        val kill = script.substringAfter("kill_engine_procs() {").substringBefore("\n}\n")
        assertTrue(kill.contains("rm -rf \$TSD/*/.lock"))
    }

    @Test fun tailscaleAccessIgnoresOnlyTheAppsDefaultRoute() {
        assertTrue(script.contains("lookup \$a_ts suppress_prefixlength 0"))
    }

    private fun body(name: String) = script.substringAfter("\n$name() {").substringBefore("\n}\n")

    /**
     * The access policy (mh_ACL, mh_ACLIN) is checked right after the anti-spoof checks, before any of the networks'
     * own rules: in mh_FWD for both directions (also towards the networks: from the tailnet's shared-subnet nodes,
     * links, replies), in mh_IN for connections to the phone (after DHCP, which every client needs).
     */
    @Test fun accessPolicySitsRightAfterTheAntiSpoofChecks() {
        val fw = body("fw_setup")
        assertTrue(fw.contains("\$IPT -A mh_FWD -i \$IF -j mh_SRC\n  \$IPT -A mh_FWD -j mh_ACL\n  \$IPT -A mh_FWD -i \$IF -o \$IF -j mh_XG"))
        assertTrue(fw.contains("\$IPT -A mh_IN -i \$IF -p udp --dport 67 -j ACCEPT\n  \$IPT -A mh_IN -i \$IF -j mh_SRC\n  \$IPT -A mh_IN -i \$IF -j mh_ACLIN\n"))
        // NAT for networks the policy lets out: before every network's own MASQUERADE.
        assertTrue(fw.indexOf("\$IPT -t nat -A mh_NAT -j mh_ACLNAT") in 0 until fw.indexOf("-A mh_NAT -s \$net"))
        // Built once everything it is checked before is there, and part of what the watchdog checks.
        assertTrue(fw.trimEnd().endsWith("acl_build"))
        assertTrue(body("fw_hooks_ok").contains("acl_hooked"))
        // Gone with the hotspot's firewall.
        val down = body("fw_teardown")
        assertTrue(down.contains("acl_drop \"\"; acl_drop _n"))
        assertTrue(down.contains("-X mh_ACLNAT"))
        assertTrue(down.indexOf("acl_drop") > down.indexOf("for c in mh_IN mh_FWD mh_SRC mh_XG"))
    }

    /** Rebuilt into fresh chains: the new one is hooked where the old one was before the old one goes. */
    @Test fun accessPolicyIsSwappedInWhole() {
        val b = body("acl_build")
        val hook = b.indexOf("acl_hook mh_FWD \"\" mh_ACL && acl_hook mh_IN \"-i \$AIF \" mh_ACLIN")
        assertTrue(hook > 0)
        assertTrue(b.indexOf("acl_rule mh ") in 0 until hook)
        assertTrue(b.indexOf("acl_drop \"\"") > hook)
        assertTrue(b.indexOf("-E \${ab_c}_n \$ab_c") > b.indexOf("acl_drop \"\""))
        val h = body("acl_hook")
        assertTrue(h.indexOf("-I \$1 \$ah_n \$2-j \${3}_n") in 0 until h.indexOf("-D \$1 \$2-j \$3"))
        // One builder at a time (the watchdog, a client leaving, the app).
        assertTrue(b.trimStart().startsWith("AIF=\$(cfg IFACE)\n  acl_lock"))
        assertTrue(b.trimEnd().endsWith("acl_unlock"))
        assertTrue(body("kill_engine_procs").contains("rm -rf \$ST/acl.lock"))
    }

    /** A deny drops new connections only (as fw4 on the routers); an allow's replies pass whatever comes after it. */
    @Test fun accessPolicyDeniesNewConnectionsAndLetsRepliesThrough() {
        val r = body("acl_rule")
        assertTrue(r.contains("ar_j=\"-m state --state NEW -j DROP\""))
        assertTrue(r.contains("ar_j=\"-m state --state NEW -j \${ar_set}_ACLID_n\""))
        assertTrue(r.contains("-m state --state ESTABLISHED,RELATED -j ACCEPT"))
        assertFalse(r.contains("REJECT"))
        // No multiport, no ipset: phones may lack them.
        assertFalse(script.contains("-m multiport"))
        assertFalse(script.contains("-m set "))
        assertFalse(Regex("""(^|[\s;(])ipset\s""", RegexOption.MULTILINE).containsMatchIn(script))
        // The internet is everything but private, tailnet and SegAP addresses.
        val ranges = script.lines().first { it.startsWith("ACL_PRIVATE=") }
        listOf("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "198.18.0.0/15").forEach {
            assertTrue(it, ranges.contains(" $it") || ranges.contains("\"$it"))
        }
    }

    /** mh_SRC's MAC rules are the clients' byte counters (status) and a client leaving deletes all of its own. */
    @Test fun accessPolicyNeverTouchesTheAntiSpoofChain() {
        val section = script.substringAfter("# ---------------------------------------------------------------- access policy")
            .substringBefore("# ---------------------------------------------------------------- ARP pinning")
        assertTrue(section.length > 1000)
        assertFalse(Regex("""-[AIDF] mh_SRC""").containsMatchIn(section))
        assertFalse(section.contains("--mac-source \$1"))
    }

    /** Clients named as destinations follow their addresses: when one leaves at once, when one gets a lease soon. */
    @Test fun accessPolicyFollowsTheClients() {
        assertTrue(body("on_disconnect").contains("grep -q \",\$mac,\" \$ST/cfg/acl.conf 2>/dev/null && acl_build"))
        val w = body("watchdog")
        assertTrue(w.indexOf("acl_refresh") > w.indexOf("pin_leases"))
    }

    /** The USB links' part: in their own chains, after their anti-spoof checks and before every link's own rules. */
    @Test fun accessPolicyForLinksSitsBeforeTheirReachRules() {
        val b = body("usb_fw_build")
        val acl = b.indexOf("acl_usb_build")
        assertTrue(acl > b.indexOf("-j mu_SPF_n"))
        assertTrue(acl < b.indexOf("usb_fw_link"))
        assertTrue(acl < b.indexOf("-A mu_FWD_n -i \$fb_x -j DROP"))
        assertTrue(b.contains("for fb_c in mu_FWD mu_SPF mu_IN mu_OUT mu_ACL mu_ACLIN mu_ACLIA mu_ACLID; do \$IPT -E \${fb_c}_n \$fb_c; done"))
        val u = body("acl_usb_build")
        assertTrue(u.contains("-A mu_FWD_n -i \$au_x -j mu_ACL_n"))
        assertTrue(u.contains("-A mu_FWD_n -o \$au_x -j mu_ACL_n"))
        assertTrue(u.contains("-A mu_IN_n -i \$au_x -j mu_ACLIN_n"))
        assertTrue(body("usb_fw_drop").contains("for fd_c in mu_ACL mu_ACLIN mu_ACLIA mu_ACLID; do \$IPT -X \$fd_c\$1"))
        // A new share or a client's new address reaches the links' chains on the loop's next pass.
        assertTrue(body("usb_pass").contains("\$ST/cfg/acl.conf \$ST/acl.ips"))
    }

    /** Engine.kt's "acl" is one the script dispatches, and the status reports what it applied. */
    @Test fun appCallsTheAclVerb() {
        val kt = File("src/main/java/com/oshri/multihotspot/engine/Engine.kt").readText()
        assertTrue(kt.contains("} acl \${quote(cfgDir.absolutePath)}"))
        assertTrue(script.contains("\n  acl)    acl_cmd \"\$2\" ;;\n"))
        assertTrue(body("status").contains("acl_report"))
    }

    @Test fun deviceToDeviceTrafficOnlyInItsOwnChain() {
        // Replies for device-to-device flows must not be accepted by the generic ESTABLISHED rule,
        // or removing "access to other networks" wouldn't cut existing connections.
        assertTrue(script.contains("""-A mh_FWD ! -i ${'$'}IF -o ${'$'}IF -m state --state ESTABLISHED,RELATED -j ACCEPT"""))
        assertFalse(script.contains("""-A mh_FWD -o ${'$'}IF -m state --state ESTABLISHED,RELATED -j ACCEPT"""))
        assertEquals(1, Regex("""-A mh_XG -j DROP""").findAll(script).count())
    }
}
