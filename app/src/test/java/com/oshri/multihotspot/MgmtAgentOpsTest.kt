package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.mgmt.AgentHost
import com.oshri.multihotspot.mgmt.AgentOps
import com.oshri.multihotspot.mgmt.Hold
import com.oshri.multihotspot.mgmt.HttpAnswer
import com.oshri.multihotspot.mgmt.MgmtProtocol
import com.oshri.multihotspot.mgmt.NodeHttp
import com.oshri.multihotspot.mgmt.OpError
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.asProfile
import com.oshri.multihotspot.model.syncedProfiles
import com.oshri.multihotspot.model.withSettingsOf
import com.oshri.multihotspot.netmap.PingResult
import com.oshri.multihotspot.rc32.Rc32Prepare
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The server's requests, answered exactly once each, against a fake app. */
class MgmtAgentOpsTest {

    private class FakeHost : AgentHost {
        override var config: HotspotConfig = HotspotConfig.default().copy(engineMode = EngineMode.AUTO).syncedProfiles()
        override var busy: String? = null
        override var engineState = EngineState.STOPPED
        override var error: String? = null
        override var backend: BackendKind? = BackendKind.ROOT
        override var hotspotOwner: BackendKind? = null
        var startProblemsFor: (HotspotConfig) -> List<String> = { emptyList() }
        var needsApplyFor: (HotspotConfig) -> Boolean = { false }
        var saved: HotspotConfig? = null
        var selectAnswer: String? = null
        var watchedFor = -1
        var pingOutput: String? = null
        var pingArgs: Triple<String, Int, Int>? = null
        var snapshotDelayMs = 0L
        var lastHttp: Pair<String, Map<String, String>>? = null
        var login: Triple<String, String, String>? = null
        var startsTo = EngineState.RUNNING
        var root = true
        var rootAsked = 0
        /** Runs while root is asked (an edit made in the app during a slow su or a Magisk prompt). */
        var duringRootCheck: (() -> Unit)? = null

        override fun startProblems(c: HotspotConfig) = startProblemsFor(c)
        override fun linkProblems(c: HotspotConfig) = emptyList<String>()
        override suspend fun rootForUsb(): Boolean { rootAsked++; duringRootCheck?.invoke(); return root }
        // Like HotspotController.updateConfig: the profile in use takes the config's settings.
        override suspend fun saveConfig(c: HotspotConfig): HotspotConfig { val s = c.syncedProfiles(); saved = s; config = s; return s }
        /** The access policy share applied live (HotspotController.applyAclAsync): how often, with which saved config. */
        var aclApplies = 0
        var aclAppliedWith: HotspotConfig? = null
        override fun applyAcl() { aclApplies++; aclAppliedWith = config }
        /** ts.authkey / ts.logout as the engine would answer them, and what they were asked. */
        var tsAnswer = com.oshri.multihotspot.engine.TsKeyLogin.Outcome("Running", "nTEST123", null, null)
        var tsThrows: Exception? = null
        val tsLogins = mutableListOf<Triple<String, String, String?>>()
        val tsLogouts = mutableListOf<String>()
        override suspend fun tsAuthKey(group: String, key: String, hostname: String?): com.oshri.multihotspot.engine.TsKeyLogin.Outcome {
            tsLogins += Triple(group, key, hostname)
            tsThrows?.let { throw it }
            return tsAnswer
        }
        override suspend fun tsLogout(group: String): String? { tsLogouts += group; return "nTEST123" }
        override fun needsApply(c: HotspotConfig) = needsApplyFor(c)
        override suspend fun selectProfile(id: String): String? {
            selectAnswer?.let { return it }
            config.profiles.firstOrNull { it.id == id }?.let { config = config.withSettingsOf(it) }
            return null
        }
        override suspend fun setNetworkEnabled(groupId: String, on: Boolean): String? {
            config = config.copy(groups = config.groups.map { if (it.id == groupId) it.copy(enabled = on) else it })
            return null
        }
        override suspend fun startHotspot(): Boolean { engineState = startsTo; return startsTo == EngineState.RUNNING }
        override suspend fun stopHotspot() { engineState = EngineState.STOPPED }
        override suspend fun refresh() {}
        override suspend fun snapshot(): JSONObject { delay(snapshotDelayMs); return JSONObject().put("time", 1) }
        override fun watch(seconds: Int): Long { watchedFor = seconds; return 1000L + seconds * 1000L }
        override fun appLog() = listOf("one", "two", "three")
        override suspend fun radioLog() = "r1\nr2"
        override suspend fun usbLog(lines: Int): String? = null
        override suspend fun ping(target: String, count: Int, timeoutS: Int): String? { pingArgs = Triple(target, count, timeoutS); return pingOutput }
        override fun boards() = listOf(
            // The engine routes the HaLow LAN behind the board (10.42.0.0/16); a unit there picks no login.
            NodeHttp.Board(
                "u1", "0E5EA100DD60", true, "192.168.150.1", "192.168.150.23", Ipv4.parseCidr("192.168.150.0/24"),
                listOfNotNull(Ipv4.parseCidr("192.168.150.0/24"), Ipv4.parseCidr("10.42.0.0/16")),
            ),
        )
        override fun boardLogin(serial: String) = "admin" to "secret"
        override fun setBoardLogin(serial: String, user: String, pass: String) { login = Triple(serial, user, pass) }
        var pairs = mutableListOf<Pair<String, Rc32Prepare.Plan>>()
        var pairFailure: Rc32Prepare.PrepareError? = null
        override suspend fun prepareBoard(serial: String, plan: Rc32Prepare.Plan): Rc32Prepare.Outcome {
            pairs += serial to plan
            pairFailure?.let { throw it }
            return Rc32Prepare.Outcome(
                serial, "1.9.0", "rc32", true,
                JSONObject("""{"ok":true,"pub":"${"0f".repeat(32)}","kid":"1cef34fc577dad9f","fm":"$serial","proof":"${"f9".repeat(32)}","extra":1}"""),
                null, listOf("sys.auto_update", "sys.admin_pass", "wifi.ap_pass"), true, true, null, "admin" to "Gen3ratedPassw0rd", "Rescue4pPassw0rd", null,
            )
        }
        var httpCalls = 0
        var replyHeaders: List<Pair<String, String>> = emptyList()
        /** Every call: its URL, headers, tunnel and image. */
        val calls = mutableListOf<Triple<String, Map<String, String>, Pair<NodeHttp.Tunnel?, NodeHttp.Image?>>>()
        /** The status a call to that URL answers (default 200); null: no answer (unavailable). */
        var statusFor: (String) -> Int? = { 200 }
        override suspend fun http(
            method: String, url: String, headers: Map<String, String>, body: ByteArray?, contentType: String?, timeoutMs: Long,
            tunnel: NodeHttp.Tunnel?, image: NodeHttp.Image?,
        ): HttpAnswer {
            lastHttp = url to headers
            httpCalls++
            calls += Triple(url, headers, tunnel to image)
            val status = statusFor(url) ?: throw OpError("unavailable", "Can't reach the board: connect timed out")
            return HttpAnswer(status, "application/json", """{"fw":"1.7.0"}""".toByteArray(), replyHeaders)
        }
        var blobs: java.io.File? = null
        override val blobDir: java.io.File? get() = blobs
        var clock = 0L
        override fun elapsed() = clock
        override fun now() = 5_000L
    }

    private val host = FakeHost()
    private val ops = AgentOps(host)

    private fun req(op: String, args: String = "{}", timeoutMs: Long = 15_000) =
        runBlocking { ops.handle(MgmtProtocol.Req("r-1", op, JSONObject(args), timeoutMs)) }

    private fun errorCode(res: JSONObject): String? = if (res.getBoolean("ok")) null else res.getJSONObject("error").getString("code")

    @Test fun everyAnswerIsAResForTheRequest() {
        val r = req("status.get")
        assertEquals("res", r.getString("t"))
        assertEquals("r-1", r.getString("id"))
        assertTrue(r.getBoolean("ok"))
        assertEquals(1, r.getJSONObject("data").getInt("time"))
    }

    @Test fun unknownOp() {
        assertEquals("unknown_op", errorCode(req("reboot.everything")))
    }

    @Test fun configGetGivesTheConfigAndItsRev() {
        val d = req("config.get").getJSONObject("data")
        assertEquals(MgmtProtocol.configRev(host.config), d.getString("rev"))
        assertEquals(host.config.ssid, d.getJSONObject("config").getString("ssid"))
    }

    @Test fun configPutChecksTheBaseRevision() {
        val incoming = ConfigStore.toJson(host.config.copy(ssid = "New name"))
        val stale = JSONObject().put("config", incoming).put("baseRev", "0".repeat(64))
        val res = req("config.put", stale.toString())
        assertEquals("conflict", errorCode(res))
        val details = res.getJSONObject("error").getJSONObject("details")
        assertEquals(MgmtProtocol.configRev(host.config), details.getString("rev"))
        assertEquals(host.config.ssid, details.getJSONObject("config").getString("ssid"))
        assertNull(host.saved)
        // Without a base revision nothing is changed either.
        assertEquals("invalid", errorCode(req("config.put", JSONObject().put("config", incoming).toString())))
        assertEquals("invalid", errorCode(req("config.put", JSONObject().put("baseRev", "x").toString())))
    }

    @Test fun configPutRefusedWithTheAppsProblems() {
        host.startProblemsFor = { c -> if (c.ssid.isEmpty()) listOf("Network name is empty") else emptyList() }
        val body = JSONObject().put("config", ConfigStore.toJson(host.config.copy(ssid = ""))).put("baseRev", MgmtProtocol.configRev(host.config))
        val res = req("config.put", body.toString())
        assertEquals("invalid", errorCode(res))
        val details = res.getJSONObject("error").getJSONArray("details")
        assertEquals("Network name is empty", details.getString(0))
        assertNull(host.saved)
    }

    @Test fun configPutUnreadableConfigIsInvalid() {
        // A network without its required fields can't be read at all.
        val body = JSONObject().put("config", JSONObject().put("groups", org.json.JSONArray().put(JSONObject().put("id", "g1"))))
            .put("baseRev", MgmtProtocol.configRev(host.config))
        assertEquals("invalid", errorCode(req("config.put", body.toString())))
        assertNull(host.saved)
    }

    private fun put(c: HotspotConfig) = req("config.put", JSONObject().put("config", ConfigStore.toJson(c)).put("baseRev", MgmtProtocol.configRev(host.config)).toString())

    private fun problems(res: JSONObject): List<String> =
        res.getJSONObject("error").getJSONArray("details").let { a -> (0 until a.length()).map { a.getString(it) } }

    @Test fun configPutAppliesAndAnswersTheNewRev() {
        val wanted = host.config.copy(ssid = "Field")
        val d = put(wanted).getJSONObject("data")
        assertEquals("Field", host.saved!!.ssid)
        assertEquals(MgmtProtocol.configRev(host.saved!!), d.getString("rev"))
        assertTrue(d.getBoolean("applied"))
    }

    @Test fun configPutSaysWhetherTheHotspotOnTheAirMatches() {
        // A running hotspot still on the old settings: saved, but it needs Apply changes (hotspot.start).
        var onAir = host.config
        host.needsApplyFor = { c -> c.ssid != onAir.ssid }
        val d = put(host.config.copy(ssid = "Field")).getJSONObject("data")
        assertEquals("Field", host.saved!!.ssid)
        assertFalse(d.getBoolean("applied"))
        // Applied (or the hotspot is off): what is saved is what is on the air.
        onAir = host.config
        assertTrue(put(host.config.copy(blockedMacs = listOf("aa:bb:cc:dd:ee:ff"))).getJSONObject("data").getBoolean("applied"))
    }

    @Test fun configPutAnswersWithWhatThePhoneSaved() {
        // The profile in use is edited in the profile list only: the phone keeps the config's own settings for it.
        val inUse = host.config.activeProfile
        val sent = host.config.copy(profiles = host.config.profiles.map { if (it.id == inUse) it.copy(ssid = "Profile only") else it })
        val json = ConfigStore.toJson(sent).put("futureKey", 1)
        val d = req("config.put", JSONObject().put("config", json).put("baseRev", MgmtProtocol.configRev(host.config)).toString()).getJSONObject("data")
        val back = ConfigStore.fromJson(d.getJSONObject("config"))
        assertEquals(host.saved, back)
        assertEquals(MgmtProtocol.configRev(back), d.getString("rev"))
        assertEquals(host.config.ssid, back.profiles.first { it.id == inUse }.ssid)
        assertFalse(d.getJSONObject("config").has("futureKey"))
    }

    @Test fun configPutKeepsTheAccessPolicyAndAppliesItLive() {
        val share = AclSamples.acl
        val wanted = host.config.copy(acl = share)
        val d = put(wanted).getJSONObject("data")
        assertEquals(share, host.saved!!.acl)
        // The answer is what the phone saved, share included, and its revision covers it.
        assertEquals(share, ConfigStore.fromJson(d.getJSONObject("config")).acl)
        assertEquals(MgmtProtocol.configRev(host.saved!!), d.getString("rev"))
        assertTrue(d.getJSONObject("config").has("acl"))
        // Applied at once (never with Apply), once the config is saved.
        assertEquals(1, host.aclApplies)
        assertEquals(share, host.aclAppliedWith!!.acl)
        // Another change that leaves the share alone doesn't apply it again.
        put(host.config.copy(ssid = "Field"))
        assertEquals(1, host.aclApplies)
        assertEquals(share, host.saved!!.acl)
        // A share taken away is applied too (the engine drops its rules).
        put(host.config.copy(acl = null))
        assertEquals(2, host.aclApplies)
        assertNull(host.saved!!.acl)
    }

    @Test fun configPutKeepsTheAddressPlan() {
        val block = com.oshri.multihotspot.model.Addressing(managed = true, block = "10.192.8.0/21", prefix = 24)
        val d = put(host.config.copy(addressing = block)).getJSONObject("data")
        assertEquals(block, host.saved!!.addressing)
        assertEquals(block, ConfigStore.fromJson(d.getJSONObject("config")).addressing)
        assertEquals(MgmtProtocol.configRev(host.saved!!), d.getString("rev"))
        // Not a share: nothing to apply live.
        assertEquals(0, host.aclApplies)
        // A malformed one is dropped, the rest of the config saved.
        val json = ConfigStore.toJson(host.config.copy(ssid = "Field")).put("addressing", JSONObject().put("managed", true).put("block", "bad"))
        val r = req("config.put", JSONObject().put("config", json).put("baseRev", MgmtProtocol.configRev(host.config)).toString())
        assertTrue(r.toString(), r.getBoolean("ok"))
        assertEquals("Field", host.saved!!.ssid)
        assertNull(host.saved!!.addressing)
    }

    private val tsKey = "tskey-auth-kQ7a1b2c3CNTRL-Zx9y8w7v6u5t4s3r2q1"

    /** Home with a node of its own (shared with the tailnet); Guest without one. */
    private fun withNode() {
        host.config = host.config.copy(groups = host.config.groups.map { if (it.id == "g1") it.copy(shareSubnet = true) else it })
    }

    private fun authkey(args: JSONObject) = req("ts.authkey", args.toString(), timeoutMs = 60_000)

    @Test fun tsAuthKeySignsTheNetworksNodeIn() {
        withNode()
        val r = authkey(JSONObject().put("group", "g1").put("key", tsKey).put("hostname", "Segap-S10-4F2A-Home"))
        assertTrue(r.toString(), r.getBoolean("ok"))
        assertEquals("Running", r.getJSONObject("data").getString("state"))
        assertEquals("nTEST123", r.getJSONObject("data").getString("nodeId"))
        // The name goes in as one lowercase DNS label.
        assertEquals(Triple("g1", tsKey, "segap-s10-4f2a-home"), host.tsLogins.single())
        // Without a name: the node keeps the one it has.
        authkey(JSONObject().put("group", "g1").put("key", tsKey))
        assertEquals(null, host.tsLogins.last().third)
        // NeedsMachineAuth: signed in, waiting for an admin; no node id known yet.
        host.tsAnswer = com.oshri.multihotspot.engine.TsKeyLogin.Outcome("NeedsMachineAuth", null, null, null)
        authkey(JSONObject().put("group", "g1").put("key", tsKey)).getJSONObject("data").let {
            assertEquals("NeedsMachineAuth", it.getString("state")); assertFalse(it.has("nodeId"))
        }
    }

    @Test fun tsAuthKeyRefusesWhatItCantDo() {
        withNode()
        fun code(args: JSONObject) = errorCode(authkey(args))
        assertEquals("invalid", code(JSONObject().put("group", "g1").put("key", "hunter2")))
        assertEquals("invalid", code(JSONObject().put("group", "g1")))
        assertEquals("invalid", code(JSONObject().put("group", "g1").put("key", tsKey).put("hostname", "segap home")))
        assertEquals("invalid", code(JSONObject().put("group", "g1").put("key", tsKey).put("hostname", "-x")))
        assertEquals("invalid", code(JSONObject().put("group", "g1").put("key", tsKey).put("hostname", "a".repeat(64))))
        // A network the phone hasn't, one without a node, one switched off.
        assertEquals("invalid", code(JSONObject().put("group", "g9").put("key", tsKey)))
        assertEquals("invalid", code(JSONObject().put("group", "g2").put("key", tsKey)))
        host.config = host.config.copy(groups = host.config.groups.map { if (it.id == "g1") it.copy(enabled = false) else it })
        assertEquals("invalid", code(JSONObject().put("group", "g1").put("key", tsKey)))
        withNode(); host.config = host.config.copy(groups = host.config.groups.map { it.copy(enabled = true) })
        // Shizuku runs no per-network nodes.
        host.backend = BackendKind.SHIZUKU
        assertEquals("unavailable", code(JSONObject().put("group", "g1").put("key", tsKey)))
        host.backend = BackendKind.ROOT
        // A start or stop under way.
        host.busy = "Starting..."
        assertEquals("busy", code(JSONObject().put("group", "g1").put("key", tsKey)))
        host.busy = null
        assertEquals(0, host.tsLogins.size)
    }

    @Test fun tsAuthKeyNeverEchoesTheKey() {
        withNode()
        // The engine's refusal, with the key in it (Tailscale's own message may quote it).
        host.tsAnswer = com.oshri.multihotspot.engine.TsKeyLogin.Outcome(null, null, "failed", "Tailscale refused the login: invalid key $tsKey")
        authkey(JSONObject().put("group", "g1").put("key", tsKey)).let {
            assertEquals("failed", errorCode(it))
            assertFalse(it.toString(), it.toString().contains(tsKey))
            assertTrue(it.toString(), it.getJSONObject("error").getString("message").contains("tskey-..."))
        }
        // Anything thrown on the way.
        host.tsThrows = IllegalStateException("root shell error near $tsKey and tskey-auth-otherkey123")
        authkey(JSONObject().put("group", "g1").put("key", tsKey)).let {
            assertEquals("failed", errorCode(it))
            assertFalse(it.toString(), it.toString().contains(tsKey))
            assertFalse(it.toString(), it.toString().contains("otherkey123"))
        }
        host.tsThrows = OpError("unavailable", "no binary for $tsKey")
        authkey(JSONObject().put("group", "g1").put("key", tsKey)).let {
            assertEquals("unavailable", errorCode(it)); assertFalse(it.toString().contains(tsKey))
        }
        // A key that isn't one isn't echoed either.
        assertFalse(authkey(JSONObject().put("group", "g1").put("key", "tskey-short")).toString().contains("tskey-short"))
    }

    @Test fun tsLogoutSignsTheNodeOut() {
        withNode()
        val d = req("ts.logout", JSONObject().put("group", "g1").toString()).getJSONObject("data")
        assertEquals("NeedsLogin", d.getString("state"))
        assertEquals("nTEST123", d.getString("nodeId"))
        assertEquals(listOf("g1"), host.tsLogouts)
        assertEquals("invalid", errorCode(req("ts.logout", JSONObject().put("group", "g2").toString())))
    }

    @Test fun configPutRefusesAMalformedAccessPolicy() {
        val json = ConfigStore.toJson(host.config).put("acl", JSONObject(AclSamples.shareJson).apply {
            getJSONArray("rules").getJSONObject(2).put("ports", org.json.JSONArray().put("25-x"))
        })
        val res = req("config.put", JSONObject().put("config", json).put("baseRev", MgmtProtocol.configRev(host.config)).toString())
        assertEquals("invalid", errorCode(res))
        val msg = res.getJSONObject("error").getString("message")
        assertTrue(msg, msg.contains("acl: rule r3: port '25-x' must be a port (1-65535) or a range like 8000-8100"))
        assertNull(host.saved)
        assertEquals(0, host.aclApplies)
    }

    @Test fun configPutChecksEveryNetworkLikeTheNetworkEditor() {
        val c = host.config
        val off = c.groups[1].copy(enabled = false)
        // Two networks with one id (the second switched off, which a start check skips): refused.
        val dup = put(c.copy(groups = listOf(c.groups[0], off.copy(id = c.groups[0].id))))
        assertEquals("invalid", errorCode(dup))
        assertTrue(problems(dup).toString(), problems(dup).any { it.contains("Duplicate network id g1") })
        // A switched-off network that isn't valid, an id the app can't use, too many networks: refused too.
        assertTrue(problems(put(c.copy(groups = listOf(c.groups[0], off.copy(gateway = "8.8.8.1"))))).any { it.contains("private") })
        assertTrue(problems(put(c.copy(groups = listOf(c.groups[0], off.copy(id = "usb:link:u1"))))).any { it.contains("bad internal id") })
        val many = (1..9).map { i -> c.groups[0].copy(id = "g$i", name = "N$i", password = "password-$i", gateway = "10.$i.0.1", dhcpStart = "10.$i.0.100", dhcpEnd = "10.$i.0.200", enabled = i == 1) }
        assertTrue(problems(put(c.copy(groups = many))).any { it.contains("At most 8 networks") })
        // Two profiles with one id.
        val p2 = c.asProfile(c.activeProfile, "Second")
        assertTrue(problems(put(c.copy(profiles = c.profiles + p2))).any { it.contains("Duplicate profile id") })
        assertNull(host.saved)
    }

    @Test fun configPutLeavesALinksDirectionToTheApp() {
        val link = UsbLink(id = "u1", name = "Roof", serial = "0E5EA100DD60", mode = UsbLinkMode.RC32_ROUTER, gateway = "10.48.1.1", peerIp = "10.48.1.2")
        host.config = host.config.copy(usbLinks = listOf(link))
        val turned = put(host.config.copy(usbLinks = listOf(link.copy(mode = UsbLinkMode.PHONE_ROUTER))))
        assertEquals("invalid", errorCode(turned))
        assertTrue(problems(turned).single().startsWith("Roof: change the direction in the app"))
        assertNull(host.saved)
        // Its other settings (and a new link, in any direction) are saved.
        assertTrue(put(host.config.copy(usbLinks = listOf(link.copy(name = "Shed")))).getBoolean("ok"))
        val added = link.copy(id = "u2", name = "Mast", serial = "0E5EA100DDC4", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.3.1", peerIp = "10.48.3.2")
        assertTrue(put(host.config.copy(usbLinks = host.config.usbLinks + added)).getBoolean("ok"))
    }

    @Test fun configPutLeavesAManagedHalowNetworkToTheApp() {
        // The RC32's NAT changes over its console first: the server can't switch it with a config.
        val link = UsbLink(id = "u1", name = "Roof", serial = "0E5EA100DD60", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.1.1", peerIp = "10.48.1.2")
        host.config = host.config.copy(usbLinks = listOf(link))
        val on = put(host.config.copy(usbLinks = listOf(link.copy(managedHalow = true))))
        assertEquals("invalid", errorCode(on))
        assertTrue(problems(on).single().startsWith("Roof: turn the managed HaLow network on or off in the app"))
        // A new link can't come managed either; other changes of a managed link are fine.
        assertEquals("invalid", errorCode(put(host.config.copy(usbLinks = listOf(link, link.copy(id = "u2", serial = "0E5EA100DDC4", gateway = "10.48.3.1", peerIp = "10.48.3.2", managedHalow = true))))))
        host.config = host.config.copy(usbLinks = listOf(link.copy(managedHalow = true)))
        assertTrue(put(host.config.copy(usbLinks = listOf(link.copy(managedHalow = true, name = "Mast")))).getBoolean("ok"))
        assertTrue(host.saved!!.usbLinks.single().managedHalow)
        assertEquals("Mast", host.saved!!.usbLinks.single().name)
    }

    @Test fun configPutChangesUsbLinksOnlyWithRoot() {
        val link = UsbLink(id = "u1", name = "Roof", serial = "0E5EA100DD60", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.1.1", peerIp = "10.48.1.2", enabled = false)
        host.config = host.config.copy(usbLinks = listOf(link))
        host.root = false
        // Switched on (or readdressed) without root: neither the engine nor the board would get it. Not saved.
        val refused = put(host.config.copy(usbLinks = listOf(link.copy(enabled = true))))
        assertEquals("unavailable", errorCode(refused))
        assertTrue(refused.getJSONObject("error").getString("message").contains("root"))
        assertEquals(1, host.rootAsked)
        assertNull(host.saved)
        // What needs no root is saved without asking: a link's name, the hotspot's settings.
        assertTrue(put(host.config.copy(ssid = "Field", usbLinks = listOf(link.copy(name = "Mast")))).getBoolean("ok"))
        assertEquals(1, host.rootAsked)
        // With root (asked again for each such change, as a start asks it): saved.
        host.root = true
        assertTrue(put(host.config.copy(usbLinks = listOf(link.copy(name = "Mast", enabled = true)))).getBoolean("ok"))
        assertEquals(2, host.rootAsked)
        assertTrue(host.saved!!.usbLinks.single().enabled)
    }

    @Test fun configPutRefusesWhenTheAppChangedTheConfigDuringTheRootCheck() {
        val link = UsbLink(id = "u1", name = "Roof", serial = "0E5EA100DD60", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.1.1", peerIp = "10.48.1.2", enabled = false)
        host.config = host.config.copy(usbLinks = listOf(link))
        val base = host.config
        // The user edits the hotspot in the app while su answers: the server's put must not overwrite it.
        host.duringRootCheck = { host.config = host.config.copy(ssid = "Edited in the app") }
        val res = put(base.copy(usbLinks = listOf(link.copy(enabled = true))))
        assertEquals("conflict", errorCode(res))
        assertEquals("Edited in the app", res.getJSONObject("error").getJSONObject("details").getJSONObject("config").getString("ssid"))
        assertNull(host.saved)
    }

    @Test fun configPutEngineChangeOnlyWhileNoEngineOwnsTheHotspot() {
        val toShizuku = host.config.copy(engineMode = EngineMode.SHIZUKU)
        host.hotspotOwner = BackendKind.ROOT
        val refused = put(toShizuku)
        assertEquals("invalid", errorCode(refused))
        assertTrue(problems(refused).single().contains("stop it before changing the engine"))
        assertNull(host.saved)
        // Other changes go through while it runs.
        assertTrue(put(host.config.copy(ssid = "Same engine")).getBoolean("ok"))
        // Starting or stopping: busy.
        host.hotspotOwner = null
        host.busy = "Stopping..."
        assertEquals("busy", errorCode(put(host.config.copy(engineMode = EngineMode.SHIZUKU))))
        // Nothing owns the hotspot: saved, and the profile in use takes the engine.
        host.busy = null
        val d = put(host.config.copy(engineMode = EngineMode.SHIZUKU)).getJSONObject("data")
        assertEquals(EngineMode.SHIZUKU, host.saved!!.engineMode)
        assertEquals(EngineMode.SHIZUKU, host.saved!!.profiles.first { it.id == host.saved!!.activeProfile }.engineMode)
        assertEquals(MgmtProtocol.configRev(host.saved!!), d.getString("rev"))
    }

    @Test fun profileAndNetworkChangesAnswerWithTheSavedConfig() {
        val c = host.config
        host.config = c.copy(profiles = c.profiles + c.asProfile("p2", "Field").copy(ssid = "Field net"))
        val sel = req("profile.select", """{"id":"p2"}""").getJSONObject("data")
        assertEquals("p2", host.config.activeProfile)
        assertEquals(MgmtProtocol.configRev(host.config), sel.getString("rev"))
        assertEquals("Field net", sel.getJSONObject("config").getString("ssid"))
        val net = req("network.enable", """{"groupId":"g2","on":false}""").getJSONObject("data")
        assertEquals(MgmtProtocol.configRev(host.config), net.getString("rev"))
        assertFalse(ConfigStore.fromJson(net.getJSONObject("config")).group("g2")!!.enabled)
    }

    @Test fun profileAndNetworkChoices() {
        assertTrue(req("profile.select", """{"id":"p1"}""").getBoolean("ok"))
        host.selectAnswer = "That profile no longer exists"
        val r = req("profile.select", """{"id":"zz"}""")
        assertEquals("invalid", errorCode(r))
        assertEquals("That profile no longer exists", r.getJSONObject("error").getString("message"))
        assertEquals("invalid", errorCode(req("profile.select")))
        assertEquals("invalid", errorCode(req("network.enable", """{"groupId":"g1","on":"yes"}""")))
        assertTrue(req("network.enable", """{"groupId":"g1","on":false}""").getBoolean("ok"))
        host.busy = "Starting..."
        assertEquals("busy", errorCode(req("profile.select", """{"id":"p1"}""")))
        assertEquals("busy", errorCode(req("network.enable", """{"groupId":"g1","on":true}""")))
        assertEquals("busy", errorCode(req("hotspot.start")))
    }

    @Test fun hotspotStartAndStop() {
        val ok = req("hotspot.start")
        assertEquals("RUNNING", ok.getJSONObject("data").getString("state"))
        assertEquals("STOPPED", req("hotspot.stop").getJSONObject("data").getString("state"))
        host.startsTo = EngineState.FAILED
        host.error = "Hotspot failed to start:\nno radio"
        val failed = req("hotspot.start")
        assertEquals("failed", errorCode(failed))
        assertEquals("FAILED", failed.getJSONObject("error").getJSONObject("details").getString("state"))
        host.startProblemsFor = { listOf("Add at least one network") }
        assertEquals("invalid", errorCode(req("hotspot.start")))
    }

    @Test fun watch() {
        assertEquals(301_000L, req("watch.set", """{"seconds":300}""").getJSONObject("data").getLong("until"))
        assertEquals(300, host.watchedFor)
        assertTrue(req("watch.set", """{"seconds":0}""").getBoolean("ok"))
        assertEquals("invalid", errorCode(req("watch.set", """{"seconds":301}""")))
        assertEquals("invalid", errorCode(req("watch.set", """{"seconds":-1}""")))
        assertEquals("invalid", errorCode(req("watch.set", """{"seconds":1.5}""")))
        assertEquals("invalid", errorCode(req("watch.set")))
    }

    @Test fun logs() {
        assertEquals("two\nthree", req("logs.get", """{"kind":"app","lines":2}""").getJSONObject("data").getString("text"))
        assertEquals("r1\nr2", req("logs.get", """{"kind":"radio"}""").getJSONObject("data").getString("text"))
        assertEquals("unavailable", errorCode(req("logs.get", """{"kind":"usb"}""")))
        assertEquals("invalid", errorCode(req("logs.get", """{"kind":"kernel"}""")))
        assertEquals("invalid", errorCode(req("logs.get", """{"kind":"app","lines":2001}""")))
        host.backend = BackendKind.SHIZUKU
        assertEquals("unavailable", errorCode(req("logs.get", """{"kind":"radio"}""")))
    }

    @Test fun pingChecksItsArgsAndReusesTheParser() {
        assertEquals("invalid", errorCode(req("diag.ping", """{"target":"-f"}""")))
        assertEquals("invalid", errorCode(req("diag.ping", """{"target":"a b"}""")))
        assertEquals("invalid", errorCode(req("diag.ping", """{"target":"1.1.1.1;reboot"}""")))
        assertEquals("invalid", errorCode(req("diag.ping", """{"target":"1.1.1.1","count":11}""")))
        assertEquals("invalid", errorCode(req("diag.ping", """{"target":"1.1.1.1","timeoutS":0}""")))
        assertNull(host.pingArgs)
        // ping couldn't run.
        assertEquals("unavailable", errorCode(req("diag.ping", """{"target":"1.1.1.1"}""")))
        assertEquals(Triple("1.1.1.1", 4, 2), host.pingArgs)
        host.pingOutput = """
            PING 10.48.2.2 (10.48.2.2) 56(84) bytes of data.
            64 bytes from 10.48.2.2: icmp_seq=1 ttl=64 time=1.20 ms
            64 bytes from 10.48.2.2: icmp_seq=3 ttl=64 time=2.40 ms

            --- 10.48.2.2 ping statistics ---
            4 packets transmitted, 2 received, 50% packet loss, time 610ms
            rtt min/avg/max/mdev = 1.200/1.800/2.400/0.600 ms
        """.trimIndent()
        val d = req("diag.ping", """{"target":"halow-ap.local","count":4,"timeoutS":1}""").getJSONObject("data")
        assertEquals(Triple("halow-ap.local", 4, 1), host.pingArgs)
        assertEquals(4, d.getInt("sent"))
        assertEquals(2, d.getInt("received"))
        assertEquals(50.0, d.getDouble("lossPct"), 0.001)
        assertEquals(1.2, d.getDouble("rttMinMs"), 0.001)
        assertEquals(1.8, d.getDouble("rttAvgMs"), 0.001)
        assertEquals(2.4, d.getDouble("rttMaxMs"), 0.001)
        assertTrue(d.getString("output").contains("packet loss"))
    }

    @Test fun pingResultWithoutASummary() {
        // Stopped before its summary: the replies seen count, the echoes asked count as sent.
        val partial = "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=20.5 ms\n"
        val d = AgentOps.pingResult(PingResult.parse("1.1.1.1", partial, 0), 3, partial)
        assertEquals(3, d.getInt("sent"))
        assertEquals(1, d.getInt("received"))
        assertEquals(66.7, d.getDouble("lossPct"), 0.001)
        // Nothing at all (unknown host): 100 % and no times.
        val none = AgentOps.pingResult(PingResult.parse("x", "ping: unknown host x", 0), 3, "ping: unknown host x")
        assertEquals(0, none.getInt("sent"))
        assertEquals(100.0, none.getDouble("lossPct"), 0.001)
        assertTrue(none.isNull("rttAvgMs"))
        assertTrue(AgentOps.pingTargetOk("192.168.150.1"))
        assertTrue(AgentOps.pingTargetOk("segap-mgmt.example.ts.net"))
        assertFalse(AgentOps.pingTargetOk("-c1"))
        assertFalse(AgentOps.pingTargetOk(""))
    }

    @Test fun nodeHttpSendsASavedLoginOnlyToTheBoardOnUsb() {
        // A unit on the HaLow LAN the engine routes behind the board: no Authorization...
        req("node.http", """{"target":{"ip":"10.42.0.7"},"path":"/api/status"}""")
        assertEquals("http://10.42.0.7/api/status", host.lastHttp!!.first)
        assertNull(host.lastHttp!!.second["Authorization"])
        // ...unless the server sends the login itself.
        req("node.http", """{"target":{"ip":"10.42.0.7"},"path":"/api/status","auth":{"user":"admin","pass":"unit"}}""")
        assertEquals("Basic " + java.util.Base64.getEncoder().encodeToString("admin:unit".toByteArray()), host.lastHttp!!.second["Authorization"])
        // The board on USB, by the address the engine reports for it: its saved login, on port 80 only.
        req("node.http", """{"target":{"ip":"192.168.150.1"},"path":"/api/status"}""")
        assertEquals("Basic " + java.util.Base64.getEncoder().encodeToString("admin:secret".toByteArray()), host.lastHttp!!.second["Authorization"])
        req("node.http", """{"target":{"ip":"192.168.150.1","port":8080},"path":"/api/status"}""")
        assertEquals("http://192.168.150.1:8080/api/status", host.lastHttp!!.first)
        assertNull(host.lastHttp!!.second["Authorization"])
        // Listed in the board's /api/clients but not routed by the engine: not a target at all.
        assertEquals("forbidden", errorCode(req("node.http", """{"target":{"ip":"192.168.200.7"},"path":"/api/status"}""")))
    }

    private val signedAuth = "v1 kid=ba7d4e6aec199216 nonce=00112233445566778899aabb sig=" + "cd".repeat(32)

    @Test fun nodeHttpSignedRequestPassesXHlrAuthAndNoBasic() {
        host.replyHeaders = listOf("X-HLR-RSig" to "ee".repeat(32), "X-HLR-Next" to "112233445566778899aabbcc", "Connection" to "close")
        val args = JSONObject().put("target", JSONObject().put("serial", "0E5EA100DD60")).put("method", "POST").put("path", "/api/config")
            .put("query", JSONObject().put("if_rev", "0123456789abcdef").put("confirm_s", "120"))
            .put("body", "{}").put("contentType", "application/json").put("headers", JSONObject().put("X-HLR-Auth", signedAuth))
        val d = req("node.http", args.toString()).getJSONObject("data")
        val (url, headers) = host.lastHttp!!
        // The board on USB has a saved login, but a signed request never carries Basic auth.
        assertNull(headers["Authorization"])
        assertEquals(signedAuth, headers["X-HLR-Auth"])
        assertEquals("SegAP", headers["X-Requested-With"])
        assertEquals("http://192.168.150.1/api/config?confirm_s=120&if_rev=0123456789abcdef", url)
        // The answer's X-HLR-* headers come back, nothing else.
        val h = d.getJSONObject("headers")
        assertEquals(setOf("X-HLR-RSig", "X-HLR-Next"), h.keys().asSequence().toSet())
        assertEquals("112233445566778899aabbcc", h.getString("X-HLR-Next"))
        // With Basic auth too: refused before anything is sent.
        val calls = host.httpCalls
        assertEquals("invalid", errorCode(req("node.http", JSONObject(args.toString()).put("auth", JSONObject().put("user", "a").put("pass", "b")).toString())))
        // Another header: refused.
        assertEquals("invalid", errorCode(req("node.http", JSONObject(args.toString()).put("headers", JSONObject().put("Authorization", "Basic x")).toString())))
        assertEquals(calls, host.httpCalls)
    }

    @Test fun nodeHttpRefusesDestructivePathsUnlessDangerous() {
        val calls = host.httpCalls
        for (p in listOf("/api/factory", "/api/usb/flashmode", "/api/mgmt/unpair")) {
            val r = req("node.http", """{"target":{"serial":"0E5EA100DD60"},"method":"POST","path":"$p"}""")
            assertEquals(p, "forbidden", errorCode(r))
        }
        assertEquals(calls, host.httpCalls)
        assertTrue(req("node.http", """{"target":{"serial":"0E5EA100DD60"},"method":"POST","path":"/api/factory","dangerous":true}""").getBoolean("ok"))
        assertEquals("http://192.168.150.1/api/factory", host.lastHttp!!.first)
    }

    @Test fun answerHoldsTheWakeLockUntilTheResIsSent() {
        var released = 0
        val hold = Hold { released++ }
        val sent = mutableListOf<JSONObject>()
        runBlocking {
            ops.answer(MgmtProtocol.Req("r-9", "config.get", JSONObject(), 15_000), hold) { res ->
                assertEquals("still held while the answer goes out", 0, released)
                sent += res
            }
        }
        assertEquals("r-9", sent.single().getString("id"))
        assertEquals(1, released)
        // A send that fails (the socket is gone) still lets go.
        try {
            runBlocking { ops.answer(MgmtProtocol.Req("r-10", "status.get", JSONObject(), 15_000), hold) { throw IllegalStateException("closed") } }
            fail("expected the send's failure")
        } catch (e: IllegalStateException) {
            assertEquals("closed", e.message)
        }
        assertEquals(2, released)
    }

    @Test fun nodeHttpUsesTheSavedLoginAndTheAllowlist() {
        val d = req("node.http", """{"target":{"serial":"0E5EA100DD60"},"method":"GET","path":"/api/status"}""").getJSONObject("data")
        assertEquals(200, d.getInt("status"))
        assertEquals("""{"fw":"1.7.0"}""", d.getString("body"))
        val (url, headers) = host.lastHttp!!
        assertEquals("http://192.168.150.1/api/status", url)
        assertEquals("SegAP", headers["X-Requested-With"])
        assertEquals("Basic " + java.util.Base64.getEncoder().encodeToString("admin:secret".toByteArray()), headers["Authorization"])
        assertEquals("forbidden", errorCode(req("node.http", """{"target":{"ip":"192.168.44.1"},"path":"/api/status"}""")))
        assertEquals("invalid", errorCode(req("node.http", """{"target":{"serial":"0E5EA100DD60"},"path":"/"}""")))
        assertEquals("unavailable", errorCode(req("node.http", """{"target":{"serial":"AABBCCDDEEFF"},"path":"/api/status"}""")))
    }

    @Test fun usbPairRelaysTheBoardsAnswerUnchanged() {
        val pub = "7b".repeat(32)
        val r = req("usb.pair", """{"serial":"0e:5e:a1:00:00:42","serverPub":"$pub"}""", timeoutMs = 60_000)
        val d = r.getJSONObject("data")
        // The board's answer as it gave it (extra keys too), the new logins for the server to keep.
        assertEquals(1, d.getJSONObject("pair").getInt("extra"))
        assertEquals("1cef34fc577dad9f", d.getJSONObject("pair").getString("kid"))
        assertEquals("Gen3ratedPassw0rd", d.getJSONObject("login").getString("pass"))
        assertEquals("Rescue4pPassw0rd", d.getString("apPass"))
        assertTrue(d.getJSONObject("config").getBoolean("reboot"))
        val (serial, plan) = host.pairs.single()
        assertEquals("0E5EA1000042", serial)
        assertEquals(Rc32Prepare.Plan(serverPub = pub), plan)
        // The server's own passwords, and autoUpdate left as it is.
        req("usb.pair", """{"serial":"0E5EA1000042","adminPass":"n3w-admin","apPass":"rescue-ap-1","autoUpdate":null}""", timeoutMs = 60_000)
        assertEquals(Rc32Prepare.Plan(adminPass = "n3w-admin", apPass = "rescue-ap-1", autoUpdate = null), host.pairs.last().second)
        req("usb.pair", """{"serial":"0E5EA1000042","setAdminPass":false,"setApPass":false,"autoUpdate":false}""", timeoutMs = 60_000)
        assertEquals(Rc32Prepare.Plan(setAdminPass = false, setApPass = false, autoUpdate = false), host.pairs.last().second)
    }

    @Test fun usbPairRefusals() {
        val pub = "7b".repeat(32)
        for (bad in listOf(
            "{}", """{"serial":"nope"}""", """{"serial":"0E5EA1000042","serverPub":"${pub.uppercase()}"}""",
            """{"serial":"0E5EA1000042","serverPub":"abcd"}""", """{"serial":"0E5EA1000042","serverPub":5}""",
            """{"serial":"0E5EA1000042","adminPass":"abc"}""", """{"serial":"0E5EA1000042","apPass":"short"}""",
            """{"serial":"0E5EA1000042","setAdminPass":false,"adminPass":"n3w-admin"}""",
            """{"serial":"0E5EA1000042","setApPass":"no"}""", """{"serial":"0E5EA1000042","autoUpdate":"on"}""",
        )) {
            assertEquals(bad, "invalid", errorCode(req("usb.pair", bad, timeoutMs = 60_000)))
        }
        // Four console exchanges take seconds each: a request that can't wait for them is refused up front.
        assertEquals("invalid", errorCode(req("usb.pair", """{"serial":"0E5EA1000042"}""", timeoutMs = 15_000)))
        assertTrue(host.pairs.isEmpty())
        // No root: nothing to talk to the board with.
        host.root = false
        assertEquals("unavailable", errorCode(req("usb.pair", """{"serial":"0E5EA1000042"}""", timeoutMs = 60_000)))
        host.root = true
        // The board's refusals keep their codes.
        for ((k, code) in listOf(Rc32Prepare.Kind.BUSY to "busy", Rc32Prepare.Kind.UNAVAILABLE to "unavailable", Rc32Prepare.Kind.FAILED to "failed")) {
            host.pairFailure = Rc32Prepare.PrepareError(k, "The RC32 refused to pair: not now")
            val r = req("usb.pair", """{"serial":"0E5EA1000042","serverPub":"$pub"}""", timeoutMs = 60_000)
            assertEquals(code, errorCode(r))
            assertEquals("The RC32 refused to pair: not now", r.getJSONObject("error").getString("message"))
        }
    }

    @Test fun boardLogin() {
        assertTrue(req("rc32.login.set", """{"serial":"0e:5e:a1:00:dd:60","user":"admin","pass":"n3w"}""").getBoolean("ok"))
        assertEquals(Triple("0E5EA100DD60", "admin", "n3w"), host.login)
        assertEquals("invalid", errorCode(req("rc32.login.set", """{"serial":"x","user":"admin","pass":"n3w"}""")))
        assertEquals("invalid", errorCode(req("rc32.login.set", """{"serial":"0E5EA100DD60","user":"admin"}""")))
    }

    @Test fun slowOpsTimeOutAndFailuresAreReported() {
        host.snapshotDelayMs = 5_000
        val res = req("status.get", timeoutMs = 1_200)
        assertEquals("timeout", errorCode(res))
        assertEquals("r-1", res.getString("id"))
        // A host that throws: "failed", with its message; an OpError keeps its code.
        val throwing = AgentOps(object : AgentHost by host {
            override suspend fun snapshot(): JSONObject = throw IllegalStateException("engine gone")
            override fun watch(seconds: Int): Long = throw OpError("unavailable", "not now")
        })
        val f = runBlocking { throwing.handle(MgmtProtocol.Req("r-2", "status.get", JSONObject(), 15_000)) }
        assertEquals("failed", errorCode(f))
        assertEquals("engine gone", f.getJSONObject("error").getString("message"))
        val u = runBlocking { throwing.handle(MgmtProtocol.Req("r-3", "watch.set", JSONObject().put("seconds", 5), 15_000)) }
        assertEquals("unavailable", errorCode(u))
    }

    // ---------------------------------------------------------------- HaLowRouter 1.10: arms, images, tunnels

    private val signed = "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=" + "c".repeat(64)
    private val token = "00112233445566778899aabbccddeeff"

    private fun confirm(target: String, rev: String) =
        """{"target":$target,"method":"POST","path":"/api/config/confirm","query":{"rev":"$rev"},"contentType":"application/json","body":"",
            "headers":{"X-HLR-Auth":"$signed"},"timeoutMs":10000}"""

    private fun arm(id: String, vararg confirms: String, downMs: Int = 15000, validMs: Int = 92000) =
        """{"armId":"$id","downMs":$downMs,"validMs":$validMs,"confirms":[${confirms.joinToString(",")}]}"""

    @Test fun confirmArmChecksEveryEntryLikeNodeHttp() {
        val ok = arm(
            "job17-lq3k2x", confirm("""{"serial":"0E5EA100DD60"}""", "1a2b3c4d5e6f7081"), confirm("""{"ip":"10.42.0.100"}""", "77aa01c3e9d2b456"),
            confirm("""{"via":{"serial":"0E5EA100DD60","port":8080,"token":"$token"},"ip":"192.168.77.9","port":80}""", "99bb01c3e9d2b456"),
        )
        val r = req("node.confirm.arm", ok)
        assertTrue(r.toString(), r.getBoolean("ok"))
        assertEquals(3, r.getJSONObject("data").getInt("armed"))
        assertEquals("job17-lq3k2x", r.getJSONObject("data").getString("armId"))
        val c = confirm("""{"ip":"10.42.0.100"}""", "77aa01c3e9d2b456")
        for ((i, bad) in listOf(
            arm("a b", c), arm("a", c, downMs = 999), arm("a", c, downMs = 60001), arm("a", c, validMs = 120001), arm("a"),
            arm("a", *Array(17) { c }),
            arm("a", c.replace("\"POST\"", "\"GET\"")), arm("a", c.replace("\"POST\"", "\"post\"")),
            arm("a", c.replace("/api/config/confirm", "/api/config")), arm("a", c.replace("/api/config/confirm", "/api/config/confirm/")),
            arm("a", c.replace("\"headers\":{\"X-HLR-Auth\":\"$signed\"},", "")),
            arm("a", c.replace("\"body\":\"\"", "\"body\":\"{}\"")),
            arm("a", c.replace("\"body\":\"\"", "\"dangerous\":false")),
            arm("a", c.replace("\"body\":\"\"", "\"auth\":{\"user\":\"admin\",\"pass\":\"x\"}")),
            arm("a", confirm("""{"ip":"192.168.77.1"}""", "77aa01c3e9d2b456")), // not routed: node.http says forbidden
            arm("a", confirm("""{"serial":"0E5EA100DDC4"}""", "77aa01c3e9d2b456")), // not on this phone's USB
        ).withIndex()) assertEquals("case $i", "invalid", errorCode(req("node.confirm.arm", bad)))
        // at most 8 arms: a ninth new id is busy, the same id replaces it
        for (i in 2..8) assertTrue(req("node.confirm.arm", arm("arm-$i", c)).getBoolean("ok"))
        assertEquals("busy", errorCode(req("node.confirm.arm", arm("arm-9", c))))
        assertTrue(req("node.confirm.arm", ok).getBoolean("ok"))
        assertTrue(req("node.confirm.cancel", """{"armId":"arm-2"}""").getJSONObject("data").getBoolean("cancelled"))
        val again = req("node.confirm.cancel", """{"armId":"arm-2"}""").getJSONObject("data")
        assertFalse(again.getBoolean("cancelled"))
        assertTrue(again.isNull("delivered"))
        assertEquals("invalid", errorCode(req("node.confirm.cancel", """{"armId":""}""")))
    }

    @Test fun deliveryStopsAtTheFirstConfirmThatIsNot2xx() = runBlocking {
        host.statusFor = { url -> if ("10.42.0.101" in url) 409 else 200 }
        host.replyHeaders = listOf("x-hlr-rsig" to "e".repeat(64), "X-HLR-Next" to "112233445566778899aabbcc")
        assertTrue(req("node.confirm.arm", arm("j1", confirm("""{"ip":"10.42.0.100"}""", "1a2b3c4d5e6f7081"),
            confirm("""{"ip":"10.42.0.101"}""", "77aa01c3e9d2b456"), confirm("""{"ip":"10.42.0.102"}""", "99bb01c3e9d2b456"))).getBoolean("ok"))
        ops.arms.frame()
        host.clock += 15_000
        val due = ops.arms.due()
        assertEquals(1, due.size)
        val data = ops.deliver(due[0])
        ops.arms.finished()
        assertEquals("j1", data.getString("armId"))
        assertEquals("silent", data.getString("reason"))
        val results = data.getJSONArray("results")
        assertEquals(2, results.length())
        assertEquals(200, results.getJSONObject(0).getInt("status"))
        assertEquals("e".repeat(64), results.getJSONObject(0).getJSONObject("headers").getString("X-HLR-RSig"))
        assertEquals(409, results.getJSONObject(1).getInt("status"))
        assertEquals(2, host.calls.size)
        assertTrue(host.calls[0].first.endsWith("10.42.0.100/api/config/confirm?rev=1a2b3c4d5e6f7081"))
        assertEquals(signed, host.calls[0].second["X-HLR-Auth"])
        assertNull(host.calls[0].second["Authorization"])
        val c = req("node.confirm.cancel", """{"armId":"j1"}""").getJSONObject("data")
        assertFalse(c.getBoolean("cancelled"))
        assertEquals(2, c.getInt("delivered"))
        // no answer at all: the error, and nothing after it
        host.calls.clear()
        host.statusFor = { null }
        assertTrue(req("node.confirm.arm", arm("j2", confirm("""{"ip":"10.42.0.100"}""", "1a2b3c4d5e6f7081"),
            confirm("""{"ip":"10.42.0.102"}""", "99bb01c3e9d2b456"))).getBoolean("ok"))
        ops.arms.frame()
        host.clock += 15_000
        val d2 = ops.deliver(ops.arms.due().single())
        ops.arms.finished()
        val r0 = d2.getJSONArray("results").getJSONObject(0)
        assertTrue(r0.isNull("status"))
        assertEquals("unavailable", r0.getJSONObject("error").getString("code"))
        assertEquals(1, d2.getJSONArray("results").length())
        assertEquals(1, host.calls.size)
    }

    @Test fun blobsThroughTheOps() {
        host.blobs = java.io.File.createTempFile("segap-blobs", "").also { it.delete(); it.mkdirs(); it.deleteOnExit() }
        val img = "a tiny fictional image".toByteArray()
        val sha = java.security.MessageDigest.getInstance("SHA-256").digest(img).joinToString("") { "%02x".format(it) }
        val b64 = java.util.Base64.getEncoder().encodeToString(img)
        val put = req("node.blob.put", """{"blobId":"tiny","size":${img.size},"sha256":"$sha","offset":0,"data":"$b64"}""")
        assertTrue(put.toString(), put.getJSONObject("data").getBoolean("complete"))
        val upload = """{"target":{"via":{"serial":"0E5EA100DD60","port":8080,"token":"$token"},"ip":"192.168.77.9","port":80},"method":"POST",
            "path":"/api/ota","query":{"size":"${img.size}","sha256":"$sha"},"headers":{"X-HLR-Auth":"$signed"},
            "bodyBlob":{"blobId":"tiny","field":"firmware","filename":"tiny.bin"},"timeoutMs":120000}"""
        assertTrue(req("node.http", upload, 130_000).getBoolean("ok"))
        val (url, headers, extra) = host.calls.single()
        assertEquals("http://192.168.77.9/api/ota?sha256=$sha&size=${img.size}", url)
        assertEquals(signed, headers["X-HLR-Auth"])
        assertEquals("192.168.150.1", extra.first?.peer)
        assertEquals(8080, extra.first?.viaPort)
        assertEquals("firmware", extra.second?.field)
        assertEquals(img.size.toLong(), extra.second?.size)
        assertEquals("invalid", errorCode(req("node.http", upload.replace("\"tiny\",\"field", "\"other\",\"field"), 130_000)))
        assertTrue(req("node.blob.drop", """{"blobId":"tiny"}""").getJSONObject("data").getBoolean("dropped"))
        assertFalse(req("node.blob.drop", """{"blobId":"tiny"}""").getJSONObject("data").getBoolean("dropped"))
        assertEquals("invalid", errorCode(req("node.http", upload, 130_000)))
        assertEquals("invalid", errorCode(req("node.blob.drop", """{"blobId":"../x"}""")))
    }

    @Test fun capsHavePhase2() {
        assertTrue(MgmtProtocol.CAPS.containsAll(listOf("node.tunnel", "node.confirm", "node.blob", "tailscale-nodes")))
    }
}
