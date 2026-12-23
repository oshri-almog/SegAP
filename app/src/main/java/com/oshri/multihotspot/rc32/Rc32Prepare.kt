package com.oshri.multihotspot.rc32

import com.oshri.multihotspot.model.UsbLink
import org.json.JSONObject
import java.security.SecureRandom

/**
 * "Prepare for management" and the server's `usb.pair` (PROTOCOL.md; segapd's usb/pair.go does the same): a
 * HaLowRouter board on the phone's USB, over its console (any USB mode, no login needed there).
 *
 * HaLowRouter 1.8.x: sys.auto_update on, a new admin password (kept as the board's saved login) and a new rescue AP
 * password, in one "config set" (the board restarts). HaLowRouter 1.9 (caps.mgmt in its status) and the server's
 * public key: first the console's `mgmt pair <pub>`, whose JSON answer goes back to the server unchanged (the
 * server derives the key and checks the proof; the phone never sees the key).
 */
object Rc32Prepare {

    /**
     * What to change. [serverPub]: 64 lowercase hex, or null (no pairing). A password left null with its "set"
     * flag on is made up ([randomPassword]). [autoUpdate]: sys.auto_update to set; null leaves it.
     */
    data class Plan(
        val serverPub: String? = null,
        val setAdminPass: Boolean = true,
        val adminPass: String? = null,
        val setApPass: Boolean = true,
        val apPass: String? = null,
        val autoUpdate: Boolean? = true,
    )

    /** The result, as `usb.pair` answers it ([toJson]; the same shape as segapd's PairOutcome). */
    data class Outcome(
        val serial: String,
        val fw: String,
        val board: String,
        /** The board reports caps.mgmt (signed management). */
        val mgmt: Boolean,
        /** The console's answer to `mgmt pair`, unchanged; null when not paired ([pairSkipped] says why). */
        val pair: JSONObject?,
        /** "no_server_pub" or "unsupported" when [pair] is null. */
        val pairSkipped: String?,
        /** The dotted keys sent in the "config set" (never their values). */
        val keys: List<String>,
        val applied: Boolean,
        val reboot: Boolean,
        /** Why the settings didn't take, when pairing worked (the pairing must still reach the server). */
        val configError: String?,
        /** The admin login now set: user to password. */
        val login: Pair<String, String>?,
        /** The rescue AP password now set. */
        val apPass: String?,
        /** "no_wifi" when the board has no Wi-Fi radio. */
        val apSkipped: String?,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("serial", serial).put("fw", fw).put("board", board).put("mgmt", mgmt)
            .put("pair", pair ?: JSONObject.NULL).put("pairSkipped", pairSkipped ?: JSONObject.NULL)
            .put("config", JSONObject().put("keys", org.json.JSONArray(keys)).put("applied", applied).put("reboot", reboot)
                .put("error", configError ?: JSONObject.NULL))
            .put("login", login?.let { (u, p) -> JSONObject().put("user", u).put("pass", p) } ?: JSONObject.NULL)
            .put("apPass", apPass ?: JSONObject.NULL)
            .put("apSkipped", apSkipped ?: JSONObject.NULL)
    }

    enum class Kind { INVALID, UNAVAILABLE, BUSY, FAILED }

    /** A refusal: [kind] maps to the protocol's error code. */
    class PrepareError(val kind: Kind, message: String) : Exception(message)

    const val PASSWORD_LENGTH = 16

    /** No look-alikes (0 O o, 1 l I): someone may type the rescue AP password at the unit. */
    private const val ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"

    private val random = SecureRandom()

    fun randomPassword(n: Int = PASSWORD_LENGTH): String = String(CharArray(n) { ALPHABET[random.nextInt(ALPHABET.length)] })

    private val HEX64 = Regex("^[0-9a-f]{64}$")
    private val HEX16 = Regex("^[0-9a-f]{16}$")

    /** 64 lowercase hex digits: the hex goes into the key derivation as it is (docs/MGMT.md §6). */
    fun serverPubOk(s: String): Boolean = HEX64.matches(s)

    /** HaLowRouter's Wi-Fi AP password: 8-63 printable ASCII characters. null = fine. */
    fun apPassProblem(pass: String): String? = when {
        pass.length !in 8..63 -> "8-63 characters"
        pass.any { it.code < 32 || it.code > 126 } -> "use plain ASCII characters only"
        else -> null
    }

    /** The "config set" line for these settings and its dotted keys; null when there is nothing to set. */
    fun setCommand(autoUpdate: Boolean?, adminPass: String?, apPass: String?): Pair<String, List<String>>? {
        val o = JSONObject()
        val keys = mutableListOf<String>()
        val sys = JSONObject()
        autoUpdate?.let { sys.put("auto_update", it); keys += "sys.auto_update" }
        adminPass?.let { sys.put("admin_pass", it); keys += "sys.admin_pass" }
        if (sys.length() > 0) o.put("sys", sys)
        apPass?.let { o.put("wifi", JSONObject().put("ap_pass", it)); keys += "wifi.ap_pass" }
        return if (keys.isEmpty()) null else "config set $o" to keys
    }

    /**
     * The board's answer to `mgmt pair` must be {"ok":true,"pub","kid","fm","proof"} with fm its own serial (the
     * console is that board's). Throws [PrepareError] otherwise.
     */
    fun checkPairAnswer(r: ConsoleReply, serial: String) {
        val j = r.json
        if (j == null) {
            r.error?.let { throw PrepareError(Kind.FAILED, "The RC32 refused to pair: ${it.ifBlank { "no reason given" }}") }
            throw PrepareError(Kind.UNAVAILABLE, r.failure ?: "The RC32 didn't answer `mgmt pair` on its USB console")
        }
        if (j.has("ok") && !j.optBoolean("ok", true)) {
            throw PrepareError(Kind.FAILED, "The RC32 refused to pair: ${j.optString("error", "").ifBlank { "no reason given" }}")
        }
        val fm = UsbLink.normalizeSerial(j.optString("fm", ""))
        if (!HEX64.matches(j.optString("pub", "")) || !HEX16.matches(j.optString("kid", "")) ||
            !HEX64.matches(j.optString("proof", "")) || fm == null
        ) {
            throw PrepareError(Kind.FAILED, "The RC32's answer to `mgmt pair` lacks its key, kid or proof")
        }
        if (fm != serial) throw PrepareError(Kind.FAILED, "The RC32 answered for another unit ($fm, not $serial)")
    }

    /** sys.caps.mgmt is there (an object): the board does signed management. */
    fun hasMgmt(status: JSONObject): Boolean = status.optJSONObject("sys")?.optJSONObject("caps")?.optJSONObject("mgmt") != null

    /** sys.caps.wifi; null when not reported (older firmware, which had Wi-Fi on every board it ran on). */
    fun hasWifi(status: JSONObject): Boolean? =
        status.optJSONObject("sys")?.optJSONObject("caps")?.takeIf { it.has("wifi") }?.optBoolean("wifi")

    /**
     * Runs [plan] on the board with [serial] through [console] (one console line, its answer: hold the console
     * meanwhile); the new admin login goes into [logins]; [changed] hears about settings the board took. Throws
     * [PrepareError].
     */
    suspend fun run(
        serial: String, plan: Plan, console: suspend (String) -> ConsoleReply, logins: Rc32Store,
        changed: (Rc32ConfigChange) -> Unit = {},
    ): Outcome {
        val stReply = console("status")
        stReply.failure?.let { throw PrepareError(Kind.UNAVAILABLE, it) }
        val stJson = stReply.json ?: throw PrepareError(Kind.UNAVAILABLE, "The board on USB didn't answer like an RC32 with HaLowRouter")
        val st = Rc32Status.parse(stJson) ?: throw PrepareError(Kind.UNAVAILABLE, "The board on USB didn't answer like an RC32 with HaLowRouter")
        if (st.paused) throw PrepareError(Kind.UNAVAILABLE, "The RC32 is in flashing/safe mode - unplug it and plug it in again, then try again")
        val mgmt = hasMgmt(stJson)
        val cfg = console("config")
        cfg.failure?.let { throw PrepareError(Kind.UNAVAILABLE, it) }
        val user = cfg.json?.optJSONObject("sys")?.optString("admin_user", "")?.trim()?.takeIf { it.isNotEmpty() }
            ?: logins.get(serial).user

        var pair: JSONObject? = null
        val pairSkipped = when {
            plan.serverPub == null -> "no_server_pub"
            !mgmt -> "unsupported"
            else -> {
                val r = console("mgmt pair ${plan.serverPub}")
                checkPairAnswer(r, serial)
                pair = r.json
                null
            }
        }

        val adminPass = if (plan.setAdminPass) plan.adminPass ?: randomPassword() else null
        var apSkipped: String? = null
        val apPass = when {
            !plan.setApPass -> null
            hasWifi(stJson) == false -> { apSkipped = "no_wifi"; null }
            else -> plan.apPass ?: randomPassword()
        }
        fun outcome(keys: List<String>, applied: Boolean, reboot: Boolean, error: String?, login: Pair<String, String>?, ap: String?) =
            Outcome(serial, st.fw, st.board, mgmt, pair, pairSkipped, keys, applied, reboot, error, login, ap, apSkipped)

        val (line, keys) = setCommand(plan.autoUpdate, adminPass, apPass)
            ?: return outcome(emptyList(), applied = false, reboot = false, error = null, login = null, ap = null)
        // Kept before sending: if the answer is lost, SegAP still knows what to try.
        adminPass?.let { logins.setPending(serial, it) }
        val r = console(line)
        if (!r.ok) {
            val why = when {
                r.error != null -> "The RC32 refused: ${r.error}"
                r.failure != null -> r.failure
                else -> "The RC32 didn't confirm the change (no answer on its USB console)"
            }
            // Refused for sure: forget the new password. No answer: it may have taken it, keep trying it.
            if (r.error != null && adminPass != null) logins.clearPending(serial)
            if (pair == null) throw PrepareError(Kind.FAILED, why)
            return outcome(keys, applied = false, reboot = false, error = why, login = null, ap = null)
        }
        adminPass?.let { logins.set(serial, user, it) }
        changed(Rc32ConfigChange(serial, Rc32Events.VIA_CONSOLE, keys.sorted(), r.result != "OK saved, applied"))
        return outcome(keys, applied = true, reboot = r.result != "OK saved, applied", error = null,
            login = adminPass?.let { user to it }, ap = apPass)
    }
}
