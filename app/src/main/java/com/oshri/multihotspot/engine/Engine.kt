package com.oshri.multihotspot.engine

import android.content.Context
import android.util.Log
import com.oshri.multihotspot.engine.RootShell.quote
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.rc32.ConsoleReply
import java.io.File

/** Kotlin side of mh_engine.sh: installs the script, writes its config and calls it through [RootShell]. */
class Engine(private val context: Context) {

    private val script = File(context.filesDir, "mh_engine.sh")
    private val cfgDir = File(context.filesDir, "cfg")
    /** usb.conf for the engine's USB part (kept apart from [cfgDir]: that is the hotspot's, and has its CFGSUM). */
    private val usbDir = File(context.filesDir, "usbcfg")

    private var scriptChecked = false

    private val usbDrivers = UsbDrivers(
        release = System.getProperty("os.version").orEmpty(),
        staging = File(context.filesDir, "drivers"),
        open = { context.assets.open("drivers/$it") },
        run = { command, timeoutMs -> RootShell.run(command, timeoutMs) },
    )

    /** [UsbDrivers.install], for the commands that look at the drivers. After a failure they go on: [UsbDrivers.problem]. */
    private suspend fun installDrivers(force: Boolean = false) {
        usbDrivers.install(force)?.let { Log.w("SegAP", "USB Wi-Fi drivers: $it") }
    }

    /**
     * Makes filesDir/mh_engine.sh match the app's copy. Runs at every start and once per process otherwise, so
     * after an app update even status/stop use the new script. Written via rename so a running sh keeps reading
     * the old file.
     */
    private fun installScript(force: Boolean = false) {
        if (scriptChecked && !force && script.exists()) return
        // Strip CR defensively: a CRLF script fails in Android's shell with confusing errors.
        val text = context.assets.open("mh_engine.sh").use { it.readBytes().toString(Charsets.UTF_8) }.replace("\r", "")
        if (!script.exists() || script.readText() != text) {
            val tmp = File(script.parentFile, "mh_engine.sh.tmp")
            tmp.writeText(text)
            tmp.renameTo(script)
        }
        scriptChecked = true
    }

    /** The Wi-Fi country this device is set to ([CountryCode]); null when it doesn't say. */
    private suspend fun countryCode(): String? =
        CountryCode.fromCommand(RootShell.run(CountryCode.ASK, 10_000).output)
            ?: CountryCode.fromDevice(RootShell.run(CountryCode.LOOK, 15_000).output)

    /** Native helper for per-device radio stats, extracted from the APK (jniLibs) by the installer. */
    private fun wlHelper(): String =
        File(context.applicationInfo.nativeLibraryDir, "libmhwl.so").takeIf { it.exists() }?.absolutePath ?: ""

    suspend fun start(config: HotspotConfig): RootShell.Result {
        installScript(force = true)
        installDrivers(force = true)
        ConfigWriter.writeAll(config, countryCode(), cfgDir, wlHelper())
        return RootShell.run(startCommand(script.absolutePath, cfgDir.absolutePath, usbDrivers.problem), START_TIMEOUT_MS)
    }

    suspend fun stop(): RootShell.Result {
        installScript()
        return RootShell.run("sh ${quote(script.absolutePath)} stop", STOP_TIMEOUT_MS)
    }

    suspend fun status(): EngineStatus {
        installScript()
        val wl = wlHelper()
        val r = RootShell.run("sh ${quote(script.absolutePath)} status" + (if (wl.isNotEmpty()) " ${quote(wl)}" else ""), 20_000)
        if (r.exitCode < 0) return EngineStatus(state = EngineState.UNKNOWN, log = listOf(r.output))
        return EngineStatus.parse(r.output)
    }

    /** md5 of the config files last written for the engine, in name order (matches the engine's CFGSUM). */
    fun writtenConfigSum(): String? {
        val files = cfgDir.listFiles()?.filter { it.isFile }?.sortedBy { it.name } ?: return null
        if (files.isEmpty()) return null
        val md = java.security.MessageDigest.getInstance("MD5")
        files.forEach { md.update(it.readBytes()) }
        return md.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    }

    /**
     * Makes the access policy share [text] (ConfigWriter.aclConf; null = none) the engine's: a running hotspot's
     * firewall applies it now, without a restart, and the USB links' loop on its next pass ("mh_engine.sh acl").
     * Written into the hotspot's config dir, so the next start applies it too and the engine's CFGSUM still matches
     * [writtenConfigSum].
     */
    suspend fun aclApply(text: String?): RootShell.Result {
        installScript()
        ConfigWriter.writeAcl(text, cfgDir)
        return RootShell.run("sh ${quote(script.absolutePath)} acl ${quote(cfgDir.absolutePath)}", 60_000)
    }

    // ---- Tailscale instances for exit nodes (one per group; see mh_engine.sh). The time limits include waiting for the
    // watchdog, which may be starting the same instance (its lock: up to 90 s without namespaces). The login with a key
    // keeps to a shorter one by itself: TsKeyLogin.ROOT_TIMEOUT_MS.

    /** Installs the downloaded official package (the engine checks [sha256] again). Returns the version or an error. */
    suspend fun tailscaleInstall(tgz: File, sha256: String): Result<String> {
        installScript()
        val r = RootShell.run("sh ${quote(script.absolutePath)} ts-install ${quote(tgz.absolutePath)} ${quote(sha256)}", 300_000)
        val ok = r.output.lineSequence().firstOrNull { it.startsWith("OK ") }
        return if (ok != null) Result.success(ok.removePrefix("OK ").trim())
        else Result.failure(IllegalStateException(r.output.lineSequence().firstOrNull { it.startsWith("ERROR") }?.removePrefix("ERROR:")?.trim()
            ?: r.output.takeLast(300).ifBlank { "install failed" }))
    }

    /** Starts the group's instance if needed (and a login if it isn't signed in), then reports its state. */
    suspend fun tailscaleUp(groupId: String, hostname: String): com.oshri.multihotspot.model.TailscaleInstance {
        installScript()
        return com.oshri.multihotspot.model.TailscaleInstance.parse(
            RootShell.run("sh ${quote(script.absolutePath)} ts-up ${quote(groupId)} ${quote(hostname)}", 150_000).output
        )
    }

    suspend fun tailscaleStatus(groupId: String): com.oshri.multihotspot.model.TailscaleInstance {
        installScript()
        return com.oshri.multihotspot.model.TailscaleInstance.parse(
            RootShell.run("sh ${quote(script.absolutePath)} ts-status ${quote(groupId)}", 60_000).output
        )
    }

    suspend fun tailscaleDown(groupId: String) {
        installScript()
        RootShell.run("sh ${quote(script.absolutePath)} ts-down ${quote(groupId)}", 120_000)
    }

    /**
     * Stops instances nothing needs any more (all of them while the hotspot is off), and signs out the ones of
     * networks not in [knownGroupIds] (a new network that was never saved).
     */
    suspend fun tailscaleGc(knownGroupIds: Collection<String>) {
        installScript()
        RootShell.run("sh ${quote(script.absolutePath)} ts-gc ${quote(knownGroupIds.joinToString(","))}", 120_000)
    }

    /** Signs the group's instance out of the tailnet and deletes its state. */
    suspend fun tailscaleLogout(groupId: String) {
        installScript()
        RootShell.run("sh ${quote(script.absolutePath)} ts-logout ${quote(groupId)}", 120_000)
    }

    /**
     * Signs the group's instance in with the management server's one-off auth [key] under [hostname] (kept for its
     * later logins), waiting for the login ([TsKeyLogin]). The key goes in a file of the app's own, never on the
     * command line; the engine deletes it at once, and so does this, whatever happens.
     */
    suspend fun tailscaleAuthKey(groupId: String, key: String, hostname: String?): TsKeyLogin.Outcome {
        installScript()
        val f = File(context.filesDir, "tskey-" + java.util.UUID.randomUUID().toString())
        return try {
            f.writeText(key.trim() + "\n")
            f.setReadable(false, false); f.setReadable(true, true)
            val r = RootShell.run(TsKeyLogin.command(script.absolutePath, groupId, f.absolutePath, hostname), TsKeyLogin.ROOT_TIMEOUT_MS)
            TsKeyLogin.parse(r.exitCode, r.output, key)
        } finally {
            f.delete()
        }
    }

    /** [tailscaleLogout] for the management server: the node's id when it was known (it deletes the machine by it). */
    suspend fun tailscaleSignOut(groupId: String): String? {
        installScript()
        val r = RootShell.run("sh ${quote(script.absolutePath)} ts-logout ${quote(groupId)}", 120_000)
        return r.output.lineSequence().firstOrNull { it.startsWith("TSID=") }?.substringAfter('=')?.trim()?.takeIf { it.isNotEmpty() }
    }

    /** The phone's factory Wi-Fi MAC ([WifiMac]); null when it can't be found. */
    suspend fun wifiMac(): String? {
        installScript()
        val r = RootShell.run("sh ${quote(script.absolutePath)} wifi-mac", 15_000)
        return if (r.exitCode < 0) null else WifiMac.parse(r.output)
    }

    /** The Wi-Fi adapters the hotspot can run on, running or not; null when they can't be read. Changes nothing. */
    suspend fun wifiIfaces(): WifiIfaces? {
        installScript()
        installDrivers()
        val r = RootShell.run("sh ${quote(script.absolutePath)} wifi-ifaces", 10_000)
        return if (r.exitCode < 0) null else WifiIfaces.parse(r.output)?.copy(driversError = usbDrivers.problem)
    }

    // ---- USB part: RC32 boards on the phone's USB port (independent of the hotspot; see mh_engine.sh "usb")

    /**
     * Makes the engine's USB part run [text] (ConfigWriter.usbConf): starts its loop, or lets a running one pick the
     * change up on its next pass. null (no link switched on) stops it. Installs the script like [start]: the loop runs
     * a copy, and the engine restarts it when that copy is out of date.
     */
    suspend fun usbStart(text: String?): RootShell.Result {
        if (text == null) return usbStop()
        installScript(force = true)
        ConfigWriter.writeUsb(text, usbDir)
        return RootShell.run("sh ${quote(script.absolutePath)} usb start ${quote(usbDir.absolutePath)}", 20_000)
    }

    /** Stops the USB part: every link is torn down and the RC32 interfaces are left down. */
    suspend fun usbStop(): RootShell.Result {
        installScript()
        ConfigWriter.writeUsb(null, usbDir)
        return RootShell.run("sh ${quote(script.absolutePath)} usb stop", 30_000)
    }

    /** The RC32s on USB and the links' state; null when the root call itself failed (nothing is known then). */
    suspend fun usbStatus(): UsbStatus? {
        installScript()
        val r = RootShell.run("sh ${quote(script.absolutePath)} usb status", 10_000)
        if (r.exitCode < 0) return null
        return UsbStatus.parse(r.output)
    }

    /**
     * Sends [line] to the serial console of the RC32 with [serial] and returns its answer (the engine listens for a
     * few seconds, so this takes about 4 s). The console needs no login: root alone guards it.
     */
    suspend fun usbConsole(serial: String, line: String): ConsoleReply {
        installScript()
        val r = RootShell.run("sh ${quote(script.absolutePath)} usb console ${quote(serial)} ${quote(line)}", 12_000)
        if (r.exitCode == -2) return ConsoleReply.failed("The RC32's USB console didn't answer in time")
        if (r.exitCode == -1 && !r.output.contains("CONSOLE_BEGIN")) return ConsoleReply.failed("Root access failed")
        return ConsoleReply.parse(r.output)
    }

    /**
     * The phone's IPv4 networks now (address, prefix), on any interface ([except]: but this one): subnets an RC32 must
     * not move into.
     */
    suspend fun liveSubnets(except: String? = null): List<Pair<Long, Int>> {
        val r = RootShell.run("ip -4 -o addr show" + (except?.let { " | grep -v ${quote("^[0-9]*: $it ")}" } ?: ""), 10_000)
        if (!r.ok) return emptyList()
        return Regex("\\binet (\\d+\\.\\d+\\.\\d+\\.\\d+)/(\\d+)").findAll(r.output).mapNotNull { m ->
            val ip = Ipv4.parse(m.groupValues[1]) ?: return@mapNotNull null
            val p = m.groupValues[2].toIntOrNull()?.takeIf { it in 0..32 } ?: return@mapNotNull null
            ip to p
        }.toList()
    }

    /** Last lines of hostapd's own log, for diagnosing start failures. */
    suspend fun hostapdLog(): String =
        RootShell.run("logcat -d -s hostapd:* | grep -i -E 'fail|error|invalid|not permitted|busy|AP-|INTERFACE-' | tail -n 12", 15_000).output

    internal companion object {
        /** [driversError]: why SegAP's USB Wi-Fi drivers aren't there; the engine says it when a start needs one. */
        fun startCommand(script: String, cfgDir: String, driversError: String?): String =
            (if (driversError != null) "MH_DRV_ERR=${quote(driversError)} " else "") + "sh ${quote(script)} start ${quote(cfgDir)}"

        /**
         * Longer than all of the start's waits together: about 65 s without a USB driver, up to 140 s for loading drivers
         * (none is begun after 60 s, and the last one may take 45 s for insmod and 25 s for its interface), and 30 s for
         * an adapter that is dead (its interface refuses to open, its driver is unloaded).
         */
        private const val START_TIMEOUT_MS = 300_000L

        /** A driver may still be loading, and one whose adapter doesn't answer takes its time to close and unload. */
        private const val STOP_TIMEOUT_MS = 120_000L
    }
}
