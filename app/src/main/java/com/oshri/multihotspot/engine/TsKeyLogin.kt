package com.oshri.multihotspot.engine

/**
 * A network's Tailscale node signed in with the management server's one-off auth key ("mh_engine.sh ts-authkey",
 * server/NODE-NAMING.md "One kind of node"): the command the app runs and what it makes of the answer. The key goes
 * to the engine in a file of the app's own (deleted by the engine at once, and by the app after the call): it is never
 * on a command line, and never in a log, an answer or an error ([redact]).
 */
object TsKeyLogin {

    /**
     * The root call's limit. The engine answers before it: it counts its TS_KEY_WAIT (48 s, plus up to 6 s for the last
     * look) from the call, with whatever it had to wait for before the login.
     */
    const val ROOT_TIMEOUT_MS = 58_000L

    private val KEY = Regex("^tskey-[A-Za-z0-9_-]{8,200}$")
    private val ANY_KEY = Regex("tskey-[A-Za-z0-9_-]+")
    private val HOSTNAME = Regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
    private val NODE_ID = Regex("^[A-Za-z0-9_.:-]{1,64}$")

    /** A Tailscale auth key ("tskey-auth-..."). */
    fun keyOk(key: String) = KEY.matches(key)

    /** A machine name Tailscale takes as is: one lowercase DNS label. */
    fun hostnameOk(name: String) = HOSTNAME.matches(name)

    /** [text] without [key] or anything else that looks like a key. */
    fun redact(text: String, key: String?): String {
        var t = text
        if (!key.isNullOrBlank()) t = t.replace(key.trim(), "tskey-...")
        return ANY_KEY.replace(t, "tskey-...")
    }

    /** The root command: the script, the group, the key's file and the name; never the key. */
    fun command(script: String, groupId: String, keyFile: String, hostname: String?): String =
        listOfNotNull("sh", RootShell.quote(script), "ts-authkey", RootShell.quote(groupId), RootShell.quote(keyFile),
            hostname?.let { RootShell.quote(it) }).joinToString(" ")

    /** The node signed in ([state]: Running, or NeedsMachineAuth) or why not ([code]: an agent protocol error code). */
    data class Outcome(val state: String?, val nodeId: String?, val code: String?, val message: String?) {
        val ok: Boolean get() = state != null && code == null
    }

    /** What the engine answered (exit code, output); [key] is taken out of anything it said. */
    fun parse(exitCode: Int, output: String, key: String?): Outcome {
        var state: String? = null
        var id: String? = null
        var fail: Pair<String, String>? = null
        for (raw in output.lineSequence()) {
            val line = raw.trim()
            when {
                line.startsWith("TSSTATE=") -> state = line.substringAfter('=').takeIf { it.matches(Regex("^[A-Za-z]{1,40}$")) }
                line.startsWith("TSID=") -> id = line.substringAfter('=').takeIf { NODE_ID.matches(it) }
                line.startsWith("TSFAIL=") -> {
                    val v = line.substringAfter('=')
                    val code = v.substringBefore(' ')
                    fail = (if (code in CODES) code else "failed") to v.substringAfter(' ', "").ifBlank { "the login failed" }
                }
            }
        }
        fail?.let { (code, msg) -> return Outcome(null, null, code, redact(msg, key).take(400)) }
        if (state != null) return Outcome(state, id, null, null)
        val why = when (exitCode) {
            -2 -> "the Tailscale login did not finish in time"
            -1 -> "root access failed"
            else -> "the engine gave no answer"
        }
        return Outcome(null, null, if (exitCode == -2) "timeout" else "failed", why)
    }

    private val CODES = setOf("invalid", "unavailable", "failed", "timeout")
}
