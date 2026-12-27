package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.model.HotspotConfig
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest

/**
 * The agent protocol, version 1 (server/PROTOCOL.md): building what the app sends and reading what the server sends.
 * No Android and no network here, so it is unit-tested as is. Unknown keys are ignored (the format grows).
 */
object MgmtProtocol {
    const val PROTO = 1

    /**
     * What this agent can do (hello). "node.sign": node.http passes X-HLR-Auth through and returns the X-HLR-* answer
     * headers (HaLowRouter signed management); "usb.pair": prepares and pairs a board over its USB console. HaLowRouter
     * 1.10: "node.tunnel" (node.http through a via unit's tunnel), "node.confirm" (pre-signed confirms held and delivered
     * when the server goes silent), "node.blob" (firmware images handed over in pieces, uploaded with bodyBlob).
     * "acl": the config's "acl" (this phone's share of the access policy) is enforced and the telemetry reports it
     * (server/ACCESS-POLICY.md "What devices report"; the Shizuku engine as not applied: it has no firewall).
     * "addressing": the config's "addressing" (the block the server gave this phone) is kept, and networks created on
     * the phone take their subnets from it (server/ADDRESS-PLAN.md). "tailscale-nodes": the networks' Tailscale nodes
     * sign in with the server's keys (ts.authkey, ts.logout) and are reported (tel "ts"; server/NODE-NAMING.md).
     */
    val CAPS = listOf(
        "config", "hotspot", "rc32", "node.http", "diag.ping", "logs", "location", "watch", "node.sign", "usb.pair",
        "node.tunnel", "node.confirm", "node.blob", "acl", "addressing", "tailscale-nodes",
        // the 2.4 GHz channel may be 0 (automatic) and its width left as the radio is set (keepWidth24)
        "radio.auto24",
    )

    /** Error codes of a failed `res`. */
    object Codes {
        const val UNKNOWN_OP = "unknown_op"
        const val INVALID = "invalid"
        const val CONFLICT = "conflict"
        const val BUSY = "busy"
        const val UNAVAILABLE = "unavailable"
        const val TIMEOUT = "timeout"
        const val FAILED = "failed"
        const val FORBIDDEN = "forbidden"
    }

    /** The config's revision: lowercase hex SHA-256 of config.json's text as [ConfigStore.toJson] writes it, unindented. */
    fun configRev(c: HotspotConfig): String = sha256Hex(ConfigStore.toJson(c).toString())

    fun sha256Hex(text: String): String =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    /** This phone, as the server is told at enrollment and in every hello. */
    data class Device(
        val name: String,
        val model: String,
        val android: String,
        val appVersion: String,
        val appCode: Int,
        /** null: the app hasn't checked root yet. Left out then, so the server keeps what it knew. */
        val root: Boolean?,
        /**
         * The phone's factory Wi-Fi MAC (lowercase, colons), in hello only; null (left out) when it isn't known, or
         * the hotspot runs on the Shizuku engine. The server names the phone's Tailscale machines with it.
         */
        val mac: String? = null,
    )

    /** `device` of the enrollment ([withApp]: with the app's version) and of hello; "root" only once it is known. */
    private fun deviceJson(d: Device, withApp: Boolean): JSONObject = JSONObject().apply {
        put("name", d.name.take(80)).put("model", d.model.take(80)).put("android", d.android.take(20))
        if (withApp) put("appVersion", d.appVersion.take(20)).put("appCode", d.appCode)
        d.root?.let { put("root", it) }
        if (!withApp) d.mac?.let { m -> com.oshri.multihotspot.engine.WifiMac.normalize(m)?.let { put("mac", it) } }
    }

    // ---- enrollment

    fun enrollBody(code: String, d: Device): JSONObject = JSONObject()
        .put("code", code.trim())
        .put("device", deviceJson(d, withApp = true))

    data class Enrolled(val deviceId: String, val token: String, val serverName: String)

    /** The 200 answer; null when it lacks the device id or token. */
    fun parseEnrolled(text: String): Enrolled? = runCatching {
        val o = JSONObject(text)
        val id = o.optString("deviceId", "").trim()
        val token = o.optString("token", "").trim()
        if (id.isEmpty() || token.isEmpty()) null else Enrolled(id, token, o.optString("serverName", "").trim())
    }.getOrNull()

    /** Why an enrollment failed, in the app's words, from the HTTP status (and the server's message, if any). */
    fun enrollError(code: Int, body: String): String {
        val msg = runCatching { JSONObject(body).let { o -> o.optString("message", "").ifBlank { o.optString("error", "") } } }
            .getOrNull()?.trim()?.take(200).orEmpty()
        return when (code) {
            403 -> "The server doesn't accept this code: it is unknown, already used or expired. Create a new one on the server."
            429 -> "Too many attempts. Wait a few minutes, then try again."
            400 -> "The server refused the request" + (if (msg.isNotEmpty()) ": $msg" else " (HTTP 400)")
            404 -> "No SegAP management server at this address (HTTP 404)"
            else -> "The server answered HTTP $code" + (if (msg.isNotEmpty()) ": $msg" else "")
        }
    }

    // ---- connection

    fun hello(time: Long, d: Device, configRev: String): JSONObject = JSONObject()
        .put("t", "hello").put("proto", PROTO).put("time", time)
        .put("app", JSONObject().put("version", d.appVersion.take(20)).put("code", d.appCode))
        .put("device", deviceJson(d, withApp = false))
        .put("caps", JSONArray(CAPS))
        .put("configRev", configRev)

    data class Welcome(
        val deviceId: String,
        val name: String,
        val time: Long,
        val intervalS: Int,
        val watchIntervalS: Int,
        val location: Boolean,
    )

    const val DEFAULT_INTERVAL_S = 60
    const val DEFAULT_WATCH_INTERVAL_S = 5

    /** A welcome; intervals the server leaves out (or sends absurd) fall back to the protocol's 60 s / 5 s. */
    fun parseWelcome(o: JSONObject): Welcome {
        val tel = o.optJSONObject("telemetry") ?: JSONObject()
        fun seconds(key: String, def: Int, range: IntRange): Int =
            tel.optInt(key, def).takeIf { it in range } ?: def
        return Welcome(
            deviceId = o.optString("deviceId", ""),
            name = o.optString("name", ""),
            time = o.optLong("time", 0L),
            intervalS = seconds("intervalS", DEFAULT_INTERVAL_S, 5..3600),
            watchIntervalS = seconds("watchIntervalS", DEFAULT_WATCH_INTERVAL_S, 1..60),
            location = tel.optBoolean("location", false),
        )
    }

    /** A request from the server. [args] is never null ({} when it sent none). */
    data class Req(val id: String, val op: String, val args: JSONObject, val timeoutMs: Long)

    const val DEFAULT_REQ_TIMEOUT_MS = 15_000L

    /** null when it isn't an answerable request (no id). */
    fun parseReq(o: JSONObject): Req? {
        val id = o.opt("id")?.takeIf { it is String || it is Number }?.toString()?.takeIf { it.isNotEmpty() && it.length <= 64 } ?: return null
        val timeout = o.optLong("timeoutMs", DEFAULT_REQ_TIMEOUT_MS).takeIf { it > 0 } ?: DEFAULT_REQ_TIMEOUT_MS
        return Req(id, o.optString("op", ""), o.optJSONObject("args") ?: JSONObject(), timeout)
    }

    fun res(id: String, data: Any?): JSONObject = JSONObject()
        .put("t", "res").put("id", id).put("ok", true).put("data", data ?: JSONObject())

    fun resError(id: String, code: String, message: String, details: Any? = null): JSONObject = JSONObject()
        .put("t", "res").put("id", id).put("ok", false)
        .put("error", JSONObject().put("code", code).put("message", message.take(4000)).apply { if (details != null) put("details", details) })

    fun evt(time: Long, kind: String, data: JSONObject): JSONObject = JSONObject()
        .put("t", "evt").put("time", time).put("kind", kind).put("data", data)

    /** `tel.batch` from reports already serialized as JSON objects (oldest first), without parsing them again. */
    fun telBatchText(items: List<String>): String = items.joinToString(",", prefix = "{\"t\":\"tel.batch\",\"items\":[", postfix = "]}")

    const val MAX_BATCH_ITEMS = 300

    /** Per message, so no single frame gets huge (each report carries the boards' answers). */
    const val MAX_BATCH_BYTES = 1_000_000

    /**
     * Splits reports [sizes] (bytes, oldest first) into `tel.batch` messages: at most [maxItems] each and, past the
     * first item of a batch, at most [maxBytes]. Returns the index ranges.
     */
    fun batchRanges(sizes: List<Int>, maxItems: Int = MAX_BATCH_ITEMS, maxBytes: Int = MAX_BATCH_BYTES): List<IntRange> {
        val out = mutableListOf<IntRange>()
        var start = 0
        var bytes = 0
        for (i in sizes.indices) {
            val n = i - start
            if (n > 0 && (n >= maxItems || bytes + sizes[i] > maxBytes)) {
                out += start until i
                start = i
                bytes = 0
            }
            bytes += sizes[i]
        }
        if (start < sizes.size) out += start until sizes.size
        return out
    }
}

/** The management server's address, the agent's URLs on it, and the enrollment deep link. */
object MgmtUrls {

    /**
     * What the user typed (or a deep link carried) as the server's address: "segap-mgmt.example.ts.net",
     * "https://100.101.102.103:8443/", "http://…". https:// is assumed without a scheme; query, fragment and
     * a trailing slash are dropped; a path is kept (a server under a prefix). null: not an http(s) address, or one
     * with a user name or password in it.
     */
    fun normalize(input: String): String? {
        val t = input.trim()
        if (t.isEmpty() || t.any { it.isWhitespace() }) return null
        val withScheme = if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(t)) t else "https://$t"
        val u = withScheme.toHttpUrlOrNull() ?: return null
        if (u.username.isNotEmpty() || u.password.isNotEmpty()) return null
        val path = u.encodedPath.trimEnd('/')
        val port = if (u.port == HttpUrl.defaultPort(u.scheme)) "" else ":${u.port}"
        val host = if (u.host.contains(':')) "[${u.host}]" else u.host
        return "${u.scheme}://$host$port$path"
    }

    fun enroll(base: String): String = "$base/agent/v1/enroll"

    /** OkHttp takes http(s) URLs for WebSockets (ws/wss on the wire). */
    fun webSocket(base: String): String = "$base/agent/v1/ws"

    fun host(base: String): String = base.toHttpUrlOrNull()?.host ?: base

    data class DeepLink(val url: String, val code: String)

    /** `segap://mgmt/enroll?u=<server URL>&c=<code>`; null for anything else, or without both values. */
    fun parseDeepLink(link: String?): DeepLink? {
        if (link == null) return null
        val uri = runCatching { URI(link) }.getOrNull() ?: return null
        if (!uri.scheme.equals("segap", ignoreCase = true) || !uri.host.equals("mgmt", ignoreCase = true)) return null
        if (uri.path?.trimEnd('/') != "/enroll") return null
        val params = (uri.rawQuery ?: return null).split('&').mapNotNull { p ->
            val k = p.substringBefore('=')
            val v = p.substringAfter('=', "")
            runCatching { URLDecoder.decode(k, "UTF-8") to URLDecoder.decode(v, "UTF-8") }.getOrNull()
        }.toMap()
        val url = params["u"]?.let { normalize(it) } ?: return null
        val code = params["c"]?.trim()?.takeIf { it.length in 4..64 } ?: return null
        return DeepLink(url, code)
    }
}
