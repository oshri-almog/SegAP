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
    /** The app's index; or the one of another folder, for what native/usbwifi/pack.sh wrote (SEGAP_DRIVERS). */
    private val index = File(System.getenv("SEGAP_DRIVERS") ?: "src/main/assets/drivers", "index")

    /**
     * The kernel's part. A module <m> brings the interfaces in ifs_<m> ("<usb device> <iface> <mac> <ifindex>"), or is
     * refused with the text in refuse_<m>, or crashes (crash_<m>); one with a file busy_<m> can't be unloaded. With a
     * file fw_<m> it asks for the firmware files named there, and brings nothing without them. on_<m>: more shell code.
     * dead_<m>: its adapter is broken, the interface can't be opened.
     */
    private val kernel = """
        DRV_TIME=900   # (a busy PC needs a minute for one driver)
        sleep() { command sleep 0.1; [ -z "${'$'}w_max" ] || wait ${'$'}! 2>/dev/null; return 0; }   # (see WifiEngineHarness)
        sync() { echo sync >> ${'$'}R/order; }
        insmod() { case "${'$'}1" in */sprdwl_ng.ko) note "insmod sprdwl_ng"; driver_in; return 0 ;; esac
          read -r x m x < "${'$'}1"; note "insmod ${'$'}m"
          echo "insmod ${'$'}m, noted: ${'$'}(cat ${'$'}ST/drv_try) / ${'$'}(tr '\n' ' ' < ${'$'}ST/usb_modules)" >> ${'$'}R/order
          [ -f ${'$'}R/refuse_${'$'}m ] && { cat ${'$'}R/refuse_${'$'}m >&2; return 1; }
          echo "${'$'}m 1 0 - Live" >> ${'$'}MODULES
          [ -f ${'$'}R/crash_${'$'}m ] && return 139
          . ${'$'}R/makers.sh; mkdir -p "${'$'}SYS/module/${'$'}m/drivers/usb:rtl_${'$'}m"
          [ -f ${'$'}R/on_${'$'}m ] && . ${'$'}R/on_${'$'}m
          [ -f ${'$'}R/fw_${'$'}m ] && { echo "${'$'}m: ${'$'}(cat ${'$'}FWP)" >> ${'$'}R/asked
            for x in ${'$'}(cat ${'$'}R/fw_${'$'}m); do [ -f "${'$'}(cat ${'$'}FWP)/${'$'}x" ] || return 0; done; }
          [ -f ${'$'}R/ifs_${'$'}m ] && while read -r b i a x; do [ -e ${'$'}SYS/bus/usb/devices/${'$'}b ] || continue
            wifi ${'$'}i rtl_${'$'}m ${'$'}a ${'$'}x; usbnet ${'$'}b ${'$'}i; [ ! -f ${'$'}R/dead_${'$'}m ] || touch ${'$'}SYS/class/net/${'$'}i/dead; done < ${'$'}R/ifs_${'$'}m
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
    private fun driver(m: String, ids: String, chip: String = "RTL-$m", deps: String = "-", release: String = "4.14.133", firmware: String = "") {
        val f = File(tmp, "st/drivers/$release-$m.ko").apply { parentFile!!.mkdirs(); writeText("driver $m for $release\n") }
        file("drivers/index").appendText("$release $m ${f.name} ${sha256(f)} $deps $ids $chip${if (firmware == "") "" else " $firmware"}\n")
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
            assertTrue(l, f.size in 7..8)
            assertTrue(l, f[3].matches(Regex("[0-9a-f]{64}")))
            // The file is the one the line describes, for that kernel, and under its own name (SegAP couldn't unload it).
            val ko = File(index.parentFile, f[2])
            assertEquals(l, f[3], sha256(ko))
            val text = ko.readText(Charsets.ISO_8859_1)
            assertTrue(l, text.contains("\u0000name=${f[1]}\u0000") && text.contains("vermagic=${f[0]} "))
            assertTrue(l, f[4] == "-" || f[4].split(",").all { d -> lines.any { it.first() == f[0] && it[1] == d } })
            assertTrue(l, f[5] == "-" || f[5].split(",").all { it.matches(Regex("[0-9a-f]{4}:[0-9a-f]{4}")) })
            for (w in f.getOrNull(7)?.split(",").orEmpty()) {
                assertEquals(w, w.substringAfter('='), sha256(File(index.parentFile, "fw/" + w.substringBefore('='))))
                assertTrue(w, text.contains("\u0000firmware=${w.substringBefore('=')}\u0000"))
            }
        }
        // Each adapter has one driver, and the engine finds it, with everything it needs in the right order.
        File(tmp, "st/drivers").mkdirs()
        file("drivers/index").writeText(index.readText())
        for ((release, own) in lines.groupBy { it[0] }) {
            val ids = own.flatMap { f -> f[5].split(",").filter { it != "-" }.map { it to f } }
            assertEquals(emptyList<String>(), ids.groupBy { it.first }.filter { it.value.size > 1 }.keys.toList())
            File(tmp, "proc/kernel/osrelease").writeText("$release\n")
            // (Not all of them: there are hundreds.)
            val some = ids.groupBy { it.second }.values.flatMap { listOf(it.first(), it.last()) }
            File(tmp, "ids").writeText(some.joinToString("") { it.first + "\n" })
            assertEquals(some.map { it.second.joinToString(" ") }, fn("while read -r u; do usb_driver_for \$u; done < $root/ids").lines().filter { it.isNotEmpty() })
            for (f in own) {
                val order = fn("usb_drv_files ${f[1]}").lines().map { it.split(" ") }
                assertEquals(f[1], order.last()[0])
                order.forEachIndexed { i, o ->
                    val l = own.single { it[1] == o[0] }
                    assertEquals(listOf(l[1], l[2], l[3]) + l.drop(7), o)
                    assertTrue(o[0], l[4] == "-" || l[4].split(",").all { n -> order.take(i).any { it[0] == n } })
                }
            }
        }
        // Nothing in the folder that no line names, except the licences.
        val named = lines.flatMap { f -> listOf(f[2]) + f.getOrNull(7)?.split(",").orEmpty().map { "fw/" + it.substringBefore('=') } } + "index"
        val there = index.parentFile!!.walk().filter { it.isFile }.map { it.relativeTo(index.parentFile!!).invariantSeparatorsPath }
        assertEquals(emptyList<String>(), there.filterNot { it in named || it.substringAfterLast('/').startsWith("LICENCE") || it in listOf("COPYING", "SOURCES.md") }.toList())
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

    /** The first driver took so long that the start would run into the app's limit with another one. */
    @Test fun noTimeForAnotherDriver() {
        oneAdapter()
        brings("88x2bu")
        plug("1-2", "0bda:c811")
        driver("8821cu", "0bda:c811")
        brings("8821cu", "1-2 wlan2 00:0f:00:00:00:02 13")
        val out = go("eval \"real_\$(declare -f usb_drv_load)\"; usb_drv_load() { real_usb_drv_load \"\$@\"; ul_r=\$?; DRV_TIME=0; return \$ul_r; }; start $root/app")
        failed(out, "SegAP loaded the driver for the USB Wi-Fi adapter (RTL8812BU), but the adapter did not start with it.")
        assertEquals(inserted + removed, loads())
        assertTrue(file("engine.log").readText().contains("no time left to try the driver 8821cu"))
    }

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

    // ---- a driver that gives its adapter up: it closes the interface, hostapd goes on, "up" is refused until it is loaded again

    private val again = "The USB Wi-Fi adapter stopped working. Start again: SegAP then loads its driver anew. If that does not help, unplug the adapter, plug it in again, then start again."
    private val broken = "The USB Wi-Fi adapter does not work any more. Unplug it, plug it in again, then start again."
    private val cause = "RTW: ERROR usb rx error -71: adapter given up"
    private val net = "\$SYS/class/net/wlan1"

    /** The driver gives wlan1's adapter up, with [why] in the kernel's log. */
    private fun giveUp(why: String = cause) = "echo 0x1002 > $net/flags; rm -f $net/carrier; touch $net/dead" +
        (if (why == "") "" else "; gu=\$(cat \$R/dmesg 2>/dev/null | wc -l); echo \"[  93.\$((100000 + gu))] $why\" >> \$R/dmesg; " +
            "echo \"[  93.\$((100001 + gu))] RTW: ERROR wlan1 adapter is dead, reload the module\" >> \$R/dmesg")

    /** The watchdog; it is ended at its [max]th pass. The number of passes. */
    private fun watched(before: String, max: Int = 30): Int {
        val f = File(tmp, "passes5").apply { delete() }
        go("$quiet; $before; sleep() { [ \"\$1\" = 5 ] || return 0; echo x >> \$R/passes5; [ \$(wc -l < \$R/passes5) -lt $max ] || exit; }; watchdog")
        return f.readLines().size
    }
    private fun log() = file("engine.log").readText()

    @Test fun adapterGivenUpWhileItRuns() {
        oneAdapter()
        File(tmp, "dmesg").writeText("[  1.000000] an old one: adapter given up\n")
        started()
        forgetCalls()
        assertEquals("30 s", 6, watched(giveUp()))
        assertEquals(again, reason())
        assertEquals("failed", file("state").readText().trim())
        assertEquals(listOf("hostapd ends") + removed, calls())
        assertTrue(log(), Regex("""kernel: \[  93\.\d+] """ + Regex.escape(cause) + "\n").containsMatchIn(log()))
        assertFalse(log(), log().contains("an old one"))
        assertEquals("no crash", emptyList<String>(), notes())
        // The next start loads the driver again.
        forgetCalls()
        started()
        assertEquals(inserted, loads())
        assertEquals("running", file("state").readText().trim())
        // hostapd ended as well.
        watched("${giveUp()}; rm \$R/hostapd.pid")
        assertEquals(again, reason())
        // Its link is off, without a word.
        started()
        assertEquals(6, watched("echo 0 > $net/carrier"))
        assertEquals(again, reason())
    }

    /** ...or it is started again before the watchdog has ended the hotspot. */
    @Test fun restartWithADeadAdapter() {
        oneAdapter()
        started()
        for (why in listOf("", cause)) {
            forgetCalls()
            val out = go("${giveUp(why)}; start $root/app")
            assertTrue(out, out.endsWith("OK"))
            assertEquals(removed + inserted, loads())
            assertFalse(calls().toString(), "UNDER HOSTAPD" in calls())
            assertTrue(log(), log().contains("the USB Wi-Fi adapter had stopped working"))
            assertEquals(why != "", log().contains("had stopped working - kernel: [  93.") && log().contains(cause))
            assertEquals(listOf("${boot()} 88x2bu"), notes())
        }
    }

    /** Only the link is off. After a short sleep that is a good adapter: hostapd turns it on again, the driver stays. */
    @Test fun restartAfterAShortSleep() {
        oneAdapter()
        started()
        forgetCalls()
        val out = go("eval \"real_\$(declare -f setsid)\"; setsid() { real_setsid \"\$@\"; case \"\$1\" in *hostapd) echo 1 > $net/carrier ;; esac; }; " +
            "echo 0 > $net/carrier; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals(emptyList<String>(), loads())
        assertFalse(log(), log().contains("stopped working"))
        // It stays off: a dead one, after all. The next start loads the driver again.
        failed(go("echo 0 > $net/carrier; start $root/app"), again)
        started()
        assertEquals(removed + inserted, loads())
    }

    /** The AR9271's driver closes nothing when the adapter's firmware has crashed: it says so in a parameter. */
    @Test fun crashedFirmware() {
        car("usb")
        plug("1-1", "0cf3:9271")
        driver("ath9k_htc", "0cf3:9271", "AR9271")
        brings("ath9k_htc", "1-1 wlan1 $mac 12")
        val dead = "\$SYS/module/ath9k_htc/parameters/target_dead"
        on("ath9k_htc", "mk $dead 0")
        started()
        assertEquals("goes on", 9, watched("echo 1 > $net/carrier", 9))
        val line = "[  93.100000] ath: phy1: the firmware does not answer any more, reload the module"
        forgetCalls()
        assertEquals("30 s", 6, watched("echo 1 > $dead; echo '$line' >> \$R/dmesg"))
        assertEquals(again, reason())
        assertTrue(log(), log().contains("kernel: $line"))
        assertEquals(listOf("hostapd ends", "rmmod ath9k_htc"), calls())
        started()
        // Started again before that.
        forgetCalls()
        val out = go("echo 1 > $dead; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals(listOf("rmmod ath9k_htc", "insmod ath9k_htc"), loads())
        // Another adapter's hotspot doesn't mind.
        assertEquals("goes on", 9, watched("echo 1 > $dead; echo DRIVER=other > $net/device/uevent", 9))
    }

    /** Nobody knew it: the start finds out when it opens the interface. */
    @Test fun startOnADeadAdapter() {
        oneAdapter()
        started()
        file("state").writeText("starting\n")   // (a start that was killed)
        File(tmp, "hostapd.pid").delete()
        forgetCalls()
        var out = go("${giveUp()}; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals(removed + inserted, loads())
        assertTrue(log(), log().contains("wlan1 can't be turned on (RTNETLINK answers: I/O error)") && log().contains(cause))
        assertEquals("wlan1", file("iface").readText().trim())
        assertEquals(listOf("${boot()} 88x2bu"), notes())

        // Loading it again doesn't help.
        File(tmp, "dead_88x2bu").writeText("")
        forgetCalls()
        failed(go("${giveUp()}; start $root/app"), broken)
        assertEquals(removed + inserted + removed, loads())
        assertFalse(calls().any { it.startsWith("hostapd interface") })
        assertEquals("not twice, when this start has just loaded it", broken, start().let { reason() })
        assertEquals(inserted, loads().takeLast(4).take(2))
        assertEquals(removed + inserted + removed + inserted + removed, loads())
        assertEquals(emptyList<String>(), notes())
        File(tmp, "dead_88x2bu").delete()

        // It doesn't show up any more once its driver is unloaded.
        started()
        out = go("${giveUp()}; eval \"real_\$(declare -f rmmod)\"; rmmod() { real_rmmod \$1; rm -rf \$SYS/bus/usb/devices/1-1*; }; start $root/app")
        failed(out, broken)
    }

    /** The device's own driver: SegAP doesn't unload it. */
    @Test fun deadAdapterWithTheDevicesDriver() {
        car("usb")
        tree("dongle 1-1 wlan1 $mac 12; touch \$MH_SYS/class/net/wlan1/dead")
        failed(start(), broken)
        assertEquals(emptyList<String>(), loads())
        tree("rm \$MH_SYS/class/net/wlan1/dead")
        started()
        watched(giveUp())
        assertEquals(broken, reason())
        assertEquals(emptyList<String>(), loads())
    }

    /** Given up while hostapd starts, and it ends or goes on: not the settings' fault. */
    @Test fun givenUpWhileHostapdStarts() {
        oneAdapter()
        for (hostapd in listOf(":", "echo 99 > \$R/hostapd.pid")) {
            val dies = "setsid() { case \"\$1\" in *hostapd) ${giveUp()}; $hostapd ;; esac; }"
            failed(go("$dies; start $root/app"), broken)   // (loaded just now)
            started()
            failed(go("$dies; start $root/app"), again)
            assertFalse(file("usb_modules").exists())
        }
    }

    /** A restart after a sleep whose cleanup could not unload the driver. */
    @Test fun wakeWithADeadAdapter() {
        oneAdapter()
        started()
        File(tmp, "hostapd.pid").delete()
        forgetCalls()
        go(giveUp())
        val log = wakeStart()
        assertEquals(log, listOf("1"), tries(log))
        assertTrue(log, log.contains("the hotspot is back after the sleep"))
        assertEquals(removed + inserted, loads())
        assertEquals("running", file("state").readText().trim())
    }

    /** A dead adapter that doesn't show up any more once its driver is unloaded: it is still in its socket. */
    @Test fun wakeWithADeadAdapterThatIsNotSeenAnyMore() {
        oneAdapter()
        val vanishes = "eval \"real_\$(declare -f rmmod)\"; rmmod() { real_rmmod \$1; rm -rf \$SYS/bus/usb/devices/1-1*; }"
        // The watchdog has unloaded the driver.
        started()
        watched("$vanishes; ${giveUp()}")
        assertEquals(again, reason())
        var log = wakeStart()
        assertEquals(log, emptyList<String>(), tries(log))
        assertEquals("failed", file("state").readText().trim())
        assertEquals(broken, reason())
        // The restart does it, and doesn't find the adapter any more at its second look.
        plug("1-1", "0bda:b812")
        started()
        File(tmp, "hostapd.pid").delete()
        go(giveUp())
        file("reason").writeText("lost\n")
        log = wakeStart(vanishes)
        assertEquals(log, listOf("1"), tries(log))
        assertEquals(broken, reason())
        // Pulled out.
        plug("1-1", "0bda:b812")
        started()
        watched("rm -r $net \$SYS/bus/usb/devices/1-1*")
        wakeStart()
        assertEquals("The USB Wi-Fi adapter was unplugged. Plug it in, then start again.", reason())
    }

    /** SegAP closes the interface itself, and hostapd does when it starts: never a dead adapter. */
    @Test fun closedForAMoment() {
        oneAdapter()
        val spy = "eval \"real_\$(declare -f ip)\"; ip() { real_ip \"\$@\"; ip_r=\$?; case \"\$*\" in *' down') echo x >> \$R/downs; " +
            "usb_dead wlan1 && [ \"\$(cat \$ST/state)\" = running ] && note \"dead at \$*\" ;; esac; return \$ip_r; }"
        repeat(2) { assertTrue(go("$spy; start $root/app").endsWith("OK")) }
        assertEquals(inserted, loads())
        go("$spy; stop")
        assertTrue(File(tmp, "downs").readLines().size >= 4)
        assertFalse(calls().toString(), calls().any { it.startsWith("dead at") })
        // hostapd closes it for its first seconds, longer than the watchdog would wait.
        val slow = "h=0; sleep() { command sleep 0.05; [ -f \$R/hostapd.pid ] || return 0; h=\$((h + 1)); [ \$h != 9 ] || echo 0x1003 > $net/flags; }; " +
            "setsid() { case \"\$1\" in *hostapd) echo 99 > \$R/hostapd.pid; echo 0x1002 > $net/flags ;; esac; }"
        val out = go("$slow; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        // Closed at the moment of an Apply only.
        forgetCalls()
        assertTrue(go("echo 0x1002 > $net/flags; sleep() { [ ! -f \$R/hostapd.pid ] || echo 0x1003 > $net/flags; }; start $root/app").endsWith("OK"))
        assertEquals(emptyList<String>(), loads())
        // The watchdog looks at nothing while a hotspot starts, and has patience after that.
        val story = "sleep() { [ \"\$1\" = 5 ] || return 0; echo x >> \$R/passes5; case \$(wc -l < \$R/passes5) in 10) echo running > \$ST/state ;; " +
            "15) echo 0x1003 > $net/flags ;; 16) echo 0x1002 > $net/flags ;; 20) echo 0x1003 > $net/flags ;; 30) note goes on; exit ;; esac; }"
        go("$quiet; echo starting > \$ST/state; echo 0x1002 > $net/flags; $story; watchdog")
        assertTrue(calls().toString(), "goes on" in calls())
    }

    /** hostapd's word for it, in the Log. */
    @Test fun interfaceDisabledInTheLog() {
        oneAdapter()
        started()
        fun says(line: String, before: String): String {
            file("engine.log").writeText("")
            go("$before; watchdog() { :; }; sleep() { exit; }; logcat() { echo \"12-28 10:00:00.000  99  99 I hostapd : $line\"; }; daemon")
            return log()
        }
        val closed = "wlan1: INTERFACE-DISABLED"
        assertEquals("open again", "", says(closed, ":"))
        assertTrue(says(closed, giveUp("")).endsWith("the USB Wi-Fi adapter's interface wlan1 was closed (no reason in the kernel log)\n"))
        assertEquals("while it starts", "", says(closed, "echo starting > \$ST/state"))
        file("state").writeText("running\n")
        val given = says(closed, giveUp())
        assertTrue(given, given.contains("the driver has given the USB Wi-Fi adapter up and closed its interface wlan1 - kernel: [  93.") && given.endsWith("$cause\n"))
        assertEquals("another one", "", says("wlan2: INTERFACE-DISABLED", ":"))
        // The words of the other drivers.
        fun why(vararg lines: String): String {
            File(tmp, "dmesg").writeText((listOf("[1.0] x: load the module again", "[2.0] mark") + lines).joinToString("\n") + "\n")
            file("kmsg").writeText("[2.0] mark\n")
            return go("usb_why")
        }
        assertEquals("", why("[3.0] usb 1-1: new high-speed USB device", "[3.1] RTW: ERROR USB receive error -71"))
        val last = "[3.2] RTW: ERROR the USB adapter does not answer, interface closed: load the module again"
        assertEquals("[3.1] RTW: ERROR USB receive error -71", why("[3.1] RTW: ERROR USB receive error -71", last))
        assertEquals(last, why(last))
        assertEquals("[3.1] 8192cu: USB read does not work any more (-32)", why("[3.1] 8192cu: USB read does not work any more (-32)", "[3.2] 8192cu: interface closed, load the module again"))
    }

    /** The log gets the kernel's words as they are, once: Android's echo changes backslashes (bash's does with xpg_echo). */
    @Test fun kernelLineWithABackslash() {
        val line = "[3.0] RTW: a\\\\b\\c: adapter given up"
        File(tmp, "dmesg").writeText("$line\n")
        go("shopt -s xpg_echo; usb_log_why; usb_log_why")
        assertEquals(1, log().trim().lines().size)
        assertTrue(log(), log().endsWith("kernel: $line\n"))
    }

    /** An adapter that doesn't answer keeps insmod for a long time: slow, not crashed. */
    @Test fun insmodTakesHalfAMinute() {
        oneAdapter()
        on("88x2bu", "n=0; while [ \$(wc -l < \$R/halves) -lt 60 ] && [ \$n -lt 300 ]; do command sleep 0.1; n=\$((n + 1)); done")
        val out = go("sleep() { [ \"\$1\" != 0.5 ] || echo x >> \$R/halves; command sleep 0.05; }; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals(inserted, loads())
        assertEquals(listOf("${boot()} 88x2bu"), notes())
    }

    /** A stop while its insmod is still at work: unloaded once that is over. */
    @Test fun stopWaitsForInsmod() {
        oneAdapter()
        started()
        File(tmp, "modules").let { it.writeText(it.readText().replace("88x2bu 1 0 - Live", "88x2bu 1 0 - Loading 0x0")) }
        forgetCalls()
        go("h=0; sleep() { h=\$((h + 1)); [ \$h != 30 ] || sed -i s/Loading/Live/ \$MODULES; }; eval \"real_\$(declare -f rmmod)\"; " +
            "rmmod() { if grep -q \"^\$1 .* Loading\" \$MODULES; then note busy; return 1; fi; real_rmmod \$1; }; stop")
        assertEquals(listOf("hostapd ends") + removed, calls())
        assertEquals(emptyList<String>(), notes())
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

    /** The restart after a sleep, from where the watchdog has cleaned up; its log. */
    private fun wakeStart(before: String = ":"): String {
        File(tmp, "app").copyRecursively(File(tmp, "st/cfg"), overwrite = true)
        mapOf("state" to "failed", "iface" to "-", "radio" to "usb generic -", "wake" to "1 0", "engine.log" to "before")
            .forEach { (f, v) -> file(f).writeText("$v\n") }
        go("wake_app() { :; }; $before; wake_start; wait")
        return file("engine.log").readText()
    }
    private fun tries(log: String) = Regex("""\(try (\d) of 3\)""").findAll(log).map { it.groupValues[1] }.toList()

    /** Only a person tries a driver again that crashed the device. */
    @Test fun crashedDriverIsNotLoadedByARestart() {
        oneAdapter()
        file("drv_try").writeText("earlier-boot 88x2bu\n")
        var log = wakeStart()
        assertEquals(log, listOf("1"), tries(log))
        assertEquals("$restarted (RTL8812BU), so the hotspot did not start again by itself.", reason())
        assertEquals("failed", file("state").readText().trim())
        assertEquals(emptyList<String>(), loads())
        assertEquals(listOf("earlier-boot 88x2bu"), notes())
        failed(start(), "$restarted (RTL8812BU). Start again to try it once more.")
        started()
        go("stop")
        // Crashed since the device started: no other try is of any use.
        file("drv_try").writeText("${boot()} 88x2bu crashed\n")
        forgetCalls()
        log = wakeStart()
        assertEquals(log, listOf("1"), tries(log))
        assertEquals(dead, reason())
        assertEquals(emptyList<String>(), loads())
        // Any other failure is tried again.
        file("drv_try").delete()
        File(tmp, "refuse_88x2bu").writeText("no\n")
        log = wakeStart()
        assertEquals(log, listOf("1", "2", "3"), tries(log))
    }

    /** The end of a hotspot may crash a driver too, however long it has run: noted before anything touches the adapter. */
    @Test fun notedAgainWhileItIsUnloaded() {
        val watch = "eval \"real_\$(declare -f rmmod)\"; rmmod() { echo \"\$1: \$(cat \$ST/drv_try)\" >> \$R/seen; real_rmmod \$1; }; " +
            "eval \"real_\$(declare -f ip)\"; ip() { case \"\$*\" in *' down') echo \"down: \$(cat \$ST/drv_try)\" >> \$R/seen ;; esac; real_ip \"\$@\"; }"
        fun seen() = File(tmp, "seen").let { f -> f.readLines().distinct().also { f.delete() } }
        oneAdapter()
        val all = listOf("down", "88x2bu", "rtw_core").map { "$it: ${boot()} 88x2bu" }
        started()
        go("drv_trust wlan1")
        assertEquals(emptyList<String>(), notes())
        go("$watch; stop")
        assertEquals(all, seen())
        assertEquals(emptyList<String>(), notes())
        // The watchdog's cleanup.
        started()
        go("drv_trust wlan1")
        File(tmp, "hostapd.pid").delete()
        go("$watch; $quiet; watchdog")
        assertEquals(all, seen())
        assertEquals(emptyList<String>(), notes())
        // It can't be unloaded, but nothing happened: trusted as before.
        started()
        go("drv_trust wlan1")
        File(tmp, "busy_88x2bu").writeText("")
        go("stop")
        assertEquals(emptyList<String>(), notes())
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

    // ---- firmware files, which the kernel reads from the folder that a parameter of its names

    private val parameter get() = File(tmp, "sys/module/firmware_class/parameters/path")
    private val ours get() = "$root/st/drivers/fw"
    private val fw = "chips/a-1.4.0.fw"

    /** The parameter's value; "" also for the zero byte that empties it. */
    private fun path() = parameter.readText().removeSuffix("\n").removeSuffix("\u0000")
    private fun asked() = File(tmp, "asked").takeIf { it.exists() }?.readLines().orEmpty()

    /** [oneAdapter], whose driver needs a firmware. [before]: the kernel's folder until then. */
    private fun firmwareAdapter(before: String = "", iface: String = "usb") {
        parameter.apply { parentFile!!.mkdirs(); writeText(before + "\n") }
        car(iface)
        plug("1-1", "0bda:b812")
        val f = file("drivers/fw/$fw").apply { parentFile!!.mkdirs(); writeText("firmware") }
        driver("rtw_core", "-", "-")
        driver("88x2bu", "0bda:b812,2357:0138", "RTL8812BU", "rtw_core", firmware = "$fw=${sha256(f)}")
        brings("88x2bu", "1-1 wlan1 $mac 12")
        File(tmp, "fw_88x2bu").writeText(fw)
        File(tmp, "fw_rtw_core").writeText("")   // (only says which folder was set)
    }

    private fun on(m: String, code: String) = File(tmp, "on_$m").writeText(code + "\n")
    private fun pathIsBack(value: String = "") {
        assertEquals(value, path())
        assertFalse(file("fw_path").exists())
        assertFalse(file("fw").exists())
    }

    @Test fun firmwareFolderOnlyWhileItLoads() {
        firmwareAdapter()
        started()
        assertEquals(listOf("rtw_core: ", "88x2bu: $ours"), asked())
        pathIsBack()
        assertEquals("a line end or nothing would not empty it", listOf<Byte>(0), parameter.readBytes().toList())
        assertTrue(fn("usb_drv_files 88x2bu").lines().last().endsWith(" $fw=${sha256(file("drivers/fw/$fw"))}"))
        parameter.writeText("theirs\n")
        go("status; stop")
        assertEquals("not touched again", "theirs\n", parameter.readText())
        assertEquals(inserted + removed, loads())
    }

    @Test fun noFirmwareNoFolder() {
        oneAdapter()
        parameter.apply { parentFile!!.mkdirs(); writeText("/x\n") }
        File(tmp, "fw_88x2bu").writeText("")
        started()
        assertEquals(listOf("88x2bu: /x"), asked())
        assertEquals("/x\n", parameter.readText())
    }

    /** The kernel may read the file only once the adapter has started anew. */
    @Test fun folderStaysUntilTheAdapterIsThere() {
        firmwareAdapter("/vendor/firmware")
        File(tmp, "ifs_88x2bu").renameTo(File(tmp, "later"))
        on("88x2bu", "touch \$R/loaded")
        val late = "sleep() { command sleep 0.1; [ -f \$R/loaded ] || return 0; echo x >> \$R/ticks; [ \$(wc -l < \$R/ticks) = 4 ] || return 0" +
            "\n echo \"late: \$(cat \$FWP)\" >> \$R/asked; . \$R/makers.sh; wifi wlan1 rtl_88x2bu $mac 12; usbnet 1-1 wlan1; }"
        val out = go("$late; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals("late: $ours", asked().last())
        pathIsBack("/vendor/firmware")
    }

    @Test fun changedFirmwareIsNotLoaded() {
        firmwareAdapter("/x")
        file("drivers/fw/$fw").appendText("x")
        failed(start(), "SegAP's driver for the USB Wi-Fi adapter (RTL8812BU) is missing or damaged on this device.")
        assertTrue(file("engine.log").readText().contains("driver file of 88x2bu missing or changed (fw/$fw)"))
        file("drivers/fw/$fw").delete()
        failed(start(), "SegAP's driver for the USB Wi-Fi adapter (RTL8812BU) is missing or damaged on this device.")
        assertFalse("insmod 88x2bu" in loads())
        assertEquals("/x\n", parameter.readText())
    }

    /** Every way in which loading can fail. */
    @Test fun folderIsPutBackAfterAFailure() {
        firmwareAdapter("/some where/fw")
        File(tmp, "refuse_88x2bu").writeText("no\n")
        failed(start(), "This device's system refused the driver")
        pathIsBack("/some where/fw")
        File(tmp, "refuse_88x2bu").delete()
        brings("88x2bu")
        failed(start(), "SegAP loaded the driver for the USB Wi-Fi adapter (RTL8812BU), but the adapter did not start with it.")
        pathIsBack("/some where/fw")
        // The next one needs none, and doesn't see the folder.
        plug("1-2", "0bda:c811")
        driver("8821cu", "0bda:c811")
        brings("8821cu", "1-2 wlan2 00:0f:00:00:00:02 13")
        File(tmp, "fw_8821cu").writeText("")
        started()
        assertEquals("8821cu: /some where/fw", asked().last())
        go("stop")
        tree("rm -r \$MH_SYS/bus/usb/devices/1-2*")
        // Killed by the kernel.
        File(tmp, "crash_88x2bu").writeText("")
        assertTrue(start().contains("ERROR: $dead"))
        pathIsBack("/some where/fw")
    }

    @Test fun folderIsPutBackWhenLoadingHangs() {
        firmwareAdapter()
        on("88x2bu", "touch \$R/hangs; n=0; while [ -f \$R/hangs ] && [ \$n -lt 300 ]; do command sleep 0.2; n=\$((n + 1)); done; return 1")
        val out = start()
        val hung = File(tmp, "hangs").delete()
        assertTrue(out, hung && out.contains("ERROR: $dead"))
        pathIsBack()
        assertEquals(listOf("${boot()} 88x2bu crashed"), notes())
    }

    private val engine get() = "sh ./mh_engine.sh __test \". ./android.sh; . ./kernel.sh;"

    @Test fun stopWhileItLoads() {
        firmwareAdapter("/x")
        on("88x2bu", "$engine stop\" > /dev/null; cat \$FWP >> \$R/stopped")
        start()
        assertEquals("/x", File(tmp, "stopped").readText().trim())
        pathIsBack("/x")
        go("stop")
        assertEquals(listOf("mali_kbase", "sprdwl_ng"), modules())
    }

    /** For code within [engine]: the start that is at work is "mh_engine.sh [args]" (the test's own has another command line). */
    private fun alive(args: String) = "pid_ok() { [ -d /proc/\\$1 ] && echo \\\"sh mh_engine.sh $args \\\" | grep -q -- \\\"\\$2\\\"; };"

    /** The app comes back with a restart after a sleep, and asks for the status every 3 s. */
    @Test fun statusWhileARestartLoadsTheDriver() {
        firmwareAdapter()
        on("88x2bu", "$engine ${alive("wake-start")} status\" > /dev/null")
        val log = wakeStart()
        assertEquals(log, listOf("1"), tries(log))
        assertEquals("88x2bu: $ours", asked().last())
        assertEquals("running", file("state").readText().trim())
        pathIsBack()
    }

    /** The start is gone in the middle: the next status puts it back, the next start and stop too. */
    @Test fun startKilledWhileItLoads() {
        firmwareAdapter("/x")
        val alive = alive("start /x")
        on("88x2bu", "$engine $alive status\" > /dev/null; cat \$FWP > \$R/meanwhile; kill -9 \$\$; exit")
        for (next in listOf("status", "stop", "start $root/app")) {
            assertFalse(start().endsWith("OK"))
            assertEquals("a status doesn't take it from a start that is at work", "$root/st/fw", File(tmp, "meanwhile").readLines().last())
            assertEquals("$root/st/fw", path())
            assertTrue(file("fw_path").exists())
            if (next.startsWith("start")) File(tmp, "on_88x2bu").delete()
            val out = go(next)
            if (next.startsWith("start")) assertTrue(out, out.endsWith("OK"))
            pathIsBack("/x")
        }
    }

    /** Another engine process, for which the start in the test's shell is one that is at work. */
    private fun other(command: String) = "sh ./mh_engine.sh __test '. ./other.sh; $command' > /dev/null".also {
        File(tmp, "other.sh").writeText(". ./android.sh; . ./kernel.sh\npid_ok() { [ -n \"\$1\" ] && [ -d /proc/\$1 ] && [ \"\$2\" = \"mh_engine[.]sh start \" ]; }\n")
    }

    /** A status in the moment in which the start writes down the old value. */
    @Test fun statusWhileTheNoteIsWritten() {
        firmwareAdapter("/x")
        File(tmp, "race.sh").writeText("printf() { [ \"\$2\" = \"\$(this_boot) \$\$\" ] && { echo x >> \$R/raced; ${other("status")}; }; command printf \"\$@\"; }\n")
        val out = go(". ./race.sh; start $root/app")
        assertEquals("x\n", File(tmp, "raced").readText())
        assertTrue(out, out.endsWith("OK"))
        assertEquals("88x2bu: $root/st/fw", asked().last())
        pathIsBack("/x")
    }

    /** A stop after that, before the kernel has the new value: the start knows the old one without its note. */
    @Test fun stopBeforeTheFolderIsSet() {
        firmwareAdapter("/x")
        File(tmp, "race.sh").writeText("fw_path_write() { [ \"\$1\" = \$ST/fw ] && { echo x >> \$R/raced; ${other("stop")}; }; printf '%s' \"\$1\" > \$FWP; }\n")
        go(". ./race.sh; start $root/app")
        assertEquals("x\n", File(tmp, "raced").readText())
        pathIsBack("/x")
        started()
        pathIsBack("/x")
    }

    /** A folder of the device's own is only away while it has to be: other users than root don't get through ours. */
    @Test fun ownFolderGoesBackEarly() {
        val watch = "sleep() { command sleep 0.05; [ -f \$R/loaded ] && { cat \$FWP; echo; } | tr -d '\\0' | grep . >> \$R/ticks; return 0; }"
        fun ticks() = File(tmp, "ticks").run { readLines().also { delete() } }
        firmwareAdapter("/x")
        brings("88x2bu")
        on("88x2bu", "touch \$R/loaded")
        failed(go("$watch; start $root/app"), "SegAP loaded the driver for the USB Wi-Fi adapter (RTL8812BU), but the adapter did not start with it.")
        val t = ticks()
        assertTrue("$t", t.size >= 20 && t.count { it == "$root/st/fw" } <= 4 && t.takeLast(16).all { it == "/x" })
        assertTrue(file("engine.log").readText().contains("this device's own firmware folder: /x"))
        pathIsBack("/x")
        // Without one nobody misses anything.
        parameter.writeText("\n")
        File(tmp, "loaded").delete()
        go("$watch; start $root/app")
        assertEquals(20, ticks().takeLast(20).count { it == ours })
        pathIsBack()
    }

    /** ...but it is still ours when an adapter comes back that was away while the driver was loaded. */
    @Test fun folderWaitsForAnAdapterThatIsAway() {
        firmwareAdapter("/x")
        File(tmp, "ifs_88x2bu").delete()
        on("88x2bu", "rm -r \$SYS/bus/usb/devices/1-1*; touch \$R/loaded")
        val late = "sleep() { command sleep 0.1; [ -f \$R/loaded ] || return 0; echo x >> \$R/ticks; [ \$(wc -l < \$R/ticks) = 6 ] || return 0" +
            "\n echo \"late: \$(cat \$FWP)\" >> \$R/asked; . \$R/makers.sh; usb 1-1 0bda b812 Realtek X; wifi wlan1 rtl_88x2bu $mac 12; usbnet 1-1 wlan1; }"
        val out = go("$late; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals("late: $root/st/fw", asked().last())
        pathIsBack("/x")
    }

    @Test fun startEndedWhileItLoads() {
        firmwareAdapter("/x")
        on("88x2bu", "kill \$\$; command sleep 1")
        assertFalse(start().endsWith("OK"))
        pathIsBack("/x")
    }

    /** After a restart of the device the kernel has its own value again. */
    @Test fun folderNoteFromAnEarlierBoot() {
        firmwareAdapter()
        file("fw_path").writeText("earlier-boot 1\n/old.\n")
        go("status")
        assertFalse(file("fw_path").exists())
        assertEquals("\n", parameter.readText())
        // Ours without a note is nobody's value.
        parameter.writeText("$ours\n")
        started()
        pathIsBack()
    }

    @Test fun folderChangedBySomeoneElse() {
        firmwareAdapter("/x")
        on("88x2bu", "sleep 1; [ -f \$R/ifs_88x2bu ] && . \$R/makers.sh && wifi wlan1 rtl_88x2bu $mac 12 && usbnet 1-1 wlan1; echo /new > \$FWP; return 0")
        started()
        assertEquals("/new\n", parameter.readText())
        assertFalse(file("fw_path").exists())
    }

    /** The other drivers of the device find their files in the meantime, and the value comes back to the letter. */
    @Test fun othersFindTheirFirmware() {
        val theirs = File(tmp, "their fw").apply { File(this, "chips").mkdirs() }
        File(theirs, "wifi.bin").writeText("theirs")
        File(theirs, "chips/b.fw").writeText("theirs")
        File(theirs, fw).writeText("not ours")
        firmwareAdapter("$root/their fw")
        on("88x2bu", "for f in wifi.bin chips/b.fw $fw; do cat \"\$(cat \$FWP)/\$f\"; echo; done > \$R/read")
        started()
        assertEquals("88x2bu: $root/st/fw", asked().last())
        assertEquals(listOf("theirs", "theirs", "firmware"), File(tmp, "read").readLines())
        pathIsBack("$root/their fw")
        assertEquals("not ours", File(theirs, fw).readText())
        go("stop")
        parameter.writeText("/x\n\n")
        started()
        assertEquals("with the line end that belongs to it", "/x\n", parameter.readText())
    }

    @Test fun kernelTakesNoFolder() {
        firmwareAdapter()
        parameter.delete()
        parameter.mkdirs()   // (can't be written)
        failed(start(), "The driver for the USB Wi-Fi adapter (RTL8812BU) needs a firmware file, and this device's system doesn't let SegAP say where it is.")
        assertEquals(listOf("insmod rtw_core", "rmmod rtw_core"), loads())
        assertFalse(file("fw_path").exists())
    }

    /** The driver is in, but its firmware couldn't be read. */
    @Test fun firmwareNotReadable() {
        firmwareAdapter()
        val old = "[1.0] loading $ours/$fw failed with error -13\n[2.0] usb 1-1: new device\n"
        File(tmp, "dmesg").writeText(old)
        val kmsg = "dmesg() { cat \$R/dmesg; }"
        brings("88x2bu")
        failed(go("$kmsg; start $root/app"), "SegAP loaded the driver for the USB Wi-Fi adapter (RTL8812BU), but the adapter did not start with it.")
        on("88x2bu", "echo \"[3.0] (NULL device *): loading $ours/$fw failed with error -13\" >> \$R/dmesg")
        failed(go("$kmsg; start $root/app"), "The USB Wi-Fi adapter (RTL8812BU) did not start: this device's system could not read the firmware that SegAP has for it.")
        assertTrue(file("engine.log").readText().contains("kernel: [3.0] (NULL device *): loading $ours/$fw failed with error -13"))
    }

    /** Plugged in again while the hotspot ran: the driver is there, but had no firmware for it. */
    @Test fun pluggedInAgain() {
        firmwareAdapter()
        started()
        tree("rm -r \$MH_SYS/class/net/wlan1 \$MH_SYS/bus/usb/devices/1-1*")
        plug("1-1", "0bda:b812")
        forgetCalls()
        started()
        assertEquals(removed + inserted, loads())
        go("stop")
        forgetCalls()
        started()
        tree("rm -r \$MH_SYS/class/net/wlan1 \$MH_SYS/bus/usb/devices/1-1*")
        plug("1-1", "0bda:b812")
        go("$quiet; watchdog")
        assertTrue(reason().startsWith("The USB Wi-Fi adapter was unplugged."))
        assertEquals(inserted + removed, loads())
        started()
        pathIsBack()
    }

    /** A second one with the same driver, plugged in later and then chosen. */
    @Test fun secondAdapterPluggedInLater() {
        firmwareAdapter()
        started()
        plug("1-2", "0bda:b812")
        brings("88x2bu", "1-1 wlan1 $mac 12", "1-2 wlan2 00:0f:00:00:00:02 13")
        car("usb:00:0f:00:00:00:02")
        forgetCalls()
        started()
        assertEquals(removed + inserted, loads())
        assertEquals("wlan2", file("iface").readText().trim())
    }

    /** Unloading its driver makes the adapter start anew: it isn't there for a moment. */
    @Test fun adapterThatIsAwayForAMoment() {
        firmwareAdapter()
        tree("rm -r \$MH_SYS/bus/usb/devices/1-1*")
        val back = "sleep() { command sleep 0.1; echo x >> \$R/ticks; [ \$(wc -l < \$R/ticks) = 3 ] && { . \$R/makers.sh; usb 1-1 0bda b812 Realtek X; }; return 0; }"
        val out = go("$back; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        go("stop")
        tree("rm -r \$MH_SYS/bus/usb/devices/1-1*")
        failed(start(), "No USB Wi-Fi adapter is plugged in.")
    }

    /** ...also if others are plugged in: one without a driver, one that can't run an access point, not the chosen one. */
    @Test fun adapterThatIsAwayBesideAnotherWithoutDriver() = awayBeside { plug("1-3", "0bda:ffff") }
    @Test fun adapterThatIsAwayBesideOneWithoutApMode() = awayBeside { tree("dongle 1-3 wlan7 00:0f:00:00:00:02 13") }
    @Test fun adapterThatIsAwayBesideAnotherThanTheChosen() = awayBeside("usb:$mac") { tree("dongle 1-3 wlan3 00:0f:00:00:00:02 13") }

    private fun awayBeside(iface: String = "usb", others: () -> Unit) {
        firmwareAdapter(iface = iface)
        tree("rm -r \$MH_SYS/bus/usb/devices/1-1*")
        others()
        val back = "sleep() { command sleep 0.1; echo x >> \$R/ticks; [ \$(wc -l < \$R/ticks) = 2 ] && { . \$R/makers.sh; usb 1-1 0bda b812 Realtek X; }; return 0; }"
        val out = go("$back; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals("wlan1", file("iface").readText().trim())
        assertEquals(inserted, loads())
    }

    /** The kernel's own AES-CCM is as good. */
    @Test fun ccmOnlyWhereItIsMissing() {
        car("usb")
        plug("1-1", "0bda:b812")
        driver("ccm", "-", "-")
        driver("88x2bu", "0bda:b812", deps = "ccm")
        brings("88x2bu", "1-1 wlan1 $mac 12")
        File(tmp, "crypto").writeText("name         : gcm(aes)\ndriver       : gcm-aes-ce\n")
        val out = go("CRYPTO=\$R/crypto; start $root/app")
        assertTrue(out, out.endsWith("OK"))
        go("stop")
        assertEquals(listOf("insmod ccm", "insmod 88x2bu", "rmmod 88x2bu", "rmmod ccm"), loads())
        File(tmp, "crypto").appendText("\nname         : ccm(aes)\ndriver       : ccm-aes-ce\n")
        forgetCalls()
        go("CRYPTO=\$R/crypto; start $root/app")
        go("stop")
        assertEquals(listOf("insmod 88x2bu", "rmmod 88x2bu"), loads())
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
