package com.oshri.multihotspot.rc32

import org.json.JSONObject
import java.io.File

/**
 * The login SegAP uses for each RC32's web pages and API, by board serial, in filesDir/rc32.json. Kept out of the
 * hotspot config on purpose: a password change on the board must never look like a hotspot setting to apply.
 * Plain app-private storage, like config.json (which holds the Wi-Fi passwords): allowBackup is off, and another app
 * can't read it without root.
 */
class Rc32Store(private val file: File) {

    /**
     * [pendingPass]: a new admin password SegAP sent to the board that may not be in effect yet (the board applies it
     * after its restart, and SegAP may not be around to see that). Tried when [pass] is refused.
     */
    data class Login(val user: String = DEFAULT, val pass: String = DEFAULT, val pendingPass: String? = null) {
        /** Passwords to try, in order: the one known to work, then the one sent last. */
        val passwords: List<String> get() = listOfNotNull(pass, pendingPass).distinct()
    }

    private val lock = Any()

    fun get(serial: String): Login = synchronized(lock) { read()[serial] ?: Login() }

    /** The user typed the board's login (the link editor): it replaces whatever SegAP believed. */
    fun set(serial: String, user: String, pass: String) = update(serial) { Login(user.trim().ifEmpty { DEFAULT }, pass, null) }

    /** Before posting a new admin password: if SegAP misses the restart, it still knows what to try. */
    fun setPending(serial: String, pass: String) = update(serial) { it.copy(pendingPass = pass) }

    /** The board refused the new password (the POST failed): forget it. */
    fun clearPending(serial: String) = update(serial) { it.copy(pendingPass = null) }

    /**
     * [pass] worked. The pending password is promoted once the board accepts it; while the old one still works the
     * new one is kept pending (the board may not have restarted yet).
     */
    fun confirm(serial: String, pass: String) = update(serial) { l ->
        when (pass) {
            l.pass -> l
            l.pendingPass -> l.copy(pass = pass, pendingPass = null)
            else -> l.copy(pass = pass)
        }
    }

    private fun update(serial: String, f: (Login) -> Login) = synchronized(lock) {
        val all = read().toMutableMap()
        val old = all[serial] ?: Login()
        val new = f(old)
        if (new == old && serial in all) return@synchronized
        all[serial] = new
        write(all)
    }

    private fun read(): Map<String, Login> {
        if (!file.exists()) return emptyMap()
        return runCatching {
            val o = JSONObject(file.readText())
            o.keys().asSequence().mapNotNull { k ->
                val e = o.optJSONObject(k) ?: return@mapNotNull null
                k to Login(
                    user = e.optString("user", DEFAULT).ifEmpty { DEFAULT },
                    pass = e.optString("pass", DEFAULT),
                    pendingPass = e.optString("pendingPass", "").takeIf { it.isNotEmpty() },
                )
            }.toMap()
        }.getOrDefault(emptyMap())
    }

    private fun write(all: Map<String, Login>) {
        val o = JSONObject()
        all.forEach { (k, l) ->
            o.put(k, JSONObject().apply {
                put("user", l.user); put("pass", l.pass)
                l.pendingPass?.let { put("pendingPass", it) }
            })
        }
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(o.toString(2))
        if (!tmp.renameTo(file)) {
            file.delete()
            tmp.renameTo(file)
        }
    }

    companion object {
        /** HaLowRouter's factory login is admin / admin. */
        const val DEFAULT = "admin"
    }
}
