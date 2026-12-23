package com.oshri.multihotspot.rc32

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import org.json.JSONObject

/**
 * A config change SegAP itself made on a board: through its API ([via] "api": Manage RC32's Save) or its console
 * ("console": a USB link's direction or addressing, a new subnet or password, Prepare for management, a managed
 * HaLow network). [keys]: the dotted keys sent ("halow.ssid"), never their values. [reboot]: the board restarts to
 * apply them (null: it didn't say).
 */
data class Rc32ConfigChange(val serial: String, val via: String, val keys: List<String>, val reboot: Boolean?)

/**
 * What happens to the boards that the management agent reports (`rc32.config.changed`, PROTOCOL.md): calls the
 * server relays itself (node.http) never go through here.
 */
object Rc32Events {
    const val VIA_API = "api"
    const val VIA_CONSOLE = "console"

    private val _changes = MutableSharedFlow<Rc32ConfigChange>(extraBufferCapacity = 16)
    val changes: SharedFlow<Rc32ConfigChange> = _changes.asSharedFlow()

    fun configChanged(c: Rc32ConfigChange) {
        _changes.tryEmit(c)
    }

    /** The dotted paths of [o]'s leaves ("sys.hostname", "halow.lan.nat"); an array is a leaf. Sorted. */
    fun keyPaths(o: JSONObject): List<String> {
        val out = mutableListOf<String>()
        fun walk(x: JSONObject, prefix: String) {
            for (k in x.keys()) {
                val v = x.opt(k)
                if (v is JSONObject && v.length() > 0) walk(v, "$prefix$k.") else out += "$prefix$k"
            }
        }
        walk(o, "")
        return out.sorted()
    }

    /** The keys of a console line "config set {json}"; empty for any other line. */
    fun consoleKeys(line: String): List<String> {
        if (!line.startsWith("config set ")) return emptyList()
        return runCatching { keyPaths(JSONObject(line.removePrefix("config set "))) }.getOrDefault(emptyList())
    }
}
