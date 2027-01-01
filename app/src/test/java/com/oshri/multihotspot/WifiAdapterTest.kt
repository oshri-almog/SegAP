package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.engine.WifiIfaces
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.RadioIface
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.WifiMode
import com.oshri.multihotspot.model.asProfile
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.model.syncedProfiles
import com.oshri.multihotspot.model.tookOnlyWifi
import com.oshri.multihotspot.model.withIface
import com.oshri.multihotspot.ui.ONE_WIFI_NOTE
import com.oshri.multihotspot.ui.adapterChoices
import com.oshri.multihotspot.ui.adapterLine
import com.oshri.multihotspot.ui.bandNote
import com.oshri.multihotspot.ui.driverlessText
import com.oshri.multihotspot.ui.loadableText
import com.oshri.multihotspot.ui.plugInText
import com.oshri.multihotspot.ui.powerNote
import com.oshri.multihotspot.ui.txPowerHelp
import com.oshri.multihotspot.ui.wifiHasToBeOff
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Wi-Fi adapter the hotspot runs on: the config value, the engine's list of adapters, what the Hotspot tab offers. */
class WifiAdapterTest {

    private val mac = "00:c0:ca:98:12:34"
    private val config = HotspotConfig.default().copy(bssid = "02:11:22:33:44:55")

    private val s10 = "BUILTIN swlan0 1\nWIFIIF swlan0 builtin 02:00:00:11:22:33 1 - - \nWIFIIF wlan0 builtin 02:00:00:11:22:34 1 - - "
    private val car = "BUILTIN wlan0 0\nWIFIIF wlan0 builtin 40:45:da:00:11:22 1 sprdwl_ng - "
    private val dongle = "WIFIIF wlan1 usb $mac 1 rtl88XXau 0bda:8812 Realtek 802.11ac NIC"

    private fun look(vararg lines: String) = WifiIfaces.parse(lines.joinToString("\n"))!!

    // ---- the config value

    @Test fun values() {
        for (v in listOf("swlan0", "wlan0", "usb", "usb:$mac")) assertTrue(v, RadioIface.valid(v))
        for (v in listOf("", "wlan1", "USB", "usb:", "usb:00:C0:CA:98:12:34", "usb:00:c0:ca:98:12", "usb:00c0ca981234", "usb:$mac ", "usb:$mac\n", "swlan0\nX=1")) {
            assertFalse(v, RadioIface.valid(v))
        }
        assertTrue(RadioIface.isBuiltIn("swlan0") && RadioIface.isBuiltIn("wlan0") && !RadioIface.isBuiltIn("usb"))
        assertTrue(RadioIface.isUsb("usb") && RadioIface.isUsb("usb:$mac") && !RadioIface.isUsb("wlan0"))
        assertEquals(mac, RadioIface.usbMac("usb:$mac"))
        assertNull(RadioIface.usbMac("usb"))
        assertEquals("usb:$mac", RadioIface.usb(mac))
    }

    @Test fun validation() {
        for (v in listOf("usb", "usb:$mac")) for (m in WifiMode.entries) {
            assertEquals(emptyList<String>(), Validation.config(config.copy(iface = v, wifiMode = m)))
        }
        assertTrue(Validation.config(config.copy(iface = "wlan1")).contains("Unknown radio interface wlan1"))
        assertTrue(Validation.config(config.copy(iface = "wlan0")).any { "Wi-Fi off" in it })
        // The profiles that aren't in use as well.
        val c = config.syncedProfiles()
        fun saving(iface: String) = Validation.forSave(c.copy(profiles = c.profiles + c.asProfile("p2", "Car").copy(iface = iface)))
        assertEquals(emptyList<String>(), saving("usb:$mac"))
        assertEquals(listOf("Profile Car: Unknown radio interface eth0"), saving("eth0"))
        assertEquals(listOf("Profile Car: Using wlan0 requires turning the phone's Wi-Fi off"), saving("wlan0"))
    }

    @Test fun choosingAnAdapterSetsThePhonesWifi() {
        val p = config.asProfile("p1", "Default")
        assertEquals(WifiMode.OFF, p.withIface("wlan0").wifiMode)
        assertEquals(WifiMode.KEEP, p.withIface("wlan0").withIface("usb").wifiMode)
        assertEquals(WifiMode.KEEP, p.withIface("wlan0").withIface("swlan0").wifiMode)
        // The user's own "off" stays.
        assertEquals(WifiMode.OFF, p.copy(wifiMode = WifiMode.OFF).withIface("usb:$mac").withIface("swlan0").wifiMode)
    }

    @Test fun storedAndWritten() {
        assertEquals("swlan0", config.iface)
        val c = config.copy(iface = "usb:$mac").syncedProfiles()
        val back = ConfigStore.fromJson(ConfigStore.toJson(c))
        assertEquals(c, back)
        assertEquals("usb:$mac", back.profiles.single().iface)
        assertTrue("IFACE=usb:$mac\n" in ConfigWriter.engineConf(c))
        assertTrue("WIFI_MODE=keep\n" in ConfigWriter.engineConf(c))
        assertTrue("interface=usb:$mac\n" in ConfigWriter.hostapdConf(c, "IL"))
        // Another adapter needs Apply.
        assertNotEquals(config.normalized(), config.copy(iface = "usb").normalized())
    }

    // ---- "mh_engine.sh wifi-ifaces"

    @Test fun parsesTheAdapters() {
        val r = look("some warning", car, dongle, "NEWLINE 1 2 3", "WIFIUSB 148f:5370 Ralink RT5370 Wireless Adapter", "WIFIUSB 0e8d:7961")
        assertEquals("wlan0", r.builtIn)
        assertEquals(false, r.alongside)
        assertEquals(2, r.ifaces.size)
        val own = r.ifaces[0]
        assertFalse(own.usb)
        assertEquals("sprdwl_ng", own.driver)
        assertNull(own.usbId); assertNull(own.product)
        val u = r.usb.single()
        assertEquals("wlan1", u.name)
        assertEquals(mac, u.mac)
        assertEquals(true, u.canHost)
        assertEquals("0bda:8812", u.usbId)
        assertEquals("Realtek 802.11ac NIC", u.product)
        assertEquals(listOf("148f:5370", "0e8d:7961"), r.driverless.map { it.usbId })
        assertEquals(listOf("Ralink RT5370 Wireless Adapter", null), r.driverless.map { it.product })
    }

    @Test fun parsesWhatIsNotKnown() {
        val r = look("BUILTIN swlan0", "WIFIIF wlan1 usb - - - -", "WIFIIF", "WIFIIF wlan2 pci - 1 - -", "WIFIUSB")
        assertEquals("swlan0", r.builtIn)
        assertNull(r.alongside)
        val u = r.ifaces.single()
        assertNull(u.mac); assertNull(u.canHost); assertNull(u.driver); assertNull(u.usbId); assertNull(u.product)
        assertTrue(r.driverless.isEmpty())
        // An engine without the command, or an error.
        assertNull(WifiIfaces.parse("usage: mh_engine.sh start <cfgdir> | stop | status | daemon"))
        assertNull(WifiIfaces.parse(""))
    }

    // ---- what the Hotspot tab offers

    @Test fun choicesOnAPhoneWithAnApInterface() {
        val r = look(s10)
        val c = adapterChoices(r, listOf("swlan0"))
        assertEquals(listOf("swlan0", "usb", "wlan0"), c.map { it.value })
        assertEquals("Built-in Wi-Fi", c[0].title)
        assertTrue("alongside" in c[0].note!!)
        assertEquals("Not connected.", c[1].note)
        assertTrue(c.all { it.enabled })
        assertTrue("USB OTG" in plugInText(r)!!)
        assertFalse(wifiHasToBeOff("swlan0", r))
        assertTrue(wifiHasToBeOff("wlan0", r))
        assertFalse(wifiHasToBeOff("usb", r))
    }

    @Test fun choicesOnTheCar() {
        val r = look(car)
        assertEquals(listOf("swlan0", "usb"), adapterChoices(r, listOf("swlan0")).map { it.value })
        assertEquals(ONE_WIFI_NOTE, adapterChoices(r, listOf("swlan0"))[0].note)
        assertTrue(wifiHasToBeOff("swlan0", r))
        assertFalse(wifiHasToBeOff("usb:$mac", r))
        // wlan0 only when it is what the profile has.
        assertEquals(listOf("swlan0", "usb", "wlan0"), adapterChoices(r, listOf("usb", "wlan0")).map { it.value })
    }

    @Test fun pluggedInAdapters() {
        val r = look(car, dongle, "WIFIIF wlan2 usb 00:11:22:33:44:55 0 rtl8xxxu 0bda:8176 ", "WIFIIF p2p1 usb $mac 1 rtl88XXau 0bda:8812 Realtek 802.11ac NIC")
        val c = adapterChoices(r, listOf("usb:$mac"))
        assertEquals(listOf("swlan0", "usb:$mac", "usb:00:11:22:33:44:55", "usb"), c.map { it.value })
        assertEquals("Realtek 802.11ac NIC", c[1].title)
        assertEquals("$mac · rtl88XXau · wlan1", c[1].note)
        assertTrue(c[1].enabled)
        assertEquals("rtl8xxxu", c[2].title)
        assertFalse(c[2].enabled)
        assertTrue(c[2].note!!.startsWith("Can't run a hotspot"))
        assertEquals("Uses whichever one is plugged in.", c[3].note)
        assertNull(plugInText(r))
        val bad = look("WIFIIF wlan2 usb 00:11:22:33:44:55 0 rtl8xxxu 0bda:8176 ")
        assertTrue("can't run a hotspot" in adapterChoices(bad, emptyList()).single { it.value == "usb" }.note!!)
    }

    @Test fun aSavedAdapterStaysVisible() {
        val c = adapterChoices(look(car), listOf("usb", "usb:$mac")).single { it.value == "usb:$mac" }
        assertEquals("$mac · not connected", c.note)
        assertTrue(c.enabled)
        // Not looked yet: nothing is said about it being there or not.
        assertEquals(mac, adapterChoices(null, listOf("usb:$mac")).single { it.value == "usb:$mac" }.note)
        assertNull(adapterChoices(null, emptyList())[0].note)
        assertFalse(wifiHasToBeOff("swlan0", null))
        assertNull(plugInText(null))
    }

    /** The choices don't contradict the card below them that says an adapter is plugged in. */
    @Test fun choicesWithAnAdapterWithoutADriver() {
        val r = look(car, "WIFIUSB 0bda:8812 Realtek 802.11ac NIC")
        val c = adapterChoices(r, listOf("usb:$mac")).associate { it.value to it.note }
        assertEquals("The one plugged in has no driver on this device.", c["usb"])
        assertEquals("$mac · not found", c["usb:$mac"])
    }

    @Test fun adapterWithoutADriver() {
        val r = look(car, "WIFIUSB 0bda:8812 Realtek 802.11ac NIC", "WIFIUSB 148f:5370")
        assertNull(plugInText(r))
        assertEquals("Realtek 802.11ac NIC (0bda:8812) is plugged in, but this device has no driver for it, and SegAP has none for this device's system " +
            "(4.14.133). The hotspot can't use it.", driverlessText(r.driverless[0], "4.14.133"))
        assertTrue(driverlessText(r.driverless[1], null).startsWith("The adapter 148f:5370 is plugged in"))
        assertTrue("for this device's system. The" in driverlessText(r.driverless[1], null))
        // SegAP may have one, but couldn't install it.
        assertEquals("Realtek 802.11ac NIC (0bda:8812) is plugged in, but this device has no driver for it, and SegAP couldn't install its own " +
            "drivers: No space left on device. The hotspot can't use it.", driverlessText(r.driverless[0], "4.14.133", "No space left on device"))
    }

    // ---- an adapter whose driver SegAP brings

    private val loadable = "WIFIDRV 0bda:b812 88x2bu RTL8812BU Realtek 802.11ac NIC"

    @Test fun parsesDriversOfSegAP() {
        val r = look(car, loadable, "WIFIDRV 148f:7601 mt7601u MT7601U", "WIFIDRV 1234:5678 other -", "WIFIDRV 1234:5678", "WIFIDRV", "WIFIUSB 0e8d:7961")
        assertEquals(listOf("0bda:b812", "148f:7601", "1234:5678"), r.loadable.map { it.usbId })
        assertEquals(listOf("88x2bu", "mt7601u", "other"), r.loadable.map { it.module })
        assertEquals(listOf("RTL8812BU", "MT7601U", "other"), r.loadable.map { it.chip })
        assertEquals(listOf("Realtek 802.11ac NIC", null, null), r.loadable.map { it.product })
        assertEquals(listOf("0e8d:7961"), r.driverless.map { it.usbId })
        assertTrue(r.usb.isEmpty())
        assertEquals(1, WifiIfaces.parse(loadable)!!.loadable.size)
        assertTrue(look(car, dongle).loadable.isEmpty())
    }

    @Test fun choicesWithADriverOfSegAP() {
        fun any(vararg lines: String) = adapterChoices(look(car, *lines), listOf("usb:$mac")).single { it.value == "usb" }.also { assertTrue(it.enabled) }.note
        assertEquals("Realtek 802.11ac NIC: SegAP loads its driver when the hotspot starts.", any(loadable))
        assertEquals("MT7601U: SegAP loads its driver when the hotspot starts.", any("WIFIDRV 148f:7601 mt7601u MT7601U", "WIFIUSB 0e8d:7961"))
        assertTrue(any(loadable, "WIFIDRV 148f:7601 mt7601u MT7601U")!!.startsWith("Uses one of those plugged in"))
        // One that has an interface comes first, unless it can't run a hotspot.
        assertEquals("Uses whichever one is plugged in.", any(dongle, loadable))
        assertTrue("loads its driver" in any("WIFIIF wlan2 usb 00:11:22:33:44:55 0 rtl8xxxu 0bda:8176 ", loadable)!!)
        // Which one it is shows only once its driver is loaded.
        val r = look(car, loadable)
        val saved = adapterChoices(r, listOf("usb:$mac")).single { it.value == "usb:$mac" }
        assertEquals("$mac · looked for when the hotspot starts", saved.note)
        assertTrue(saved.enabled)
        assertNull(plugInText(r))
    }

    @Test fun textAboutADriverOfSegAP() {
        val r = look(car, loadable, "WIFIDRV 148f:7601 mt7601u MT7601U")
        val t = loadableText(r.loadable[0], "usb")
        assertTrue(t, t.startsWith("Realtek 802.11ac NIC (RTL8812BU, 0bda:b812) is plugged in.") && "SegAP has one" in t && "choose" !in t)
        assertTrue("choose \"Any USB Wi-Fi adapter\"" in loadableText(r.loadable[0], "swlan0"))
        assertTrue(loadableText(r.loadable[1], "usb:$mac").startsWith("The adapter 148f:7601 (MT7601U) is plugged in."))
    }

    // ---- status

    /** What the Status tab says about a limit or width that isn't in effect; on the S10 nothing new. */
    @Test fun notesAboutTheRadio() {
        val c = config.copy(txPower = 8, bandwidth40 = true, keepWidth24 = false)
        fun status(iface: String, radio: String, power: Int) = EngineStatus.parse("STATE=running\nIFACE=$iface\nRADIO=$radio\nCHANBW=20\nTXPWR=$power")
        fun power(s: EngineStatus, applied: HotspotConfig?) = powerNote(applied, s, BackendKind.ROOT)
        assertTrue("8 dBm isn't in effect" in power(status("wlan0", "builtin", 0), c)!!)
        assertTrue("8 dBm isn't in effect" in power(status("wlan1", "usb", 0), c.copy(iface = "usb"))!!)
        assertNull(power(status("wlan1", "usb", 8), c.copy(iface = "usb")))
        assertNull(power(status("wlan0", "builtin", 0), config))
        assertNull(power(status("wlan0", "builtin", 0), null))
        for (i in listOf("swlan0", "wlan0")) assertNull(power(status(i, "builtin", 0), c.copy(iface = i)))
        assertTrue("the USB adapter can't" in bandNote(c.copy(iface = "usb"), status("wlan1", "usb", 0), BackendKind.ROOT)!!)
        assertTrue("so Wi-Fi's rules keep it at 20 MHz" in bandNote(c, status("swlan0", "builtin", 0), BackendKind.ROOT)!!)
        assertTrue("the phone's own Wi-Fi connection too" in txPowerHelp("swlan0"))
        assertFalse("the phone's own" in txPowerHelp("usb:$mac"))
    }

    @Test fun onlyWifiInterfaceTaken() {
        val s = EngineStatus.parse("STATE=running\nIFACE=wlan0\nRADIO=builtin")
        assertTrue(s.tookOnlyWifi(config))
        // A phone with swlan0 that was told to use wlan0, a USB adapter that got the name, and a hotspot that is off.
        assertFalse(s.tookOnlyWifi(config.copy(iface = "wlan0")))
        assertFalse(EngineStatus.parse("STATE=running\nIFACE=swlan0\nRADIO=builtin").tookOnlyWifi(config))
        assertFalse(EngineStatus.parse("STATE=running\nIFACE=wlan0\nRADIO=usb").tookOnlyWifi(config.copy(iface = "usb")))
        assertFalse(EngineStatus.parse("STATE=stopped\nIFACE=wlan0\nRADIO=builtin").tookOnlyWifi(config))
    }

    @Test fun statusSaysWhichAdapter() {
        val s = EngineStatus.parse("STATE=running\nIFACE=wlan1\nRADIO=usb\nUPSTREAM=wlan0")
        assertEquals("usb", s.radio)
        assertTrue(s.onUsbRadio)
        assertEquals("USB Wi-Fi adapter: Realtek 802.11ac NIC (wlan1)", adapterLine(s, look(car, dongle)))
        assertEquals("USB Wi-Fi adapter (wlan1)", adapterLine(s, null))
        assertNull(adapterLine(EngineStatus.parse("STATE=running\nIFACE=swlan0\nRADIO=builtin"), look(s10)))
        assertNull(adapterLine(EngineStatus.parse("STATE=stopped\nIFACE=usb\nRADIO=usb"), null))
        // Engines from before the line.
        assertFalse(EngineStatus.parse("STATE=running\nIFACE=swlan0").onUsbRadio)
    }
}
