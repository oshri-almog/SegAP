package com.oshri.multihotspot

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.model.HotspotConfig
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
 * Which Wi-Fi interface the engine runs the hotspot on ("the radio" in mh_engine.sh): the real script, run by bash
 * against a fake sysfs - a phone with two built-in interfaces (S10), a head unit with one whose driver Android unloads
 * (the car), USB adapters - and start and stop as a whole, with the commands that need a phone replaced by ones that
 * write down what was called. Needs bash (Git Bash on Windows): skipped without it.
 */
class WifiIfaceEngineTest {

    private val script = File("src/main/assets/mh_engine.sh").readText()
    private lateinit var tmp: File
    private lateinit var root: String
    private var bash: String? = null

    /** Builds the fake trees; see [tree]. */
    private val makers = """
        mk() { mkdir -p "${'$'}(dirname "${'$'}1")"; printf '%s\n' "${'$'}2" > "${'$'}1"; }
        # wifi <iface> <driver|-> <permanent mac>
        wifi() { n=${'$'}MH_SYS/class/net/${'$'}1; mk ${'$'}n/phy80211/macaddress ${'$'}3; mk ${'$'}n/address ${'$'}3; mk ${'$'}n/addr_assign_type 0
          mk ${'$'}n/uevent DEVTYPE=wlan; mk ${'$'}n/operstate down; mk ${'$'}n/flags 0x1002; mk ${'$'}n/ifindex "${'$'}{4:-7}"
          [ "${'$'}2" = - ] || mk ${'$'}n/device/uevent "DRIVER=${'$'}2"; }
        # usb <device> <vid> <pid> <manufacturer> <product> [class]
        usb() { d=${'$'}MH_SYS/bus/usb/devices/${'$'}1; mk ${'$'}d/idVendor ${'$'}2; mk ${'$'}d/idProduct ${'$'}3
          [ -z "${'$'}4" ] || mk ${'$'}d/manufacturer "${'$'}4"; [ -z "${'$'}5" ] || mk ${'$'}d/product "${'$'}5"
          mk "${'$'}d:1.0/bInterfaceClass" "${'$'}{6:-ff}"; }
        # usbnet <device> <iface>: the device's network interface
        usbnet() { mkdir -p "${'$'}MH_SYS/bus/usb/devices/${'$'}1:1.0/net/${'$'}2" "${'$'}MH_SYS/class/net/${'$'}2"; }
        s10() { wifi swlan0 - a8:db:03:00:00:01 5; wifi wlan0 - a8:db:03:00:00:01 4; mkdir -p ${'$'}MH_SYS/class/net/rmnet0 ${'$'}MH_SYS/class/net/p2p0; }
        car() { wifi wlan0 sc2355 40:45:da:00:00:01 9; mkdir -p ${'$'}MH_SYS/class/net/seth_lte9; }
        dongle() { usb ${'$'}1 0bda 8812 Realtek '802.11n NIC'; wifi ${'$'}2 rtl8812au ${'$'}3 "${'$'}4"; usbnet ${'$'}1 ${'$'}2; }
    """.trimIndent()

    /** What stands in for Android in [run]: the car's behaviour (its Wi-Fi code loads and unloads the driver). */
    private val android = """
        WIFI_HAL="${'$'}R/libwifi-hal.so"; MODULES="${'$'}R/modules"; KO_DIRS="${'$'}R/ko"; HD="${'$'}R/hd"; CTRL_DIR="${'$'}R/ctrl"; SDK=29
        note() { echo "${'$'}*" >> ${'$'}R/calls; }
        sleep() { :; }
        ip() { case "${'$'}*" in
            "link set "*" name "*) note "rename ${'$'}3 ${'$'}5"; mv ${'$'}SYS/class/net/${'$'}3 ${'$'}SYS/class/net/${'$'}5
              for d in ${'$'}SYS/bus/usb/devices/*/net/${'$'}3; do mv "${'$'}d" "${'$'}{d%/*}/${'$'}5"; done ;;
            "rule del "*) return 1 ;;   # nothing left to delete
            "link set "*" address "*) note "address ${'$'}3 ${'$'}5"; echo ${'$'}5 > ${'$'}SYS/class/net/${'$'}3/address; echo 3 > ${'$'}SYS/class/net/${'$'}3/addr_assign_type ;;
            "link set "*" down") echo "down ${'$'}3" >> ${'$'}R/links
              [ ${'$'}3 = wlan0 ] && [ -f ${'$'}R/scanmode ] && { rm ${'$'}R/scanmode; driver_out; } ;;
            "addr flush dev "*) echo "flush ${'$'}4" >> ${'$'}R/links ;;
          esac; return 0; }
        driver_in() { echo "sprdwl_ng 528384 0 - Live" >> ${'$'}MODULES; . ${'$'}R/makers.sh; car; }
        driver_out() { grep -v '^sprdwl_ng ' ${'$'}MODULES > ${'$'}R/m; cat ${'$'}R/m > ${'$'}MODULES; rm -rf ${'$'}SYS/class/net/wlan0; }
        insmod() { note "insmod ${'$'}{1##*/}"; [ -f ${'$'}R/dead ] || driver_in; }
        rmmod() { note "rmmod ${'$'}1"; driver_out; }
        settings() { case "${'$'}3" in wifi_on) cat ${'$'}R/wifi_on ;; wifi_scan_always_enabled) [ -f ${'$'}R/scanning ] && echo 1 || echo 0 ;; *) echo 0 ;; esac; }
        wifi_enabled_now() { [ "${'$'}(cat ${'$'}R/wifi_on)" = 1 ]; }
        wifi_set() { note "wifi ${'$'}1"; if [ "${'$'}1" = enabled ]; then echo 1 > ${'$'}R/wifi_on; else echo 0 > ${'$'}R/wifi_on; fi
          [ -f ${'$'}R/hal ] || return 0
          if [ "${'$'}1" = disabled ] && [ -f ${'$'}R/scanning ]; then touch ${'$'}R/scanmode; echo 0x1003 > ${'$'}SYS/class/net/wlan0/flags
          elif [ "${'$'}1" = disabled ]; then driver_out; elif ! mod_loaded sprdwl_ng; then driver_in; fi; }
        getprop() { [ "${'$'}1" = init.svc.hostapd ] && cat ${'$'}R/hostapd_service 2>/dev/null; return 0; }
        hostapd_pid() { cat ${'$'}R/hostapd.pid 2>/dev/null; }
        setsid() { case "${'$'}1" in *hostapd) note "hostapd ${'$'}(grep '^interface=' "${'$'}2")"; echo 99 > ${'$'}R/hostapd.pid ;; esac; }
        pkill() { case "${'$'}*" in *hostapd\ *) [ -f ${'$'}R/hostapd.pid ] && note "hostapd ends"; rm -f ${'$'}R/hostapd.pid ;; esac; return 0; }
        pgrep() { :; }; chown() { :; }; restorecon() { :; }; cmd() { :; }; logcat() { :; }; dumpsys() { :; }; dnsmasq_pid() { :; }
        fw_setup() { note "firewall ${'$'}1"; }; fw_teardown() { :; }; fwd_need() { :; }; fwd_release() { :; }; start_dnsmasq() { :; }
        apply_upstream() { :; }; apply_tailscale() { :; }; ts_down_unused() { :; }; ts_down_all() { :; }
    """.trimIndent()

    @Before fun setUp() {
        // Not the Windows WSL launchers (System32, WindowsApps): they would look for the files inside Linux.
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        tmp = Files.createTempDirectory("wifiiface").toFile()
        root = tmp.absolutePath.replace('\\', '/')
        // A test entry point before the dispatcher: "__test '<shell code>'" runs it with the script's functions.
        val dispatcher = "\ncase \"\$1\" in\n  start)  start \"\$2\" ;;"
        assertTrue("dispatcher not found", script.contains(dispatcher))
        val text = script.replace("\nST=/data/adb/multihotspot\n", "\nST=$root/st\n").replace(" /data/app/", " $root/dataapp/")
            .replace(dispatcher, "\n[ \"\$1\" = __test ] && { eval \"\$2\"; exit \$?; }$dispatcher")
        File(tmp, "mh_engine.sh").writeText(text)
        File(tmp, "makers.sh").writeText(makers + "\n")
        File(tmp, "android.sh").writeText(android + "\n")
        // The helper: every radio has an access point mode except wlan7; an access point is up while hostapd runs.
        File(tmp, "helper").apply {
            writeText(
                """
                #!/bin/sh
                case "${'$'}1" in
                  -a) [ "${'$'}2" = wlan7 ] && echo "AP 0 HT 0x0062" || echo "AP 1 HT 0x0020" ;;
                  -k) echo "generic x" ;;
                  -u) [ -f $root/hostapd.pid ] && echo up || echo down ;;
                  -t) if [ -n "${'$'}3" ]; then echo "mode ${'$'}2 ${'$'}3" >> $root/links; else echo station; fi ;;
                esac
                """.trimIndent() + "\n"
            )
            setExecutable(true)
        }
        listOf("st/cfg", "sys/class/net", "sys/bus/usb/devices", "ko", "hd").forEach { File(tmp, it).mkdirs() }
        File(tmp, "modules").writeText("mali_kbase 1 0 - Live\n")
        File(tmp, "wifi_on").writeText("1\n")
        File(tmp, "calls").writeText("")
        File(tmp, "links").writeText("")
    }

    @After fun tearDown() {
        if (::tmp.isInitialized) tmp.deleteRecursively()
    }

    /** Runs [code] in bash; (exit code, output). From a file: see UsbContractTest.sh. */
    private fun sh(code: String): Pair<Int, String> {
        val f = File(tmp, "cmd.sh").apply { writeText(code + "\n") }
        val pb = ProcessBuilder(bash, f.name).redirectErrorStream(true).directory(tmp)
        pb.environment()["MH_SYS"] = "$root/sys"
        pb.environment()["R"] = root
        val p = pb.start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash timed out: $code", p.waitFor(120, TimeUnit.SECONDS))
        return p.exitValue() to out.replace("\r", "")
    }

    private fun tree(code: String) = sh(". ./makers.sh; $code").also { assertEquals(it.second, 0, it.first) }

    /** One of the script's functions (or any shell code) in the script's context. */
    private fun fn(code: String): String = sh("sh ./mh_engine.sh __test '" + code.replace("'", "'\\''") + "'").second.trim()

    /** ...with Android's stand-ins. */
    private fun run(code: String): String = fn(". ./android.sh; $code")

    private fun config(iface: String, extra: String = "") {
        File(tmp, "st/cfg/engine.conf").writeText("IFACE=$iface\nMAC=\nWIFI_MODE=keep\nWL_HELPER=$root/helper\n$extra")
    }

    private fun pick(iface: String): String {
        config(iface)
        return run("if radio_pick; then echo \"\$RADIO \${IF:--} \$ALONE\"; else echo \"FAIL \$R_WHY\"; fi")
    }

    private fun calls() = File(tmp, "calls").readLines().filter { it.isNotBlank() }

    /** Interfaces turned down, emptied of their addresses or switched to another mode. */
    private fun links() = File(tmp, "links").readLines().filter { it.isNotBlank() }

    private fun forgetCalls() = listOf("calls", "links").forEach { File(tmp, it).writeText("") }

    // ---- which interface

    @Test fun phoneWithTwoInterfaces() {
        tree("s10; dongle 1-1 wlan1 00:0f:00:00:00:01")
        assertEquals("builtin swlan0 0", pick("swlan0"))
        assertEquals("builtin wlan0 0", pick("wlan0"))
        assertEquals("usb wlan1 0", pick("usb"))
    }

    @Test fun deviceWithOneInterfaceTakesThePhonesOwn() {
        tree("car")
        assertEquals("builtin - 1", pick("swlan0"))
        assertEquals("builtin - 1", pick("wlan0"))
        assertEquals("wlan0", fn("own_wifi_if"))
    }

    /** A dongle can take the built-in driver's name; the built-in Wi-Fi is never mistaken for it. */
    @Test fun dongleCalledWlan0() {
        tree("dongle 1-1 wlan0 00:0f:00:00:00:01; wifi wlan1 sc2355 40:45:da:00:00:01")
        assertEquals("wlan1", fn("own_wifi_if"))
        assertEquals("usb wusb0 0", pick("usb"))
        assertEquals(listOf("rename wlan0 wusb0"), calls())
        assertEquals("", fn("own_wifi_if >/dev/null; usb_if wlan0 && echo still"))
    }

    @Test fun onlyADongleIsNoBuiltIn() {
        tree("dongle 1-1 wlan0 00:0f:00:00:00:01")
        assertEquals("none", fn("own_wifi_if || echo none"))
        // The phone's factory address is never read from it.
        assertFalse(fn("wifi_mac").contains("00:0f:00:00:00:01"))
    }

    @Test fun theChosenOneOfTwoDongles() {
        tree("s10; dongle 1-1 wlan1 00:0f:00:00:00:01; dongle 1-2 wlan2 00:0F:00:00:00:02")
        assertEquals("usb wlan2 0", pick("usb:00:0f:00:00:00:02"))
        assertEquals("usb wlan1 0", pick("usb:00:0f:00:00:00:01"))
        assertTrue(pick("usb:00:0f:00:00:00:03").startsWith("FAIL The chosen USB Wi-Fi adapter (00:0f:00:00:00:03) is not plugged in."))
    }

    @Test fun dongleWithoutAccessPointMode() {
        tree("s10; dongle 1-1 wlan7 00:0f:00:00:00:01")
        assertEquals("FAIL The USB Wi-Fi adapter (Realtek 802.11n NIC) can't run a hotspot: its driver has no access point mode.", pick("usb"))
        tree("dongle 1-2 wlan8 00:0f:00:00:00:02")
        assertEquals("usb wlan8 0", pick("usb"))
    }

    @Test fun noDongleOrNoDriver() {
        tree("s10; usb 1-3 0bda 8153 Realtek 'USB 10/100/1000 LAN'; mkdir -p \$MH_SYS/class/net/eth0; usbnet 1-3 eth0")
        assertEquals("FAIL No USB Wi-Fi adapter is plugged in.", pick("usb"))
        tree("usb 1-1 0bda b812 '' 'USB3.0 802.11ac 1200M Adapter'")
        assertEquals("FAIL This device has no driver for the USB Wi-Fi adapter that is plugged in (USB3.0 802.11ac 1200M Adapter, 0bda:b812).", pick("usb"))
    }

    @Test fun wifiAdaptersByTheirUsbIds() {
        fun known(vararg ids: String) = fn("for i in ${ids.joinToString(" ")}; do usb_wifi_known \$i '' && echo \$i; done").lines().filter { it.isNotBlank() }
        val wifi = arrayOf("0bda:8179", "0bda:8812", "0bda:b812", "0bda:c811", "0bda:8812", "148f:5370", "148f:7601", "0e8d:7612", "0e8d:7961",
            "0cf3:9271", "2357:011e", "a69c:8800", "0846:9052", "2001:3319")
        assertEquals(wifi.toList(), known(*wifi))
        // Ethernet adapters, card readers, a hub, Bluetooth, phones, Espressif boards.
        assertEquals(emptyList<String>(), known("0bda:8153", "0bda:8156", "0bda:8152", "0bda:0129", "0bda:0328", "0bda:5411", "0bda:8771",
            "2357:0601", "2357:0604", "2001:3c05", "0b95:1790", "0cf3:e004", "0a12:0001", "303a:4071", "303a:1001", "0e8d:2008", "0846:1001"))
        // Realtek gives its Bluetooth parts Wi-Fi-like ids too: a device that is Bluetooth alone isn't listed.
        tree("usb 1-1 0bda c821 Realtek 'Bluetooth Radio' e0; usb 1-2 0bda c820 Realtek '' e0; mk \$MH_SYS/bus/usb/devices/1-2:1.2/bInterfaceClass ff")
        assertEquals("0bda:c820 Realtek", fn("usb_wifi_driverless"))
    }

    @Test fun wifiIfacesCommand() {
        config("swlan0")
        tree("s10; dongle 1-1 wlan1 00:0F:00:00:00:01; usb 1-2 148f 7601 MediaTek '802.11 n WLAN'; usb 1-3 303a 4071 HaLowRouter RC32; usbnet 1-3 usb0; usb 1-4 0bda 8153 Realtek LAN")
        val before = File(tmp, "sys").walk().map { it.path }.toList()
        assertEquals(
            """
            BUILTIN swlan0 1
            WIFIIF swlan0 builtin a8:db:03:00:00:01 1 - -
            WIFIIF wlan0 builtin a8:db:03:00:00:01 1 - -
            WIFIIF wlan1 usb 00:0f:00:00:00:01 1 rtl8812au 0bda:8812 Realtek 802.11n NIC
            WIFIUSB 148f:7601 MediaTek 802.11 n WLAN
            """.trimIndent(),
            sh("sh ./mh_engine.sh wifi-ifaces").second.trim(),
        )
        assertEquals(before, File(tmp, "sys").walk().map { it.path }.toList())
        assertEquals(listOf("cfg"), File(tmp, "st").list()!!.toList())
    }

    @Test fun wifiIfacesOnTheCarWithWifiOff() {
        config("swlan0")
        assertEquals("BUILTIN wlan0 0", sh("sh ./mh_engine.sh wifi-ifaces").second.trim())
        tree("car")
        assertEquals("BUILTIN wlan0 0\nWIFIIF wlan0 builtin 40:45:da:00:00:01 1 sc2355 -", sh("sh ./mh_engine.sh wifi-ifaces").second.trim())
    }

    // ---- the interface everything else uses

    @Test fun interfaceOfARunningHotspot() {
        config("swlan0")
        File(tmp, "st/state").writeText("running\n")
        assertEquals("a hotspot started by an older engine", "swlan0", fn("ap_if"))
        File(tmp, "st/iface").writeText("wlan0\n")
        assertEquals("wlan0", fn("ap_if"))
        File(tmp, "st/iface").writeText("-\n")
        assertEquals("", fn("ap_if"))
        File(tmp, "st/iface").delete()
        config("usb:00:0f:00:00:00:01")
        assertEquals("never a choice as a name", "", fn("ap_if"))
        config("wlan0")
        File(tmp, "st/state").writeText("stopped\n")
        assertEquals("the phone's own again", "", fn("ap_if"))
    }

    @Test fun nothingTakesTheConfigsChoiceForAnInterface() {
        val uses = script.lines().filter { it.contains("cfg IFACE)") }
        val allowed = listOf("ai_i=", "rt_t=", "rp_c=", "up_c=", "s_if=")
        uses.forEach { u -> assertTrue("raw IFACE used: $u", allowed.any { u.contains(it) }) }
        assertTrue(script.substringAfter("\nreset_stale() {").substringBefore("\n}\n").contains("\$ST/iface"))
    }

    // ---- the driver Android unloads

    @Test fun driverFile() {
        File(tmp, "ko/sprdwl_ng.ko").writeText("x")
        // An absolute path as Git Bash writes it on Windows: /c/...
        val ko = Regex("^([A-Za-z]):").replace(root) { "/" + it.groupValues[1].lowercase() } + "/ko/sprdwl_ng.ko"
        assumeTrue("the path has characters driver paths don't have", ko.matches(Regex("[A-Za-z0-9_./-]+")))
        // As a string between other bytes of Android's Wi-Fi library, next to one that isn't on this device.
        File(tmp, "libwifi-hal.so").writeBytes(byteArrayOf(0, 1, 0x7f) + "/vendor/lib/none.ko".toByteArray() + byteArrayOf(0) + ko.toByteArray() + byteArrayOf(0, 2))
        assertEquals(ko, run("OM_BEFORE='sprdwl_ng mali_kbase'; wifi_ko"))
        assertEquals("also when Wi-Fi was off already", ko, run("OM_BEFORE=mali_kbase; wifi_ko"))
        // No path in the library: the module that went away, wherever its file is (its name may be written with "-").
        File(tmp, "libwifi-hal.so").delete()
        assertEquals("$root/ko/sprdwl_ng.ko", run("OM_BEFORE='sprdwl_ng mali_kbase'; wifi_ko"))
        assertEquals("none", run("OM_BEFORE=mali_kbase; wifi_ko || echo none"))
        File(tmp, "ko/sprdwl_ng.ko").renameTo(File(tmp, "ko/sprdwl-ng.ko"))
        assertEquals("$root/ko/sprdwl-ng.ko", run("OM_BEFORE='sprdwl_ng mali_kbase'; wifi_ko"))
        assertEquals("sprdwl_ng", fn("mod_of $root/ko/sprdwl-ng.ko"))
    }

    /** The car with Wi-Fi on, and the app's own files for [iface]. */
    private fun car(iface: String): File {
        tree("car")
        File(tmp, "hal").writeText("")
        File(tmp, "modules").appendText("sprdwl_ng 528384 0 - Live\n")
        File(tmp, "ko/sprdwl_ng.ko").writeText("x")
        val c = HotspotConfig.default().copy(iface = iface, channel = 6, bandwidth40 = true)
        return File(tmp, "app").also { ConfigWriter.writeAll(c, "IL", it, "$root/helper") }
    }

    private fun sum(dir: File) = dir.listFiles()!!.filter { it.name != "static.conf" }.sortedBy { it.name }.associate { it.name to it.readText() }

    @Test fun startAndStopOnTheCar() {
        val app = car("swlan0")
        val out = run("start $root/app")
        assertTrue(out, out.lines().last() == "OK")
        val c = calls()
        assertEquals(listOf("wifi disabled", "insmod sprdwl_ng.ko", "firewall wlan0", "hostapd interface=wlan0"), c.filterNot { it.startsWith("address") })
        assertTrue("the address is set before hostapd: $c", c.indexOfFirst { it.startsWith("address wlan0") } < c.indexOf("hostapd interface=wlan0"))
        assertEquals("wlan0", File(tmp, "st/iface").readText().trim())
        assertEquals("builtin generic own", File(tmp, "st/radio").readText().trim())
        assertTrue(File(tmp, "st/wifi_module").exists())
        // The app's files are kept as they were (their fingerprint is CFGSUM); only hostapd's copy names the interface.
        assertEquals(sum(app), sum(File(tmp, "st/cfg")))
        assertTrue(File(tmp, "hd/hostapd.conf").readText().contains("\ninterface=wlan0\n") || File(tmp, "hd/hostapd.conf").readText().startsWith("interface=wlan0\n"))
        // The radio has no 40 MHz (the helper's HT capabilities): hostapd would refuse to start.
        assertTrue(File(tmp, "hd/hostapd.conf").readText().contains("\nht_capab=[SHORT-GI-20]\n"))
        assertEquals(listOf("IFACE=wlan0", "RADIO=builtin"), run("daemon_alive() { :; }; status").lines().filter { it.startsWith("IFACE=") || it.startsWith("RADIO=") })

        File(tmp, "calls").writeText("")
        run("stop")
        assertEquals(listOf("hostapd ends", "rmmod sprdwl_ng", "wifi enabled"), calls())
        listOf("iface", "radio", "wifi_module", "wifi_was_on").forEach { assertFalse(it, File(tmp, "st/$it").exists()) }
        assertTrue("Android loaded its driver itself", File(tmp, "modules").readText().contains("sprdwl_ng"))
    }

    /** Plugged in while the built-in driver isn't loaded, a dongle gets its name: it has to give it back first. */
    @Test fun dongleHoldingTheBuiltInNameOnTheCar() {
        car("swlan0")
        tree("rm -r \$MH_SYS/class/net/wlan0; dongle 1-1 wlan0 00:0f:00:00:00:01 12")
        File(tmp, "modules").writeText("mali_kbase 1 0 - Live\n")
        File(tmp, "wifi_on").writeText("0\n")
        // Wi-Fi was off already: which driver it is, only Android's library or the last time can say.
        assertTrue(run("start $root/app").contains("SegAP found no driver file"))
        File(tmp, "st/wifi_ko").writeText("$root/ko/sprdwl_ng.ko\n")
        File(tmp, "calls").writeText("")
        run("start $root/app")
        assertEquals(listOf("insmod sprdwl_ng.ko", "firewall wlan0", "hostapd interface=wlan0"), calls().filterNot { it.startsWith("address") })
        assertTrue(File(tmp, "sys/class/net/wusb0").exists())
        run("stop")
        assertEquals("Wi-Fi stays off", "rmmod sprdwl_ng", calls().last())
    }

    /** Android loaded its driver itself in the meantime: not SegAP's to unload. */
    @Test fun driverAndroidLoadedMeanwhileIsNotOurs() {
        car("swlan0")
        run("insmod() { note insmod; driver_in; echo exists >&2; return 1; }; start $root/app")
        assertEquals("wlan0", File(tmp, "st/iface").readText().trim())
        assertFalse(File(tmp, "st/wifi_module").exists())
        run("stop")
        assertTrue(calls().none { it.startsWith("rmmod") })
    }

    @Test fun restartOnTheCarRemembersThatWifiWasOn() {
        car("wlan0")
        run("start $root/app")
        File(tmp, "calls").writeText("")
        run("start $root/app")
        assertEquals(listOf("hostapd ends", "rmmod sprdwl_ng", "insmod sprdwl_ng.ko", "firewall wlan0", "hostapd interface=wlan0"),
            calls().filterNot { it.startsWith("address") })
        assertTrue(File(tmp, "st/wifi_was_on").exists())
        run("stop")
        assertEquals("wifi enabled", calls().last())
    }

    @Test fun driverThatDoesNotComeBack() {
        car("swlan0")
        File(tmp, "dead").writeText("")
        val out = run("start $root/app")
        assertTrue(out, out.contains("ERROR: The Wi-Fi driver did not start again after Wi-Fi was turned off."))
        assertEquals(listOf("wifi disabled", "insmod sprdwl_ng.ko", "insmod sprdwl_ng.ko", "wifi enabled"), calls())
        assertEquals("failed", File(tmp, "st/state").readText().trim())
    }

    /** Wi-Fi turned on under the hotspot: Android has SegAP's driver then, so it goes off and on again. */
    @Test fun wifiTurnedOnWhileItRuns() {
        car("swlan0")
        run("start $root/app")
        assertEquals("", run("radio_lost wlan0; echo \"\$RL_WHY\""))
        File(tmp, "wifi_on").writeText("1\n")
        assertTrue(run("radio_lost wlan0; echo \"\$RL_WHY\"").startsWith("Wi-Fi was turned on."))
        File(tmp, "calls").writeText("")
        run("stop")
        assertEquals(listOf("hostapd ends", "wifi disabled", "wifi enabled"), calls())
        // Already given back by the watchdog (it leaves "-"): a later stop doesn't touch the phone's Wi-Fi.
        File(tmp, "calls").writeText("")
        File(tmp, "st/iface").writeText("-\n")
        File(tmp, "st/radio").writeText("builtin generic own\n")
        File(tmp, "st/state").writeText("failed\n")
        run("stop")
        assertEquals(emptyList<String>(), calls())
    }

    /** Android's own hotspot turned on under SegAP's: it has the interface and the driver now, and keeps them. */
    @Test fun androidsHotspotKeepsTheDriver() {
        for (end in listOf("stop keepwifi", "stop", "watchdog")) {
            car("swlan0")
            File(tmp, "hostapd_service").delete()
            File(tmp, "wifi_on").writeText("1\n")
            assertTrue(end, run("start $root/app").endsWith("OK"))
            File(tmp, "hostapd_service").writeText("running\n")
            forgetCalls()
            run(end)
            assertEquals(end, listOf("hostapd ends"), calls())
            assertEquals(end, emptyList<String>(), links())
            // Wi-Fi, which would end that hotspot, waits until it is off.
            assertTrue(end, File(tmp, "st/wifi_was_on").exists())
            assertTrue(run("start $root/app").contains("Android's own hotspot is on"))
            forgetCalls()
            File(tmp, "hostapd_service").writeText("stopped\n")
            run("wifi_back")
            assertEquals(end, listOf("wifi enabled"), calls())
            tree("rm -r \$MH_SYS/class/net/wlan0")
        }
    }

    /** Without this the car would start without Wi-Fi: Android saves the "off". */
    @Test fun wifiComesBackAfterAPowerCut() {
        car("swlan0")
        run("start $root/app")
        fun reboot() {
            File(tmp, "st/boot_id").writeText("an earlier boot\n")
            File(tmp, "hostapd.pid").delete()
            forgetCalls()
        }
        reboot()
        run("driver_out; status")
        assertEquals(listOf("wifi enabled"), calls())
        assertEquals("stopped", File(tmp, "st/state").readText().trim())
        run("status")
        assertEquals("once", listOf("wifi enabled"), calls())
        // Started again before anything asked for the status: Wi-Fi stays off, and is still remembered.
        run("start $root/app")
        reboot()
        run("driver_out; start $root/app")
        assertTrue(calls().none { it.startsWith("wifi ") })
        assertEquals("own", File(tmp, "st/wifi_was_on").readText().trim())
        run("stop")
        assertEquals("wifi enabled", calls().last())
    }

    /** ...only there: "Turn Wi-Fi off" on a phone with two interfaces works as before. */
    @Test fun powerCutOnThePhoneWithTwoInterfaces() {
        tree("s10")
        val c = HotspotConfig.default().copy(channel = 6, wifiMode = com.oshri.multihotspot.model.WifiMode.OFF)
        ConfigWriter.writeAll(c, "IL", File(tmp, "app"), "")
        run("wl_helper() { :; }; setsid() { echo 99 > \$R/hostapd.pid; echo up > \$SYS/class/net/swlan0/operstate; }; start $root/app")
        assertEquals(listOf("wifi disabled"), calls().filter { it.startsWith("wifi ") })
        File(tmp, "st/boot_id").writeText("an earlier boot\n")
        forgetCalls()
        run("status")
        assertEquals(emptyList<String>(), calls())
        run("stop")
        assertEquals(listOf("wifi enabled"), calls().filter { it.startsWith("wifi ") })
    }

    /** "Wi-Fi scanning" keeps the driver with Wi-Fi off: Android has to let go of it before hostapd is on it. */
    @Test fun wifiScanningIsEndedFirst() {
        car("swlan0")
        File(tmp, "scanning").writeText("")
        val out = run("start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertEquals(listOf("wifi disabled", "insmod sprdwl_ng.ko", "firewall wlan0", "hostapd interface=wlan0"), calls().filterNot { it.startsWith("address") })
        assertFalse(File(tmp, "scanmode").exists())
        assertTrue("SegAP's own driver", File(tmp, "st/wifi_module").exists())
    }

    /** After a failed start the interface is the phone's own again: neither a stop nor the next start may touch it. */
    @Test fun failedStartLeavesThePhonesWifiAlone() {
        car("wlan0")
        File(tmp, "dead").writeText("")
        assertTrue(run("start $root/app").contains("did not start again"))
        assertEquals("failed", File(tmp, "st/state").readText().trim())
        assertEquals("1", File(tmp, "wifi_on").readText().trim())
        forgetCalls()
        run("stop")
        assertEquals(emptyList<String>(), calls() + links())
        run("start $root/app")
        tree("dongle 1-1 wlan1 00:0f:00:00:00:01 12")
        ConfigWriter.writeAll(HotspotConfig.default().copy(iface = "usb", channel = 6), "IL", File(tmp, "app"), "$root/helper")
        forgetCalls()
        val out = run("start $root/app")
        assertTrue(out, out.endsWith("OK"))
        assertTrue("${calls() + links()}", (calls() + links()).none { it.contains("wlan0") || it.startsWith("wifi ") })
    }

    /** The same after the watchdog gave wlan0 back on a phone that also has swlan0 (there it stays as it was). */
    @Test fun afterTheWatchdogWlan0IsThePhonesAgain() {
        tree("s10")
        for ((iface, left) in listOf("wlan0" to "-", "swlan0" to "swlan0")) {
            config(iface)
            File(tmp, "st/cfg/groups.conf").writeText("")
            File(tmp, "st/state").writeText("running\n")
            File(tmp, "st/iface").writeText("$iface\n")
            File(tmp, "st/radio").writeText("builtin broadcom -\n")
            run("watchdog")
            assertEquals("failed", File(tmp, "st/state").readText().trim())
            assertEquals(left, File(tmp, "st/iface").readText().trim())
            forgetCalls()
            run("stop")
            assertEquals(iface, if (iface == "wlan0") emptyList() else listOf("flush swlan0", "down swlan0"), links())
        }
    }

    /** A driver that names no permanent address: the interface's own is one until the hotspot's address replaces it. */
    @Test fun dongleWhoseDriverNamesNoAddress() {
        val mac = "00:0f:00:00:00:01"
        car("usb:$mac")
        tree("dongle 1-1 wlan1 $mac 12; mk \$MH_SYS/class/net/wlan1/phy80211/macaddress 00:00:00:00:00:00")
        repeat(3) { assertTrue(run("start $root/app").endsWith("OK")) }
        assertTrue(calls().any { it.startsWith("address wlan1") })
        run("stop")
        assertTrue(fn("wifi_ifaces").contains("WIFIIF wlan1 usb $mac 1 "))
        // Another adapter under the same name has another number.
        tree("mk \$MH_SYS/class/net/wlan1/ifindex 13")
        assertTrue(fn("wifi_ifaces").contains("WIFIIF wlan1 usb - 1 "))
    }

    /** Where the installed app is: right in /data/app on Android 10 (the car), one level down later (the S10). */
    @Test fun helperOfTheInstalledApp() {
        config("swlan0")
        File(tmp, "st/cfg/engine.conf").writeText("IFACE=swlan0\n")
        for (dir in listOf("com.oshri.multihotspot-aB1==", "~~cD2==/com.oshri.multihotspot-eF3==")) {
            assertEquals("", fn("wl_helper"))
            val f = File(tmp, "dataapp/$dir/lib/arm64/libmhwl.so").apply { parentFile!!.mkdirs(); writeText("#!/bin/sh\n"); setExecutable(true) }
            assertEquals("$root/dataapp/$dir/lib/arm64/libmhwl.so", fn("wl_helper"))
            f.delete()
        }
    }

    @Test fun dongleOnTheCarKeepsWifiOn() {
        car("usb")
        tree("dongle 1-1 wlan1 00:0f:00:00:00:01 12")
        run("start $root/app")
        assertEquals(listOf("firewall wlan1", "hostapd interface=wlan1"), calls().filterNot { it.startsWith("address") })
        assertEquals("usb generic -", File(tmp, "st/radio").readText().trim())
        assertEquals("", run("radio_lost wlan1; echo \"\$RL_WHY\""))
        // Unplugged, and plugged in again under the same name: still not the interface hostapd was started on.
        File(tmp, "sys/class/net/wlan1/ifindex").writeText("13\n")
        assertTrue(run("radio_lost wlan1; echo \"\$RL_WHY\"").startsWith("The USB Wi-Fi adapter was unplugged."))
        File(tmp, "sys/class/net/wlan1").deleteRecursively()
        assertTrue(run("radio_lost wlan1; echo \"\$RL_WHY\"").startsWith("The USB Wi-Fi adapter was unplugged."))
        assertTrue(run("stop").endsWith("OK"))
        assertTrue(calls().none { it.startsWith("wifi ") || it.startsWith("rmmod") })
    }

    /** The S10: the interface as configured, Wi-Fi left on, nothing loaded or unloaded, the link's state decides. */
    @Test fun startOnThePhoneWithTwoInterfaces() {
        tree("s10")
        ConfigWriter.writeAll(HotspotConfig.default().copy(channel = 6), "IL", File(tmp, "app"), "")
        val out = run("wl_helper() { :; }; setsid() { echo 99 > \$R/hostapd.pid; echo up > \$SYS/class/net/swlan0/operstate; }; start $root/app")
        assertTrue(out, out.lines().last() == "OK")
        assertEquals("builtin broadcom -", File(tmp, "st/radio").readText().trim())
        assertTrue(calls().none { it.startsWith("wifi ") || it.startsWith("insmod") })
        assertEquals("not up on another driver's word", "", run("echo down > \$SYS/class/net/swlan0/operstate; ap_up swlan0 && echo up"))
    }

    // ---- channel

    @Test fun channelOnAndroid10() {
        val dump = """
            Latest scan results:
                BSSID              Frequency  RSSI    Age(sec)   SSID                                 Flags
              aa:bb:cc:00:00:01       2412    -40      1.234    Near                              [ESS]
              aa:bb:cc:00:00:02       2437    -80      1.234    Far                               [ESS]
              aa:bb:cc:00:00:03       2462    -45      1.234    Other                             [ESS]
              aa:bb:cc:00:00:04       5180    -30      1.234    Five                              [ESS]
        """.trimIndent()
        File(tmp, "dump").writeText(dump + "\n")
        assertEquals("6", run("timeout() { [ \$3 = wifiscanner ] && cat \$R/dump; }; pick_channel quiet"))
        assertEquals("6", run("timeout() { :; }; pick_channel quiet"))
        // The phone's own connection decides only when the radio is shared with it.
        assertEquals("11", run("timeout() { echo 'mWifiInfo SSID: x, Frequency: 2462MHz, y'; }; pick_channel"))
        assertEquals("6", run("timeout() { echo 'mWifiInfo SSID: x, Frequency: 2462MHz, y'; }; pick_channel quiet"))
    }
}
