package com.oshri.multihotspot.mgmt

import org.json.JSONObject
import java.io.File

/**
 * This phone's enrollment with a management server, and the user's choices for it. Kept in filesDir/mgmt.json:
 * app-private, and never in a backup (allowBackup is off), like config.json. The [token] is the phone's password on
 * the server: never logged or shown ([toString] leaves it out).
 */
data class MgmtSettings(
    /** "https://segap-mgmt.example.ts.net" (no trailing slash), see [MgmtUrls.normalize]. */
    val serverUrl: String,
    val deviceId: String,
    val token: String,
    /** The server's own name, from the enrollment ("SegAP management"). */
    val serverName: String = "",
    /** This phone's name on the server (from its welcome); "" until connected once. */
    val deviceName: String = "",
    /** Keep the connection. Off: the server shows the phone as offline; the enrollment stays. */
    val enabled: Boolean = true,
    /** The user allows sending the phone's location (still only while the server asks for it). */
    val shareLocation: Boolean = false,
    /** The server asked for the location at the last welcome (kept, so reports buffered offline have it too). */
    val serverWantsLocation: Boolean = false,
    /** The server refused this phone's token (removed or revoked): no reconnecting until enrolled again. */
    val removed: Boolean = false,
) {
    /** What the app calls the server: its name, else its host. */
    val displayName: String get() = serverName.ifBlank { MgmtUrls.host(serverUrl) }

    /** What the management service needs when SegAP comes on screen ([serviceStep]). */
    enum class ServiceStep { NONE, START, UPDATE }

    /**
     * When SegAP comes on screen (the only time Android lets it start a foreground service at will): start the agent
     * if it should run but doesn't (a start refused in the background after enrolling, a service that died), or
     * update the running service when the location type it has isn't the one wanted now (the permission was granted
     * in Android's settings since, or it was started at boot, where "location" isn't allowed).
     */
    fun serviceStep(agentRunning: Boolean, locationWanted: Boolean, locationType: Boolean): ServiceStep = when {
        !enabled || removed -> ServiceStep.NONE
        !agentRunning -> ServiceStep.START
        locationWanted != locationType -> ServiceStep.UPDATE
        else -> ServiceStep.NONE
    }

    override fun toString(): String =
        "MgmtSettings(serverUrl=$serverUrl, deviceId=$deviceId, token=<hidden>, serverName=$serverName, " +
            "enabled=$enabled, shareLocation=$shareLocation, removed=$removed)"

    fun toJson(): JSONObject = JSONObject()
        .put("serverUrl", serverUrl).put("deviceId", deviceId).put("token", token)
        .put("serverName", serverName).put("deviceName", deviceName)
        .put("enabled", enabled).put("shareLocation", shareLocation)
        .put("serverWantsLocation", serverWantsLocation).put("removed", removed)

    companion object {
        /** null when [o] isn't a complete enrollment (no URL, id or token). */
        fun fromJson(o: JSONObject): MgmtSettings? {
            val url = o.optString("serverUrl", "").takeIf { it.isNotBlank() } ?: return null
            val id = o.optString("deviceId", "").takeIf { it.isNotBlank() } ?: return null
            val token = o.optString("token", "").takeIf { it.isNotBlank() } ?: return null
            return MgmtSettings(
                serverUrl = url, deviceId = id, token = token,
                serverName = o.optString("serverName", ""), deviceName = o.optString("deviceName", ""),
                enabled = o.optBoolean("enabled", true), shareLocation = o.optBoolean("shareLocation", false),
                serverWantsLocation = o.optBoolean("serverWantsLocation", false), removed = o.optBoolean("removed", false),
            )
        }
    }
}

/** Reads and writes [MgmtSettings] (written via rename: a crash never leaves half a file). */
class MgmtStore(private val file: File) {

    fun load(): MgmtSettings? {
        if (!file.exists()) return null
        return runCatching { MgmtSettings.fromJson(JSONObject(file.readText())) }.getOrNull()
    }

    fun save(s: MgmtSettings) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(s.toJson().toString())
        if (!tmp.renameTo(file)) {
            file.delete()
            tmp.renameTo(file)
        }
    }

    fun clear() {
        file.delete()
    }
}

/**
 * The number of the next telemetry report ([MgmtProtocol] "seq"): one more for each report the app creates, offline
 * too, and never back (the server drops reports it has seen). Kept in its own small file, rewritten with every report.
 */
class SeqCounter(private val file: File) {
    private var last: Long? = null

    @Synchronized
    fun next(): Long {
        val n = (last ?: read()) + 1
        last = n
        runCatching {
            file.parentFile?.mkdirs()
            val tmp = File(file.parentFile, file.name + ".tmp")
            tmp.writeText(n.toString())
            if (!tmp.renameTo(file)) {
                file.delete()
                tmp.renameTo(file)
            }
        }
        return n
    }

    private fun read(): Long = runCatching { file.readText().trim().toLong() }.getOrDefault(0L).coerceAtLeast(0L)
}
