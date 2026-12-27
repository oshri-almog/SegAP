package com.oshri.multihotspot

import com.oshri.multihotspot.engine.Engine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.security.MessageDigest

/**
 * Drivers for USB Wi-Fi adapters that come with SegAP ("drivers for USB adapters" in mh_engine.sh), on the car: loaded
 * by a start that needs one, unloaded when the hotspot ends. The driver files are fakes, their checksums are real.
 */
class UsbDriverEngineTest : WifiEngineHarness() {

    private val mac = "00:0f:00:00:00:01"
    private val index = File("src/main/assets/drivers/index")

    /**
     * The kernel's part. A module <m> brings the interfaces in ifs_<m> ("<usb device> <iface> <mac> <ifindex>"), or is
     * refused with the text in refuse_<m>, or crashes (crash_<m>); one with a file busy_<m> can't be unloaded.
     */
    private val kernel = """
        sleep() { command sleep 0.1; }
        sync() { echo sync >> ${'$'}R/order; }
        insmod() { case "${'$'}1" in */sprdwl_ng.ko) note "insmod sprdwl_ng"; driver_in; return 0 ;; esac
          read -r x m x < "${'$'}1"; note "insmod ${'$'}m"
          echo "insmod ${'$'}m, noted: ${'$'}(cat ${'$'}ST/drv_try) / ${'$'}(tr '\n' ' ' < ${'$'}ST/usb_modules)" >> ${'$'}R/order
          [ -f ${'$'}R/refuse_${'$'}m ] && { cat ${'$'}R/refuse_${'$'}m >&2; return 1; }
          echo "${'$'}m 1 0 - Live" >> ${'$'}MODULES
          [ -f ${'$'}R/crash_${'$'}m ] && return 139
          . ${'$'}R/makers.sh; mkdir -p "${'$'}SYS/module/${'$'}m/drivers/usb:rtl_${'$'}m"
          [ -f ${'$'}R/ifs_${'$'}m ] && while read -r b i a x; do [ -e ${'$'}SYS/bus/usb/devices/${'$'}b ] || continue
            wifi ${'$'}i rtl_${'$'}m ${'$'}a ${'$'}x; usbnet ${'$'}b ${'$'}i; done < ${'$'}R/ifs_${'$'}m
          return 0; }
        rmmod() { note "rmmod ${'$'}1"; echo "rmmod ${'$'}1" >> ${'$'}R/links
          [ -f ${'$'}R/hostapd.pid ] && note "UNDER HOSTAPD"
          [ -f ${'$'}R/busy_${'$'}1 ] && return 1
          [ "${'$'}1" = rtw_core ] && mod_loaded 88x2bu && return 1   # in use
          [ "${'$'}1" = sprdwl_ng ] && { driver_out; return 0; }
          grep -v "^${'$'}1 " ${'$'}MODULES > ${'$'}R/m; cat ${'$'}R/m > ${'$'}MODULES
          for rf in ${'$'}(grep -l "rtl_${'$'}1${'$'}" ${'$'}SYS/class/net/*/device/uevent 2>/dev/null); do rf=${'$'}{rf%/device/uevent}
            rm -rf "${'$'}rf" ${'$'}SYS/bus/usb/devices/*/net/${'$'}{rf##*/}; done; return 0; }
    """.trimIndent()

    @Before fun kernel() {
        File(tmp, "kernel.sh").writeText(kernel + "\n")
        File(tmp, "proc/kernel/osrelease").writeText("4.14.133\n")
    }

    private fun go(code: String) = run(". ./kernel.sh; $code")

    private fun file(name: String) = File(tmp, "st/$name")
    private fun modules() = File(tmp, "modules").readLines().map { it.substringBefore(' ') }.filter { it.isNotEmpty() }
    private fun reason() = file("reason").readText().trim()
    private fun order() = File(tmp, "order").takeIf { it.exists() }?.readLines().orEmpty()

    private fun sha256(f: File) = MessageDigest.getInstance("SHA-256").digest(f.readBytes()).joinToString("") { "%02x".format(it) }

    /** An index line for a (fake) driver file; [release] is the kernel's it was built for. */
    private fun driver(m: String, ids: String, chip: String = "RTL-$m", deps: String = "-", release: String = "4.14.133") {
        val f = File(tmp, "st/drivers/$release-$m.ko").apply { parentFile!!.mkdirs(); writeText("driver $m for $release\n") }
        file("drivers/index").appendText("$release $m ${f.name} ${sha256(f)} $deps $ids $chip\n")
    }

    private fun brings(m: String, vararg ifs: String) = File(tmp, "ifs_$m").writeText(ifs.joinToString("") { it + "\n" })
    private fun plug(dev: String, id: String, name: String = "802.11ac NIC") = tree("usb $dev ${id.replace(':', ' ')} Realtek '$name'")

    /** The car, an RTL8812BU without a driver, and SegAP's for it (with a module that it needs). */
    private fun oneAdapter(iface: String = "usb") {
        car(iface)
        plug("1-1", "0bda:b812")
        driver("rtw_core", "-", "-")
        driver("88x2bu", "0bda:b812,2357:0138", "RTL8812BU", "rtw_core")
        brings("88x2bu", "1-1 wlan1 $mac 12")
    }

    private val inserted = listOf("insmod rtw_core", "insmod 88x2bu")
    private val removed = listOf("rmmod 88x2bu", "rmmod rtw_core")
    private fun start() = go("start $root/app")
    private fun started() = start().let { assertTrue(it, it.endsWith("OK")) }
    private fun loads() = calls().filter { it.startsWith("insmod") || it.startsWith("rmmod") }

    // ---- the index

    @Test fun indexLines() {
        driver("old", "0bda:b812", release = "4.14.113")
        file("drivers/index").appendText("# a comment 0bda:b812\r\n\n")
        driver("88x2bu", "0bda:b812,2357:0138", "RTL8812BU", "b,a")
        driver("a", "-", "-", "c")
        driver("b", "-", "-", "c")
        driver("c", "-", "-")
        file("drivers/index").writeText(file("drivers/index").readText().replace("\n", "\r\n"))
        assertTrue(fn("usb_driver_for 2357:0138").startsWith("4.14.133 88x2bu 4.14.133-88x2bu.ko "))
        assertTrue(fn("usb_driver_for 0bda:b812").endsWith(" b,a 0bda:b812,2357:0138 RTL8812BU"))
        assertEquals("", fn("usb_driver_for 0bda:b81; usb_driver_for 0bda:8812"))
        assertEquals("what others need comes first, and once", listOf("c", "b", "a", "88x2bu"),
            fn("usb_drv_files 88x2bu").lines().map { it.substringBefore(' ') })
        File(tmp, "proc/kernel/osrelease").writeText("4.14.133-other\n")
        assertEquals("", fn("usb_driver_for 0bda:b812"))
    }

    /** The app's own index, as it is now or with the real drivers in it. */
    @Test fun theAppsIndex() {
        if (!index.isFile) return
        val lines = index.readLines().filter { it.isNotBlank() && !it.startsWith("#") }.map { it.trim().split(Regex("\\s+")) }
        for (f in lines) {
            val l = f.joinToString(" ")
            assertEquals(l, 7, f.size)
            assertTrue(l, f[3].matches(Regex("[0-9a-f]{64}")))
            // The file is the one the line describes, for that kernel, and under its own name (SegAP couldn't unload it).
            val ko = File(index.parentFile, f[2])
            assertEquals(l, f[3], sha256(ko))
            val text = ko.readText(Charsets.ISO_8859_1)
            assertTrue(l, text.contains("\u0000name=${f[1]}\u0000") && text.contains("vermagic=${f[0]} "))
            assertTrue(l, f[4] == "-" || f[4].split(",").all { d -> lines.any { it.first() == f[0] && it[1] == d } })
            assertTrue(l, f[5] == "-" || f[5].split(",").all { it.matches(Regex("[0-9a-f]{4}:[0-9a-f]{4}")) })
        }
    }

    @Test fun wifiIfacesTellsButNeverLoads() {
        oneAdapter()
        plug("1-2", "0bda:c811", "")
        plug("1-3", "1234:5678", "Gadget")   // (no known Wi-Fi id, but SegAP has a driver for it)
        driver("other", "1234:5678", "XY1")
        config("usb")
        val before = tmp.walk().map { it.path }.toList()
        val out = go("wifi_ifaces")
        assertEquals(listOf("WIFIDRV 0bda:b812 88x2bu RTL8812BU Realtek 802.11ac NIC", "WIFIUSB 0bda:c811 Realtek", "WIFIDRV 1234:5678 other XY1 Realtek Gadget"),
            out.lines().map { it.trim() }.filter { it.startsWith("WIFIDRV") || it.startsWith("WIFIUSB") })
        assertEquals(emptyList<String>(), calls())
        assertEquals(before, tmp.walk().map { it.path }.toList())
    }

    // ---- start and stop

    @Test fun startLoadsAndStopUnloads() {
        oneAdapter()
        val out = start()
        assertTrue(out, out.endsWith("OK"))
        assertEquals(inserted + listOf("firewall wlan1", "hostapd interface=wlan1"), calls().filterNot { it.startsWith("address") })
        assertEquals("noted, and on the disk, before the kernel gets it",
            listOf("sync", "insmod rtw_core, noted: - 88x2bu / rtw_core ", "sync", "insmod 88x2bu, noted: - 88x2bu / rtw_core 88x2bu "), order())
        assertEquals("rtw_core\n88x2bu\n", file("usb_modules").readText())
        assertTrue(file("drv_try").exists())
        assertTrue(go("wifi_ifaces").contains("WIFIIF wlan1 usb $mac 1 rtl_88x2bu 0bda:b812 Realtek 802.11ac NIC"))
        forgetCalls()
        assertTrue(go("stop").endsWith("OK"))
        assertEquals(listOf("hostapd ends") + removed, calls())
        assertTrue("down first: ${links()}", links().indexOf("down wlan1") in 0 until links().indexOf("rmmod 88x2bu"))
        listOf("usb_modules", "drv_try", "boot_id", "driverless", "drv_files", "drv.rc", "drv.out").forEach { assertFalse(it, file(it).exists()) }
        assertTrue("the built-in driver isn't touched", "sprdwl_ng" in modules())
    }

    /** With Wi-Fi off the adapter gets the built-in Wi-Fi's name first. */
    @Test fun adapterThatTakesTheBuiltInName() {
        oneAdapter()
        File(tmp, "wifi_on").writeText("0\n")
        File(tmp, "modules").writeText("mali_kbase 1 0 - Live\n")
        tree("rm -r \$MH_SYS/class/net/wlan0")
        brings("88x2bu", "1-1 wlan0 $mac 12")
        started()
        assertEquals("wusb0", file("iface").readText().trim())
    }

    @Test fun anAdapterWithAnInterfaceComesFirst() {
        oneAdapter()
        tree("dongle 1-2 wlan2 00:0f:00:00:00:02 13")
        started()
        assertEquals("wlan2", file("iface").readText().trim())
        assertEquals(emptyList<String>(), loads())
        go("stop")
        assertEquals(emptyList<String>(), loads())
        // ...unless it can't run an access point, or is not the chosen one.
        tree("rm -r \$MH_SYS/class/net/wlan2 \$MH_SYS/bus/usb/devices/1-2*; dongle 1-2 wlan7 00:0f:00:00:00:02 13")
        started()
        assertEquals("wlan1", file("iface").readText().trim())
    }

    @Test fun moduleOfSomeoneElseStays() {
        oneAdapter()
        File(tmp, "modules").appendText("rtw_core 1 0 - Live\n")
        started()
        go("stop")
        assertEquals(listOf("insmod 88x2bu", "rmmod 88x2bu"), loads())
        assertTrue("rtw_core" in modules())
        // The whole driver is there already, and brought no interface.
        File(tmp, "modules").appendText("88x2bu 1 0 - Live\n")
        forgetCalls()
        assertTrue(start().contains("but the adapter did not start with it"))
        assertEquals(emptyList<String>(), loads())
    }

    // ---- Apply

    @Test fun applyKeepsTheDriver() {
        oneAdapter()
        started()
        forgetCalls()
        started()
        assertEquals(emptyList<String>(), loads())
        assertEquals("rtw_core\n88x2bu\n", file("usb_modules").readText())
        go("stop")
        assertEquals(removed, loads())
    }

    /** From the USB adapter to the built-in Wi-Fi: unloaded before the built-in driver's own turn. */
    @Test fun applyWithTheBuiltInWifiUnloads() {
        oneAdapter()
        started()
        forgetCalls()
        File(tmp, "app/engine.conf").writeText(File(tmp, "app/engine.conf").readText().replace("IFACE=usb", "IFACE=wlan0"))
        val out = start()
        assertTrue(out, out.endsWith("OK"))
        assertEquals(removed + "insmod sprdwl_ng", loads())
        assertFalse(file("usb_modules").exists())
        go("stop")
        assertEquals("rmmod sprdwl_ng", loads().last())
    }

    /** Apply with another adapter chosen: the kept driver isn't loaded a second time in vain. */
    @Test fun applyWithAnotherAdapter() {
        oneAdapter()
        started()
        plug("1-2", "0bda:c811")
        driver("8821cu", "0bda:c811")
        brings("8821cu", "1-2 wlan2 00:0f:00:00:00:02 13")
        car("usb:00:0f:00:00:00:02")
        forgetCalls()
        started()
        assertEquals(removed + "insmod 8821cu", loads())
        assertEquals("8821cu\n", file("usb_modules").readText())
    }

    // ---- what can go wrong

    private fun failed(out: String, why: String) {
        assertTrue(out, out.contains("ERROR: $why"))
        assertTrue(reason(), reason().startsWith(why))
        assertEquals("failed", file("state").readText().trim())
        assertEquals(listOf("mali_kbase", "sprdwl_ng"), modules())
        assertFalse(file("usb_modules").exists())
        assertFalse(file("drv_try").exists())
    }

    @Test fun changedFileIsNotLoaded() {
        oneAdapter()
        file("drivers/4.14.133-88x2bu.ko").appendText("x")
        failed(start(), "SegAP's driver for the USB Wi-Fi adapter (RTL8812BU) is missing or damaged on this device.")
        assertEquals(listOf("insmod rtw_core", "rmmod rtw_core"), loads())
        file("drivers/4.14.133-rtw_core.ko").delete()
        forgetCalls()
        failed(start(), "SegAP's driver for the USB Wi-Fi adapter (RTL8812BU) is missing or damaged on this device.")
        assertEquals(emptyList<String>(), loads())
        // A module that no line describes.
        file("drivers/index").writeText(file("drivers/index").readLines().filterNot { it.contains(" rtw_core rtw") || it.contains("-rtw_core.ko") }.joinToString("\n", postfix = "\n"))
        failed(start(), "SegAP's driver for the USB Wi-Fi adapter (RTL8812BU) is missing or damaged on this device.")
        assertEquals(emptyList<String>(), loads())
    }

    @Test fun refusedByTheKernel() {
        oneAdapter()
        File(tmp, "refuse_88x2bu").writeText("insmod: failed to load it: Exec format error\nmore\n")
        failed(start(), "This device's system refused the driver for the USB Wi-Fi adapter (RTL8812BU): insmod: failed to load it: Exec format error")
        assertEquals(inserted + "rmmod rtw_core", loads())
        File(tmp, "refuse_88x2bu").writeText("y".repeat(300) + "\n")
        start()
        assertTrue(reason(), reason().endsWith(": " + "y".repeat(120)))
    }

    @Test fun noInterface() {
        oneAdapter()
        brings("88x2bu")
        failed(start(), "SegAP loaded the driver for the USB Wi-Fi adapter (RTL8812BU), but the adapter did not start with it.")
        assertEquals(inserted + removed, loads())
    }

    @Test fun theChosenAdapterAndAnother() {
        oneAdapter("usb:$mac")
        started()
        go("stop")
        car("usb:00:0f:00:00:00:09")
        File(tmp, "modules").writeText("mali_kbase 1 0 - Live\nsprdwl_ng 1 0 - Live\n")
        forgetCalls()
        failed(start(), "The chosen USB Wi-Fi adapter (00:0f:00:00:00:09) is not plugged in. Another one is")
        assertEquals(inserted + removed, loads())
    }

    /** Two with the same driver: it is loaded once, and the chosen one may be the second. */
    @Test fun severalAdapters() {
        oneAdapter("usb:00:0f:00:00:00:02")
        plug("1-2", "0bda:b812")
        brings("88x2bu", "1-1 wlan1 $mac 12", "1-2 wlan2 00:0f:00:00:00:02 13")
        started()
        assertEquals("wlan2", file("iface").readText().trim())
        assertEquals(inserted, loads())
        go("stop")
        // The first one's driver is refused: the next one's turn.
        car("usb")
        File(tmp, "refuse_88x2bu").writeText("no\n")
        plug("1-3", "0bda:c811")
        driver("8821cu", "0bda:c811")
        brings("8821cu", "1-3 wlan3 00:0f:00:00:00:03 14")
        forgetCalls()
        started()
        assertEquals(inserted + listOf("rmmod rtw_core", "insmod 8821cu"), loads())
        assertEquals("wlan3", file("iface").readText().trim())
    }

    @Test fun failedStartUnloads() {
        oneAdapter()
        val out = go("setsid() { :; }; start $root/app")   // hostapd doesn't come up
        failed(out, "access point did not start")
        assertEquals(inserted + removed, loads())
    }

    /** A driver that can't be unloaded is remembered, for the next stop - but not over a reboot. */
    @Test fun driverThatStays() {
        oneAdapter()
        started()
        forgetCalls()
        File(tmp, "busy_88x2bu").writeText("")
        go("stop")
        assertEquals(10, calls().count { it == "rmmod 88x2bu" })
        assertEquals("rtw_core\n88x2bu\n", file("usb_modules").readText())
        assertTrue(file("drv_try").exists())
        File(tmp, "busy_88x2bu").delete()
        forgetCalls()
        go("stop")
        assertEquals(removed, loads())
        assertFalse(file("usb_modules").exists())

        File(tmp, "busy_88x2bu").writeText("")
        started()
        go("stop")
        file("boot_id").writeText("an earlier boot\n")
        go("status")
        assertFalse(file("usb_modules").exists())
    }

    // ---- the watchdog

    private val quiet = "fw_hooks_ok() { :; }; apply_instances() { :; }; pin_leases() { :; }; acl_refresh() { :; }"

    @Test fun unpluggedWhileItRuns() {
        oneAdapter()
        started()
        forgetCalls()
        tree("rm -r \$MH_SYS/class/net/wlan1 \$MH_SYS/bus/usb/devices/1-1*")
        go("$quiet; watchdog")
        assertTrue(reason().startsWith("The USB Wi-Fi adapter was unplugged."))
        assertEquals(listOf("hostapd ends") + removed, calls())
        assertFalse(file("usb_modules").exists())
    }

    @Test fun hostapdDied() {
        oneAdapter()
        started()
        forgetCalls()
        File(tmp, "hostapd.pid").delete()
        go("$quiet; watchdog")
        assertTrue(reason().startsWith("The access point stopped unexpectedly"))
        assertEquals(removed, calls())
    }

    @Test fun trustedAfterAMinute() {
        oneAdapter()
        started()
        go("$quiet; n=0; keep_txpower() { n=\$((n + 1)); [ -f \$ST/drv_try ] && echo \$n >> \$R/passes; [ \$n -lt 14 ] || rm -f \$R/hostapd.pid; }; watchdog")
        assertEquals("12 passes of 5 s", (1..12).toList(), File(tmp, "passes").readLines().map { it.toInt() })
    }

    // ---- a driver that crashes the kernel

    @Test fun notLoadedRightAfterACrash() {
        oneAdapter()
        started()
        // The device restarted.
        file("drv_try").writeText("earlier-boot 88x2bu\n")
        file("boot_id").writeText("an earlier boot\n")
        File(tmp, "hostapd.pid").delete()
        File(tmp, "modules").writeText("mali_kbase 1 0 - Live\nsprdwl_ng 1 0 - Live\n")
        tree("rm -r \$MH_SYS/class/net/wlan1 \$MH_SYS/bus/usb/devices/1-1:1.0/net")
        forgetCalls()
        go("status")
        assertFalse(file("usb_modules").exists())
        assertTrue("the status doesn't forget it", file("drv_try").exists())
        failed(start(), "The device restarted while SegAP used the driver for this adapter (RTL8812BU). Start again to try it once more.")
        assertEquals(emptyList<String>(), loads())
        started()
        assertEquals(inserted, loads())
    }

    @Test fun anotherDriversCrashIsNoReason() {
        oneAdapter()
        file("drv_try").writeText("earlier-boot 8821cu\n")
        started()
    }

    /** insmod was killed: the kernel crashed in the driver, and the restart is only seconds away. */
    @Test fun crashWhileLoading() {
        oneAdapter()
        File(tmp, "crash_88x2bu").writeText("")
        val out = start()
        assertTrue(out, out.contains("ERROR: The driver for the USB Wi-Fi adapter (RTL8812BU) crashed or hangs."))
        assertEquals("not forgotten when nothing is left to unload", "- 88x2bu crashed", file("drv_try").readText().trim())
        file("drv_try").writeText("earlier-boot 88x2bu crashed\n")
        assertTrue(start().contains("ERROR: The device restarted while SegAP used the driver for this adapter (RTL8812BU)."))
    }

    private fun boot() = fn("this_boot")
    private fun notes() = file("drv_try").takeIf { it.exists() }?.readLines().orEmpty()
    private val restarted = "The device restarted while SegAP used the driver for this adapter"
    private val dead = "The driver for the USB Wi-Fi adapter (RTL8812BU) crashed or hangs. Restart the device before you use this adapter again."

    /** Two adapters: the first one's driver is no use, the second one's crashed the device before. */
    private fun secondOneCrashed() {
        oneAdapter()
        plug("1-2", "0bda:c811")
        driver("8821cu", "0bda:c811")
        brings("8821cu", "1-2 wlan2 00:0f:00:00:00:02 13")
        file("drv_try").writeText("earlier-boot 8821cu\n")
    }

    @Test fun crashIsNotForgottenForAnotherAdapter() {
        secondOneCrashed()
        brings("88x2bu")   // no interface
        failed(start(), "$restarted (RTL-8821cu). Start again to try it once more.")
        assertEquals(inserted + removed, loads())
        // The next start tries it again, and the device restarts again.
        forgetCalls()
        started()
        assertEquals(inserted + removed + "insmod 8821cu", loads())
        assertEquals(listOf("${boot()} 8821cu"), notes())
        go("stop")
        assertEquals(emptyList<String>(), notes())
        // The first one's driver is refused.
        file("drv_try").writeText("earlier-boot 8821cu\n")
        File(tmp, "refuse_88x2bu").writeText("no\n")
        forgetCalls()
        failed(start(), "$restarted (RTL-8821cu).")
        assertEquals(inserted + "rmmod rtw_core", loads())
    }

    /** The hotspot ran on the first adapter meanwhile, for more than a minute. */
    @Test fun crashIsNotForgottenByAnotherAdaptersRun() {
        secondOneCrashed()
        started()
        assertEquals(listOf("earlier-boot 8821cu", "${boot()} 88x2bu"), notes())
        go("drv_trust wlan1")
        assertEquals(listOf("earlier-boot 8821cu"), notes())
        go("stop")
        assertEquals(listOf("earlier-boot 8821cu"), notes())
        tree("rm -r \$MH_SYS/bus/usb/devices/1-1*")
        forgetCalls()
        failed(start(), "$restarted (RTL-8821cu).")
        assertEquals(emptyList<String>(), loads())
    }

    /** Until the device restarts nothing touches a driver that crashed, nor what it needs. */
    @Test fun secondStartAfterACrash() {
        oneAdapter()
        File(tmp, "crash_88x2bu").writeText("")
        val out = start()
        assertTrue(out, out.contains("ERROR: $dead"))
        assertEquals(inserted, loads())
        repeat(2) {
            forgetCalls()
            assertTrue(start().contains("ERROR: $dead"))
            assertEquals(dead, reason())
            assertEquals(emptyList<String>(), loads())
        }
        go("stop")
        assertEquals(emptyList<String>(), loads())
        assertEquals("rtw_core\n88x2bu\n", file("usb_modules").readText())
        // Another adapter still works, and its driver is unloaded.
        tree("rm -r \$MH_SYS/bus/usb/devices/1-1*")
        plug("1-2", "0bda:c811")
        driver("8821cu", "0bda:c811")
        brings("8821cu", "1-2 wlan2 00:0f:00:00:00:02 13")
        started()
        go("drv_trust wlan2; stop")
        assertEquals(listOf("insmod 8821cu", "rmmod 8821cu"), loads())
        assertEquals(listOf("${boot()} 88x2bu crashed"), notes())
    }

    /** The crash was in a module that two drivers need. */
    @Test fun crashInWhatTheDriverNeeds() {
        oneAdapter()
        File(tmp, "crash_rtw_core").writeText("")
        assertTrue(start().contains("ERROR: $dead"))
        assertEquals(listOf("${boot()} 88x2bu crashed", "${boot()} rtw_core crashed"), notes())
        tree("rm -r \$MH_SYS/bus/usb/devices/1-1*")
        plug("1-2", "0bda:c811")
        driver("8821cu", "0bda:c811", deps = "rtw_core")
        assertTrue(start().contains("ERROR: The driver for the USB Wi-Fi adapter (RTL-8821cu) crashed or hangs."))
        assertEquals(listOf("insmod rtw_core"), loads())
    }

    /** insmod took too long, but its adapter came up after all: used, and unloaded once it has run for a minute. */
    @Test fun slowDriver() {
        oneAdapter()
        File(tmp, "crash_88x2bu").writeText("")
        assertTrue(start().contains("ERROR: $dead"))
        tree("wifi wlan1 rtl_88x2bu $mac 12; usbnet 1-1 wlan1; mkdir -p \$MH_SYS/module/88x2bu/drivers/usb:rtl_88x2bu")
        forgetCalls()
        started()
        go("drv_trust wlan1")
        assertEquals(emptyList<String>(), notes())
        go("stop")
        assertEquals(removed, loads())
    }

    /** The power may go right after a stop: the disk knows by then that the driver is unloaded. */
    @Test fun forgottenOnTheDiskToo() {
        oneAdapter()
        started()
        File(tmp, "order").delete()
        go("stop")
        assertEquals(listOf("sync"), order())
        go("stop")
        assertEquals("nothing to forget, nothing to write", listOf("sync"), order())
        file("drv_try").writeText("earlier-boot 88x2bu\n")
        failed(start(), restarted)
        assertEquals(listOf("sync", "sync"), order())
        started()
        File(tmp, "order").delete()
        go("drv_trust wlan1; drv_trust wlan1")
        assertEquals(listOf("sync"), order())
    }

    /** With a module name that /proc/modules spells differently. */
    @Test fun nameWithADash() {
        car("usb")
        plug("1-1", "0bda:b812")
        driver("rtl-x", "0bda:b812")
        File(tmp, "st/drivers/4.14.133-rtl-x.ko").writeText("driver rtl_x\n")
        file("drivers/index").writeText("4.14.133 rtl-x 4.14.133-rtl-x.ko ${sha256(File(tmp, "st/drivers/4.14.133-rtl-x.ko"))} - 0bda:b812 X\n")
        brings("rtl_x", "1-1 wlan1 $mac 12")
        started()
        assertEquals(listOf("${boot()} rtl_x"), notes())
        go("stop")
        assertEquals(emptyList<String>(), notes())
        file("drv_try").writeText("earlier-boot rtl_x\n")
        failed(start(), "$restarted (X).")
    }

    // ---- the app couldn't install the drivers

    @Test fun driversNotInstalled() {
        car("usb")
        plug("1-1", "0bda:b812")
        val why = "This device has no driver for the USB Wi-Fi adapter that is plugged in (Realtek 802.11ac NIC, 0bda:b812), and SegAP "
        val command = Engine.startCommand("$root/mh_engine.sh", "$root/app", "it's full")
        assertEquals("MH_DRV_ERR='it'\\''s full' sh '$root/mh_engine.sh' start '$root/app'", command)
        assertEquals("sh '/a/mh_engine.sh' start '/a/cfg'", Engine.startCommand("/a/mh_engine.sh", "/a/cfg", null))
        // The engine takes it from there.
        assertEquals("it's full", sh(command.replace(" start '$root/app'", " __test 'echo \"\$DRV_ERR\"'")).second.trim())
        assertEquals("", fn("echo \"\$DRV_ERR\""))
        val out = go("DRV_ERR=\"No space left on device\"; start $root/app")
        failed(out, why + "could not install its own drivers: No space left on device.")
        assertTrue(file("engine.log").readText().contains("the app could not install its USB Wi-Fi drivers: No space left on device"))
        // An older folder that still has the driver is good enough; a damaged one isn't.
        driver("88x2bu", "0bda:b812", "RTL8812BU")
        brings("88x2bu", "1-1 wlan1 $mac 12")
        assertTrue(go("DRV_ERR=full; start $root/app").endsWith("OK"))
        go("stop")
        file("drivers/4.14.133-88x2bu.ko").delete()
        failed(go("DRV_ERR=full; start $root/app"),
            "SegAP's driver for the USB Wi-Fi adapter (RTL8812BU) is missing or damaged on this device and could not be installed again: full. Update")
    }

    @Test fun driversNotInstalledButNotNeeded() {
        car("swlan0")
        val out = go("DRV_ERR=full; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertFalse(file("engine.log").readText().contains("full"))
    }

    // ---- devices that SegAP has no drivers for

    @Test fun noDriverForThisSystem() {
        oneAdapter()
        File(tmp, "proc/kernel/osrelease").writeText("5.4.0\n")
        failed(start(), "This device has no driver for the USB Wi-Fi adapter that is plugged in (Realtek 802.11ac NIC, 0bda:b812), and SegAP has none for its system (5.4.0).")
        assertEquals(emptyList<String>(), loads())
    }

    @Test fun noDriversAtAll() {
        car("usb")
        plug("1-1", "0bda:b812")
        failed(start(), "This device has no driver for the USB Wi-Fi adapter that is plugged in (Realtek 802.11ac NIC, 0bda:b812)")
        assertTrue(go("wifi_ifaces").contains("WIFIUSB 0bda:b812 Realtek 802.11ac NIC"))
        go("stop")
        assertEquals(emptyList<String>(), loads())
        assertEquals("the kernel is never asked to write its disk", emptyList<String>(), order())
    }
}
