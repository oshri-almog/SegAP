package com.oshri.multihotspot

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.model.HotspotConfig
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * The real engine script, run by bash against a fake sysfs, with the commands that need a phone replaced by ones that
 * write down what was called. Needs bash (Git Bash on Windows): skipped without it.
 */
abstract class WifiEngineHarness {

    protected val script = File("src/main/assets/mh_engine.sh").readText()
    protected lateinit var tmp: File
    protected lateinit var root: String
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
    protected val android = """
        WIFI_HAL="${'$'}R/libwifi-hal.so"; MODULES="${'$'}R/modules"; KO_DIRS="${'$'}R/ko"; HD="${'$'}R/hd"; CTRL_DIR="${'$'}R/ctrl"; SDK=29
        note() { echo "${'$'}*" >> ${'$'}R/calls; }
        # (No waiting, but as much as a second is good for: "start" looks for hostapd one second after it started it.)
        sleep() { [ -z "${'$'}w_max" ] || wait ${'$'}! 2>/dev/null; return 0; }
        ip() { case "${'$'}*" in
            "link set "*" name "*) note "rename ${'$'}3 ${'$'}5"; mv ${'$'}SYS/class/net/${'$'}3 ${'$'}SYS/class/net/${'$'}5
              for d in ${'$'}SYS/bus/usb/devices/*/net/${'$'}3; do mv "${'$'}d" "${'$'}{d%/*}/${'$'}5"; done ;;
            "rule del "*) return 1 ;;   # nothing left to delete
            "link set "*" address "*) note "address ${'$'}3 ${'$'}5"; echo ${'$'}5 > ${'$'}SYS/class/net/${'$'}3/address; echo 3 > ${'$'}SYS/class/net/${'$'}3/addr_assign_type ;;
            "link set "*" up") echo "up ${'$'}3" >> ${'$'}R/links   # refused by a driver that has given its adapter up (file "dead")
              [ -f ${'$'}SYS/class/net/${'$'}3/dead ] && { echo "RTNETLINK answers: I/O error" >&2; return 2; }
              [ -d ${'$'}SYS/class/net/${'$'}3 ] && echo 0x1003 > ${'$'}SYS/class/net/${'$'}3/flags ;;
            "link set "*" down") echo "down ${'$'}3" >> ${'$'}R/links
              [ -d ${'$'}SYS/class/net/${'$'}3 ] && echo 0x1002 > ${'$'}SYS/class/net/${'$'}3/flags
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
        # (In the background, and start looks for it soon: nothing slow before the pid is there.)
        setsid() { case "${'$'}1" in *hostapd) while read -r si; do case "${'$'}si" in interface=*) note "hostapd ${'$'}si"; si_i=${'$'}{si#*=} ;; esac; done < "${'$'}2"
          echo "hostapd ${'$'}si_i" >> ${'$'}R/links; [ -f ${'$'}SYS/class/net/${'$'}si_i/dead ] && return   # (it opens the interface)
          echo 99 > ${'$'}R/hostapd.pid; echo 0x1003 > ${'$'}SYS/class/net/${'$'}si_i/flags ;; esac; }
        pkill() { case "${'$'}*" in *hostapd\ *) [ -f ${'$'}R/hostapd.pid ] && note "hostapd ends"; rm -f ${'$'}R/hostapd.pid ;; esac; return 0; }
        dmesg() { cat ${'$'}R/dmesg 2>/dev/null; }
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
        listOf("st/cfg", "sys/class/net", "sys/bus/usb/devices", "ko", "hd", "proc/kernel").forEach { File(tmp, it).mkdirs() }
        File(tmp, "proc/kernel/osrelease").writeText("4.14.113-25257816\n")
        File(tmp, "modules").writeText("mali_kbase 1 0 - Live\n")
        File(tmp, "wifi_on").writeText("1\n")
        File(tmp, "calls").writeText("")
        File(tmp, "links").writeText("")
    }

    @After fun tearDown() {
        if (::tmp.isInitialized) tmp.deleteRecursively()
    }

    /** Runs [code] in bash; (exit code, output). From a file: see UsbContractTest.sh. */
    protected fun sh(code: String): Pair<Int, String> {
        val f = File(tmp, "cmd.sh").apply { writeText(code + "\n") }
        val pb = ProcessBuilder(bash, f.name).redirectErrorStream(true).directory(tmp)
        pb.environment()["MH_SYS"] = "$root/sys"
        pb.environment()["MH_PROCSYS"] = "$root/proc"
        pb.environment()["R"] = root
        val p = pb.start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash timed out: $code", p.waitFor(120, TimeUnit.SECONDS))
        return p.exitValue() to out.replace("\r", "")
    }

    protected fun tree(code: String) = sh(". ./makers.sh; $code").also { assertEquals(it.second, 0, it.first) }

    /** One of the script's functions (or any shell code) in the script's context. */
    protected fun fn(code: String): String = sh("sh ./mh_engine.sh __test '" + code.replace("'", "'\\''") + "'").second.trim()

    /** ...with Android's stand-ins. */
    protected fun run(code: String): String = fn(". ./android.sh; $code")

    protected fun config(iface: String, extra: String = "") {
        File(tmp, "st/cfg/engine.conf").writeText("IFACE=$iface\nMAC=\nWIFI_MODE=keep\nWL_HELPER=$root/helper\n$extra")
    }

    protected fun pick(iface: String): String {
        config(iface)
        return run("if radio_pick; then echo \"\$RADIO \${IF:--} \$ALONE\"; else echo \"FAIL \$R_WHY\"; fi")
    }

    protected fun calls() = File(tmp, "calls").readLines().filter { it.isNotBlank() }

    /** Interfaces turned down or up, emptied of their addresses or switched to another mode, and given to hostapd. */
    protected fun links() = File(tmp, "links").readLines().filter { it.isNotBlank() }

    protected fun forgetCalls() = listOf("calls", "links").forEach { File(tmp, it).writeText("") }

    /** The car with Wi-Fi on, and the app's own files for [iface]. */
    protected fun car(iface: String): File {
        tree("car")
        File(tmp, "hal").writeText("")
        File(tmp, "modules").appendText("sprdwl_ng 528384 0 - Live\n")
        File(tmp, "ko/sprdwl_ng.ko").writeText("x")
        val c = HotspotConfig.default().copy(iface = iface, channel = 6, bandwidth40 = true)
        return File(tmp, "app").also { ConfigWriter.writeAll(c, "IL", it, "$root/helper") }
    }
}
