package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.rc32.Rc32Api
import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32ConfigChange
import com.oshri.multihotspot.rc32.Rc32Error
import com.oshri.multihotspot.rc32.Rc32Events
import com.oshri.multihotspot.rc32.Rc32Fwup
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.Rc32Store
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.io.IOException
import java.util.Base64

/** The RC32's HTTP API: parsing its answers, the address it may be reached at, the login and its fallback, errors. */
class Rc32ApiTest {

    // /api/status of a HaLowRouter 1.5.0 RC32 in lan mode (hlr-api.md §7), plus the 1.6 keys.
    private val statusJson = """
        {"sys":{"fw":"1.5.0","hostname":"halow-router-ddc4","uptime":3725,"heap_free":231000,"reset_reason":"software",
          "last_restart":{"cause":"config","uptime_s":812},"temp_c":47.2,"time":1765190000,"board":"rc32","halow_backend":"heltec",
          "mac":"2A:5E:A1:0D:DD:C4","default_pass":true,
          "caps":{"halow_modes":["off","ap","sta","mesh_gw","mesh_point"],"regions":null,"wifi":true,"eth":true,"max_uplinks":4,
                  "usb_modes":["off","lan","wan"]}},
         "wan":{"iface":"eth","up":true,"proto":"dhcp","ip":"192.168.1.57","mask":"255.255.255.0","gw":"192.168.1.1"},
         "uplinks":[{"iface":"eth","prio":1,"active":true,"state":"healthy","link":true,"proto":"dhcp","ip":"192.168.1.57","gw_ok":null}],
         "halow":{"mode":"ap","started":true,"connected":true,"mac":"7A:5E:A1:01:DD:C4","ip":"192.168.150.1","region":"US","ssid":"HaLowRouter",
           "channel":28,"bw":8,"freq_khz":916000,"clients":[{"mac":"78:5E:A1:01:DD:60","aid":1,"state":"authorized","rssi":-58}]},
         "wifi":{"mode":"ap","ap_ssid":"rc32-ap","clients":[]},
         "usb":{"mode":"lan","started":true,"mounted":true,"suspended":false,"link":true,"lan_default":"192.168.222.1",
           "mac":"2E:5E:A1:0D:DD:C4","host_mac":"02:00:5E:10:20:30","ip":"192.168.222.1","offer_gateway":true},
         "lans":[{"iface":"wifi","up":true,"ip":"192.168.4.1","mask":"255.255.255.0"},
                 {"iface":"halow","up":true,"ip":"192.168.150.1","mask":"255.255.255.0"},
                 {"iface":"eth","up":false,"ip":"192.168.110.1","mask":"255.255.255.0"},
                 {"iface":"usb","up":true,"ip":"192.168.222.1","mask":"255.255.255.0"}]}
    """.trimIndent()

    // /api/clients (hlr-api.md §8).
    private val clientsJson = """
        {"self":"halow-router-ddc4","share":true,
         "units":[{"name":"halow-router-ddc4","ip":"192.168.1.57","mac":"2A:5E:A1:00:DD:C7","parent":"","gw":"192.168.1.1","fw":"1.5.0","self":true,"age_s":0},
                  {"name":"halow-router-dd60","ip":"192.168.150.100","mac":"78:5E:A1:01:DD:60","parent":"halow-router-ddc4","gw":"192.168.150.1","fw":"1.5.0","self":false,"age_s":5}],
         "devices":[{"mac":"78:5E:A1:01:DD:60","ip":"192.168.150.100","iface":"halow","host":"halow-router-dd60","rssi":-58,"noise":-91,"state":"authorized","aid":1,"unit":"halow-router-ddc4","kind":"router","dhcp":true,"active":true,"last_seen_s":0,"lease_s":300,"local":true},
                    {"mac":"02:00:5E:10:20:30","ip":"192.168.222.100","iface":"usb","host":"usb-pc","rssi":null,"noise":null,"state":"associated","aid":null,"unit":"halow-router-ddc4","kind":"client","dhcp":true,"active":true,"last_seen_s":0,"lease_s":40,"local":true},
                    {"mac":"02:1A:7D:30:44:10","ip":"192.168.120.100","iface":"eth","host":"camera","rssi":null,"noise":null,"state":null,"aid":null,"unit":"halow-router-dd60","kind":"client","dhcp":true,"active":true,"last_seen_s":11,"lease_s":null,"local":false}]}
    """.trimIndent()

    @Test fun statusParses() {
        val s = Rc32Status.parse(statusJson)!!
        assertEquals("1.5.0", s.fw)
        assertEquals("halow-router-ddc4", s.hostname)
        assertEquals("rc32", s.board)
        assertEquals(3725L, s.uptimeS)
        assertEquals("2A:5E:A1:0D:DD:C4", s.mac)
        assertEquals(true, s.defaultPass)
        assertTrue(s.supportsUplinkMode)
        assertNull(s.regions)
        assertEquals(listOf("off", "ap", "sta", "mesh_gw", "mesh_point"), s.halowModes)
        assertEquals("eth", s.wanIface)
        assertEquals("lan", s.usbMode)
        assertEquals("02:00:5E:10:20:30", s.usb.hostMac)
        assertEquals("192.168.222.1", s.usb.lanDefault)
        assertNull(s.usb.wanAdmin)
        assertFalse(s.paused)
        assertEquals("HaLowRouter", s.halow.ssid)
        assertEquals(28, s.halow.channel)
        assertEquals(1, s.halow.stations)
        assertNull(s.halow.rssi)
        assertEquals("rc32-ap", s.wifi.apSsid)
        assertEquals(1, s.uplinks.size)
        assertTrue(s.uplinks[0].active)
        // "Fill from the RC32": networks that are up, never its USB LAN (the link itself).
        assertEquals(listOf("192.168.4.0/24", "192.168.150.0/24"), s.lanSubnets())
    }

    @Test fun olderFirmwareAndUplinkMode() {
        // 1.5: no usb_modes, mac or default_pass.
        val old = Rc32Status.parse("""{"sys":{"fw":"1.5.0","caps":{"halow_modes":["ap"]}},"usb":{"mode":"off"}}""")!!
        assertNull(old.usbModes)
        assertFalse(old.supportsUplinkMode)
        assertNull(old.defaultPass)
        assertEquals("", old.mac)
        assertTrue(old.lans.isEmpty())
        // Uplink mode, and a board booted for flashing.
        val wan = Rc32Status.parse(
            """{"sys":{"fw":"1.6.0","caps":{"usb_modes":["off","lan"]}},"usb":{"mode":"wan","ip":"10.48.1.2","mask":"255.255.255.0",""" +
                """"gw":"10.48.1.1","dhcp":false,"wan_admin":true,"paused":"maintenance"}}"""
        )!!
        assertEquals("wan", wan.usbMode)
        assertEquals("10.48.1.1", wan.usb.gw)
        assertEquals(true, wan.usb.wanAdmin)
        assertTrue(wan.paused)
        assertFalse(wan.supportsUplinkMode) // a Morse build: lan only
    }

    @Test fun notHaLowRouter() {
        assertNull(Rc32Status.parse("""{"ok":true}"""))
        assertNull(Rc32Status.parse("""{"sys":{"fw":"1.5.0"}}""")) // no usb object
        assertNull(Rc32Status.parse("""{"sys":{},"usb":{}}"""))
        assertNull(Rc32Status.parse("garbage"))
    }

    @Test fun clientsParse() {
        val c = Rc32Clients.parse(clientsJson)!!
        assertEquals("halow-router-ddc4", c.self)
        assertTrue(c.share)
        assertEquals(2, c.units.size)
        assertTrue(c.units[0].self)
        assertEquals("halow-router-ddc4", c.units[1].parent)
        assertEquals(3, c.devices.size)
        val router = c.devices[0]
        assertEquals("router", router.kind)
        assertEquals(-58, router.rssi)
        assertTrue(router.local)
        val camera = c.devices[2]
        assertEquals("camera", camera.host)
        assertNull(camera.rssi)
        assertEquals(11L, camera.lastSeenS)
        assertFalse(camera.local)
        assertEquals("halow-router-dd60", camera.unit)
        // An empty registry, and entries without a MAC.
        assertTrue(Rc32Clients.parse("""{"self":"","share":false,"units":[],"devices":[{"ip":"1.2.3.4"}]}""")!!.devices.isEmpty())
    }

    @Test fun fwupParses() {
        val f = Rc32Fwup.parse(JSONObject("""{"installed":"1.5.0","board":"rc32","state":"idle","latest":"1.6.0","newer":true,"asset":"x.bin",""" +
            """"checked_s":30,"error":"","installing":"","done":0,"total":0,"auto":{"on":false}}"""))
        assertEquals("1.6.0", f.latest)
        assertTrue(f.newer)
        assertEquals("idle", f.state)
    }

    // ------------------------------------------------------------------ address, login, errors

    private fun link(state: String = "up", peer: String? = "192.168.222.1") =
        UsbLinkStatus("u1", state, "usb0", "192.168.222.100", peer, 24, null, "61000", null)

    private fun store(): Rc32Store = Rc32Store(File.createTempFile("rc32", ".json").apply { delete(); deleteOnExit() })

    private class Fake(val answer: (String, String, Map<String, String>, String?) -> Rc32Api.Response) : Rc32Api.Transport {
        val calls = mutableListOf<Triple<String, String, Map<String, String>>>()
        val bodies = mutableListOf<String?>()
        override fun send(method: String, url: String, headers: Map<String, String>, body: String?): Rc32Api.Response {
            calls += Triple(method, url, headers)
            bodies += body
            return answer(method, url, headers, body)
        }
    }

    private fun basic(user: String, pass: String) = "Basic " + Base64.getEncoder().encodeToString("$user:$pass".toByteArray())

    @Test fun onlyTheEngineReportedAddressOfALinkThatIsUp() {
        val st = store()
        assertNotNull(Rc32Api.forLink(link(), "2A5EA10DDDC4", st))
        assertNull(Rc32Api.forLink(null, "2A5EA10DDDC4", st))
        assertNull(Rc32Api.forLink(link(state = "noaddr"), "2A5EA10DDDC4", st))
        assertNull(Rc32Api.forLink(link(peer = null), "2A5EA10DDDC4", st))
        for (bad in listOf("router.lan", "192.168.222.1:8080", "192.168.222.001", "192.168.222.1/x", "evil.example@1.2.3.4", "0.0.0.0")) {
            assertNull(bad, Rc32Api.forLink(link(peer = bad), "2A5EA10DDDC4", st))
        }
    }

    @Test fun requestsCarryLoginAndHeadersAndOnlyThePeerAddress() = runBlocking {
        val fake = Fake { _, _, _, _ -> Rc32Api.Response(200, statusJson) }
        val api = Rc32Api.forLink(link(), "2A5EA10DDDC4", store(), fake)!!
        assertEquals("halow-router-ddc4", api.status().hostname)
        val (method, url, headers) = fake.calls.single()
        assertEquals("GET", method)
        assertEquals("http://192.168.222.1/api/status", url)
        assertEquals(basic("admin", "admin"), headers["Authorization"])
        assertEquals("SegAP", headers["X-Requested-With"])
        assertEquals("no-cache", headers["Cache-Control"])
    }

    @Test fun postConfigIsReportedToTheServer() = runBlocking {
        val seen = mutableListOf<Rc32ConfigChange>()
        val job = launch(start = CoroutineStart.UNDISPATCHED) { Rc32Events.changes.collect { seen += it } }
        var answer = """{"ok":true,"msg":"saved","reboot":true}"""
        val api = Rc32Api.forLink(link(), "2A5EA10DDDC4", store(), Fake { _, _, _, _ -> Rc32Api.Response(200, answer) })!!
        api.postConfig(JSONObject().put("halow", JSONObject().put("ssid", "Field").put("pass", "s3cret-pass")).put("sys", JSONObject().put("hostname", "roof")))
        yield()
        // Keys only (a password's value never), and whether the board restarts.
        assertEquals(listOf(Rc32ConfigChange("2A5EA10DDDC4", "api", listOf("halow.pass", "halow.ssid", "sys.hostname"), true)), seen)
        // Refused: nothing changed, nothing reported.
        answer = """{"ok":false,"error":"bad"}"""
        api.postConfig(JSONObject().put("sys", JSONObject().put("hostname", "x")))
        yield()
        assertEquals(1, seen.size)
        job.cancel()
    }

    @Test fun eventKeys() {
        assertEquals(listOf("halow.lan.nat", "sys.admin_pass", "usb.mode", "wan.ifs.usb.ip"),
            Rc32Events.consoleKeys("""config set {"usb":{"mode":"wan"},"wan":{"ifs":{"usb":{"ip":"10.48.1.2"}}},"sys":{"admin_pass":"x"},"halow":{"lan":{"nat":false}}}"""))
        assertEquals(listOf("halow.bases"), Rc32Events.keyPaths(JSONObject("""{"halow":{"bases":["AA:BB:CC:DD:EE:FF"]}}""")))
        assertTrue(Rc32Events.consoleKeys("status").isEmpty())
        assertTrue(Rc32Events.consoleKeys("config set {broken").isEmpty())
    }

    @Test fun postConfigSendsJson() = runBlocking {
        val fake = Fake { _, _, _, _ -> Rc32Api.Response(200, """{"ok":true,"msg":"saved","reboot":true}""") }
        val api = Rc32Api.forLink(link(), "2A5EA10DDDC4", store(), fake)!!
        val r = api.postConfig(JSONObject().put("sys", JSONObject().put("hostname", "roof")))
        assertTrue(r.ok)
        assertTrue(r.reboot)
        assertEquals("POST", fake.calls[0].first)
        assertEquals("http://192.168.222.1/api/config", fake.calls[0].second)
        assertEquals("application/json", fake.calls[0].third["Content-Type"])
        assertEquals("roof", JSONObject(fake.bodies[0]!!).getJSONObject("sys").getString("hostname"))
        // The version goes into the URL: only a plain version number.
        try {
            api.fwupInstall("1.6.0&x=1")
            fail()
        } catch (e: Rc32Error.Http) {
        }
        api.fwupInstall("1.6.0")
        assertEquals("http://192.168.222.1/api/fwup/install?version=1.6.0", fake.calls.last().second)
    }

    @Test fun passwordFallbackPromotesThePendingOne() = runBlocking {
        val st = store()
        st.set("2A5EA10DDDC4", "admin", "old-pass")
        st.setPending("2A5EA10DDDC4", "new-pass")
        // The board restarted with the new password while SegAP wasn't looking.
        val fake = Fake { _, _, h, _ ->
            if (h["Authorization"] == basic("admin", "new-pass")) Rc32Api.Response(200, clientsJson) else Rc32Api.Response(401, "")
        }
        val api = Rc32Api.forLink(link(), "2A5EA10DDDC4", st, fake)!!
        assertEquals(3, api.clients().devices.size)
        assertEquals(listOf(basic("admin", "old-pass"), basic("admin", "new-pass")), fake.calls.map { it.third["Authorization"] })
        assertEquals(Rc32Store.Login("admin", "new-pass", null), st.get("2A5EA10DDDC4"))
        // From now on the new one goes first (and alone).
        fake.calls.clear()
        api.clients()
        assertEquals(1, fake.calls.size)
    }

    @Test fun clientsAskToWatchOnlyWhenTold() = runBlocking {
        // ?watch=1 starts the boards' pings (the network map is on screen); a plain call only reads what is fresh.
        val fake = Fake { _, _, _, _ -> Rc32Api.Response(200, clientsJson) }
        val api = Rc32Api.forLink(link(), "2A5EA10DDDC4", store(), fake)!!
        api.clients()
        api.clients(watch = true)
        assertEquals(listOf("http://192.168.222.1/api/clients", "http://192.168.222.1/api/clients?watch=1"), fake.calls.map { it.second })
    }

    @Test fun oldPasswordStillWorksBeforeTheRestart() = runBlocking {
        val st = store()
        st.setPending("2A5EA10DDDC4", "new-pass")
        val fake = Fake { _, _, h, _ ->
            if (h["Authorization"] == basic("admin", "admin")) Rc32Api.Response(200, clientsJson) else Rc32Api.Response(401, "")
        }
        Rc32Api.forLink(link(), "2A5EA10DDDC4", st, fake)!!.clients()
        // Kept pending: the board only takes the new one when it restarts.
        assertEquals(Rc32Store.Login("admin", "admin", "new-pass"), st.get("2A5EA10DDDC4"))
    }

    @Test fun bothPasswordsWrong() = runBlocking {
        val st = store()
        st.setPending("2A5EA10DDDC4", "new-pass")
        val fake = Fake { _, _, _, _ -> Rc32Api.Response(401, "") }
        try {
            Rc32Api.forLink(link(), "2A5EA10DDDC4", st, fake)!!.status()
            fail()
        } catch (e: Rc32Error) {
            assertEquals(Rc32Error.Unauthorized, e)
            assertEquals("Wrong RC32 password", e.friendly)
        }
        assertEquals(2, fake.calls.size)
        assertEquals(Rc32Store.Login("admin", "admin", "new-pass"), st.get("2A5EA10DDDC4"))
    }

    @Test fun errors() = runBlocking {
        fun api(r: () -> Rc32Api.Response) = Rc32Api.forLink(link(), "2A5EA10DDDC4", store(), Fake { _, _, _, _ -> r() })!!
        suspend fun err(a: Rc32Api): Rc32Error = try {
            a.config(); error("no error")
        } catch (e: Rc32Error) {
            e
        }
        val forbidden = err(api { Rc32Api.Response(403, "Admin access from the WAN is disabled") })
        assertTrue(forbidden is Rc32Error.Forbidden)
        assertEquals("The RC32 refuses SegAP: Admin access from the WAN is disabled", forbidden.friendly)
        val bad = err(api { Rc32Api.Response(400, """{"ok":false,"error":"usb.lan overlaps wifi.lan"}""") })
        assertEquals("usb.lan overlaps wifi.lan", bad.friendly)
        assertEquals(400, (bad as Rc32Error.Http).code)
        assertEquals(Rc32Error.Unreachable, err(api { throw IOException("timeout") }))
        assertEquals(Rc32Error.BadResponse, err(api { Rc32Api.Response(200, "<html>") }))
        // An answer that is JSON but not HaLowRouter's status.
        try {
            api { Rc32Api.Response(200, "{}") }.status()
            fail()
        } catch (e: Rc32Error) {
            assertEquals(Rc32Error.BadResponse, e)
        }
    }

    @Test fun storeKeepsLoginsPerBoard() {
        val f = File.createTempFile("rc32", ".json").apply { delete(); deleteOnExit() }
        val a = Rc32Store(f)
        assertEquals(Rc32Store.Login(), a.get("AAAAAAAAAAAA"))
        a.set("AAAAAAAAAAAA", " root ", "pw1")
        a.setPending("BBBBBBBBBBBB", "pw2")
        val b = Rc32Store(f) // read back from the file
        assertEquals(Rc32Store.Login("root", "pw1", null), b.get("AAAAAAAAAAAA"))
        assertEquals(Rc32Store.Login("admin", "admin", "pw2"), b.get("BBBBBBBBBBBB"))
        assertEquals(listOf("admin", "pw2"), b.get("BBBBBBBBBBBB").passwords)
        b.clearPending("BBBBBBBBBBBB")
        assertNull(Rc32Store(f).get("BBBBBBBBBBBB").pendingPass)
        // A broken file means defaults, not a crash.
        f.writeText("{not json")
        assertEquals(Rc32Store.Login(), Rc32Store(f).get("AAAAAAAAAAAA"))
    }
}
