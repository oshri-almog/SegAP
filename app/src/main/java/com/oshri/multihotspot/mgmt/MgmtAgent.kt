package com.oshri.multihotspot.mgmt

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import com.oshri.multihotspot.BuildConfig
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.RootShell
import com.oshri.multihotspot.mgmt.MgmtProtocol.Codes
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.rc32.Rc32Events
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.rc32.Rc32Prepare
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.File
import java.net.ConnectException
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

/**
 * The management agent (server/PROTOCOL.md): enrolls this phone with a self-hosted management server, keeps a
 * WebSocket to it open (the phone dials out; the server is reachable only over Tailscale), sends telemetry, events
 * and answers the server's requests ([AgentOps]). Runs while [MgmtService] does: that is, while the phone is enrolled
 * and the user hasn't paused it. Reports made while the server can't be reached wait in [TelBuffer].
 */
object MgmtAgent {
    private const val TAG = "SegAP-mgmt"

    enum class Phase {
        /** Not enrolled. */
        OFF,
        /** Enrolled, the user paused it. */
        PAUSED,
        CONNECTING,
        CONNECTED,
        /**
         * Not connected: waiting until [State.retryAt] before the next attempt ([State.message] says why); 0: no
         * attempt planned (it starts once SegAP is on screen).
         */
        WAITING,
        /** The server refused this phone's token: nothing more until it is enrolled again. */
        REMOVED,
    }

    data class State(val phase: Phase, val message: String? = null, val retryAt: Long = 0L, val since: Long = 0L)

    const val REMOVED_MESSAGE = "This phone was removed from the management server"

    /** After enrolling with SegAP off screen: Android refuses to start the agent from the background. */
    const val OPEN_TO_CONNECT = "Android doesn't let SegAP connect from the background: it connects when SegAP is opened"

    private lateinit var appContext: Context
    private lateinit var store: MgmtStore
    private lateinit var buffer: TelBuffer
    private lateinit var seq: SeqCounter
    private lateinit var location: LocationTracker
    private lateinit var prepared: PreparedReports

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    /** Start/stop of the hotspot: they run to the end even when the request that asked gave up. */
    private val longOps = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val _settings = MutableStateFlow<MgmtSettings?>(null)
    val settings: StateFlow<MgmtSettings?> = _settings.asStateFlow()

    private val _state = MutableStateFlow(State(Phase.OFF))
    val state: StateFlow<State> = _state.asStateFlow()

    private val _pendingEnroll = MutableStateFlow<MgmtUrls.DeepLink?>(null)
    /** An enrollment link (segap://mgmt/enroll) waiting for the user to confirm it on the Management screen. */
    val pendingEnroll: StateFlow<MgmtUrls.DeepLink?> = _pendingEnroll.asStateFlow()

    private val _showScreen = MutableStateFlow(false)
    /** The Management screen should open (a link, or the notification was tapped). See [screenShown]. */
    val showScreen: StateFlow<Boolean> = _showScreen.asStateFlow()

    /** The agent runs (its service is up): the RC32 polling counts it as someone looking. */
    @Volatile var active = false
        private set

    private var runJob: Job? = null
    @Volatile private var session: Session? = null
    @Volatile private var welcome: MgmtProtocol.Welcome? = null
    /** A report now (the server's welcome, watch mode, a new location choice). */
    private val wakeTel = Channel<Unit>(Channel.CONFLATED)
    /** A connection attempt now (the user's "Try now"). */
    private val wakeConnect = Channel<Unit>(Channel.CONFLATED)
    /** The alarm woke the phone: the loops look at their clocks ([AgentClock.awaitDeadline]). */
    private val telTick = Channel<Unit>(Channel.CONFLATED)
    private val connectTick = Channel<Unit>(Channel.CONFLATED)
    /** The alarm's short hold, until the loop it woke has its own. */
    @Volatile private var alarmHold: Hold? = null
    @Volatile private var watchUntil = 0L
    private var watchHeld = false
    private val reqSlots = Semaphore(MAX_PARALLEL_REQS)
    private val ops by lazy { AgentOps(Host) }

    /** Revisions of config changes the server made (config.put, ...): not reported back as the user's. Main thread. */
    private val ownRevs = LinkedHashSet<String>()

    /**
     * A config.put is being saved (Main thread): the save may suspend after the config changed (reading the USB
     * status, setting up a board), and every revision the watcher sees meanwhile is the server's own.
     */
    private var serverSaving = 0

    /** The last config revision the watcher saw (Main thread). */
    private var lastSeenRev: String? = null

    private const val MAX_PARALLEL_REQS = 8
    /** The server should welcome within moments of hello. */
    private const val WELCOME_TIMEOUT_MS = 30_000L
    /** A status this fresh (the app's screen or the hotspot's service just refreshed) isn't refreshed again. */
    private const val FRESH_MS = 2_500L
    private const val USB_LOG = "/data/adb/multihotspot/usb/usb.log"

    /**
     * To the server. The connection has one pinger: the agent's own [keepalive] (a ping every 45 s, a pong missing for
     * 45 s ends the connection), or, where this OkHttp can't be pinged on demand ([WsPing.canPing] false), OkHttp's own
     * interval pings at the same cadence. Never both: OkHttp fails the socket when its ping finds another one waiting.
     */
    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .apply { if (!WsPing.canPing) pingInterval(PING_EVERY_MS, TimeUnit.MILLISECONDS) }
            .build()
    }

    /** The keepalive: a ping this often (more often while confirms are held), dead when a pong is this late. */
    private const val PING_EVERY_MS = 45_000L
    private const val PONG_TIMEOUT_MS = 45_000L
    /** The keepalive looks again: an arm arrived (its pings go faster). */
    private val pingWake = Channel<Unit>(Channel.CONFLATED)

    /** To the boards (node.http): never through a proxy, no redirects; tunnels and image uploads. */
    private val boardHttp: BoardHttp by lazy { BoardHttp() }

    /** The pre-signed confirms' watch ([armLoop]): an arm arrived. */
    private val armWake = Channel<Unit>(Channel.CONFLATED)
    /** Awake while confirms are held (they must be delivered if the server goes silent). */
    @Volatile private var armHold: Hold? = null
    private var armHoldUntil = 0L
    /** While confirms are held: how often the watch looks at the connection. */
    private const val ARM_TICK_MS = 250L
    /** How often the firmware images nothing uses are looked at. */
    private const val BLOB_SWEEP_MS = 30_000L
    /**
     * Without a ping of its own ([WsPing.canPing] false) the app can't tell a healthy quiet connection (the server pings
     * every 30 s) from a silent one sooner than this: it waits at least this long before delivering.
     */
    private const val FALLBACK_SILENCE_MS = 35_000L

    fun init(context: Context) {
        if (::appContext.isInitialized) return
        appContext = context.applicationContext
        val dir = appContext.filesDir
        store = MgmtStore(File(dir, "mgmt.json"))
        buffer = TelBuffer(File(dir, "mgmt-tel"))
        seq = SeqCounter(File(dir, "mgmt-seq"))
        location = LocationTracker(appContext)
        prepared = PreparedReports(File(dir, "mgmt-prepared.json"))
        AgentWake.init(appContext)
        // Firmware images kept for the server before a restart are gone (it sends them again).
        ops.blobs.reset()
        _settings.value = store.load()
        _state.value = idleState()
    }

    // ---- from the app's UI, boot and the deep link

    /**
     * Starts the service if the phone is enrolled and management is on (boot, after an update, and each time SegAP
     * comes on screen: the agent may not have been allowed to start, or its service died); a running one takes the
     * location type that applies now. Does nothing more while it runs as it should.
     */
    fun startIfEnabled(context: Context) {
        init(context)
        val s = _settings.value ?: return
        when (s.serviceStep(active && MgmtService.running, locationTypeWanted(appContext), MgmtService.locationType)) {
            MgmtSettings.ServiceStep.START -> if (!MgmtService.start(appContext)) _state.value = State(Phase.WAITING, OPEN_TO_CONNECT)
            MgmtSettings.ServiceStep.UPDATE -> MgmtService.update(appContext)
            MgmtSettings.ServiceStep.NONE -> Unit
        }
    }

    /** An intent that may be the enrollment link or the notification: remembered for the Management screen. */
    fun onIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.getBooleanExtra(EXTRA_OPEN, false)) _showScreen.value = true
        if (intent.action != Intent.ACTION_VIEW) return
        val link = MgmtUrls.parseDeepLink(intent.dataString) ?: return
        _pendingEnroll.value = link
        _showScreen.value = true
    }

    fun screenShown() {
        _showScreen.value = false
    }

    fun dismissPendingEnroll() {
        _pendingEnroll.value = null
    }

    /**
     * Enrolls this phone with the server at [urlInput] with enrollment [codeInput]; enrolling again replaces the old
     * enrollment. @return null, or why it didn't work (in the app's words).
     */
    suspend fun enroll(urlInput: String, codeInput: String): String? =
        // In the agent's scope: once the server has used up the code, the answer must be saved even if the screen closed.
        scope.async { doEnroll(urlInput, codeInput) }.await()

    private suspend fun doEnroll(urlInput: String, codeInput: String): String? {
        val url = MgmtUrls.normalize(urlInput) ?: return "Enter the server's address, like https://segap-mgmt.your-tailnet.ts.net"
        val code = codeInput.trim()
        if (code.length !in 4..64) return "Enter the enrollment code the server shows"
        val body = MgmtProtocol.enrollBody(code, device()).toString().toRequestBody("application/json".toMediaType())
        val request = try {
            Request.Builder().url(MgmtUrls.enroll(url)).post(body).build()
        } catch (e: IllegalArgumentException) {
            return "That isn't a server address"
        }
        val answer = withContext(Dispatchers.IO) {
            runCatching { client.newCall(request).execute().use { r -> r.code to (r.body?.string() ?: "") } }
        }
        val (http, text) = answer.getOrElse { return connectProblem(it, url, connected = false) }
        if (http != 200) return MgmtProtocol.enrollError(http, text)
        val e = MgmtProtocol.parseEnrolled(text) ?: return "The server's answer isn't a SegAP enrollment"
        val wasRunning = active
        if (wasRunning) runJob?.cancelAndJoin()
        // Reports kept for the old server (or an old enrollment) aren't the new one's business.
        buffer.clear()
        val old = _settings.value
        save(MgmtSettings(url, e.deviceId, e.token, e.serverName, shareLocation = old?.shareLocation ?: false))
        // Confirms another server (or an old enrollment) signed aren't the new one's business.
        ops.arms.dropAll()
        _pendingEnroll.value = null
        // Enrolled now, whatever the service does next (the screen must not say "not enrolled").
        _state.value = idleState()
        Log.i(TAG, "enrolled with ${MgmtUrls.host(url)} as ${e.deviceId}")
        val started = withContext(Dispatchers.Main) {
            if (wasRunning && MgmtService.running) {
                start()
                true
            } else {
                MgmtService.start(appContext)
            }
        }
        // The user left SegAP meanwhile: it starts when SegAP is next on screen (MainActivity.onStart).
        if (!started) _state.value = State(Phase.WAITING, OPEN_TO_CONNECT)
        return null
    }

    /** Management on or off (off: disconnected, the enrollment stays). */
    fun setEnabled(on: Boolean) {
        val s = _settings.value ?: return
        save(s.copy(enabled = on))
        if (on && !s.removed) MgmtService.start(appContext) else MgmtService.stop(appContext)
        if (!on) _state.value = idleState()
    }

    /** The user's location choice (the permission is asked before turning it on). */
    fun setShareLocation(on: Boolean) {
        val s = _settings.value ?: return
        save(s.copy(shareLocation = on))
        // The service becomes (or stops being) a location foreground service while the app is on screen.
        if (MgmtService.running) MgmtService.update(appContext)
        wakeTel.trySend(Unit)
    }

    /** Forgets the server: disconnects, deletes the enrollment and the reports kept for it. */
    fun forget() {
        MgmtService.stop(appContext)
        stop()
        store.clear()
        buffer.clear()
        ops.arms.dropAll()
        _settings.value = null
        _pendingEnroll.value = null
        _state.value = idleState()
    }

    /** Waiting before the next attempt: try now (and start the agent if it couldn't start before). */
    fun retryNow() {
        if (!active) {
            startIfEnabled(appContext)
            return
        }
        wakeConnect.trySend(Unit)
    }

    /** Whether the service should be a location foreground service: the user shares the location and allowed it. */
    fun locationTypeWanted(context: Context): Boolean =
        _settings.value?.shareLocation == true && LocationTracker.hasPermission(context)

    const val EXTRA_OPEN = "com.oshri.multihotspot.OPEN_MGMT"

    // ---- service lifecycle

    /** From [MgmtService]: runs the connection, the telemetry and the event watchers until [stop]. */
    @Synchronized
    internal fun start() {
        if (runJob?.isActive == true) return
        active = true
        runJob = scope.launch {
            coroutineScope {
                launch { connectionLoop() }
                launch { telLoop() }
                launch { armLoop() }
                launch(Dispatchers.Main) { watchApp() }
            }
        }
    }

    /** From [MgmtService.onDestroy] (and [forget]): closes the connection. */
    @Synchronized
    internal fun stop() {
        active = false
        runJob?.cancel()
        runJob = null
        session?.ws?.close(1000, "agent stopped")
        session = null
        endWatch()
        AgentWake.cancelAlarms()
        releaseAlarmHold()
        location.update(false, 0)
        _state.value = idleState()
    }

    /** From [MgmtAlarmReceiver]: the phone is awake for a moment; the loops look at their clocks. */
    internal fun onAlarm() {
        if (!active) return
        // Until the loop it wakes holds its own (or briefly, if neither is due yet).
        val previous = alarmHold
        alarmHold = AgentWake.hold("alarm", AgentClock.ALARM_WAKE_MS)
        previous?.release()
        telTick.trySend(Unit)
        connectTick.trySend(Unit)
    }

    private fun releaseAlarmHold() {
        alarmHold?.release()
        alarmHold = null
    }

    private fun idleState(): State {
        val s = _settings.value
        return when {
            s == null -> State(Phase.OFF)
            s.removed -> State(Phase.REMOVED, REMOVED_MESSAGE)
            !s.enabled -> State(Phase.PAUSED)
            else -> State(Phase.CONNECTING)
        }
    }

    private fun save(s: MgmtSettings) {
        store.save(s)
        _settings.value = s
    }

    private fun updateSettings(f: (MgmtSettings) -> MgmtSettings) {
        val s = _settings.value ?: return
        val n = f(s)
        if (n != s) save(n)
    }

    // ---- connection

    private suspend fun connectionLoop() {
        val backoff = Backoff()
        while (true) {
            val s = _settings.value
            if (s == null || !s.enabled || s.removed) break
            _state.value = State(Phase.CONNECTING, "Connecting to ${s.displayName}...")
            val end = runSession(s)
            backoff.onClosed(end.upMs)
            if (end.removed) {
                // Revoked (close code 4001, or 401): every arm dropped without sending anything.
                ops.arms.dropAll().takeIf { it > 0 }?.let { Log.i(TAG, "dropped $it arm(s) of pre-signed confirms without sending them") }
                updateSettings { it.copy(removed = true) }
                _state.value = State(Phase.REMOVED, REMOVED_MESSAGE)
                withContext(Dispatchers.Main) { MgmtService.notifyRemoved(appContext, s.displayName) }
                break
            }
            if (_settings.value?.let { it.enabled && !it.removed } != true) break
            val wait = backoff.next()
            _state.value = State(Phase.WAITING, end.message, retryAt = System.currentTimeMillis() + wait)
            Log.i(TAG, "not connected (${end.message}); next attempt in ${wait / 1000} s")
            // Counted on the clock that runs while the phone sleeps; the alarm wakes it for the attempt.
            AgentWake.schedule(AgentWake.CONNECT, wait)
            val retryAt = SystemClock.elapsedRealtime() + wait
            if (AgentClock.awaitDeadline(retryAt, SystemClock::elapsedRealtime, wakeConnect, connectTick)) backoff.reset()
        }
        withContext(Dispatchers.Main) { MgmtService.stop(appContext) }
    }

    /** [connecting]: keeps the phone awake from the attempt until the welcome (or the end). */
    private class Session(val ws: WebSocket, val connecting: Hold) {
        @Volatile var welcomed = false
        @Volatile var problem: String? = null
        /** The pings and pongs received when the arms' watch last looked ([WsPing.controlFramesIn]). */
        var controlFrames = -1
        /** When the keepalive last pinged the server (elapsed time; the connection's opening before the first). */
        @Volatile var pingedAt = 0L
        fun send(o: JSONObject): Boolean = ws.send(o.toString())
        fun sendText(t: String): Boolean = ws.send(t)
    }

    private sealed interface Ev {
        data object Open : Ev
        /** [awake]: held from the frame's arrival until it has been handled. */
        class Text(val text: String, val awake: Hold) : Ev
        class Closed(val code: Int, val reason: String) : Ev
        class Failure(val t: Throwable, val http: Int?) : Ev
    }

    /** How a connection ended: [upMs] how long it was open (0 = never), [message] why, in the app's words. */
    private class End(val upMs: Long, val message: String, val removed: Boolean = false)

    private suspend fun runSession(s: MgmtSettings): End {
        val connecting = AgentWake.hold("connect", AgentClock.CONNECT_WAKE_MS)
        releaseAlarmHold()
        try {
            return session(s, connecting)
        } finally {
            connecting.release()
        }
    }

    private suspend fun session(s: MgmtSettings, connecting: Hold): End {
        val request = try {
            Request.Builder().url(MgmtUrls.webSocket(s.serverUrl)).header("Authorization", "Bearer ${s.token}").build()
        } catch (e: IllegalArgumentException) {
            return End(0, "The server address isn't valid")
        }
        val events = Channel<Ev>(Channel.UNLIMITED)
        // OkHttp's reader thread only hands frames over: everything else happens in coroutines.
        val ws = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                events.trySend(Ev.Open)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                // The radio woke the phone for this frame only briefly: hold it until the frame is handled.
                val awake = AgentWake.hold("frame", AgentClock.FRAME_WAKE_MS)
                if (events.trySend(Ev.Text(text, awake)).isFailure) awake.release()
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                events.trySend(Ev.Closed(code, reason))
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                events.trySend(Ev.Closed(code, reason))
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                events.trySend(Ev.Failure(t, response?.code))
                response?.close()
            }
        })
        val ses = Session(ws, connecting)
        session = ses
        var openedAt = 0L
        fun up() = if (openedAt == 0L) 0L else SystemClock.elapsedRealtime() - openedAt
        val job = SupervisorJob(currentCoroutineContext().job)
        val sessionScope = CoroutineScope(currentCoroutineContext() + job)
        try {
            for (ev in events) {
                when (ev) {
                    Ev.Open -> {
                        openedAt = SystemClock.elapsedRealtime()
                        ses.pingedAt = openedAt
                        sessionScope.launch { keepalive(ses) }
                        _state.value = State(Phase.CONNECTING, "Signing in to ${s.displayName}...")
                        ses.send(MgmtProtocol.hello(System.currentTimeMillis(), device(), MgmtProtocol.configRev(HotspotController.config.value)))
                        sessionScope.launch {
                            delay(WELCOME_TIMEOUT_MS)
                            if (!ses.welcomed) {
                                ses.problem = "The server didn't answer the sign-in"
                                ws.close(1000, "no welcome")
                            }
                        }
                    }
                    is Ev.Text -> try {
                        onText(s, ses, sessionScope, ev.text)
                    } finally {
                        ev.awake.release()
                    }
                    is Ev.Closed -> return closedEnd(ev.code, ev.reason, up(), ses.problem)
                    is Ev.Failure -> return failureEnd(ev, up(), s.serverUrl, ses.problem)
                }
            }
            return End(up(), "Disconnected")
        } finally {
            if (session === ses) session = null
            ses.welcomed = false
            job.cancel()
            ws.close(1000, null)
            endWatch()
        }
    }

    private fun closedEnd(code: Int, reason: String, upMs: Long, problem: String?): End = when (code) {
        4001 -> End(upMs, REMOVED_MESSAGE, removed = true)
        4000 -> End(upMs, "Another connection with this phone's login replaced this one")
        else -> End(upMs, problem ?: ("The server closed the connection" + reason.takeIf { it.isNotBlank() }?.let { ": ${it.take(120)}" }.orEmpty()))
    }

    private fun failureEnd(f: Ev.Failure, upMs: Long, url: String, problem: String?): End = when {
        f.http == 401 -> End(upMs, REMOVED_MESSAGE, removed = true)
        f.http != null -> End(upMs, "The server refused the connection (HTTP ${f.http})")
        problem != null -> End(upMs, problem)
        else -> End(upMs, connectProblem(f.t, url, connected = upMs > 0))
    }

    /** Why the server can't be reached, in the app's words. */
    private fun connectProblem(t: Throwable, url: String, connected: Boolean): String {
        val host = MgmtUrls.host(url)
        return when {
            t is UnknownHostException -> "Can't find $host. The server is reachable only over Tailscale: check that Tailscale is on"
            connected && t is SocketTimeoutException -> "The connection went silent"
            t is ConnectException || t is SocketTimeoutException -> "Can't reach $host. The server is reachable only over Tailscale: check that Tailscale is on"
            t is SSLException -> "The secure connection to $host failed: ${t.message ?: "TLS error"}"
            connected -> "The connection was lost"
            else -> "Can't reach $host: ${t.message ?: t.javaClass.simpleName}"
        }
    }

    private fun onText(s: MgmtSettings, ses: Session, sessionScope: CoroutineScope, text: String) {
        // Any frame of a welcomed connection: the server isn't silent (pre-signed confirms).
        if (ses.welcomed) ops.arms.frame()
        val o = runCatching { JSONObject(text) }.getOrNull() ?: return
        when (o.optString("t")) {
            "welcome" -> {
                val w = MgmtProtocol.parseWelcome(o)
                welcome = w
                // The welcome is a frame, counted before the connection is welcomed (see armLoop: the silent one).
                ops.arms.frame()
                ses.welcomed = true
                updateSettings { it.copy(deviceName = w.name.ifBlank { it.deviceName }, serverWantsLocation = w.location) }
                _state.value = State(Phase.CONNECTED, since = System.currentTimeMillis())
                Log.i(TAG, "connected to ${s.displayName}")
                ses.connecting.release()
                sessionScope.launch { AgentWake.held("flush", AgentClock.FLUSH_WAKE_MS) { flush(ses) } }
                sessionScope.launch { flushPrepared(ses) }
                sessionScope.launch { flushArmEvents(ses) }
            }
            "req" -> {
                val r = MgmtProtocol.parseReq(o) ?: return
                if (!reqSlots.tryAcquire()) {
                    ses.send(MgmtProtocol.resError(r.id, Codes.BUSY, "Too many requests at once"))
                    return
                }
                // Awake from here until the answer is sent (taken before the frame's own hold goes).
                val awake = AgentWake.hold("req", AgentClock.reqWakeMs(r.timeoutMs))
                sessionScope.launch {
                    try {
                        ops.answer(r, awake) { ses.send(it) }
                    } finally {
                        awake.release()
                        reqSlots.release()
                    }
                    if (r.op == "node.confirm.arm") {
                        armWake.trySend(Unit)
                        pingWake.trySend(Unit)
                    }
                }
            }
        }
    }

    /**
     * After the welcome: the reports kept while offline go first (tel.batch), then a fresh one. They are deleted
     * once written out to the network (should the connection drop before, they go again: the server drops repeats).
     */
    private suspend fun flush(ses: Session) {
        val items = buffer.items()
        val sent = mutableListOf<String>()
        for (range in MgmtProtocol.batchRanges(items.map { it.text.length })) {
            val batch = items.slice(range)
            if (!ses.sendText(MgmtProtocol.telBatchText(batch.map { it.text }))) break
            sent += batch.map { it.name }
        }
        wakeTel.trySend(Unit)
        if (sent.isEmpty()) return
        val written = withTimeoutOrNull(60_000) { while (ses.ws.queueSize() > 0) delay(250) } != null
        if (written && session === ses) buffer.remove(sent)
    }

    /**
     * A board was prepared for management in the app (Prepare for management): the server gets its new logins as
     * rc32.prepared, now if connected, else after the next welcome. Not for the server's own usb.pair (its answer
     * carries them).
     */
    fun reportPrepared(o: Rc32Prepare.Outcome) {
        if (!::prepared.isInitialized || o.keys.isEmpty() || !o.applied) return
        val linkId = HotspotController.config.value.usbLinks.firstOrNull { it.serial == o.serial }?.id
        prepared.add(o, linkId, System.currentTimeMillis())
        session?.takeIf { it.welcomed }?.let { ses -> scope.launch { flushPrepared(ses) } }
    }

    /** Sends the boards prepared while offline (rc32.prepared); each is forgotten once written out to the network. */
    private suspend fun flushPrepared(ses: Session) {
        val items = prepared.all()
        if (items.isEmpty()) return
        val sent = items.filter { ses.send(MgmtProtocol.evt(System.currentTimeMillis(), "rc32.prepared", it.data)) }.map { it.id }
        if (sent.isEmpty()) return
        val written = withTimeoutOrNull(60_000) { while (ses.ws.queueSize() > 0) delay(250) } != null
        if (written && session === ses) prepared.remove(sent)
    }

    // ---- pre-signed confirms (PROTOCOL.md "Pre-signed confirms") and firmware images

    /**
     * The connection's one pinger (OkHttp's interval pings are off, see [client]): a ping every 45 s, and every
     * downMs / 3 while confirms are held (the server pings only every 30 s; its pongs count as frames); one at a time,
     * and a pong missing for 45 s ends the connection ("went silent").
     */
    private suspend fun keepalive(ses: Session) {
        if (!WsPing.canPing) return
        while (true) {
            val armed = ses.welcomed && ops.arms.heldCount > 0
            val every = if (armed) ops.arms.pingEveryMs().coerceIn(ARM_TICK_MS, PING_EVERY_MS) else PING_EVERY_MS
            val now = SystemClock.elapsedRealtime()
            when (val step = WsPing.step(now, ses.pingedAt, WsPing.awaitingPong(ses.ws), every, PONG_TIMEOUT_MS)) {
                WsPing.Step.Ping -> {
                    // Not sent (it couldn't): tried again after another interval, not at once.
                    WsPing.ping(ses.ws)
                    ses.pingedAt = now
                }
                WsPing.Step.Dead -> {
                    ses.problem = "The connection went silent"
                    ses.ws.cancel()
                    return
                }
                is WsPing.Step.Wait -> withTimeoutOrNull(minOf(step.ms, if (armed) ARM_TICK_MS else 5_000L)) { pingWake.receive() }
            }
        }
    }

    /**
     * The arms' watch: while confirms are held it looks at the connection every [ARM_TICK_MS] (the pings and pongs
     * OkHttp received count as frames; [keepalive] pings the server every downMs / 3), drops the arms past their
     * validity and, once the server has been silent for an arm's downMs, delivers the arms due ([AgentOps.deliver]) and
     * treats the connection that went silent as dead (closed; reconnected with the usual backoff). The report goes after
     * the next welcome. Also sweeps the idle firmware images.
     */
    private suspend fun armLoop() {
        var sweptAt = SystemClock.elapsedRealtime()
        if (!WsPing.canPing) Log.w(TAG, "this OkHttp has no ping SegAP can send: pre-signed confirms wait ${FALLBACK_SILENCE_MS / 1000} s at least")
        try {
            while (true) {
                withTimeoutOrNull(if (ops.arms.heldCount > 0) ARM_TICK_MS else BLOB_SWEEP_MS) { armWake.receive() }
                val now = SystemClock.elapsedRealtime()
                if (now - sweptAt >= BLOB_SWEEP_MS) {
                    sweptAt = now
                    ops.blobs.sweep()
                }
                keepAwakeForArms()
                if (ops.arms.heldCount == 0) continue
                session?.takeIf { it.welcomed }?.let { ses ->
                    WsPing.controlFramesIn(ses.ws)?.let { n ->
                        if (n != ses.controlFrames) {
                            if (ses.controlFrames >= 0) ops.arms.frame()
                            ses.controlFrames = n
                        }
                    }
                }
                val due = ops.arms.due { a -> if (WsPing.canPing) a.downMs else maxOf(a.downMs, FALLBACK_SILENCE_MS) }
                if (due.isEmpty()) continue
                // The connection that went silent: the welcomed one now (a welcome counts as a frame, before the
                // connection is welcomed, so one welcomed since the last frame would have kept the arms from being
                // due). Only that one is closed afterwards, not one welcomed during the delivery.
                val silent = session?.takeIf { it.welcomed }
                try {
                    for (a in due) {
                        Log.i(TAG, "the server was silent for ${a.downMs / 1000} s: delivering ${a.requests.size} pre-signed confirm(s) (${a.id})")
                        val data = ops.deliver(a)
                        Log.i(TAG, "delivered ${data.optJSONArray("results")?.length() ?: 0} of them (${a.id})")
                        ops.arms.queueEvent(a.id, data)
                    }
                } finally {
                    ops.arms.finished()
                }
                silent?.ws?.cancel()
                keepAwakeForArms()
            }
        } finally {
            armHold?.release()
            armHold = null
        }
    }

    /** Keeps the phone awake while confirms are held (until the last one's validity ends), not longer. */
    private fun keepAwakeForArms() {
        val left = ops.arms.validLeftMs()
        val now = SystemClock.elapsedRealtime()
        if (left <= 0) {
            armHold?.release()
            armHold = null
            return
        }
        if (armHold == null || now + left > armHoldUntil) {
            val previous = armHold
            armHold = AgentWake.hold("confirms", left + 5_000)
            armHoldUntil = now + left
            previous?.release()
        }
    }

    /** Sends the deliveries' reports (node.confirm.delivered) after a welcome; each is forgotten once written out. */
    private suspend fun flushArmEvents(ses: Session) {
        for (e in ops.arms.pendingEvents()) {
            if (!ses.send(MgmtProtocol.evt(System.currentTimeMillis(), "node.confirm.delivered", e.second))) return
            val written = withTimeoutOrNull(60_000) { while (ses.ws.queueSize() > 0) delay(250) } != null
            if (!written || session !== ses) return
            ops.arms.eventSent(e)
            Log.i(TAG, "reported the pre-signed confirms delivered (${e.first})")
        }
    }

    // ---- telemetry

    private suspend fun telLoop() {
        while (true) {
            val w = welcome
            val intervalS = w?.intervalS ?: MgmtProtocol.DEFAULT_INTERVAL_S
            val waitS = if (watching()) w?.watchIntervalS ?: MgmtProtocol.DEFAULT_WATCH_INTERVAL_S else intervalS
            // A sleeping phone is woken for the next report (watch mode holds it awake anyway).
            AgentWake.schedule(AgentWake.TEL, AgentClock.telAlarmMs(intervalS, connected = session?.welcomed == true))
            AgentClock.awaitDeadline(SystemClock.elapsedRealtime() + waitS * 1000L, SystemClock::elapsedRealtime, wakeTel, telTick)
            AgentWake.held("tel", AgentClock.TEL_WAKE_MS) {
                releaseAlarmHold()
                try {
                    val watched = watching()
                    setWatchHold(watched)
                    updateLocation(watched)
                    val body = snapshot(watched)
                    val n = seq.next()
                    val text = Telemetry.tel(n, body).toString()
                    val ses = session?.takeIf { it.welcomed }
                    if (ses == null || !ses.sendText(text)) buffer.add(text, body.optLong("time"), n)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.w(TAG, "telemetry failed", e)
                }
            }
        }
    }

    private fun watching() = System.currentTimeMillis() < watchUntil

    private fun setWatch(seconds: Int): Long {
        val now = System.currentTimeMillis()
        watchUntil = if (seconds == 0) 0L else now + seconds * 1000L
        // Reports every few seconds: the phone stays awake meanwhile (the hold ends with the watch at the latest).
        if (seconds == 0) AgentWake.releaseWatch() else AgentWake.holdWatch(seconds * 1000L)
        wakeTel.trySend(Unit)
        return if (seconds == 0) now else watchUntil
    }

    /** While watched the boards report every 5 s and ping their links (Rc32Manager's network-map hold). */
    @Synchronized
    private fun setWatchHold(on: Boolean) {
        if (on && !watchHeld) Rc32Manager.holdFastStatus()
        if (!on && watchHeld) Rc32Manager.releaseFastStatus()
        watchHeld = on
    }

    private fun endWatch() {
        watchUntil = 0L
        setWatchHold(false)
        AgentWake.releaseWatch()
    }

    private fun updateLocation(watched: Boolean) {
        val s = _settings.value
        val w = welcome
        val every = (if (watched) w?.watchIntervalS ?: 5 else w?.intervalS ?: 60) * 1000L
        location.update(s != null && s.shareLocation && s.serverWantsLocation, every)
    }

    /** `status.get` / a `tel` without t and seq, from a fresh status (and the boards' answers it asked for). */
    private suspend fun snapshot(watch: Boolean): JSONObject {
        if (SystemClock.elapsedRealtime() - HotspotController.lastRefreshAt > FRESH_MS) {
            // Off screen root is asked once per process at most, never again after a "no" (a Magisk toast every report).
            withContext(Dispatchers.Main) { HotspotController.refresh(probeRoot = HotspotController.appVisible) }
        }
        Rc32Manager.awaitPolls(3_000)
        val c = HotspotController.config.value
        val s = _settings.value
        val loc = if (s != null && s.shareLocation && s.serverWantsLocation) location.current() else null
        val phone = Telemetry.phone(
            MgmtProtocol.configRev(c), HotspotController.status.value, HotspotController.backend.value, c,
            HotspotController.applied.value, readBattery(appContext), loc,
        )
        val acl = Telemetry.acl(c, HotspotController.applied.value, HotspotController.status.value, HotspotController.backend.value)
        val ts = Telemetry.ts(c, HotspotController.applied.value, HotspotController.status.value, HotspotController.backend.value)
        return Telemetry.body(System.currentTimeMillis(), watch, phone, rc32Links(c), acl, ts)
    }

    private fun rc32Links(c: HotspotConfig): List<Telemetry.Rc32Link> {
        val usb = HotspotController.usb.value
        val states = Rc32Manager.states.value
        // A board that runs SegAP itself is no HaLow unit: it reports for itself, its link is in the config.
        return c.usbLinks.filter { !LinuxBoards.isLinux(it.serial) }.map { l ->
            val ls = usb?.link(l.id)
            val st = states[l.id]
            val up = ls?.up == true
            val linkProblem = when {
                !l.enabled -> "switched off"
                usb == null -> "unknown (no root)"
                ls == null -> "not running"
                !up -> ls.reason ?: ls.state
                else -> null
            }
            Telemetry.Rc32Link(
                linkId = l.id, serial = l.serial, name = l.name, mode = l.mode.name, enabled = l.enabled,
                iface = ls?.iface, ip = ls?.peer, up = up, error = st?.error ?: linkProblem,
                statusAt = st?.statusAt, statusJson = st?.statusJson, clientsAt = st?.clientsAt, clientsJson = st?.clientsJson,
                phoneIp = ls?.ip,
            )
        }
    }

    // ---- events (the app's state changing)

    private fun sendEvt(kind: String, data: JSONObject) {
        session?.takeIf { it.welcomed }?.send(MgmtProtocol.evt(System.currentTimeMillis(), kind, data))
    }

    /** On the main thread, like the config changes themselves (see [ownRevs]). */
    private suspend fun watchApp() = coroutineScope {
        launch {
            var last: String? = null
            HotspotController.config.collect { c ->
                val rev = MgmtProtocol.configRev(c)
                if (rev == last) return@collect
                val first = last == null
                last = rev
                lastSeenRev = rev
                // A change made while offline reaches the server with the next hello (its configRev).
                if (first || ownRevs.remove(rev) || serverSaving > 0) return@collect
                sendEvt("config.changed", JSONObject().put("rev", rev).put("config", ConfigStore.toJson(c)))
            }
        }
        launch {
            // SegAP changed a board's settings itself (Manage RC32, its console): the server re-reads it.
            Rc32Events.changes.collect { c ->
                val linkId = HotspotController.config.value.usbLinks.firstOrNull { it.serial == c.serial }?.id
                sendEvt("rc32.config.changed", JSONObject().put("serial", c.serial).put("linkId", linkId ?: JSONObject.NULL)
                    .put("via", c.via).put("keys", org.json.JSONArray(c.keys)).put("reboot", c.reboot ?: JSONObject.NULL))
            }
        }
        launch {
            var last: EngineState? = null
            HotspotController.status.collect { s ->
                if (last != null && s.state != last) sendEvt("hotspot.state", JSONObject().put("state", s.state.name).put("reason", s.reason))
                last = s.state
            }
        }
        launch {
            var last: Set<String>? = null
            HotspotController.usb.collect { u ->
                if (u == null) return@collect // unknown, not "everything unplugged"
                val now = u.devices.filter { !it.linux }.map { it.serial }.toSet()
                last?.let { prev ->
                    val links = HotspotController.config.value.usbLinks
                    fun data(serial: String) = JSONObject().put("serial", serial)
                        .put("linkId", links.firstOrNull { it.serial == serial }?.id ?: JSONObject.NULL)
                    (now - prev).forEach { sendEvt("rc32.attached", data(it)) }
                    (prev - now).forEach { sendEvt("rc32.detached", data(it)) }
                }
                last = now
            }
        }
    }

    /** A config change the server asked for. Main thread. */
    private fun rememberOwn(rev: String) {
        ownRevs.add(rev)
        while (ownRevs.size > 8) ownRevs.remove(ownRevs.first())
    }

    /**
     * Runs [block] (a server request that changes the config as a side effect: choosing a profile, switching a
     * network). The new config isn't reported as config.changed: the request's answer carries it. Main thread.
     */
    private fun serverChange(block: () -> String?): String? {
        val before = MgmtProtocol.configRev(HotspotController.config.value)
        val err = block()
        val after = MgmtProtocol.configRev(HotspotController.config.value)
        if (after != before) rememberOwn(after)
        return err
    }

    private fun device(): MgmtProtocol.Device = MgmtProtocol.Device(
        name = runCatching { Settings.Global.getString(appContext.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull()
            ?.takeIf { it.isNotBlank() } ?: "${Build.MANUFACTURER} ${Build.MODEL}",
        model = Build.MODEL ?: "",
        android = Build.VERSION.RELEASE ?: "",
        appVersion = BuildConfig.VERSION_NAME,
        appCode = BuildConfig.VERSION_CODE,
        // Unknown until checked (left out of hello: the server keeps what it knew).
        root = HotspotController.rootAvailable.value,
        // Root reads it (once, then kept); left out while the hotspot runs on Shizuku.
        mac = HotspotController.wifiMac.takeIf { HotspotController.backend.value != BackendKind.SHIZUKU },
    )

    // ---- what the requests act on

    private object Host : AgentHost {
        override val config: HotspotConfig get() = HotspotController.config.value
        override val busy: String? get() = HotspotController.busy.value
        override val engineState: EngineState get() = HotspotController.status.value.state
        override val error: String? get() = HotspotController.error.value
        override val backend: BackendKind? get() = HotspotController.backend.value
        override val hotspotOwner: BackendKind?
            get() = HotspotController.owner.value?.takeIf { HotspotController.engineLocked(it, HotspotController.shizukuState.value, null) }

        override fun startProblems(c: HotspotConfig): List<String> = HotspotController.problems(c, backend)

        override fun linkProblems(c: HotspotConfig): List<String> = Validation.usbLinks(c)

        override suspend fun rootForUsb(): Boolean = withContext(Dispatchers.Main) { HotspotController.rootForRequest() }

        override fun applyAcl() = HotspotController.applyAclAsync()

        override suspend fun tsAuthKey(group: String, key: String, hostname: String?): com.oshri.multihotspot.engine.TsKeyLogin.Outcome =
            withContext(Dispatchers.Main) { HotspotController.tsAuthKey(group, key, hostname) }
                ?: throw OpError(MgmtProtocol.Codes.UNAVAILABLE, "Per-network Tailscale nodes need root (Magisk)")

        override suspend fun tsLogout(group: String): String? = withContext(Dispatchers.Main) {
            if (!HotspotController.rootForRequest()) throw OpError(MgmtProtocol.Codes.UNAVAILABLE, "Per-network Tailscale nodes need root (Magisk)")
            HotspotController.tsLogout(group)
        }

        override suspend fun saveConfig(c: HotspotConfig): HotspotConfig = withContext(Dispatchers.Main) {
            val before = MgmtProtocol.configRev(HotspotController.config.value)
            serverSaving++
            try {
                HotspotController.saveFromServer(c)
            } finally {
                serverSaving--
            }
            // The server has this config already: not reported back as config.changed (unless the watcher already
            // took it as the server's while the save was suspended).
            HotspotController.config.value.also { saved ->
                val after = MgmtProtocol.configRev(saved)
                if (after != before && after != lastSeenRev) rememberOwn(after)
            }
        }

        override fun needsApply(c: HotspotConfig): Boolean =
            HotspotController.busy.value != null || HotspotController.needsApply(
                HotspotController.applied.value, c, HotspotController.status.value, HotspotController.backend.value,
            )

        override suspend fun selectProfile(id: String): String? =
            withContext(Dispatchers.Main) { serverChange { HotspotController.selectProfile(id) } }

        override suspend fun setNetworkEnabled(groupId: String, on: Boolean): String? =
            withContext(Dispatchers.Main) { serverChange { HotspotController.setNetworkEnabled(groupId, on) } }

        override suspend fun startHotspot(): Boolean = longOps.async { HotspotController.start() }.await()

        override suspend fun stopHotspot() = longOps.async { HotspotController.stop() }.await()

        override suspend fun refresh() = withContext(Dispatchers.Main) { HotspotController.refresh(probeRoot = HotspotController.appVisible) }

        override suspend fun snapshot(): JSONObject = MgmtAgent.snapshot(watching())

        override fun watch(seconds: Int): Long = setWatch(seconds)

        override fun appLog(): List<String> = HotspotController.status.value.log

        override suspend fun radioLog(): String = HotspotController.radioLog()

        override suspend fun usbLog(lines: Int): String? {
            if (HotspotController.rootAvailable.value != true) return null
            val r = RootShell.run("tail -n $lines $USB_LOG 2>/dev/null", 15_000)
            // A missing log is an empty one; a failed root shell means no root after all.
            return if (r.exitCode < 0) null else r.output
        }

        override suspend fun ping(target: String, count: Int, timeoutS: Int): String? = runInterruptible(Dispatchers.IO) {
            // Like LinkProber: the system's ping from the app's own process (no root needed).
            val p = runCatching {
                ProcessBuilder("/system/bin/ping", "-n", "-c", "$count", "-i", "0.2", "-W", "$timeoutS", target)
                    .redirectErrorStream(true).start()
            }.getOrNull() ?: return@runInterruptible null
            try {
                if (!p.waitFor(count * 200L + timeoutS * 1000L + 2_000, TimeUnit.MILLISECONDS)) p.destroyForcibly()
                runCatching { p.inputStream.bufferedReader().use { it.readText() } }.getOrDefault("")
            } finally {
                p.destroyForcibly()
            }
        }

        override fun boards(): List<NodeHttp.Board> {
            val usb = HotspotController.usb.value
            // (Not a board that runs SegAP itself: it has none of a HaLow unit's API.)
            return config.usbLinks.filter { it.enabled && !LinuxBoards.isLinux(it.serial) }.map { l ->
                val ls = usb?.link(l.id)
                val ownIp = ls?.ip?.let { Ipv4.parse(it) }
                val prefix = ls?.prefix ?: l.prefix
                val subnet = when {
                    ownIp != null && prefix in 16..30 -> Ipv4.network(ownIp, prefix) to prefix
                    l.isPhoneRouter && l.prefix in 16..30 -> Ipv4.parse(l.gateway)?.let { Ipv4.network(it, l.prefix) to l.prefix }
                    else -> null
                }
                // What the engine routes to this link now (never the settings' list, never what units report).
                NodeHttp.Board(
                    linkId = l.id, serial = l.serial, up = ls?.up == true && ls.peer != null, peer = ls?.peer, phoneIp = ls?.ip,
                    subnet = subnet, routed = ls?.routed.orEmpty().mapNotNull { Ipv4.parseCidr(it) },
                )
            }
        }

        override fun boardLogin(serial: String): Pair<String, String> = Rc32Manager.logins.get(serial).let { it.user to it.pass }

        override fun setBoardLogin(serial: String, user: String, pass: String) = Rc32Manager.logins.set(serial, user, pass)

        override val blobDir: File get() = File(appContext.cacheDir, "mgmt-blobs")

        override fun elapsed(): Long = SystemClock.elapsedRealtime()

        override suspend fun prepareBoard(serial: String, plan: Rc32Prepare.Plan): Rc32Prepare.Outcome =
            HotspotController.prepareRc32(serial, plan, fromServer = true).getOrThrow()

        override suspend fun http(
            method: String, url: String, headers: Map<String, String>, body: ByteArray?, contentType: String?, timeoutMs: Long,
            tunnel: NodeHttp.Tunnel?, image: NodeHttp.Image?,
        ): HttpAnswer = boardHttp.exchange(method, url, headers, body, contentType, timeoutMs, tunnel, image)
    }
}
