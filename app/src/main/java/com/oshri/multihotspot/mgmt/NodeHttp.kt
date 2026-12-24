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
 * the engine); a [Target.Ip] must be a private IPv4 literal inside a link's own subnet or one of the subnets the
 * engine installed routes for ([Board.routed]: what is routed now, never merely listed in the link's settings or in
 * a board's /api/clients). Only /api/ paths, GET and POST, 256 KB each way, 60 s at most.
 *
 * The login SegAP keeps for a board only ever goes to that board on the phone's own USB port, and only on port 80: a
 * [Target.Serial], or the address the engine reports for its end of the link (as in Rc32Api). Every other unit gets
 * Authorization only when the server sends `auth` itself: what units report about themselves never picks a login.
 *
 * Signed management (HaLowRouter 1.9, docs/MGMT.md §11): the server's `X-HLR-Auth` header is passed through
 * unchanged ([PASS_HEADERS], nothing else), a signed request never carries Basic auth, and the answer's X-HLR-*
 * headers come back in the result. Destructive paths ([DANGEROUS_PATHS]) need the server's `dangerous` flag.
 *
 * HaLowRouter 1.10 (PROTOCOL.md "Tunnels", "Firmware images from the server"): a [Target.Via] goes through the tunnel
 * of a via unit, the board on one of the phone's USB links, to a unit only it reaches (signed requests only, the lease's
 * token never logged); `bodyBlob` ([BlobRef]) sends a firmware image the server handed over ([BlobStore]) as the
 * multipart/form-data body of the signed POST /api/ota.
 */
object NodeHttp {
    const val MAX_BODY = 256 * 1024
    const val MAX_TIMEOUT_MS = 60_000L
    /** node.http with bodyBlob (an image upload): up to 300 s. */
    const val MAX_BLOB_TIMEOUT_MS = 300_000L
    /** The only path an image goes to. */
    const val OTA_PATH = "/api/ota"
    private val TOKEN = Regex("^[0-9a-f]{32}$")
    val ID = Regex("^[A-Za-z0-9._:-]{1,64}$")
    private val FIELD = Regex("^[A-Za-z0-9._-]{1,64}$")
    private val FILENAME = Regex("^[A-Za-z0-9._-]{1,128}$")
    const val DEFAULT_TIMEOUT_MS = 10_000L
    private const val MAX_QUERY = 32
    private const val MAX_HEADER_VALUE = 512
    private const val MAX_REPLY_HEADERS = 16
    private const val MAX_REPLY_HEADER_VALUE = 1024

    /** The signed-management header (docs/MGMT.md §3). */
    const val AUTH_HEADER = "X-HLR-Auth"

    /** The only request headers the server may pass through, as they are sent. */
    val PASS_HEADERS = listOf(AUTH_HEADER)

    /**
     * Paths that wipe or strand a unit (factory reset, USB flashing mode, forgetting its management key): relayed only
     * when the server marks the call `dangerous` (docs/MGMT.md §11).
     */
    val DANGEROUS_PATHS = setOf("/api/factory", "/api/usb/flashmode", "/api/mgmt/unpair")

    /** Whether [path] is one of [DANGEROUS_PATHS] (any case, with or without trailing slashes). */
    fun isDangerous(path: String): Boolean = path.trimEnd('/').lowercase() in DANGEROUS_PATHS

    sealed interface Target {
        data class Serial(val serial: String) : Target
        data class Ip(val ip: String, val port: Int) : Target
        /** Through the tunnel of the via unit [serial] (its lease's [viaPort] and [token]) to [ip]:[port] (80). */
        data class Via(val serial: String, val viaPort: Int, val token: String, val ip: String, val port: Int) : Target {
            override fun toString() = "Via(serial=$serial, viaPort=$viaPort, ip=$ip, port=$port)" // never the token
        }
    }

    /** node.http's bodyBlob: the image [blobId] sent as the file part [field] named [filename]. */
    data class BlobRef(val blobId: String, val field: String, val filename: String)

    /** A tunnel to open for a call: the via unit [serial] at [peer]:[viaPort], its lease's [token], the destination. */
    data class Tunnel(val serial: String, val peer: String, val viaPort: Int, val token: String, val ip: String, val port: Int) {
        override fun toString() = "Tunnel(serial=$serial, peer=$peer, viaPort=$viaPort, ip=$ip, port=$port)"
    }

    /** A firmware image to send as the multipart/form-data body (the file part [field] named [filename]). */
    class Image(val file: java.io.File, val size: Long, val field: String, val filename: String)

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
        /** Headers passed through from the server ([PASS_HEADERS] only), by their canonical names. */
        val headers: Map<String, String> = emptyMap(),
        /** The server marked the call dangerous: a [DANGEROUS_PATHS] path may go. */
        val dangerous: Boolean = false,
        /** The body is this image (bodyBlob) instead of [body]. */
        val blob: BlobRef? = null,
    ) {
        /** A signed request (HaLowRouter 1.9): never with Basic auth. */
        val signed: Boolean get() = AUTH_HEADER in headers
    }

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
        /**
         * The subnets the engine installed routes for on this link (its own subnet and the networks behind the RC32
         * that don't clash): what is routed now, not what the link's settings list.
         */
        val routed: List<Pair<Long, Int>>,
    )

    /**
     * Where a call goes, and whose saved login it uses: [loginSerial] is set only for the RC32 on one of the phone's
     * USB links, on port 80 (null: no Authorization unless the server sent `auth`).
     */
    data class Resolved(val host: String, val port: Int, val loginSerial: String?, val tunnel: Tunnel? = null)

    /** Reads the `node.http` args; the timeout also stays within the request's own [reqTimeoutMs]. */
    fun parse(args: JSONObject, reqTimeoutMs: Long): Request {
        val t = args.optJSONObject("target") ?: throw invalid("target is missing")
        val target = when {
            t.has("via") && !t.isNull("via") -> parseVia(t)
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
        val blob = parseBlobRef(args, method, path)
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
        val limit = if (blob != null) MAX_BLOB_TIMEOUT_MS else MAX_TIMEOUT_MS
        val timeout = minOf(wanted, limit, (reqTimeoutMs - 1_000).coerceAtLeast(1_000))
        val headers = passHeaders(args)
        if (target is Target.Via && AUTH_HEADER !in headers) throw invalid("a request through a tunnel must carry $AUTH_HEADER")
        if (blob != null && AUTH_HEADER !in headers) throw invalid("an upload with bodyBlob must carry $AUTH_HEADER")
        if (AUTH_HEADER in headers && auth != null) throw invalid("auth (Basic) can't go with a signed request ($AUTH_HEADER)")
        val dangerous = when (val d = args.opt("dangerous")) {
            null, JSONObject.NULL -> false
            is Boolean -> d
            else -> throw invalid("dangerous must be true or false")
        }
        if (isDangerous(path) && !dangerous) {
            throw OpError(Codes.FORBIDDEN, "$path is refused unless the server marks the call dangerous")
        }
        return Request(target, method, path, sortedQuery(query), body, contentType, auth, timeout, headers, dangerous, blob)
    }

    /**
     * A tunnel target: `via` {serial, port 1-65535, token 32 lowercase hex}, `ip` a private IPv4 address, `port` 80 (the
     * only port a via unit allows). The routed-set rule of plain addresses doesn't apply: the via unit decides.
     */
    private fun parseVia(t: JSONObject): Target.Via {
        val v = t.opt("via") as? JSONObject ?: throw invalid("target.via must be {serial, port, token}")
        val serial = UsbLink.normalizeSerial(v.opt("serial") as? String ?: "") ?: throw invalid("target.via.serial is not an RC32 serial number")
        val port = (v.opt("port") as? Number)?.toDouble()?.takeIf { it == Math.floor(it) && it in 1.0..65535.0 }?.toInt()
            ?: throw invalid("target.via.port must be 1-65535")
        val token = (v.opt("token") as? String)?.takeIf { TOKEN.matches(it) } ?: throw invalid("target.via.token must be 32 lowercase hex digits")
        val ip = t.opt("ip") as? String ?: ""
        if (!canonicalIpv4(ip) || Ipv4.parse(ip)?.let { Ipv4.isPrivate(it) } != true) throw invalid("target.ip must be a private IPv4 address")
        if (t.has("port") && !t.isNull("port") && (t.opt("port") as? Number)?.toDouble() != 80.0) throw invalid("target.port must be 80 through a tunnel")
        return Target.Via(serial, port, token, ip, 80)
    }

    /** bodyBlob {blobId, field, filename}: only with POST /api/ota, instead of body. */
    private fun parseBlobRef(args: JSONObject, method: String, path: String): BlobRef? {
        if (!args.has("bodyBlob") || args.isNull("bodyBlob")) return null
        val b = args.opt("bodyBlob") as? JSONObject ?: throw invalid("bodyBlob must be {blobId, field, filename}")
        val id = (b.opt("blobId") as? String)?.takeIf { ID.matches(it) } ?: throw invalid("bodyBlob.blobId must be 1-64 letters, digits or . _ : -")
        val field = (b.opt("field") as? String)?.takeIf { FIELD.matches(it) } ?: throw invalid("bodyBlob.field must be 1-64 letters, digits or . _ -")
        val name = (b.opt("filename") as? String)?.takeIf { FILENAME.matches(it) } ?: throw invalid("bodyBlob.filename must be 1-128 letters, digits or . _ -")
        if (method != "POST" || path != OTA_PATH) throw invalid("bodyBlob goes only with POST $OTA_PATH")
        if (args.has("body") && !args.isNull("body")) throw invalid("bodyBlob goes instead of body")
        return BlobRef(id, field, name)
    }

    /**
     * The query in the order it is sent: by key, comparing the UTF-8 bytes (as segapd does). A signed request's
     * canonical arguments are in the order sent (docs/MGMT.md §3), so the server signs them sorted by key.
     */
    fun sortedQuery(query: List<Pair<String, String>>): List<Pair<String, String>> =
        query.sortedWith { a, b -> compareUtf8(a.first, b.first) }

    private fun compareUtf8(a: String, b: String): Int {
        val x = a.toByteArray(Charsets.UTF_8)
        val y = b.toByteArray(Charsets.UTF_8)
        for (i in 0 until minOf(x.size, y.size)) {
            val d = (x[i].toInt() and 0xff) - (y[i].toInt() and 0xff)
            if (d != 0) return d
        }
        return x.size - y.size
    }

    /** `headers`: only [PASS_HEADERS] (any case), each a printable ASCII value; anything else is refused. */
    private fun passHeaders(args: JSONObject): Map<String, String> {
        if (!args.has("headers") || args.isNull("headers")) return emptyMap()
        val h = args.opt("headers") as? JSONObject ?: throw invalid("headers must be an object")
        val out = LinkedHashMap<String, String>()
        for (k in h.keys()) {
            val name = PASS_HEADERS.firstOrNull { it.equals(k, ignoreCase = true) }
                ?: throw invalid("headers.${k.take(64)} isn't passed on (only ${PASS_HEADERS.joinToString(", ")})")
            val v = h.opt(k) as? String ?: throw invalid("headers.$name must be a string")
            if (v.isEmpty() || v.length > MAX_HEADER_VALUE || v.any { it < ' ' || it > '~' }) throw invalid("headers.$name is not valid")
            if (out.put(name, v) != null) throw invalid("headers.$name is given twice")
        }
        return out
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
        is Target.Via -> {
            // The via unit: a board on one of the phone's USB links (else invalid), up (else nothing reaches it).
            val b = boards.firstOrNull { it.serial == t.serial }
                ?: throw invalid("target.via.serial: no USB link on this phone has the RC32 ${t.serial}")
            val peer = b.peer?.takeIf { b.up && canonicalIpv4(it) }
                ?: throw OpError(Codes.UNAVAILABLE, "The tunnel unit ${t.serial} isn't up on its USB link (not plugged in, or not answering)", tunnelDetails("via"))
            Resolved(t.ip, t.port, null, Tunnel(t.serial, peer, t.viaPort, t.token, t.ip, t.port))
        }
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
            // The engine's address for a board on USB: that board, its saved login on its web port (80) only.
            val board = up.firstOrNull { it.peer == t.ip }
            when {
                board != null -> Resolved(t.ip, t.port, board.serial.takeIf { t.port == 80 })
                // Any other unit: inside what the engine routes to this link, never with a saved login.
                up.any { b -> b.subnet?.let { (n, p) -> Ipv4.inSubnet(a, n, p) } == true } ||
                    up.any { b -> b.routed.any { (n, p) -> Ipv4.inSubnet(a, n, p) } } -> Resolved(t.ip, t.port, null)
                else -> throw OpError(Codes.FORBIDDEN, "${t.ip} isn't on one of this phone's RC32 links or the networks routed behind them")
            }
        }
    }

    fun url(r: Resolved, path: String, query: List<Pair<String, String>>): String =
        HttpUrl.Builder().scheme("http").host(r.host).port(r.port).encodedPath(path).apply {
            query.forEach { (k, v) -> addQueryParameter(k, v) }
        }.build().toString()

    /**
     * The headers SegAP sends: HaLowRouter's CSRF check, the answer unencoded (a signed answer's hash covers its exact
     * bytes), the [passed] headers, and Basic auth when there is a [login] (never with a signed request: see
     * [Request.signed]).
     */
    fun headers(login: Pair<String, String>?, passed: Map<String, String> = emptyMap()): Map<String, String> = buildMap {
        put("X-Requested-With", "SegAP")
        put("Cache-Control", "no-cache")
        put("Accept-Encoding", "identity")
        putAll(passed)
        if (AUTH_HEADER !in passed) {
            login?.let { (u, p) -> put("Authorization", "Basic " + Base64.getEncoder().encodeToString("$u:$p".toByteArray(Charsets.UTF_8))) }
        }
    }

    /**
     * The `data` of a relayed answer: text as "body", anything else as "bodyB64"; "headers": the answer's X-HLR-*
     * headers ([replyHeaders]).
     */
    fun result(status: Int, contentType: String?, bytes: ByteArray, headers: List<Pair<String, String>> = emptyList()): JSONObject {
        val o = JSONObject().put("status", status).put("contentType", contentType ?: JSONObject.NULL)
            .put("headers", JSONObject(replyHeaders(headers) as Map<*, *>))
        return if (isText(contentType, bytes)) o.put("body", String(bytes, Charsets.UTF_8))
        else o.put("bodyB64", Base64.getEncoder().encodeToString(bytes))
    }

    /**
     * The answer's X-HLR-* headers, the only ones passed back: X-HLR-RSig and X-HLR-Next under those names (docs/MGMT.md
     * §5), any other X-HLR-* header in lower case. A repeated header keeps its last value; values that aren't
     * printable ASCII (or are longer than 1024) are left out, and at most 16 headers.
     */
    fun replyHeaders(headers: List<Pair<String, String>>): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for ((k, v) in headers) {
            val lower = k.trim().lowercase()
            if (!lower.startsWith("x-hlr-")) continue
            val value = v.trim()
            if (value.length > MAX_REPLY_HEADER_VALUE || value.any { it < ' ' || it > '~' }) continue
            val name = when (lower) {
                "x-hlr-rsig" -> "X-HLR-RSig"
                "x-hlr-next" -> "X-HLR-Next"
                else -> lower
            }
            if (name !in out && out.size >= MAX_REPLY_HEADERS) continue
            out.remove(name)
            out[name] = value
        }
        return out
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

    /** `details` of a tunnel refusal (PROTOCOL.md "Tunnels"): `{ "tunnel": "<code>" }`. */
    fun tunnelDetails(code: String): JSONObject = JSONObject().put("tunnel", code)

    private fun invalid(msg: String) = OpError(Codes.INVALID, msg)
}
