package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.rc32.Rc32Mgmt
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.RemoteDevice
import com.oshri.multihotspot.ui.Rc32Settings
import com.oshri.multihotspot.ui.UsbAction
import com.oshri.multihotspot.ui.formatUptime
import com.oshri.multihotspot.ui.maskedPassHint
import com.oshri.multihotspot.ui.phoneOverlaps
import com.oshri.multihotspot.ui.rc32MgmtText
import com.oshri.multihotspot.ui.rc32ModeFor
import com.oshri.multihotspot.ui.rc32WebAllowed
import com.oshri.multihotspot.ui.remoteDeviceLine
import com.oshri.multihotspot.ui.usbLinkLine
import com.oshri.multihotspot.ui.usbLinkManageable
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the USB screens say and allow (ui/UsbText.kt): card state lines, the web view's fence, the RC32 form. */
class UsbUiTest {

    private val phone = UsbLink(
        id = "u1", name = "Roof", serial = "2A84859DDDC4", mode = UsbLinkMode.PHONE_ROUTER,
        gateway = "10.48.1.1", prefix = 24, peerIp = "10.48.1.2",
    )
    private val rc32 = UsbLink(id = "u2", name = "Shed", serial = "2A84856A5E10", internetSource = true)

    private fun status(vararg lines: String) = UsbStatus.parse(lines.joinToString("\n"))

    @Test
    fun phoneLinkUpShowsInterfaceAndBothAddresses() {
        val u = status(
            "USB=1",
            "USBDEV 2A84859DDDC4 usb0 06:11:22:33:44:55 1.6.0 4071 -",
            "USBLINK u1 up usb0 10.48.1.1 10.48.1.2 24 - - -",
        )
        val line = usbLinkLine(phone, u, null)
        assertEquals("usb0 · 10.48.1.1 · RC32 at 10.48.1.2", line.text)
        assertFalse(line.problem)
        assertNull(line.action)
        assertTrue(usbLinkManageable(phone, u))
    }

    @Test
    fun phoneLinkWithoutAnswerOffersSetUp() {
        val waiting = status("USB=1", "USBLINK u1 up usb0 10.48.1.1 10.48.1.2 24 - - no_peer_yet")
        assertEquals("usb0 · 10.48.1.1 · waiting for the RC32...", usbLinkLine(phone, waiting, null).text)
        assertFalse(usbLinkManageable(phone, waiting))

        val wrong = status("USB=1", "USBLINK u1 up usb0 10.48.1.1 10.48.1.2 24 - - no_peer_wrong_mode")
        val line = usbLinkLine(phone, wrong, null)
        assertTrue(line.problem)
        assertEquals(UsbAction.SET_UP, line.action)
        assertEquals("Set up the RC32", line.action!!.label)
        assertFalse(usbLinkManageable(phone, wrong))
    }

    @Test
    fun rc32LinkStates() {
        // Had a lease and lost it (the RC32 restarted): udhcpc keeps asking.
        assertEquals("Lost its address from the RC32 - asking again...", usbLinkLine(rc32, status("USB=1", "USBLINK u2 noaddr usb1 - - - - - no_lease"), null).text)
        assertEquals("Getting an address...", usbLinkLine(rc32, status("USB=1", "USBLINK u2 starting usb1 - - - - - -"), null).text)

        val wrongMode = usbLinkLine(rc32, status("USB=1", "USBLINK u2 noaddr usb1 - - - - - no_lease_wrong_mode"), null)
        assertEquals(UsbAction.SWITCH_TO_LAN, wrongMode.action)
        assertEquals("Switch the RC32 to LAN mode", wrongMode.action!!.label)

        val conflict = usbLinkLine(rc32, status("USB=1", "USBLINK u2 error usb1 192.168.222.100 192.168.222.1 24 - 61001 subnet_conflict"), null)
        assertEquals(UsbAction.MOVE_SUBNET, conflict.action)
        assertEquals("Move the RC32 to another subnet", conflict.action!!.label)
        // A phone-is-the-router link's subnet is the user's choice: no button, edit it.
        assertNull(usbLinkLine(phone, status("USB=1", "USBLINK u1 error usb0 - - - - - subnet_conflict"), null).action)

        val busybox = usbLinkLine(rc32, status("USB=1", "USBLINK u2 error usb1 - - - - - no_dhcp_client"), null)
        assertTrue(busybox.problem)
        assertTrue(busybox.text.contains("Magisk's busybox"))
        assertNull(busybox.action)
    }

    @Test
    fun internetSourceWithoutInternetIsSaid() {
        val ok = status("USB=1", "USBLINK u2 up usb1 192.168.222.100 192.168.222.1 24 1 61001 -")
        assertEquals("usb1 · 192.168.222.100 · RC32 at 192.168.222.1", usbLinkLine(rc32, ok, null).text)
        val down = status("USB=1", "USBLINK u2 up usb1 192.168.222.100 192.168.222.1 24 0 61001 -")
        assertEquals("usb1 · 192.168.222.100 · RC32 at 192.168.222.1 · no internet", usbLinkLine(rc32, down, null).text)
        // Not an internet source: its health doesn't matter.
        assertFalse(usbLinkLine(rc32.copy(internetSource = false), down, null).text.contains("no internet"))
    }

    @Test
    fun operationsOffAndUnknownWinInOrder() {
        val u = status("USB=1", "USBLINK u1 up usb0 10.48.1.1 10.48.1.2 24 - - -")
        assertEquals("Switching the RC32 to uplink mode... (about 15 s)", usbLinkLine(phone, u, "Switching the RC32 to uplink mode... (about 15 s)").text)
        assertEquals("Switched off", usbLinkLine(phone.copy(enabled = false), u, null).text)
        assertEquals("Checking...", usbLinkLine(phone, null, null).text)
        assertEquals("Not plugged in", usbLinkLine(phone, status("USB=1", "USBLINK u1 absent - - - - - - -"), null).text)
        assertEquals("Starting...", usbLinkLine(phone, status("USB=0", "USBLINK u1 stopped - - - - - - -"), null).text)
        // Not in the engine's list yet: a new link the running loop hasn't picked up, or nothing runs at all.
        assertEquals("Starting...", usbLinkLine(phone, status("USB=1"), null).text)
        assertEquals("Not plugged in", usbLinkLine(phone, status("USB=0"), null).text)
        assertFalse(usbLinkManageable(phone.copy(enabled = false), u))
    }

    @Test
    fun boardWithUsbNetworkingOffOffersToTurnItOn() {
        // The board reports its serial with colons while USB networking is off.
        val u = status("USB=1", "USBDEV 2A:84:85:9D:DD:C4 - - - 1001 /dev/ttyACM0", "USBLINK u1 absent - - - - - - -")
        val line = usbLinkLine(phone, u, null)
        assertEquals(UsbAction.TURN_ON_USB, line.action)
        assertTrue(line.problem)
        val safe = usbLinkLine(phone, u, null, safeMode = true)
        assertNull(safe.action)
        assertTrue(safe.text.contains("safe mode"))
    }

    @Test
    fun webViewStaysOnTheRc32() {
        val peer = "192.168.222.1"
        assertTrue(rc32WebAllowed("http://192.168.222.1/", peer))
        assertTrue(rc32WebAllowed("http://192.168.222.1:80/#/status", peer))
        assertTrue(rc32WebAllowed("http://192.168.222.1/api/status?x=1", peer))
        assertTrue(rc32WebAllowed("HTTP://192.168.222.1/", peer))
        // Device names any client chooses, other ports, other schemes, look-alikes, credentials in the URL.
        assertFalse(rc32WebAllowed("http://admin.lan/", peer))
        assertFalse(rc32WebAllowed("http://halow-router-dd60.lan/", peer))
        assertFalse(rc32WebAllowed("http://192.168.222.1:8080/", peer))
        assertFalse(rc32WebAllowed("https://192.168.222.1/", peer))
        assertFalse(rc32WebAllowed("http://192.168.222.1.evil.example/", peer))
        assertFalse(rc32WebAllowed("http://user@192.168.222.1/", peer))
        assertFalse(rc32WebAllowed("http://192.168.222.10/", peer))
        assertFalse(rc32WebAllowed("https://www.openstreetmap.org/?mlat=1", peer))
        assertFalse(rc32WebAllowed("javascript:alert(1)", peer))
        assertFalse(rc32WebAllowed("file:///sdcard/x.html", peer))
        assertFalse(rc32WebAllowed("not a url", peer))
    }

    @Test
    fun remoteSubnetsHidingThePhonesNetworksAreFound() {
        val nets = listOf(
            Triple("wlan0", Ipv4.parse("192.168.1.23")!!, 24),
            Triple("usb0", Ipv4.parse("10.48.1.1")!!, 24),
            Triple("swlan0", Ipv4.parse("192.168.10.1")!!, 24),
            Triple("sg3", Ipv4.parse("198.18.3.1")!!, 30),
        )
        val ignore = setOf("usb0", "swlan0")
        assertEquals(
            listOf("192.168.1.0/24 overlaps the phone's network on wlan0"),
            phoneOverlaps(listOf("192.168.1.0/24", "10.48.0.0/16", "192.168.10.0/24", "198.18.0.0/16", "192.168.150.0/24"), nets, ignore),
        )
        assertEquals(emptyList<String>(), phoneOverlaps(listOf("not a subnet"), nets, ignore))
    }

    @Test
    fun rc32FormPostsOnlyWhatChangedAndNeverTheUsbMode() {
        val config = JSONObject(
            """{"sys":{"hostname":"halow-router-ddc4","admin_user":"admin","admin_pass":""},
               "usb":{"mode":"lan"},
               "halow":{"mode":"ap","region":"US","ssid":"HaLowRouter","pass":"secret123"},
               "wifi":{"mode":"ap","ap_ssid":"HaLowRouter-setup","ap_pass":"halowsetup"}}""",
        )
        val old = Rc32Settings.from(config)
        assertEquals(Rc32Settings("halow-router-ddc4", "ap", "HaLowRouter", "secret123", "US", "ap", "HaLowRouter-setup", "halowsetup"), old)
        assertEquals(0, old.changesFrom(old, "").length())

        val renamed = old.copy(hostname = "roof", halowSsid = "Farm")
        val body = renamed.changesFrom(old, "")
        assertEquals(setOf("halow", "sys"), body.keySet())
        assertEquals(setOf("ssid"), body.getJSONObject("halow").keySet())
        assertEquals("Farm", body.getJSONObject("halow").getString("ssid"))
        assertEquals(setOf("hostname"), body.getJSONObject("sys").keySet())
        assertEquals("roof", body.getJSONObject("sys").getString("hostname"))
        assertFalse(body.has("usb"))
        assertFalse(body.has("wifi"))

        val withPass = old.changesFrom(old, "n3w-pass")
        assertEquals("n3w-pass", withPass.getJSONObject("sys").getString("admin_pass"))
        assertEquals(1, withPass.getJSONObject("sys").length())

        // Missing sections read as empty / off, not as an error.
        assertEquals(Rc32Settings(), Rc32Settings.from(JSONObject("{}")))
    }

    @Test
    fun rc32FormRefusesWhatTheBoardWouldRefuse() {
        val ok = Rc32Settings("roof", "ap", "Farm", "", "US", "off", "", "")
        assertEquals(emptyList<String>(), ok.problems("", ""))
        assertEquals(1, ok.copy(hostname = "my roof").problems("", "").size)
        assertEquals(1, ok.copy(hostname = "").problems("", "").size)
        assertEquals(1, ok.copy(halowSsid = "").problems("", "").size)
        assertEquals(1, ok.copy(halowPass = "short").problems("", "").size)
        assertEquals(1, ok.copy(wifiMode = "ap", apSsid = "").problems("", "").size)
        assertEquals(1, ok.copy(wifiMode = "apsta", apSsid = "x", apPass = "1234567").problems("", "").size)
        assertEquals(listOf("Admin password: at least 4 characters"), ok.problems("abc", "abc"))
        assertEquals(listOf("Admin password: the two entries differ"), ok.problems("abcd", "abce"))
        assertEquals(emptyList<String>(), ok.problems("abcd", "abcd"))
    }

    /** HaLowRouter 1.9 masks its secrets (docs/MGMT.md §7): "" plus *_set flags, "" on POST keeps one, open is a flag. */
    private val maskedConfig = JSONObject(
        """{"sys":{"hostname":"station-3","admin_user":"admin","admin_pass":""},
           "halow":{"mode":"ap","region":"US","ssid":"Farm","pass":"","pass_set":true,"open":false},
           "wifi":{"mode":"ap","ap_ssid":"HaLowRouter-setup","ap_pass":"","ap_pass_set":false,"ap_open":true}}""",
    )

    @Test
    fun rc32FormWithMaskedSecrets() {
        val old = Rc32Settings.from(maskedConfig)
        assertTrue(old.masked)
        assertTrue(old.halowPassSet)
        assertFalse(old.halowOpen)
        assertTrue(old.apOpen)
        assertEquals("", old.halowPass)
        // Untouched: nothing at all is sent (never an empty password, which would mean "open" to older firmware).
        assertEquals(0, old.changesFrom(old, "").length())
        assertEquals(emptyList<String>(), old.problems("", ""))
        // A new HaLow password: sent; the empty AP password isn't (it stays open).
        val newPass = old.copy(halowPass = "n3w-halow-pass").changesFrom(old, "")
        assertEquals("""{"halow":{"pass":"n3w-halow-pass"}}""", newPass.toString())
        // Opening the HaLow network: the flag, no password.
        val opened = old.copy(halowOpen = true, halowPass = "ignored-pass").changesFrom(old, "")
        assertEquals("""{"halow":{"open":true}}""", opened.toString())
        // Closing the open AP needs a password (none is set), then both go.
        val closing = old.copy(apOpen = false)
        assertEquals(listOf("2.4 GHz Wi-Fi password: type one, or make it an open network"), closing.problems("", ""))
        assertEquals(listOf("2.4 GHz Wi-Fi password: 8-63 characters"), closing.copy(apPass = "short").problems("", ""))
        val closed = closing.copy(apPass = "new-ap-pass").changesFrom(old, "")
        assertFalse(closed.getJSONObject("wifi").getBoolean("ap_open"))
        assertEquals("new-ap-pass", closed.getJSONObject("wifi").getString("ap_pass"))
        // The board says it masks (caps.mgmt.mask) even without the flags in its config.
        assertTrue(Rc32Settings.from(JSONObject("""{"halow":{"mode":"sta","pass":""}}"""), masked = true).masked)
        assertFalse(Rc32Settings.from(JSONObject("""{"halow":{"mode":"sta","pass":"x"}}""")).masked)
        // Hints.
        assertTrue(maskedPassHint(true).startsWith("Set"))
        assertTrue(maskedPassHint(false).startsWith("Not set"))
    }

    @Test
    fun rc32ManagementStatus() {
        val st = Rc32Status.parse(
            """{"sys":{"fw":"1.9.0","caps":{"mgmt":{"api":1,"sign":true,"mask":true}},"mgmt":{"paired":true,"kid":"ba7d4e6aec199216"}},"usb":{"mode":"wan"}}""",
        )!!
        assertEquals(Rc32Mgmt(mask = true, paired = true, kid = "ba7d4e6aec199216"), st.mgmt)
        assertEquals("paired with a management server (key ba7d4e6aec199216)", rc32MgmtText(st.mgmt!!))
        assertEquals("not paired yet (pairing is done from the management server)", rc32MgmtText(Rc32Mgmt(true, false, null)))
        assertNull(Rc32Status.parse("""{"sys":{"fw":"1.8.1","caps":{}},"usb":{"mode":"lan"}}""")!!.mgmt)
    }

    @Test
    fun smallTexts() {
        val d = RemoteDevice("u2", "02:1A:7D:30:44:10", "192.168.120.100", "camera", "eth", "halow-router-dd60", null, false, true, 11)
        assertEquals("192.168.120.100 · eth · on halow-router-dd60", remoteDeviceLine(d))
        assertEquals("no address · halow", remoteDeviceLine(d.copy(ip = null, unit = "", iface = "halow")))
        assertEquals("wan", rc32ModeFor(phone))
        assertEquals("lan", rc32ModeFor(rc32))
        assertEquals("40 s", formatUptime(40))
        assertEquals("1 h 2 min", formatUptime(3720))
        assertEquals("2 d 3 h", formatUptime(2 * 86400 + 3 * 3600 + 59))
    }
}
