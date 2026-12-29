package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import org.json.JSONObject

/**
 * Builds the telemetry (`tel`, and `status.get`'s answer) from what the app knows: no Android here, so it is
 * unit-tested as is. Values the app doesn't know are sent as null (the server's schema allows that).
 */
object Telemetry {

    data class Battery(val pct: Int?, val charging: Boolean?, val tempC: Double?)

    data class Location(val lat: Double, val lon: Double, val accM: Double?, val altM: Double?, val time: Long)

    /**
     * One USB link and what its RC32 last answered ([statusJson]/[clientsJson]: the board's own JSON text). [ip]: the
     * board's address on the link (the engine's "peer"); [phoneIp]: the phone's own address on it.
     */
    data class Rc32Link(
        val linkId: String,
        val serial: String,
        val name: String,
        val mode: String,
        val enabled: Boolean,
        val iface: String?,
        val ip: String?,
        val up: Boolean,
        val error: String?,
        val statusAt: Long?,
        val statusJson: String?,
        val clientsAt: Long?,
        val clientsJson: String?,
        val phoneIp: String? = null,
    )

    /** The schema's limits (server/shared/src/protocol.ts). */
    const val MAX_CLIENTS = 256
    const val MAX_RC32 = 8

    /**
     * The phone's part. [applied]: the config the running hotspot was started with (its SSID and channel are the
     * ones on the air); [config]: the saved one.
     */
    fun phone(
        configRev: String,
        status: EngineStatus,
        backend: BackendKind?,
        config: HotspotConfig,
        applied: HotspotConfig?,
        battery: Battery?,
        location: Location?,
    ): JSONObject {
        val running = status.state == EngineState.RUNNING
        val c = if (running) applied ?: config else config
        val f = status.frequencyMhz
        val channel: Int? = when {
            f == 2484 -> 14
            f in 2412..2472 -> (f - 2407) / 5
            f in 5000..5900 -> (f - 5000) / 5
            backend == BackendKind.SHIZUKU && c.band5 -> c.channel5.takeIf { it > 0 }
            else -> c.channel.takeIf { it > 0 }
        }
        val engine = JSONObject()
            .put("state", status.state.name)
            .put("backend", backend?.name ?: JSONObject.NULL)
            .put("profileId", if (config.activeProfile.isEmpty()) JSONObject.NULL else config.activeProfile)
            .put("ssid", c.ssid)
            .put("channel", channel ?: JSONObject.NULL)
            .put("frequencyMhz", f)
            .put("iface", status.iface)
            .put("upstream", status.upstream)
            .put("reason", status.reason)
        val clients = org.json.JSONArray()
        status.clients.take(MAX_CLIENTS).forEach { cl ->
            clients.put(JSONObject()
                .put("mac", cl.mac)
                .put("groupId", cl.groupId)
                .put("ip", cl.ip ?: JSONObject.NULL)
                .put("hostname", cl.hostname ?: JSONObject.NULL)
                .put("rssi", cl.rssi ?: JSONObject.NULL)
                .put("linkDownKbps", cl.linkDownKbps ?: JSONObject.NULL)
                .put("linkUpKbps", cl.linkUpKbps ?: JSONObject.NULL)
                .put("uploadBytes", cl.uploadBytes)
                .put("downloadBytes", cl.downloadBytes ?: JSONObject.NULL)
                .put("uploadRate", cl.uploadRate)
                .put("downloadRate", cl.downloadRate)
                // The engines report seconds since the epoch.
                .put("connectedSince", if (cl.connectedSinceEpoch > 0) cl.connectedSinceEpoch * 1000 else JSONObject.NULL))
        }
        return JSONObject()
            .put("configRev", configRev)
            .put("engine", engine)
            .put("clients", clients)
            .put("battery", battery?.let { b ->
                JSONObject().put("pct", b.pct?.coerceIn(0, 100) ?: JSONObject.NULL).put("charging", b.charging ?: JSONObject.NULL)
                    .put("tempC", b.tempC ?: JSONObject.NULL)
            } ?: JSONObject.NULL)
            .put("location", location?.takeIf { it.lat in -90.0..90.0 && it.lon in -180.0..180.0 }?.let { l ->
                JSONObject().put("lat", l.lat).put("lon", l.lon)
                    .put("accM", l.accM?.takeIf { it >= 0 && it.isFinite() } ?: JSONObject.NULL)
                    .put("altM", l.altM?.takeIf { it.isFinite() } ?: JSONObject.NULL)
                    .put("time", l.time)
            } ?: JSONObject.NULL)
    }

    fun rc32(l: Rc32Link): JSONObject = JSONObject()
        .put("linkId", l.linkId)
        .put("serial", l.serial)
        .put("name", l.name)
        .put("mode", l.mode)
        .put("enabled", l.enabled)
        .put("iface", l.iface ?: JSONObject.NULL)
        .put("ip", l.ip ?: JSONObject.NULL)
        .put("phoneIp", l.phoneIp ?: JSONObject.NULL)
        .put("up", l.up)
        .put("error", l.error ?: JSONObject.NULL)
        .put("statusAt", l.statusAt?.takeIf { it > 0 } ?: JSONObject.NULL)
        .put("status", rawObject(l.statusJson) ?: JSONObject.NULL)
        .put("clientsAt", l.clientsAt?.takeIf { it > 0 } ?: JSONObject.NULL)
        .put("clients", rawObject(l.clientsJson) ?: JSONObject.NULL)

    /** `status.get`'s answer: a `tel` without "t" and "seq". */
    fun body(time: Long, watch: Boolean, phone: JSONObject, rc32: List<Rc32Link>): JSONObject = JSONObject()
        .put("time", time)
        .put("watch", watch)
        .put("phone", phone)
        .put("rc32", org.json.JSONArray().apply { rc32.take(MAX_RC32).forEach { put(rc32(it)) } })

    /** A `tel` from [body] (which it changes). */
    fun tel(seq: Long, body: JSONObject): JSONObject = body.put("t", "tel").put("seq", seq)

    /** The board's JSON object as it sent it; null if it isn't one. */
    private fun rawObject(text: String?): JSONObject? = text?.let { runCatching { JSONObject(it) }.getOrNull() }
}
