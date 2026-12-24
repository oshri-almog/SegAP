package com.oshri.multihotspot.engine

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async

/** HotspotController's engine choice, as plain functions (tested without Android). */
object EngineChoice {

    /**
     * Whether choosing the engine to read needs a root answer that isn't known yet ([root] null): an engine that
     * started the hotspot ([owner]) is root, or none did and the user's [mode] may pick root. Off screen that answer
     * comes from the one [RootCheckOnce] of the process; until it's there the engine status is left as it was.
     */
    fun needsRootAnswer(root: Boolean?, owner: BackendKind?, mode: EngineMode): Boolean = root == null && when (owner) {
        BackendKind.ROOT -> true
        BackendKind.SHIZUKU -> false
        null -> mode != EngineMode.SHIZUKU
    }
}

/**
 * The root check made outside SegAP's own screens and starts: the management agent's reports, boot, and the USB
 * part's question (links are root only, even on a Shizuku profile). One su per process while root is unknown - at
 * most one Magisk prompt or toast - and none again after an answer: a "no" asked again off screen would be a Magisk
 * toast every report. SegAP's screens (onVisible) and starts keep asking as they always did. Callers that come while
 * the check runs wait for it. The check runs in [scope], so a caller that gives up doesn't cancel it. Main thread.
 */
class RootCheckOnce(private val scope: CoroutineScope, private val check: suspend () -> Boolean) {

    private var made: Deferred<Boolean>? = null

    /**
     * Root as [known]; while that is unknown (null), the answer of the one check: started now (not while [busy]: a
     * start or stop checks root itself), or the one under way. Null: still unknown (the check was made already, and
     * its answer forgotten since, or not now).
     */
    suspend fun ask(known: Boolean?, busy: Boolean): Boolean? {
        if (known != null) return known
        made?.let { return if (it.isCompleted) null else it.await() }
        if (busy) return null
        return scope.async { check() }.also { made = it }.await()
    }

    /** A "no root" from before was forgotten (another engine was chosen): the next unknown may be asked once more. */
    fun reopen() {
        if (made?.isCompleted == true) made = null
    }
}
