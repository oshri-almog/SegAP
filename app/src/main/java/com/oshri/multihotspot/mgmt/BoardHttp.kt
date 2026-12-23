package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.mgmt.MgmtProtocol.Codes
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import okio.source
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketAddress
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * The HTTP exchanges `node.http` relays to the boards (no Android here: unit-tested against local sockets). Never
 * through a proxy, no redirects, no retries. A call through a tunnel ([NodeHttp.Tunnel], PROTOCOL.md "Tunnels") gets
 * sockets of its own ([TunnelSockets]) and no connection pool, so nothing of it outlives the call; a firmware image goes
 * as multipart/form-data ([multipart]) with a correct Content-Length, streamed from its file.
 */
class BoardHttp(
    base: OkHttpClient? = null,
    private val tunnelConnectMs: Long = TUNNEL_CONNECT_MS,
    private val tunnelLineMs: Long = TUNNEL_LINE_MS,
) {
    private val client: OkHttpClient = (base?.newBuilder() ?: OkHttpClient.Builder())
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .build()

    /** One exchange; throws [OpError] when there is no answer (a tunnel refusal: unavailable with details.tunnel). */
    suspend fun exchange(
        method: String, url: String, headers: Map<String, String>, body: ByteArray?, contentType: String?, timeoutMs: Long,
        tunnel: NodeHttp.Tunnel? = null, image: NodeHttp.Image? = null,
    ): HttpAnswer {
        val b = client.newBuilder()
            .connectTimeout(minOf(timeoutMs, 10_000L), TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        // A tunnel's own steps (connect, the HLRT1 answer) have their 5 s each besides the request's time.
        b.callTimeout(timeoutMs + if (tunnel != null) tunnelConnectMs + tunnelLineMs else 0L, TimeUnit.MILLISECONDS)
        if (tunnel != null) {
            b.socketFactory(TunnelSockets(tunnel, tunnelConnectMs.toInt(), tunnelLineMs.toInt())).connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
        }
        val c = b.build()
        val requestBody: RequestBody? = when {
            method != "POST" -> null
            image != null -> multipart(image)
            else -> (body ?: ByteArray(0)).toRequestBody(contentType?.toMediaTypeOrNull())
        }
        val rb = Request.Builder().url(url).apply { headers.forEach { (k, v) -> header(k, v) } }.method(method, requestBody).build()
        val call = c.newCall(rb)
        return suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    val refused = e as? TunnelRefused ?: e.cause as? TunnelRefused
                    val err = when {
                        refused != null -> OpError(Codes.UNAVAILABLE, refused.text.replace(tunnel?.token ?: "\u0000", "…"), NodeHttp.tunnelDetails(refused.code))
                        e is InterruptedIOException -> OpError(Codes.TIMEOUT, "The board didn't answer within $timeoutMs ms")
                        else -> OpError(Codes.UNAVAILABLE, "Can't reach the board: " + (e.message ?: e.javaClass.simpleName).let { m -> tunnel?.let { m.replace(it.token, "…") } ?: m })
                    }
                    if (cont.isActive) cont.resumeWithException(err)
                }

                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching {
                        response.use { r ->
                            val source = r.body?.source()
                            val bytes = if (source == null) ByteArray(0) else {
                                source.request(NodeHttp.MAX_BODY + 1L)
                                if (source.buffer.size > NodeHttp.MAX_BODY) {
                                    throw OpError(Codes.FAILED, "The board's answer is larger than 256 KB")
                                }
                                source.buffer.readByteArray()
                            }
                            HttpAnswer(r.code, r.header("Content-Type"), bytes, r.headers.map { it.first to it.second })
                        }
                    }
                    if (!cont.isActive) return
                    result.fold({ cont.resume(it) }, { e ->
                        cont.resumeWithException(
                            e as? OpError ?: OpError(Codes.UNAVAILABLE, "The board's answer broke off: ${e.message ?: e.javaClass.simpleName}"),
                        )
                    })
                }
            })
        }
    }

    companion object {
        const val TUNNEL_CONNECT_MS = 5_000L
        const val TUNNEL_LINE_MS = 5_000L
        private const val MAX_LINE = 128
        private val CODE = Regex("^[a-z_]{1,16}$")
        private val random = SecureRandom()

        /** What the opener sends first. */
        fun tunnelLine(token: String, ip: String, port: Int) = "HLRT1 $token $ip $port\r\n"

        /** The via unit's answer line: null for "HLRT1 OK", else its refusal (a line that isn't HLRT1's is code "via"). */
        fun parseTunnelAnswer(line: String): TunnelRefused? {
            val l = line.trimEnd('\r', '\n')
            if (l == "HLRT1 OK") return null
            if (!l.startsWith("HLRT1 ERR ")) return TunnelRefused("via", "The tunnel unit's answer isn't HLRT1's")
            val rest = l.removePrefix("HLRT1 ERR ")
            val code = rest.substringBefore(' ')
            if (!CODE.matches(code)) return TunnelRefused("via", "The tunnel unit's answer isn't valid")
            val text = rest.substringAfter(' ', "").filter { it in ' '..'~' }.trim().take(200)
            return TunnelRefused(code, text.ifEmpty { "The tunnel unit refused the connection ($code)" })
        }

        /** One line (up to \n, at most [max] bytes) read a byte at a time: nothing past it is consumed. null: none. */
        fun readLine(input: InputStream, max: Int = MAX_LINE): String? {
            val b = StringBuilder()
            while (b.length < max) {
                val c = input.read()
                if (c < 0) return null
                b.append(c.toChar())
                if (c == '\n'.code) return b.toString()
            }
            return null
        }

        /** A multipart boundary of SegAP's own. */
        fun boundary(): String = "segap-" + ByteArray(16).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }

        /**
         * The framing of an image as multipart/form-data (as segapd and segap-lite write it): what goes before its bytes,
         * what goes after.
         */
        fun multipartFraming(boundary: String, field: String, filename: String): Pair<String, String> =
            ("--$boundary\r\nContent-Disposition: form-data; name=\"$field\"; filename=\"$filename\"\r\n" +
                "Content-Type: application/octet-stream\r\n\r\n") to "\r\n--$boundary--\r\n"

        /** [image] as a multipart/form-data body with a known length, its bytes streamed from the file. */
        fun multipart(image: NodeHttp.Image, boundary: String = boundary()): RequestBody {
            val (head, tail) = multipartFraming(boundary, image.field, image.filename)
            val h = head.toByteArray(Charsets.US_ASCII)
            val t = tail.toByteArray(Charsets.US_ASCII)
            val type = "multipart/form-data; boundary=$boundary".toMediaType()
            return object : RequestBody() {
                override fun contentType(): MediaType = type
                override fun contentLength(): Long = h.size + image.size + t.size
                override fun writeTo(sink: BufferedSink) {
                    sink.write(h)
                    image.file.inputStream().use { input ->
                        val src = input.source()
                        var left = image.size
                        while (left > 0) {
                            val n = src.read(sink.buffer, minOf(left, 64 * 1024L))
                            if (n < 0) throw IOException("the image is shorter than ${image.size} bytes")
                            left -= n
                            sink.emitCompleteSegments()
                        }
                    }
                    sink.write(t)
                }
            }
        }
    }

    /**
     * Sockets for one call through a tunnel: OkHttp "connects" to the destination, which only the via unit reaches, so
     * connect() goes to the via unit at the lease's port instead, sends the HLRT1 line and returns once it said OK. Its
     * refusals are [TunnelRefused] (never with the token in them).
     */
    class TunnelSockets(private val t: NodeHttp.Tunnel, private val connectMs: Int = TUNNEL_CONNECT_MS.toInt(), private val lineMs: Int = TUNNEL_LINE_MS.toInt()) :
        SocketFactory() {
        override fun createSocket(): Socket = TunnelSocket()
        override fun createSocket(host: String?, port: Int): Socket = unsupported()
        override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket = unsupported()
        override fun createSocket(host: InetAddress?, port: Int): Socket = unsupported()
        override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket = unsupported()
        private fun unsupported(): Socket = throw UnsupportedOperationException("a tunnel socket is connected by OkHttp")

        private inner class TunnelSocket : Socket() {
            override fun connect(endpoint: SocketAddress?, timeout: Int) {
                try {
                    super.connect(InetSocketAddress(t.peer, t.viaPort), connectMs)
                } catch (e: IOException) {
                    close()
                    throw TunnelRefused("via", "Can't reach the tunnel unit ${t.serial}: " + if (e is InterruptedIOException) "no answer within 5 s" else (e.message ?: e.javaClass.simpleName))
                }
                val line = try {
                    soTimeout = lineMs
                    getOutputStream().apply { write(tunnelLine(t.token, t.ip, t.port).toByteArray(Charsets.US_ASCII)); flush() }
                    readLine(getInputStream())
                } catch (e: IOException) {
                    null
                }
                if (line == null) {
                    close()
                    throw TunnelRefused("via", "The tunnel unit ${t.serial} didn't answer within 5 s")
                }
                parseTunnelAnswer(line)?.let {
                    close()
                    throw it
                }
                soTimeout = 0
            }
        }
    }
}

/** A via unit's refusal of a tunnel ("HLRT1 ERR <code> <text>"), or code "via": nothing reached the destination. */
class TunnelRefused(val code: String, val text: String) : IOException(text)
