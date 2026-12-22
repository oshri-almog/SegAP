package com.oshri.multihotspot.mgmt

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log

/**
 * Keeps the phone awake while the management agent works, and wakes it for the agent's next step (see [AgentClock]
 * for why). Partial wake locks only, each with a timeout; between steps nothing is held, except while the server
 * watches the phone (watch.set: at most 5 min). The alarms are inexact ([AlarmManager.setAndAllowWhileIdle]: no
 * exact-alarm permission needed, and Android may batch them with others), so a sleeping phone reports a little late
 * rather than never.
 */
internal object AgentWake {
    private const val TAG = "SegAP-mgmt"

    /** Alarm request codes: the next report, the next connection attempt. */
    const val TEL = 1
    const val CONNECT = 2

    private var context: Context? = null
    private var power: PowerManager? = null
    private var alarms: AlarmManager? = null
    private var watchLock: PowerManager.WakeLock? = null

    fun init(c: Context) {
        if (context != null) return
        context = c.applicationContext
        power = c.getSystemService(PowerManager::class.java)
        alarms = c.getSystemService(AlarmManager::class.java)
    }

    /** A partial wake lock "SegAP:mgmt-[tag]" until released, or [timeoutMs] at most. */
    fun hold(tag: String, timeoutMs: Long): Hold {
        val wl = runCatching {
            power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SegAP:mgmt-$tag")?.apply {
                setReferenceCounted(false)
                acquire(timeoutMs)
            }
        }.getOrNull() ?: return Hold {}
        return Hold { runCatching { if (wl.isHeld) wl.release() } }
    }

    /** Runs [block] with the phone kept awake (see [hold]). */
    suspend fun <T> held(tag: String, timeoutMs: Long, block: suspend () -> T): T {
        val h = hold(tag, timeoutMs)
        try {
            return block()
        } finally {
            h.release()
        }
    }

    /** Watch mode for [ms]: the 5 s reports and the boards' fast polling need the CPU all along. */
    @Synchronized
    fun holdWatch(ms: Long) {
        val wl = watchLock ?: runCatching {
            power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SegAP:mgmt-watch")?.apply { setReferenceCounted(false) }
        }.getOrNull()?.also { watchLock = it } ?: return
        runCatching { wl.acquire(ms + AgentClock.WATCH_MARGIN_MS) }
    }

    @Synchronized
    fun releaseWatch() {
        watchLock?.let { wl -> runCatching { if (wl.isHeld) wl.release() } }
    }

    /** Wakes the phone [delayMs] from now (on the clock that counts sleep) for alarm [which] ([TEL], [CONNECT]). */
    fun schedule(which: Int, delayMs: Long) {
        val am = alarms ?: return
        val pi = pending(which) ?: return
        try {
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + delayMs, pi)
        } catch (e: Exception) {
            Log.w(TAG, "can't set the agent's alarm: ${e.message}")
        }
    }

    fun cancelAlarms() {
        val am = alarms ?: return
        listOf(TEL, CONNECT).forEach { w -> pending(w)?.let { runCatching { am.cancel(it) } } }
    }

    private fun pending(which: Int): PendingIntent? {
        val c = context ?: return null
        return PendingIntent.getBroadcast(
            c, which, Intent(c, MgmtAlarmReceiver::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}

/** The agent's alarm ([AgentWake.schedule]): the phone is awake for a moment, the agent looks at its clocks. */
class MgmtAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        MgmtAgent.onAlarm()
    }
}
