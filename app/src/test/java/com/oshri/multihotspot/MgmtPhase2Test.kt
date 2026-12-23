package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.BlobStore
import com.oshri.multihotspot.mgmt.BoardHttp
import com.oshri.multihotspot.mgmt.ConfirmArms
import com.oshri.multihotspot.mgmt.NodeHttp
import com.oshri.multihotspot.mgmt.OpError
import com.oshri.multihotspot.mgmt.WsPing
import com.oshri.multihotspot.model.Ipv4
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * HaLowRouter 1.10 relaying (PROTOCOL.md): tunnels (node.tunnel), firmware images (node.blob), pre-signed confirms
 * (node.confirm), and the WebSocket's control frames. Local sockets stand in for the via unit, the unit and the server.
 * Test data is fictional (0E:5E:A1 serials, private test ranges).
 */
class MgmtPhase2Test {
    private val via = "0E5EA1000042"
    private val token = "00112233445566778899aabbccddeeff"
    private val signed = "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=" + "c".repeat(64)

    private fun viaTarget(port: Int, ip: String = "192.168.150.7") =
        JSONObject().put("via", JSONObject().put("serial", via).put("port", port).put("token", token)).put("ip", ip).put("port", 80)

    private fun args(target: JSONObject, extra: JSONObject.() -> Unit = {}) = JSONObject().put("target", target).put("method", "GET")
        .put("path", "/api/status").put("headers", JSONObject().put("X-HLR-Auth", signed)).apply(extra)

    private fun code(f: () -> Any?): String? = try {
        f()
        null
    } catch (e: OpError) {
        e.code
    }

    private val boards = listOf(
        NodeHttp.Board("u1", via, true, "127.0.0.1", "192.168.4.2", Ipv4.parseCidr("192.168.4.0/24"), listOfNotNull(Ipv4.parseCidr("192.168.150.0/24"))),
        NodeHttp.Board("u2", "0E5EA1000043", false, null, null, Ipv4.parseCidr("10.48.2.0/24"), emptyList()),
    )

    // ---------------------------------------------------------------- tunnel targets

    @Test fun tunnelTargetChecks() {
        val r = NodeHttp.parse(args(viaTarget(8080)), 15_000)
        assertEquals(NodeHttp.Target.Via(via, 8080, token, "192.168.150.7", 80), r.target)
        assertFalse(r.target.toString().contains(token))
        // port 80 may be left out
        NodeHttp.parse(args(JSONObject().put("via", JSONObject().put("serial", via).put("port", 8080).put("token", token)).put("ip", "10.1.2.3")), 15_000)
        val bad = listOf<JSONObject.() -> Unit>(
            { getJSONObject("via").put("token", token.uppercase()) },
            { getJSONObject("via").put("token", token.take(31)) },
            { getJSONObject("via").put("port", 0) },
            { getJSONObject("via").put("port", 65536) },
            { getJSONObject("via").put("port", 80.5) },
            { getJSONObject("via").put("serial", "nope") },
            { put("ip", "8.8.8.8") },
            { put("ip", "192.168.150.07") },
            { put("port", 8080) },
            { put("via", "x") },
        )
        for ((i, b) in bad.withIndex()) assertEquals("case $i", "invalid", code { NodeHttp.parse(args(viaTarget(8080).apply(b)), 15_000) })
        // signed only, never Basic
        assertEquals("invalid", code { NodeHttp.parse(args(viaTarget(8080)) { remove("headers") }, 15_000) })
        assertEquals("invalid", code { NodeHttp.parse(args(viaTarget(8080)) { put("auth", JSONObject().put("user", "admin").put("pass", "x")) }, 15_000) })
        assertEquals("forbidden", code { NodeHttp.parse(args(viaTarget(8080)) { put("method", "POST").put("path", "/api/factory") }, 15_000) })
    }

    @Test fun tunnelTargetsResolveToTheViaBoard() {
        val t = NodeHttp.Target.Via(via, 8080, token, "10.42.0.9", 80)
        val r = NodeHttp.resolve(t, boards)
        assertEquals("10.42.0.9", r.host)
        assertNull(r.loginSerial)
        assertEquals("127.0.0.1", r.tunnel?.peer)
        assertEquals(8080, r.tunnel?.viaPort)
        try {
            NodeHttp.resolve(t.copy(serial = "0E5EA1000043"), boards)
            fail()
        } catch (e: OpError) {
            assertEquals("unavailable", e.code)
            assertEquals("via", (e.details as JSONObject).getString("tunnel"))
        }
        assertEquals("invalid", code { NodeHttp.resolve(t.copy(serial = "0E5EA1000044"), boards) })
    }

    @Test fun tunnelAnswerLines() {
        assertNull(BoardHttp.parseTunnelAnswer("HLRT1 OK\r\n"))
        assertEquals("busy", BoardHttp.parseTunnelAnswer("HLRT1 ERR busy max_conns reached\r\n")?.code)
        assertEquals("max_conns reached", BoardHttp.parseTunnelAnswer("HLRT1 ERR busy max_conns reached\r\n")?.text)
        assertEquals("via", BoardHttp.parseTunnelAnswer("HTTP/1.1 400 Bad\r\n")?.code)
        assertEquals("via", BoardHttp.parseTunnelAnswer("HLRT1 ERR BAD! x")?.code)
        assertEquals("HLRT1 $token 192.168.150.7 80\r\n", BoardHttp.tunnelLine(token, "192.168.150.7", 80))
    }

    // ---------------------------------------------------------------- a via unit and a unit on local sockets

    /** What a fake server read: the HLRT1 line (tunnels), the request line, headers (lower-case names) and the body. */
    class Seen(val line: String?, val requestLine: String, val headers: Map<String, String>, val body: ByteArray)

    /**
     * A local server: [tunnel] true reads the HLRT1 line first and answers it ([refuse]: "HLRT1 ERR …"; [silent]: nothing);
     * then it reads one HTTP request and answers 200 with X-HLR-RSig.
     */
    class FakeUnit(private val tunnel: Boolean) : AutoCloseable {
        private val server = ServerSocket(0)
        val port get() = server.localPort
        val seen: MutableList<Seen> = Collections.synchronizedList(mutableListOf())
        @Volatile var refuse: String? = null
        @Volatile var silent = false

        init {
            thread(isDaemon = true) {
                while (!server.isClosed) {
                    val s = runCatching { server.accept() }.getOrNull() ?: break
                    thread(isDaemon = true) { runCatching { s.use { serve(it) } } }
                }
            }
        }

        private fun serve(s: Socket) {
            val input = s.getInputStream()
            val out = s.getOutputStream()
            var line: String? = null
            if (tunnel) {
                line = BoardHttp.readLine(input) ?: return
                if (silent) {
                    Thread.sleep(2_000)
                    return
                }
                refuse?.let {
                    out.write("HLRT1 ERR $it\r\n".toByteArray())
                    out.flush()
                    return
                }
                out.write("HLRT1 OK\r\n".toByteArray())
                out.flush()
            }
            val requestLine = readHttpLine(input)
            val headers = LinkedHashMap<String, String>()
            while (true) {
                val h = readHttpLine(input)
                if (h.isEmpty()) break
                headers[h.substringBefore(':').trim().lowercase()] = h.substringAfter(':').trim()
            }
            val n = headers["content-length"]?.toInt() ?: 0
            val body = ByteArray(n)
            var got = 0
            while (got < n) {
                val r = input.read(body, got, n - got)
                if (r < 0) break
                got += r
            }
            seen += Seen(line, requestLine, headers, body)
            val answer = """{"ok":true}"""
            out.write(
                ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: ${"e".repeat(64)}\r\nX-HLR-Next: 112233445566778899aabbcc\r\n" +
                    "Content-Length: ${answer.length}\r\nConnection: close\r\n\r\n$answer").toByteArray(),
            )
            out.flush()
        }

        private fun readHttpLine(input: InputStream): String {
            val b = ByteArrayOutputStream()
            while (true) {
                val c = input.read()
                if (c < 0 || c == '\n'.code) break
                if (c != '\r'.code) b.write(c)
            }
            return b.toString(Charsets.US_ASCII.name())
        }

        override fun close() = server.close()
    }

    private fun tunnel(port: Int, ip: String = "192.168.150.7") = NodeHttp.Tunnel(via, "127.0.0.1", port, token, ip, 80)

    @Test fun aCallThroughATunnel() = FakeUnit(tunnel = true).use { v ->
        val http = BoardHttp()
        val t = tunnel(v.port)
        val r = NodeHttp.parse(args(viaTarget(v.port)) {
            put("method", "POST").put("path", "/api/config/confirm").put("query", JSONObject().put("rev", "1a2b3c4d5e6f7081").put("a", "x y"))
        }, 15_000)
        val a = runBlocking {
            http.exchange(
                "POST", NodeHttp.url(NodeHttp.Resolved("192.168.150.7", 80, null, t), r.path, r.query), NodeHttp.headers(null, r.headers),
                ByteArray(0), "application/json", 5_000, t,
            )
        }
        assertEquals(200, a.status)
        assertEquals("e".repeat(64), NodeHttp.replyHeaders(a.headers)["X-HLR-RSig"])
        val s = v.seen.single()
        assertEquals("HLRT1 $token 192.168.150.7 80\r\n", s.line)
        assertEquals("POST /api/config/confirm?a=x%20y&rev=1a2b3c4d5e6f7081 HTTP/1.1", s.requestLine)
        assertEquals("192.168.150.7", s.headers["host"])
        assertEquals(signed, s.headers["x-hlr-auth"])
        assertNull(s.headers["authorization"])
        assertEquals("identity", s.headers["accept-encoding"])
        assertEquals("application/json", s.headers["content-type"])
        assertEquals("0", s.headers["content-length"])
    }

    @Test fun tunnelRefusalsAreUnavailableWithTheirCode() = FakeUnit(tunnel = true).use { v ->
        val http = BoardHttp(tunnelLineMs = 300)
        fun call(t: NodeHttp.Tunnel): OpError = try {
            runBlocking { http.exchange("GET", "http://${t.ip}/api/status", NodeHttp.headers(null, mapOf("X-HLR-Auth" to signed)), null, null, 5_000, t) }
            throw AssertionError("answered")
        } catch (e: OpError) {
            e
        }
        for (c in listOf("token", "dest", "busy", "memory", "connect")) {
            v.refuse = "$c the via unit says no ($token)"
            val e = call(tunnel(v.port))
            assertEquals("unavailable", e.code)
            assertEquals(c, (e.details as JSONObject).getString("tunnel"))
            assertTrue(e.message!!.contains("the via unit says no"))
            assertFalse(e.message!!.contains(token))
        }
        v.refuse = null
        v.silent = true
        assertEquals("via", (call(tunnel(v.port)).details as JSONObject).getString("tunnel"))
        val closed = ServerSocket(0).let { val p = it.localPort; it.close(); p }
        val e = call(tunnel(closed))
        assertEquals("via", (e.details as JSONObject).getString("tunnel"))
        assertFalse(e.message!!.contains(token))
    }

    // ---------------------------------------------------------------- firmware images

    private fun sha(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    private fun put(id: String, img: ByteArray, offset: Int, data: ByteArray, extra: JSONObject.() -> Unit = {}) = JSONObject().put("blobId", id)
        .put("size", img.size).put("sha256", sha(img)).put("offset", offset).put("data", Base64.getEncoder().encodeToString(data)).apply(extra)

    private fun tempDir(): File = File.createTempFile("segap-blobs", "").also { it.delete(); it.mkdirs(); it.deleteOnExit() }

    @Test fun blobPiecesInOrderAndChecked() {
        var clock = 0L
        val store = BlobStore({ tempDir() }, { clock })
        val img = "HaLowRouter image ".repeat(1000).toByteArray()
        val bad = listOf<JSONObject.() -> Unit>(
            { put("blobId", "") }, { put("blobId", "a/b") }, { put("blobId", "x".repeat(65)) },
            { put("size", 0) }, { put("size", BlobStore.MAX_SIZE + 1) }, { put("size", 1.5) },
            { put("sha256", sha(img).uppercase()) }, { put("sha256", "abc") }, { put("offset", -1) },
            { put("data", "not base64!") }, { put("data", "") }, { put("data", Base64.getEncoder().encodeToString(ByteArray(BlobStore.MAX_PIECE + 1))) },
        )
        for ((i, b) in bad.withIndex()) assertEquals("case $i", "invalid", code { BlobStore.parse(put("fw1", img, 0, img.copyOf(100), b)) })
        fun go(o: JSONObject) = store.put(BlobStore.parse(o))
        try {
            go(put("fw1", img, 100, img.copyOfRange(100, 200)))
            fail()
        } catch (e: OpError) {
            assertEquals(0L, (e.details as JSONObject).getLong("received"))
        }
        assertEquals(5000L, go(put("fw1", img, 0, img.copyOf(5000))).getLong("received"))
        try {
            go(put("fw1", img, 4000, img.copyOfRange(4000, 6000)))
            fail()
        } catch (e: OpError) {
            assertEquals("invalid", e.code)
            assertEquals(5000L, (e.details as JSONObject).getLong("received"))
        }
        assertEquals("invalid", code { go(put("fw1", img, 5000, img.copyOfRange(5000, img.size)) { put("size", img.size + 1) }) })
        assertEquals("invalid", code { go(put("fw1", img, 5000, img.copyOfRange(5000, img.size) + byteArrayOf(1))) })
        val done = go(put("fw1", img, 5000, img.copyOfRange(5000, img.size)))
        assertTrue(done.getBoolean("complete"))
        assertEquals(img.size.toLong(), done.getLong("received"))
        // a wrong hash: invalid at the last piece, and it is dropped
        val wrong = img.copyOf().also { it[10] = 'X'.code.toByte() }
        assertEquals("invalid", code { store.put(BlobStore.Put("fw2", img.size.toLong(), sha(img), 0, wrong)) })
        assertEquals(1, store.count)
        // at most 2
        go(put("fw2", img, 0, img.copyOf(10)))
        assertEquals("busy", code { go(put("fw3", img, 0, img.copyOf(10))) })
        assertTrue(store.drop("fw2"))
        assertFalse(store.drop("fw2"))
        // in use it stays; 15 minutes after its last use it goes
        val use = store.open("fw1")
        assertEquals(img.size.toLong(), use.size)
        assertArrayEquals(img, use.file.readBytes())
        clock += BlobStore.IDLE_MS
        store.sweep()
        assertEquals(1, store.count)
        use.release()
        clock += BlobStore.IDLE_MS
        store.sweep()
        assertEquals(0, store.count)
    }

    @Test fun anImageGoesAsMultipartWithItsLength() = FakeUnit(tunnel = false).use { unit ->
        val img = ByteArray(300_000) { (it * 7).toByte() }
        val f = File.createTempFile("segap-img", ".bin").apply { writeBytes(img); deleteOnExit() }
        val boundary = "segap-0123456789abcdef0123456789abcdef"
        val body = BoardHttp.multipart(NodeHttp.Image(f, img.size.toLong(), "firmware", "rc32-1.10.0.bin"), boundary)
        val (head, tail) = BoardHttp.multipartFraming(boundary, "firmware", "rc32-1.10.0.bin")
        assertEquals((head.length + img.size + tail.length).toLong(), body.contentLength())
        val a = runBlocking {
            BoardHttp().exchange(
                "POST", "http://127.0.0.1:${unit.port}/api/ota?confirm_s=300&sha256=${sha(img)}&size=300000",
                NodeHttp.headers(null, mapOf("X-HLR-Auth" to signed)), null, null, 30_000,
                image = NodeHttp.Image(f, img.size.toLong(), "firmware", "rc32-1.10.0.bin"),
            )
        }
        assertEquals(200, a.status)
        val s = unit.seen.single()
        assertTrue(s.headers["content-type"]!!.startsWith("multipart/form-data; boundary=segap-"))
        val b = s.headers["content-type"]!!.substringAfter("boundary=")
        val (h2, t2) = BoardHttp.multipartFraming(b, "firmware", "rc32-1.10.0.bin")
        assertArrayEquals(h2.toByteArray() + img + t2.toByteArray(), s.body)
        assertEquals(s.body.size.toString(), s.headers["content-length"])
        assertNull(s.headers["transfer-encoding"])
        assertEquals(signed, s.headers["x-hlr-auth"])
        assertTrue(h2.contains("Content-Disposition: form-data; name=\"firmware\"; filename=\"rc32-1.10.0.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"))
    }

    @Test fun bodyBlobChecks() {
        fun a(extra: JSONObject.() -> Unit) = JSONObject().put("target", JSONObject().put("ip", "192.168.150.7")).put("method", "POST").put("path", "/api/ota")
            .put("bodyBlob", JSONObject().put("blobId", "rc32-1.10.0").put("field", "firmware").put("filename", "rc32-1.10.0.bin"))
            .put("headers", JSONObject().put("X-HLR-Auth", signed)).put("timeoutMs", 600_000).apply(extra)
        val r = NodeHttp.parse(a {}, 400_000)
        assertEquals(NodeHttp.BlobRef("rc32-1.10.0", "firmware", "rc32-1.10.0.bin"), r.blob)
        assertEquals(300_000L, r.timeoutMs)
        for ((i, b) in listOf<JSONObject.() -> Unit>(
            { put("path", "/api/config") }, { put("method", "GET") }, { put("body", "{}") }, { remove("headers") },
            { getJSONObject("bodyBlob").put("field", "firm ware") }, { getJSONObject("bodyBlob").put("filename", "x\".bin") },
            { getJSONObject("bodyBlob").put("blobId", "../x") }, { put("bodyBlob", "x") },
        ).withIndex()) assertEquals("case $i", "invalid", code { NodeHttp.parse(a(b), 400_000) })
    }

    // ---------------------------------------------------------------- arms

    private fun request(ip: String) = NodeHttp.parse(
        JSONObject().put("target", JSONObject().put("ip", ip)).put("method", "POST").put("path", "/api/config/confirm")
            .put("query", JSONObject().put("rev", "1a2b3c4d5e6f7081")).put("headers", JSONObject().put("X-HLR-Auth", signed)),
        62_000,
    )

    @Test fun armsAreDueAfterDownMsOfSilenceAndExpireAfterValidMs() {
        var clock = 1_000L
        val arms = ConfirmArms { clock }
        arms.arm(ConfirmArms.Arm("a", 15_000, 60_000, listOf(request("192.168.150.100"))))
        // never a frame (not connected yet): nothing is due
        clock += 20_000
        assertTrue(arms.due().isEmpty())
        arms.frame()
        assertEquals(5_000L, arms.pingEveryMs())
        clock += 14_999
        assertTrue(arms.due().isEmpty())
        clock += 1
        // a caller may only lengthen the silence (no ping of its own)
        assertTrue(arms.due { maxOf(it.downMs, 35_000) }.isEmpty())
        val due = arms.due()
        assertEquals(listOf("a"), due.map { it.id })
        // delivering: no second delivery meanwhile; cancel says how many went
        assertTrue(arms.due().isEmpty())
        arms.delivered(due[0], 1)
        arms.finished()
        assertEquals(false, arms.cancel("a").getBoolean("cancelled"))
        assertEquals(1, arms.cancel("a").getInt("delivered"))
        assertTrue(arms.cancel("nope").isNull("delivered"))
        // past validMs: dropped without anything sent
        arms.arm(ConfirmArms.Arm("b", 15_000, 10_000, listOf(request("192.168.150.100"))))
        clock += 10_000
        arms.frame()
        assertTrue(arms.due().isEmpty())
        assertEquals(0, arms.heldCount)
        // at most 8; the same id replaces; cancel before delivery
        for (i in 1..8) arms.arm(ConfirmArms.Arm("c$i", 15_000, 60_000, listOf(request("192.168.150.100"))))
        assertEquals("busy", code { arms.arm(ConfirmArms.Arm("c9", 15_000, 60_000, listOf(request("192.168.150.100")))) })
        arms.arm(ConfirmArms.Arm("c1", 15_000, 60_000, listOf(request("192.168.150.100"))))
        assertTrue(arms.cancel("c1").getBoolean("cancelled"))
        assertEquals(7, arms.heldCount)
        assertEquals(7, arms.dropAll())
        // events: the newest per arm, at most 8
        for (i in 1..10) arms.queueEvent("e${i % 9}", JSONObject().put("n", i))
        assertEquals(8, arms.pendingEvents().size)
        assertEquals(10, arms.pendingEvents().first { it.first == "e1" }.second.getInt("n"))
    }

    // ---------------------------------------------------------------- the WebSocket's control frames

    /** A WebSocket server on a local socket: the handshake, then it records the opcodes the client sends. */
    private class FakeWsServer : AutoCloseable {
        private val server = ServerSocket(0)
        val port get() = server.localPort
        val opcodes: MutableList<Int> = Collections.synchronizedList(mutableListOf())
        @Volatile var socket: Socket? = null
        /** Answers each ping with a pong (false: the test sends them). */
        @Volatile var answerPings = true

        init {
            thread(isDaemon = true) {
                val s = runCatching { server.accept() }.getOrNull() ?: return@thread
                socket = s
                val input = s.getInputStream()
                var key = ""
                val line = StringBuilder()
                while (true) {
                    val c = input.read()
                    if (c < 0) return@thread
                    if (c == '\n'.code) {
                        val l = line.toString().trim()
                        if (l.isEmpty()) break
                        if (l.lowercase().startsWith("sec-websocket-key:")) key = l.substringAfter(':').trim()
                        line.clear()
                    } else line.append(c.toChar())
                }
                val accept = Base64.getEncoder().encodeToString(
                    MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray()),
                )
                s.getOutputStream().write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n".toByteArray())
                while (true) {
                    val b0 = input.read()
                    if (b0 < 0) return@thread
                    val b1 = input.read()
                    var len = (b1 and 0x7f).toLong()
                    if (len == 126L) len = ((input.read() shl 8) or input.read()).toLong()
                    if (b1 and 0x80 != 0) repeat(4) { input.read() }
                    repeat(len.toInt()) { input.read() }
                    val op = b0 and 0x0f
                    opcodes += op
                    if (op == 0x9 && answerPings) send(0xA) // a pong for each ping
                }
            }
        }

        /** An unmasked frame with no payload ([op]: 0x9 ping, 0xA pong). */
        fun send(op: Int) {
            socket?.getOutputStream()?.apply { write(byteArrayOf((0x80 or op).toByte(), 0)); flush() }
        }

        override fun close() = server.close()
    }

    @Test fun wsPingRunsOnOkHttpsWriterAndThePongsAreCounted() = FakeWsServer().use { srv ->
        assertTrue(WsPing.canPing)
        val opened = CountDownLatch(1)
        val failed = java.util.concurrent.atomic.AtomicBoolean(false)
        // As the agent's client: no interval pings of OkHttp's own (the agent's keepalive is the one pinger).
        val ws = OkHttpClient().newWebSocket(Request.Builder().url("http://127.0.0.1:${srv.port}/agent/v1/ws").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = opened.countDown()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = failed.set(true)
        })
        try {
            assertTrue(opened.await(5, TimeUnit.SECONDS))
            assertEquals(0, WsPing.controlFramesIn(ws))
            assertTrue(WsPing.ping(ws))
            waitUntil { WsPing.controlFramesIn(ws) == 1 }
            assertTrue(srv.opcodes.contains(0x9))
            // the server's own ping counts too
            srv.send(0x9)
            waitUntil { WsPing.controlFramesIn(ws) == 2 }
            // one ping at a time: a second while the first waits for its pong would fail the socket, also before
            // OkHttp's writer has sent the first
            srv.answerPings = false
            assertTrue(WsPing.ping(ws))
            assertFalse(WsPing.ping(ws))
            assertTrue(WsPing.awaitingPong(ws))
            waitUntil { srv.opcodes.count { it == 0x9 } == 2 }
            Thread.sleep(200)
            assertFalse(WsPing.ping(ws))
            assertEquals(2, srv.opcodes.count { it == 0x9 })
            srv.send(0xA)
            waitUntil { !WsPing.awaitingPong(ws) }
            srv.answerPings = true
            assertTrue(WsPing.ping(ws))
            waitUntil { WsPing.controlFramesIn(ws) == 4 && !WsPing.awaitingPong(ws) }
            // the socket is still up: a message goes through
            assertTrue(ws.send("still here"))
            waitUntil { srv.opcodes.contains(0x1) }
            assertFalse(failed.get())
        } finally {
            ws.cancel()
        }
    }

    @Test fun keepaliveSteps() {
        // every 45 s; a pong missing for 45 s: dead
        assertEquals(WsPing.Step.Wait(45_000), WsPing.step(1_000, 1_000, false, 45_000, 45_000))
        assertEquals(WsPing.Step.Ping, WsPing.step(46_000, 1_000, false, 45_000, 45_000))
        assertEquals(WsPing.Step.Wait(44_000), WsPing.step(2_000, 1_000, true, 5_000, 45_000))
        assertEquals(WsPing.Step.Dead, WsPing.step(46_000, 1_000, true, 5_000, 45_000))
        // armed: every downMs / 3
        assertEquals(WsPing.Step.Ping, WsPing.step(6_000, 1_000, false, 5_000, 45_000))
    }

    @Test fun blobFilesAreOnePerId() {
        val ids = listOf("a:", "a_c", "a.", "a_d", "a_", "a__")
        assertEquals(ids.size, ids.map { BlobStore.fileName(it) }.toSet().size)
        val dir = tempDir()
        val store = BlobStore({ dir }, { 0L })
        val one = "first fictional image".toByteArray()
        val two = "second fictional image!".toByteArray()
        store.put(BlobStore.Put("a:", one.size.toLong(), sha(one), 0, one))
        store.put(BlobStore.Put("a_c", two.size.toLong(), sha(two), 0, two))
        assertArrayEquals(one, store.open("a:").file.readBytes())
        assertArrayEquals(two, store.open("a_c").file.readBytes())
    }

    private fun waitUntil(ok: () -> Boolean) {
        val until = System.currentTimeMillis() + 5_000
        while (!ok()) {
            if (System.currentTimeMillis() > until) fail("timed out")
            Thread.sleep(20)
        }
    }
}
