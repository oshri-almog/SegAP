package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.netmap.MapKind
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.rc32.ConsoleReply
import com.oshri.multihotspot.rc32.LinuxBoard
import com.oshri.multihotspot.rc32.LinuxBoard.CertTrust
import com.oshri.multihotspot.rc32.LinuxBoard.Outcome
import com.oshri.multihotspot.rc32.LinuxBoardState
import com.oshri.multihotspot.rc32.LinuxBoardStore
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.UsbOps
import com.oshri.multihotspot.ui.UsbAction
import com.oshri.multihotspot.ui.boardLine
import com.oshri.multihotspot.ui.boardPageProblem
import com.oshri.multihotspot.ui.boardStale
import com.oshri.multihotspot.ui.boardWebAllowed
import com.oshri.multihotspot.ui.deviceText
import com.oshri.multihotspot.ui.linuxActionLabel
import com.oshri.multihotspot.ui.linuxLinkLine
import com.oshri.multihotspot.widget.widgetRows
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/**
 * A board that runs SegAP itself on the phone's USB: what the app types at its console (against the conversations the
 * routers are tested with, [LinuxBoardTalk]), how the link follows a change of role and its return, and what the
 * screens, the map and the widget say.
 */
class LinuxBoardTest {

    private val serial = "020000001001"
    private val lanLink = UsbLink(id = "u1", name = "Barn", serial = serial, mode = UsbLinkMode.RC32_ROUTER, gateway = "10.48.1.1", peerIp = "10.48.1.2")
    private val wanLink = lanLink.copy(mode = UsbLinkMode.PHONE_ROUTER)
    private val rc32Link = UsbLink(id = "u2", name = "Shed", serial = "0E5EA1000009")
    private val home = Group(
        id = "g1", name = "Home", password = "password-g1", gateway = "192.168.44.1", prefix = 24,
        dhcpStart = "192.168.44.100", dhcpEnd = "192.168.44.200",
    )
    private val config = HotspotConfig(ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01", groups = listOf(home), usbLinks = listOf(lanLink, rc32Link))

    @After fun forget() = LinuxBoards.use(LinuxBoardStore(null))

    private fun reply(vararg lines: String) = ConsoleReply.parse("CONSOLE_BEGIN\n" + lines.joinToString("\r\n") + "\r\nCONSOLE_END")

    /** What the board says in recorded conversation [name], the [n]th time it is asked for its status. */
    private fun said(name: String, n: Int = 0): Rc32Status =
        LinuxBoardTalk.read(name).filter { it.first == "status" }[n].let { LinuxBoard.status(reply(*it.second.toTypedArray())).getOrThrow() }

    private fun noticed(st: Rc32Status, notice: String) = st.copy(usb = st.usb.copy(notice = notice))

    private fun net(cidr: String) = Ipv4.parseCidr(cidr)!!

    private fun change(name: String, link: UsbLink, taken: List<Pair<Long, Int>> = emptyList(), free: Int? = 170): Pair<LinuxBoard.Change, LinuxBoardTalk> {
        val talk = LinuxBoardTalk(name)
        return runBlocking { LinuxBoard.setRole(link, talk::console, taken) { free } } to talk
    }

    // ------------------------------------------------------------------ finding

    @Test fun onlySegapsOwnGadget() {
        assertTrue(LinuxBoard.isBoard(0x1d6b, 0x0104, "SegAP", "SegAP USB port"))
        assertFalse(LinuxBoard.isBoard(0x1d6b, 0x0104, "SegAP", "Board rescue link"))
        assertFalse(LinuxBoard.isBoard(0x1d6b, 0x0104, "segap", "SegAP USB port"))
        assertFalse(LinuxBoard.isBoard(0x1d6b, 0x0104, null, null))
        assertFalse(LinuxBoard.isBoard(0x1d6b, 0x0002, "SegAP", "SegAP USB port"))
        assertFalse(LinuxBoard.isBoard(0x303a, 0x4071, "SegAP", "HaLowRouter"))
    }

    // ------------------------------------------------------------------ its console

    @Test fun readsItsStatus() {
        val lan = said("lan")
        assertEquals("barn-board", lan.hostname)
        assertEquals("MangoPi MQ-Quad", lan.board)
        assertEquals("1.7.0", lan.fw)
        assertEquals("lan", lan.usbMode)
        assertEquals("on", lan.usb.internet)
        assertEquals(true, lan.usb.hostMaySwitch)
        assertEquals("off", said("off").usbMode)
        assertEquals("10.48.1.1", said("wan").usb.gw)
        assertEquals("No internet over USB while SegAP is stopped", said("lan-stopped").usb.notice)
        assertEquals(false, said("locked").usb.hostMaySwitch)
        // The key's name in the first version of the boards' console.
        val old = LinuxBoardTalk.read("locked").first().second.map { it.replace("host_may_switch", "may_switch") }
        assertEquals(false, LinuxBoard.status(reply(*old.toTypedArray())).getOrThrow().usb.hostMaySwitch)
        // An RC32 says nothing of all this.
        val rc32 = Rc32Status.parse("""{"sys":{"fw":"1.9.0"},"usb":{"mode":"lan"}}""")!!
        assertEquals("", rc32.kind)
        assertNull(rc32.usb.hostMaySwitch)
    }

    @Test fun answersOfAnotherKindAreNoAnswers() {
        fun why(vararg lines: String) = LinuxBoard.status(reply(*lines)).exceptionOrNull()!!.message!!
        assertTrue(why(*LinuxBoardTalk.read("login-prompt").first().second.toTypedArray()).contains("login prompt"))
        assertTrue(why("sh: status: not found", "# ").contains("didn't answer like a SegAP board"))
        assertTrue(why("""{"sys":{"fw":"1.9.0"},"usb":{"mode":"lan"}}""").contains("didn't answer like a SegAP board"))
        assertTrue(why("""{"usb":{"mode":"lan"}}""").contains("didn't answer like a SegAP board"))
        assertTrue(why("").contains("didn't answer like a SegAP board"))
        assertEquals("No answer from the board's USB console", LinuxBoard.status(ConsoleReply.parse("")).exceptionOrNull()!!.message)
        // After such an answer nothing else is typed.
        val talk = LinuxBoardTalk("login-prompt")
        val r = runBlocking { LinuxBoard.setRole(wanLink, talk::console, emptyList()) { 170 } }
        assertTrue(r.error!!.contains("login prompt"))
        assertEquals(listOf("status"), talk.typed)
    }

    @Test fun offToLan() {
        val (r, talk) = change("off-to-lan", lanLink, taken = listOf(net("192.168.44.0/24")))
        assertNull(r.error)
        assertTrue(r.reconnects)
        assertNull(r.lanIp)
        talk.assertDone()
    }

    @Test fun offToLanWithAFreeSubnetInTheSameStep() {
        val (r, talk) = change("off-to-lan-moved", lanLink, taken = listOf(net("192.168.198.0/24")))
        assertNull(r.error)
        assertEquals("192.168.170.1", r.lanIp)
        talk.assertDone()
        // None free: the board is told nothing.
        val (none, left) = change("off-to-lan-moved", lanLink, taken = listOf(net("192.168.0.0/16")), free = null)
        assertEquals(LinuxBoard.NO_FREE_SUBNET, none.error)
        assertTrue(left.typed.none { it.startsWith("config set") })
    }

    /** Set to LAN already, but its network is in use on the board, so the port works as Off: only another network helps. */
    @Test fun lanThatDoesNotWorkGetsAnotherSubnet() {
        val trouble = "LAN is off because its network is in use already: 192.168.180.0/24 on wlan0. Choose another address."
        val off = LinuxBoardTalk.read("off").first().second.map { it.replace(""""internet":"none"""", """"internet":"none","notice":"$trouble"""") }
        val config = listOf("""{"usb":{"mode":"lan","lan":{"ip":"192.168.180.1","mask":"255.255.255.0"}}}""")
        val moved = """config set {"usb":{"mode":"lan","lan":{"ip":"192.168.170.1","mask":"255.255.255.0","dhcp_start":"192.168.170.100","dhcp_end":"192.168.170.199"}}}"""
        val talk = LinuxBoardTalk("", listOf("status" to off, "config" to config, moved to listOf("OK saved, rebooting")))
        var avoid: Pair<Long, Int>? = null
        val r = runBlocking { LinuxBoard.setRole(lanLink, talk::console, emptyList()) { avoid = it; 170 } }
        assertEquals(LinuxBoard.Change(reconnects = true, lanIp = "192.168.170.1"), r)
        assertEquals("not the one that doesn't work", net("192.168.180.1/24"), avoid)
        talk.assertDone()
    }

    /** "OK saved, applied" to what the board had stored already, while its port works otherwise: that is no success. */
    @Test fun appliedButNotInForce() {
        val wan = LinuxBoardTalk.read("lan-to-wan").first { it.first.startsWith("config set ") }.first
        fun set(status: List<String>) = runBlocking {
            LinuxBoard.setRole(wanLink, LinuxBoardTalk("", listOf("status" to status, wan to listOf("OK saved, applied")))::console, emptyList()) { 170 }
        }
        val off = LinuxBoardTalk.read("off").first().second
        assertEquals("The board saved it, but its USB port stays Off.", set(off).error)
        val noted = off.map { it.replace(""""internet":"none"""", """"internet":"none","notice":"The port works as Off: x."""") }
        assertEquals("The board saved it, but its USB port stays Off. The board says: The port works as Off: x.", set(noted).error)
        val blocked = LinuxBoardTalk.read("wan").first().second.map { it.replace(""""ip":"10.48.1.2"""", """"ip":""""") }
        assertEquals("The board saved it, but its USB port doesn't have this link's addresses.", set(blocked).error)
        assertEquals(LinuxBoard.Change(), set(LinuxBoardTalk.read("wan").first().second))
    }

    @Test fun lanToWan() {
        val (r, talk) = change("lan-to-wan", wanLink)
        assertNull(r.error)
        assertTrue(r.reconnects)
        talk.assertDone()
        // The board always has its own setting: never sent.
        assertTrue(talk.typed.none { "wan_admin" in it })
    }

    @Test fun moveSubnet() {
        val talk = LinuxBoardTalk("move-subnet")
        val r = runBlocking { LinuxBoard.moveSubnet(170, talk::console) }
        assertNull(r.error)
        assertEquals("192.168.170.1", r.lanIp)
        talk.assertDone()
    }

    @Test fun aLockedBoardIsNotAskedToChange() {
        for (link in listOf(lanLink, wanLink)) {
            val (r, talk) = change("locked", link)
            assertEquals(LinuxBoard.LOCKED, r.error)
            assertEquals(listOf("status"), talk.typed)
        }
        val talk = LinuxBoardTalk("locked")
        assertEquals(LinuxBoard.LOCKED, runBlocking { LinuxBoard.moveSubnet(170, talk::console) }.error)
    }

    @Test fun refusals() {
        val (r, _) = change("busy", lanLink)
        assertEquals("The board refused: another change on the board waits for its confirm: try again in a few minutes", r.error)
        // The app never types what the board would refuse.
        LinuxBoardTalk.read("refused").filter { it.first != "status" }.forEach { (q, a) ->
            assertNotNull(q, LinuxBoard.change(reply(*a.toTypedArray())).error)
        }
    }

    @Test fun everyWayTheBoardSaysYes() {
        assertEquals(LinuxBoard.Change(reconnects = true), LinuxBoard.change(reply("OK saved, rebooting")))
        assertEquals(LinuxBoard.Change(), LinuxBoard.change(reply("OK saved, applied")))
        assertEquals(
            LinuxBoard.Change(warning = "The settings are stored, but the port doesn't have them yet."),
            LinuxBoard.change(reply("OK saved. The settings are stored, but the port doesn't have them yet.")),
        )
        assertNotNull(LinuxBoard.change(reply("")).error)
        assertNotNull(LinuxBoard.change(ConsoleReply.failed("Root access failed")).error)
    }

    @Test fun networksTheBoardMustNotServe() {
        val c = config.copy(
            groups = listOf(home, home.copy(id = "g2", gateway = "192.168.180.1", enabled = false)),
            usbLinks = listOf(wanLink, rc32Link.copy(remoteSubnets = listOf("192.168.150.0/24"))),
        )
        val usb = UsbStatus(links = listOf(
            UsbLinkStatus("u1", "up", "usb0", "10.48.1.1", "10.48.1.2", 24, null, null, null),
            UsbLinkStatus("u2", "up", "usb1", "192.168.198.20", "192.168.198.1", 24, null, "61001", null),
        ))
        val taken = LinuxBoard.takenNets(c, usb, listOf(net("192.168.1.0/24")), "u1")
        fun has(cidr: String) = net(cidr).let { (a, p) -> taken.any { (b, q) -> Ipv4.overlaps(a, p, b, q) } }
        assertTrue(has("192.168.44.0/24"))
        assertTrue("another board's LAN", has("192.168.198.0/24"))
        assertTrue("behind an RC32", has("192.168.150.0/24"))
        assertTrue("the phone's Wi-Fi", has("192.168.1.0/24"))
        assertFalse("a network that is switched off", has("192.168.180.0/24"))
        assertFalse("its own link", has("10.48.1.0/24"))
    }

    // ------------------------------------------------------------------ the change and the return

    @Test fun theLinkFollowsTheChange() {
        val c = LinuxBoard.RoleChange(was = lanLink, now = wanLink, at = 100_000)
        val before = said("lan-to-wan", 0)
        val after = said("lan-to-wan", 1)
        // Right after its OK the board still says its old role; then it reconnects.
        assertEquals(Outcome.WAITING, LinuxBoard.outcome(c, before, 101_000, ready = false))
        assertEquals(Outcome.WAITING, LinuxBoard.outcome(c, after, 106_000, ready = false))
        assertEquals(Outcome.KEPT, LinuxBoard.outcome(c, after, 108_000, ready = true))
    }

    @Test fun theLinkFollowsTheReturn() {
        val c = LinuxBoard.RoleChange(was = lanLink, now = wanLink, at = 100_000)
        val back = said("lan-to-wan", 0)
        assertEquals(Outcome.WENT_BACK, LinuxBoard.outcome(c, back, 195_000, ready = false))
        // While it makes its port anew it says Off, without an address: that is no role yet.
        val between = said("off").let { it.copy(usb = it.usb.copy(ip = "", mask = "")) }
        assertEquals(Outcome.WAITING, LinuxBoard.outcome(c, between, 193_000, ready = false))
        // Its link is again what it was; settings of the link that have nothing to do with the role stay.
        val edited = wanLink.copy(name = "Barn 2", internetSource = true)
        assertEquals(lanLink.copy(name = "Barn 2", internetSource = true), LinuxBoard.afterReturn(edited, c, back))
        assertEquals("The board went back to LAN by itself: the new link didn't come up in 90 seconds.", LinuxBoard.returnText(back, c))
        // The board knows better why: the change itself can fail, and then it goes back at once.
        val failed = noticed(back, "The change to WAN didn't work: the program x is missing.")
        assertEquals("The board went back to LAN by itself. The board says: The change to WAN didn't work: the program x is missing.", LinuxBoard.returnText(failed, c))
        // Back to Off: there is no link for that; the card says it and offers to try again.
        val off = LinuxBoard.RoleChange(was = lanLink, now = lanLink, at = 0)
        assertEquals(Outcome.WENT_BACK, LinuxBoard.outcome(off, said("off"), 95_000, ready = false))
        assertEquals(lanLink, LinuxBoard.afterReturn(lanLink, off, said("off")))
    }

    @Test fun newAddressesThatDidNotWorkGoBackToo() {
        val new = wanLink.copy(gateway = "10.48.9.1", peerIp = "10.48.9.2", dns1 = "9.9.9.9")
        val c = LinuxBoard.RoleChange(was = wanLink, now = new, at = 0)
        val wan = said("wan") // at the old address
        assertEquals(Outcome.WENT_BACK, LinuxBoard.outcome(c, wan, 95_000, ready = false))
        assertEquals(wanLink, LinuxBoard.afterReturn(new, c, wan))
        // A LAN that was to move.
        val move = LinuxBoard.RoleChange(was = lanLink, now = lanLink, at = 0, lanIp = "192.168.170.1")
        assertEquals(Outcome.KEPT, LinuxBoard.outcome(move, said("move-subnet", 1), 30_000, ready = true))
        assertEquals(Outcome.WENT_BACK, LinuxBoard.outcome(move, said("move-subnet", 0), 95_000, ready = true))
        // Its role was the same all the time.
        assertEquals("The board went back to its old addresses by itself: the new link didn't come up in 90 seconds.", LinuxBoard.returnText(wan, c))
        assertEquals("The board went back to its old subnet by itself: the new link didn't come up in 90 seconds.", LinuxBoard.returnText(said("move-subnet", 0), move))
    }

    /** Only the phone's address of a WAN link changed: the board's gateway, which it says, too. */
    @Test fun theBoardsGatewayCounts() {
        val new = wanLink.copy(gateway = "10.48.1.9")
        val c = LinuxBoard.RoleChange(was = wanLink, now = new, at = 0)
        val old = said("wan")
        assertEquals(Outcome.WAITING, LinuxBoard.outcome(c, old, 1_000, ready = true))
        assertEquals(Outcome.WENT_BACK, LinuxBoard.outcome(c, old, 95_000, ready = true))
        assertEquals(wanLink, LinuxBoard.afterReturn(new, c, old))
        assertEquals(Outcome.KEPT, LinuxBoard.outcome(c, old.copy(usb = old.usb.copy(gw = "10.48.1.9")), 8_000, ready = true))
        assertFalse(LinuxBoard.matches(old, wanLink.copy(prefix = 28)))
        // Edited while the board was unplugged: the link is up, but the board has no internet. The card says so.
        val up = UsbLinkStatus("u1", "up", "usb0", "10.48.1.9", "10.48.1.2", 24, null, null, null)
        line(new, old, up).let {
            assertEquals("The board has other addresses than this link", it.text)
            assertTrue(it.problem)
            assertEquals(UsbAction.SET_UP, it.action)
        }
        assertFalse(line(wanLink, old, up.copy(ip = "10.48.1.1")).problem)
    }

    /** Which boards adding a link tells their role: in WAN also one that has it, but waits for an address by DHCP. */
    @Test fun aNewLinksBoardIsToldItsRole() {
        val wan = said("wan")
        val dhcp = wan.copy(usb = wan.usb.copy(ip = "", mask = "", gw = ""))
        assertTrue(LinuxBoard.matches(dhcp, wanLink)) // (so it is for a moment after a change, too)
        assertTrue(LinuxBoard.needsRole(dhcp, wanLink))
        assertTrue("its DNS servers aren't known", LinuxBoard.needsRole(wan, wanLink))
        assertTrue(LinuxBoard.needsRole(said("lan"), wanLink))
        assertTrue(LinuxBoard.needsRole(null, wanLink))
        assertTrue(LinuxBoard.needsRole(null, lanLink))
        assertTrue(LinuxBoard.needsRole(said("off"), lanLink))
        assertFalse(LinuxBoard.needsRole(said("lan"), lanLink))
        // A locked one that is as the link needs it can be added.
        assertFalse(LinuxBoard.needsRole(said("locked"), lanLink))
        assertFalse(LinuxBoard.needsRole(wan.copy(usb = wan.usb.copy(hostMaySwitch = false)), wanLink))
        assertTrue(LinuxBoard.needsRole(said("locked"), wanLink))
    }

    // ------------------------------------------------------------------ which boards, and when they are asked

    private fun device(plug: String = "1-1.7", iface: String? = "usb0") = UsbDevice(serial, iface, "02:00:00:00:30:01", null, UsbDevice.PID_LINUX, "ttyACM0", plug)
    private fun status(d: UsbDevice?, vararg links: UsbLinkStatus) = UsbStatus(running = true, devices = listOfNotNull(d), links = links.toList())

    @Test fun anUnpluggedBoardStaysKnownWhileItHasALink() {
        val dir = Files.createTempDirectory("linuxboards").toFile()
        try {
            val file = java.io.File(dir, "linux-boards.json")
            LinuxBoards.use(LinuxBoardStore(file))
            LinuxBoards.onUsbStatus(status(device()), config)
            assertTrue(LinuxBoards.isLinux(serial))
            assertFalse(LinuxBoards.isLinux(rc32Link.serial))
            // Unplugged, and the app started anew.
            LinuxBoards.onUsbStatus(status(null), config)
            LinuxBoards.setCert(serial, "ab12")
            LinuxBoards.use(LinuxBoardStore(file))
            assertTrue(LinuxBoards.isLinux(serial))
            assertEquals("ab12", LinuxBoards.cert(serial))
            assertEquals(setOf("u1"), LinuxBoards.ofLinks(config).keys)
            // Its link deleted: gone. Another kind of board with that serial: not one any more.
            LinuxBoards.onUsbStatus(status(null), config.copy(usbLinks = listOf(rc32Link)))
            assertFalse(LinuxBoards.isLinux(serial))
            assertEquals(emptySet<String>(), LinuxBoards.knownAfter(setOf(serial), listOf(device().copy(pid = UsbDevice.PID_NETWORK)), setOf(serial)))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun isAskedWhenPluggedInAndWhileSomebodyLooks() {
        val u = status(device())
        fun due(at: Long, u2: UsbStatus = u, changing: Set<String> = emptySet()) = LinuxBoards.due(u2, at, changing).size
        fun answer(d: UsbDevice = device()) = LinuxBoards.heard(d, Result.success(said("lan")), 1)
        LinuxBoards.onUsbStatus(u, config)
        assertEquals(1, due(0))
        assertEquals("one question at a time", 0, due(1_000))
        answer()
        assertEquals("lan", LinuxBoards.states.value[serial]!!.now(device())!!.usbMode)
        // Once more a little later, then no more.
        assertEquals(0, due(6_000))
        assertEquals(1, due(8_000)); answer()
        assertEquals(0, due(600_000))
        // Its screen is open, or its role is being changed: every 5 s.
        LinuxBoards.hold(serial)
        assertEquals(1, due(600_000)); answer()
        assertEquals(0, due(602_000))
        assertEquals(1, due(604_000)); answer()
        // Not while the app isn't on the screen.
        assertEquals(0, LinuxBoards.due(u, 650_000, emptySet(), visible = false).size)
        LinuxBoards.release(serial)
        assertEquals(0, due(700_000))
        assertEquals(1, due(700_000, changing = setOf(serial))); answer()
        // Plugged in anew: what it said of its role is old, its name isn't.
        val again = status(device("1-1.8"))
        LinuxBoards.onUsbStatus(again, config)
        assertNull(LinuxBoards.states.value[serial]!!.now(device("1-1.8")))
        assertEquals("barn-board", LinuxBoards.states.value[serial]!!.status!!.hostname)
        assertEquals(1, due(700_001, again))
        answer() // of the plug-in before: too late
        assertNull(LinuxBoards.states.value[serial]!!.now(device("1-1.8")))
        answer(device("1-1.8"))
        assertNotNull(LinuxBoards.states.value[serial]!!.now(device("1-1.8")))
    }

    @Test fun aBoardThatDoesNotAnswerIsAskedThreeTimes() {
        val u = status(device())
        LinuxBoards.onUsbStatus(u, config)
        LinuxBoards.hold(serial)
        var asked = 0
        for (t in 0L..600_000L step 2_000) if (LinuxBoards.due(u, t, setOf(serial)).isNotEmpty()) {
            asked++
            LinuxBoards.heard(device(), Result.failure(IllegalStateException("no")), t)
        }
        assertEquals(3, asked)
        assertEquals("no", LinuxBoards.states.value[serial]!!.error)
        // Another screen opened: no more questions by itself. The user asks: again.
        LinuxBoards.hold(serial)
        assertEquals(0, LinuxBoards.due(u, 700_000, emptySet()).size)
        LinuxBoards.refresh(serial)
        assertEquals(1, LinuxBoards.due(u, 700_000, emptySet()).size)
    }

    /** The Networks tab holds the plugged-in boards: what changes on one without a new plug-in shows there. */
    @Test fun whatChangesOnTheBoardShowsWhileTheTabIsOpen() {
        val u = status(device())
        LinuxBoards.onUsbStatus(u, config)
        LinuxBoards.hold(serial)
        fun shown() = LinuxBoards.states.value[serial]?.now(device())
        for (t in 0L..70_000L step 2_000) {
            // SegAP on the board starts 20 s after its port; its owner locks it after 60 s.
            val says = if (t < 20_000) said("lan-stopped") else if (t < 60_000) said("lan") else said("locked")
            if (LinuxBoards.due(u, t, emptySet()).isNotEmpty()) LinuxBoards.heard(device(), Result.success(says), t)
            if (t == 26_000L) assertEquals("on", shown()!!.usb.internet)
            if (t == 66_000L) assertEquals(false, shown()!!.usb.hostMaySwitch)
        }
    }

    @Test fun aBoardThatStoppedAnsweringIsShownAsSuch() {
        val u = status(device())
        LinuxBoards.onUsbStatus(u, config)
        fun board() = LinuxBoards.states.value[serial]
        assertNull(boardStale(device(), board()))
        LinuxBoards.due(u, 0, emptySet())
        LinuxBoards.heard(device(), Result.success(said("lan")), 0)
        assertNull(boardStale(device(), board()))
        LinuxBoards.due(u, 8_000, emptySet())
        LinuxBoards.heard(device(), LinuxBoard.status(reply(*LinuxBoardTalk.read("login-prompt").first().second.toTypedArray())), 8_000)
        assertNotNull(board()!!.now(device()))
        assertEquals(
            "The board's USB console shows a login prompt: SegAP on the board doesn't answer there. What is shown of the board is its last answer.",
            boardStale(device(), board()),
        )
        // Plugged in anew, nothing is shown of it.
        assertNull(boardStale(device("1-1.8"), board()))
    }

    // ------------------------------------------------------------------ not a HaLow unit

    @Test fun itsLinkIsNoHalowLink() {
        val up = UsbLinkStatus("u1", "up", "usb0", "192.168.198.100", "192.168.198.1", 24, null, "61000", null)
        val u = status(device(), up)
        LinuxBoards.onUsbStatus(u, config)
        Rc32Manager.onUsbStatus(u, config, observed = false)
        // No HaLowRouter API there, and no login of SegAP's for it.
        assertNull(Rc32Manager.api("u1"))
        assertEquals("SegAP board Barn", UsbOps.upstreamName("61000", u, config, LinuxBoards::isLinux))
        assertEquals("RC32 Barn", UsbOps.upstreamName("61000", u, config))
    }

    @Test fun onTheMapAndTheWidget() {
        val u = status(device(), UsbLinkStatus("u1", "up", "usb0", "192.168.198.100", "192.168.198.1", 24, null, "61000", null))
        val m = NetworkMap.build(
            config, emptyList(), false, gatewaysKnown = true, usb = u, rc32 = emptyMap(), upstream = null, phoneName = "Phone", nowMs = 0,
            linux = mapOf("u1" to LinuxBoardState(said("lan"), plug = "1-1.7", statusAt = 1)),
        )
        val n = m["link:u1"]!!
        assertEquals(MapKind.ROUTER, n.kind)
        assertEquals("barn-board", n.name)
        assertEquals("192.168.198.1", n.ip)
        assertEquals("SegAP 1.7.0", n.firmware)
        assertEquals("MangoPi MQ-Quad", n.model)
        assertTrue(n.segapBoard)
        assertNull("nothing to pair", n.mgmt)
        assertNull("nothing to wait for", n.note)
        val text = deviceText(n, m)
        assertFalse(text, text.contains("HaLow") || text.contains("RC32"))
        assertNull(widgetRows(m, false).single { it.name == "barn-board" }.note)
        // Not heard from yet: its link's name.
        val silent = NetworkMap.build(
            config, emptyList(), false, gatewaysKnown = true, usb = u, rc32 = emptyMap(), upstream = null, phoneName = "Phone", nowMs = 0, linux = mapOf("u1" to null),
        )["link:u1"]!!
        assertEquals("Barn", silent.name)
        assertNull(silent.note)
    }

    // ------------------------------------------------------------------ the screens' words

    private fun line(link: UsbLink, said: Rc32Status?, s: UsbLinkStatus, d: UsbDevice? = device()) =
        linuxLinkLine(link, status(d, s), null, said?.let { LinuxBoardState(it, plug = "1-1.7") })

    private fun state(state: String, reason: String?) = UsbLinkStatus("u1", state, "usb0", null, null, null, null, null, reason)

    @Test fun theStateLine() {
        val up = UsbLinkStatus("u1", "up", "usb0", "192.168.198.100", "192.168.198.1", 24, null, "61000", null)
        assertEquals("usb0 · 192.168.198.100 · board at 192.168.198.1", line(lanLink, said("lan"), up).text)
        line(lanLink, said("off"), state("starting", null)).let {
            assertEquals("The board's USB port is set to Off, this link needs LAN", it.text)
            assertTrue(it.problem)
            assertEquals("Set the board to LAN", linuxActionLabel(it.action!!))
        }
        assertEquals("Getting an address...", line(lanLink, said("off").let { it.copy(usb = it.usb.copy(ip = "")) }, state("starting", null)).text)
        line(wanLink, said("lan"), state("up", "no_peer_wrong_mode")).let {
            assertEquals("The board's USB port is set to LAN, this link needs WAN", it.text)
            assertEquals(UsbAction.SET_UP, it.action)
        }
        line(wanLink, null, state("up", "no_peer_wrong_mode")).let {
            assertEquals("The board doesn't answer - its USB port isn't set to WAN, or it has another address", it.text)
            assertEquals("Set the board to WAN", linuxActionLabel(it.action!!))
        }
        assertEquals("No address from the board - its USB port isn't set to LAN", line(lanLink, null, state("noaddr", "no_lease_wrong_mode")).text)
        line(lanLink, said("lan"), state("error", "subnet_conflict")).let {
            assertEquals("The board's subnet clashes with one the phone already uses", it.text)
            assertEquals("Move the board to another subnet", linuxActionLabel(it.action!!))
        }
        assertTrue(line(lanLink, null, state("absent", null), device(iface = null)).text.contains("no driver"))
        assertEquals("Not plugged in", line(lanLink, null, state("absent", null), null).text)
        // In the right role by its own word: telling it again would change nothing.
        line(lanLink, said("lan"), state("noaddr", "no_lease_wrong_mode")).let {
            assertEquals("The board is in LAN but gives this phone no address. Unplug it and plug it in again.", it.text)
            assertNull(it.action)
        }
        line(wanLink, said("wan"), state("up", "no_peer_wrong_mode")).let {
            assertEquals("The board is in WAN but doesn't answer. Unplug it and plug it in again.", it.text)
            assertNull(it.action)
        }
        line(wanLink, said("wan").let { it.copy(usb = it.usb.copy(ip = "")) }, state("up", "no_peer_wrong_mode")).let {
            assertEquals("The board is in WAN, but without this link's address", it.text)
            assertEquals(UsbAction.SET_UP, it.action)
        }
        // Nothing to press on a board whose owner keeps the role to himself.
        assertNull(line(wanLink, said("locked"), state("up", "no_peer_wrong_mode")).action)
        // No RC32 words in any state.
        for (l in listOf(lanLink, wanLink)) for (s in listOf("stopped", "absent", "starting", "noaddr", "up", "error"))
            for (r in listOf(null, "no_peer_yet", "no_peer_wrong_mode", "no_lease", "no_lease_wrong_mode", "remote_conflict", "subnet_conflict", "no_dhcp_client")) {
                val t = line(l, null, state(s, r)).text
                assertFalse(t, t.contains("RC32") || t.contains("HaLow") || t.contains("restart"))
            }
    }

    @Test fun whatTheBoardSaysOfItself() {
        assertEquals("barn-board · MangoPi MQ-Quad · SegAP 1.7.0 · USB port: LAN · 192.168.198.1 · gives internet", boardLine(said("lan")))
        assertEquals("barn-board · MangoPi MQ-Quad · SegAP 1.7.0 · USB port: Off · 10.55.0.1", boardLine(said("off")))
        assertEquals("barn-board · MangoPi MQ-Quad · SegAP 1.7.0 · USB port: WAN · 10.48.1.2", boardLine(said("wan")))
        assertTrue(boardLine(said("lan-stopped")).endsWith("gives no internet: SegAP is stopped on the board · No internet over USB while SegAP is stopped"))
    }

    @Test fun itsPage() {
        val up = status(device(), UsbLinkStatus("u1", "up", "usb0", "192.168.198.100", "192.168.198.1", 24, null, "61000", null))
        assertNull(boardPageProblem(lanLink, up, said("lan")))
        assertNotNull(boardPageProblem(lanLink, status(device(), state("starting", null)), said("lan")))
        val closed = said("lan").let { it.copy(usb = it.usb.copy(wanAdmin = false)) }
        assertNotNull(boardPageProblem(lanLink, up, closed))

        val peer = "192.168.198.1"
        assertTrue(boardWebAllowed("https://192.168.198.1:8443/", peer))
        assertTrue(boardWebAllowed("https://192.168.198.1:8443/cgi-bin/x?y=1#usb", peer))
        listOf(
            "http://192.168.198.1:8443/", "https://192.168.198.1/", "https://192.168.198.1:443/", "https://192.168.198.2:8443/",
            "https://barn-board.lan:8443/", "https://user@192.168.198.1:8443/", "https://192.168.198.1.example.com:8443/", "javascript:alert(1)", "",
        ).forEach { assertFalse(it, boardWebAllowed(it, peer)) }
    }

    @Test fun onlyTheBoardsOwnCertificateIsLetThrough() {
        assertEquals(CertTrust.FIRST, LinuxBoard.certTrust(onPage = true, sha = "aa", known = null))
        assertEquals(CertTrust.YES, LinuxBoard.certTrust(onPage = true, sha = "aa", known = "aa"))
        assertEquals(CertTrust.CHANGED, LinuxBoard.certTrust(onPage = true, sha = "bb", known = "aa"))
        // Any other address, also with a certificate SegAP knows; and one it can't read.
        assertEquals(CertTrust.NO, LinuxBoard.certTrust(onPage = false, sha = "aa", known = "aa"))
        assertEquals(CertTrust.NO, LinuxBoard.certTrust(onPage = false, sha = "aa", known = null))
        assertEquals(CertTrust.NO, LinuxBoard.certTrust(onPage = true, sha = null, known = null))
    }
}
