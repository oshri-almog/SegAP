package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.engine.AclConf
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
        // "usb": on a USB Wi-Fi adapter. Servers that don't know the field skip it.
        if (running && status.radio.isNotEmpty()) engine.put("radio", status.radio)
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

    /** At most this many skipped parts are reported (the rest: one line saying how many more). */
    const val MAX_ACL_SKIPPED = 50

    /**
     * What the phone does with its share of the access policy (ACCESS-POLICY.md "What devices report"): the share's
     * [rev] and rule count, whether its firewall runs it ([applied]), the parts it can't enforce (the app's own
     * findings, then the engine's) and, when nothing is applied, why. [applied] here: the config the running hotspot
     * was started with (its networks are the ones the share is resolved against).
     */
    fun acl(config: HotspotConfig, applied: HotspotConfig?, status: EngineStatus, backend: BackendKind?): JSONObject {
        val share = config.acl
        val rev = share?.rev ?: ""
        val rules = share?.rules?.size ?: 0
        val running = status.state == EngineState.RUNNING
        val compiled = AclConf.compile(AclConf.target(config, applied, running))
        val error = when {
            backend == BackendKind.SHIZUKU -> "no firewall"
            rules == 0 -> ""
            backend == null -> "no engine"
            !running -> "the hotspot is off"
            status.aclError.isNotEmpty() -> status.aclError
            status.aclRev != rev -> "not applied yet"
            compiled.lines == 0 -> "none of its rules can be enforced on this phone"
            else -> ""
        }
        val skipped = if (backend == BackendKind.SHIZUKU) emptyList()
            else (compiled.skipped + if (running && status.aclRev == rev) status.aclSkipped else emptyList()).distinct()
        return JSONObject()
            .put("rev", rev)
            .put("rules", rules)
            .put("applied", error.isEmpty())
            .put("skipped", org.json.JSONArray().apply {
                skipped.take(MAX_ACL_SKIPPED).forEach { put(it.take(400)) }
                if (skipped.size > MAX_ACL_SKIPPED) put("... and ${skipped.size - MAX_ACL_SKIPPED} more")
            })
            .put("error", error)
    }

    const val MAX_TS = 16

    /**
     * The networks' Tailscale nodes (`ts`, server/PROTOCOL.md; the root engine's instances for an exit node or a shared
     * subnet): what the engine reports for each, with the network's exit node and shared subnet. [applied]: the config
     * the running hotspot was started with. Empty with the Shizuku engine (it has no such nodes).
     */
    fun ts(config: HotspotConfig, applied: HotspotConfig?, status: EngineStatus, backend: BackendKind?): org.json.JSONArray {
        val out = org.json.JSONArray()
        if (backend == BackendKind.SHIZUKU) return out
        val c = if (status.state == EngineState.RUNNING) applied ?: config else config
        status.tsNodes.take(MAX_TS).forEach { n ->
            val g = c.group(n.groupId) ?: config.group(n.groupId)
            val exit = status.exit(n.groupId)
            val subnet = status.subnet(n.groupId)
            val exitIp = exit?.nodeIp ?: g?.exitNodeIp?.takeIf { g.usesExitNode }
            out.put(JSONObject()
                .put("group", n.groupId.take(64))
                .put("state", n.state.take(40))
                .put("nodeId", n.nodeId?.take(64) ?: JSONObject.NULL)
                .put("hostname", n.hostname?.take(80) ?: JSONObject.NULL)
                .put("ip", n.ip?.take(64) ?: JSONObject.NULL)
                .put("authUrl", n.authUrl?.takeIf { n.state == "NeedsLogin" }?.take(400) ?: JSONObject.NULL)
                .put("exit", if (exitIp == null) JSONObject.NULL else JSONObject()
                    .put("ip", exitIp.take(64))
                    .put("name", g?.exitNodeName?.takeIf { it.isNotBlank() }?.take(80) ?: JSONObject.NULL)
                    .put("online", n.exitOnline ?: JSONObject.NULL)
                    .put("active", exit?.active ?: false))
                .put("subnet", when {
                    subnet != null -> JSONObject().put("cidr", subnet.subnet.take(64)).put("approved", subnet.approved)
                    g?.shareSubnet == true -> JSONObject().put("cidr", g.networkCidr).put("approved", JSONObject.NULL)
                    else -> JSONObject.NULL
                })
                .put("version", status.tailscaleVersion.takeIf { it.isNotBlank() }?.take(40) ?: JSONObject.NULL)
                .put("error", if (n.state == "down" && status.state != EngineState.RUNNING) "the hotspot is off" else n.error?.take(200) ?: JSONObject.NULL))
        }
        return out
    }

    /**
     * `status.get`'s answer: a `tel` without "t" and "seq". [acl]: what [acl] reports, [ts]: what [ts] does, if
     * anything.
     */
    fun body(
        time: Long, watch: Boolean, phone: JSONObject, rc32: List<Rc32Link>, acl: JSONObject? = null, ts: org.json.JSONArray? = null,
    ): JSONObject = JSONObject()
        .put("time", time)
        .put("watch", watch)
        .put("phone", phone)
        .put("rc32", org.json.JSONArray().apply { rc32.take(MAX_RC32).forEach { put(rc32(it)) } })
        .apply { if (acl != null) put("acl", acl) }
        .apply { if (ts != null) put("ts", ts) }

    /** A `tel` from [body] (which it changes). */
    fun tel(seq: Long, body: JSONObject): JSONObject = body.put("t", "tel").put("seq", seq)

    /** The board's JSON object as it sent it; null if it isn't one. */
    private fun rawObject(text: String?): JSONObject? = text?.let { runCatching { JSONObject(it) }.getOrNull() }
}
