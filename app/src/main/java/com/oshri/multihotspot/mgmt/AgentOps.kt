package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.engine.TsKeyLogin
import com.oshri.multihotspot.mgmt.MgmtProtocol.Codes
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.netmap.PingResult
import com.oshri.multihotspot.rc32.Rc32Prepare
import com.oshri.multihotspot.rc32.UsbOps
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt

/** What the server's requests act on: the app (HotspotController and co.). Faked in the unit tests. */
interface AgentHost {
    /** The saved config. */
    val config: HotspotConfig
    /** Non-null while the hotspot starts or stops: what is happening. */
    val busy: String?
    val engineState: EngineState
    /** The problem the app shows after a failed start or stop. */
    val error: String?
    val backend: BackendKind?

    /**
     * The engine that owns the hotspot (started it and hasn't reported it off) while SegAP can still reach it; null
     * when none does (HotspotController.engineLocked without the busy part).
     */
    val hotspotOwner: BackendKind?

    /** What has to be fixed before the hotspot can start with [c] (HotspotController.problems). */
    fun startProblems(c: HotspotConfig): List<String>

    /** USB link problems that stop the app from saving [c] (Validation.usbLinks). */
    fun linkProblems(c: HotspotConfig): List<String>

    /**
     * Whether root is there for a USB link change (links are root only, as in the app's link controls): unknown or
     * missing root is asked again, as a start asks it (HotspotController.rootForRequest).
     */
    suspend fun rootForUsb(): Boolean

    /**
     * Saves [c] as the app's editors save its parts (HotspotController.saveFromServer: USB links apply at once and a
     * plugged-in RC32 is told a new address; the hotspot's settings at Apply changes); returns the config saved.
     */
    suspend fun saveConfig(c: HotspotConfig): HotspotConfig

    /**
     * The saved config's access policy share changed: the root engine applies it now, in the background, without
     * restarting the hotspot (HotspotController.applyAclAsync). What it applied is in the telemetry.
     */
    fun applyAcl()

    /**
     * ts.authkey: signs network [group]'s Tailscale node (the root engine's instance for its exit node or shared
     * subnet) in with the management server's one-off [key] under [hostname] (kept for its later logins), waiting for
     * the login (Engine.tailscaleAuthKey). The key is never kept, logged or put in an error.
     */
    suspend fun tsAuthKey(group: String, key: String, hostname: String?): com.oshri.multihotspot.engine.TsKeyLogin.Outcome =
        throw OpError(Codes.UNAVAILABLE, "No per-network Tailscale nodes here")

    /** ts.logout: signs network [group]'s node out and forgets it; its Tailscale node id when it was known. */
    suspend fun tsLogout(group: String): String? = throw OpError(Codes.UNAVAILABLE, "No per-network Tailscale nodes here")

    /**
     * Whether what is on the air differs from [c]: a running hotspot that needs Apply changes
     * (HotspotController.needsApply), or a start or stop under way.
     */
    fun needsApply(c: HotspotConfig): Boolean

    /** HotspotController.selectProfile: null, or the message the app shows. Not reported as config.changed. */
    suspend fun selectProfile(id: String): String?

    /** HotspotController.setNetworkEnabled: null, or the message the app shows. Not reported as config.changed. */
    suspend fun setNetworkEnabled(groupId: String, on: Boolean): String?

    /** Starts the hotspot (applies the saved config when it runs); not cancelled when the caller gives up. */
    suspend fun startHotspot(): Boolean

    suspend fun stopHotspot()

    suspend fun refresh()

    /** `status.get`: a `tel` without t/seq. */
    suspend fun snapshot(): JSONObject

    /** Watch mode for [seconds] (0 stops); returns until when (epoch ms). */
    fun watch(seconds: Int): Long

    /** The engine log, as the Logs tab shows it. */
    fun appLog(): List<String>

    suspend fun radioLog(): String

    /** The last [lines] of the USB part's log; null without root. */
    suspend fun usbLog(lines: Int): String?

    /** ping's output; null if ping couldn't run. */
    suspend fun ping(target: String, count: Int, timeoutS: Int): String?

    fun boards(): List<NodeHttp.Board>

    /** The login SegAP keeps for the board with [serial]: user to password. */
    fun boardLogin(serial: String): Pair<String, String>

    fun setBoardLogin(serial: String, user: String, pass: String)

    /**
     * usb.pair: prepares the board with [serial] over its USB console (HotspotController.prepareRc32). Throws
     * [Rc32Prepare.PrepareError].
     */
    suspend fun prepareBoard(serial: String, plan: Rc32Prepare.Plan): Rc32Prepare.Outcome

    /**
     * One HTTP exchange with a board ([BoardHttp]); throws [OpError] when there is no answer. Through the via unit's
     * tunnel when [tunnel] is set; [image] (a firmware image) as the multipart/form-data body instead of [body].
     */
    suspend fun http(
        method: String, url: String, headers: Map<String, String>, body: ByteArray?, contentType: String?, timeoutMs: Long,
        tunnel: NodeHttp.Tunnel? = null, image: NodeHttp.Image? = null,
    ): HttpAnswer

    /** Where the firmware images the server hands over are kept (node.blob); null: nowhere. */
    val blobDir: java.io.File? get() = null

    fun now(): Long = System.currentTimeMillis()

    /** Milliseconds that only go forward (the arms' and images' clocks). */
    fun elapsed(): Long = System.nanoTime() / 1_000_000
}

/** One board answer: its status, Content-Type, body and every header (names as received; the relay keeps X-HLR-*). */
class HttpAnswer(val status: Int, val contentType: String?, val body: ByteArray, val headers: List<Pair<String, String>> = emptyList())

/**
 * Answers the server's requests (PROTOCOL.md `req`/`res`). [handle] always returns exactly one `res` for a request:
 * a result, or an error with one of [MgmtProtocol.Codes]; it never throws except when its caller is cancelled.
 */
class AgentOps(private val host: AgentHost) {

    /** The pre-signed confirms held (node.confirm). */
    val arms = ConfirmArms(host::elapsed)

    /** The firmware images held (node.blob). */
    val blobs = BlobStore({ host.blobDir }, host::elapsed)

    /**
     * Answers [req] through [send] while [awake] keeps the phone awake: taken when the request's frame arrived, it is
     * released only once the `res` is sent (or the answer given up), so a request that runs root commands isn't
     * suspended halfway with the screen off.
     */
    suspend fun answer(req: MgmtProtocol.Req, awake: Hold, send: (JSONObject) -> Unit) {
        try {
            send(handle(req))
        } finally {
            awake.release()
        }
    }

    suspend fun handle(req: MgmtProtocol.Req): JSONObject {
        // Answer a little before the server gives up waiting, so it hears "timeout" rather than nothing.
        val budget = (req.timeoutMs - ANSWER_MARGIN_MS).coerceAtLeast(MIN_BUDGET_MS)
        return try {
            MgmtProtocol.res(req.id, withTimeout(budget) { run(req) })
        } catch (e: TimeoutCancellationException) {
            MgmtProtocol.resError(req.id, Codes.TIMEOUT, "No result within ${req.timeoutMs} ms")
        } catch (e: OpError) {
            MgmtProtocol.resError(req.id, e.code, e.message ?: e.code, e.details)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            MgmtProtocol.resError(req.id, Codes.FAILED, e.message ?: e.javaClass.simpleName)
        }
    }

    private suspend fun run(req: MgmtProtocol.Req): Any {
        val a = req.args
        return when (req.op) {
            "config.get" -> savedConfig(host.config)
            "config.put" -> configPut(a)
            // The server stores the config these answer with (no config.changed for them).
            "profile.select" -> {
                val id = string(a, "id")
                notBusy()
                host.selectProfile(id)?.let { throw OpError(Codes.INVALID, it) }
                savedConfig(host.config)
            }
            "network.enable" -> {
                val groupId = string(a, "groupId")
                val on = bool(a, "on")
                notBusy()
                host.setNetworkEnabled(groupId, on)?.let { throw OpError(Codes.INVALID, it) }
                savedConfig(host.config)
            }
            "hotspot.start" -> start()
            "hotspot.stop" -> stop()
            "status.get" -> host.snapshot()
            "watch.set" -> JSONObject().put("until", host.watch(int(a, "seconds", 0..300, null)))
            "logs.get" -> logs(a)
            "diag.ping" -> ping(a)
            "node.http" -> relay(NodeHttp.parse(a, req.timeoutMs))
            "node.confirm.arm" -> confirmArm(a)
            "node.confirm.cancel" -> arms.cancel(armId(a))
            "node.blob.put" -> blobs.put(BlobStore.parse(a))
            "node.blob.drop" -> {
                val id = (a.opt("blobId") as? String)?.takeIf { NodeHttp.ID.matches(it) } ?: throw invalid("blobId must be 1-64 letters, digits or . _ : -")
                JSONObject().put("dropped", blobs.drop(id))
            }
            "rc32.login.set" -> loginSet(a)
            "ts.authkey" -> tsAuthKey(a)
            "ts.logout" -> tsLogout(a)
            "usb.pair" -> usbPair(a, req.timeoutMs)
            else -> throw OpError(Codes.UNKNOWN_OP, "Unknown op '${req.op.take(64)}'")
        }
    }

    private suspend fun configPut(a: JSONObject): JSONObject {
        val incoming = a.optJSONObject("config") ?: throw invalid("config is missing")
        val baseRev = a.opt("baseRev") as? String ?: throw invalid("baseRev is missing")
        val current = host.config
        val rev = MgmtProtocol.configRev(current)
        if (baseRev != rev) {
            throw OpError(
                Codes.CONFLICT, "The config on the phone changed since that revision",
                JSONObject().put("config", ConfigStore.toJson(current)).put("rev", rev),
            )
        }
        val candidate = try {
            ConfigStore.fromJson(incoming)
        } catch (e: Exception) {
            val p = "The config can't be read: ${e.message ?: e.javaClass.simpleName}"
            throw OpError(Codes.INVALID, p, JSONArray().put(p))
        }
        // What starting needs; every network, switched on or not, as the network editor checks each; the links.
        val problems = (host.startProblems(candidate) + Validation.forSave(candidate) + host.linkProblems(candidate)).distinct()
        refuse(problems)
        // What only the app's own steps may change.
        refuse(directionChanges(current, candidate))
        engineChange(current, candidate)
        // Without root a link change would reach neither the engine nor a board, though the answer said it applied.
        if (UsbOps.linkChangesNeedRoot(current, candidate) && !host.rootForUsb()) {
            throw OpError(Codes.UNAVAILABLE, "USB links need root (Magisk), and SegAP has no root on this phone: link changes can't be applied")
        }
        // The root check may have taken seconds (su, a Magisk prompt): an edit made in the app meanwhile wins.
        val now = host.config
        val nowRev = MgmtProtocol.configRev(now)
        if (nowRev != rev) {
            throw OpError(
                Codes.CONFLICT, "The config on the phone changed since that revision",
                JSONObject().put("config", ConfigStore.toJson(now)).put("rev", nowRev),
            )
        }
        val saved = host.saveConfig(candidate)
        // The access policy never waits for Apply (it isn't part of needsApply).
        if (saved.acl != now.acl) host.applyAcl()
        // What the phone saved (it may differ: the profile in use takes the settings, unreadable links are dropped).
        return savedConfig(saved).put("applied", !host.needsApply(saved))
    }

    /**
     * ts.authkey (server/PROTOCOL.md, NODE-NAMING.md): { state, nodeId? } once the login finished. Refused (invalid)
     * for a network the phone hasn't, or one without a node (no exit node, no shared subnet); unavailable without the
     * root engine. Whatever goes wrong, the key never comes back in the answer.
     */
    private suspend fun tsAuthKey(a: JSONObject): JSONObject {
        val group = string(a, "group")
        val key = (a.opt("key") as? String)?.trim() ?: throw invalid("key is missing")
        if (!TsKeyLogin.keyOk(key)) throw invalid("that is not a Tailscale auth key (tskey-...)")
        val hostname = when (val h = a.opt("hostname")) {
            null, JSONObject.NULL -> null
            is String -> h.trim().lowercase().takeIf { TsKeyLogin.hostnameOk(it) }
                ?: throw invalid("hostname must be one DNS label: lowercase letters, digits and -, at most 63")
            else -> throw invalid("hostname must be a string")
        }
        tsGroup(group)
        notBusy()
        val r = try {
            host.tsAuthKey(group, key, hostname)
        } catch (e: OpError) {
            throw OpError(e.code, TsKeyLogin.redact(e.message ?: e.code, key))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            throw OpError(Codes.FAILED, TsKeyLogin.redact(e.message ?: e.javaClass.simpleName, key))
        }
        if (!r.ok) throw OpError(r.code ?: Codes.FAILED, TsKeyLogin.redact(r.message ?: "the login failed", key))
        return JSONObject().put("state", r.state).apply { r.nodeId?.let { put("nodeId", it) } }
    }

    /** ts.logout: { state: "NeedsLogin", nodeId? } once the node is signed out (a new login is needed). */
    private suspend fun tsLogout(a: JSONObject): JSONObject {
        val group = string(a, "group")
        tsGroup(group)
        notBusy()
        val id = host.tsLogout(group)
        return JSONObject().put("state", "NeedsLogin").apply { id?.let { put("nodeId", it) } }
    }

    /** A network of the saved config that has a Tailscale node, on the root engine (Shizuku runs no such nodes). */
    private fun tsGroup(group: String) {
        if (host.backend == BackendKind.SHIZUKU) {
            throw OpError(Codes.UNAVAILABLE, "The hotspot runs on Shizuku, which has no per-network Tailscale nodes (they need root)")
        }
        val g = host.config.group(group) ?: throw invalid("No network $group on this phone")
        if (!g.enabled) throw invalid("Network ${g.name} is switched off: it has no Tailscale node")
        if (!g.hasTailscaleInstance) throw invalid("Network ${g.name} has no Tailscale node (no exit node, not shared with the tailnet)")
    }

    private fun refuse(problems: List<String>) {
        if (problems.isNotEmpty()) throw OpError(Codes.INVALID, "The phone refuses this config:\n" + problems.joinToString("\n"), JSONArray(problems))
    }

    /**
     * Which side of a USB link is the router changes only in the app: the RC32 is switched over its console first,
     * and nothing changes if that fails (HotspotController.setUsbLinkDirection).
     */
    private fun directionChanges(current: HotspotConfig, candidate: HotspotConfig): List<String> =
        candidate.usbLinks.filter { l -> current.usbLink(l.id)?.let { it.mode != l.mode } == true }
            .map { "${it.name.ifBlank { it.id }}: change the direction in the app (it switches the RC32 first)" } +
            // The same for a managed HaLow network: the RC32's NAT changes over its console first (a new link too).
            candidate.usbLinks.filter { l -> l.managedHalow != (current.usbLink(l.id)?.managedHalow ?: false) }
                .map { "${it.name.ifBlank { it.id }}: turn the managed HaLow network on or off in the app (it sets the RC32 first)" }

    /**
     * A new engine for the profile in use (the config's own engine choice, which the profile in use takes): refused
     * while an engine owns the hotspot. The app would stop the hotspot and start it again on the new engine; from the
     * server, should that start fail (Shizuku not running, root refused), the phone would be left without its
     * hotspot and no one there to see why. Stop it first (hotspot.stop), then save, then start.
     */
    private fun engineChange(current: HotspotConfig, candidate: HotspotConfig) {
        val was = current.engineMode ?: EngineMode.AUTO
        val now = candidate.engineMode ?: EngineMode.AUTO
        if (now == was) return
        notBusy()
        val owner = host.hotspotOwner ?: return
        val p = "The hotspot runs on ${owner.label}: stop it before changing the engine of the profile in use " +
            "(${engineName(was)} to ${engineName(now)})"
        throw OpError(Codes.INVALID, p, JSONArray().put(p))
    }

    private fun engineName(m: EngineMode) = when (m) {
        EngineMode.AUTO -> "Automatic"
        EngineMode.ROOT -> "Root"
        EngineMode.SHIZUKU -> "Shizuku"
    }

    /** The saved config and its revision (config.get, and what the requests that change it answer with). */
    private fun savedConfig(c: HotspotConfig): JSONObject =
        JSONObject().put("rev", MgmtProtocol.configRev(c)).put("config", ConfigStore.toJson(c))

    /** Starts the hotspot, or applies the saved config to the running one (a restart), as Start / Apply changes do. */
    private suspend fun start(): JSONObject {
        notBusy()
        val problems = host.startProblems(host.config)
        if (problems.isNotEmpty()) throw OpError(Codes.INVALID, "Fix before starting:\n" + problems.joinToString("\n"), JSONArray(problems))
        val ok = host.startHotspot()
        settle()
        val st = host.engineState
        if (ok && st == EngineState.RUNNING) return JSONObject().put("state", st.name)
        throw OpError(Codes.FAILED, host.error ?: "The hotspot didn't start (${st.name.lowercase()})", JSONObject().put("state", st.name))
    }

    private suspend fun stop(): JSONObject {
        notBusy()
        host.stopHotspot()
        settle()
        val st = host.engineState
        if (st == EngineState.RUNNING || st == EngineState.STARTING) {
            throw OpError(Codes.FAILED, host.error ?: "The hotspot is still on", JSONObject().put("state", st.name))
        }
        return JSONObject().put("state", st.name)
    }

    /** Until the engine has left "starting" (the request's own timeout ends the wait). */
    private suspend fun settle() {
        while (host.engineState == EngineState.STARTING) {
            delay(1_000)
            host.refresh()
        }
    }

    private suspend fun logs(a: JSONObject): JSONObject {
        val kind = string(a, "kind")
        val lines = int(a, "lines", 1..MAX_LOG_LINES, DEFAULT_LOG_LINES)
        val text = when (kind) {
            "app" -> host.appLog().takeLast(lines).joinToString("\n")
            "radio" -> when (host.backend) {
                null -> throw OpError(Codes.UNAVAILABLE, "No engine: neither root nor Shizuku can be used")
                BackendKind.SHIZUKU -> throw OpError(Codes.UNAVAILABLE, "The Shizuku engine has no radio log of its own: its log is the app log")
                BackendKind.ROOT -> host.radioLog().lines().takeLast(lines).joinToString("\n")
            }
            "usb" -> host.usbLog(lines) ?: throw OpError(Codes.UNAVAILABLE, "The USB log needs root")
            else -> throw invalid("kind must be app, radio or usb")
        }
        return JSONObject().put("text", text)
    }

    private suspend fun ping(a: JSONObject): JSONObject {
        val target = string(a, "target").trim()
        if (!pingTargetOk(target)) throw invalid("target must be an IPv4 address or a host name")
        val count = int(a, "count", 1..10, 4)
        val timeoutS = int(a, "timeoutS", 1..10, 2)
        val out = host.ping(target, count, timeoutS) ?: throw OpError(Codes.UNAVAILABLE, "ping can't run on this phone")
        return pingResult(PingResult.parse(target, out, host.now()), count, out)
    }

    /** Sends a node.http call (also an armed confirm being delivered) and returns its data. */
    suspend fun relay(r: NodeHttp.Request): JSONObject {
        val use = r.blob?.let { blobs.open(it.blobId) }
        val image = r.blob?.let { ref -> use?.let { NodeHttp.Image(it.file, it.size, ref.field, ref.filename) } }
        try {
            val dest = NodeHttp.resolve(r.target, host.boards())
            // A signed request carries its own proof: never Basic auth with it (docs/MGMT.md §11).
            val login = if (r.signed) null else r.auth ?: dest.loginSerial?.let { host.boardLogin(it) }
            val post = r.method == "POST" && use == null
            val answer = host.http(
                r.method, NodeHttp.url(dest, r.path, r.query), NodeHttp.headers(login, r.headers),
                if (post) (r.body ?: "").toByteArray(Charsets.UTF_8) else null,
                if (post) r.contentType ?: "application/json" else null,
                r.timeoutMs, dest.tunnel, image,
            )
            return NodeHttp.result(answer.status, answer.contentType, answer.body, answer.headers)
        } finally {
            use?.release?.invoke()
        }
    }

    /**
     * node.confirm.arm (PROTOCOL.md "Pre-signed confirms"): every confirm is checked as node.http checks it, its target
     * resolved too; an entry node.http would refuse makes the whole arm invalid (nothing is armed).
     */
    private fun confirmArm(a: JSONObject): JSONObject {
        val id = armId(a)
        val down = int(a, "downMs", 1_000..60_000, null)
        val valid = int(a, "validMs", 1_000..120_000, null)
        val list = a.opt("confirms") as? JSONArray ?: throw invalid("confirms must be a list of node.http args")
        if (list.length() !in 1..ConfirmArms.MAX_CONFIRMS) throw invalid("confirms must hold 1-${ConfirmArms.MAX_CONFIRMS} entries")
        val boards = host.boards()
        val requests = (0 until list.length()).map { i ->
            try {
                armedConfirm(list.opt(i) as? JSONObject ?: throw invalid("not an object"), boards)
            } catch (e: OpError) {
                throw invalid("confirms[$i]: ${e.message}")
            }
        }
        val arm = ConfirmArms.Arm(id, down.toLong(), valid.toLong(), requests)
        return JSONObject().put("armId", id).put("armed", arms.arm(arm))
    }

    /** One armed confirm: a node.http POST to a confirm path, signed, without auth, dangerous or a body. */
    private fun armedConfirm(c: JSONObject, boards: List<NodeHttp.Board>): NodeHttp.Request {
        if (c.opt("method") != "POST") throw invalid("method must be POST")
        if (c.opt("path") !in ConfirmArms.CONFIRM_PATHS) throw invalid("path must be /api/config/confirm or /api/fwup/confirm")
        for (k in listOf("auth", "dangerous", "bodyBlob")) if (c.has(k) && !c.isNull(k)) throw invalid("$k isn't allowed in a confirm")
        if (c.has("body") && !c.isNull("body") && c.opt("body") != "") throw invalid("a confirm has no body")
        // Its own timeoutMs (at most 60 s) applies, whatever the arm request's.
        val r = NodeHttp.parse(c, NodeHttp.MAX_TIMEOUT_MS + 2_000)
        if (!r.signed) throw invalid("a confirm must carry ${NodeHttp.AUTH_HEADER}")
        NodeHttp.resolve(r.target, boards)
        return r
    }

    /**
     * Delivers [arm] (the server went silent): its confirms one by one, in order, each exactly as node.http sends it,
     * stopping at the first one that fails or isn't 2xx. Returns the `node.confirm.delivered` data.
     */
    suspend fun deliver(arm: ConfirmArms.Arm): JSONObject {
        val results = mutableListOf<JSONObject>()
        for ((i, r) in arm.requests.withIndex()) {
            if (!arms.stillValid(arm)) break // its nonces are about to expire: the rest would be refused anyway
            var failure: OpError? = null
            val data: JSONObject? = try {
                relay(r)
            } catch (e: OpError) {
                failure = e
                null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failure = OpError(Codes.FAILED, e.message ?: e.javaClass.simpleName)
                null
            }
            arms.delivered(arm, i + 1)
            if (data == null) {
                results += ConfirmArms.errorResult(i, failure?.code ?: Codes.FAILED, failure?.message ?: "failed")
                break
            }
            results += ConfirmArms.answerResult(i, data)
            if (data.optInt("status") !in 200..299) break
        }
        return ConfirmArms.eventData(arm.id, results)
    }

    /**
     * usb.pair (PROTOCOL.md): prepares a board on this phone's USB for management over its console; on HaLowRouter 1.9
     * with the server's key it is paired too, and the board's answer goes back unchanged.
     */
    private suspend fun usbPair(a: JSONObject, reqTimeoutMs: Long): JSONObject {
        val (serial, plan) = parsePairArgs(a)
        // Each console exchange takes seconds (four of them): an answer the server stopped waiting for would lose a
        // pairing (it can only be repeated).
        if (reqTimeoutMs < MIN_PAIR_TIMEOUT_MS) throw invalid("usb.pair needs timeoutMs of at least $MIN_PAIR_TIMEOUT_MS")
        if (!host.rootForUsb()) throw OpError(Codes.UNAVAILABLE, "USB boards need root (Magisk), and SegAP has no root on this phone")
        return try {
            host.prepareBoard(serial, plan).toJson()
        } catch (e: Rc32Prepare.PrepareError) {
            val code = when (e.kind) {
                Rc32Prepare.Kind.INVALID -> Codes.INVALID
                Rc32Prepare.Kind.UNAVAILABLE -> Codes.UNAVAILABLE
                Rc32Prepare.Kind.BUSY -> Codes.BUSY
                Rc32Prepare.Kind.FAILED -> Codes.FAILED
            }
            throw OpError(code, e.message ?: code)
        }
    }

    private fun armId(a: JSONObject): String =
        (a.opt("armId") as? String)?.takeIf { NodeHttp.ID.matches(it) } ?: throw invalid("armId must be 1-64 letters, digits or . _ : -")

    private fun loginSet(a: JSONObject): JSONObject {
        val serial = UsbLink.normalizeSerial(string(a, "serial")) ?: throw invalid("serial is not an RC32 serial number")
        val user = (a.opt("user") as? String)?.trim().orEmpty()
        val pass = a.opt("pass") as? String ?: throw invalid("pass is missing")
        if (user.length > 64 || pass.length > 128 || user.contains(':') || (user + pass).any { it < ' ' }) throw invalid("user or pass is not valid")
        host.setBoardLogin(serial, user, pass)
        return JSONObject()
    }

    private fun notBusy() {
        host.busy?.let { throw OpError(Codes.BUSY, "Wait until the hotspot has finished ${it.trimEnd('.').lowercase()}") }
    }

    companion object {
        const val ANSWER_MARGIN_MS = 500L
        const val MIN_BUDGET_MS = 1_000L
        /** usb.pair: the least request timeout it accepts (PROTOCOL.md asks for 60 s). */
        const val MIN_PAIR_TIMEOUT_MS = 30_000L
        const val MAX_LOG_LINES = 2000
        const val DEFAULT_LOG_LINES = 500
        private const val MAX_PING_OUTPUT = 16_000

        private val HOST_NAME = Regex(
            "^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\\.?$",
        )

        /** An IPv4 literal or a DNS name: never anything ping could take as an option. */
        fun pingTargetOk(t: String): Boolean = NodeHttp.canonicalIpv4(t) || HOST_NAME.matches(t)

        /**
         * `diag.ping`'s answer from [r] (LinkProber's parser) for [count] echoes asked. Without a summary line (ping
         * stopped early) the echoes asked count as sent once any came back.
         */
        fun pingResult(r: PingResult, count: Int, output: String): JSONObject {
            val sent = r.sent.takeIf { it > 0 } ?: if (r.received > 0) maxOf(count, r.received) else 0
            val received = r.received.coerceAtMost(maxOf(sent, r.received))
            val loss = if (sent > 0) (sent - received).coerceAtLeast(0) * 100.0 / sent else 100.0
            fun ms(v: Float?): Any = v?.let { (it * 1000).roundToInt() / 1000.0 } ?: JSONObject.NULL
            return JSONObject()
                .put("sent", sent).put("received", received).put("lossPct", (loss * 10).roundToInt() / 10.0)
                .put("rttMinMs", ms(r.minMs)).put("rttAvgMs", ms(r.avgMs)).put("rttMaxMs", ms(r.maxMs))
                .put("output", output.takeLast(MAX_PING_OUTPUT))
        }

        private fun invalid(msg: String) = OpError(Codes.INVALID, msg)

        /**
         * usb.pair's args: serial (required), serverPub (64 lowercase hex), adminPass / apPass (else random ones),
         * setAdminPass / setApPass (default true), autoUpdate (default true; null leaves it). As segapd's ParsePairArgs.
         */
        fun parsePairArgs(a: JSONObject): Pair<String, Rc32Prepare.Plan> {
            val serial = UsbLink.normalizeSerial((a.opt("serial") as? String).orEmpty()) ?: throw invalid("serial is not an RC32 serial number")
            fun optString(key: String): String? = when (val v = a.opt(key)) {
                null, JSONObject.NULL -> null
                is String -> v
                else -> throw invalid("$key must be a string")
            }
            fun optBool(key: String, def: Boolean): Boolean = when (val v = a.opt(key)) {
                null -> def
                is Boolean -> v
                else -> throw invalid("$key must be true or false")
            }
            val pub = optString("serverPub")
            if (pub != null && !Rc32Prepare.serverPubOk(pub)) throw invalid("serverPub must be 64 lowercase hex digits (an X25519 public key)")
            val setAdmin = optBool("setAdminPass", true)
            val setAp = optBool("setApPass", true)
            val admin = optString("adminPass")
            if (admin != null) {
                if (!setAdmin) throw invalid("adminPass with setAdminPass false")
                UsbOps.adminPassProblem(admin)?.let { throw invalid("adminPass: ${it.lowercase()}") }
            }
            val ap = optString("apPass")
            if (ap != null) {
                if (!setAp) throw invalid("apPass with setApPass false")
                Rc32Prepare.apPassProblem(ap)?.let { throw invalid("apPass: $it") }
            }
            val autoUpdate = when (val v = a.opt("autoUpdate")) {
                null -> true
                JSONObject.NULL -> null
                is Boolean -> v
                else -> throw invalid("autoUpdate must be true, false or null")
            }
            return serial to Rc32Prepare.Plan(pub, setAdmin, admin, setAp, ap, autoUpdate)
        }

        private fun string(a: JSONObject, key: String): String =
            (a.opt(key) as? String)?.takeIf { it.isNotBlank() } ?: throw invalid("$key is missing")

        private fun bool(a: JSONObject, key: String): Boolean = a.opt(key) as? Boolean ?: throw invalid("$key must be true or false")

        /** A whole number in [range]; [default] when absent (null: required). */
        private fun int(a: JSONObject, key: String, range: IntRange, default: Int?): Int {
            val v = a.opt(key)
            if (v == null || v == JSONObject.NULL) return default ?: throw invalid("$key is missing")
            val n = (v as? Number)?.toDouble() ?: throw invalid("$key must be a number")
            if (n != Math.floor(n) || n < range.first || n > range.last) throw invalid("$key must be ${range.first}-${range.last}")
            return n.toInt()
        }
    }
}
