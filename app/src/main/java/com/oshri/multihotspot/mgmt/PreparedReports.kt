package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.rc32.Rc32Prepare
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Boards prepared for management in the app ("Prepare for management", often out in the field without a connection
 * to the server) whose new logins the server hasn't heard yet: sent as `rc32.prepared` events once connected, then
 * forgotten. App-private like rc32.json (which keeps the same admin logins). At most [MAX] (the newest per serial).
 */
class PreparedReports(private val file: File) {

    /** One report: [id] to remove it once sent, [data] the event's data. */
    data class Item(val id: String, val data: JSONObject)

    private val lock = Any()

    fun add(o: Rc32Prepare.Outcome, linkId: String?, time: Long): Item = synchronized(lock) {
        val data = eventData(o, linkId, time)
        val item = Item("${o.serial}-$time", data)
        val all = read().filter { it.data.optString("serial") != o.serial } + item
        write(all.takeLast(MAX))
        item
    }

    fun all(): List<Item> = synchronized(lock) { read() }

    fun remove(ids: Collection<String>) = synchronized(lock) {
        if (ids.isEmpty()) return@synchronized
        write(read().filter { it.id !in ids })
    }

    private fun read(): List<Item> {
        if (!file.exists()) return emptyList()
        return runCatching {
            val a = JSONArray(file.readText())
            (0 until a.length()).mapNotNull { i ->
                val o = a.optJSONObject(i) ?: return@mapNotNull null
                val data = o.optJSONObject("data") ?: return@mapNotNull null
                Item(o.optString("id", "").ifEmpty { return@mapNotNull null }, data)
            }
        }.getOrDefault(emptyList())
    }

    private fun write(items: List<Item>) {
        if (items.isEmpty()) {
            file.delete()
            return
        }
        val a = JSONArray()
        items.forEach { a.put(JSONObject().put("id", it.id).put("data", it.data)) }
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(a.toString())
        if (!tmp.renameTo(file)) {
            file.delete()
            tmp.renameTo(file)
        }
    }

    companion object {
        const val MAX = 20

        /**
         * `rc32.prepared`'s data (PROTOCOL.md): the board, when, what was set, and the secrets the server needs to
         * manage it later (the admin login, for pairing over HaLow with Basic auth once it runs 1.9; the rescue AP
         * password, for whoever visits it next).
         */
        fun eventData(o: Rc32Prepare.Outcome, linkId: String?, time: Long): JSONObject = JSONObject()
            .put("serial", o.serial).put("linkId", linkId ?: JSONObject.NULL).put("time", time)
            .put("fw", o.fw).put("board", o.board).put("mgmt", o.mgmt)
            .put("keys", JSONArray(o.keys))
            .put("login", o.login?.let { (u, p) -> JSONObject().put("user", u).put("pass", p) } ?: JSONObject.NULL)
            .put("apPass", o.apPass ?: JSONObject.NULL)
    }
}
