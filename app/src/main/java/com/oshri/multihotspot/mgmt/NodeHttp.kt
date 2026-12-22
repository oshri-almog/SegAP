package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.mgmt.MgmtProtocol.Codes
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import okhttp3.HttpUrl
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.Base64

/** A `req` the agent answers with an error: [code] is one of [MgmtProtocol.Codes]. */
class OpError(val code: String, message: String, val details: Any? = null) : Exception(message)

/**
 * `node.http` (PROTOCOL.md): an HTTP call relayed to a HaLowRouter board. Only to the boards on the phone's own USB
 * links and the units of their HaLow networks: a [Target.Serial] is the RC32 of a link that is up (its address from
 * the engine); a [Target.Ip] must be a private IPv4 literal inside a link's own subnet, one of its networks behind
 * the RC32, or listed in that board's /api/clients. Only /api/ paths, GET and POST, 256 KB each way, 60 s at most.
 *
 * The login SegAP keeps for a board only ever goes to that board on the phone's own USB port: a [Target.Serial], or
 * the address the engine reports for its end of the link (as in Rc32Api). Every other unit gets Authorization only
 * when the server sends `auth` itself: what units report about themselves (/api/clients) never picks a login.
 */
object NodeHttp {
    const val MAX_BODY = 256 * 1024
    const val MAX_TIMEOUT_MS = 60_000L
    const val DEFAULT_TIMEOUT_MS = 10_000L
    private const val MAX_QUERY = 32

    sealed interface Target {
        data class Serial(val serial: String) : Target
        data class Ip(val ip: String, val port: Int) : Target
    }

    data class Request(
        val target: Target,
        val method: String,
        val path: String,
        val query: List<Pair<String, String>>,
        val body: String?,
        val contentType: String?,
        /** user to pass; null = the login SegAP keeps for the board. */
        val auth: Pair<String, String>?,
        val timeoutMs: Long,
    )

    /** A board on one of the phone's USB links, as far as the allowlist goes. */
    data class Board(
        val linkId: String,
        val serial: String,
        /** The link is up and the engine knows the board's address. */
        val up: Boolean,
        /** The board's address on the link (the engine's "peer"). */
        val peer: String?,
        /** The phone's own address on the link: never a target. */
        val phoneIp: String?,
        /** The link's own subnet: network address and prefix. */
        val subnet: Pair<Long, Int>?,
        /** The networks behind the RC32 (the link's remoteSubnets). */
        val remoteSubnets: List<Pair<Long, Int>>,
        /** Addresses in the board's last /api/clients (its devices and units). */
        val listed: Set<String>,
    )

    /**
     * Where a call goes, and whose saved login it uses: [loginSerial] is set only for the RC32 on one of the phone's
     * USB links (null: no Authorization unless the server sent `auth`).
     */
    data class Resolved(val host: String, val port: Int, val loginSerial: String?)

    /** Reads the `node.http` args; the timeout also stays within the request's own [reqTimeoutMs]. */
    fun parse(args: JSONObject, reqTimeoutMs: Long): Request {
        val t = args.optJSONObject("target") ?: throw invalid("target is missing")
        val target = when {
            t.has("serial") -> Target.Serial(
                UsbLink.normalizeSerial(t.optString("serial", "")) ?: throw invalid("target.serial is not an RC32 serial number"),
            )
            t.has("ip") -> {
                val ip = t.optString("ip", "")
                if (!canonicalIpv4(ip)) throw invalid("target.ip must be an IPv4 address")
                val port = if (t.has("port") && !t.isNull("port")) t.optInt("port", -1) else 80
                if (port !in 1..65535) throw invalid("target.port must be 1-65535")
                Target.Ip(ip, port)
            }
            else -> throw invalid("target needs serial or ip")
        }
        val method = args.optString("method", "GET").uppercase()
        if (method != "GET" && method != "POST") throw invalid("method must be GET or POST")
        val path = args.optString("path", "")
        if (!pathOk(path)) throw invalid("path must be an /api/ path")
        val query = args.optJSONObject("query")?.let { q ->
            if (q.length() > MAX_QUERY) throw invalid("at most $MAX_QUERY query parameters")
            q.keys().asSequence().map { k ->
                val v = q.opt(k)
                if (v !is String && v !is Number && v !is Boolean) throw invalid("query.$k must be a string")
                k to v.toString()
            }.toList()
        } ?: emptyList()
        if (query.any { (k, v) -> k.isEmpty() || k.length > 64 || v.length > 1024 }) throw invalid("query parameter too long")
        val body = if (args.has("body") && !args.isNull("body")) args.optString("body") else null
        if (body != null && body.toByteArray(Charsets.UTF_8).size > MAX_BODY) throw invalid("body is larger than 256 KB")
        val contentType = if (args.has("contentType") && !args.isNull("contentType")) args.optString("contentType") else null
        if (contentType != null && (contentType.length > 100 || contentType.any { it < ' ' })) throw invalid("contentType is not valid")
        val auth = args.optJSONObject("auth")?.let { a ->
            val user = a.optString("user", "")
            val pass = a.optString("pass", "")
            if (user.contains(':') || (user + pass).any { it < ' ' } || user.length > 64 || pass.length > 128) {
                throw invalid("auth is not valid")
            }
            user to pass
        }
        val wanted = if (args.has("timeoutMs")) args.optLong("timeoutMs", DEFAULT_TIMEOUT_MS) else DEFAULT_TIMEOUT_MS
        if (wanted <= 0) throw invalid("timeoutMs must be positive")
        val timeout = minOf(wanted, MAX_TIMEOUT_MS, (reqTimeoutMs - 1_000).coerceAtLeast(1_000))
        return Request(target, method, path, query, body, contentType, auth, timeout)
    }

    /**
     * An /api/ path: plain segments only (no "..", no "." segment, no empty segment, no escapes, no query or
     * fragment: those go in "query"), at most 200 characters.
     */
    fun pathOk(path: String): Boolean {
        if (!path.startsWith("/api/") || path.length > 200) return false
        if (!path.matches(Regex("^/api/[A-Za-z0-9._~\\-/]*$"))) return false
        val segments = path.removePrefix("/").split('/')
        // A trailing slash is fine ("/api/" itself, or "/api/x/"); an empty segment inside isn't.
        return segments.dropLast(1).none { it.isEmpty() || it == "." || it == ".." } && segments.last() != "." && segments.last() != ".."
    }

    /** Where [t] may go, from the phone's [boards]: see the class comment. */
    fun resolve(t: Target, boards: List<Board>): Resolved = when (t) {
        is Target.Serial -> {
            val b = boards.firstOrNull { it.serial == t.serial }
                ?: throw OpError(Codes.UNAVAILABLE, "No USB link on this phone has the RC32 ${t.serial}")
            val peer = b.peer?.takeIf { b.up && canonicalIpv4(it) }
                ?: throw OpError(Codes.UNAVAILABLE, "The RC32 ${t.serial} isn't up on its USB link (not plugged in, or not answering)")
            Resolved(peer, 80, b.serial)
        }
        is Target.Ip -> {
            val a = Ipv4.parse(t.ip) ?: throw invalid("target.ip must be an IPv4 address")
            if (!Ipv4.isPrivate(a)) throw OpError(Codes.FORBIDDEN, "${t.ip} is not a private address")
            val up = boards.filter { it.up }
            if (up.any { it.phoneIp == t.ip }) throw OpError(Codes.FORBIDDEN, "${t.ip} is this phone")
            // The engine's address for a board on USB: that board, its saved login.
            val board = up.firstOrNull { it.peer == t.ip }
            when {
                board != null -> Resolved(t.ip, t.port, board.serial)
                // Any other unit: allowed, but never with a saved login (a unit's own report can't choose one).
                up.any { b -> b.subnet?.let { (n, p) -> Ipv4.inSubnet(a, n, p) } == true } ||
                    up.any { b -> b.remoteSubnets.any { (n, p) -> Ipv4.inSubnet(a, n, p) } } ||
                    up.any { b -> t.ip in b.listed } -> Resolved(t.ip, t.port, null)
                else -> throw OpError(Codes.FORBIDDEN, "${t.ip} isn't on one of this phone's RC32 links or their HaLow networks")
            }
        }
    }

    fun url(r: Resolved, path: String, query: List<Pair<String, String>>): String =
        HttpUrl.Builder().scheme("http").host(r.host).port(r.port).encodedPath(path).apply {
            query.forEach { (k, v) -> addQueryParameter(k, v) }
        }.build().toString()

    /** The headers SegAP adds: HaLowRouter's CSRF check, and Basic auth when there is a login. */
    fun headers(login: Pair<String, String>?): Map<String, String> = buildMap {
        put("X-Requested-With", "SegAP")
        put("Cache-Control", "no-cache")
        login?.let { (u, p) -> put("Authorization", "Basic " + Base64.getEncoder().encodeToString("$u:$p".toByteArray(Charsets.UTF_8))) }
    }

    /** The `data` of a relayed answer: text as "body", anything else as "bodyB64". */
    fun result(status: Int, contentType: String?, bytes: ByteArray): JSONObject {
        val o = JSONObject().put("status", status).put("contentType", contentType ?: JSONObject.NULL)
        return if (isText(contentType, bytes)) o.put("body", String(bytes, Charsets.UTF_8))
        else o.put("bodyB64", Base64.getEncoder().encodeToString(bytes))
    }

    /** Text: a textual type (or none) and valid UTF-8 without NUL bytes. */
    fun isText(contentType: String?, bytes: ByteArray): Boolean {
        val t = contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        val textual = t.isEmpty() || t.startsWith("text/") || t == "application/json" || t.endsWith("+json") ||
            t == "application/xml" || t.endsWith("+xml") || t == "application/javascript" || t == "application/x-www-form-urlencoded"
        if (!textual || bytes.any { it == 0.toByte() }) return false
        return runCatching {
            Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
        }.isSuccess
    }

    /** A dotted quad as it prints back (nothing but an address may reach a URL). */
    fun canonicalIpv4(s: String): Boolean {
        val a = Ipv4.parse(s) ?: return false
        return Ipv4.format(a) == s && a != 0L
    }

    private fun invalid(msg: String) = OpError(Codes.INVALID, msg)
}
