package com.oshri.multihotspot.rc32

import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.model.Ipv4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64

/** Why a call to an RC32's API failed; [friendly] is the text the app shows. */
sealed class Rc32Error(message: String) : Exception(message) {
    /** Neither the saved password nor the one sent last works. */
    data object Unauthorized : Rc32Error("Wrong RC32 password")

    /** The board refuses admin from where SegAP is (e.g. "Admin access from the WAN is disabled"). */
    class Forbidden(val msg: String) : Rc32Error(msg)

    /** No connection, or no answer in time. */
    data object Unreachable : Rc32Error("unreachable")

    /** An error answer, with the board's own message ("error" of its JSON) when it gave one. */
    class Http(val code: Int, val msg: String) : Rc32Error("HTTP $code: $msg")

    /** An answer that isn't the JSON expected. */
    data object BadResponse : Rc32Error("bad response")

    val friendly: String
        get() = when (this) {
            Unauthorized -> "Wrong RC32 password"
            is Forbidden -> "The RC32 refuses SegAP: ${msg.ifBlank { "access denied" }}"
            Unreachable -> "Can't reach the RC32"
            is Http -> msg.ifBlank { "The RC32 answered with an error (HTTP $code)" }
            BadResponse -> "The RC32 sent an answer SegAP doesn't understand"
        }
}

/**
 * Client for one RC32's HTTP API (HaLowRouter firmware): Basic auth with the login in [Rc32Store], every request
 * marked X-Requested-With (the firmware's CSRF check for POSTs; harmless on GETs).
 *
 * The host is never free text: an instance only exists for the engine-reported address of the board at the other end
 * of a USB link that is up ([forLink]), and URLs are built from that IPv4 literal alone. The login therefore only ever
 * goes to the RC32 on the phone's own USB port, never to a name a HaLow or Wi-Fi client could have chosen.
 */
class Rc32Api internal constructor(
    val host: String,
    private val serial: String,
    private val store: Rc32Store,
    private val transport: Transport = HttpTransport,
) {
    /** One HTTP exchange (blocking; IOException when the board can't be reached). Replaced in tests. */
    fun interface Transport {
        fun send(method: String, url: String, headers: Map<String, String>, body: String?): Response
    }

    data class Response(val code: Int, val body: String)

    /** An answer as SegAP reads it, and as the board sent it ([text]: the management server parses it itself). */
    data class Raw<T>(val value: T, val text: String)

    suspend fun status(): Rc32Status = statusRaw().value

    suspend fun statusRaw(): Raw<Rc32Status> {
        val text = get("/api/status")
        return Raw(Rc32Status.parse(json(text)) ?: throw Rc32Error.BadResponse, text)
    }

    /**
     * The HaLow network's devices. [watch]: someone is looking at the links (the network map is on screen), so the
     * board and the units it shares with ping their devices and uplinks for the next 60 s (?watch=1; firmware
     * without link status ignores it). Without it the board only reports what is still fresh and starts no pings.
     */
    suspend fun clients(watch: Boolean = false): Rc32Clients = clientsRaw(watch).value

    suspend fun clientsRaw(watch: Boolean = false): Raw<Rc32Clients> {
        val text = get(if (watch) "/api/clients?watch=1" else "/api/clients")
        return Raw(Rc32Clients.parse(json(text)), text)
    }

    /** The running config (the admin password blanked by the board). */
    suspend fun config(): JSONObject = json(get("/api/config"))

    /**
     * Merges [partial] onto the board's running config; most changes restart the board about 1.5 s later. A change
     * the board took is reported to the management server ([Rc32Events]: rc32.config.changed, keys only).
     */
    suspend fun postConfig(partial: JSONObject): PostResult {
        val r = PostResult.parse(json(post("/api/config", partial.toString())))
        if (r.ok) Rc32Events.configChanged(Rc32ConfigChange(serial, Rc32Events.VIA_API, Rc32Events.keyPaths(partial), r.reboot))
        return r
    }

    suspend fun reboot(): PostResult = PostResult.parse(json(post("/api/reboot", null)))

    suspend fun fwupStatus(): Rc32Fwup = Rc32Fwup.parse(json(get("/api/fwup")))

    /** Starts a check for a newer release; poll [fwupStatus] for the outcome. */
    suspend fun fwupCheck(): Rc32Fwup = Rc32Fwup.parse(json(post("/api/fwup/check", null)))

    /** Starts installing [version] (the board downloads it and restarts). */
    suspend fun fwupInstall(version: String): Rc32Fwup {
        if (!version.matches(Regex("^[0-9]+(\\.[0-9]+){1,3}$"))) throw Rc32Error.Http(400, "'$version' is not a firmware version")
        return Rc32Fwup.parse(json(post("/api/fwup/install?version=$version", null)))
    }

    private suspend fun get(path: String) = request("GET", path, null)

    private suspend fun post(path: String, body: String?) = request("POST", path, body ?: "")

    /**
     * Sends with the saved password; when the board refuses it (401), with the one SegAP sent last ([Rc32Store.Login]
     * pendingPass): a password change takes effect at the board's restart, which SegAP may have missed. Whichever
     * works is kept.
     */
    private suspend fun request(method: String, path: String, body: String?): String = withContext(Dispatchers.IO) {
        val login = store.get(serial)
        val url = "http://$host$path"
        for (pass in login.passwords) {
            val token = Base64.getEncoder().encodeToString("${login.user}:$pass".toByteArray(Charsets.UTF_8))
            val headers = buildMap {
                put("Authorization", "Basic $token")
                put("X-Requested-With", "SegAP")
                put("Cache-Control", "no-cache")
                if (body != null) put("Content-Type", "application/json")
            }
            val r = try {
                transport.send(method, url, headers, body)
            } catch (e: IOException) {
                throw Rc32Error.Unreachable
            }
            when (r.code) {
                401 -> continue
                in 200..299 -> {
                    store.confirm(serial, pass)
                    return@withContext r.body
                }
                403 -> throw Rc32Error.Forbidden(r.body.trim().take(200))
                else -> throw Rc32Error.Http(r.code, errorText(r.body))
            }
        }
        throw Rc32Error.Unauthorized
    }

    companion object {
        /**
         * The API of the RC32 on USB link [link] (the engine's view of it), or null unless the link is up and the
         * engine reports the board's address as a plain IPv4 literal.
         */
        fun forLink(link: UsbLinkStatus?, serial: String, store: Rc32Store, transport: Transport = HttpTransport): Rc32Api? {
            if (link == null || !link.up) return null
            val peer = link.peer ?: return null
            // Canonical dotted quad only: what parses must print back the same, so nothing but the address reaches the URL.
            val ip = Ipv4.parse(peer) ?: return null
            if (Ipv4.format(ip) != peer || ip == 0L) return null
            return Rc32Api(peer, serial, store, transport)
        }

        /** {"ok":false,"error":"..."} → the message; the firmware's plain-text errors as they are. */
        internal fun errorText(body: String): String =
            runCatching { JSONObject(body).optString("error", "") }.getOrNull()?.takeIf { it.isNotBlank() }
                ?: body.trim().take(200)

        private fun json(text: String): JSONObject = try {
            JSONObject(text)
        } catch (e: Exception) {
            throw Rc32Error.BadResponse
        }
    }
}

/** [Rc32Api.Transport] over HttpURLConnection: 3 s to connect, 5 s to read (the USB link is slow, the board small). */
object HttpTransport : Rc32Api.Transport by TimedHttpTransport(3_000, 5_000)

/**
 * [Rc32Api.Transport] over HttpURLConnection with the given timeouts. They are the only bound on a call: a blocking
 * connection doesn't stop when its coroutine is cancelled (withTimeout waits for it).
 */
class TimedHttpTransport(private val connectMs: Int, private val readMs: Int) : Rc32Api.Transport {
    override fun send(method: String, url: String, headers: Map<String, String>, body: String?): Rc32Api.Response {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = connectMs
            conn.readTimeout = readMs
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            conn.requestMethod = method
            headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
            if (body != null && method == "POST") {
                conn.doOutput = true
                val bytes = body.toByteArray(Charsets.UTF_8)
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { it.write(bytes) }
            }
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            return Rc32Api.Response(code, text)
        } finally {
            conn.disconnect()
        }
    }
}
