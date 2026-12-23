package com.oshri.multihotspot

import com.oshri.multihotspot.mgmt.NodeHttp
import com.oshri.multihotspot.mgmt.OpError
import com.oshri.multihotspot.model.Ipv4
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Base64

/** node.http: only /api/ paths, only to the phone's own boards and their HaLow networks, within limits. */
class MgmtNodeHttpTest {

    private fun cidr(s: String) = Ipv4.parseCidr(s)!!

    /**
     * u1: an RC32 that is the router of 192.168.150.0/24 (the phone .23), with a HaLow LAN behind it the engine routes
     * (10.42.0.0/16); u2: a link that is down.
     */
    private val boards = listOf(
        NodeHttp.Board(
            linkId = "u1", serial = "2884859DDD60", up = true, peer = "192.168.150.1", phoneIp = "192.168.150.23",
            subnet = cidr("192.168.150.0/24"), routed = listOf(cidr("192.168.150.0/24"), cidr("10.42.0.0/16")),
        ),
        NodeHttp.Board(
            linkId = "u2", serial = "2884859DDDC4", up = false, peer = null, phoneIp = null,
            subnet = cidr("10.48.2.0/24"), routed = listOf(cidr("172.20.0.0/16")),
        ),
    )

    private fun code(block: () -> Unit): String = try {
        block()
        fail("expected an error")
        ""
    } catch (e: OpError) {
        e.code
    }

    @Test fun paths() {
        assertTrue(NodeHttp.pathOk("/api/status"))
        assertTrue(NodeHttp.pathOk("/api/fwup/install"))
        assertTrue(NodeHttp.pathOk("/api/"))
        assertTrue(NodeHttp.pathOk("/api/x/"))
        assertFalse(NodeHttp.pathOk("/api"))
        assertFalse(NodeHttp.pathOk("/status"))
        assertFalse(NodeHttp.pathOk("api/status"))
        assertFalse(NodeHttp.pathOk("/api/../index.html"))
        assertFalse(NodeHttp.pathOk("/api/./status"))
        assertFalse(NodeHttp.pathOk("/api/x/.."))
        assertFalse(NodeHttp.pathOk("/api//status"))
        assertFalse(NodeHttp.pathOk("/api/status?watch=1"))
        assertFalse(NodeHttp.pathOk("/api/status#x"))
        assertFalse(NodeHttp.pathOk("/api/%2e%2e/x"))
        assertFalse(NodeHttp.pathOk("/api/a b"))
        assertFalse(NodeHttp.pathOk("/api/x\\y"))
        assertFalse(NodeHttp.pathOk("/api/@evil"))
        assertFalse(NodeHttp.pathOk("/api/" + "a".repeat(300)))
    }

    @Test fun parsesArgsWithinLimits() {
        val r = NodeHttp.parse(JSONObject(
            """{"target":{"serial":"28:84:85:9d:dd:60"},"method":"post","path":"/api/config","query":{"watch":"1","n":2},
               "body":"{}","contentType":"application/json","auth":{"user":"admin","pass":"pw"},"timeoutMs":120000}""",
        ), reqTimeoutMs = 90_000)
        assertEquals(NodeHttp.Target.Serial("2884859DDD60"), r.target)
        assertEquals("POST", r.method)
        assertEquals(listOf("watch" to "1", "n" to "2"), r.query.sortedBy { it.first }.reversed())
        assertEquals("admin" to "pw", r.auth)
        // At most 60 s, and within the request's own timeout.
        assertEquals(60_000L, r.timeoutMs)
        assertEquals(9_000L, NodeHttp.parse(JSONObject("""{"target":{"ip":"10.42.1.2"},"path":"/api/status"}"""), 10_000).timeoutMs)
        val ip = NodeHttp.parse(JSONObject("""{"target":{"ip":"10.42.1.2","port":8080},"path":"/api/status"}"""), 15_000)
        assertEquals(NodeHttp.Target.Ip("10.42.1.2", 8080), ip.target)
        assertEquals("GET", ip.method)
        assertNull(ip.body)
        assertEquals(NodeHttp.DEFAULT_TIMEOUT_MS, ip.timeoutMs)
    }

    @Test fun refusesBadArgs() {
        fun bad(json: String) = assertEquals(json, "invalid", code { NodeHttp.parse(JSONObject(json), 15_000) })
        bad("""{"path":"/api/status"}""")
        bad("""{"target":{},"path":"/api/status"}""")
        bad("""{"target":{"serial":"nope"},"path":"/api/status"}""")
        bad("""{"target":{"ip":"board.local"},"path":"/api/status"}""")
        bad("""{"target":{"ip":"010.42.1.2"},"path":"/api/status"}""")
        bad("""{"target":{"ip":"10.42.1.2","port":70000},"path":"/api/status"}""")
        bad("""{"target":{"ip":"10.42.1.2"},"path":"/index.html"}""")
        bad("""{"target":{"ip":"10.42.1.2"},"method":"DELETE","path":"/api/status"}""")
        bad("""{"target":{"ip":"10.42.1.2"},"path":"/api/status","query":{"a":{"b":1}}}""")
        bad("""{"target":{"ip":"10.42.1.2"},"path":"/api/status","contentType":"text/plain\r\nX-Evil: 1"}""")
        bad("""{"target":{"ip":"10.42.1.2"},"path":"/api/status","auth":{"user":"a:b","pass":"x"}}""")
        bad("""{"target":{"ip":"10.42.1.2"},"path":"/api/status","timeoutMs":0}""")
        val big = JSONObject().put("target", JSONObject().put("ip", "10.42.1.2")).put("method", "POST").put("path", "/api/config")
            .put("body", "x".repeat(NodeHttp.MAX_BODY + 1))
        assertEquals("invalid", code { NodeHttp.parse(big, 15_000) })
    }

    @Test fun serialTargetIsTheBoardOnItsLink() {
        assertEquals(NodeHttp.Resolved("192.168.150.1", 80, "2884859DDD60"), NodeHttp.resolve(NodeHttp.Target.Serial("2884859DDD60"), boards))
        // Its link is down / no such link on this phone.
        assertEquals("unavailable", code { NodeHttp.resolve(NodeHttp.Target.Serial("2884859DDDC4"), boards) })
        assertEquals("unavailable", code { NodeHttp.resolve(NodeHttp.Target.Serial("AABBCCDDEEFF"), boards) })
    }

    @Test fun ipTargetsOnlyInsideTheLinksNetworks() {
        fun ip(a: String, port: Int = 80) = NodeHttp.resolve(NodeHttp.Target.Ip(a, port), boards)
        // The board itself, by address: its saved login.
        assertEquals(NodeHttp.Resolved("192.168.150.1", 80, "2884859DDD60"), ip("192.168.150.1"))
        // The link's own subnet, a network the engine routes behind it: no login known.
        assertEquals(NodeHttp.Resolved("192.168.150.77", 8080, null), ip("192.168.150.77", 8080))
        assertEquals(NodeHttp.Resolved("10.42.9.9", 80, null), ip("10.42.9.9"))
        // The phone itself, other networks, a link that is down, public and loopback addresses: never.
        assertEquals("forbidden", code { ip("192.168.150.23") })
        assertEquals("forbidden", code { ip("192.168.44.1") })
        assertEquals("forbidden", code { ip("10.48.2.2") })
        assertEquals("forbidden", code { ip("172.20.0.5") })
        assertEquals("forbidden", code { ip("8.8.8.8") })
        assertEquals("forbidden", code { ip("127.0.0.1") })
        assertEquals("forbidden", code { ip("100.100.100.100") })
    }

    @Test fun onlyWhatTheEngineRoutesNotWhatIsListed() {
        // The link's settings list 10.43.0.0/16 too, but the engine left it unrouted (it clashes with the phone's
        // Wi-Fi), and a unit in the board's /api/clients reports 192.168.200.7: neither is a target.
        val b = boards[0].copy(routed = listOf(cidr("192.168.150.0/24")))
        assertEquals("forbidden", code { NodeHttp.resolve(NodeHttp.Target.Ip("10.42.9.9", 80), listOf(b)) })
        assertEquals("forbidden", code { NodeHttp.resolve(NodeHttp.Target.Ip("192.168.200.7", 80), listOf(b)) })
        // The link's own subnet stays reachable even before its route is reported.
        assertEquals(NodeHttp.Resolved("192.168.150.9", 80, null), NodeHttp.resolve(NodeHttp.Target.Ip("192.168.150.9", 80), listOf(b.copy(routed = emptyList()))))
        // Once routed: allowed, without a login.
        assertEquals(NodeHttp.Resolved("10.42.9.9", 80, null), NodeHttp.resolve(NodeHttp.Target.Ip("10.42.9.9", 80), boards))
    }

    @Test fun theSavedLoginOnlyOnPort80() {
        // The board's own address on another port: allowed (it is the board), but never with its saved login.
        assertEquals(NodeHttp.Resolved("192.168.150.1", 8080, null), NodeHttp.resolve(NodeHttp.Target.Ip("192.168.150.1", 8080), boards))
        assertEquals(NodeHttp.Resolved("192.168.150.1", 80, "2884859DDD60"), NodeHttp.resolve(NodeHttp.Target.Ip("192.168.150.1", 80), boards))
        // A serial target is always the board's web port.
        assertEquals(80, NodeHttp.resolve(NodeHttp.Target.Serial("2884859DDD60"), boards).port)
    }

    @Test fun aSavedLoginOnlyForTheBoardsOnUsb() {
        // Only a serial target, or the address the engine reports for the board on a USB link, gets a board's login:
        // nothing a HaLow unit reports (its address, its MAC) chooses one, even a MAC equal to a board's serial.
        val logins = boards.flatMap { b ->
            listOf("192.168.150.1", "192.168.150.77", "10.42.9.9").mapNotNull { a ->
                runCatching { NodeHttp.resolve(NodeHttp.Target.Ip(a, 80), listOf(b)) }.getOrNull()?.let { a to it.loginSerial }
            }
        }.filter { it.second != null }
        assertEquals(listOf("192.168.150.1" to "2884859DDD60"), logins)
        assertEquals("2884859DDD60", NodeHttp.resolve(NodeHttp.Target.Serial("2884859DDD60"), boards).loginSerial)
    }

    private val signedAuth = "v1 kid=ba7d4e6aec199216 nonce=00112233445566778899aabb sig=" + "ab".repeat(32)

    @Test fun passesOnlyXHlrAuth() {
        val r = NodeHttp.parse(JSONObject().put("target", JSONObject().put("serial", "2884859DDD60")).put("path", "/api/config")
            .put("headers", JSONObject().put("x-hlr-auth", signedAuth)), 15_000)
        // Any case in, the canonical name out.
        assertEquals(mapOf("X-HLR-Auth" to signedAuth), r.headers)
        assertTrue(r.signed)
        assertFalse(NodeHttp.parse(JSONObject("""{"target":{"serial":"2884859DDD60"},"path":"/api/status"}"""), 15_000).signed)
        fun bad(headers: Any) = code {
            NodeHttp.parse(JSONObject().put("target", JSONObject().put("ip", "10.42.1.2")).put("path", "/api/status").put("headers", headers), 15_000)
        }
        // Nothing else passes: not Authorization, not Host, not another X-HLR-* header.
        assertEquals("invalid", bad(JSONObject().put("Authorization", "Basic YTpi")))
        assertEquals("invalid", bad(JSONObject().put("Host", "evil")))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Next", "00")))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", signedAuth).put("Cookie", "a=b")))
        // Values: printable ASCII text, no line breaks (no header injection), not empty, not huge.
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", "$signedAuth\r\nX-Evil: 1")))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", "")))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", 5)))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", "x".repeat(513))))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", "v1 kid=é")))
        assertEquals("invalid", bad(JSONObject().put("X-HLR-Auth", "a").put("x-hlr-auth", "b")))
        assertEquals("invalid", bad("X-HLR-Auth: x"))
        // A signed request with Basic auth too: refused (a signed request never carries Basic).
        assertEquals("invalid", code {
            NodeHttp.parse(JSONObject().put("target", JSONObject().put("ip", "10.42.1.2")).put("path", "/api/status")
                .put("headers", JSONObject().put("X-HLR-Auth", signedAuth)).put("auth", JSONObject().put("user", "admin").put("pass", "x")), 15_000)
        })
    }

    @Test fun signedRequestsNeverCarryBasicAuth() {
        val h = NodeHttp.headers("admin" to "secret", mapOf("X-HLR-Auth" to signedAuth))
        assertEquals(signedAuth, h["X-HLR-Auth"])
        assertNull(h["Authorization"])
        assertEquals("SegAP", h["X-Requested-With"])
        // The answer as the unit sent it: its signature covers the exact bytes.
        assertEquals("identity", h["Accept-Encoding"])
        assertEquals("Basic " + Base64.getEncoder().encodeToString("admin:secret".toByteArray()), NodeHttp.headers("admin" to "secret")["Authorization"])
    }

    @Test fun destructivePathsNeedTheDangerousFlag() {
        fun req(path: String, dangerous: Any? = null) = JSONObject().put("target", JSONObject().put("serial", "2884859DDD60"))
            .put("method", "POST").put("path", path).apply { if (dangerous != null) put("dangerous", dangerous) }
        for (p in listOf("/api/factory", "/api/usb/flashmode", "/api/mgmt/unpair", "/api/factory/", "/api/Factory", "/api/USB/FlashMode/")) {
            assertEquals(p, "forbidden", code { NodeHttp.parse(req(p), 15_000) })
            assertEquals(p, "forbidden", code { NodeHttp.parse(req(p, false), 15_000) })
            assertTrue(p, NodeHttp.parse(req(p, true), 15_000).dangerous)
        }
        assertEquals("invalid", code { NodeHttp.parse(req("/api/factory", "yes"), 15_000) })
        // Odd spellings never get through: an empty segment isn't a path at all.
        assertEquals("invalid", code { NodeHttp.parse(req("/api/mgmt//unpair"), 15_000) })
        assertEquals("invalid", code { NodeHttp.parse(req("/api/mgmt/unpair//"), 15_000) })
        // Everything else needs no flag (pairing, a restart, a config change).
        for (p in listOf("/api/mgmt/pair", "/api/reboot", "/api/config", "/api/mgmt", "/api/factoryx", "/api/usb")) {
            assertFalse(p, NodeHttp.parse(req(p), 15_000).dangerous)
        }
    }

    @Test fun queryGoesInKeyOrder() {
        // A signed request's arguments are signed in the order sent: always by key.
        val r = NodeHttp.parse(JSONObject("""{"target":{"ip":"10.42.1.2"},"path":"/api/fwup/install","query":{"version":"1.9.0","force":"1","confirm_s":"120"}}"""), 15_000)
        assertEquals(listOf("confirm_s" to "120", "force" to "1", "version" to "1.9.0"), r.query)
        assertEquals(listOf("B" to "", "a" to "", "aa" to "", "é" to ""), NodeHttp.sortedQuery(listOf("é" to "", "aa" to "", "a" to "", "B" to "")))
        // Spaces as %20 (the unit reads + as a space too, but senders use %20).
        assertEquals("http://10.42.1.2/api/x?a=b%20c&d=e%2Bf", NodeHttp.url(NodeHttp.Resolved("10.42.1.2", 80, null), "/api/x", listOf("a" to "b c", "d" to "e+f")))
    }

    @Test fun answerHeadersOnlyXHlr() {
        val h = NodeHttp.replyHeaders(listOf(
            "Content-Type" to "application/json", "x-hlr-rsig" to "aa", "X-HLR-Next" to "00112233445566778899aabb",
            "Set-Cookie" to "a=b", "X-Hlr-Future" to "1", "X-HLR-Bad" to "a\u0001b", "X-HLR-RSig" to " bb ",
        ))
        // Known names as docs/MGMT.md spells them, others in lower case, the last of a repeated one.
        assertEquals(mapOf("X-HLR-RSig" to "bb", "X-HLR-Next" to "00112233445566778899aabb", "x-hlr-future" to "1"), h)
        val res = NodeHttp.result(401, "application/json", "{}".toByteArray(), listOf("X-HLR-Next" to "ff", "Server" to "x"))
        assertEquals("ff", res.getJSONObject("headers").getString("X-HLR-Next"))
        assertEquals(1, res.getJSONObject("headers").length())
        // No X-HLR-* headers: an empty object.
        assertEquals(0, NodeHttp.result(200, null, "x".toByteArray()).getJSONObject("headers").length())
        assertEquals(16, NodeHttp.replyHeaders((1..30).map { "X-HLR-H$it" to "v" }).size)
    }

    @Test fun urlsAndHeaders() {
        val r = NodeHttp.Resolved("192.168.150.1", 80, "2884859DDD60")
        assertEquals("http://192.168.150.1/api/clients?watch=1", NodeHttp.url(r, "/api/clients", listOf("watch" to "1")))
        assertEquals("http://10.42.1.2:8080/api/x?q=a%20b%26c%3Dd", NodeHttp.url(NodeHttp.Resolved("10.42.1.2", 8080, null), "/api/x", listOf("q" to "a b&c=d")))
        val h = NodeHttp.headers("admin" to "p:w")
        assertEquals("SegAP", h["X-Requested-With"])
        assertEquals("Basic " + Base64.getEncoder().encodeToString("admin:p:w".toByteArray()), h["Authorization"])
        assertNull(NodeHttp.headers(null)["Authorization"])
    }

    @Test fun answersAsTextOrBase64() {
        val json = NodeHttp.result(200, "application/json", """{"ok":true}""".toByteArray())
        assertEquals(200, json.getInt("status"))
        assertEquals("""{"ok":true}""", json.getString("body"))
        assertFalse(json.has("bodyB64"))
        val err = NodeHttp.result(401, "text/plain; charset=utf-8", "Unauthorized".toByteArray())
        assertEquals(401, err.getInt("status"))
        assertEquals("Unauthorized", err.getString("body"))
        val bin = byteArrayOf(0x1f, 0x8b.toByte(), 0, 1, 2)
        val b = NodeHttp.result(200, "application/octet-stream", bin)
        assertEquals(Base64.getEncoder().encodeToString(bin), b.getString("bodyB64"))
        assertFalse(b.has("body"))
        // A text type that isn't valid UTF-8 goes as base64 too.
        assertTrue(NodeHttp.result(200, "text/html", byteArrayOf(0xff.toByte(), 0xfe.toByte())).has("bodyB64"))
        // No type: text when it reads as text.
        assertTrue(NodeHttp.result(200, null, "hello".toByteArray()).has("body"))
    }
}
