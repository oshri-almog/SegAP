package com.oshri.multihotspot.rc32

import android.content.Context
import android.os.SystemClock
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/** What SegAP last heard from the RC32 of one USB link. */
data class Rc32State(
    val status: Rc32Status? = null,
    val clients: Rc32Clients? = null,
    /** The last call failed: why, in the app's words (null = the last call worked). */
    val error: String? = null,
    /** The board refused SegAP's login: the app offers to reset the password over USB. */
    val wrongPassword: Boolean = false,
    /** When a call last worked (epoch ms, 0 = never). */
    val lastOk: Long = 0,
    /**
     * When [status] and [clients] last came (epoch ms, 0 = never). A failed call keeps the last answer: these say
     * how old its readings are (the network map leaves out signal and ping values that are too old).
     */
    val statusAt: Long = 0,
    val clientsAt: Long = 0,
    /** [status] and [clients] as the board sent them (JSON text): the management agent passes them on unparsed. */
    val statusJson: String? = null,
    val clientsJson: String? = null,
)

/** A device in the HaLow network behind the phone's RC32s (merged over all links, see [Rc32Manager.mergeDevices]). */
data class RemoteDevice(
    /** The USB link whose RC32 reported it. */
    val linkId: String,
    /** "AA:BB:..". */
    val mac: String,
    val ip: String?,
    val host: String?,
    /** How it is attached to [unit]: eth, wifi, halow or usb. */
    val iface: String,
    /** The HaLowRouter unit it is attached to. */
    val unit: String,
    val rssi: Int?,
    /** Another HaLowRouter unit (its uplink), not an end device. */
    val router: Boolean,
    val active: Boolean,
    val lastSeenS: Long?,
)

/**
 * Talks to the RC32s on the phone's USB links over their HTTP API: their status and the HaLow network's devices.
 *
 * Only while someone looks: [onUsbStatus] runs with every status refresh, and those come from the app's screen while
 * it is open and from the hotspot's service while the hotspot runs; it polls only when told the app is observed
 * (not for the widget, which has [refreshForWidget]). Each link: devices every 5 s, status every 15 s (5 s while
 * [holdFastStatus] is held), one call at a time; never through the root shell (a slow board must not hold up the
 * engine's status). Only while that hold is held (the network map is on screen) does SegAP ask the boards to ping
 * their devices ([Rc32Api.clients] watch): polling in the background must not keep the HaLow network probing.
 */
object Rc32Manager {

    private const val CLIENTS_EVERY_MS = 5_000L
    private const val STATUS_EVERY_MS = 15_000L
    /** While the network map is open: its signal readings (halow.rssi, halow.clients[]) stay fresh. */
    private const val FAST_STATUS_EVERY_MS = 5_000L
    /** Status refreshes come every 2-5 s; a poll due within this margin is done now rather than one refresh later. */
    private const val SLACK_MS = 1_000L

    private lateinit var store: Rc32Store
    private val widgetTransport = TimedHttpTransport(1_000, 1_000)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _states = MutableStateFlow<Map<String, Rc32State>>(emptyMap())
    /** Per USB link id: the last status and devices its RC32 reported, and the last error. */
    val states: StateFlow<Map<String, Rc32State>> = _states.asStateFlow()

    private val _remoteDevices = MutableStateFlow<List<RemoteDevice>>(emptyList())
    /** Devices on the HaLow side of every link that is up, each once, without the phone itself. */
    val remoteDevices: StateFlow<List<RemoteDevice>> = _remoteDevices.asStateFlow()

    @Volatile private var usb: UsbStatus? = null
    @Volatile private var config: HotspotConfig? = null
    private val lastClients = mutableMapOf<String, Long>()
    private val lastStatus = mutableMapOf<String, Long>()
    private val running = mutableMapOf<String, Job>()
    private val fastHolds = AtomicInteger(0)

    fun init(context: Context) {
        if (::store.isInitialized) return
        store = Rc32Store(File(context.applicationContext.filesDir, "rc32.json"))
    }

    /** The saved logins (the link editor and the RC32's web page use them too). */
    val logins: Rc32Store get() = store

    /**
     * The API of link [linkId]'s RC32, or null while the link isn't up with an address (as of the last status).
     * The only way to get one: the address always comes from the engine.
     */
    fun api(linkId: String): Rc32Api? {
        val link = config?.usbLink(linkId)?.takeUnless { LinuxBoards.isLinux(it.serial) } ?: return null
        return Rc32Api.forLink(usb?.link(linkId), link.serial, store)
    }

    /**
     * A new USB status (every refresh while root is available). Forgets links that are gone or no longer up;
     * [observed]: the app's screen is open or the hotspot's service runs, so poll what is due.
     */
    fun onUsbStatus(status: UsbStatus?, c: HotspotConfig, observed: Boolean) {
        usb = status
        config = c
        val up = upLinks()
        _states.update { m -> m.filterKeys { it in up } }
        synchronized(running) {
            lastClients.keys.retainAll(up)
            lastStatus.keys.retainAll(up)
        }
        publishDevices()
        if (!observed) return
        val now = SystemClock.elapsedRealtime()
        up.forEach { id -> poll(id, now) }
    }

    /**
     * The network map is on screen, until [releaseFastStatus]: status every 5 s instead of 15 s, and the devices are
     * asked for with watch (the boards ping their links). Counted: each hold needs its own release. The first hold
     * fetches both at the next refresh, so the pings start and the readings are fresh at once.
     */
    fun holdFastStatus() {
        if (fastHolds.incrementAndGet() == 1) synchronized(running) {
            lastClients.clear()
            lastStatus.clear()
        }
    }

    fun releaseFastStatus() {
        fastHolds.updateAndGet { if (it > 0) it - 1 else 0 }
    }

    /** Fetches link [linkId]'s status and devices now (e.g. after changing its settings). */
    fun refreshNow(linkId: String) {
        synchronized(running) {
            lastClients.remove(linkId)
            lastStatus.remove(linkId)
        }
        poll(linkId, SystemClock.elapsedRealtime())
    }

    /**
     * The widget: it shows what is known already; this fetches the devices of at most one RC32 (the one heard from
     * longest ago) within 3 s in all, so a slow board never holds up the home screen.
     */
    suspend fun refreshForWidget() {
        val id = upLinks().minByOrNull { synchronized(running) { lastClients[it] } ?: 0L } ?: return
        val link = config?.usbLink(id) ?: return
        // Short timeouts of its own: the 3 s below can't stop a blocking HTTP call (at most 2 s per password tried).
        val api = Rc32Api.forLink(usb?.link(id), link.serial, store, widgetTransport) ?: return
        synchronized(running) { lastClients[id] = SystemClock.elapsedRealtime() }
        withTimeoutOrNull(3_000) { fetch(id, { api.clientsRaw() }) { s, c, at -> s.copy(clients = c.value, clientsJson = c.text, clientsAt = at) } }
    }

    /**
     * Waits, at most [timeoutMs], for the calls in progress (the management agent sends the readings a status refresh
     * just asked for, rather than the ones from the refresh before).
     */
    suspend fun awaitPolls(timeoutMs: Long) {
        val jobs = synchronized(running) { running.values.filter { it.isActive } }
        if (jobs.isNotEmpty()) withTimeoutOrNull(timeoutMs) { jobs.joinAll() }
    }

    /**
     * Links whose RC32 can be asked: up with an address for the board. Not a phone-is-the-router link whose board
     * hasn't answered on the link yet (no_peer_*): it isn't there, or not in uplink mode, and every call would only
     * wait for its timeout. Never a board that runs SegAP itself: it has no such API ([LinuxBoards]).
     */
    private fun upLinks(): Set<String> {
        val c = config ?: return emptySet()
        val u = usb ?: return emptySet()
        return c.usbLinks.filter { l ->
            val s = u.link(l.id)
            l.enabled && !LinuxBoards.isLinux(l.serial) && s != null && s.up && s.peer != null && s.reason?.startsWith("no_peer") != true
        }.map { it.id }.toSet()
    }

    /** What one poll of a link asks for: its status, its devices, and whether with watch ([Rc32Api.clients]). */
    internal data class PollPlan(val status: Boolean, val clients: Boolean, val watch: Boolean)

    /**
     * What is due at [now] (elapsed ms) for a link last asked for its status at [lastStatus] and its devices at
     * [lastClients] (null: never), with [mapHolds] holds of the network map; null if nothing is.
     */
    internal fun pollPlan(now: Long, lastStatus: Long?, lastClients: Long?, mapHolds: Int): PollPlan? {
        val every = if (mapHolds > 0) FAST_STATUS_EVERY_MS else STATUS_EVERY_MS
        val wantStatus = lastStatus?.let { now - it >= every - SLACK_MS } ?: true
        val wantClients = lastClients?.let { now - it >= CLIENTS_EVERY_MS - SLACK_MS } ?: true
        if (!wantStatus && !wantClients) return null
        return PollPlan(wantStatus, wantClients, watch = wantClients && mapHolds > 0)
    }

    private fun poll(id: String, now: Long) {
        val api = api(id) ?: return
        synchronized(running) {
            if (running[id]?.isActive == true) return
            val plan = pollPlan(now, lastStatus[id], lastClients[id], fastHolds.get()) ?: return
            if (plan.status) lastStatus[id] = now
            if (plan.clients) lastClients[id] = now
            running[id] = scope.launch {
                if (plan.status) fetch(id, { api.statusRaw() }) { s, v, at -> s.copy(status = v.value, statusJson = v.text, statusAt = at) }
                if (plan.clients) fetch(id, { api.clientsRaw(plan.watch) }) { s, v, at -> s.copy(clients = v.value, clientsJson = v.text, clientsAt = at) }
            }
        }
    }

    /** Runs one call; its result ([put] into the link's state, with when it came) or its error goes into [states]. */
    private suspend fun <T> fetch(id: String, call: suspend () -> T, put: (Rc32State, T, Long) -> Rc32State) {
        val change: (Rc32State) -> Rc32State = try {
            val v = call()
            val at = System.currentTimeMillis()
            val worked: (Rc32State) -> Rc32State = { s -> put(s, v, at).copy(error = null, wrongPassword = false, lastOk = at) }
            worked
        } catch (e: Rc32Error) {
            { s -> s.copy(error = e.friendly, wrongPassword = e is Rc32Error.Unauthorized) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            { s -> s.copy(error = "Can't reach the RC32", wrongPassword = false) }
        }
        // The link may have gone meanwhile: don't bring back a state that was forgotten.
        if (id !in upLinks()) return
        _states.update { m -> m + (id to change(m[id] ?: Rc32State())) }
        publishDevices()
    }

    private fun publishDevices() {
        val up = upLinks()
        val order = config?.usbLinks?.map { it.id } ?: emptyList()
        val perLink = order.filter { it in up }.mapNotNull { id -> _states.value[id]?.clients?.let { id to it } }
        _remoteDevices.value = mergeDevices(perLink, usb?.devices?.mapNotNull { it.hostMac }?.toSet() ?: emptySet())
    }

    /**
     * One list from every link's view of the HaLow network ([perLink], in link order). RC32s in the same HaLow
     * network report much the same devices, each from where it stands, so each MAC is kept once ([betterThan]: the
     * active entry, from the unit it is attached to, else the freshest). The phone's own end of every USB link ([hostMacs],
     * lowercase) is left out: an RC32 lists it as one of its clients, and with several RC32s each also reports the
     * phone's link to the others.
     */
    fun mergeDevices(perLink: List<Pair<String, Rc32Clients>>, hostMacs: Set<String>): List<RemoteDevice> {
        val phone = hostMacs.map { it.lowercase() }.toSet()
        val best = LinkedHashMap<String, Pair<String, Rc32Device>>()
        for ((linkId, clients) in perLink) {
            for (d in clients.devices) {
                val key = d.mac.lowercase()
                if (key in phone) continue
                val old = best[key]?.second
                if (old == null || d.betterThan(old)) best[key] = linkId to d
            }
        }
        return best.values.map { (linkId, d) ->
            RemoteDevice(
                linkId = linkId, mac = d.mac, ip = d.ip, host = d.host, iface = d.iface, unit = d.unit, rssi = d.rssi,
                router = d.kind == "router", active = d.active, lastSeenS = d.lastSeenS,
            )
        }
    }
}
