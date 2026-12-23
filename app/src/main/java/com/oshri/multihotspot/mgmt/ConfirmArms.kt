package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.mgmt.MgmtProtocol.Codes
import org.json.JSONArray
import org.json.JSONObject

/**
 * Pre-signed confirms (PROTOCOL.md "Pre-signed confirms", cap `node.confirm`): right before the server confirms a group
 * of changes in order (a network job: the AP, then its stations), it hands the app the confirms, signed in advance under
 * each unit's key with a nonce the unit issued. If no frame at all comes from the server for an arm's `downMs`, the app
 * delivers them itself, in order, stopping at the first one that fails or isn't 2xx ([AgentOps.deliver]), and reports
 * what the units answered after the next welcome. The app can deliver a confirm or not; it can't make, change or replay
 * one. Held in memory only (a restart drops them: the changes revert by themselves); the X-HLR-Auth values are never
 * logged. [clock]: milliseconds that only go forward (the phone's elapsed time).
 */
class ConfirmArms(private val clock: () -> Long) {

    /** An arm: its confirms, as node.http requests already checked. */
    class Arm(val id: String, val downMs: Long, val validMs: Long, val requests: List<NodeHttp.Request>) {
        var receivedAt = 0L
            internal set
    }

    private class Done(var delivered: Int, val until: Long)

    private val held = LinkedHashMap<String, Arm>()
    private val done = HashMap<String, Done>()
    private val events = ArrayList<Pair<String, JSONObject>>()
    /** When the server's last frame came (null: none yet). */
    private var lastFrame: Long? = null
    private var delivering = false

    /** A frame came from the server on a welcomed connection (any frame: messages, pings, pongs). */
    @Synchronized
    fun frame() {
        lastFrame = clock()
    }

    val heldCount: Int @Synchronized get() = held.size

    /** The longest validity left among the arms held (for the wake lock), 0 when none. */
    @Synchronized
    fun validLeftMs(): Long {
        val now = clock()
        return held.values.maxOfOrNull { (it.receivedAt + it.validMs - now).coerceAtLeast(0) } ?: 0L
    }

    /**
     * How often the server must be pinged so that a healthy connection is never silent for an arm's downMs (the server
     * pings only every 30 s; its pongs count): a third of the shortest downMs, 0 while nothing is held.
     */
    @Synchronized
    fun pingEveryMs(): Long = held.values.minOfOrNull { it.downMs / 3 } ?: 0L

    /** Holds [a] (the same id replaces it); `busy` for a ninth new id. Returns how many confirms it holds. */
    @Synchronized
    fun arm(a: Arm): Int {
        if (a.id !in held && held.size >= MAX_ARMS) throw OpError(Codes.BUSY, "This phone holds $MAX_ARMS arms already")
        a.receivedAt = clock()
        held[a.id] = a
        return a.requests.size
    }

    /** `node.confirm.cancel`'s answer for [id]. */
    @Synchronized
    fun cancel(id: String): JSONObject {
        val a = held[id]
        if (a != null && clock() - a.receivedAt < a.validMs) {
            held.remove(id)
            return JSONObject().put("cancelled", true)
        }
        done[id]?.let { return JSONObject().put("cancelled", false).put("delivered", it.delivered) }
        return JSONObject().put("cancelled", false).put("delivered", JSONObject.NULL)
    }

    /**
     * Drops the arms past their validity and takes out those due now: no frame from the server for their downMs
     * ([silenceMs] can only lengthen it). They are delivering from here on ([delivered], then [finished]).
     */
    @Synchronized
    fun due(silenceMs: (Arm) -> Long = { it.downMs }): List<Arm> {
        val now = clock()
        done.entries.removeAll { now > it.value.until }
        if (delivering) return emptyList()
        held.values.filter { now - it.receivedAt >= it.validMs }.map { it.id }.forEach { held.remove(it) }
        val last = lastFrame ?: return emptyList()
        val out = held.values.filter { now - last >= silenceMs(it) }.sortedBy { it.receivedAt }
        if (out.isEmpty()) return emptyList()
        out.forEach {
            held.remove(it.id)
            done[it.id] = Done(0, now + DONE_KEEP_MS)
        }
        delivering = true
        return out
    }

    /** [a]'s confirms sent so far (node.confirm.cancel answers it). */
    @Synchronized
    fun delivered(a: Arm, n: Int) {
        done[a.id]?.delivered = n
    }

    /** Whether [a] may still be delivered (its nonces are about to expire past its validity). */
    @Synchronized
    fun stillValid(a: Arm): Boolean = clock() - a.receivedAt < a.validMs

    /** The delivery is over. */
    @Synchronized
    fun finished() {
        delivering = false
    }

    /** Close code 4001 (revoked), the enrollment removed: every arm dropped without sending anything. */
    @Synchronized
    fun dropAll(): Int {
        val n = held.size
        held.clear()
        events.clear()
        return n
    }

    /** Keeps a `node.confirm.delivered` for the next welcome: the newest per arm, at most [MAX_EVENTS]. */
    @Synchronized
    fun queueEvent(id: String, data: JSONObject) {
        events.removeAll { it.first == id }
        events += id to data
        while (events.size > MAX_EVENTS) events.removeAt(0)
    }

    @Synchronized
    fun pendingEvents(): List<Pair<String, JSONObject>> = events.toList()

    @Synchronized
    fun eventSent(e: Pair<String, JSONObject>) {
        events.removeAll { it === e }
    }

    companion object {
        const val MAX_ARMS = 8
        const val MAX_CONFIRMS = 16
        const val MAX_EVENTS = 8
        const val DONE_KEEP_MS = 5 * 60_000L
        const val EVENT_BODY_MAX = 65_536
        const val EVENT_MESSAGE_MAX = 400
        val CONFIRM_PATHS = setOf("/api/config/confirm", "/api/fwup/confirm")

        /** One result of a delivery: the unit's answer as node.http returns it ([NodeHttp.result]). */
        fun answerResult(index: Int, data: JSONObject): JSONObject {
            val o = JSONObject().put("index", index).put("status", data.optInt("status"))
            data.optString("body", null)?.let { o.put("body", it.take(EVENT_BODY_MAX)) }
            data.optString("bodyB64", null)?.let { o.put("bodyB64", it) }
            return o.put("headers", data.optJSONObject("headers") ?: JSONObject())
        }

        /** One result of a delivery: a confirm that got no answer (or a refusal of the app's own). */
        fun errorResult(index: Int, code: String, message: String): JSONObject = JSONObject().put("index", index).put("status", JSONObject.NULL)
            .put("error", JSONObject().put("code", code).put("message", message.take(EVENT_MESSAGE_MAX)))

        fun eventData(id: String, results: List<JSONObject>): JSONObject =
            JSONObject().put("armId", id).put("reason", "silent").put("results", JSONArray(results))
    }
}
