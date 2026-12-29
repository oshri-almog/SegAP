package com.oshri.multihotspot.rc32

import android.content.Context
import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** What a board that runs SegAP itself last said over its USB console. */
data class LinuxBoardState(
    val status: Rc32Status? = null,
    /** Why the last question got no answer (null = it did). */
    val error: String? = null,
    /** Which plug-in ([UsbDevice.plug]) [status] and [error] are from. */
    val plug: String? = null,
    /** When [status] came (epoch ms, 0 = never). */
    val statusAt: Long = 0,
) {
    /** The status, if it is from this plug-in of the board: its role and address change with every new one. */
    fun now(d: UsbDevice?): Rc32Status? = status?.takeIf { d != null && d.plug == plug }
}

/** Kept over a restart of the app, in filesDir/linux-boards.json; without a [file] only in memory. */
class LinuxBoardStore(private val file: File?) {
    /**
     * [boards]: the serials of the USB links whose board runs SegAP, for when it is unplugged. [certs]: the certificate
     * of each board's page (SHA-256), as SegAP first saw it.
     */
    data class Data(val boards: Set<String> = emptySet(), val certs: Map<String, String> = emptyMap())

    private var data: Data = read()

    @Synchronized fun get(): Data = data

    @Synchronized fun update(change: (Data) -> Data) {
        val new = change(data)
        if (new == data) return
        data = new
        val f = file ?: return
        val o = JSONObject().put("boards", JSONArray(new.boards.sorted())).put("certs", JSONObject(new.certs))
        runCatching {
            f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, f.name + ".tmp")
            tmp.writeText(o.toString(2))
            if (!tmp.renameTo(f)) {
                f.delete()
                tmp.renameTo(f)
            }
        }
    }

    private fun read(): Data = runCatching {
        val o = JSONObject(file!!.readText())
        val b = o.optJSONArray("boards") ?: JSONArray()
        val c = o.optJSONObject("certs") ?: JSONObject()
        Data((0 until b.length()).map { b.getString(it) }.toSet(), c.keys().asSequence().associateWith { c.getString(it) })
    }.getOrDefault(Data())
}

/**
 * The boards on the phone's USB port that run SegAP themselves ([LinuxBoard]): which ones they are, and what they said
 * last. HotspotController asks their consoles; when is decided here ([due]). They are kept out of [Rc32Manager], and so
 * out of everything that is about HaLow units.
 */
object LinuxBoards {
    /** A console that doesn't answer is asked this often per plug-in by itself (the engine counts login prompts, too). */
    const val TRIES = 3
    private const val RETRY_MS = 10_000L
    /** A board that has just reconnected may still say its old role. */
    private const val AGAIN_MS = 8_000L
    /** While a screen shows it, or a change of its role is under way. */
    private const val FAST_MS = 5_000L
    /** Status refreshes come every 2 s: a question due within this is asked now. */
    private const val SLACK_MS = 1_000L

    private var store = LinuxBoardStore(null)

    private val _known = MutableStateFlow<Set<String>>(emptySet())
    /** The serials of the boards that run SegAP, plugged in now or on a USB link. */
    val known: StateFlow<Set<String>> = _known.asStateFlow()

    private val _states = MutableStateFlow<Map<String, LinuxBoardState>>(emptyMap())
    /** By serial. */
    val states: StateFlow<Map<String, LinuxBoardState>> = _states.asStateFlow()

    fun init(context: Context) = use(LinuxBoardStore(File(context.applicationContext.filesDir, "linux-boards.json")))

    internal fun use(s: LinuxBoardStore) {
        store = s
        _known.value = s.get().boards
        _states.value = emptyMap()
        asks.clear()
        watched.clear()
    }

    fun isLinux(serial: String): Boolean = serial in _known.value

    /** The links of [c] whose board runs SegAP, by link id, with what it said last. */
    fun ofLinks(c: HotspotConfig, known: Set<String> = _known.value, states: Map<String, LinuxBoardState> = _states.value): Map<String, LinuxBoardState?> =
        c.usbLinks.filter { it.serial in known }.associate { it.id to states[it.serial] }

    fun cert(serial: String): String? = store.get().certs[serial]

    fun setCert(serial: String, sha: String) = store.update { it.copy(certs = it.certs + (serial to sha)) }

    /** What is plugged in now, before anybody else hears of it: which boards run SegAP. */
    fun onUsbStatus(u: UsbStatus, c: HotspotConfig) {
        val new = knownAfter(_known.value, u.devices, c.usbLinks.map { it.serial }.toSet())
        _known.value = new
        store.update { d -> d.copy(boards = new.filter { s -> c.usbLinks.any { it.serial == s } }.toSet()) }
        _states.update { m -> m.filterKeys { it in new } }
        val here = u.devices.filter { it.linux }.map { it.serial }.toSet()
        asks.keys.retainAll(here)
    }

    /** [old] with the boards plugged in now ([devices]); an unplugged one is known only while it has a link ([linked]). */
    internal fun knownAfter(old: Set<String>, devices: List<UsbDevice>, linked: Set<String>): Set<String> {
        val here = devices.associateBy { it.serial }
        return old.filter { s -> here[s]?.linux ?: (s in linked) }.toSet() + devices.filter { it.linux }.map { it.serial }
    }

    // ------------------------------------------------------------------ when to ask

    /** The questions to one board since it was plugged in. All times are elapsed ms. */
    internal data class Ask(val plug: String?, val at: Long? = null, val fails: Int = 0, val answers: Int = 0, val busy: Boolean = false)

    private val asks = mutableMapOf<String, Ask>()
    private val watched = mutableMapOf<String, Int>()

    /** A screen shows board [serial], until [release]. One that gave no answer isn't asked more often for that. */
    fun hold(serial: String) {
        watched[serial] = (watched[serial] ?: 0) + 1
        asks[serial]?.let { if (it.fails == 0) asks[serial] = it.copy(at = null) }
    }

    fun release(serial: String) {
        val n = (watched[serial] ?: 0) - 1
        if (n > 0) watched[serial] = n else watched.remove(serial)
    }

    /** Ask board [serial] again at the next status refresh: the user wants to know, or something was changed. */
    fun refresh(serial: String) { asks[serial]?.let { asks[serial] = it.copy(at = null, fails = 0) } }

    /**
     * Whether the board of [a] is due a question at [now]: when it was plugged in, once more a little later, then every
     * 5 s while [fast]. One that doesn't answer: [TRIES] times.
     */
    internal fun isDue(a: Ask, now: Long, fast: Boolean): Boolean {
        if (a.busy || a.fails >= TRIES) return false
        val age = now - (a.at ?: return true) + SLACK_MS
        return when {
            a.fails > 0 -> age >= RETRY_MS
            fast -> age >= FAST_MS
            else -> a.answers == 1 && age >= AGAIN_MS
        }
    }

    /**
     * The boards whose console is to be asked for its status now; each must be answered with [heard]. [changing]: serials
     * whose role is being changed. [visible]: the app is on the screen (else nobody sees what [hold] is for).
     */
    fun due(u: UsbStatus, now: Long, changing: Set<String>, visible: Boolean = true): List<UsbDevice> = u.devices.filter { d ->
        if (!d.linux || d.tty == null) return@filter false
        val a = asks[d.serial]?.takeIf { it.plug == d.plug } ?: Ask(d.plug)
        val yes = isDue(a, now, (visible && d.serial in watched) || d.serial in changing)
        asks[d.serial] = if (yes) a.copy(at = now, busy = true) else a
        yes
    }

    /** The answer of [d]'s console at [at] (epoch ms). */
    fun heard(d: UsbDevice, r: Result<Rc32Status>, at: Long) {
        val a = asks[d.serial]
        // Plugged in anew meanwhile: that plug-in is asked for itself.
        if (a == null || a.plug != d.plug) return
        val fails = if (r.isSuccess) 0 else a.fails + 1
        asks[d.serial] = a.copy(busy = false, fails = fails, answers = a.answers + if (r.isSuccess) 1 else 0)
        _states.update { m ->
            val old = m[d.serial] ?: LinuxBoardState()
            m + (d.serial to r.fold(
                onSuccess = { LinuxBoardState(it, null, d.plug, at) },
                // Its name and model stay known, also from an earlier plug-in (which [LinuxBoardState.now] leaves out).
                onFailure = { e -> old.copy(error = e.message, plug = old.plug.takeIf { it == d.plug }) },
            ))
        }
    }
}
