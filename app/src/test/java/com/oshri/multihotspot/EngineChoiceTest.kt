package com.oshri.multihotspot

import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.EngineChoice
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.engine.RootCheckOnce
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Root off screen (the management agent's reports, boot, the USB part): asked once per process while unknown, never
 * again after a "no" (that would be a Magisk toast every report); the engine status is left alone while the engine to
 * read depends on a root answer that still isn't known.
 */
class EngineChoiceTest {

    @Test fun aRootAnswerIsNeededOnlyWhileRootIsUnknownAndCouldBeTheEngine() {
        // Root unknown (just after boot): Automatic and Root mode, or a hotspot the root engine started, would ask.
        assertTrue(EngineChoice.needsRootAnswer(null, null, EngineMode.AUTO))
        assertTrue(EngineChoice.needsRootAnswer(null, null, EngineMode.ROOT))
        assertTrue(EngineChoice.needsRootAnswer(null, BackendKind.ROOT, EngineMode.SHIZUKU))
        // Shizuku only, or a hotspot Shizuku started: no root involved.
        assertFalse(EngineChoice.needsRootAnswer(null, null, EngineMode.SHIZUKU))
        assertFalse(EngineChoice.needsRootAnswer(null, BackendKind.SHIZUKU, EngineMode.AUTO))
        // Known (granted, or refused: then it isn't asked again in the background either).
        assertFalse(EngineChoice.needsRootAnswer(true, null, EngineMode.AUTO))
        assertFalse(EngineChoice.needsRootAnswer(false, BackendKind.ROOT, EngineMode.ROOT))
    }

    /** A root check that counts its su runs and answers [answer] (the controller keeps the answer as `known`). */
    private class Su(var answer: Boolean) {
        var runs = 0
        var known: Boolean? = null
        suspend fun check(): Boolean { runs++; yield(); return answer.also { known = it } }
    }

    @Test fun offScreenRootIsAskedOncePerProcessAndNeverAgainAfterANo() = runBlocking {
        val su = Su(answer = false)
        val once = RootCheckOnce(this) { su.check() }
        // Just after boot: unknown, so it is asked (the agent's first report, boot, or the USB part).
        assertEquals(false, once.ask(su.known, busy = false))
        assertEquals(1, su.runs)
        // Every later report: the "no" is known, nothing runs su again.
        repeat(5) { assertEquals(false, once.ask(su.known, busy = false)) }
        assertEquals(1, su.runs)
        // Granted root: the same, one check.
        val su2 = Su(answer = true)
        val once2 = RootCheckOnce(this) { su2.check() }
        assertEquals(true, once2.ask(su2.known, busy = false))
        assertEquals(true, once2.ask(su2.known, busy = false))
        assertEquals(1, su2.runs)
    }

    @Test fun callersDuringTheCheckWaitForItsAnswer() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        var runs = 0
        val once = RootCheckOnce(this) { runs++; gate.await(); true }
        // The agent's first report and the boot path ask at the same time: one su, both get its answer.
        val a = async(start = CoroutineStart.UNDISPATCHED) { once.ask(null, busy = false) }
        val b = async(start = CoroutineStart.UNDISPATCHED) { once.ask(null, busy = false) }
        gate.complete(Unit)
        assertEquals(true, a.await())
        assertEquals(true, b.await())
        assertEquals(1, runs)
    }

    @Test fun notDuringAStartAndOnceMoreOnlyAfterAnEngineChange() = runBlocking {
        val su = Su(answer = false)
        val once = RootCheckOnce(this) { su.check() }
        // A start or stop checks root itself: nothing is asked meanwhile, and the one check is still to come.
        assertNull(once.ask(null, busy = true))
        assertEquals(0, su.runs)
        assertEquals(false, once.ask(su.known, busy = false))
        assertEquals(1, su.runs)
        // The "no" forgotten without a reason to ask again: still not asked (the engine status stays as it was).
        su.known = null
        assertNull(once.ask(su.known, busy = false))
        assertEquals(1, su.runs)
        // Another engine was chosen (the "no" may be stale): one more check.
        once.reopen()
        su.answer = true
        assertEquals(true, once.ask(su.known, busy = false))
        assertEquals(2, su.runs)
        assertEquals(true, once.ask(su.known, busy = false))
        assertEquals(2, su.runs)
    }

    @Test fun reopeningDuringACheckKeepsThatCheck() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        var runs = 0
        val once = RootCheckOnce(this) { runs++; gate.await(); false }
        val a = async(start = CoroutineStart.UNDISPATCHED) { once.ask(null, busy = false) }
        // An engine change while the check runs: its answer comes after the change anyway, no second su.
        once.reopen()
        val b = async(start = CoroutineStart.UNDISPATCHED) { once.ask(null, busy = false) }
        gate.complete(Unit)
        assertEquals(false, a.await())
        assertEquals(false, b.await())
        assertEquals(1, runs)
    }
}
