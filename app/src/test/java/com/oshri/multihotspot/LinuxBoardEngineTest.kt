package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.rc32.ConsoleReply
import com.oshri.multihotspot.rc32.Rc32Status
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
 * The engine's side of a board that runs SegAP on Linux (mh_engine.sh, usb_linux...): which USB devices count as one,
 * what is typed at its console and how often, its leases and the firewall. The real script, run by bash against a fake
 * sysfs; the board's console is a stand-in behind two pipes that answers as in the recorded conversations
 * ([LinuxBoardTalk]). Needs bash (Git Bash on Windows): skipped without it.
 */
class LinuxBoardEngineTest {

    private lateinit var tmp: File
    private var bash: String? = null
    private val serial = "020000001001"

    @Before fun setUp() {
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        tmp = Files.createTempDirectory("linuxboard").toFile()
        val dispatcher = "\ncase \"\$1\" in\n  start)  start \"\$2\" ;;"
        val script = File("src/main/assets/mh_engine.sh").readText()
        assertTrue("dispatcher not found", script.contains(dispatcher))
        File(tmp, "mh_engine.sh").writeText(
            script.replace("\nST=/data/adb/multihotspot\n", "\nST=${path("st")}\n")
                .replace(dispatcher, "\n[ \"\$1\" = __test ] && { . \"\$2\"; exit \$?; }$dispatcher"),
        )
        File(tmp, "st/usb/cfg").mkdirs()
        // dev <bus name> <vendor> <product id> <serial> <manufacturer> <product> <devnum> [<tty> <iface> <ifindex> <mac>]
        File(tmp, "sysfs.sh").writeText(
            """
            mk() { mkdir -p "${'$'}(dirname "${'$'}1")"; printf '%s\n' "${'$'}2" > "${'$'}1"; }
            dev() { d=${'$'}SYS/bus/usb/devices/${'$'}1; mk ${'$'}d/idVendor ${'$'}2; mk ${'$'}d/idProduct ${'$'}3; mk ${'$'}d/serial "${'$'}4"
              [ "${'$'}5" = none ] || mk ${'$'}d/manufacturer "${'$'}5"; mk ${'$'}d/product "${'$'}6"; mk ${'$'}d/devnum ${'$'}7; mk ${'$'}d/bcdDevice 0200
              [ -z "${'$'}8" ] || mkdir -p "${'$'}d/${'$'}1:1.0/tty/${'$'}8"
              [ -z "${'$'}9" ] || { mk "${'$'}d/${'$'}1:1.2/net/${'$'}9/ifindex" ${'$'}{10}; mk "${'$'}d/${'$'}1:1.2/net/${'$'}9/address" ${'$'}{11}; mk ${'$'}SYS/class/net/${'$'}9/ifindex ${'$'}{10}; }
              return 0; }
            board() { dev 1-1 1d6b 0104 $serial SegAP "SegAP USB port" "${'$'}1" ttyACM0 usb0 31 02:00:00:00:30:01; }
            """.trimIndent() + "\n",
        )
    }

    @After fun tearDown() {
        if (::tmp.isInitialized) tmp.deleteRecursively()
    }

    private fun path(name: String) = tmp.absolutePath.replace('\\', '/') + "/$name"

    /** Runs [code] with the script's functions and the fake sysfs's; its output. */
    private fun sh(code: String): String {
        File(tmp, "cmd.sh").writeText(". ${path("sysfs.sh")}\n${code.trimIndent()}\n")
        val pb = ProcessBuilder(bash, "mh_engine.sh", "__test", path("cmd.sh")).redirectErrorStream(true).directory(tmp)
        pb.environment()["MH_SYS"] = path("sys")
        pb.environment()["MH_PROCSYS"] = path("procsys")
        val f = File(tmp, "out.txt")
        val p = pb.redirectOutput(f).start()
        val done = p.waitFor(90, TimeUnit.SECONDS)
        if (!done) p.destroyForcibly()
        assertTrue("bash timed out: $code\n${f.readText()}", done)
        return f.readText().replace("\r", "")
    }

    @Test fun onlyABoardWithTheMakerSegapIsFound() {
        val out = sh(
            """
            board 7
            dev 1-2 1d6b 0104 020000001002 "Linux Foundation" "Multifunction Composite Gadget" 8 ttyACM1 usb1 32 02:00:00:00:30:02
            dev 1-3 1d6b 0104 020000001003 SegAP "Board rescue link" 9 ttyACM2 usb2 33 02:00:00:00:30:03
            dev 1-4 1d6b 0104 020000001004 segap "SegAP USB port" 10 ttyACM3 usb3 34 02:00:00:00:30:04
            dev 1-5 1d6b 0104 020000001005 "SegAP Ltd" "SegAP USB port" 11 ttyACM4
            dev 1-6 1d6b 0104 020000001006 " SegAP" "SegAP USB port" 12 ttyACM5
            dev 1-7 1d6b 0104 020000001007 none "SegAP USB port" 13 ttyACM6
            dev 1-8 1d6b 0002 020000001008 SegAP "SegAP USB port" 14 ttyACM7
            dev 1-9 303a 4071 02:00:00:00:10:09 SegAP HaLowRouter 15 ttyACM8 usb8 38 02:00:00:00:30:09
            usb_status
            """,
        )
        // An RC32's line is as it always was; a board's has its plug-in at the end.
        assertEquals(
            listOf("USB=0", "USBDEV $serial usb0 02:00:00:00:30:01 - 0104 ttyACM0 1-1.7", "USBDEV 020000001009 usb8 02:00:00:00:30:09 2.0.0 4071 ttyACM8"),
            out.trim().lines(),
        )
        val s = UsbStatus.parse(out)
        val d = s.device(serial)!!
        assertTrue(d.linux)
        assertTrue(d.networking)
        assertNull(d.fw)
        assertEquals("1-1.7", d.plug)
        assertFalse(s.device("020000001009")!!.linux)
        // The console verb doesn't know any of the others either.
        listOf("020000001002", "020000001003", "020000001004", "020000001007").forEach {
            assertTrue(sh("(usb_console $it status)").contains("ERROR: no console for $it"))
        }
    }

    /**
     * The stand-in board: reads what the engine types from the pipe "to" (kept in "typed") and answers into "from". An
     * empty line gets no answer, as on the board.
     */
    private fun board(answers: List<Pair<String, List<String>>>, then: String): String {
        val replies = File(tmp, "replies").apply { deleteRecursively(); mkdirs() }
        answers.forEachIndexed { i, (_, lines) -> File(replies, "${i + 1}").writeText(lines.joinToString("") { it + "\r\n" }) }
        return sh(
            """
            mkfifo from to 2>/dev/null
            exec 5<>from 6<>to
            ( n=0; while IFS= read -r l <&6; do printf '%s\n' "${'$'}l" >> typed; [ -n "${'$'}l" ] || continue
                n=${'$'}((n + 1)); [ -f replies/${'$'}n ] && cat replies/${'$'}n >&5; done ) >/dev/null 2>&1 &
            b=${'$'}!
            timeout() { shift; "${'$'}@"; }   # (a busy PC takes seconds to start a program)
            ask() { usb_linux_console $serial ttyACM0 "${'$'}1" "${'$'}2" 3<&5 4>&6; }
            $then
            kill ${'$'}b
            """.trimIndent(),
        )
    }

    private fun typed() = File(tmp, "typed").takeIf { it.exists() }?.readLines().orEmpty().filter { it.isNotEmpty() }

    @Test fun aRecordedConversationOverTheEnginesConsole() {
        sh("board 7")
        val talk = LinuxBoardTalk.read("off-to-lan")
        val out = board(talk, talk.joinToString("\n") { (q, _) -> "ask 1-1.7 '$q'; echo NEXT" })
        assertEquals(talk.map { it.first }, typed())
        val replies = out.split("NEXT").map { ConsoleReply.parse(it) }
        assertEquals("off", Rc32Status.parse(replies[0].json!!)!!.usbMode)
        assertEquals("OK saved, rebooting", replies[2].result)
        assertEquals("lan", Rc32Status.parse(replies[3].json!!)!!.usbMode)
        assertFalse("nothing to hold against it", File(tmp, "st/usb/asked.$serial").exists())
    }

    @Test fun aLoginPromptIsAskedThreeTimesPerPlugIn() {
        sh("board 7")
        val prompt = LinuxBoardTalk.read("login-prompt").single()
        val same = List(8) { prompt }
        val out = board(same, List(4) { "ask 1-1.7 status; echo NEXT" }.joinToString("\n"))
        val replies = out.split("NEXT").map { ConsoleReply.parse(it) }
        assertEquals(List(3) { "status" }, typed())
        assertTrue(replies[0].loginPrompt)
        assertNull(replies[0].json)
        assertTrue(replies[3].failure!!, replies[3].failure!!.contains("login prompt"))
        // The next engine call (another app process) keeps the count; plugged in again, it is asked again.
        board(same, "ask 1-1.7 status")
        assertEquals(3, typed().size)
        sh("board 8")
        board(same, "ask 1-1.8 status")
        assertEquals(List(4) { "status" }, typed())
        // Once SegAP answers, all is forgotten.
        board(LinuxBoardTalk.read("lan"), "ask 1-1.8 status")
        assertFalse(File(tmp, "st/usb/asked.$serial").exists())
    }

    @Test fun nothingIsTypedWhenTheNameIsAnotherDevicesNow() {
        // Between the look and the open, another device took ttyACM0.
        sh("board 7; mv \$SYS/bus/usb/devices/1-1/1-1:1.0/tty/ttyACM0 \$SYS/bus/usb/devices/1-1/1-1:1.0/tty/ttyACM9")
        val out = board(LinuxBoardTalk.read("lan"), "ask 1-1.7 status")
        assertEquals("ERROR: no console for $serial", out.trim())
        assertEquals(emptyList<String>(), typed())
    }

    @Test fun oldTextIsNoAnswer() {
        sh("board 7")
        // What an earlier, interrupted question left in the port.
        val out = board(listOf("config set {}" to listOf("OK saved, applied")), "printf '{\"sys\":{}}\\r\\nERR old\\r\\n' >&5; sleep 0.2; ask 1-1.7 'config set {}'")
        val r = ConsoleReply.parse(out)
        assertEquals("OK saved, applied", r.result)
        assertNull(r.json)
    }

    /** usb_dhcp_event for a link on usb0, as udhcpc's script calls it; what the engine kept and did. */
    private fun lease(env: String): String = sh(
        """
        board 7
        usb_scan > ${'$'}UST/devs
        printf 'APP 10234\nNETS -\nLINK u1 rc32 $serial - - - - 0 0 0 0 - - -\n' > ${'$'}UST/cfg/usb.conf
        echo 0 > ${'$'}UST/slot.u1; echo "starting usb0 31 - - - - 61000 -" > ${'$'}UST/link.u1
        ip() { echo "ip ${'$'}*"; [ "${'$'}2" != del ]; }   # (nothing to delete: the script deletes until that fails)
        interface=usb0 $env
        usb_dhcp_event u1 bound
        cat ${'$'}UST/lease.u1 2>/dev/null | sed 's/^/LEASE /'
        """,
    )

    @Test fun leases() {
        assertTrue(lease("ip=192.168.198.100 mask=24 router=192.168.198.1 serverid=192.168.198.1 dns=192.168.198.1")
            .contains("LEASE 192.168.198.100 24 192.168.198.0/24 192.168.198.1 192.168.198.1"))
        // "Offer the default gateway" is off on the board: it is still the router of the link.
        assertTrue(lease("ip=192.168.198.100 mask=24 router= serverid=192.168.198.1 dns=")
            .contains("LEASE 192.168.198.100 24 192.168.198.0/24 192.168.198.1 -"))
    }

    @Test fun theLeaseOfABoardInOffIsNotUsed() {
        val out = lease("ip=10.55.0.2 mask=28 router= serverid=10.55.0.1 dns=")
        assertFalse(out, out.contains("LEASE"))
        assertFalse(out, out.contains("ip addr replace"))
    }

    /** A new LAN interface: Android looks at it anew once the firewall is there, not before (and only at an ethN one). */
    @Test fun androidLooksAtItsNetworkOnlyBehindTheFirewall() {
        fun pass(iface: String, mode: String) = sh(
            """
            dev 1-1 1d6b 0104 $serial SegAP "SegAP USB port" 7 ttyACM0 $iface 31 02:00:00:00:30:01
            mkdir -p ${'$'}PROCSYS/net/ipv6/conf/$iface ${'$'}PROCSYS/net/ipv4/conf/$iface
            printf 'APP 10234\nNETS -\nLINK u1 $mode $serial 10.48.1.1 24 10.48.1.0/24 10.48.1.2 0 0 0 0 - - -\n' > ${'$'}UST/cfg/usb.conf
            ip() { echo "ip ${'$'}*"; case "${'$'}*" in *" del"*) return 1 ;; esac; }
            ipt() { echo "iptables ${'$'}*"; case "${'$'}*" in *"-D "*) return 1 ;; esac; }; IPT=ipt
            usb_busybox() { echo dhcp; }
            dhcp() { echo "CLIENT ${'$'}*" >> ${'$'}UST/dhcp.log; }
            look() { wait; sed 's/^/STATE /' ${'$'}UST/link.u1; cat ${'$'}UST/dhcp.log; }
            usb_pass; look; echo SECOND; usb_pass; look
            """,
        ).split("SECOND").also { sh("rm -rf ${'$'}SYS ${'$'}UST/applied.* ${'$'}UST/link.* ${'$'}UST/devs* ${'$'}UST/dhcp.log") }
        val (first, second) = pass("eth7", "rc32")
        val down = first.indexOf("ip link set eth7 down")
        assertTrue(first, down > first.indexOf("iptables -I OUTPUT 1 -j mu_OUT_n") && first.contains("iptables -I OUTPUT 1 -j mu_OUT_n"))
        assertTrue(first.indexOf("ip link set eth7 up", down) > down)
        assertFalse(second, second.contains("eth7 down"))
        // The routes of a lease that came before it went down would be gone: the DHCP client starts after that.
        assertTrue(first, first.contains("STATE starting eth7 31 ") && !first.contains("CLIENT"))
        assertTrue(second, second.contains("CLIENT udhcpc -i eth7 "))
        assertTrue(pass("usb0", "rc32")[0].contains("CLIENT udhcpc -i usb0 "))
        assertFalse(pass("usb0", "rc32")[0].contains("usb0 down"))
        assertFalse(pass("eth7", "phone")[0].contains("eth7 down"))
    }

    /** The routes stay as they are while nothing changes, and come back when something took them away. */
    @Test fun routesAreSetUpAgainOnlyWhenTheyAreGone() {
        fun routes(remote: String, nets: String) = sh(
            """
            printf '$nets' > ${'$'}UST/nets; U_NETSF=${'$'}UST/nets; ln_mode=rc32; rm -f ${'$'}UST/rkey.u1 ${'$'}UST/routes.u1
            ip() { case "${'$'}*" in
                "route show table "*) [ "${'$'}lost" = routes ] || echo "192.168.198.0/24 scope link" ;;
                rule) [ "${'$'}lost" = rules ] || echo "10520:	from all to 192.168.198.0/24 lookup local_network" ;;
                *) echo "ip ${'$'}*"; case "${'$'}*" in *" del "*) return 1 ;; esac ;;
              esac; }
            for lost in no no routes no rules; do usb_routes u1 usb0 192.168.198.100 192.168.198.0/24 192.168.198.1 $remote 61000; echo NEXT; done
            """,
        ).split("NEXT\n")
        for (remote in listOf("-", "10.193.0.0/24")) {
            val r = routes(remote, "")
            assertTrue(r[0], r[0].contains("ip route flush table 61000"))
            assertEquals("nothing changed", "", r[1])
            assertTrue(r[2], r[2].contains("ip route replace 192.168.198.0/24 dev usb0 table local_network"))
            assertEquals("", r[3])
            assertTrue(r[4], r[4].contains("ip rule add pref 10520 to 192.168.198.0/24 lookup local_network"))
        }
        // Its subnet is the phone's Wi-Fi, too: only its own table has it.
        val clash = routes("-", "192.168.198.0/24 if:wlan0\\n")
        assertFalse(clash[0], clash[0].contains("local_network"))
        assertEquals("", clash[1])
        assertTrue(clash[2], clash[2].contains("ip route replace 192.168.198.0/24 dev usb0 src 192.168.198.100 table 61000"))
    }

    /** A board that leaves right before its console is opened: nothing makes a plain file in the place of its device. */
    @Test fun theConsoleIsNeverCreated() {
        val body = File("src/main/assets/mh_engine.sh").readText().replace("\r", "").substringAfter("\nusb_console() {").substringBefore("\n}\n")
        assertTrue(body.contains("3</dev/\$co_t 4>/proc/self/fd/3"))
        assertFalse(body.contains("<>/dev/"))
        assertTrue(body.contains("[ -c \"\$2\" ] && printf"))
    }

    @Test fun otherAppsReachTheBoardButNotTheInternetThroughIt() {
        fun rules(oth: Int, id: String = "0104") = sh(
            """
            board 7
            [ $id = 0104 ] || { mk ${'$'}SYS/bus/usb/devices/1-1/idVendor 303a; mk ${'$'}SYS/bus/usb/devices/1-1/idProduct 4071; }
            usb_scan > ${'$'}UST/devs
            printf 'APP 10234\nNETS -\nLINK u1 rc32 $serial - - - - 0 0 0 $oth 10.193.0.0/24 - -\n' > ${'$'}UST/cfg/usb.conf
            echo "up usb0 31 192.168.198.100 192.168.198.1 24 - 61000 -" > ${'$'}UST/link.u1
            echo "192.168.198.100 24 192.168.198.0/24 192.168.198.1 -" > ${'$'}UST/lease.u1
            ipt() { echo "${'$'}*"; case "${'$'}*" in *"-D "*) return 1 ;; esac; }; IPT=ipt
            usb_fw_build
            """,
        ).lines().filter { it.startsWith("-A mu_OUT_n -o") }
        val closed = listOf(
            "-A mu_OUT_n -o usb0 -m owner --uid-owner 0 -j RETURN", "-A mu_OUT_n -o usb0 -m owner --uid-owner 10234 -j RETURN",
            "-A mu_OUT_n -o usb0 -p tcp --syn -j REJECT --reject-with tcp-reset",
        )
        assertEquals(closed, rules(0))
        assertEquals(listOf("-A mu_OUT_n -o usb0 -d 192.168.198.0/24 -j RETURN", "-A mu_OUT_n -o usb0 -d 10.193.0.0/24 -j RETURN") + closed, rules(1))
        // An RC32: as it always was.
        assertEquals(closed, rules(0, "4071"))
        assertEquals(emptyList<String>(), rules(1, "4071"))
    }
}
